/**
 * Markdown Viewer View
 *
 * Shell-agnostic markdown viewer component.
 * **Standalone** `render()`: shell in light DOM (legacy editor preview).
 * **`cw-view-viewer` host** (`renderIntoWebComponentHost`): shadow = mount → shell → view-viewer (toolbar +
 *   `__content` wrapping `<slot name="raw">` + default `<slot>`); light DOM = raw editor host + prose `[data-render-target]`.
 */

import { H, normalizeDataAsset, parseDataUrl, isBase64Like, decodeBase64ToBytes, openDirectory, provide, defineElement, getDir, normalizePath, isVirtualFsPath, matchMappedRoot, pickAssetDirectory, mountPickedDirectory, observeFileSystemHandle, findEntryRelPath, relPathCandidates, provideBoundRelative, resolveFileUnderDirectory, indexDirectoryFiles, originalRelFromRef, isMarkdownRelativeRef, writeFile } from "@fest-lib/lure";
import { pickMarkdownFile, pickSidecarDirectoryFiles, saveMarkdownBlob, saveMarkdownDocument, writeMarkdownToHandle } from "@fest-lib/lure/markdown-assets";
import { ref, affected } from "@fest-lib/object";
import {
    cssLayerBlock,
    cssLayerOrder,
    loadAsAdopted,
    normalizeCssForLayer,
    removeAdopted,
    scheduleBakeScreenColors,
    unbakeScreenColors,
    VIEWER_CSS_LAYER_ORDER,
} from "@fest-lib/style-lib";
import DOMPurify from 'dompurify';
import { ensureStyleSheet, reinitializeRegistry } from "@fest-lib/icon";
import type { BaseViewOptions, ShellContext, ViewLifecycle, ViewOptions, ViewId } from "views/types";
import type { ShellContext as HostShellContext, View } from "shells/types";
import { ingressStampWasSuperseded } from "com/routing/core/channel-mixin";
import { requestOpenView } from "com/routing/core/view-api";
import { ViewRegistry } from "com/routing/core/registry";
import { createViewState } from "views/types";
import { createViewConstructor } from "views/registry";
import { ViewerChannelAction, ExplorerChannelAction } from "views/apis/channel-actions";
import { createViewerChrome } from "./ts/Toolbar";
import {
    bytesAreUtf8Text,
    bytesToLatin1,
    createHexEditorHost,
    createRawEditorHost,
    decodeBytesWithEncoding,
    encodeTextWithEncoding,
    isHexEditorHost,
    isRawEditorHost,
    latin1ToBytes,
    normalizeHexEncoding
} from "./ts/Viewer";
import {
    createNativeStorageDocument,
    ensureNativeStorageProvide,
    installNativeShowSaveFilePicker,
    isNativeStorageAvailable,
    fileFromCapacitorDocument,
    loadCapacitorDocument,
    nativeUriFromSaveHandle,
    openNativeStorageDocument,
    pickSafMount,
    readNativeStorageUri,
    toNativeStorageVirtualPath,
    writeNativeStorageFile,
    writeNativeStorageUri,
} from "fl-ui/explorer/storage-bridge";
import { loadSettings } from "com/config/Settings";
import { scheduleIdle } from "fl-ui/explorer/utils";
import { sendViewProtocolMessage } from "com/core/UniformViewTransport";
import { routeCapacitorAppLink } from "boot/capacitor-app-link";
import { inferCwspSkuFromLocation, publicHrefForSku, shouldHandoffViewToSibling, stashSkuHandoff, takeSkuHandoff } from "com/config/ecosystem-skus";
import { dataUrlToFile, isAndroidLocalShareUri } from "com/routing/channel/sku-ingress";
import {
    classifyOpenKind,
    looksLikePreviewableBinary,
    rememberOpenPolicyFromSettings,
    resolveHostOpenPolicy,
    resolveOpenPolicy,
    type OpenChannel
} from "com/config/open-policy";
import {
    pickAuthoritativeTransferFiles,
    textIngressLooksCorrupt,
    validateReadableFileForIngress,
} from "com/core/view-ingress-validation";
import {
    type ViewerColorScheme,
    normalizeViewerSetColorSchemePayload,
    resolveViewerColorSchemePreference,
    resolveViewerOptionsColorScheme
} from "./theme";

// Import fest/fl-ui (e.g. shared markdown utilities elsewhere)
import "@fest-lib/icon";

// @ts-ignore - SCSS import
import style from "./index.scss?inline";

const isIngressSourceToken = (value: string): boolean =>
    value === "launch-queue" ||
    value === "share-target" ||
    value === "clipboard" ||
    value === "pending";

import { attachCodeHighlight, highlightCodeTree, languageFromFilename } from "@fest-lib/fl-ui/markdown/highlight";
import { configureMarkdownRendering, MARKDOWN_SANITIZE_OPTIONS } from "@fest-lib/fl-ui/markdown/render";
import type { AppSettings, MarkdownExtensionRule } from "core/other/config/SettingsTypes";

let markedParserPromise: Promise<(markdown: string) => Promise<string>> | null = null;

const VIEWER_OUTLINE_SESSION_KEY = "rs-viewer-outline";


/** Assigning multi‑MB strings to a <pre> synchronously freezes the tab; defer past this threshold. */
const VIEWER_RAW_TEXTCONTENT_DEFER_CHARS = 96_000;
/** Clipboard read / paste file construction — avoid reading multi‑MB blobs on the main thread. */
const VIEWER_CLIPBOARD_READ_TEXT_MAX_BYTES = 2 * 1024 * 1024;
/** `isBase64Like` / `parseDataUrl` on megabyte strings can stall; plain paste above this skips probe. */
const VIEWER_INGEST_BASE64_PROBE_MAX = 480_000;
/** `innerText` on a huge rendered DOM is extremely expensive. */
const VIEWER_MAX_RENDERED_COPY_CHARS = 600_000;
const SANITIZE_OPTIONS = MARKDOWN_SANITIZE_OPTIONS;
const DEFAULT_MARKDOWN_EXTENSION_FLAGS = "g";
let viewerIconRuntimeInitialized = false;

const ensureViewerIconRuntime = (): void => {
    if (viewerIconRuntimeInitialized) return;
    try {
        ensureStyleSheet();
        reinitializeRegistry();
        viewerIconRuntimeInitialized = true;
    } catch (error) {
        console.warn("[Viewer] Failed to initialize icon runtime:", error);
    }
};

/* WHY: `writeText()` resolves void — callers must not treat `!result?.ok` as failure. */
const readClipboardTextFromDeviceSafe = async (): Promise<string> => {
    try {
        const { readClipboardTextFromDevice } = await import("com/routing/native/clipboard-device");
        const text = await readClipboardTextFromDevice();
        return typeof text === "string" ? text : "";
    } catch {
        return "";
    }
};

const writeClipboardText = async (text: string): Promise<boolean> => {
    try {
        const { writeClipboardTextToDevice } = await import("com/routing/native/clipboard-device");
        await writeClipboardTextToDevice(text);
        return true;
    } catch {
        /* navigator / execCommand below */
    }
    try {
        if (typeof navigator?.clipboard?.writeText === "function") {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        /* gesture lost on Capacitor — last-ditch execCommand */
    }
    try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        return ok;
    } catch {
        return false;
    }
};

type ViewerMarkdownSettings = {
    preset: "default" | "classic" | "compact" | "paper";
    fontFamily: "system" | "sans" | "serif" | "mono";
    fontSizePx: number;
    lineHeight: number;
    contentMaxWidthPx: number;
    printScale: number;
    page: {
        size: "auto" | "A4" | "Letter" | "Legal" | "A5";
        orientation: "portrait" | "landscape";
        marginMm: number;
    };
    modules: {
        typography: boolean;
        lists: boolean;
        tables: boolean;
        codeBlocks: boolean;
        blockquotes: boolean;
        media: boolean;
        printBreaks: boolean;
    };
    plugins: {
        smartTypography: boolean;
        softBreaksAsBr: boolean;
        externalLinksNewTab: boolean;
    };
    customCss: string;
    printCss: string;
    extensions: MarkdownExtensionRule[];
};

const getMarkedParser = async (): Promise<(markdown: string) => Promise<string>> => {
    if (markedParserPromise) return markedParserPromise;
    markedParserPromise = (async () => {
        const { marked } = await import("marked");
        // WHY: shared fence `data-language` + KaTeX live in fl.ui `configureMarkdownRendering`.
        try {
            configureMarkdownRendering();
        } catch (error) {
            console.warn("[ViewerView] markdown configure skipped", error);
        }
        return async (markdown: string) => {
            return await marked.parse(markdown ?? "");
        };
    })();
    return markedParserPromise;
};

/** Warm marked + KaTeX chunk from the app entry; safe no-op if import fails. */
export function warmViewerMarkdownEngine(): void {
    void getMarkedParser().catch(() => { /* optional */ });
}

// ============================================================================
// VIEWER STATE
// ============================================================================

interface ViewerState {
    content: string;
    filename?: string;
    /** Path-bar target; restored after restart unless a route/handoff source wins. */
    source?: string;
    scrollPosition?: number;
}

const STORAGE_KEY = "rs-viewer-state";
const DEFAULT_CONTENT = `# This is content`;
/** Interpret must not paint Latin1 as markdown. Image/PDF preview still uses interpret. */
const HEX_ONLY_NAME = /\.(?:bin|dat|wasm|spv|zip|7z|gz|so|apk|exe|dll|class|o|woff2?)$/i;

type ViewerDefaultMode = "interpret" | "raw" | "hex";
type BinaryPreviewKind = "none" | "image" | "svg" | "pdf" | "binary";
type TextEncodingMode = "auto" | "utf-8" | "latin1" | "windows-1251";

const MARKDOWN_NAME_RE = /\.(?:md|markdown|mdown|mkd|mkdn|mdtxt|mdtext)(?:$|[?#])/i;
const SVG_NAME_RE = /\.svg(?:$|[?#])/i;
const XML_NAME_RE = /\.xml(?:$|[?#])/i;
const RASTER_IMAGE_NAME_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|jxl|tiff?|heic|heif)(?:$|[?#])/i;
const PDF_NAME_RE = /\.pdf(?:$|[?#])/i;
const CODE_TEXT_NAME_RE = /\.(?:txt|text|mdx|html?|xhtml|css|scss|sass|less|json|jsonc|json5|xml|svg|ya?ml|toml|ini|cfg|conf|env|log|csv|tsv|tsx?|jsx?|mjs|cjs|mts|cts|vue|svelte|py|rb|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hpp|cs|php|sh|bash|zsh|fish|sql|graphql|gql|proto|dockerfile|makefile|cmake|gradle|lua|r|dart|scala|clj|ex|exs|erl|hs|ml|fs|pl|pm|vim|patch|diff|rst|tex|bat|ps1)(?:$|[?#])/i;

const basenameOf = (raw: string): string => {
    const clean = String(raw || "").split(/[?#]/)[0] || "";
    return clean.replace(/\\/g, "/").split("/").pop() || clean;
};

const looksLikeMarkdownDocument = (name?: string | null, mime?: string | null): boolean => {
    const type = String(mime || "").toLowerCase();
    return type.includes("markdown") || MARKDOWN_NAME_RE.test(basenameOf(String(name || "")));
};

const looksLikeSvgDocument = (name?: string | null, mime?: string | null, bytes?: Uint8Array | null): boolean => {
    const type = String(mime || "").toLowerCase();
    if (type === "image/svg+xml" || SVG_NAME_RE.test(basenameOf(String(name || "")))) return true;
    if (bytes?.length) {
        const head = new TextDecoder("utf-8", { fatal: false })
            .decode(bytes.subarray(0, Math.min(bytes.length, 512)))
            .trimStart()
            .toLowerCase();
        return head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"));
    }
    return false;
};

const looksLikeXmlDocument = (name?: string | null, mime?: string | null, bytes?: Uint8Array | null): boolean => {
    if (looksLikeSvgDocument(name, mime, bytes)) return false;
    const type = String(mime || "").toLowerCase();
    if (type === "application/xml" || type === "text/xml" || XML_NAME_RE.test(basenameOf(String(name || "")))) {
        return true;
    }
    if (bytes?.length) {
        const head = new TextDecoder("utf-8", { fatal: false })
            .decode(bytes.subarray(0, Math.min(bytes.length, 256)))
            .trimStart()
            .toLowerCase();
        return head.startsWith("<?xml");
    }
    return false;
};

const looksLikeRasterImage = (name?: string | null, mime?: string | null): boolean => {
    const type = String(mime || "").toLowerCase();
    if (type === "image/svg+xml") return false;
    if (type.startsWith("image/")) return true;
    return RASTER_IMAGE_NAME_RE.test(basenameOf(String(name || "")));
};

const looksLikePdf = (name?: string | null, mime?: string | null): boolean => {
    const type = String(mime || "").toLowerCase();
    return type === "application/pdf" || PDF_NAME_RE.test(basenameOf(String(name || "")));
};

const looksLikeTextMimeOrName = (name?: string | null, mime?: string | null): boolean => {
    const type = String(mime || "").toLowerCase();
    if (
        type.startsWith("text/") ||
        type === "application/json" ||
        type.includes("json") ||
        type.includes("xml") ||
        type.includes("javascript") ||
        type.includes("typescript") ||
        type.includes("yaml") ||
        type.includes("x-sh") ||
        type.includes("x-python")
    ) {
        return true;
    }
    return CODE_TEXT_NAME_RE.test(basenameOf(String(name || "")));
};

const bytesLookTextual = (bytes?: Uint8Array | null): boolean => {
    if (!bytes?.length) return true;
    const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
    for (let i = 0; i < sample.length; i++) if (sample[i] === 0) return false;
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(sample);
        return true;
    } catch {
        /* not UTF-8 — check printable ratio for legacy single-byte text */
    }
    let printable = 0;
    for (let i = 0; i < sample.length; i++) {
        const b = sample[i];
        if (b === 9 || b === 10 || b === 12 || b === 13 || (b >= 32 && b < 127) || b >= 160) printable++;
    }
    return printable / sample.length >= 0.85;
};

const decodeTextBytes = (bytes: Uint8Array): string => {
    try {
        if (!bytes.length) return "";
        if (bytesAreUtf8Text(bytes)) return new TextDecoder("utf-8").decode(bytes);
        try {
            return new TextDecoder("windows-1251").decode(bytes);
        } catch {
            return new TextDecoder("latin1").decode(bytes);
        }
    } catch {
        return "";
    }
};

const defaultViewerModeForDocument = (opts: {
    name?: string | null;
    mime?: string | null;
    bytes?: Uint8Array | null;
    imageDefaultMode?: "preview" | "hex";
}): ViewerDefaultMode => {
    const name = opts.name || "";
    const mime = opts.mime || "";
    const bytes = opts.bytes || null;
    if (looksLikeSvgDocument(name, mime, bytes) || looksLikeXmlDocument(name, mime, bytes)) return "raw";
    if (looksLikeMarkdownDocument(name, mime)) return "interpret";
    if (looksLikeRasterImage(name, mime)) return opts.imageDefaultMode === "hex" ? "hex" : "interpret";
    if (looksLikePdf(name, mime)) return "hex";
    if (HEX_ONLY_NAME.test(basenameOf(name))) return "hex";
    if (looksLikeTextMimeOrName(name, mime) || bytesLookTextual(bytes)) return "raw";
    return "hex";
};

const binaryPreviewKindForDocument = (opts: {
    name?: string | null;
    mime?: string | null;
    bytes?: Uint8Array | null;
}): BinaryPreviewKind => {
    if (looksLikeSvgDocument(opts.name, opts.mime, opts.bytes)) return "svg";
    if (looksLikeRasterImage(opts.name, opts.mime)) return "image";
    if (looksLikePdf(opts.name, opts.mime)) return "pdf";
    return "binary";
};

const latin1BytesOrNull = (text: string): Uint8Array | null => {
    const raw = String(text || "");
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
        const c = raw.charCodeAt(i);
        if (c > 255) return null;
        out[i] = c;
    }
    return out;
};

const toFetchableMarkdownUrl = (candidate: string): string => {
    try {
        const url = new URL(candidate);
        const host = url.hostname.replace(/^www\./i, "").toLowerCase();
        if (host !== "github.com") return candidate;
        const md = /\.(?:md|markdown|mdown|mkd|mkdn|mdtxt|mdtext)(?:$|[?#])/i;
        const blob = url.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
        if (blob && md.test(blob[3])) {
            return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`;
        }
        const rawPath = url.pathname.match(/^\/([^/]+)\/([^/]+)\/raw\/(.+)$/i);
        if (rawPath && md.test(rawPath[3])) {
            return `https://raw.githubusercontent.com/${rawPath[1]}/${rawPath[2]}/${rawPath[3]}`;
        }
        return candidate;
    } catch {
        return candidate;
    }
};

// ============================================================================
// VIEWER OPTIONS
// ============================================================================

export interface ViewerOptions extends BaseViewOptions {
    /** Light / dark / system — also read from `params.colorScheme` / `params.theme` when unset. */
    colorScheme?: ViewerColorScheme;
    /** Initial markdown content */
    initialContent?: string;
    /** Filename for display */
    filename?: string;
    /** Enable editing mode */
    editable?: boolean;
    /** Enable print view */
    content?: string;
    /** Title for display */
    title?: string;
    /** Callback when content changes */
    onContentChange?: (content: string) => void;
    /** Callback when copy action is triggered */
    onCopy?: (content: string) => void;
    /** Callback when download action is triggered */
    onDownload?: (content: string, filename?: string) => void;
    /** Callback to attach content to work center */
    onAttachToWorkCenter?: (content: string) => void;
    /** Callback to print content */
    onPrint?: (content: string) => void;
    /** Callback to open file */
    onOpen?: () => void;
    /** Source URL/path used to resolve relative markdown resources */
    source?: string;
}

// ============================================================================
// VIEWER VIEW IMPLEMENTATION
// ============================================================================

// Must register before `new ViewerView()` — HTMLElement subclasses throw Illegal constructor otherwise.
// Distinct from shell host tag `cw-view-viewer` (ViewHostElement); this tag is only for CE construction.
// @ts-ignore
export const TAG = "cw-view-viewer";
export const CwViewViewer = createViewConstructor(TAG, (Base: any)=>{
    return class ViewerView extends Base {
    id = "viewer" as const;
    name = "Viewer";
    icon = "eye";

    private options: ViewerOptions;
    private shellContext?: ShellContext;
    private element: HTMLElement | null = null;
    /** When mounted under `cw-view-viewer`, slotted raw/prose are light children of this host. */
    private slotProjectingHost: HTMLElement | null = null;
    private contentRef = ref("");
    /**
     * Plain string SoT for paint. WHY: `contentRef.value` can read back "" on Capacitor
     * after a write (CE + object.ts ref) — that always painted Empty document.
     */
    private lastGoodBody = DEFAULT_CONTENT;
    private userClearedDocument = false;
    /** Single subscription: `affected()` returns a disposer — re-render without dispose stacks callbacks on stale DOM refs. */
    private contentRefSubscriptionDispose: (() => void) | undefined | null = null;
    private renderSeq = 0;
    /** Bumped on every open (path, drop, pick) so a stale URL fetch cannot restore the loading placeholder. */
    private openEpoch = 0;
    private stateManager = createViewState<ViewerState>(STORAGE_KEY);
    private _sheet: CSSStyleSheet | null = null;
    private pasteController: AbortController | null = null;
    private menuController: AbortController | null = null;
    private documentOpenListener: ((ev: Event) => void) | null = null;
    private shareIntentListener: ((ev: Event) => void) | null = null;
    private visibilityOpenListener: (() => void) | null = null;
    private pageHideListener: (() => void) | null = null;
    private capacitorOpenPull: Promise<void> = Promise.resolve();
    /** Image/PDF opened before the render slot exists — paint after `render()`. */
    private pendingBinaryPreview: File | null = null;
    /** INVARIANT: markdown `contentRef` must not overwrite an in-place image/PDF. */
    private binaryPreviewActive = false;
    private binaryPreviewKind: BinaryPreviewKind = "none";
    private currentMimeType = "";
    private currentTextEncoding: TextEncodingMode = "auto";
    private previewObjectUrl: string | null = null;
    /** Whole-page drag/drop when the viewer is standalone (captures misses on shell padding). */
    private windowDnDController: AbortController | null = null;
    private isViewVisible = false;
    private isPointerInView = false;
    private sourceUrl: string | null = null;
    private pathHistory: string[] = [];
    private pathHistoryIndex = -1;
    private suppressPathHistory = false;
    /** Last `mountPickedDirectory` prefix (`/mounts/md-xxx/`) for ASSETS re-resolve. */
    private boundMountRoot: string | null = null;
    private boundDirectory: FileSystemDirectoryHandle | null = null;
    /** INVARIANT: RAW `pre > code` is the draft; flush before copy / save / render. */
    private viewMode: "raw" | "hex" | "interpret" = "interpret";
    private rawEditorDirty = false;
    private hexEditorDirty = false;
    private lastGoodBytes = new Uint8Array(0);
    /** WHY: hex / binary open must Save the byte buffer, not a UTF-8 re-encode. */
    private preferByteSave = false;
    /** WHY: assignRaw + highlight fires `input` — must not mark dirty mid-paint. */
    private paintingRaw = false;
    private rememberedSaveHandle: FileSystemFileHandle | null = null;
    private rememberedNativeWriteUri: string | null = null;
    /** Share/launch sidecar images keyed by basename and relative name. */
    private sidecarAssets = new Map<string, File>();
    private assetObjectUrls: string[] = [];
    private sourceObserver: { disconnect?: () => void } | null = null;
    private boundFsChangeTimer: (() => void) | null = null;
    private customSheet: CSSStyleSheet | null = null;
    private userStyleModules: { screenCss: string; printCss: string } = { screenCss: "", printCss: "" };
    private markdownSettings: ViewerMarkdownSettings = {
        preset: "default",
        fontFamily: "system",
        fontSizePx: 16,
        lineHeight: 1.7,
        contentMaxWidthPx: 860,
        printScale: 1,
        page: {
            size: "auto",
            orientation: "portrait",
            marginMm: 12
        },
        modules: {
            typography: true,
            lists: true,
            tables: true,
            codeBlocks: true,
            blockquotes: true,
            media: true,
            printBreaks: true
        },
        plugins: {
            smartTypography: false,
            softBreaksAsBr: false,
            externalLinksNewTab: true
        },
        customCss: "",
        printCss: "",
        extensions: []
    };
    private markdownSettingsPromise: Promise<void> | null = null;
    /** Table of contents for rendered markdown; persisted for the tab session. */
    private outlineVisible = false;
    /** Document theme lock for `html[data-theme]` (see `index.scss` / `theme.ts`). */
    private viewerColorScheme: ViewerColorScheme = "system";
    private documentThemeSnapshot: { prevAttr: string | null; prevInlineCs: string } | null = null;

    private disposeContentRefSubscription(): void {
        try {
            this.contentRefSubscriptionDispose?.();
        } catch {
            /* noop */
        }
        this.contentRefSubscriptionDispose = null;
    }

    /**
     * Subscribe to reactive content updates for the **current** render targets only.
     * WHY: Repeated `render()` / host remounts must not leave prior `affected` handlers
     * calling `renderMarkdown` into detached nodes (stale paints / race with new opens).
     */
    private subscribeContentRefToCurrentTargets(
        renderTarget: HTMLElement | null,
        rawTarget: HTMLElement | null
    ): void {
        this.disposeContentRefSubscription();
        const dispose = affected(this.contentRef, () => {
            if (renderTarget) {
                this.renderMarkdown(this.paintBody(), renderTarget, rawTarget);
            }
            /* WHY: saveState here flushed an empty raw host (highlight `input`) over the file. */
        });
        this.contentRefSubscriptionDispose = typeof dispose === "function" ? () => { dispose(); } : null;
    }

    lifecycle: ViewLifecycle = {
        onMount: () => this.onMount(),
        onUnmount: () => this.onUnmount(),
        onShow: () => this.onShow(),
        onHide: () => this.onHide(),
        onRefresh: () => this.onRefresh()
    };

    constructor(options: ViewerOptions = {}) {
        super();
        this.options = options;
        this.shellContext = options.shellContext;
        this.sourceUrl = this.normalizeSourceUrl(options.source);
        this.markdownSettingsPromise = this.loadMarkdownSettings();
        try {
            this.outlineVisible = globalThis.sessionStorage?.getItem(VIEWER_OUTLINE_SESSION_KEY) === "1";
        } catch {
            this.outlineVisible = false;
        }

        this.syncViewerColorSchemeFromOptions();

        /* WHY: applyRouteParams (share / SKU handoff) must win over the last saved document. */
        const savedState = this.stateManager.load();
        const savedBody = String(savedState?.content || "").trim();
        const initial = String(options.initialContent || savedBody || DEFAULT_CONTENT);
        this.lastGoodBody = initial.trim() ? initial : DEFAULT_CONTENT;
        this.lastGoodBytes = new TextEncoder().encode(this.lastGoodBody);
        this.contentRef.value = this.lastGoodBody;
        if (!options.filename && savedState?.filename) this.options.filename = savedState.filename;
        if (!options.source && savedState?.source && !isIngressSourceToken(savedState.source)) {
            this.sourceUrl = this.normalizeSourceUrl(savedState.source);
            this.options.source = savedState.source;
        }
        this.applyRouteParams(options.params);
    }

    render = function (options?: ViewOptions): HTMLElement {
        ensureViewerIconRuntime();
        this.slotProjectingHost = null;
        if (options) {
            this.options = { ...this.options, ...options };
            this.shellContext = options.shellContext || this.shellContext;
            this.applyRouteParams(options.params);
        }
        this.syncViewerColorSchemeFromOptions();

        this._sheet = loadAsAdopted(style) as CSSStyleSheet;
        this.element = this.createViewerShellElement();

        const renderTarget = this.element.querySelector("[data-render-target]") as HTMLElement | null;
        const rawTarget = this.element.querySelector("[data-raw-target]") as HTMLElement | null;
        this.setupEventHandlers(rawTarget || undefined);
        this.syncOutlineToolbarState();
        this.syncToolbarDocumentTitle();
        this.syncViewerViewMode();

        this.flushPendingBinaryPreview();
        if (!this.binaryPreviewActive && renderTarget) {
            this.renderMarkdown(this.paintBody(), renderTarget, rawTarget);
        }

        this.subscribeContentRefToCurrentTargets(renderTarget, rawTarget);

        this.refreshDocumentTheme();
        this.syncOpenedPath(this.sourceUrl);
        /* WHY: shell `render()` is the Capacitor first paint — do not wait only for onShow. */
        void this.pullCapacitorPendingOpen().then(() => this.reloadNativeSourceIfEmpty());
        return this.element;
    }

    /**
     * Shell cache path: {@link ShellBase.loadView} may return an already-connected root without calling {@link render}.
     * Re-merge shell context and route params, then repaint — avoids stale markdown when reopening the viewer.
     */
    shellNavigateHydrate(options?: ViewOptions, _initialData?: unknown): void {
        if (!this.element?.isConnected) return;
        if (options) {
            this.options = { ...this.options, ...options };
            this.shellContext = options.shellContext || this.shellContext;
            if (options.params !== undefined) {
                this.applyRouteParams(options.params);
            }
            this.syncViewerColorSchemeFromOptions();
        }
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        const rawTarget = this.queryViewerSlotted("[data-raw-target]") as HTMLElement | null;
        if (renderTarget) {
            this.subscribeContentRefToCurrentTargets(renderTarget, rawTarget);
            this.renderMarkdown(this.paintBody(), renderTarget, rawTarget);
        }
        this.syncOutlineToolbarState();
        this.syncToolbarDocumentTitle();
        this.syncViewerViewMode();
        this.refreshDocumentTheme();
        this.syncOpenedPath(this.sourceUrl);
    }

    /**
     * Mount under `<cw-view-viewer>`: chrome in shadow, raw + rendered bodies in light DOM (slotted).
     */
    renderIntoWebComponentHost(host: HTMLElement, options?: ViewOptions): void {
        ensureViewerIconRuntime();
        if (options) {
            this.options = { ...this.options, ...options };
            this.shellContext = options.shellContext || this.shellContext;
            this.applyRouteParams(options.params);
        }
        this.syncViewerColorSchemeFromOptions();

        this.slotProjectingHost = host;
        this._sheet ??= loadAsAdopted(style) as CSSStyleSheet;
        this.element = this.createViewerShellElement();
        host.replaceChildren(this.element);
        const pre = host.querySelector("[data-raw-target]") as HTMLElement | null;
        const prose = host.querySelector("[data-render-target]") as HTMLElement | null;
        host.setAttribute("data-view-id", "viewer");
        host.toggleAttribute("data-cw-view-host", true);

        this.syncAdoptedSheetsToShadow();

        const renderTarget = prose;
        const rawTarget = pre;
        this.setupEventHandlers(rawTarget || undefined);
        this.syncOutlineToolbarState();
        this.syncToolbarDocumentTitle();
        this.syncViewerViewMode();

        this.flushPendingBinaryPreview();
        if (!this.binaryPreviewActive && renderTarget) {
            this.renderMarkdown(this.paintBody(), renderTarget, rawTarget);
        }

        this.subscribeContentRefToCurrentTargets(renderTarget, rawTarget);

        this.refreshDocumentTheme();
        this.syncOpenedPath(this.sourceUrl);
        void this.pullCapacitorPendingOpen().then(() => this.reloadNativeSourceIfEmpty());
    }

    getToolbar(): HTMLElement | null {
        // The viewer has its own embedded toolbar
        // Return null to not use shell's toolbar slot
        return null;
    }

    /**
     * Update the displayed content
     */
    setContent(content: string, filename?: string, source?: string | null): void {
        if (filename) {
            this.options.filename = filename;
        }
        if (source !== undefined) {
            const next = this.normalizeSourceUrl(source);
            if (next !== this.sourceUrl) {
                this.rememberedSaveHandle = null;
                this.rememberedNativeWriteUri = null;
            }
            this.sourceUrl = next;
            this.options.source = source || undefined;
        }
        this.rawEditorDirty = false;
        this.rememberPaintBody(content);
        this.contentRef.value = content;
        this.syncToolbarDocumentTitle();
        this.syncOpenedPath(this.sourceUrl);
        /* WHY: `affected(contentRef)` can miss a write (same string, async subscribe). Drop/path must paint now. */
        this.repaintMarkdown();
    }

    private rememberPaintBody(content: string): void {
        const next = String(content ?? "");
        if (!next.trim()) return;
        this.lastGoodBody = next;
        this.lastGoodBytes = new TextEncoder().encode(next);
        this.preferByteSave = false;
        this.userClearedDocument = false;
    }

    /** INVARIANT: Capacitor never paints Empty document from a blank `contentRef` read. */
    private paintBody(): string {
        if (this.userClearedDocument) return String(this.contentRef.value || "");
        const cur = String(this.contentRef.value || "");
        if (cur.trim()) return cur;
        return this.lastGoodBody || DEFAULT_CONTENT;
    }

    private repaintMarkdown(): void {
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        if (!renderTarget) return;
        const rawTarget = this.queryViewerSlotted("[data-raw-target]") as HTMLElement | null;
        this.renderMarkdown(this.paintBody(), renderTarget, rawTarget);
    }

    /**
     * Apply markdown read from transports (file/url/message). Blocks obvious binary/mojibake before mutating reactive content (`contentRef`).
     */
    private ingestOpenedMarkdownBody(
        body: string,
        filename?: string,
        source?: string | null,
        preferredMode?: ViewerDefaultMode,
        encoding?: TextEncodingMode,
        sourceBytes?: Uint8Array
    ): void {
        this.currentTextEncoding = normalizeHexEncoding(encoding || "auto");
        this.binaryPreviewActive = false;
        this.binaryPreviewKind = "none";
        this.currentMimeType = "";
        this.pendingBinaryPreview = null;
        if (!String(body || "").trim()) return;
        if (body.length > 0 && textIngressLooksCorrupt(body)) {
            /* WHY: warning markdown used to replace lastGoodBytes — HEX then showed the warning. */
            const name = String(filename || "");
            const recovered = latin1BytesOrNull(body);
            if (recovered && looksLikePreviewableBinary({ name })) {
                void this.paintSharedIngressFile(
                    new File([recovered], name || "file.bin", { type: "application/octet-stream" }),
                    name,
                    source ?? null
                );
                return;
            }
            if (recovered) {
                this.adoptBytes(recovered);
                if (filename) this.options.filename = filename;
                if (source !== undefined && source !== null) {
                    this.sourceUrl = this.normalizeSourceUrl(source);
                    this.options.source = source;
                    this.syncOpenedPath(this.sourceUrl);
                }
                this.viewMode = "hex";
                this.applyViewSurfaces();
                this.paintHexFromBytes();
                this.showMessage("Use HEX");
                return;
            }
            this.showMessage("Use HEX");
            this.viewMode = "hex";
            this.applyViewSurfaces();
            return;
        }
        const kindName = String(filename || source || "").trim();
        const defaultMode: ViewerDefaultMode =
            preferredMode ||
            (kindName
                ? looksLikeMarkdownDocument(filename || source, "")
                    ? "interpret"
                    : looksLikeTextMimeOrName(filename || source, "")
                      ? "raw"
                      : defaultViewerModeForDocument({ name: kindName, bytes: new TextEncoder().encode(body) })
                : "interpret");
        this.viewMode = defaultMode;
        this.setContent(body, filename, source ?? undefined);
        const raw = this.rawEditorEl();
        if (isRawEditorHost(raw)) {
            raw.setEncoding(this.currentTextEncoding, false);
            raw.value = body;
        }
        if (sourceBytes) {
            this.lastGoodBytes = sourceBytes;
        } else if (this.currentTextEncoding !== "auto" && this.currentTextEncoding !== "utf-8") {
            this.lastGoodBytes = encodeTextWithEncoding(body, this.currentTextEncoding);
        }
        this.applyViewSurfaces(this.rawEditorEl(), this.queryViewerSlotted("[data-render-target]"));
        if (defaultMode === "interpret") this.repaintMarkdown();
        this.saveState();
    }

    /** Capacitor `document:load` → preview / hex bytes / markdown. */
    private applyCapacitorLoadedDocument(
        doc: {
            content: string;
            name: string;
            mime?: string;
            hex?: string;
            binary?: boolean;
            uri?: string;
            virtualPath?: string;
        },
        filename?: string
    ): void {
        const source = doc.virtualPath || doc.uri || null;
        const file = fileFromCapacitorDocument({
            content: doc.content,
            name: filename || doc.name,
            mime: doc.mime || "application/octet-stream",
            hex: doc.hex,
            binary: doc.binary,
            uri: doc.uri,
            virtualPath: doc.virtualPath
        });
        const asBinary =
            Boolean(doc.hex || doc.binary)
            || looksLikePreviewableBinary({ name: filename || doc.name, type: doc.mime });
        if (asBinary && file) {
            void this.paintSharedIngressFile(file, filename || doc.name, source);
            this.rememberOpenedWriteBack(doc.uri || null, doc.virtualPath || null);
            if (source) this.syncOpenedPath(source);
            return;
        }
        const name = filename || doc.name;
        const bytes = new TextEncoder().encode(String(doc.content || ""));
        const preferred = defaultViewerModeForDocument({
            name,
            mime: doc.mime || "",
            bytes,
            imageDefaultMode: "preview"
        });
        this.ingestOpenedMarkdownBody(doc.content, name, source, preferred === "hex" ? "raw" : preferred);
        this.rememberOpenedWriteBack(doc.uri || null, doc.virtualPath || null);
        if (source) this.syncOpenedPath(source);
    }

    /**
     * Get current content
     */
    getContent(): string {
        return this.flushRawEditor();
    }

    /** Imperative theme — persists on view options; drives `html[data-theme]` for viewer CSS. */
    setViewerColorScheme(mode: ViewerColorScheme): void {
        this.viewerColorScheme = mode;
        (this.options as ViewerOptions).colorScheme = mode;
        this.refreshDocumentTheme();
    }

    // ========================================================================
    // PRIVATE METHODS
    // ========================================================================

    private refreshDocumentTheme(): void {
        if (typeof document === "undefined") return;
        this.applyViewerDocumentTheme(this.viewerColorScheme);
        this.bakeViewerScreenColors();
    }

    /** WHY: snapshot `color-mix` / token colors for `@media screen`; print keeps the live sheet. */
    private bakeViewerScreenColors(): void {
        const shell = this.element;
        if (shell instanceof HTMLElement) scheduleBakeScreenColors(shell);
        const prose = this.queryViewerSlotted("[data-render-target]");
        if (prose instanceof HTMLElement && prose !== shell) scheduleBakeScreenColors(prose);
    }

    private unbakeViewerScreenColors(): void {
        const shell = this.element;
        if (shell instanceof HTMLElement) unbakeScreenColors(shell);
        const prose = this.queryViewerSlotted("[data-render-target]");
        if (prose instanceof HTMLElement && prose !== shell) unbakeScreenColors(prose);
    }

    private applyViewerDocumentTheme(mode: ViewerColorScheme): void {
        const html = document.documentElement;
        /*
         * WHY: Default `system` must NOT re-resolve only from `prefers-color-scheme` on <html>.
         * Shell chrome (e.g. minimal `.app-shell[data-theme]`) follows Settings + `syncBrowserChromeTheme`;
         * overwriting `documentElement` here caused pinned light + OS-dark splits — markdown stayed dark and
         * toolbar missed `html[data-theme="light"]` fixes (low contrast).
         * OS/auto updates already flow through `ShellBase.applyTheme` when appearance.theme is `auto`.
         */
        if (mode === "system") return;
        if (!this.documentThemeSnapshot) {
            this.documentThemeSnapshot = {
                prevAttr: html.getAttribute("data-theme"),
                prevInlineCs: html.style.getPropertyValue("color-scheme")
            };
        }
        const resolved = resolveViewerColorSchemePreference(mode);
        html.setAttribute("data-theme", resolved);
        html.style.setProperty("color-scheme", resolved);
    }

    private restoreViewerDocumentTheme(): void {
        const snap = this.documentThemeSnapshot;
        this.documentThemeSnapshot = null;
        if (!snap || typeof document === "undefined") return;
        const html = document.documentElement;
        if (snap.prevAttr === null || snap.prevAttr === "") html.removeAttribute("data-theme");
        else html.setAttribute("data-theme", snap.prevAttr);
        const prevCs = snap.prevInlineCs.trim();
        if (!prevCs) html.style.removeProperty("color-scheme");
        else html.style.setProperty("color-scheme", snap.prevInlineCs);
    }

    /** Prefer `options.colorScheme` over `params.theme` / `params.colorScheme` (see {@link resolveViewerOptionsColorScheme}). */
    private syncViewerColorSchemeFromOptions(): void {
        const s = resolveViewerOptionsColorScheme(this.options as ViewerOptions);
        if (s) this.viewerColorScheme = s;
    }

    private createViewerShellElement(): HTMLElement {
        const chrome = createViewerChrome();
        const content = H`
            <div class="view-viewer__content" data-viewer-content>
                <div class="cw-view-viewer__prose markdown-body markdown-viewer-content result-content" data-render-target data-cw-viewer-prose></div>
            </div>
        ` as HTMLElement;
        content.prepend(createHexEditorHost(), createRawEditorHost());
        const viewer = H`<div class="view-viewer"></div>` as HTMLElement;
        viewer.append(chrome, content);
        return H`<div class="cw-view-viewer-shell">${viewer}</div>` as HTMLElement;
    }

    private adoptViewerStylesIntoShadowRoot(shadow: ShadowRoot): void {
        const sheet = this._sheet as CSSStyleSheet | null;
        if (!sheet || typeof shadow.adoptedStyleSheets === "undefined") return;
        if (!shadow.adoptedStyleSheets.includes(sheet)) {
            shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
        }
    }

    private syncAdoptedSheetsToShadow(): void {
        const shadow = this.slotProjectingHost?.shadowRoot;
        if (!shadow || typeof shadow.adoptedStyleSheets === "undefined") return;
        const push = (s: CSSStyleSheet | null | undefined) => {
            if (!s) return;
            if (!shadow!.adoptedStyleSheets.includes(s)) {
                shadow!.adoptedStyleSheets = [...shadow!.adoptedStyleSheets, s];
            }
        };
        push(this._sheet as CSSStyleSheet | null);
        push(this.customSheet ?? null);
    }

    private queryViewerSlotted(sel: string): HTMLElement | null {
        const fromHost = this.slotProjectingHost?.querySelector(sel);
        if (fromHost) return fromHost as HTMLElement;
        return (this.element?.querySelector(sel) ?? null) as HTMLElement | null;
    }

    private viewBranchesContain(node: Node | null): boolean {
        if (!node) return false;
        if (this.slotProjectingHost?.contains(node)) return true;
        return Boolean(this.element?.contains(node));
    }

    private viewBranchesHover(): boolean {
        return (
            Boolean(this.slotProjectingHost?.matches(":hover")) ||
            Boolean(this.element?.matches(":hover"))
        );
    }

    /** Syncs raw/hex/interpret layout. `data-raw` stays for existing CSS; hex uses `data-view-mode`. */
    private syncViewerViewMode(): void {
        const raw = this.viewMode === "raw";
        const hex = this.viewMode === "hex";
        const shell = this.element;
        if (shell?.classList.contains("cw-view-viewer-shell")) {
            shell.toggleAttribute("data-raw", raw);
            if (hex) shell.setAttribute("data-view-mode", "hex");
            else shell.removeAttribute("data-view-mode");
            const content = shell.querySelector("[data-viewer-content]");
            if (raw) content?.setAttribute("data-raw", "");
            else content?.removeAttribute("data-raw");
        }
        this.slotProjectingHost?.toggleAttribute("data-raw", raw);
        if (hex) this.slotProjectingHost?.setAttribute("data-view-mode", "hex");
        else this.slotProjectingHost?.removeAttribute("data-view-mode");
        const frame = this.slotProjectingHost?.querySelector("cw-markdown-view-frame");
        frame?.toggleAttribute("data-raw", raw);
        if (hex) frame?.setAttribute("data-view-mode", "hex");
        else frame?.removeAttribute("data-view-mode");
        this.syncToolbarModeGroups(this.viewMode !== "interpret");
        this.syncViewTabs();
    }

    private syncViewTabs(): void {
        const roots: ParentNode[] = [];
        if (this.element) roots.push(this.element);
        if (this.slotProjectingHost) roots.push(this.slotProjectingHost);
        const hexOnly = this.isHexOnlyDocument();
        for (const root of roots) {
            root.querySelectorAll<HTMLButtonElement>("[data-viewer-tabs] [data-action='set-view-mode']").forEach((btn) => {
                const mode = btn.dataset.viewMode;
                const on = mode === this.viewMode;
                btn.setAttribute("aria-selected", on ? "true" : "false");
                const disableInterpret = hexOnly && mode === "interpret" && !this.binaryPreviewActive;
                btn.disabled = disableInterpret;
            });
        }
    }

    /* WHY: unlayered `.toolbar-left { display:flex }` beats layered hide; Capacitor
     * chrome is light DOM so `:host([data-raw])` in the adopted sheet never matches. */
    private syncToolbarModeGroups(raw: boolean): void {
        const mode = raw ? "edit" : "view";
        const roots: ParentNode[] = [];
        if (this.element) roots.push(this.element);
        if (this.slotProjectingHost) roots.push(this.slotProjectingHost);
        const shadow = this.slotProjectingHost?.shadowRoot;
        if (shadow) roots.push(shadow);
        for (const root of roots) {
            const bar = root.querySelector("[data-viewer-toolbar]");
            if (!(bar instanceof HTMLElement)) continue;
            bar.dataset.toolbarMode = mode;
            bar.querySelectorAll<HTMLElement>("[data-toolbar-mode]").forEach((el) => {
                const on = el.dataset.toolbarMode === mode;
                el.hidden = !on;
                el.style.setProperty("display", on ? "flex" : "none", "important");
            });
        }
    }

    private syncOutlineToolbarState(): void {
        const toolbar = this.element?.querySelector("[data-viewer-toolbar]");
        const btn = toolbar?.querySelector<HTMLButtonElement>('[data-action="toggle-outline"]');
        if (btn) {
            btn.setAttribute("aria-pressed", this.outlineVisible ? "true" : "false");
        }
    }

    private slugifyHeadingId(text: string, used: Set<string>): string {
        const base =
            (text || "")
                .trim()
                .toLowerCase()
                .replace(/\s+/g, "-")
                .replace(/[^a-z0-9\u00c0-\u024f-]+/gi, "-")
                .replace(/^-+|-+$/g, "") || "section";
        let id = base;
        let n = 0;
        while (used.has(id)) {
            n += 1;
            id = `${base}-${n}`;
        }
        used.add(id);
        return id;
    }

    private refreshDocumentOutline(nav: HTMLElement, proseRoot: HTMLElement): void {
        nav.hidden = !this.outlineVisible;
        nav.innerHTML = "";
        if (!this.outlineVisible) return;

        const headings = Array.from(proseRoot.querySelectorAll("h1,h2,h3,h4,h5,h6")) as HTMLElement[];
        if (headings.length === 0) {
            nav.innerHTML = `<div class="view-viewer__outline-empty" role="status">No headings in document</div>`;
            return;
        }

        const used = new Set<string>();
        const list = document.createElement("ul");
        list.className = "view-viewer__outline-list";

        for (const h of headings) {
            let id = (h.id || "").trim();
            if (!id) {
                id = this.slugifyHeadingId(h.textContent || "", used);
                h.id = id;
            } else {
                used.add(id);
            }
            const li = document.createElement("li");
            li.className = `view-viewer__outline-item view-viewer__outline--h${h.tagName.slice(1)}`;
            const a = document.createElement("a");
            a.href = `#${id}`;
            a.textContent = (h.textContent || "").trim() || id;
            li.appendChild(a);
            list.appendChild(li);
        }
        nav.appendChild(list);
    }

    private setOutlineVisible(visible: boolean): void {
        this.outlineVisible = visible;
        try {
            if (visible) {
                globalThis.sessionStorage?.setItem(VIEWER_OUTLINE_SESSION_KEY, "1");
            } else {
                globalThis.sessionStorage?.removeItem(VIEWER_OUTLINE_SESSION_KEY);
            }
        } catch {
            /* ignore */
        }
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        if (renderTarget) {
            const nav = renderTarget.querySelector(":scope > nav.view-viewer__outline") as HTMLElement | null;
            const root = renderTarget.querySelector(":scope > .view-viewer__md-root") as HTMLElement | null;
            if (nav && root) {
                this.refreshDocumentOutline(nav, root);
            } else if (nav) {
                nav.hidden = !visible;
            }
        }
        this.syncOutlineToolbarState();
    }

    private renderMarkdown(content: string, renderTarget: HTMLElement, rawTarget?: HTMLElement | null): void {
        if (!renderTarget || this.binaryPreviewActive) return;
        const seq = ++this.renderSeq;

        const looksLikeHtmlDocument = (text: string): boolean => {
            const t = (text || "").trimStart().toLowerCase();
            if (t.startsWith("<!doctype html")) return true;
            if (t.startsWith("<html")) return true;
            if (t.startsWith("<head")) return true;
            if (t.startsWith("<body")) return true;
            if (t.startsWith("<?xml") && t.includes("<html")) return true;
            return false;
        };

        const endBusy = (): void => {
            if (seq !== this.renderSeq) return;
            renderTarget.removeAttribute("aria-busy");
            renderTarget.removeAttribute("data-md-state");
        };

        // Raw source: huge strings synchronously block layout; defer DOM write.
        if (rawTarget) {
            const c = content || "";
            const assignRaw = (): void => {
                if (seq !== this.renderSeq) return;
                /* WHY: RAW is editable — never clobber the draft while the caret is in the source. */
                if (this.rawEditorDirty && this.rawEditorHasFocus(rawTarget)) {
                    return;
                }
                const lang = languageFromFilename(this.options.filename || this.sourceUrl || "");
                if (isRawEditorHost(rawTarget)) {
                    this.paintingRaw = true;
                    try {
                        /* PERF: binary paints via decoded text; keep selected encoding in sync. */
                        rawTarget.setEncoding(this.currentTextEncoding, false);
                        rawTarget.value = this.preferByteSave
                            ? decodeBytesWithEncoding(this.lastGoodBytes, this.currentTextEncoding)
                            : c;
                        if (!this.preferByteSave && c.length <= 48_000) {
                            try {
                                rawTarget.highlight(lang);
                            } catch (error) {
                                console.warn("[ViewerView] raw highlight skipped", error);
                            }
                        }
                    } finally {
                        this.paintingRaw = false;
                    }
                    return;
                }
                const rawPaint = this.preferByteSave ? bytesToLatin1(this.lastGoodBytes) : c;
                let paintHost = rawTarget.matches("code")
                    ? rawTarget
                    : (rawTarget.querySelector(":scope > code") as HTMLElement | null);
                if (!(paintHost instanceof HTMLElement)) {
                    paintHost = document.createElement("code");
                    paintHost.className = "code-highlight-source";
                    paintHost.setAttribute("contenteditable", "plaintext-only");
                    paintHost.setAttribute("spellcheck", "false");
                    rawTarget.replaceChildren(paintHost);
                }
                if (!paintHost.isContentEditable) {
                    paintHost.setAttribute("contenteditable", "plaintext-only");
                }
                this.paintingRaw = true;
                try {
                    if (paintHost.textContent !== rawPaint) paintHost.textContent = rawPaint;
                    try {
                        /* WHY: raw </> is the whole document — a gutter overlay + RO
                         * rewrites line-height while the editor is hidden, then pumps height every frame. */
                        attachCodeHighlight(paintHost, { language: lang, lineNumbers: false });
                    } catch (error) {
                        console.warn("[ViewerView] raw highlight skipped", error);
                    }
                } finally {
                    this.paintingRaw = false;
                }
            };
            if (c.length > VIEWER_RAW_TEXTCONTENT_DEFER_CHARS) {
                scheduleIdle(assignRaw, 120);
            } else {
                assignRaw();
            }
        }

        // Fast path: empty/whitespace content should never run marked/DOMPurify (avoids hangs + flicker).
        let normalized = String(content ?? "");
        if (!normalized.trim() && !this.userClearedDocument) {
            normalized = this.lastGoodBody || DEFAULT_CONTENT;
            content = normalized;
        }
        if (!normalized.trim() && this.viewMode === "interpret") {
            if (seq !== this.renderSeq) return;
            /* WHY: Capacitor WebView treated a blank contentRef as Empty document on every open. */
            if (isNativeStorageAvailable()) {
                this.viewMode = "raw";
                this.applyViewSurfaces(rawTarget, renderTarget);
                renderTarget.removeAttribute("aria-busy");
                this.syncToolbarDocumentTitle();
                return;
            }
            this.applyViewSurfaces(rawTarget, renderTarget);
            renderTarget.removeAttribute("aria-busy");
            renderTarget.setAttribute("data-md-state", "empty");
            renderTarget.innerHTML =
                `<div class="view-viewer__md-empty" role="status">Empty document</div>`;
            this.syncToolbarDocumentTitle();
            return;
        }

        // Auto-switch to raw if it looks like HTML
        const container = this.element?.querySelector(".view-viewer__content");
        if (container && looksLikeHtmlDocument(content || "")) {
            this.viewMode = "raw";
            this.applyViewSurfaces(rawTarget, renderTarget);
            this.syncToolbarDocumentTitle();
            endBusy();
            return;
        }

        if (this.viewMode === "hex") {
            this.applyViewSurfaces(rawTarget, renderTarget);
            this.paintHexFromBytes();
            this.syncToolbarDocumentTitle();
            endBusy();
            return;
        }

        if (this.viewMode === "raw") {
            this.applyViewSurfaces(rawTarget, renderTarget);
            this.syncToolbarDocumentTitle();
            endBusy();
            return;
        }

        if (this.isHexOnlyDocument()) {
            renderTarget.hidden = false;
            this.setRawEditorVisible(false, rawTarget);
            this.setHexEditorVisible(false);
            this.syncViewerViewMode();
            renderTarget.removeAttribute("aria-busy");
            renderTarget.setAttribute("data-md-state", "hex-only");
            renderTarget.innerHTML =
                `<div class="view-viewer__md-empty" role="status">Use HEX</div>`;
            this.syncToolbarDocumentTitle();
            endBusy();
            return;
        }

        this.applyViewSurfaces(rawTarget, renderTarget);

        // Paint a placeholder first, then do plugin work + marked off the critical stack.
        renderTarget.setAttribute("aria-busy", "true");
        renderTarget.setAttribute("data-md-state", "preparing");
        renderTarget.innerHTML = `<div class="view-viewer__md-loading" role="status">Rendering preview…</div>`;

        queueMicrotask(() => {
            if (seq !== this.renderSeq) return;
            try {
                const handleParsed = (html: string) => {
                    if (seq !== this.renderSeq) return;
                    const sanitized = DOMPurify?.sanitize?.((html || "")?.trim?.() || "", SANITIZE_OPTIONS) || "";
                    renderTarget.replaceChildren();
                    const outlineNav = document.createElement("nav");
                    outlineNav.className = "view-viewer__outline";
                    outlineNav.setAttribute("aria-label", "Document outline");
                    const mdRoot = document.createElement("div");
                    mdRoot.className = "view-viewer__md-root";
                    mdRoot.innerHTML = sanitized;
                    this.captureOriginalRelRefs(mdRoot);
                    renderTarget.append(outlineNav, mdRoot);
                    try {
                        highlightCodeTree(mdRoot);
                    } catch (error) {
                        console.warn("[ViewerView] code highlight skipped", error);
                    }
                    if (this.hasBoundAssets()) void this.applyBoundProvideBlobs(mdRoot);
                    this.applyRenderedLinkBehavior(mdRoot);
                    this.watchVirtualSource(this.sourceUrl);
                    this.refreshDocumentOutline(outlineNav, mdRoot);
                    this.syncOutlineToolbarState();
                    this.syncToolbarDocumentTitle(mdRoot);
                    endBusy();
                    console.log("[ViewerView] Markdown rendered successfully");
                };

                const handleError = (error: unknown) => {
                    if (seq !== this.renderSeq) return;
                    console.error("[ViewerView] Error rendering markdown:", error);
                    renderTarget.innerHTML = `<div style="color: red; padding: 1rem; background: #fee; border: 1px solid #fcc; border-radius: 4px;">Error parsing markdown: ${(error as any)?.message}</div>`;
                    endBusy();
                };

                const pluginProcessed = this.applyMarkdownPlugins((content || "")?.trim?.() || "");
                const processedContent = this.applyCustomMarkdownExtensions(pluginProcessed);
                getMarkedParser()
                    .then((parse) => parse(processedContent))
                    .then(handleParsed)
                    .catch(handleError);
            } catch (error) {
                console.error("[ViewerView] Error rendering markdown:", error);
                renderTarget.innerHTML = `<div style="color: red; padding: 1rem; background: #fee; border: 1px solid #fcc; border-radius: 4px;">Error parsing markdown: ${(error as any)?.message}</div>`;
                endBusy();
            }
        });
    }

    private normalizeSourceUrl(source?: string | null): string | null {
        const raw = (source || "").trim();
        if (!raw) return null;
        const native = toNativeStorageVirtualPath(raw);
        if (native) return native;
        /* WHY: `new URL(content://…)` re-encodes Material Files FileProvider paths. */
        if (/^(?:content|file):/i.test(raw)) return raw;
        if (isVirtualFsPath(raw)) {
            return raw.startsWith("/") ? raw : `/${raw}`;
        }
        try {
            const url = new URL(raw, globalThis.location.href);
            if (isVirtualFsPath(url.pathname)) return url.pathname;
            return url.toString();
        } catch {
            return null;
        }
    }

    private revokeAssetUrls(): void {
        for (const url of this.assetObjectUrls) {
            try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        }
        this.assetObjectUrls = [];
        if (this.previewObjectUrl) {
            try { URL.revokeObjectURL(this.previewObjectUrl); } catch { /* ignore */ }
            this.previewObjectUrl = null;
        }
    }

    private hasBoundAssets(): boolean {
        return Boolean(this.boundMountRoot || this.boundDirectory || this.sidecarAssets.size);
    }

    private watchVirtualSource(source?: string | null): void {
        this.sourceObserver?.disconnect?.();
        this.sourceObserver = null;
        const attach = (handle: FileSystemHandle | null | undefined) => {
            if (!handle) return;
            this.sourceObserver = observeFileSystemHandle(handle, () => this.scheduleBoundFsRewire());
        };
        // WHY: `provide(/mounts/…/document.md)` is often missing when the picker was `assets/`.
        if (this.boundDirectory) {
            attach(this.boundDirectory);
            return;
        }
        const path = this.normalizeSourceUrl(source);
        if (!path || !isVirtualFsPath(path)) return;
        const mapped = matchMappedRoot(getDir(path));
        if (!mapped || mapped.root === "/" || mapped.root === "/user/" || mapped.root === "/assets/") return;
        void mapped.resolver().then((resolved) => {
            if (resolved instanceof FileSystemDirectoryHandle) attach(resolved);
        }).catch(() => {});
    }

    private scheduleBoundFsRewire(): void {
        if (this.boundFsChangeTimer) this.boundFsChangeTimer();
        this.boundFsChangeTimer = scheduleIdle(() => {
            this.boundFsChangeTimer = null;
            void this.onBoundFsChange();
        }, 50);
    }

    private async onBoundFsChange(): Promise<void> {
        if (this.boundDirectory) {
            try {
                const indexed = await indexDirectoryFiles(this.boundDirectory);
                this.rememberSidecarFiles(indexed.map((row) => {
                    try {
                        Object.defineProperty(row.file, "webkitRelativePath", { value: row.rel });
                    } catch { /* immutable File */ }
                    return row.file;
                }));
            } catch { /* keep last index */ }
        }
        const bound = await this.rewireBoundMedia();
        if (!bound) this.onRefresh();
    }

    private applyRouteParams(params?: Record<string, unknown>): void {
        const bootBag = (() => {
            try {
                const bag = (globalThis as unknown as Record<string, unknown>).__CWSP_CRX_MD_BOOT__;
                if (!bag || typeof bag !== "object") return null;
                delete (globalThis as unknown as Record<string, unknown>).__CWSP_CRX_MD_BOOT__;
                return bag as { content?: string; src?: string; filename?: string };
            } catch {
                return null;
            }
        })();
        if (bootBag?.content?.trim()) {
            this.adoptTextBody(bootBag.content);
            if (bootBag.filename) this.options.filename = bootBag.filename;
            if (bootBag.src) {
                this.sourceUrl = this.normalizeSourceUrl(bootBag.src);
                this.options.source = bootBag.src;
            }
        }
        const handed = takeSkuHandoff("viewer", "document");
        if (handed?.content?.trim()) {
            this.adoptTextBody(handed.content);
            if (handed.filename) this.options.filename = handed.filename;
            if (handed.src) {
                this.sourceUrl = this.normalizeSourceUrl(handed.src);
                this.options.source = handed.src;
            }
        }
        if (!params) return;
        const detachKey = String(params.detachKey || "").trim();
        if (detachKey) {
            try {
                const payloadRaw =
                    globalThis?.sessionStorage?.getItem?.(detachKey) ||
                    globalThis?.localStorage?.getItem?.(detachKey) ||
                    "";
                if (payloadRaw) {
                    const payload = JSON.parse(payloadRaw) as {
                        content?: string;
                        filename?: string;
                        source?: string;
                    };
                    const detachedContent = String(payload?.content || "");
                    if (detachedContent.trim()) {
                        this.adoptTextBody(detachedContent);
                    }
                    if (payload?.filename) {
                        this.options.filename = String(payload.filename);
                    }
                    const detachedSource = String(payload?.source || "");
                    const isExt =
                        typeof globalThis.location !== "undefined" &&
                        globalThis.location.protocol === "chrome-extension:";
                    if (
                        detachedSource.trim() &&
                        !(isExt && /^file:/i.test(detachedSource.trim()))
                    ) {
                        this.sourceUrl = this.normalizeSourceUrl(detachedSource);
                        this.options.source = detachedSource;
                    }
                }
                globalThis?.sessionStorage?.removeItem?.(detachKey);
                globalThis?.localStorage?.removeItem?.(detachKey);
            } catch (error) {
                console.warn("[Viewer] Failed to restore detached payload:", error);
            }
        }
        const hashSource = (() => {
            try {
                const raw = decodeURIComponent(String(globalThis.location?.hash || "").replace(/^#/, "")).trim();
                return /^https?:\/\//i.test(raw) ? raw : "";
            } catch {
                return "";
            }
        })();
        const sourceParam = params.source || params.src || params.path || params.url || hashSource;
        if (sourceParam) {
            const sp = toFetchableMarkdownUrl(String(sourceParam).trim());
            /*
             * WHY: Inline open-link used to route http(s) into this markdown viewer, which
             * fetches the page and tries to render HTML as markdown (GitHub, etc.).
             * Hand web URLs to the iframe browser window instead.
             */
            const looksWeb =
                /^https?:\/\//i.test(sp) ||
                /^\/\//.test(sp) ||
                /^www\./i.test(sp);
            const looksMarkdownFile = /\.(?:md|markdown|txt|mdx)(?:$|[?#])/i.test(sp);
            if (looksWeb && !looksMarkdownFile) {
                const href = /^https?:\/\//i.test(sp)
                    ? sp
                    : /^\/\//.test(sp)
                      ? `https:${sp}`
                      : `https://${sp.replace(/^\/+/, "")}`;
                try {
                    const open =
                        this.shellContext?.openView ||
                        this.shellContext?.navigate ||
                        this.options?.shellContext?.openView ||
                        this.options?.shellContext?.navigate;
                    if (typeof open === "function") {
                        void Promise.resolve(
                            open("browser", {
                                params: { url: href, href },
                                url: href,
                                href
                            } as any)
                        ).catch(() => {
                            /* ignore */
                        });
                        return;
                    }
                } catch (e) {
                    console.warn("[Viewer] redirect web URL to browser failed", e);
                }
            }
            const isExt =
                typeof globalThis.location !== "undefined" &&
                globalThis.location.protocol === "chrome-extension:";
            if (!(isExt && /^file:/i.test(sp))) {
                this.sourceUrl = this.normalizeSourceUrl(sp);
                this.options.source = sp;
            }
        }
        const filenameParam = params.filename || params.name;
        if (filenameParam) {
            this.options.filename = String(filenameParam);
        }
        const contentParam = String(params.content || "");
        if (contentParam.trim()) {
            this.adoptTextBody(contentParam);
        } else if (sourceParam) {
            const rawSrc = String(sourceParam).trim();
            const src = toNativeStorageVirtualPath(rawSrc) || rawSrc;
            if (
                isNativeStorageAvailable()
                && (/^(?:content|file):/i.test(rawSrc) || /^\/(?:sdcard|saf)(?:\/|$)/i.test(src))
            ) {
                void this.openMarkdownFromUrl(rawSrc, filenameParam ? String(filenameParam) : undefined);
            } else if (isVirtualFsPath(src) || /^\/assets(?:\/|$)/i.test(src) || /^\/(?:sdcard|saf)(?:\/|$)/i.test(src) || /^(?:content|file):/i.test(rawSrc)) {
            /* WHY: `/assets/` is not OPFS. provide() fetches same-origin; without this the window stayed on DEFAULT_CONTENT. */
                void (async () => {
                    if (/^\/(?:sdcard|saf)(?:\/|$)/i.test(src)) {
                        try {
                            const { ensureNativeStorageProvide } = await import("fl-ui/explorer/storage-bridge");
                            await ensureNativeStorageProvide();
                        } catch {
                            /* web */
                        }
                    }
                    let file = asProvidedFile(await provide(src).catch(() => null));
                    if (!file && /^(?:content|file):/i.test(rawSrc)) {
                        file = await readNativeStorageUri(rawSrc).catch(() => null);
                    }
                    if (!file && /^\/(?:sdcard|saf)(?:\/|$)/i.test(src)) {
                        try {
                            const { readNativeStorageFile } = await import("fl-ui/explorer/storage-bridge");
                            file = await readNativeStorageFile(src);
                        } catch {
                            file = null;
                        }
                    }
                    if (!(file instanceof File)) {
                        if (/^\/assets(?:\/|$)/i.test(src)) {
                            void this.openMarkdownFromUrl(src, filenameParam ? String(filenameParam) : undefined);
                        }
                        return;
                    }
                    await this.ingestOpenedFile(file, {
                        virtualPath: src,
                        filename: filenameParam ? String(filenameParam) : file.name
                    });
                })();
            } else if (/^https?:\/\//i.test(src) && /\.(?:md|markdown|txt|mdx)(?:$|[?#])/i.test(src)) {
                /* WHY: ?src= used to set sourceUrl and never fetch; GitHub raw then stayed on DEFAULT_CONTENT. */
                const already = String(this.contentRef.value || "").trim();
                const needsFetch = !already || already === DEFAULT_CONTENT || already.startsWith("# No content");
                if (needsFetch) {
                    void this.openMarkdownFromUrl(src, filenameParam ? String(filenameParam) : undefined);
                }
            }
        }
        if (this.element) {
            this.syncToolbarDocumentTitle();
            this.syncOpenedPath(this.sourceUrl);
        }
    }

    /** Toolbar center title span stays empty (no document label in chrome). */
    private syncToolbarDocumentTitle(_mdRoot?: Element | null): void {
        const titleEl = this.element?.querySelector("[data-viewer-toolbar-title]") as HTMLElement | null;
        if (!titleEl) return;
        titleEl.textContent = "";
        titleEl.removeAttribute("title");
    }

    private isUnsafeProtocol(value: string): boolean {
        return /^(?:javascript|vbscript|data:text\/html)/i.test((value || "").trim());
    }

    /**
     * Markdown/HTML sometimes emits bare base64 (no `data:` scheme). Resolving that against
     * `chrome-extension://…/viewer.html` produces bogus URLs and net::ERR_FILE_NOT_FOUND.
     */
    private normalizeBareBase64Candidate(raw: string): string | null {
        const trimmed = (raw || "").trim();
        if (!trimmed || parseDataUrl(trimmed)) return null;

        const candidates = [
            trimmed,
            trimmed.replace(/[\s>]+$/g, ""),
            trimmed.replace(/[^A-Za-z0-9+/=_-]/g, ""),
        ];
        for (const c of candidates) {
            const t = c.trim();
            if (t.length >= 8 && isBase64Like(t)) return t;
        }
        return null;
    }

    private sniffImageMimeFromBytes(bytes: Uint8Array): string {
        const n = bytes.byteLength;
        if (n >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
            return "image/png";
        }
        if (n >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
            return "image/jpeg";
        }
        if (n >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
            return "image/gif";
        }
        if (n >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
            return "image/webp";
        }
        if (n >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
            return "image/bmp";
        }
        const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, Math.min(400, n)));
        const t = head.trimStart();
        if (t.startsWith("<svg") || t.startsWith("<?xml")) return "image/svg+xml";
        return "image/png";
    }

    /** `undefined` = not bare base64; `null` = looked like base64 but decode failed (do not resolve as path). */
    private coerceBareBase64ToDataUrl(value: string): string | null | undefined {
        const bare = this.normalizeBareBase64Candidate(value);
        if (!bare) return undefined;
        try {
            const bytes = decodeBase64ToBytes(bare);
            const mime = this.sniffImageMimeFromBytes(bytes);
            const compact = bare.replace(/\s/g, "");
            return `data:${mime};base64,${compact}`;
        } catch {
            return null;
        }
    }

    /** Stamp `data-md-rel` from the markdown token; strip fetchable `src` so JXL/SW never hit the PWA origin. */
    private captureOriginalRelRefs(root: HTMLElement): void {
        const stamp = (node: Element, attr: "src" | "href", strip: boolean) => {
            const raw = (node.getAttribute("data-md-rel") || node.getAttribute(attr) || "").trim();
            const rel = originalRelFromRef(raw);
            if (!rel) return;
            node.setAttribute("data-md-rel", isMarkdownRelativeRef(raw) ? raw : rel);
            if (!strip) return;
            node.removeAttribute(attr);
            if (attr === "src" && "src" in node) {
                try { (node as HTMLImageElement).removeAttribute("src"); } catch { /* keep */ }
            }
        };
        for (const node of root.querySelectorAll("img, source, video, audio, track")) {
            stamp(node, "src", true);
        }
        for (const node of root.querySelectorAll("a[href]")) {
            const href = (node.getAttribute("href") || "").trim();
            const rel = originalRelFromRef(href) || (isMarkdownRelativeRef(href) ? href : "");
            if (!rel || !this.isLikelyMarkdownUrl(rel)) continue;
            stamp(node, "href", false);
            node.setAttribute("href", "#");
        }
    }

    /** Sidecar map / FSA handle first — `provide(/mounts/…)` can miss if OPFS `mappedRoots` is a second module copy. */
    private async resolveBoundAssetFile(rel: string): Promise<File | null> {
        const sidecar = this.lookupSidecarFile(rel, originalRelFromRef(rel));
        if (sidecar) return sidecar;
        if (this.boundDirectory) {
            const fromDir = await resolveFileUnderDirectory(this.boundDirectory, rel).catch(() => null);
            if (fromDir) return fromDir;
        }
        if (!this.boundMountRoot) return null;
        return provideBoundRelative(this.boundMountRoot, rel, this.sourceUrl);
    }

    /** After bind: original relative → File (sidecar / FSA / provide) → blob URL. */
    private async applyBoundProvideBlobs(root: HTMLElement): Promise<number> {
        if (!this.hasBoundAssets()) return 0;
        this.revokeAssetUrls();
        let count = 0;
        for (const node of root.querySelectorAll<HTMLElement>("[data-md-rel]")) {
            const rel = (node.getAttribute("data-md-rel") || "").trim();
            if (!rel) continue;
            const file = await this.resolveBoundAssetFile(rel);
            if (!file) continue;
            const blobUrl = URL.createObjectURL(file);
            this.assetObjectUrls.push(blobUrl);
            const virtual = normalizePath(
                this.sourceUrl && isVirtualFsPath(this.sourceUrl) ? getDir(this.sourceUrl) : this.boundMountRoot,
                relPathCandidates(rel)[0] || rel
            );
            if (node.tagName === "A") {
                node.setAttribute("href", blobUrl);
                node.setAttribute("data-md-virtual", virtual);
            } else {
                node.setAttribute("src", blobUrl);
                if ("src" in node) (node as HTMLImageElement).src = blobUrl;
            }
            count += 1;
        }
        return count;
    }

    private async rewireMarkdownRefs(root: HTMLElement): Promise<number> {
        this.captureOriginalRelRefs(root);
        if (!this.hasBoundAssets()) return 0;
        return this.applyBoundProvideBlobs(root);
    }

    private resolveUrlAgainstSource(rawValue: string): string | null {
        const value = (rawValue || "").trim();
        if (!value) return null;
        if (value.startsWith("#")) return value;
        if (this.isUnsafeProtocol(value)) return null;

        const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(value);
        if (hasScheme || value.startsWith("//")) {
            try {
                const absolute = new URL(value, globalThis.location.href).toString();
                if (
                    /^file:/i.test(absolute) &&
                    globalThis.location?.protocol === "chrome-extension:"
                ) {
                    return null;
                }
                return absolute;
            } catch {
                return value;
            }
        }

        const dataFromBare = this.coerceBareBase64ToDataUrl(value);
        if (dataFromBare !== undefined) return dataFromBare;

        if (!this.sourceUrl) {
            return value;
        }

        if (isVirtualFsPath(this.sourceUrl)) {
            return normalizePath(getDir(this.sourceUrl), value);
        }

        try {
            const base = new URL(this.sourceUrl, globalThis.location.href);
            // WHY: resolving `./assets/…` against the PWA origin writes
            // `https://md.u2re.space/assets/…` (404) and blocks later bind.
            if (base.origin === globalThis.location.origin) return value;
            const absolute = new URL(value, base).toString();
            if (
                /^file:/i.test(absolute) &&
                globalThis.location?.protocol === "chrome-extension:"
            ) {
                return null;
            }
            return absolute;
        } catch {
            return value;
        }
    }

    private isLikelyMarkdownUrl(value: string): boolean {
        const raw = (value || "").trim();
        if (!raw) return false;
        const noHash = raw.split("#")[0];
        const noQuery = noHash.split("?")[0];
        return /\.(?:md|markdown|mdown|mkd|mkdn|mdtxt|mdtext)$/i.test(noQuery);
    }

    private isLikelyBinaryAssetUrl(value: string): boolean {
        const raw = (value || "").trim();
        if (!raw) return false;
        const noHash = raw.split("#")[0];
        const noQuery = noHash.split("?")[0];
        return /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|pdf|zip|rar|7z|gz|mp4|webm|mp3|wav|ogg|avi|mov)$/i.test(noQuery);
    }

    private async fetchMarkdownFromUrl(source: string): Promise<string | null> {
        const src = toFetchableMarkdownUrl((source || "").trim());
        if (!src) return null;
        if (/^file:/i.test(src)) {
            // file:// is a unique origin; direct fetch from viewer context is blocked in Chromium.
            return null;
        }
        try {
            /* WHY: GitHub raw sends ACAO *; credentials:include fails CORS from chrome-extension pages. */
            const response = await fetch(src, { credentials: "omit", cache: "no-store" });
            if (!response.ok) return null;
            const text = await response.text();
            const lowered = (text || "").trimStart().toLowerCase();
            if (lowered.startsWith("<!doctype html") || lowered.startsWith("<html") || lowered.startsWith("<head") || lowered.startsWith("<body")) {
                return null;
            }
            return text;
        } catch (error) {
            console.warn("[ViewerView] Failed to load markdown URL:", error);
            return null;
        }
    }

    public async openMarkdownFromUrl(source: string, filename?: string): Promise<boolean> {
        const epoch = ++this.openEpoch;
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        if (renderTarget) {
            renderTarget.setAttribute("aria-busy", "true");
            renderTarget.setAttribute("data-md-state", "fetching");
            renderTarget.innerHTML = `<div class="view-viewer__md-loading" role="status">Loading document…</div>`;
        }
        const stillThisOpen = (): boolean => epoch === this.openEpoch;
        const restoreIfStillFetching = () => {
            if (!stillThisOpen()) return;
            this.repaintMarkdown();
        };

        let opened = false;
        try {
        const rawSource = String(source || "").trim();
        const normalizedSource = this.normalizeSourceUrl(source);
        if (!normalizedSource) {
            return false;
        }
        if (isNativeStorageAvailable()) {
            const mapped = toNativeStorageVirtualPath(rawSource) || toNativeStorageVirtualPath(normalizedSource);
            const doc = await loadCapacitorDocument({
                uri: /^(?:content|file):/i.test(rawSource) ? rawSource : undefined,
                path: mapped || (/^\/(?:sdcard|saf)(?:\/|$)/i.test(normalizedSource) ? normalizedSource : undefined)
            });
            if (!stillThisOpen()) return false;
            if (doc) {
                this.applyCapacitorLoadedDocument(doc, filename);
                this.showMessage(filename || doc.name ? `Opened ${filename || doc.name}` : "Opened document");
                opened = true;
                return true;
            }
        }
        if (/^(?:content|file):/i.test(rawSource)) {
            try {
                const file = await readNativeStorageUri(rawSource);
                if (!stillThisOpen()) return false;
                if (file instanceof File) {
                    const display = toNativeStorageVirtualPath(rawSource) || rawSource;
                    const ok = await this.paintSharedIngressFile(file, filename || file.name, display);
                    if (!stillThisOpen()) return false;
                    if (ok) {
                        this.rememberOpenedWriteBack(rawSource, display);
                        this.syncOpenedPath(display);
                        this.showMessage(filename ? `Opened ${filename}` : "Opened markdown link");
                        opened = true;
                        return true;
                    }
                }
            } catch {
                /* /sdcard/ unwrap or fetch below */
            }
        }
        if (/^\/(?:sdcard|saf)(?:\/|$)/i.test(normalizedSource)) {
            /* WHY: provide() re-encodes /sdcard/ and storage:read+Settings mid-await left Loading forever. */
            try {
                const bridge = await import("fl-ui/explorer/storage-bridge");
                await bridge.ensureNativeStorageProvide();
                const file = await bridge.readNativeStorageFile(normalizedSource, { requestAccess: false });
                if (!stillThisOpen()) return false;
                if (!(file instanceof File)) {
                    if (bridge.isNativeStorageAvailable()) {
                        const isDir = await bridge.isNativeStorageDirectory(normalizedSource).catch(() => false);
                        if (isDir) {
                            this.showMessage("This is a folder — open it in CWSP Explorer");
                            return false;
                        }
                        if (normalizedSource.startsWith("/sdcard")) {
                            const requested = await bridge
                                .requestAllFilesAccessIfNeeded("all-files-required")
                                .catch(() => false);
                            if (requested) {
                                this.showMessage("Allow all-files access, then Go again");
                                return false;
                            }
                        }
                    }
                    this.showMessage("Could not open that path");
                    return false;
                }
                const ok = await this.paintSharedIngressFile(file, filename || file.name, normalizedSource);
                if (!stillThisOpen()) return false;
                if (ok) {
                    this.syncOpenedPath(normalizedSource);
                    this.showMessage(filename ? `Opened ${filename}` : "Opened markdown link");
                    opened = true;
                    return true;
                }
                return false;
            } catch {
                return false;
            }
        }
        if (isVirtualFsPath(normalizedSource)) {
            let file = asProvidedFile(await provide(normalizedSource).catch(() => null));
            if (!stillThisOpen()) return false;
            if (!(file instanceof File)) {
                return false;
            }
            const ok = await this.ingestOpenedFile(file, {
                virtualPath: normalizedSource,
                filename: filename || file.name
            });
            if (!stillThisOpen()) return false;
            if (ok) {
                this.repaintMarkdown();
                this.showMessage(filename ? `Opened ${filename}` : "Opened markdown link");
                opened = true;
                return true;
            }
            return false;
        }
        if (/^blob:/i.test(normalizedSource) || /^blob:/i.test(source)) {
            const ok = await this.openMarkdownBlob(source, filename);
            if (!stillThisOpen()) return false;
            if (ok) {
                this.repaintMarkdown();
                opened = true;
                return true;
            }
            return false;
        }
        const markdown = await this.fetchMarkdownFromUrl(normalizedSource);
        if (!stillThisOpen()) return false;
        if (markdown === null) {
            return false;
        }
        this.ingestOpenedMarkdownBody(markdown, filename, normalizedSource);
        this.syncOpenedPath(normalizedSource);
        this.repaintMarkdown();
        this.showMessage(filename ? `Opened ${filename}` : "Opened markdown link");
        opened = true;
        return true;
        } finally {
            if (!opened && stillThisOpen()) restoreIfStillFetching();
        }
    }

    private async openMarkdownBlob(blobUrl: string, relOrName?: string): Promise<boolean> {
        try {
            const text = await (await fetch(blobUrl)).text();
            if (!text) return false;
            const name = (relOrName || "").split(/[\\/]/).pop() || "document.md";
            const virtual = relOrName && this.boundMountRoot
                ? normalizePath(
                    this.sourceUrl && isVirtualFsPath(this.sourceUrl) ? getDir(this.sourceUrl) : this.boundMountRoot,
                    relOrName
                )
                : this.sourceUrl;
            this.ingestOpenedMarkdownBody(text, name, virtual);
            this.showMessage(`Opened ${name}`);
            return true;
        } catch {
            return false;
        }
    }

    #onRawEncodingChange = (ev: Event): void => {
        const detail = (ev as CustomEvent<{ encoding?: string }>).detail;
        const enc = normalizeHexEncoding(detail?.encoding);
        if (enc === this.currentTextEncoding) return;
        const raw = this.rawEditorEl();
        if (!isRawEditorHost(raw)) return;
        if (this.rawEditorDirty) {
            const draft = this.flushRawEditor();
            this.lastGoodBytes = encodeTextWithEncoding(draft, this.currentTextEncoding);
            this.lastGoodBody = draft;
        }
        this.currentTextEncoding = enc;
        const text = decodeBytesWithEncoding(this.lastGoodBytes, enc);
        this.lastGoodBody = text;
        this.contentRef.value = text;
        this.rawEditorDirty = false;
        this.paintingRaw = true;
        try {
            raw.setEncoding(enc, false);
            raw.value = text;
        } finally {
            this.paintingRaw = false;
        }
    };

    private setupEventHandlers(rawElement?: HTMLElement): void {
        if (!this.element) return;

        const toolbar =
            this.element.querySelector("[data-viewer-chrome]") ||
            this.queryViewerSlotted("[data-viewer-chrome]") ||
            this.element.querySelector("[data-viewer-toolbar]") ||
            this.queryViewerSlotted("[data-viewer-toolbar]") ||
            this.queryViewerSlotted("[data-viewer-pathbar]");
        const pathForm = (
            this.element.querySelector("[data-viewer-path-form]") ||
            this.queryViewerSlotted("[data-viewer-path-form]")
        ) as HTMLFormElement | null;
        const content = this.element.querySelector("[data-viewer-content]") as HTMLElement | null;
        const shell =
            this.element.classList.contains("cw-view-viewer-shell") ? this.element : null;
        const renderTarget = this.queryViewerSlotted("[data-render-target]");

        toolbar?.addEventListener("click", (e) => {
            const button = (e.composedPath() as EventTarget[]).find(
                (node): node is HTMLElement =>
                    node instanceof HTMLElement && Boolean(node.dataset?.action)
            );
            if (!button) return;

            const action = button.dataset.action;
            if (action === "toggle-menu") {
                e.preventDefault();
                const menu = this.viewerMenuEl();
                this.setViewerMenuOpen(!menu || menu.hidden, button);
                return;
            }
            this.setViewerMenuOpen(false);
            switch (action) {
                case "go-back":
                    void this.goPathHistoryBack();
                    break;
                case "refresh-path":
                    void this.refreshPathFromBar();
                    break;
                case "go-path":
                    void this.goPathFromBar();
                    break;
                case "open":
                    this.handleOpen();
                    break;
                case "mount-folder":
                case "bind-assets":
                    void this.handleBindAssets();
                    break;
                case "paste":
                    void this.handlePasteFromToolbar();
                    break;
                case "copy":
                    void this.handleCopy();
                    break;
                case "select-all":
                    this.handleSelectAll();
                    break;
                case "set-view-mode": {
                    const mode = String(button.dataset.viewMode || "");
                    if (mode === "raw" || mode === "hex" || mode === "interpret") {
                        this.setViewMode(mode);
                    }
                    break;
                }
                case "copy-rendered":
                    if (renderTarget) {
                        void this.handleCopyRendered(renderTarget);
                    }
                    break;
                case "download":
                    this.handleDownload();
                    break;
                case "save":
                    void this.handleSave();
                    break;
                case "new":
                    this.handleNewDocument();
                    break;
                case "export-docx":
                    void this.handleExportDocx();
                    break;
                case "print":
                    if (renderTarget) {
                        this.handlePrint(renderTarget);
                    }
                    break;
                case "open-style-settings":
                    this.handleOpenStyleSettings();
                    break;
                case "toggle-outline":
                    this.setOutlineVisible(!this.outlineVisible);
                    break;
                case "attach":
                    void this.attachCurrentContentToWorkcenter();
                    break;
            }
        });

        pathForm?.addEventListener("submit", (e) => {
            e.preventDefault();
            void this.goPathFromBar();
        });
        this.pathInputEl()?.addEventListener("change", () => {
            this.persistViewerPathFromBar();
        });

        const rawSource = this.rawSourceEl(rawElement);
        rawSource?.addEventListener("input", () => {
            if (this.paintingRaw) return;
            this.rawEditorDirty = true;
        });
        const rawHost = this.rawEditorEl();
        if (isRawEditorHost(rawHost)) {
            rawHost.setEncoding(this.currentTextEncoding, false);
            const marker = rawHost as HTMLElement & { __cwspRawEncodingBound?: boolean };
            if (!marker.__cwspRawEncodingBound) {
                marker.__cwspRawEncodingBound = true;
                rawHost.addEventListener("cwsp-raw-encoding-change", this.#onRawEncodingChange as EventListener);
            }
        }

        const hexHost = this.hexEditorEl();
        hexHost?.addEventListener("input", () => {
            this.hexEditorDirty = true;
        });
        if (hexHost && !(hexHost as HTMLElement & { __cwspHexClipboardBound?: boolean }).__cwspHexClipboardBound) {
            (hexHost as HTMLElement & { __cwspHexClipboardBound?: boolean }).__cwspHexClipboardBound = true;
            hexHost.addEventListener("cwsp-hex-copy", (e: Event) => {
                const detail = (e as CustomEvent<{ text?: string }>).detail;
                const text = detail?.text || "";
                if (!text) return;
                e.preventDefault();
                void writeClipboardText(text)
                    .then((ok) => {
                        if (ok) this.showMessage("Copied hex to clipboard");
                        else this.showMessage("Failed to copy to clipboard");
                    })
                    .catch(() => this.showMessage("Failed to copy to clipboard"));
            });
            hexHost.addEventListener("cwsp-hex-paste", (e: Event) => {
                const detail = (e as CustomEvent<{ apply?: (text: string) => void }>).detail;
                e.preventDefault();
                void (async () => {
                    try {
                        const { files, text } = await this.readSystemClipboard();
                        if (files.length === 0 && text) {
                            detail?.apply?.(text);
                            this.showMessage("Pasted at selection");
                            return;
                        }
                        if (files.length > 0) {
                            await this.ingestPastedPayload(files, text);
                            return;
                        }
                        this.showMessage("Clipboard is empty or access denied");
                    } catch (error) {
                        console.error("[ViewerView] Hex paste failed:", error);
                        this.showMessage("Could not read clipboard — check permissions");
                    }
                })();
            });
        }

        const onSaveKey = (e: KeyboardEvent): void => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
            if (String(e.key || "").toLowerCase() !== "s") return;
            e.preventDefault();
            void this.handleSave();
        };
        (shell || this.element)?.addEventListener("keydown", onSaveKey);

        const pathBar =
            this.element.querySelector("[data-viewer-pathbar]") ||
            this.queryViewerSlotted("[data-viewer-pathbar]");
        const acceptPathBarFile = (e: DragEvent) => {
            const types = e.dataTransfer?.types;
            const listed = types ? Array.from(types) : [];
            if (listed.length && !listed.some((type) => type.toLowerCase() === "files")) return false;
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
            return true;
        };
        pathBar?.addEventListener("dragover", (e) => {
            if (acceptPathBarFile(e as DragEvent)) (shell ?? content)?.classList.add("dragover");
        });
        pathBar?.addEventListener("drop", (e) => {
            if (!acceptPathBarFile(e as DragEvent)) return;
            (shell ?? content)?.classList.remove("dragover");
            this.handleFileDrop(e as DragEvent);
        });

        // Setup drag and drop (shell includes toolbar + raw + slotted markdown)
        const dropZone = shell || content;
        if (dropZone) {
            dropZone.addEventListener("mouseenter", () => {
                this.isPointerInView = true;
            });

            dropZone.addEventListener("mouseleave", () => {
                this.isPointerInView = false;
            });

            dropZone.addEventListener("dragover", (e) => {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
                const mark = shell ?? content;
                mark?.classList.add("dragover");
            });

            dropZone.addEventListener("dragleave", () => {
                const mark = shell ?? content;
                mark?.classList.remove("dragover");
            });

            /* WHY: window capture drop is gated; the highlighted zone must still ingest. */
            dropZone.addEventListener("drop", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const mark = shell ?? content;
                mark?.classList.remove("dragover");
                this.handleFileDrop(e as DragEvent);
            });
        }

        this.bindWindowMarkdownDnD(shell ?? content);

        // Setup paste handling
        this.pasteController?.abort();
        this.pasteController = new AbortController();
        document.addEventListener("paste", (e) => {
            void this.handlePaste(e as ClipboardEvent);
        }, { signal: this.pasteController.signal });

        this.menuController?.abort();
        this.menuController = new AbortController();
        document.addEventListener("pointerdown", (e) => {
            const menu = this.viewerMenuEl();
            if (!menu || menu.hidden) return;
            const path = (e.composedPath?.() as EventTarget[]) || [];
            const chrome = this.viewerChromeEl();
            const toggle = chrome?.querySelector('[data-action="toggle-menu"]');
            if (path.includes(menu) || (toggle && path.includes(toggle))) return;
            this.setViewerMenuOpen(false);
        }, { signal: this.menuController.signal, capture: true });
        document.addEventListener("keydown", (e) => {
            if (e.key !== "Escape") return;
            const menu = this.viewerMenuEl();
            if (menu && !menu.hidden) {
                this.setViewerMenuOpen(false);
                const toggle = this.viewerChromeEl()?.querySelector<HTMLElement>('[data-action="toggle-menu"]');
                toggle?.focus?.({ preventScroll: true });
            }
        }, { signal: this.menuController.signal });

        renderTarget?.addEventListener("click", (e) => {
            const target = e.target as HTMLElement | null;
            const link = target?.closest?.("a[href]") as HTMLAnchorElement | null;
            if (!link) return;

            const href = (link.getAttribute("href") || "").trim();
            const rel = (link.getAttribute("data-md-rel") || "").trim();
            const virtual = (link.getAttribute("data-md-virtual") || "").trim();
            if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e as MouseEvent).button !== 0) return;
            if (rel || href.startsWith("blob:")) {
                e.preventDefault();
                const path = virtual || (rel && this.boundMountRoot
                    ? normalizePath(this.sourceUrl && isVirtualFsPath(this.sourceUrl) ? getDir(this.sourceUrl) : this.boundMountRoot, rel)
                    : "");
                const open = path
                    ? this.openMarkdownFromUrl(path)
                    : this.openMarkdownBlob(href, rel);
                void open.then((ok) => {
                    if (!ok) this.showMessage("Failed to open markdown link");
                });
                return;
            }
            if (!href || href.startsWith("#")) return;

            const resolved = this.resolveUrlAgainstSource(href);
            if (!resolved) return;

            const rawLinkLooksRelative = !/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(href) && !href.startsWith("//");
            const shouldOpenAsMarkdown =
                this.isLikelyMarkdownUrl(resolved) ||
                (rawLinkLooksRelative && !this.isLikelyBinaryAssetUrl(resolved));
            if (!shouldOpenAsMarkdown) return;

            e.preventDefault();
            void this.openMarkdownFromUrl(resolved).then((ok) => {
                if (!ok) {
                    this.showMessage("Failed to open markdown link");
                }
            });
        });
    }

    private viewerChromeEl(): HTMLElement | null {
        const el =
            this.element?.querySelector("[data-viewer-chrome]") ||
            this.queryViewerSlotted("[data-viewer-chrome]") ||
            this.element?.querySelector("[data-viewer-toolbar]") ||
            this.queryViewerSlotted("[data-viewer-toolbar]");
        return (el as HTMLElement | null) || null;
    }

    private viewerMenuEl(): HTMLElement | null {
        const el =
            this.viewerChromeEl()?.querySelector("[data-viewer-menu]") ||
            this.queryViewerSlotted("[data-viewer-menu]");
        return (el as HTMLElement | null) || null;
    }

    private setViewerMenuOpen(open: boolean, anchor?: HTMLElement | null): void {
        const chrome = this.viewerChromeEl();
        const menu = this.viewerMenuEl();
        const toggle =
            anchor ||
            chrome?.querySelector<HTMLElement>('[data-action="toggle-menu"]') ||
            this.queryViewerSlotted('[data-action="toggle-menu"]');
        if (!menu) return;
        menu.hidden = !open;
        toggle?.setAttribute("aria-expanded", open ? "true" : "false");
        if (!open) return;
        const host = (menu.parentElement || chrome) as HTMLElement | null;
        if (!host || !toggle) return;
        const hostRect = host.getBoundingClientRect();
        const buttonRect = toggle.getBoundingClientRect();
        menu.style.top = `${Math.max(0, buttonRect.bottom - hostRect.top + 4)}px`;
        menu.style.right = `${Math.max(0, hostRect.right - buttonRect.right)}px`;
        menu.style.left = "auto";
    }

    private pathInputEl(): HTMLInputElement | null {
        return this.queryViewerSlotted("[data-viewer-path]") as HTMLInputElement | null;
    }

    private pathInputValue(): string {
        return String(this.pathInputEl()?.value || "").trim();
    }

    private persistableSource(): string | undefined {
        const raw = this.pathInputValue() || this.sourceUrl || this.options.source || "";
        const next = String(raw).trim();
        if (!next || isIngressSourceToken(next)) return undefined;
        return next;
    }

    /* WHY: path is not always in contentRef — persist on change / Go / Save, not only markdown writes. */
    private persistViewerPathFromBar(): void {
        const raw = this.pathInputValue();
        if (isIngressSourceToken(raw)) return;
        this.sourceUrl = this.normalizeSourceUrl(raw);
        this.options.source = raw || undefined;
        this.saveState();
    }

    private syncPathBackButton(): void {
        const btn = this.queryViewerSlotted('[data-action="go-back"]') as HTMLButtonElement | null;
        if (btn) btn.disabled = this.pathHistoryIndex <= 0;
    }

    /** Keep `/sdcard/…` in the path bar and the `content://` write-uri after Open / VIEW. */
    private rememberOpenedWriteBack(raw?: string | null, mapped?: string | null): void {
        const uri = String(raw || "").trim();
        const path = toNativeStorageVirtualPath(mapped || uri) || String(mapped || "").trim();
        if (path && /^\/(?:sdcard|saf)(?:\/|$)/i.test(path) && !this.isRootSaveTarget(path)) {
            this.sourceUrl = this.normalizeSourceUrl(path);
            this.options.source = path;
            this.syncOpenedPath(path);
        }
        if (/^(?:content|file):/i.test(uri)) {
            this.rememberedNativeWriteUri = uri;
        }
    }

    private syncOpenedPath(source?: string | null): void {
        const next = String(source || this.sourceUrl || "").trim();
        const input = this.pathInputEl();
        if (input && input.value !== next) input.value = next;
        if (this.suppressPathHistory || !next) {
            this.syncPathBackButton();
            return;
        }
        if (this.pathHistory[this.pathHistoryIndex] === next) {
            this.syncPathBackButton();
            return;
        }
        this.pathHistory = this.pathHistory.slice(0, this.pathHistoryIndex + 1);
        this.pathHistory.push(next);
        this.pathHistoryIndex = this.pathHistory.length - 1;
        this.syncPathBackButton();
    }

    private async goPathFromBar(): Promise<void> {
        const raw = this.pathInputValue();
        if (!raw) {
            this.showMessage("Enter a path or URL");
            return;
        }
        const native = toNativeStorageVirtualPath(raw);
        const candidate = native || (/^(?:[a-z][a-z\d+\-.]*:|\/)/i.test(raw) ? raw : `https://${raw}`);
        const src = native || toFetchableMarkdownUrl(candidate);
        const ok = await this.openMarkdownFromUrl(src);
        if (!ok && !native) this.showMessage("Could not open that path or URL");
        this.saveState();
    }

    private async refreshPathFromBar(): Promise<void> {
        const src = this.pathInputValue() || this.sourceUrl;
        if (src) {
            const ok = await this.openMarkdownFromUrl(src);
            if (!ok) this.showMessage("Refresh failed");
            this.saveState();
            return;
        }
        this.onRefresh();
    }

    private async goPathHistoryBack(): Promise<void> {
        if (this.pathHistoryIndex <= 0) return;
        this.suppressPathHistory = true;
        this.pathHistoryIndex -= 1;
        const src = this.pathHistory[this.pathHistoryIndex] || "";
        try {
            if (src) {
                const ok = await this.openMarkdownFromUrl(src);
                if (!ok) this.showMessage("Could not open previous document");
            }
        } finally {
            this.suppressPathHistory = false;
            this.syncOpenedPath(src);
        }
    }

    private isExtensionPage(): boolean {
        try {
            return globalThis.location?.protocol === "chrome-extension:";
        } catch {
            return false;
        }
    }

    private handleOpen(): void {
        /* WHY: Open is a file pick. Folder-first FSA spends the user gesture;
         * CRX then cannot open `<input type=file>`. Assets stays the folder bind. */
        if (this.isExtensionPage()) {
            this.handleOpenInputFallback();
            return;
        }
        void (async () => {
            /* INVARIANT: Capacitor never uses WebView `<input type=file>` — those Files are empty. */
            if (isNativeStorageAvailable()) {
                await ensureNativeStorageProvide();
                const opened = await openNativeStorageDocument();
                if (opened.cancelled) return;
                const source = opened.virtualPath || opened.uri || null;
                if (opened.file) {
                    const ok = await this.ingestOpenedFile(opened.file, {
                        virtualPath: source,
                        filename: opened.name || opened.file.name
                    });
                    if (ok) {
                        this.rememberOpenedWriteBack(opened.uri || null, opened.virtualPath || null);
                        this.showMessage(`Opened ${opened.name || opened.file.name}`);
                        return;
                    }
                }
                if (opened.uri || opened.virtualPath) {
                    const doc = await loadCapacitorDocument({
                        uri: opened.uri,
                        path: opened.virtualPath
                    });
                    if (doc) {
                        this.applyCapacitorLoadedDocument(doc);
                        this.showMessage(`Opened ${doc.name}`);
                        return;
                    }
                }
                this.showMessage("Could not open that file");
                return;
            }
            const picked = await pickMarkdownFile();
            if (!picked?.file) return;
            if (picked.sidecars.length) this.rememberSidecarFiles(picked.sidecars, picked.file);
            const ok = await this.ingestOpenedFile(picked.file, {
                virtualPath: picked.virtualPath || null,
                filename: picked.file.name
            });
            if (ok) {
                if (picked.handle) this.rememberedSaveHandle = picked.handle;
                this.rememberOpenedWriteBack(
                    nativeUriFromSaveHandle(picked.handle),
                    picked.virtualPath || null
                );
                this.showMessage(`Opened ${picked.file.name}`);
            }
        })();
    }

    /** Mount a sibling folder for relative assets without replacing the open document. */
    private async handleBindAssets(): Promise<void> {
        if (isNativeStorageAvailable()) {
            /* WHY: Android WebView has no usable webkitdirectory picker — use SAF tree picker. */
            const mount = await pickSafMount().catch(() => null);
            if (!mount?.path) {
                this.showMessage("Folder picker cancelled");
                return;
            }
            await ensureNativeStorageProvide();
            const root = mount.path.endsWith("/") ? mount.path : `${mount.path}/`;
            this.boundMountRoot = root;
            this.boundDirectory = null;
            this.sidecarAssets.clear();
            this.watchVirtualSource(this.sourceUrl);
            const bound = await this.rewireBoundMedia();
            const label = mount.label ? ` ${mount.label}` : "";
            this.showMessage(bound ? `Mounted${label} (${bound} refs)` : `Mounted${label || " folder"}`);
            return;
        }
        const picked = await pickSidecarDirectoryFiles();
        if (picked.directory && picked.root) {
            this.boundMountRoot = picked.root;
            this.boundDirectory = picked.directory;
            this.watchVirtualSource(this.sourceUrl);
            if (picked.files.length) this.rememberSidecarFiles(picked.files);
            const bound = await this.rewireBoundMedia();
            this.showMessage(bound ? `Mounted folder (${bound} refs)` : "Mounted folder");
            return;
        }
        if (!picked.files.length) {
            this.showMessage("Folder picker cancelled");
            return;
        }
        this.rememberSidecarFiles(picked.files);
        const bound = await this.rewireBoundMedia();
        this.showMessage(bound ? `Mounted folder (${bound} refs)` : `Mounted ${picked.files.length} files`);
    }

    private viewerMarkdownRoot(): HTMLElement | null {
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        return (renderTarget?.querySelector(":scope > .view-viewer__md-root")
            || this.queryViewerSlotted(".view-viewer__md-root")
            || renderTarget
            || this.element) as HTMLElement | null;
    }

    private async rewireBoundMedia(): Promise<number> {
        const root = this.viewerMarkdownRoot();
        if (!root) {
            this.repaintMarkdown();
            return 0;
        }
        return this.rewireMarkdownRefs(root);
    }

    private rememberSidecarFiles(files: File[], primary?: File | null): void {
        this.sidecarAssets.clear();
        for (const file of files) {
            if (!(file instanceof File)) continue;
            if (primary && (file === primary || (file.name === primary.name && file.size === primary.size))) {
                continue;
            }
            this.indexSidecarFile(file);
        }
    }

    private indexSidecarFile(file: File, relPath?: string): void {
        const name = file.name;
        const droppedRel = String(
            relPath || (file as File & { webkitRelativePath?: string }).webkitRelativePath || ""
        ).replace(/^\/+/, "");
        const keys = new Set<string>([name, name.toLowerCase()]);
        const base = name.split(/[\\/]/).pop() || name;
        keys.add(base);
        keys.add(base.toLowerCase());
        if (droppedRel) {
            keys.add(droppedRel);
            keys.add(droppedRel.toLowerCase());
            for (const candidate of relPathCandidates(droppedRel)) {
                keys.add(candidate);
                keys.add(candidate.toLowerCase());
            }
        }
        for (const key of keys) this.sidecarAssets.set(key, file);
    }

    private lookupSidecarFile(...keys: string[]): File | null {
        for (const raw of keys) {
            const value = String(raw || "").trim();
            if (!value) continue;
            const rel = value.split("#")[0].split("?")[0].replace(/^\.\//, "").replace(/^\/+/, "");
            const base = rel.split(/[\\/]/).pop() || rel;
            for (const candidate of [rel, rel.toLowerCase(), base, base.toLowerCase(), ...relPathCandidates(rel)]) {
                const hit = this.sidecarAssets.get(candidate) || this.sidecarAssets.get(candidate.toLowerCase());
                if (hit) return hit;
            }
        }
        return null;
    }

    /** Prefer a virtual/file path; never treat the transfer enum as a document base. */
    private pickDocumentSourcePath(...candidates: Array<string | undefined | null>): string | null {
        for (const raw of candidates) {
            if (typeof raw !== "string") continue;
            const value = raw.trim();
            if (!value || isIngressSourceToken(value)) continue;
            if (
                isVirtualFsPath(value) ||
                /^https?:/i.test(value) ||
                /^file:/i.test(value) ||
                value.includes("/")
            ) {
                return value;
            }
        }
        return null;
    }

    private handleOpenInputFallback(): void {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".md,.markdown,.mdown,.mkd,.mkdn,.mdtxt,.mdtext,.txt,.png,.jpg,.jpeg,.webp,.gif,.bmp,.svg,.avif,.pdf,text/markdown,text/plain,text/md,image/*,application/pdf";
        input.style.position = "fixed";
        input.style.inlineSize = "1px";
        input.style.blockSize = "1px";
        input.style.opacity = "0";
        input.style.pointerEvents = "none";
        const cleanup = () => input.remove();
        input.onchange = async () => {
            const file = input.files?.[0];
            cleanup();
            if (file) {
                try {
                    const ok = await this.ingestOpenedFile(file, { filename: file.name });
                    if (ok) this.showMessage(`Opened ${file.name}`);
                } catch (error) {
                    console.error("[ViewerView] Failed to read file:", error);
                    this.showMessage("Failed to read file");
                }
            }
        };
        input.addEventListener("cancel", cleanup, { once: true });
        document.body.append(input);
        input.click();
    }

    private rawSelectionText(): string {
        const source = this.rawSourceEl();
        if (!source) return "";
        const root = source.getRootNode() as Document | ShadowRoot;
        const sel = (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.()
            ?? document.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
        const range = sel.getRangeAt(0);
        const node = range.commonAncestorContainer;
        if (node !== source && !source.contains(node)) return "";
        return sel.toString();
    }

    private handleSelectAll(): void {
        if (this.viewMode === "hex") {
            const hex = this.hexEditorEl();
            if (isHexEditorHost(hex) && typeof hex.selectAll === "function") {
                hex.selectAll();
                return;
            }
            const ta = isHexEditorHost(hex) ? hex.sourceElement : null;
            if (!ta) return;
            ta.focus({ preventScroll: true });
            ta.select();
            return;
        }
        const source = this.rawSourceEl();
        if (!source) return;
        source.focus({ preventScroll: true });
        const root = source.getRootNode() as Document | ShadowRoot;
        const sel = (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.()
            ?? document.getSelection();
        if (!sel) return;
        const range = document.createRange();
        range.selectNodeContents(source);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    private insertTextInRawEditor(text: string): boolean {
        if (this.viewMode === "hex") {
            const hex = this.hexEditorEl();
            if (isHexEditorHost(hex) && typeof hex.insertText === "function") {
                const ok = hex.insertText(text);
                if (ok) this.hexEditorDirty = true;
                return ok;
            }
            const ta = isHexEditorHost(hex) ? hex.sourceElement : null;
            if (!ta) return false;
            ta.focus({ preventScroll: true });
            const start = ta.selectionStart ?? ta.value.length;
            const end = ta.selectionEnd ?? start;
            ta.value = `${ta.value.slice(0, start)}${text}${ta.value.slice(end)}`;
            const caret = start + text.length;
            ta.setSelectionRange(caret, caret);
            ta.dispatchEvent(new Event("input", { bubbles: true }));
            this.hexEditorDirty = true;
            return true;
        }
        const source = this.rawSourceEl();
        if (!source) return false;
        source.focus({ preventScroll: true });
        try {
            if (document.execCommand("insertText", false, text)) {
                this.rawEditorDirty = true;
                return true;
            }
        } catch {
            /* Selection API fallback */
        }
        const root = source.getRootNode() as Document | ShadowRoot;
        const sel = (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.()
            ?? document.getSelection();
        if (sel && sel.rangeCount) {
            const range = sel.getRangeAt(0);
            range.deleteContents();
            range.insertNode(document.createTextNode(text));
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
        } else if (source instanceof HTMLTextAreaElement) {
            const start = source.selectionStart ?? source.value.length;
            const end = source.selectionEnd ?? start;
            source.value = `${source.value.slice(0, start)}${text}${source.value.slice(end)}`;
        } else {
            source.append(text);
        }
        this.rawEditorDirty = true;
        return true;
    }

    private async handleCopy(): Promise<void> {
        if (this.viewMode === "hex") {
            const hex = this.hexEditorEl();
            const ta = isHexEditorHost(hex) ? hex.sourceElement : null;
            const hostSelected =
                isHexEditorHost(hex) && typeof hex.selectedText === "function" ? hex.selectedText() : "";
            const selected = hostSelected || (ta ? ta.value.slice(ta.selectionStart ?? 0, ta.selectionEnd ?? 0) : "");
            const raw = selected || (isHexEditorHost(hex) ? hex.value : "");
            if (!raw.trim()) {
                this.showMessage("No content to copy");
                return;
            }
            try {
                const ok = await Promise.race([
                    writeClipboardText(raw),
                    new Promise<boolean>((resolve) => globalThis.setTimeout(() => resolve(false), 3500))
                ]);
                if (!ok) throw new Error("Clipboard write failed");
                this.showMessage(selected ? "Copied selection" : "Copied hex to clipboard");
                this.options.onCopy?.(raw);
            } catch {
                this.showMessage("Failed to copy to clipboard");
            }
            return;
        }
        const selected = this.viewMode === "raw" ? this.rawSelectionText() : "";
        if (this.viewMode === "raw" && !selected) {
            this.showMessage("Nothing selected");
            return;
        }
        const raw = selected || this.flushRawEditor() || "";
        if (!raw.trim()) {
            this.showMessage("No content to copy");
            return;
        }
        try {
            const ok = await Promise.race([
                writeClipboardText(raw),
                new Promise<boolean>((resolve) => globalThis.setTimeout(() => resolve(false), 3500))
            ]);
            if (!ok) throw new Error("Clipboard write failed");
            this.showMessage(selected ? "Copied selection" : "Copied raw content to clipboard");
            this.options.onCopy?.(raw);
        } catch (error) {
            console.error("[ViewerView] Failed to copy:", error);
            this.showMessage("Failed to copy to clipboard");
        }
    }

    private async handleCopyRendered(renderTarget: HTMLElement): Promise<void> {
        await new Promise<void>((r) => {
            if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => r());
            else globalThis.setTimeout(() => r(), 0);
        });
        // textContent avoids full layout flush that innerText can trigger on large docs.
        const proseRoot = renderTarget.querySelector(":scope > .view-viewer__md-root") as HTMLElement | null;
        const text = (proseRoot?.textContent || renderTarget?.textContent || "").trim();
        if (!text) {
            this.showMessage("No content to copy");
            return;
        }
        if (text.length > VIEWER_MAX_RENDERED_COPY_CHARS) {
            this.showMessage("Rendered page is too large to copy as text — use Copy (raw) instead");
            return;
        }
        try {
            const ok = await Promise.race([
                writeClipboardText(text),
                new Promise<boolean>((resolve) => globalThis.setTimeout(() => resolve(false), 3500))
            ]);
            if (!ok) throw new Error("Clipboard write failed");
            this.showMessage("Copied rendered text to clipboard");
        } catch {
            this.showMessage("Failed to copy rendered text");
        }
    }

    private rawEditorEl(): HTMLElement | null {
        return this.queryViewerSlotted("[data-raw-target]") as HTMLElement | null;
    }

    private rawSourceEl(raw?: HTMLElement | null): HTMLElement | null {
        const el = raw || this.rawEditorEl();
        if (!el) return null;
        if (isRawEditorHost(el)) return el.sourceElement || el;
        if (el instanceof HTMLTextAreaElement || el.matches("code")) return el;
        return (el.querySelector(":scope > code") as HTMLElement | null) || el;
    }

    private rawEditorHasFocus(raw?: HTMLElement | null): boolean {
        const el = raw || this.rawEditorEl();
        if (!el) return false;
        if (isRawEditorHost(el)) return el.hasFocus();
        const active = typeof document !== "undefined" ? document.activeElement : null;
        return Boolean(active && el.contains(active));
    }

    private rawEditorHostHidden(raw: HTMLElement | null | undefined): boolean {
        return !raw || raw.hidden;
    }

    private isHexOnlyDocument(): boolean {
        if (this.binaryPreviewActive) return false;
        const name = `${this.options.filename || ""} ${this.sourceUrl || ""}`.split(/[?#]/)[0];
        if (HEX_ONLY_NAME.test(name)) return true;
        return Boolean(this.lastGoodBytes?.includes(0));
    }

    private applyViewSurfaces(rawElement?: HTMLElement | null, renderTarget?: HTMLElement | null): void {
        const render = renderTarget || this.queryViewerSlotted("[data-render-target]");
        const raw = this.viewMode === "raw";
        const hex = this.viewMode === "hex";
        if (render) render.hidden = raw || hex;
        this.setRawEditorVisible(raw, rawElement);
        this.setHexEditorVisible(hex);
        this.syncViewerViewMode();
    }

    private setViewMode(next: "raw" | "hex" | "interpret"): void {
        if (next === "interpret" && this.isHexOnlyDocument() && !this.binaryPreviewActive) {
            this.showMessage("Use HEX");
            return;
        }
        if (next !== this.viewMode) this.commitActiveEditor();
        this.viewMode = next;
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        this.applyViewSurfaces(this.rawEditorEl(), renderTarget);
        if (next === "hex") this.paintHexFromBytes();
        if (next === "raw") this.paintRawFromBytes();
        if (next === "interpret") {
            if (this.binaryPreviewActive) {
                this.renderBinaryPreviewSurface();
                return;
            }
            this.repaintMarkdown();
        } else if (next === "raw") {
            const caret = this.rawSourceEl();
            caret?.focus({ preventScroll: true });
        } else {
            const hex = this.hexEditorEl();
            if (isHexEditorHost(hex)) hex.focus({ preventScroll: true });
        }
    }

    private commitActiveEditor(): void {
        if (this.viewMode === "raw") {
            const wasDirty = this.rawEditorDirty;
            const text = this.flushRawEditor();
            if (!wasDirty) {
                this.lastGoodBody = text;
                return;
            }
            /* INVARIANT: binary / hex SoT is lastGoodBytes. Preserve old Latin1 edit behavior on Auto binary. */
            const enc: TextEncodingMode =
                this.currentTextEncoding === "auto" && this.preferByteSave && !bytesAreUtf8Text(this.lastGoodBytes)
                    ? "latin1"
                    : this.currentTextEncoding;
            this.adoptTextBody(text, { encoding: enc });
        } else if (this.viewMode === "hex") {
            this.flushHexEditor();
        }
    }

    private paintRawFromBytes(): void {
        const raw = this.rawEditorEl();
        if (isRawEditorHost(raw)) {
            this.paintingRaw = true;
            try {
                raw.setEncoding(this.currentTextEncoding, false);
                const text = decodeBytesWithEncoding(this.lastGoodBytes, this.currentTextEncoding);
                raw.value = text;
            } finally {
                this.paintingRaw = false;
            }
        }
    }

    private adoptTextBody(text: string, opts?: { encoding?: TextEncodingMode; bytes?: Uint8Array }): void {
        const next = String(text ?? "");
        if (next.trim()) {
            this.lastGoodBody = next;
            this.userClearedDocument = false;
        } else if (this.userClearedDocument) {
            this.lastGoodBody = next;
        }
        this.contentRef.value = next;
        this.lastGoodBytes = opts?.bytes ?? encodeTextWithEncoding(this.lastGoodBody, opts?.encoding ?? this.currentTextEncoding);
        this.preferByteSave = false;
    }

    private adoptBytes(bytes: Uint8Array): void {
        this.lastGoodBytes = bytes;
        this.lastGoodBody = new TextDecoder("utf-8").decode(bytes);
        this.contentRef.value = this.lastGoodBody;
        if (this.lastGoodBody.trim()) this.userClearedDocument = false;
        this.preferByteSave = true;
    }

    private paintHexFromBytes(): void {
        const host = this.hexEditorEl();
        if (isHexEditorHost(host)) host.bytes = this.lastGoodBytes;
    }

    private hexEditorEl(): HTMLElement | null {
        return this.queryViewerSlotted("[data-hex-target]") as HTMLElement | null;
    }

    private setHexEditorVisible(visible: boolean): void {
        const el = this.hexEditorEl();
        if (el) el.hidden = !visible;
    }

    private flushHexEditor(): Uint8Array {
        const host = this.hexEditorEl();
        if (isHexEditorHost(host)) {
            const bytes = host.commitBytes();
            /* WHY: leaving HEX must decode with the selected text encoding (UTF-8 / cp1251 / Latin-1). */
            if (bytesAreUtf8Text(bytes)) {
                this.adoptTextBody(new TextDecoder("utf-8").decode(bytes), { encoding: "utf-8", bytes });
            } else {
                this.lastGoodBytes = bytes;
                this.lastGoodBody = decodeBytesWithEncoding(bytes, this.currentTextEncoding);
                this.contentRef.value = this.lastGoodBody;
                if (this.lastGoodBody.trim()) this.userClearedDocument = false;
                this.preferByteSave = true;
            }
            this.hexEditorDirty = false;
            return bytes;
        }
        return this.lastGoodBytes;
    }

    private setRawEditorVisible(visible: boolean, rawElement?: HTMLElement | null): void {
        const el = rawElement || this.rawEditorEl();
        if (el) el.hidden = !visible;
    }

    private elementText(el: HTMLElement | null | undefined): string {
        if (!el) return "";
        if (isRawEditorHost(el)) return el.value;
        if (el instanceof HTMLTextAreaElement) return el.value;
        const source = this.rawSourceEl(el) || el;
        return source.textContent || "";
    }

    private flushRawEditor(): string {
        const cur = this.contentRef.value || "";
        const host = this.rawEditorEl();
        if (isRawEditorHost(host)) {
            const next = host.value;
            /* INVARIANT: never replace a loaded buffer with an empty raw host. */
            if (!String(next).trim() && String(cur).trim()) {
                this.rawEditorDirty = false;
                return cur;
            }
            if (next !== cur) this.contentRef.value = next;
            this.rawEditorDirty = false;
            return next;
        }
        const source = this.rawSourceEl();
        if (source) {
            const next = source instanceof HTMLTextAreaElement ? source.value : (source.textContent || "");
            if (!String(next).trim() && String(cur).trim()) {
                this.rawEditorDirty = false;
                return cur;
            }
            if (next !== cur) this.contentRef.value = next;
            this.rawEditorDirty = false;
            return next;
        }
        return cur;
    }

    private suggestedSaveName(): string {
        const fromOpt = String(this.options.filename || "").trim();
        if (fromOpt) return fromOpt;
        const path = this.pathInputValue() || this.sourceUrl || "";
        const base = path.split(/[\\/]/).filter(Boolean).pop() || "";
        const clean = base.split("?")[0].split("#")[0];
        if (clean && /\.[A-Za-z0-9]+$/.test(clean)) return clean;
        return `document-${Date.now()}.md`;
    }

    /** http(s) / blob / data — not a filesystem target. */
    private isRemoteSaveTarget(raw: string): boolean {
        return /^(?:https?:|blob:|data:|mailto:|chrome-extension:)/i.test(String(raw || "").trim());
    }

    /**
     * Storage / OPFS / URL pathname root (`/`, `/sdcard`, `https://host/`).
     * WHY: native + lure refuse the root; that error must open a local picker, not fail the Save.
     */
    private isRootSaveTarget(raw: string): boolean {
        const trimmed = String(raw || "").trim();
        if (!trimmed) return false;
        try {
            if (/^https?:/i.test(trimmed)) {
                const url = new URL(trimmed, globalThis.location.href);
                const path = url.pathname.replace(/\/+$/, "") || "/";
                if (path === "/") return true;
            }
        } catch {
            /* not a URL */
        }
        const native = toNativeStorageVirtualPath(trimmed);
        const candidate = (native || trimmed).split(/[?#]/)[0];
        const normalized = candidate.replace(/\/+$/, "") || "/";
        return (
            normalized === "/" ||
            normalized === "/sdcard" ||
            normalized === "/saf" ||
            normalized === "/user" ||
            normalized === "/idb" ||
            normalized === "/mounts" ||
            normalized === "/desktop"
        );
    }

    private resolveWritablePath(raw: string, filename: string): string {
        const native = toNativeStorageVirtualPath(raw);
        const candidate = native || raw;
        if (!candidate) return "";
        if (this.isRemoteSaveTarget(candidate) || this.isRootSaveTarget(candidate)) return "";
        if (native) return native.endsWith("/") ? `${native}${filename}` : native;
        if (isVirtualFsPath(candidate)) {
            return candidate.endsWith("/") ? `${candidate}${filename}` : candidate;
        }
        return "";
    }

    private async writeRelUnderDirectory(
        dir: FileSystemDirectoryHandle,
        rel: string,
        content: string | Uint8Array
    ): Promise<FileSystemFileHandle | null> {
        const parts = String(rel || "").split(/[\\/]/).filter(Boolean);
        if (!parts.length) return null;
        const name = parts.pop() as string;
        let cur: FileSystemDirectoryHandle = dir;
        const query = dir.queryPermission?.({ mode: "readwrite" });
        if (query) {
            const state = await query;
            if (state !== "granted") {
                const next = await dir.requestPermission?.({ mode: "readwrite" });
                if (next && next !== "granted") return null;
            }
        }
        for (const seg of parts) {
            cur = await cur.getDirectoryHandle(seg, { create: true });
        }
        const file = await cur.getFileHandle(name, { create: true });
        if (!(await writeMarkdownToHandle(file, content))) return null;
        return file;
    }

    private async tryWriteVirtualPath(target: string, content: string | Uint8Array, filename: string): Promise<boolean> {
        if (this.isRemoteSaveTarget(target) || this.isRootSaveTarget(target)) return false;
        const mimeType = content instanceof Uint8Array ? "application/octet-stream" : "text/markdown";
        try {
            const native = toNativeStorageVirtualPath(target);
            if (native) {
                if (this.isRootSaveTarget(native)) return false;
                const ok = await writeNativeStorageFile(native, content, { mimeType });
                if (ok) {
                    this.sourceUrl = this.normalizeSourceUrl(native);
                    this.options.source = native;
                    this.syncOpenedPath(native);
                }
                return ok;
            }
            if (this.boundDirectory && this.boundMountRoot && target.startsWith(this.boundMountRoot)) {
                const rel = target.slice(this.boundMountRoot.length);
                if (!rel || rel === "/") return false;
                const handle = await this.writeRelUnderDirectory(this.boundDirectory, rel, content).catch(() => null);
                if (handle) {
                    this.rememberedSaveHandle = handle;
                    this.sourceUrl = this.normalizeSourceUrl(target);
                    this.options.source = target;
                    this.syncOpenedPath(target);
                    return true;
                }
            }
            const file = new File([content], filename, { type: mimeType });
            const ok = await writeFile(null, target, file);
            if (ok) {
                this.sourceUrl = this.normalizeSourceUrl(target);
                this.options.source = target;
                this.syncOpenedPath(target);
                return true;
            }
        } catch {
            /* HTTPS / ROOT / permission — caller opens a local picker */
        }
        return false;
    }

    /**
     * Path bar first (create if missing) → remembered FSA / native URI →
     * `showSaveFilePicker` or Capacitor ACTION_CREATE_DOCUMENT.
     * INVARIANT: HTTPS, storage ROOT, and any in-place write error open a local picker.
     */
    private saveBody(): string | Uint8Array {
        this.commitActiveEditor();
        if (this.preferByteSave) return this.lastGoodBytes;
        const text = this.flushRawEditor();
        if (this.currentTextEncoding !== "auto" && this.currentTextEncoding !== "utf-8") {
            return encodeTextWithEncoding(text, this.currentTextEncoding);
        }
        return text;
    }

    private async handleSave(): Promise<void> {
        const content = this.saveBody();
        const filename = this.suggestedSaveName();
        const notify = typeof content === "string" ? content : this.lastGoodBody;
        const pathRaw = this.pathInputValue() || this.sourceUrl || "";
        const remoteOrRoot = this.isRemoteSaveTarget(pathRaw) || this.isRootSaveTarget(pathRaw);
        try {
            const target = remoteOrRoot ? "" : this.resolveWritablePath(pathRaw, filename);
            if (target && await this.tryWriteVirtualPath(target, content, filename)) {
                this.showMessage(`Saved ${filename}`);
                this.options.onDownload?.(notify, filename);
                this.saveState();
                return;
            }
            if (this.rememberedSaveHandle && await writeMarkdownToHandle(this.rememberedSaveHandle, content)) {
                this.showMessage(`Saved ${filename}`);
                this.options.onDownload?.(notify, filename);
                this.saveState();
                return;
            }
            if (this.rememberedNativeWriteUri && await writeNativeStorageUri(this.rememberedNativeWriteUri, content)) {
                this.showMessage(`Saved ${filename}`);
                this.options.onDownload?.(notify, filename);
                this.saveState();
                return;
            }
        } catch {
            /* fall through — local picker */
        }
        await this.saveViaLocalPicker(content, filename);
    }

    /** Local `showSaveFilePicker` / ACTION_CREATE_DOCUMENT after HTTPS, ROOT, or write failure. */
    private async saveViaLocalPicker(content: string | Uint8Array, filename: string): Promise<void> {
        installNativeShowSaveFilePicker();
        if (isNativeStorageAvailable()) {
            try {
                const created = await createNativeStorageDocument(
                    filename,
                    content,
                    content instanceof Uint8Array ? "application/octet-stream" : "text/markdown"
                );
                if (created.cancelled) return;
                if (created.ok) {
                    if (created.uri) this.rememberedNativeWriteUri = created.uri;
                    this.rememberOpenedWriteBack(created.uri, created.uri);
                    this.showMessage(`Saved ${filename}`);
                    this.options.onDownload?.(typeof content === "string" ? content : this.lastGoodBody, filename);
                    this.saveState();
                    return;
                }
            } catch {
                /* polyfill / share fallback */
            }
        }
        let outcome;
        try {
            outcome = await saveMarkdownDocument(content, filename, this.rememberedSaveHandle);
        } catch {
            this.showMessage("Failed to save file");
            return;
        }
        if (outcome.handle) {
            this.rememberedSaveHandle = outcome.handle;
            const nativeUri = nativeUriFromSaveHandle(outcome.handle);
            if (nativeUri) this.rememberedNativeWriteUri = nativeUri;
            if (outcome.handle.name) this.options.filename = outcome.handle.name;
        }
        if (outcome.result === "cancelled") return;
        if (outcome.result === "failed") {
            this.showMessage("Failed to save file");
            return;
        }
        this.showMessage(
            outcome.result === "shared" ? `Shared ${filename}` : `Saved ${filename}`
        );
        this.options.onDownload?.(typeof content === "string" ? content : this.lastGoodBody, filename);
        this.saveState();
    }

    private handleDownload(): void {
        const content = this.saveBody();
        const filename = this.options.filename || `document-${Date.now()}.md`;
        const notify = typeof content === "string" ? content : this.lastGoodBody;
        void saveMarkdownBlob(content, filename).then((result) => {
            if (result === "cancelled") return;
            if (result === "failed") {
                this.showMessage("Failed to save file");
                return;
            }
            this.showMessage(result === "shared" ? `Shared ${filename}` : `Saved ${filename}`);
            this.options.onDownload?.(notify, filename);
        });
    }

    private async handleExportDocx(): Promise<void> {
        const content = this.flushRawEditor();
        if (!content.trim()) {
            this.showMessage("No content to export");
            return;
        }
        try {
            const { downloadMarkdownAsDocx } = await import("core/document/DocxExport");
            await downloadMarkdownAsDocx(content, {
                title: this.options.filename || "Markdown Content",
                filename: `document-${Date.now()}.docx`,
            });
            this.showMessage("Exported as DOCX successfully");
        } catch (error) {
            console.error("[ViewerView] Failed to export DOCX:", error);
            this.showMessage("Failed to export as DOCX");
        }
    }

    /** Walk light + shadow hosts so env `ui-window` can be stamped for print CSS. */
    private closestPrintFrame(from: Element | null): HTMLElement | null {
        let node: Element | null = from;
        while (node) {
            if (node.matches?.("ui-window, .wf-frame")) return node as HTMLElement;
            const root = node.getRootNode();
            node =
                node.parentElement ??
                (root instanceof ShadowRoot ? (root.host as Element | null) : null);
        }
        return (
            document.querySelector("ui-window.env-ui-window[data-focused][data-ui-window-view='viewer']") ||
            document.querySelector("ui-window.env-ui-window[data-ui-window-view='viewer']") ||
            document.querySelector("ui-window.env-ui-window[data-wf-managed-view='viewer']")
        ) as HTMLElement | null;
    }

    private handlePrint(renderTarget: HTMLElement): void {
        try {
            const rawTarget = this.queryViewerSlotted("[data-raw-target]") as HTMLElement | null;
            const isRawVisible = Boolean(rawTarget && !this.rawEditorHostHidden(rawTarget));
            const printTarget = isRawVisible ? rawTarget : renderTarget;
            const printText = this.elementText(printTarget);

            if (!printTarget || !printText.trim()) {
                this.showMessage("No content to print");
                return;
            }

            printTarget.setAttribute("data-print", "true");
            const root = document.documentElement;
            /* WHY: prose lives in viewer light DOM / shadow; `closest()` does not cross roots. */
            const frame = this.closestPrintFrame(printTarget);
            root.setAttribute("data-print-markdown", "");
            frame?.setAttribute("data-print-window", "");
            let cleared = false;
            const clearPrintMarks = (): void => {
                if (cleared) return;
                cleared = true;
                printTarget.removeAttribute("data-print");
                root.removeAttribute("data-print-markdown");
                frame?.removeAttribute("data-print-window");
                globalThis.removeEventListener("afterprint", clearPrintMarks);
            };
            globalThis.addEventListener("afterprint", clearPrintMarks);
            globalThis?.print?.();
            setTimeout(clearPrintMarks, 4000);

            this.options.onPrint?.(this.flushRawEditor());
        } catch (error) {
            console.error("[ViewerView] Error printing content:", error);
            this.showMessage("Failed to print");
        }
    }

    private async navigateSingletonShell(viewId: ViewId): Promise<void> {
        try {
            const { bootLoader } = await import("boot/BootLoader");
            const shell = bootLoader.getShell();
            if (shell?.navigate && !["window", "tabbed", "environment"].includes(shell.id)) {
                await shell.navigate(viewId);
                return;
            }
        } catch (error) {
            console.warn("[Viewer] BootLoader.navigate unavailable (standalone build?):", error);
        }
        await Promise.resolve(this.shellContext?.navigate?.(viewId));
    }

    /** Push current markdown buffer into Work Center (toolbar attach / channel API). */
    async attachCurrentContentToWorkcenter(): Promise<void> {
        const content = this.flushRawEditor() || "";
        if (!content.trim()) {
            this.showMessage("No content to attach");
            return;
        }

        const filename = this.options.filename || `viewer-${Date.now()}.md`;
        if (shouldHandoffViewToSibling("workcenter")) {
            stashSkuHandoff({ dest: "workcenter", content, filename });
            globalThis.location.assign(publicHrefForSku("process"));
            return;
        }
        const payload = {
            text: content,
            content,
            filename,
            source: "viewer-attach"
        };
        const initialMessage = {
            type: "content-share",
            contentType: "markdown",
            data: payload
        };

        if (this.shellContext && ["window", "tabbed", "environment"].includes(this.shellContext.shellId as string)) {
            try {
                // WHY: window-like shells create fresh per-process view instances, so
                // attach data must travel with the open request instead of going
                // through the singleton registry instance.
                requestOpenView({
                    viewId: "workcenter",
                    target: "window",
                    body: initialMessage,
                    contentType: "application/json"
                });
                this.showMessage("Content attached to Work Center");
                return;
            } catch (error) {
                console.warn("[Viewer] windowed workcenter attach failed:", error);
            }
        }

        // Prefer live BootLoader shell — same singleton instance MinimalShell toolbar uses;
        // `shellContext.navigate` may be missing or stale on some viewer mount paths.
        await this.navigateSingletonShell("workcenter");
        await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        await this.navigateSingletonShell("workcenter");

        // WHY: Same path as explorer → workcenter: protocol + File so unified ingress can defer until
        // workcenter paint; text-only handleMessage races shell hydration on minimal/immersive.
        const markdownFile = new File([content], filename, {
            type: "text/markdown;charset=utf-8"
        });

        try {
            const viaProtocol = await sendViewProtocolMessage({
                type: "content-share",
                source: "viewer",
                destination: "workcenter",
                contentType: "text/markdown",
                attachments: [{ data: markdownFile, source: "viewer-workcenter-attach" }],
                data: { ...payload, sourcePath: filename } as Record<string, unknown>,
                metadata: { filename, sourcePath: filename }
            });
            if (viaProtocol) {
                this.showMessage("Content attached to Work Center");
                return;
            }
        } catch (error) {
            console.warn("[Viewer] protocol workcenter attach failed:", error);
        }

        try {
            const workcenter =
                ViewRegistry.getLoaded("workcenter") ||
                await ViewRegistry.load("workcenter", { shellContext: this.shellContext as HostShellContext | undefined });
            if (workcenter?.handleMessage) {
                await workcenter.handleMessage({
                    ...initialMessage,
                    data: { ...payload, file: markdownFile, files: [markdownFile] }
                });
                this.showMessage("Content attached to Work Center");
                return;
            }
        } catch (error) {
            console.warn("[Viewer] direct workcenter attach failed:", error);
        }

        this.showMessage("Attach failed — open Work Center and try again");
    }

    private handleOpenStyleSettings(): void {
        try {
            this.shellContext?.navigate?.("settings", {
                tab: "markdown",
                focus: "style"
            });
            this.showMessage("Opened Markdown style settings");
        } catch (error) {
            console.warn("[Viewer] Failed to open style settings:", error);
            this.showMessage("Failed to open style settings");
        }
    }

    private handleFileDrop(e: DragEvent): void {
        void this.ingestDroppedFiles(e.dataTransfer);
    }

    /** True when this viewer should own global file drop / paste (demo or active shell tab). */
    private viewerAcceptsGlobalInput(): boolean {
        const nav = this.shellContext
            ? (this.shellContext as Record<string, unknown>).navigationState
            : undefined;
        const current =
            nav && typeof nav === "object" && "currentView" in nav
                ? String((nav as { currentView?: unknown }).currentView || "") || undefined
                : undefined;
        if (current && current !== this.id) {
            /* WHY: md.u2re.space can keep a stale `home` nav id while the viewer is the painted surface. */
            if (inferCwspSkuFromLocation() !== "document") return false;
        }
        if (this.isViewVisible) return true;
        /* WHY: Document SKU can paint before onShow; a connected shell still owns drop. */
        return Boolean(this.element?.isConnected || this.slotProjectingHost?.isConnected);
    }

    private bindWindowMarkdownDnD(highlightEl: HTMLElement | null): void {
        this.windowDnDController?.abort();
        this.windowDnDController = new AbortController();
        const signal = this.windowDnDController.signal;
            const fileDrag = (e: DragEvent): boolean => {
                if (!this.viewerAcceptsGlobalInput()) return false;
                const types = e.dataTransfer?.types;
                const listed = types ? Array.from(types) : [];
                if (listed.length && !listed.some((type) => type.toLowerCase() === "files")) return false;
                const node = e.target;
                const el =
                    node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
                /* WHY: Path bar is an Explorer-style address field — file drops must open, not type. */
                if (el?.closest("[data-viewer-pathbar], [data-viewer-path], [data-viewer-path-form], [data-viewer-chrome]")) {
                    return true;
                }
                if (el?.closest("input, textarea, select, [contenteditable='true']")) return false;
                return true;
            };
        window.addEventListener(
            "dragover",
            (e) => {
                if (!fileDrag(e)) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
                highlightEl?.classList.add("dragover");
            },
            { signal, capture: true }
        );
        window.addEventListener(
            "drop",
            (e) => {
                if (!fileDrag(e)) return;
                e.preventDefault();
                e.stopPropagation();
                highlightEl?.classList.remove("dragover");
                this.handleFileDrop(e as DragEvent);
            },
            { signal, capture: true }
        );
    }

    private async ingestDroppedFiles(dt: DataTransfer | null | undefined): Promise<void> {
        if (!dt) return;
        this.openEpoch += 1;
        const items = Array.from(dt.items || []);
        const files: File[] = [];
        let directoryHandle: FileSystemDirectoryHandle | null = null;
        for (const item of items) {
            if (item.kind !== "file") continue;
            /* INVARIANT: Chromium empties `dt.files` after getAsFileSystemHandle — read File first. */
            const asFile = typeof item.getAsFile === "function" ? item.getAsFile() : null;
            if (asFile) {
                files.push(asFile);
                continue;
            }
            const getHandle = (
                item as DataTransferItem & {
                    getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
                }
            ).getAsFileSystemHandle;
            if (typeof getHandle !== "function") continue;
            try {
                const handle = await getHandle.call(item);
                if (handle?.kind === "directory") {
                    directoryHandle = handle as FileSystemDirectoryHandle;
                    break;
                }
                if (handle?.kind === "file" && "getFile" in handle) {
                    const fromHandle = await (handle as FileSystemFileHandle).getFile();
                    if (fromHandle) files.push(fromHandle);
                }
            } catch {
                /* next item */
            }
        }
        if (!files.length) files.push(...Array.from(dt.files || []));

        if (directoryHandle) {
            const dir = directoryHandle;
            const root = mountPickedDirectory(dir, "md");
            this.boundMountRoot = root;
            this.boundDirectory = dir;
            const pick = this.pickMarkdownOrTextFile(files) || files.find((f) => this.looksLikeBinaryPreviewFile(f));
            if (!pick) {
                this.showMessage("Bound folder — open a .md or image");
                return;
            }
            const droppedRel = (pick as File & { webkitRelativePath?: string }).webkitRelativePath || pick.name;
            const rel = relPathCandidates(droppedRel).find((c) => c.endsWith(pick.name)) || pick.name;
            const ok = await this.ingestOpenedFile(pick, { virtualPath: `${root}${rel}`, filename: pick.name });
            if (ok) this.showMessage(`Opened ${pick.name}`);
            return;
        }

        if (files.length > 0) {
            const pick = this.pickMarkdownOrTextFile(files) || files.find((f) => this.looksLikeBinaryPreviewFile(f));
            if (!pick) {
                this.showMessage("Drop a .md, text, or image file");
                return;
            }
            try {
                const ok = await this.ingestOpenedFile(pick, { filename: pick.name });
                if (ok) this.showMessage(`Loaded ${pick.name}`);
            } catch {
                this.showMessage("Failed to read dropped file");
            }
            return;
        }

        const uri =
            (dt.getData("text/uri-list") || "").split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("#"))?.trim() ||
            dt.getData("text/plain")?.trim();
        if (uri && /^https?:\/\//i.test(uri) && this.isLikelyMarkdownUrl(uri)) {
            const ok = await this.openMarkdownFromUrl(uri);
            if (ok) this.showMessage("Opened dropped link");
            else this.showMessage("Could not load dropped URL");
            return;
        }
        if (uri && this.isLikelyMarkdownUrl(uri)) {
            this.showMessage("Dropped link must be http(s) to load in the browser");
        }
    }

    private pickMarkdownOrTextFile(files: File[]): File | null {
        const scored = [...files].sort((a, b) => {
            const am = this.isMarkdownFilename(a.name) ? 0 : 1;
            const bm = this.isMarkdownFilename(b.name) ? 0 : 1;
            return am - bm || a.name.localeCompare(b.name);
        });
        for (const f of scored) {
            if (this.isTextLikeFile(f)) return f;
        }
        return null;
    }

    private isMarkdownFilename(name: string): boolean {
        return /\.(?:md|markdown|mdown|mkd|mkdn|mdtxt|mdtext)$/i.test((name || "").trim());
    }

    private async handlePaste(e: ClipboardEvent): Promise<void> {
        if (!this.shouldHandlePaste(e)) return;
        if (!e.clipboardData) return;

        const itemFiles = Array.from(e.clipboardData.items || [])
            .map((item) => item.kind === "file" && item.getAsFile ? item.getAsFile() : null)
            .filter((file): file is File => !!file);
        const files = itemFiles.length > 0 ? itemFiles : Array.from(e.clipboardData.files || []);

        const text = e.clipboardData.getData("text/plain");
        if (files.length === 0 && (!text || !text.trim())) return;

        e.preventDefault();
        e.stopPropagation();

        await this.ingestPastedPayload(files, text);
    }

    /**
     * Mobile / no-keyboard: read clipboard via Async Clipboard API (user gesture from toolbar tap).
     */
    private async handlePasteFromToolbar(): Promise<void> {
        if (!this.element || !this.viewerAcceptsGlobalInput()) {
            this.showMessage("Open the Viewer tab to paste");
            return;
        }
        if (document.visibilityState !== "visible") return;

        try {
            const { files, text } = await this.readSystemClipboard();
            if (files.length === 0 && (!text || !text.trim())) {
                this.showMessage("Clipboard is empty or access denied");
                return;
            }
            if ((this.viewMode === "raw" || this.viewMode === "hex") && files.length === 0 && text) {
                if (this.insertTextInRawEditor(text)) {
                    this.showMessage("Pasted at selection");
                    return;
                }
            }
            await this.ingestPastedPayload(files, text);
        } catch (error) {
            console.error("[ViewerView] Paste from toolbar failed:", error);
            this.showMessage("Could not read clipboard — check permissions");
        }
    }

    private async readSystemClipboard(): Promise<{ files: File[]; text?: string }> {
        const files: File[] = [];
        let text: string | undefined;

        const deviceText = await readClipboardTextFromDeviceSafe();
        if (deviceText.trim()) return { files, text: deviceText };

        if (typeof navigator === "undefined" || !navigator.clipboard) {
            return { files, text };
        }

        try {
            if (typeof navigator.clipboard.read === "function") {
                const items = await Promise.race([
                    navigator.clipboard.read(),
                    new Promise<ClipboardItem[]>((resolve) =>
                        globalThis.setTimeout(() => resolve([]), 3500)
                    )
                ]);
                let mdNameIndex = 0;

                for (const item of items) {
                    for (const type of item.types) {
                        const lower = type.toLowerCase();
                        if (lower === "text/html") continue;

                        let blob: Blob;
                        try {
                            blob = await item.getType(type);
                        } catch {
                            continue;
                        }
                        if (!blob || blob.size === 0) continue;

                        if (lower === "text/plain") {
                            if (blob.size > VIEWER_CLIPBOARD_READ_TEXT_MAX_BYTES) continue;
                            const t = await blob.text();
                            if (t) text = text ?? t;
                            continue;
                        }

                        if (lower.startsWith("image/")) {
                            const ext = lower.split("/")[1] || "img";
                            files.push(new File([blob], `paste.${ext}`, { type }));
                            continue;
                        }

                        // Markdown / text documents as file (OS often exposes copied .md this way)
                        if (
                            lower === "text/markdown" ||
                            lower === "text/x-markdown" ||
                            lower === "text/md" ||
                            lower.includes("markdown")
                        ) {
                            if (blob.size > VIEWER_CLIPBOARD_READ_TEXT_MAX_BYTES) continue;
                            files.push(
                                new File([blob], `pasted-${mdNameIndex++}.md`, {
                                    type: "text/markdown"
                                })
                            );
                            continue;
                        }

                        if (lower.startsWith("text/")) {
                            if (blob.size > VIEWER_CLIPBOARD_READ_TEXT_MAX_BYTES) continue;
                            files.push(
                                new File([blob], `pasted-${mdNameIndex++}.md`, {
                                    type
                                })
                            );
                            continue;
                        }

                        // Opaque MIME (e.g. copied file) — if it looks like UTF-8 text, treat as .md
                        const sniffed = await this.sniffBlobAsUtf8MarkdownFile(blob, mdNameIndex);
                        if (sniffed) {
                            files.push(sniffed);
                            mdNameIndex++;
                        }
                    }
                }

                if (files.length > 0 || (text && text.trim())) {
                    return { files, text };
                }
            }
        } catch {
            // Fall through to readText()
        }

        try {
            const t = await navigator.clipboard.readText();
            if (t) text = text ?? t;
        } catch {
            /* ignore */
        }

        return { files, text };
    }

    /**
     * Clipboard sometimes exposes a copied file as application/octet-stream; if bytes look like UTF-8 text, open as .md.
     */
    private async sniffBlobAsUtf8MarkdownFile(blob: Blob, nameIndex: number): Promise<File | null> {
        const maxBytes = 4 * 1024 * 1024;
        if (blob.size > maxBytes) return null;

        const sampleSize = Math.min(blob.size, 24576);
        const sample = blob.slice(0, sampleSize);
        const buf = new Uint8Array(await sample.arrayBuffer());
        if (buf.length === 0) return null;
        if (buf.includes(0)) return null;

        let printable = 0;
        for (let i = 0; i < buf.length; i++) {
            const c = buf[i]!;
            if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 160) printable++;
        }
        if (printable / buf.length < 0.9) return null;

        return new File([blob], `pasted-${nameIndex}.md`, { type: "text/markdown" });
    }

    private async ingestPastedPayload(files: File[], textPlain: string | undefined): Promise<void> {
        if (files.length > 0) {
            const textFile = files.find((file) => this.isTextLikeFile(file));
            const binaryFile = files.find((file) => this.looksLikeBinaryPreviewFile(file));
            const pick = textFile || binaryFile || files[0];
            try {
                const ok = await this.ingestOpenedFile(pick, { filename: pick.name });
                if (ok) this.showMessage(`Opened ${pick.name || "pasted document"}`);
                return;
            } catch (error) {
                console.error("[ViewerView] Failed to read pasted file:", error);
                this.showMessage("Failed to read pasted file");
                return;
            }
        }

        const text = textPlain;
        if (!text || !text.trim()) {
            return;
        }

        try {
            const raw = text.trim();
            if (
                raw.length <= VIEWER_INGEST_BASE64_PROBE_MAX &&
                (parseDataUrl(raw) || isBase64Like(raw))
            ) {
                const asset = await normalizeDataAsset(raw, {
                    namePrefix: "pasted-doc",
                    uriComponent: true
                });
                if (this.looksLikeBinaryPreviewFile(asset.file)) {
                    await this.ingestOpenedFile(asset.file, { filename: asset.file.name });
                    return;
                }
                if (!this.isTextLikeFile(asset.file)) {
                    this.showMessage("Pasted data is not a text/markdown document");
                    return;
                }
                const content = await asset.file.text();
                this.setContent(content, asset.file.name, null);
                this.showMessage("Opened pasted encoded document");
                return;
            }

            this.setContent(raw, undefined, null);
            this.showMessage("Content pasted");
        } catch (error) {
            console.error("[ViewerView] Failed to process pasted data:", error);
            this.showMessage("Failed to process pasted content");
        }
    }

    private looksLikeBinaryPreviewFile(file: File): boolean {
        return looksLikePreviewableBinary(file);
    }

    /** Share Target / Open-with: route by file type to markdown, text editor, hex or preview. */
    private async paintSharedIngressFile(
        file: File,
        filename?: string,
        source?: string | null
    ): Promise<boolean> {
        const name = String(filename || file.name || "file").trim();
        const mime = String(file.type || "").toLowerCase();
        const bytes = new Uint8Array(await file.arrayBuffer().catch(() => new ArrayBuffer(0)));
        const isSvg = looksLikeSvgDocument(name, mime, bytes);
        const isXml = looksLikeXmlDocument(name, mime, bytes);
        const isMarkdown = looksLikeMarkdownDocument(name, mime);
        const isImage = looksLikeRasterImage(name, mime);
        const isPdf = looksLikePdf(name, mime);
        const forceBinary = HEX_ONLY_NAME.test(basenameOf(name));
        const isText = !forceBinary && (looksLikeTextMimeOrName(name, mime) || bytesLookTextual(bytes));
        const imageDefaultMode = isImage ? await this.getImageDefaultMode() : "preview";
        const defaultMode = defaultViewerModeForDocument({ name, mime, bytes, imageDefaultMode });
        if (isSvg || isImage || isPdf || forceBinary || (!isMarkdown && !isText && !isXml)) {
            await this.showSharedBinaryPreview(file, {
                defaultMode: isSvg || isXml ? "raw" : defaultMode,
                filename: name,
                mime,
                bytes
            });
            if (name) this.options.filename = name;
            if (source) {
                this.sourceUrl = this.normalizeSourceUrl(source);
                this.options.source = source;
                this.syncOpenedPath(this.sourceUrl);
            }
            return true;
        }
        if (!bytesLookTextual(bytes) && !isMarkdown && !isXml) {
            await this.showSharedBinaryPreview(file, { defaultMode: "hex", filename: name, mime, bytes });
            if (name) this.options.filename = name;
            if (source) {
                this.sourceUrl = this.normalizeSourceUrl(source);
                this.options.source = source;
                this.syncOpenedPath(this.sourceUrl);
            }
            return true;
        }
        const textEncoding = await this.getTextEncodingMode();
        const body = decodeBytesWithEncoding(bytes, textEncoding);
        if (!String(body || "").trim() && bytes.length > 0) {
            await this.showSharedBinaryPreview(file, { defaultMode: "hex", filename: name, mime, bytes });
            if (name) this.options.filename = name;
            if (source) {
                this.sourceUrl = this.normalizeSourceUrl(source);
                this.options.source = source;
                this.syncOpenedPath(this.sourceUrl);
            }
            return true;
        }
        if (!String(body || "").trim()) return false;
        this.ingestOpenedMarkdownBody(body, name || file.name, source ?? null, defaultMode, textEncoding, bytes);
        return true;
    }

    /**
     * Open a dropped / pasted / picked file using Open & share policy.
     * Images and PDFs render in-place by default instead of being read as UTF-8.
     */
    private async ingestOpenedFile(
        file: File,
        opts?: { virtualPath?: string | null; filename?: string; channel?: OpenChannel | OpenChannel[] }
    ): Promise<boolean> {
        /* INVARIANT: Document SKU drop/paste paints here. Settings workcenter/explorer sinks have no host. */
        if (inferCwspSkuFromLocation() === "document") {
            return this.paintSharedIngressFile(file, opts?.filename, opts?.virtualPath ?? null);
        }
        const settings: AppSettings = loadSettings();
        rememberOpenPolicyFromSettings(settings);
        const kind = classifyOpenKind(file);
        const sink = resolveOpenPolicy(
            resolveHostOpenPolicy(settings),
            "viewer",
            kind,
            opts?.channel || "open"
        );
        if (sink === "workcenter") {
            return this.handoffOpenedFile("workcenter", file, opts?.virtualPath);
        }
        if (sink === "explorer") {
            return this.handoffOpenedFile("explorer", file, opts?.virtualPath);
        }
        if (sink === "external" || sink === "system") {
            const url = URL.createObjectURL(file);
            this.assetObjectUrls.push(url);
            try {
                const opened = globalThis.open?.(url, "_blank", "noopener,noreferrer");
                if (opened) return true;
            } catch {
                /* fall through to in-viewer preview */
            }
        }
        if (this.looksLikeBinaryPreviewFile(file)) {
            await this.showSharedBinaryPreview(file);
            if (opts?.virtualPath) {
                this.sourceUrl = this.normalizeSourceUrl(opts.virtualPath);
                this.options.source = opts.virtualPath;
            }
            if (opts?.filename || file.name) this.options.filename = opts?.filename || file.name;
            return true;
        }
        if (!this.isTextLikeFile(file)) {
            this.showMessage(`Unsupported file type for viewer: ${file.name || file.type || "binary file"}`);
            return false;
        }
        const text = await file.text().catch(() => "");
        this.ingestOpenedMarkdownBody(text, opts?.filename || file.name, opts?.virtualPath ?? null);
        return true;
    }

    private async handoffOpenedFile(
        dest: "workcenter" | "explorer",
        file: File,
        virtualPath?: string | null
    ): Promise<boolean> {
        const filename = file.name || (dest === "explorer" ? "file" : "document.md");
        const src = String(virtualPath || filename);
        if (shouldHandoffViewToSibling(dest)) {
            try {
                const content = this.isTextLikeFile(file) ? await file.text() : "";
                stashSkuHandoff({ dest, content, filename, src });
            } catch {
                stashSkuHandoff({ dest, filename, src });
            }
            globalThis.location.assign(publicHrefForSku(dest === "explorer" ? "explorer" : "process"));
            return true;
        }
        try {
            const sent = await sendViewProtocolMessage({
                type: dest === "explorer" ? "file-save" : "content-share",
                source: "viewer",
                destination: dest,
                contentType: file.type || "application/octet-stream",
                attachments: [{ data: file, source: "viewer-open-policy" }],
                data: { filename, path: src, source: src }
            });
            if (sent) {
                this.showMessage(dest === "explorer" ? `Sent ${filename} to Explorer` : `Sent ${filename} to Work Center`);
                return true;
            }
        } catch (error) {
            console.warn("[Viewer] Open-policy handoff failed:", error);
        }
        if (this.looksLikeBinaryPreviewFile(file)) {
            await this.showSharedBinaryPreview(file);
            return true;
        }
        this.showMessage(`Could not send ${filename} to ${dest}`);
        return false;
    }

    private async getTextEncodingMode(): Promise<TextEncodingMode> {
        try {
            const stored = globalThis.localStorage?.getItem?.("cwsp:text-encoding");
            if (stored) return normalizeHexEncoding(stored);
        } catch {
            /* private mode */
        }
        try {
            const settings = await loadSettings();
            return normalizeHexEncoding(settings?.views?.reader?.textEncoding || "auto");
        } catch {
            return "auto";
        }
    }

    private async getImageDefaultMode(): Promise<"preview" | "hex"> {
        try {
            const settings = await loadSettings();
            const raw = String(settings?.views?.reader?.imageDefaultMode || "preview")
                .trim()
                .toLowerCase();
            return raw === "hex" ? "hex" : "preview";
        } catch {
            return "preview";
        }
    }

    private binaryPreviewMime(kind: BinaryPreviewKind, name: string, mime: string): string {
        if (mime && !mime.startsWith("application/octet-stream")) return mime;
        if (kind === "svg") return "image/svg+xml";
        if (kind === "pdf") return "application/pdf";
        if (kind === "image") {
            const ext = basenameOf(name).toLowerCase();
            if (/\.png$/.test(ext)) return "image/png";
            if (/\.jpe?g$/.test(ext)) return "image/jpeg";
            if (/\.gif$/.test(ext)) return "image/gif";
            if (/\.webp$/.test(ext)) return "image/webp";
            if (/\.bmp$/.test(ext)) return "image/bmp";
            if (/\.avif$/.test(ext)) return "image/avif";
            return "image/png";
        }
        return "application/octet-stream";
    }

    /** Render current binary bytes into the Interpret surface (image / SVG / PDF / download fallback). */
    private renderBinaryPreviewSurface(): void {
        const target = this.queryViewerSlotted("[data-render-target]");
        if (!target) return;
        const kind = this.binaryPreviewKind;
        const name = this.options.filename || "file";
        const mime = this.binaryPreviewMime(kind, name, this.currentMimeType);
        if (this.previewObjectUrl) {
            try {
                URL.revokeObjectURL(this.previewObjectUrl);
            } catch {
                /* ignore */
            }
            this.previewObjectUrl = null;
        }
        const blob = new Blob([this.lastGoodBytes], { type: mime });
        const url = URL.createObjectURL(blob);
        this.previewObjectUrl = url;
        target.replaceChildren();
        if (kind === "svg" || kind === "image") {
            const img = document.createElement("img");
            img.className = "view-viewer__share-preview";
            img.src = url;
            img.alt = name;
            img.style.maxWidth = "100%";
            img.style.height = "auto";
            target.append(img);
        } else if (kind === "pdf") {
            const frame = document.createElement("iframe");
            frame.className = "view-viewer__share-preview";
            frame.src = url;
            frame.title = name;
            frame.style.width = "100%";
            frame.style.minHeight = "70vh";
            frame.style.border = "0";
            target.append(frame);
        } else {
            const p = document.createElement("p");
            p.textContent = `Opened ${name} (${this.lastGoodBytes.length} bytes)`;
            const a = document.createElement("a");
            a.href = url;
            a.download = name;
            a.textContent = "Download";
            target.append(p, a);
        }
    }

    /** Image / SVG / PDF / downloadable blob — not markdown ingest. */
    private async showSharedBinaryPreview(
        file: File,
        opts?: {
            defaultMode?: ViewerDefaultMode;
            filename?: string;
            mime?: string;
            bytes?: Uint8Array;
            encoding?: TextEncodingMode;
        }
    ): Promise<void> {
        this.binaryPreviewActive = true;
        this.pendingBinaryPreview = null;
        const bytes = opts?.bytes ?? new Uint8Array(await file.arrayBuffer().catch(() => new ArrayBuffer(0)));
        const name = String(opts?.filename || file.name || "file");
        const mime = String(opts?.mime || file.type || "").toLowerCase();
        const kind = binaryPreviewKindForDocument({ name, mime, bytes });
        this.binaryPreviewKind = kind;
        this.currentMimeType = mime || this.binaryPreviewMime(kind, name, mime);
        this.options.filename = name;
        if (kind === "svg" || looksLikeTextMimeOrName(name, mime)) {
            const enc = normalizeHexEncoding(opts?.encoding || (kind === "svg" ? await this.getTextEncodingMode() : "auto"));
            this.currentTextEncoding = enc;
            const text = decodeBytesWithEncoding(bytes, enc);
            this.adoptTextBody(text, { encoding: enc, bytes });
            const raw = this.rawEditorEl();
            if (isRawEditorHost(raw)) {
                raw.setEncoding(enc, false);
                raw.value = text;
            }
        } else {
            this.adoptBytes(bytes);
        }
        const previewMode = opts?.defaultMode ?? defaultViewerModeForDocument({
            name,
            mime: this.currentMimeType,
            bytes,
            imageDefaultMode: kind === "image" ? await this.getImageDefaultMode() : "preview"
        });
        this.renderBinaryPreviewSurface();
        this.viewMode = previewMode;
        this.applyViewSurfaces(this.rawEditorEl(), this.queryViewerSlotted("[data-render-target]"));
        if (previewMode === "hex") this.paintHexFromBytes();
        if (previewMode === "raw") {
            const raw = this.rawEditorEl();
            if (isRawEditorHost(raw)) raw.value = decodeTextBytes(bytes);
        }
        this.showMessage(name);
    }

    private flushPendingBinaryPreview(): void {
        const file = this.pendingBinaryPreview;
        if (file) void this.showSharedBinaryPreview(file);
    }

    private isTextLikeFile(file: File): boolean {
        const name = file.name || "";
        const type = file.type || "";
        if (looksLikeRasterImage(name, type) || looksLikePdf(name, type)) return false;
        if (HEX_ONLY_NAME.test(basenameOf(name))) return false;
        if (looksLikeSvgDocument(name, type) || looksLikeXmlDocument(name, type)) return true;
        if (looksLikeMarkdownDocument(name, type) || looksLikeTextMimeOrName(name, type)) return true;
        return false;
    }

    private shouldHandlePaste(e: ClipboardEvent): boolean {
        if (!this.element || !this.viewerAcceptsGlobalInput()) return false;
        if (document.visibilityState !== "visible") return false;

        const target = e.target as HTMLElement | null;
        if (!target) return false;

        if (target.closest("[data-viewer-path]")) {
            const items = e.clipboardData?.items;
            const hasFile = !!items && Array.from(items).some((item) => item.kind === "file");
            if (!hasFile) return false;
        } else if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) {
            return false;
        }

        const hasFocusWithinView = this.viewBranchesContain(document.activeElement);
        const targetInView = this.viewBranchesContain(target);
        const hoverWithinView = this.isPointerInView || this.viewBranchesHover();

        return targetInView || hasFocusWithinView || hoverWithinView;
    }

    private saveState(): void {
        /* WHY: view mode must not flush a hidden empty raw host over loaded markdown. */
        if (this.hexEditorDirty || this.viewMode === "hex") this.flushHexEditor();
        const flushed =
            this.rawEditorDirty || this.viewMode === "raw" ? this.flushRawEditor() : this.contentRef.value || "";
        const content = String(flushed || "").trim()
            || (this.userClearedDocument ? String(flushed || "") : this.lastGoodBody);
        this.stateManager.save({
            content,
            filename: this.options.filename,
            source: this.persistableSource()
        });
    }

    private handleNewDocument(): void {
        this.rememberedSaveHandle = null;
        this.rememberedNativeWriteUri = null;
        this.sourceUrl = null;
        this.options.source = undefined;
        this.options.filename = undefined;
        this.binaryPreviewActive = false;
        this.binaryPreviewKind = "none";
        this.currentMimeType = "";
        this.currentTextEncoding = "auto";
        this.pendingBinaryPreview = null;
        this.pathHistory = [];
        this.pathHistoryIndex = -1;
        this.rawEditorDirty = false;
        this.userClearedDocument = true;
        this.lastGoodBody = DEFAULT_CONTENT;
        this.lastGoodBytes = new TextEncoder().encode(DEFAULT_CONTENT);
        this.preferByteSave = false;
        this.hexEditorDirty = false;
        this.viewMode = "raw";
        const raw = this.rawEditorEl();
        const renderTarget = this.queryViewerSlotted("[data-render-target]");
        if (renderTarget) renderTarget.hidden = true;
        this.setRawEditorVisible(true, raw);
        this.setHexEditorVisible(false);
        this.syncViewerViewMode();
        /* WHY: saveState → flushRawEditor would write the old draft back into contentRef. */
        if (isRawEditorHost(raw) && typeof (raw as { clearDraft?: () => void }).clearDraft === "function") {
            (raw as { clearDraft: () => void }).clearDraft();
        } else {
            const source = this.rawSourceEl(raw);
            if (source instanceof HTMLTextAreaElement) source.value = "\n";
            else if (source) source.textContent = "\n";
        }
        this.contentRef.value = "\n";
        this.syncOpenedPath("");
        this.syncPathBackButton();
        this.saveState();
        if (isRawEditorHost(raw) && typeof (raw as { placeCaretAtStart?: () => void }).placeCaretAtStart === "function") {
            (raw as { placeCaretAtStart: () => void }).placeCaretAtStart();
        } else {
            this.handleSelectAll();
            const sel = document.getSelection();
            if (sel?.rangeCount) {
                const range = sel.getRangeAt(0);
                range.collapse(true);
                sel.removeAllRanges();
                sel.addRange(range);
            }
        }
    }

    private showMessage(message: string): void {
        const show =
            this.shellContext?.showMessage ||
            this.options?.shellContext?.showMessage;
        if (typeof show === "function") {
            show.call(this.shellContext || this.options?.shellContext, message);
            return;
        }
        console.log(`[Viewer] ${message}`);
    }

    private normalizeMarkdownExtensionFlags(rawFlags?: string): string {
        const normalized = (rawFlags || DEFAULT_MARKDOWN_EXTENSION_FLAGS)
            .split("")
            .filter((flag, index, array) =>
                /[dgimsuvy]/.test(flag) && array.indexOf(flag) === index)
            .join("");
        return normalized || DEFAULT_MARKDOWN_EXTENSION_FLAGS;
    }

    private applyCustomMarkdownExtensions(markdown: string): string {
        const source = markdown || "";
        const rules = Array.isArray(this.markdownSettings.extensions)
            ? this.markdownSettings.extensions
            : [];
        if (rules.length === 0 || !source) return source;

        let result = source;
        for (const rule of rules) {
            if (!rule || rule.enabled === false) continue;
            const pattern = (rule.pattern || "").trim();
            if (!pattern) continue;
            try {
                const regex = new RegExp(pattern, this.normalizeMarkdownExtensionFlags(rule.flags));
                result = result.replace(regex, rule.replacement ?? "");
            } catch (error) {
                console.warn("[Viewer] Skipping invalid markdown extension rule:", {
                    id: rule.id,
                    pattern,
                    flags: rule.flags,
                    error
                });
            }
        }
        return result;
    }

    private applyMarkdownPlugins(markdown: string): string {
        let result = markdown || "";
        if (!result) return result;

        if (this.markdownSettings.plugins.smartTypography) {
            result = result
                .replace(/\.\.\./g, "&hellip;")
                .replace(/(^|[^\-])---([^\-]|$)/g, "$1&mdash;$2")
                .replace(/(^|[^\-])--([^\-]|$)/g, "$1&ndash;$2");
        }

        if (this.markdownSettings.plugins.softBreaksAsBr) {
            result = result.replace(/([^\n])\n(?!\n)/g, "$1  \n");
        }

        return result;
    }

    private getFontFamilyFromPreset(): string {
        const preset = this.markdownSettings.fontFamily;
        if (preset === "serif") return "Georgia, Cambria, 'Times New Roman', Times, serif";
        if (preset === "mono") return 'var(--font-family-mono, "Fira Code", "Fira Mono", "JetBrains Mono", "Cascadia Mono", "Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono", "Roboto Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace)';
        if (preset === "sans") return "Inter, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
        return "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
    }

    private applyRenderedLinkBehavior(root: HTMLElement): void {
        const links = Array.from(root.querySelectorAll("a[href]")) as HTMLAnchorElement[];
        for (const link of links) {
            const href = (link.getAttribute("href") || "").trim();
            if (!href) continue;
            const isHash = href.startsWith("#");
            const isExternal = /^(https?:)?\/\//i.test(href);
            if (this.markdownSettings.plugins.externalLinksNewTab && isExternal && !isHash) {
                link.target = "_blank";
                link.rel = "noopener noreferrer";
            } else {
                if (link.target === "_blank") link.removeAttribute("target");
                if (link.rel === "noopener noreferrer") link.removeAttribute("rel");
            }
        }
    }

    private getPresetVariablesCss(): string {
        const preset = this.markdownSettings.preset;
        if (preset === "classic") {
            return `
                --md-letter-spacing: 0;
                --md-h1-size: 2.05em;
                --md-h2-size: 1.65em;
                --md-p-margin: 1.05em;
            `;
        }
        if (preset === "compact") {
            return `
                --md-letter-spacing: -0.01em;
                --md-h1-size: 1.8em;
                --md-h2-size: 1.45em;
                --md-p-margin: 0.72em;
            `;
        }
        if (preset === "paper") {
            return `
                --md-letter-spacing: 0.005em;
                --md-h1-size: 2em;
                --md-h2-size: 1.6em;
                --md-p-margin: 0.95em;
            `;
        }
        return `
            --md-letter-spacing: 0;
            --md-h1-size: 1.95em;
            --md-h2-size: 1.55em;
            --md-p-margin: 0.9em;
        `;
    }

    private buildCustomStyleText(): string {
        const pageSize = this.markdownSettings.page.size || "auto";
        const pageOrientation = this.markdownSettings.page.orientation || "portrait";
        const pageMargin = Number.isFinite(this.markdownSettings.page.marginMm)
            ? Math.max(5, Math.min(40, this.markdownSettings.page.marginMm))
            : 12;
        const printScale = Number.isFinite(this.markdownSettings.printScale)
            ? Math.max(0.5, Math.min(1.5, this.markdownSettings.printScale))
            : 1;
        const fontSizePx = Number.isFinite(this.markdownSettings.fontSizePx)
            ? Math.max(12, Math.min(26, this.markdownSettings.fontSizePx))
            : 16;
        const lineHeight = Number.isFinite(this.markdownSettings.lineHeight)
            ? Math.max(1.1, Math.min(2.2, this.markdownSettings.lineHeight))
            : 1.7;
        const maxWidth = Number.isFinite(this.markdownSettings.contentMaxWidthPx)
            ? Math.max(500, Math.min(1400, this.markdownSettings.contentMaxWidthPx))
            : 860;

        const systemCss = `
            .cw-view-viewer-shell .markdown-viewer-content {
                font-family: ${this.getFontFamilyFromPreset()};
                font-size: ${fontSizePx}px;
                line-height: ${lineHeight};
                letter-spacing: var(--md-letter-spacing, 0);
                padding: 1rem 1.1rem 3rem;
            }

            .cw-view-viewer-shell .markdown-viewer-content h1 { font-size: var(--md-h1-size, 1.95em); }
            .cw-view-viewer-shell .markdown-viewer-content h2 { font-size: var(--md-h2-size, 1.55em); }
            .cw-view-viewer-shell .markdown-viewer-content p,
            .cw-view-viewer-shell .markdown-viewer-content li {
                margin-block: var(--md-p-margin, 0.9em);
            }

            .cw-view-viewer-shell .markdown-viewer-content {
                ${this.getPresetVariablesCss()}
            }
        `;

        const modulesCss = `
            ${this.markdownSettings.modules.typography ? "" : `
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root p,
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root li,
            .cw-view-viewer-shell .markdown-viewer-content p,
            .cw-view-viewer-shell .markdown-viewer-content li {
                margin-block: 0.35em;
            }
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root h1,
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root h2,
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root h3,
            .cw-view-viewer-shell .markdown-viewer-content h1,
            .cw-view-viewer-shell .markdown-viewer-content h2,
            .cw-view-viewer-shell .markdown-viewer-content h3 {
                margin-block: 0.45em;
            }`}

            ${this.markdownSettings.modules.lists ? `
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root ul,
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root ol {
                margin-block: 0.65em;
                padding-inline-start: 1.35em;
            }
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root li {
                margin-block: 0.28em;
            }
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root li > ul,
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root li > ol {
                margin-block: 0.4em;
            }` : `
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root ul,
            .cw-view-viewer-shell .markdown-viewer-content .view-viewer__md-root ol {
                padding-inline-start: 1.15em;
            }`}

            ${this.markdownSettings.modules.codeBlocks ? `
            .cw-view-viewer-shell .markdown-viewer-content pre {
                border-radius: 10px;
                padding: 0.8rem 1rem;
                overflow-x: auto;
            }
            .cw-view-viewer-shell .markdown-viewer-content code {
                font-family: var(--font-family-mono, "Fira Code", "Fira Mono", "JetBrains Mono", "Cascadia Mono", "Noto Sans Mono", "DejaVu Sans Mono", "Liberation Mono", "Roboto Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace);
                font-size: 0.92em;
            }` : ""}

            ${this.markdownSettings.modules.tables ? `
            .cw-view-viewer-shell .markdown-viewer-content table {
                inline-size: 100%;
                border-collapse: collapse;
                margin: 1rem 0;
            }
            .cw-view-viewer-shell .markdown-viewer-content th,
            .cw-view-viewer-shell .markdown-viewer-content td {
                border: 1px solid color-mix(in oklab, currentColor 18%, transparent);
                padding: 0.45rem 0.6rem;
                text-align: left;
                vertical-align: top;
            }` : ""}

            ${this.markdownSettings.modules.blockquotes ? `
            .cw-view-viewer-shell .markdown-viewer-content blockquote {
                border-inline-start: 4px solid color-mix(in oklab, currentColor 30%, transparent);
                padding-inline: 1rem;
                margin-inline: 0;
            }` : ""}

            ${this.markdownSettings.modules.media ? `
            .cw-view-viewer-shell .markdown-viewer-content img,
            .cw-view-viewer-shell .markdown-viewer-content video {
                max-inline-size: 100%;
                border-radius: 8px;
                display: block;
                margin-inline: auto;
            }` : ""}
        `;

        const builtInPrintCss = `
            @media print {
                .cw-view-viewer-shell .markdown-viewer-content {
                    zoom: ${printScale};
                }
                ${this.markdownSettings.modules.printBreaks ? `
                .cw-view-viewer-shell .markdown-viewer-content h1,
                .cw-view-viewer-shell .markdown-viewer-content h2,
                .cw-view-viewer-shell .markdown-viewer-content h3 {
                    break-after: avoid-page;
                    break-inside: avoid;
                }
                .cw-view-viewer-shell .markdown-viewer-content pre,
                .cw-view-viewer-shell .markdown-viewer-content table,
                .cw-view-viewer-shell .markdown-viewer-content blockquote {
                    break-inside: avoid;
                }` : ""}
            }
        `;

        const screenCss = [this.userStyleModules.screenCss, (this.markdownSettings.customCss || "").trim()]
            .map((value) => (value || "").trim())
            .filter(Boolean)
            .join("\n\n");
        const userPrintCss = [this.userStyleModules.printCss, (this.markdownSettings.printCss || "").trim()]
            .map((value) => (value || "").trim())
            .filter(Boolean)
            .join("\n\n");
        const pageCss = pageSize !== "auto"
            ? `@page { size: ${pageSize} ${pageOrientation}; margin: ${pageMargin}mm; }`
            : "";

        const chunks: string[] = [
            cssLayerOrder(VIEWER_CSS_LAYER_ORDER),
            cssLayerBlock("rs-md-system", systemCss),
            cssLayerBlock("rs-md-modules", modulesCss),
            normalizeCssForLayer("rs-md-user", screenCss),
            cssLayerBlock("rs-md-print", `${builtInPrintCss}\n${pageCss}`),
            normalizeCssForLayer(
                "rs-md-user-print",
                userPrintCss ? `@media print {\n${userPrintCss}\n}` : ""
            )
        ].filter(Boolean);

        return chunks.join("\n\n");
    }

    private async loadUserStyleModules(): Promise<void> {
        const result = { screenCss: "", printCss: "" };
        try {
            const dir = openDirectory(null, "/user/styles/", { create: true });
            await dir;
            const entries = await Array.fromAsync(dir.entries?.() ?? []);
            const names = entries
                .map((entry: any) => String(entry?.[0] || "").trim())
                .filter((name) => !!name && name.toLowerCase().endsWith(".css"))
                .sort((a, b) => a.localeCompare(b));

            const screenChunks: string[] = [];
            const printChunks: string[] = [];
            for (const name of names) {
                const file = await provide(`/user/styles/${name}`).catch(() => null);
                const cssText = file instanceof File ? await file.text().catch(() => "") : "";
                if (!cssText.trim()) continue;
                if (name.toLowerCase().endsWith(".print.css")) {
                    printChunks.push(`/* ${name} */\n${cssText}`);
                } else {
                    screenChunks.push(`/* ${name} */\n${cssText}`);
                }
            }

            result.screenCss = screenChunks.join("\n\n").trim();
            result.printCss = printChunks.join("\n\n").trim();
        } catch (error) {
            console.warn("[Viewer] Failed to load /user/styles modules:", error);
        }
        this.userStyleModules = result;
    }

    private applyCustomStyles(): void {
        if (this.customSheet) {
            removeAdopted(this.customSheet);
            this.customSheet = null;
        }

        const styleText = this.buildCustomStyleText();
        if (!styleText) return;

        try {
            this.customSheet = loadAsAdopted(styleText) as CSSStyleSheet;
        } catch (error) {
            console.warn("[Viewer] Failed to load custom markdown styles:", error);
            this.customSheet = null;
        }
        this.syncAdoptedSheetsToShadow();
    }

    /**
     * Stable fingerprint for the markdown **pipeline** (pre-marked transforms + marked input + link post-processing).
     * WHY: `loadMarkdownSettings` runs from constructor and on every `onShow`; re-applying typography/CSS must not
     * always call `renderMarkdown`, which resets the viewport to the loading placeholder even when HTML is unchanged.
     */
    private markdownPipelineSignature(settings: ViewerMarkdownSettings): string {
        return JSON.stringify({
            plugins: settings.plugins,
            extensions: settings.extensions,
        });
    }

    private async loadMarkdownSettings(): Promise<void> {
        try {
            const settings = await loadSettings();
            const markdown = settings?.appearance?.markdown;
            const prevPipelineSig = this.markdownPipelineSignature(this.markdownSettings);
            const nextSettings: ViewerMarkdownSettings = {
                preset: (markdown?.preset || "default") as ViewerMarkdownSettings["preset"],
                fontFamily: (markdown?.fontFamily || "system") as ViewerMarkdownSettings["fontFamily"],
                fontSizePx: Number(markdown?.fontSizePx ?? 16),
                lineHeight: Number(markdown?.lineHeight ?? 1.7),
                contentMaxWidthPx: Number(markdown?.contentMaxWidthPx ?? 860),
                printScale: Number(markdown?.printScale ?? 1),
                page: {
                    size: (markdown?.page?.size || "auto") as ViewerMarkdownSettings["page"]["size"],
                    orientation: (markdown?.page?.orientation || "portrait") as ViewerMarkdownSettings["page"]["orientation"],
                    marginMm: Number(markdown?.page?.marginMm ?? 12)
                },
                modules: {
                    typography: (markdown?.modules?.typography ?? true) !== false,
                    lists: (markdown?.modules?.lists ?? true) !== false,
                    tables: (markdown?.modules?.tables ?? true) !== false,
                    codeBlocks: (markdown?.modules?.codeBlocks ?? true) !== false,
                    blockquotes: (markdown?.modules?.blockquotes ?? true) !== false,
                    media: (markdown?.modules?.media ?? true) !== false,
                    printBreaks: (markdown?.modules?.printBreaks ?? true) !== false
                },
                plugins: {
                    smartTypography: Boolean(markdown?.plugins?.smartTypography),
                    softBreaksAsBr: Boolean(markdown?.plugins?.softBreaksAsBr),
                    externalLinksNewTab: (markdown?.plugins?.externalLinksNewTab ?? true) !== false
                },
                customCss: (markdown?.customCss || "").trim(),
                printCss: (markdown?.printCss || "").trim(),
                extensions: Array.isArray(markdown?.extensions)
                    ? markdown.extensions
                    : []
            };
            const nextPipelineSig = this.markdownPipelineSignature(nextSettings);
            this.markdownSettings = nextSettings;
            await this.loadUserStyleModules();
            this.applyCustomStyles();
            if (nextPipelineSig !== prevPipelineSig) {
                this.onRefresh();
            }
        } catch (error) {
            console.warn("[Viewer] Failed to load markdown settings:", error);
        }
    }

    // ========================================================================
    // LIFECYCLE METHODS
    // ========================================================================

    private onMount(): void {
        console.log("[Viewer] Mounted");
        if (!this.documentOpenListener) {
            this.documentOpenListener = (ev: Event): void => {
                const ce = ev as CustomEvent<{
                    content?: string;
                    filename?: string;
                    src?: string;
                    file?: File;
                    files?: File[];
                }>;
                const detail = ce.detail;
                const file =
                    detail?.file instanceof File
                        ? detail.file
                        : Array.isArray(detail?.files)
                          ? detail.files.find((row): row is File => row instanceof File)
                          : undefined;
                /* INVARIANT: PWA warm share paints in-place. preventDefault tells the page the viewer accepted it. */
                if (file) {
                    ce.preventDefault();
                    void this.paintSharedIngressFile(file, detail?.filename, detail?.src || null);
                    return;
                }
                const text = String(detail?.content || "");
                if (text.trim()) {
                    ce.preventDefault();
                    this.setContent(text, detail?.filename, detail?.src || null);
                    return;
                }
                const src = String(detail?.src || "").trim();
                if (src) {
                    ce.preventDefault();
                    this.applyRouteParams({ src, filename: detail?.filename });
                    return;
                }
                void this.pullCapacitorPendingOpen();
            };
            window.addEventListener("cwsp:document-open", this.documentOpenListener);
        }
        if (!this.shareIntentListener) {
            this.shareIntentListener = (): void => {
                void this.pullCapacitorPendingOpen();
            };
            window.addEventListener("cws:shareIntent", this.shareIntentListener);
        }
        if (!this.visibilityOpenListener) {
            this.visibilityOpenListener = (): void => {
                if (document.visibilityState === "visible") {
                    void this.pullCapacitorPendingOpen().then(() => this.reloadNativeSourceIfEmpty());
                } else {
                    this.saveState();
                }
            };
            document.addEventListener("visibilitychange", this.visibilityOpenListener);
            window.addEventListener("pageshow", this.visibilityOpenListener);
        }
        if (!this.pageHideListener) {
            this.pageHideListener = (): void => {
                this.saveState();
            };
            window.addEventListener("pagehide", this.pageHideListener);
        }
        ensureViewerIconRuntime();
        installNativeShowSaveFilePicker();
        this._sheet ??= loadAsAdopted(style) as CSSStyleSheet;
        this.applyCustomStyles();
        void this.markdownSettingsPromise;
        this.flushPendingBinaryPreview();
        this.isViewVisible = true;
        this.refreshDocumentTheme();
        void this.pullCapacitorPendingOpen().then(() => this.reloadNativeSourceIfEmpty());
    }

    private onUnmount(): void {
        console.log("[Viewer] Unmounting");
        this.disposeContentRefSubscription();
        this.restoreViewerDocumentTheme();
        this.saveState();
        this.isViewVisible = false;
        this.isPointerInView = false;
        this.pasteController?.abort();
        this.pasteController = null;
        this.menuController?.abort();
        this.menuController = null;
        if (this.documentOpenListener) {
            window.removeEventListener("cwsp:document-open", this.documentOpenListener);
            this.documentOpenListener = null;
        }
        if (this.shareIntentListener) {
            window.removeEventListener("cws:shareIntent", this.shareIntentListener);
            this.shareIntentListener = null;
        }
        if (this.visibilityOpenListener) {
            document.removeEventListener("visibilitychange", this.visibilityOpenListener);
            window.removeEventListener("pageshow", this.visibilityOpenListener);
            this.visibilityOpenListener = null;
        }
        if (this.pageHideListener) {
            window.removeEventListener("pagehide", this.pageHideListener);
            this.pageHideListener = null;
        }
        this.windowDnDController?.abort();
        this.windowDnDController = null;
        if (this.customSheet) {
            removeAdopted(this.customSheet);
            this.customSheet = null;
        }
        this.unbakeViewerScreenColors();
        removeAdopted(this._sheet!);
        this.element = null;
        this.slotProjectingHost = null;
    }

    /**
     * WHY: Capacitor share-intent can fire before the viewer binds. Read the native
     * pending-share stash here so a second open replaces the painted document.
     */
    private pullCapacitorPendingOpen(): Promise<void> {
        this.capacitorOpenPull = this.capacitorOpenPull.then(
            () => this.pullCapacitorPendingOpenOnce(),
            () => this.pullCapacitorPendingOpenOnce()
        );
        return this.capacitorOpenPull;
    }

    private async pullCapacitorPendingOpenOnce(): Promise<void> {
        try {
            const g = globalThis as { Capacitor?: { isNativePlatform?: () => boolean } };
            if (typeof g.Capacitor?.isNativePlatform !== "function" || !g.Capacitor.isNativePlatform()) {
                return;
            }
            const { invokeCwsPlatformIPC } = await import("com/routing/native/cws-bridge");
            const doc = await loadCapacitorDocument({ pending: true });
            if (doc) {
                this.applyCapacitorLoadedDocument(doc);
                const stashedAt = Number(doc.stashedAt || 0) || 0;
                await invokeCwsPlatformIPC({
                    channel: "launcher:ack-share",
                    payload: stashedAt ? { stashedAt } : {}
                }).catch(() => null);
                if (!this.binaryPreviewActive) {
                    this.saveState();
                    this.repaintMarkdown();
                }
                return;
            }
            const peek = await invokeCwsPlatformIPC({ channel: "launcher:pending-share" });
            if (!peek?.ok) return;
            const echo = (peek.echo || peek) as {
                text?: string;
                content?: string;
                hex?: string;
                binary?: boolean;
                title?: string;
                name?: string;
                mime?: string;
                url?: string;
                uri?: string;
                path?: string;
                virtualPath?: string;
                directory?: boolean | string | number;
                hasFile?: boolean | string | number;
                appLink?: boolean | string | number;
                stashedAt?: number | string;
            };
            const stashedAt = Number(echo.stashedAt || 0) || 0;
            const appLinkFlag =
                echo.appLink === true || echo.appLink === "true" || echo.appLink === 1 || echo.appLink === "1";
            const appLinkUrl = String(echo.url || echo.uri || "").trim();
            if (appLinkFlag && appLinkUrl) {
                await invokeCwsPlatformIPC({
                    channel: "launcher:ack-share",
                    payload: stashedAt ? { stashedAt } : {}
                }).catch(() => null);
                await routeCapacitorAppLink(appLinkUrl);
                return;
            }
            const fileText = String(echo.content || "").trim();
            if (!echo.text && !echo.title && !echo.name && !echo.url && echo.hasFile == null && !fileText && !echo.hex) {
                return;
            }
            const flagged =
                echo.hasFile === true || echo.hasFile === "true" || echo.hasFile === 1 || echo.hasFile === "1";
            const url = String(echo.url || echo.uri || "").trim();
            const mapped =
                toNativeStorageVirtualPath(url)
                || toNativeStorageVirtualPath(String(echo.virtualPath || echo.path || echo.text || ""))
                || String(echo.virtualPath || echo.path || "").trim();
            const local = isAndroidLocalShareUri(url) || isAndroidLocalShareUri(echo.text) || /^\/(?:sdcard|saf)(?:\/|$)/i.test(mapped);
            const mime = String(echo.mime || "").toLowerCase();
            const nameHint = String(echo.name || echo.title || "").toLowerCase();
            let directoryTarget =
                echo.directory === true || echo.directory === "true" || echo.directory === 1 || echo.directory === "1" ||
                mime === "vnd.android.document/directory" || mime === "resource/folder" || mime === "inode/directory" ||
                /\/$/.test(mapped) || /\/$/.test(url.split(/[?#]/)[0] || "");
            if (!directoryTarget && mapped && /^\/(?:sdcard|saf)(?:\/|$)/i.test(mapped)) {
                try {
                    const { isNativeStorageDirectory } = await import("fl-ui/explorer/storage-bridge");
                    directoryTarget = await isNativeStorageDirectory(mapped).catch(() => false);
                } catch {
                    /* web / no bridge */
                }
            }
            if (directoryTarget) {
                this.showMessage("This is a folder — open it in CWSP Explorer");
                await invokeCwsPlatformIPC({
                    channel: "launcher:ack-share",
                    payload: stashedAt ? { stashedAt } : {}
                }).catch(() => null);
                return;
            }
            const wantFile =
                flagged ||
                local ||
                mime.startsWith("image/") ||
                mime.startsWith("application/") ||
                /\.(md|markdown|txt|pdf|png|jpe?g|gif|webp|html?)$/i.test(nameHint);
            const source = (mapped && /^\/(?:sdcard|saf)(?:\/|$)/i.test(mapped))
                ? mapped
                : (local ? (mapped || url || null) : (url || null));
            const filename = String(echo.name || echo.title || "").trim();
            const text = String(echo.text || "").trim();
            /* INVARIANT: ack only after paint — share-intent used to delete the stash first. */
            /* WHY: do not call read-share-file first — its data: URL stalled invoke and never reached echo.content. */
            let applied = false;
            if (echo.hex || echo.binary) {
                const shared = fileFromCapacitorDocument({
                    content: "",
                    hex: echo.hex,
                    binary: true,
                    name: filename || "file.bin",
                    mime: echo.mime || "application/octet-stream"
                });
                if (shared) {
                    applied = await this.paintSharedIngressFile(shared, filename, source);
                    if (applied) this.rememberOpenedWriteBack(url, mapped);
                }
            } else if (fileText && !isAndroidLocalShareUri(fileText)) {
                this.ingestOpenedMarkdownBody(fileText, filename, source);
                applied = true;
                this.rememberOpenedWriteBack(url, mapped);
            } else if (text && !isAndroidLocalShareUri(text)) {
                this.ingestOpenedMarkdownBody(text, filename, source);
                applied = true;
            } else if (wantFile) {
                const pullFile = async (): Promise<File | null> => {
                    const read = await invokeCwsPlatformIPC({ channel: "launcher:read-share-file" });
                    const blob = (read.echo || read) as {
                        data?: string;
                        name?: string;
                        mime?: string;
                        text?: string;
                        content?: string;
                    };
                    const inline = String(blob.content || blob.text || "").trim();
                    if (inline && !isAndroidLocalShareUri(inline)) {
                        return new File(
                            [inline],
                            String(blob.name || echo.name || "shared.txt"),
                            { type: String(blob.mime || echo.mime || "text/plain") }
                        );
                    }
                    if (!blob?.data) return null;
                    return dataUrlToFile(
                        blob.data,
                        String(blob.name || echo.name || "shared.bin"),
                        String(blob.mime || echo.mime || "application/octet-stream")
                    );
                };
                let file: File | null = await pullFile();
                if (!file) {
                    await invokeCwsPlatformIPC({ channel: "launcher:restash-share-file" }).catch(() => null);
                    file = await pullFile();
                }
                if (!file && url) {
                    file = await readNativeStorageUri(url).catch(() => null);
                }
                if (!file && mapped && /^\/(?:sdcard|saf)(?:\/|$)/i.test(mapped)) {
                    try {
                        const { readNativeStorageFile } = await import("fl-ui/explorer/storage-bridge");
                        file = await readNativeStorageFile(mapped);
                    } catch {
                        file = null;
                    }
                }
                if (file) {
                    applied = await this.paintSharedIngressFile(file, filename || file.name, source);
                    if (applied) this.rememberOpenedWriteBack(url, mapped);
                } else if (url || mapped) {
                    applied = await this.openMarkdownFromUrl(mapped || url, filename);
                    if (applied && url) this.rememberOpenedWriteBack(url, mapped);
                }
            } else if (url || mapped) {
                applied = await this.openMarkdownFromUrl(mapped || url, filename);
                if (applied && url) this.rememberOpenedWriteBack(url, mapped);
            }
            if (!applied) return;
            await invokeCwsPlatformIPC({
                channel: "launcher:ack-share",
                payload: stashedAt ? { stashedAt } : {}
            }).catch(() => null);
            if (this.binaryPreviewActive) return;
            this.saveState();
            this.repaintMarkdown();
        } catch {
            /* no pending share */
        }
    }

    private onShow(): void {
        this._sheet ??= loadAsAdopted(style) as CSSStyleSheet;
        this.applyCustomStyles();
        this.markdownSettingsPromise = this.loadMarkdownSettings();
        this.isViewVisible = true;
        this.refreshDocumentTheme();
        const handed = takeSkuHandoff("viewer", "document");
        if (handed?.content?.trim()) {
            this.ingestOpenedMarkdownBody(handed.content, handed.filename, handed.src);
        }
        void this.pullCapacitorPendingOpen().then(() => this.reloadNativeSourceIfEmpty());
        console.log("[Viewer] Shown");
    }

    /** Saved empty body + `content://` / `/sdcard/` in the path bar after a failed Open-with. */
    private async reloadNativeSourceIfEmpty(): Promise<void> {
        const raw = String(this.pathInputValue() || this.sourceUrl || this.options.source || "").trim();
        if (!raw || isIngressSourceToken(raw)) return;
        const mapped = toNativeStorageVirtualPath(raw);
        if (!/^(?:content|file):/i.test(raw) && !/^\/(?:sdcard|saf)(?:\/|$)/i.test(mapped || raw)) return;
        if (this.rawEditorDirty || this.viewMode === "raw") return;
        const cur = String(this.paintBody() || "").trim();
        const empty =
            !cur ||
            cur === DEFAULT_CONTENT ||
            cur.startsWith("# This is content") ||
            cur.startsWith("# No content");
        if (!empty) return;
        await this.openMarkdownFromUrl(mapped || raw);
    }

    private onHide(): void {
        this.unbakeViewerScreenColors();
        //removeAdopted(this._sheet);
        this.saveState();
        this.isViewVisible = false;
        this.isPointerInView = false;
        this.revokeAssetUrls();
        if (this.boundFsChangeTimer) {
            this.boundFsChangeTimer();
            this.boundFsChangeTimer = null;
        }
        this.sourceObserver?.disconnect?.();
        this.sourceObserver = null;
        console.log("[Viewer] Hidden");
    }

    private onRefresh(): void {
        this.repaintMarkdown();
    }

    // ========================================================================
    // CHANNEL API (imperative / routing / extensions)
    // ========================================================================

    async invokeChannelApi(action: string, payload?: unknown): Promise<unknown> {
        const p =
            payload != null && typeof payload === "object" && !Array.isArray(payload)
                ? (payload as Record<string, unknown>)
                : {};

        switch (action) {
            case ViewerChannelAction.SetColorScheme:
            case ExplorerChannelAction.SetColorScheme: {
                const next = normalizeViewerSetColorSchemePayload(p) ?? "system";
                this.setViewerColorScheme(next);
                return undefined;
            }
            case ViewerChannelAction.AttachToWorkcenter:
                return this.attachCurrentContentToWorkcenter().then(() => undefined);
            case ViewerChannelAction.OpenUrl:
            case ViewerChannelAction.OpenMarkdownUrl: {
                const url = String(p.url || "");
                if (!url) return false;
                return this.openMarkdownFromUrl(url, typeof p.filename === "string" ? p.filename : undefined);
            }
            default:
                return this.handleMessage({
                    type: action,
                    data: {
                        text: typeof p.text === "string" ? p.text : undefined,
                        content: typeof p.content === "string" ? p.content : undefined,
                        filename: typeof p.filename === "string" ? p.filename : undefined,
                        url: typeof p.url === "string" ? p.url : undefined,
                        source: typeof p.source === "string" ? p.source : undefined,
                        path: typeof p.path === "string" ? p.path : undefined,
                        src: typeof p.src === "string" ? p.src : undefined,
                        file: p.file instanceof File ? p.file : undefined,
                        files: Array.isArray(p.files)
                            ? p.files.filter((x): x is File => x instanceof File)
                            : undefined
                    }
                }).then(() => undefined);
        }
    }

    // ========================================================================
    // MESSAGE HANDLING
    // ========================================================================

    /**
     * Drop in-flight ingress when a newer unified message bumped the supersede counter (after `await file.text()` / fetch).
     */
    private viewIngressSupersededAfterAsync(metadata: unknown): boolean {
        const stamp =
            metadata && typeof metadata === "object" && !Array.isArray(metadata)
                ? (metadata as Record<string, unknown>).__ingressStamp
                : undefined;
        return ingressStampWasSuperseded(this as unknown as View, stamp);
    }

    canHandleMessage(messageType: string): boolean {
        return [
            "content-view",
            "content-load",
            "markdown-content",
            "content-share",
            "share-target-input",
            ViewerChannelAction.SetColorScheme,
            ExplorerChannelAction.SetColorScheme
        ].includes(messageType);
    }

    async handleMessage(message: unknown): Promise<void> {
        const msg = message as {
            type?: string;
            metadata?: Record<string, unknown>;
            data?: {
                text?: string;
                content?: string;
                filename?: string;
                url?: string;
                source?: string;
                path?: string;
                src?: string;
                virtualPath?: string;
                hint?: { source?: string; filename?: string };
                file?: File;
                files?: File[];
                colorScheme?: unknown;
                scheme?: unknown;
                theme?: unknown;
            };
        };

        if (
            msg.type === ViewerChannelAction.SetColorScheme ||
            msg.type === ExplorerChannelAction.SetColorScheme
        ) {
            const next =
                normalizeViewerSetColorSchemePayload(
                    msg.data?.colorScheme ?? msg.data?.scheme ?? msg.data?.theme ?? msg.data
                ) ?? "system";
            this.setViewerColorScheme(next);
            return;
        }

        /** WHY: `chrome-extension:` pages must not treat `file:` as a document base — Chromium blocks nested file loads and leaks console errors unique to file origins. */
        const stripFileUrlHintsFromCrxMarkdownPayload = (raw: typeof msg.data): typeof msg.data => {
            if (!raw) return raw;
            try {
                if (globalThis.location?.protocol !== "chrome-extension:") return raw;
            } catch {
                return raw;
            }
            const copy = { ...raw };
            for (const key of ["url", "source", "src", "path"] as const) {
                const v = copy[key];
                if (typeof v === "string" && /^file:/i.test(v.trim())) {
                    delete copy[key];
                }
            }
            return copy;
        };
        const payload = stripFileUrlHintsFromCrxMarkdownPayload(msg.data) ?? msg.data;

        const meta = msg.metadata;
        const sourceMeta =
            meta && typeof meta.source === "string" ? (meta.source as string) : "";
        const routeMeta =
            meta && typeof (meta as { route?: unknown }).route === "string"
                ? String((meta as { route: string }).route)
                : "";
        const fromLaunchQueue =
            sourceMeta.includes("launch-queue") || routeMeta.includes("launch-queue");
        /** Share-target and SW metadata envelopes can duplicate title/url as stale `text` while `files[]` holds the doc. */
        const fromShareTarget =
            sourceMeta.includes("share-target") ||
            routeMeta.includes("share-target") ||
            meta &&
                typeof meta === "object" &&
                !Array.isArray(meta) &&
                String((meta as { shareTarget?: unknown }).shareTarget ?? "") === "1";
        const preferAuthoritativeTextFile =
            fromLaunchQueue || fromShareTarget || msg.type === "share-target-input";

        const hintName =
            typeof payload?.filename === "string" && payload.filename.trim().length > 0
                ? payload.filename.trim()
                : typeof (payload as { hint?: { filename?: string } } | undefined)?.hint?.filename === "string"
                  ? String((payload as { hint: { filename: string } }).hint.filename).trim()
                  : undefined;

        let fileEarly: File | null = payload?.file instanceof File ? payload.file : null;

        if (Array.isArray(payload?.files) && payload!.files!.some((f) => f instanceof File)) {
            const files = payload!.files!.filter((f): f is File => f instanceof File);
            const picked = pickAuthoritativeTransferFiles(files, {
                hintFilename: hintName,
                isTextLike: (f) => this.isTextLikeFile(f),
            });
            fileEarly = picked ?? fileEarly;
        }

        if (fileEarly) {
            const vr = validateReadableFileForIngress(fileEarly);
            if (!vr.ok) {
                console.warn("[Viewer] Ingress file rejected:", vr.reason, fileEarly.name);
                fileEarly = null;
            }
        }

        if (fileEarly && this.looksLikeBinaryPreviewFile(fileEarly)) {
            const channel: OpenChannel[] = fromShareTarget
                ? ["share-target"]
                : fromLaunchQueue
                  ? ["launch-queue"]
                  : ["open"];
            await this.ingestOpenedFile(fileEarly, {
                virtualPath: this.pickDocumentSourcePath(
                    payload?.virtualPath,
                    payload?.src,
                    payload?.path,
                    payload?.hint?.source,
                    payload?.source
                ),
                filename: hintName || fileEarly.name,
                channel
            });
            return;
        }

        if (Array.isArray(payload?.files)) {
            this.rememberSidecarFiles(
                payload.files.filter((file): file is File => file instanceof File),
                fileEarly
            );
        }

        const transferSource = this.pickDocumentSourcePath(
            payload?.virtualPath,
            payload?.src,
            payload?.path,
            payload?.hint?.source,
            payload?.source
        );

        /** Launch-queue / share merges can retain stale inline text; prefer a text-like File when present. */
        const textLikeMergedEnvelopeFile =
            preferAuthoritativeTextFile && !!fileEarly && this.isTextLikeFile(fileEarly);

        /** Inline `text`/`content` can lag merged envelopes; authoritative body is usually the transferred File. */
        const prioritizeFilePayload =
            fileEarly &&
            this.isTextLikeFile(fileEarly) &&
            (preferAuthoritativeTextFile ||
                msg.type === "content-load" ||
                msg.type === "content-view" ||
                msg.type === "markdown-content");

        if (prioritizeFilePayload && fileEarly) {
            try {
                const text = await fileEarly.text();
                if (this.viewIngressSupersededAfterAsync(meta)) return;
                const sourcePath = transferSource;
                this.ingestOpenedMarkdownBody(text || "", payload?.filename || fileEarly.name, sourcePath);
                return;
            } catch (error) {
                console.warn("[Viewer] Failed to read prioritized file payload, falling back to inline/url:", error);
                if (preferAuthoritativeTextFile) {
                    const sourcePath = transferSource;
                    this.setContent(
                        `> Failed to read transferred file:\n> ${fileEarly!.name}`,
                        payload?.filename || fileEarly!.name,
                        sourcePath
                    );
                    return;
                }
            }
        }

        if (!textLikeMergedEnvelopeFile && (payload?.text || payload?.content)) {
            const content = payload.text || payload.content || "";
            const source = transferSource || this.pickDocumentSourcePath(payload.source, payload.src, payload.path);
            this.ingestOpenedMarkdownBody(content, payload.filename, source);
            return;
        }

        if (payload?.url) {
            const source =
                transferSource ||
                this.pickDocumentSourcePath(payload.source, payload.src, payload.path, payload.url) ||
                payload.url;
            const opened = await this.openMarkdownFromUrl(source, payload.filename);
            if (this.viewIngressSupersededAfterAsync(meta)) return;
            if (!opened) {
                const fallbackContent = `> Failed to load markdown from:\n> ${source}`;
                this.setContent(fallbackContent, payload.filename, /^file:/i.test(String(source || "").trim()) ? null : source);
            }
            return;
        }

        let fileCandidate: File | null =
            payload?.file instanceof File
                ? payload.file
                : Array.isArray(payload?.files)
                  ? (payload?.files.find((f): f is File => f instanceof File) ?? null)
                  : null;
        fileCandidate ??= hintName && Array.isArray(payload?.files)
            ? (payload!.files!.filter((f): f is File => f instanceof File).find((f) => f.name === hintName) ?? null)
            : null;

        if (fileCandidate) {
            const vc = validateReadableFileForIngress(fileCandidate);
            if (!vc.ok) {
                console.warn("[Viewer] File candidate rejected:", vc.reason, fileCandidate.name);
                return;
            }
            try {
                const text = await fileCandidate.text();
                if (this.viewIngressSupersededAfterAsync(meta)) return;
                const srcPath = transferSource;
                this.ingestOpenedMarkdownBody(text || "", payload?.filename || fileCandidate.name, srcPath);
            } catch (error) {
                console.warn("[Viewer] Failed to read markdown file payload:", error);
            }
        }
    }
} as any});

/** Programmatic constructor alias (e.g. markdown editor preview); same custom element as {@link CwViewViewer}. */
export { CwViewViewer as ViewerView };

// ============================================================================
// TYPE EXPORTS
// ============================================================================

/**
 * Document type for viewer (content + metadata)
 */
export interface ViewerDocument {
    content: string;
    filename?: string;
    mimeType?: string;
    lastModified?: number;
}

/**
 * <md-view> Web Component and MarkdownViewer API
 *
 * Unified markdown rendering service that provides both:
 * - Web Component API: <md-view src="..." content="..."></md-view>
 *   Parsed HTML is rendered into a light-DOM `.markdown-body` child (default slot); shadow DOM holds layout/chrome only.
 * - Class-based API: createMarkdownViewer({ content: "...", ... })
 *
 * Usage:
 *   // Web Component
 *   <md-view content="# Hello World"></md-view>
 *   <md-view src="/path/to/file.md"></md-view>
 *
 *   // Class-based API
 *   import { createMarkdownViewer } from "@fest-lib/fl-ui/services/markdown-view";
 *   const viewer = createMarkdownViewer({ content: "# Hello", showActions: true });
 *   document.body.append(viewer.render());
 *
 * See fest/fl-ui/services/markdown-view/Markdown for implementation.
 */
