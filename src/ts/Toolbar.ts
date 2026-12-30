/**
 * Single source for markdown viewer toolbar chrome (standalone + shadow/slot modes).
 * FIND:file-markdown
 */

import { H } from "@fest-lib/lure";

export function createViewerPathBar(): HTMLElement {
    const bar = H`
        <div
            class="view-viewer__pathbar"
            data-viewer-pathbar
            role="navigation"
            aria-label="Document path"
        >
            <div class="view-viewer__pathbar-left" role="group" aria-label="History">
                <button class="view-viewer__btn" data-action="go-back" type="button" title="Back" disabled>
                    <ui-icon class="view-viewer__toolbar-icon" icon="arrow-left" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                    <span>Back</span>
                </button>
            </div>
            <form class="view-viewer__pathbar-center" data-viewer-path-form>
                <input
                    class="view-viewer__path-input"
                    data-viewer-path
                    name="address"
                    type="text"
                    inputmode="url"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="Path or URL…"
                    aria-label="Document path or URL"
                />
            </form>
            <div class="view-viewer__pathbar-right" role="group" aria-label="Navigate">
                <button class="view-viewer__btn" data-action="go-path" type="button" title="Load path or URL">
                    <ui-icon class="view-viewer__toolbar-icon" icon="arrow-right" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                    <span>Go</span>
                </button>
            </div>
        </div>
    ` as HTMLElement;
    const pathInput = bar.querySelector<HTMLInputElement>("[data-viewer-path]");
    if (pathInput) {
        pathInput.setAttribute("inputmode", "url");
        pathInput.inputMode = "url";
    }
    return bar;
}

export function createViewerViewTabs(): HTMLElement {
    return H`
        <div
            class="view-viewer__tabs view-viewer__toolbar-left"
            data-viewer-tabs
            role="tablist"
            aria-label="Document view"
        >
            <button class="view-viewer__btn" data-action="set-view-mode" data-view-mode="raw" type="button" role="tab" aria-selected="false" title="Raw source">
                <ui-icon class="view-viewer__toolbar-icon" icon="code" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>raw/code</span>
            </button>
            <button class="view-viewer__btn" data-action="set-view-mode" data-view-mode="hex" type="button" role="tab" aria-selected="false" title="Hex bytes">
                <ui-icon class="view-viewer__toolbar-icon" icon="hash" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>hex/bin</span>
            </button>
            <button class="view-viewer__btn" data-action="set-view-mode" data-view-mode="interpret" type="button" role="tab" aria-selected="true" title="Rendered markdown or preview">
                <ui-icon class="view-viewer__toolbar-icon" icon="file-md" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>markdown / interpret</span>
            </button>
            <button class="view-viewer__btn" data-action="set-view-mode" data-view-mode="original" type="button" role="tab" aria-selected="false" title="Original base64 source or parent document" hidden>
                <ui-icon class="view-viewer__toolbar-icon" icon="code" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>base64 / original</span>
            </button>
        </div>
    ` as HTMLElement;
}

export function createViewerToolbar(): HTMLElement {
    const toolbar = H`
        <div
            class="view-viewer__toolbar"
            data-viewer-toolbar
            role="toolbar"
            aria-label="Markdown document actions"
        >
            <div class="view-viewer__toolbar-center" role="presentation">
                <span class="view-viewer__toolbar-title" data-viewer-toolbar-title></span>
            </div>
            <div class="view-viewer__toolbar-right" role="group" aria-label="Document actions">
                <button class="view-viewer__btn" data-action="mount-folder" type="button" title="Mount folder for images and other relative assets">
                    <ui-icon class="view-viewer__toolbar-icon" icon="folder" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                    <span>Mount Folder</span>
                </button>
                <button class="view-viewer__btn" data-action="open" type="button" title="Open file">
                    <ui-icon class="view-viewer__toolbar-icon" icon="file-text" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                    <span>Open File</span>
                </button>
                <button class="view-viewer__btn" data-action="save" type="button" title="Save to the path bar target, or pick a file">
                    <ui-icon class="view-viewer__toolbar-icon" icon="floppy-disk" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                    <span>Save</span>
                </button>
                <button
                    class="view-viewer__btn"
                    data-action="toggle-menu"
                    type="button"
                    title="More actions"
                    aria-haspopup="menu"
                    aria-expanded="false"
                    aria-controls="view-viewer-actions-menu"
                >
                    <ui-icon class="view-viewer__toolbar-icon" icon="list" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                    <span>Menu</span>
                </button>
            </div>
        </div>
    ` as HTMLElement;
    const tabs = createViewerViewTabs();
    toolbar.prepend(tabs);
    return toolbar;
}

export function createViewerMenu(): HTMLElement {
    return H`
        <div
            class="view-viewer__menu"
            id="view-viewer-actions-menu"
            data-viewer-menu
            role="menu"
            aria-label="More document actions"
            hidden
        >
            <button class="view-viewer__btn" data-action="new" type="button" role="menuitem" title="New document — clear content and path; Save will ask where">
                <ui-icon class="view-viewer__toolbar-icon" icon="file-plus" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>New</span>
            </button>
            <button class="view-viewer__btn" data-action="save-encoded" type="button" role="menuitem" title="Save current content encoded as base64 / data URL">
                <ui-icon class="view-viewer__toolbar-icon" icon="floppy-disk" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Save Base64</span>
            </button>
            <button class="view-viewer__btn" data-action="save-source" type="button" role="menuitem" hidden title="Save the source document with the updated inline base64">
                <ui-icon class="view-viewer__toolbar-icon" icon="floppy-disk" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Save Source As…</span>
            </button>
            <button class="view-viewer__btn" data-action="save-compressed" type="button" role="menuitem" hidden title="Save recompressed file as a new file">
                <ui-icon class="view-viewer__toolbar-icon" icon="floppy-disk" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Save Compressed As…</span>
            </button>
            <button class="view-viewer__btn" data-action="select-all" type="button" role="menuitem" title="Select all in the editor">
                <ui-icon class="view-viewer__toolbar-icon" icon="selection-all" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Select All</span>
            </button>
            <button class="view-viewer__btn" data-action="copy" type="button" role="menuitem" title="Copy selected text or raw markdown">
                <ui-icon class="view-viewer__toolbar-icon" icon="copy" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Copy</span>
            </button>
            <button class="view-viewer__btn" data-action="copy-rendered" type="button" role="menuitem" title="Copy rendered text">
                <ui-icon class="view-viewer__toolbar-icon" icon="text-t" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Copy Text</span>
            </button>
            <button class="view-viewer__btn" data-action="paste" type="button" role="menuitem" title="Paste from clipboard">
                <ui-icon class="view-viewer__toolbar-icon" icon="clipboard-text" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Paste</span>
            </button>
            <button class="view-viewer__btn" data-action="download" type="button" role="menuitem" title="Download as markdown">
                <ui-icon class="view-viewer__toolbar-icon" icon="download" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Download</span>
            </button>
            <button class="view-viewer__btn" data-action="export-docx" type="button" role="menuitem" title="Export as DOCX">
                <ui-icon class="view-viewer__toolbar-icon" icon="file-doc" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>DOCX</span>
            </button>
            <button class="view-viewer__btn" data-action="print" type="button" role="menuitem" title="Print content">
                <ui-icon class="view-viewer__toolbar-icon" icon="printer" icon-style="duotone" size="20" aria-hidden="true"></ui-icon>
                <span>Print</span>
            </button>
            <button class="view-viewer__btn" data-action="attach" type="button" role="menuitem" title="Attach to Work Center">
                <span>Attach to Work Center</span>
            </button>
            <button class="view-viewer__btn" data-action="open-style-settings" type="button" role="menuitem" title="Markdown styling, modules, plugins">
                <span>Style Settings</span>
            </button>
        </div>
    ` as HTMLElement;
}

/** Path row + two-row toolbar (mode switches left, file/mount/menu right). */
export function createViewerChrome(): HTMLElement {
    const chrome = H`<div class="view-viewer__chrome" data-viewer-chrome></div>` as HTMLElement;
    chrome.append(createViewerPathBar(), createViewerToolbar(), createViewerMenu());
    return chrome;
}

const TOOLBAR_TAG = "cw-markdown-toolbar-frame";
const TOOLBAR_SLOT = "toolbar";

export class MarkdownToolbarFrameElement extends HTMLElement {
    ensureReady(): this {
        const self = this as HTMLElement & { dataset: DOMStringMap };
        if (self.dataset.ready === "1") return this;
        self.dataset.ready = "1";
        self.classList?.add?.("cw-markdown-toolbar-frame");

        let chrome = self.querySelector(`:scope > [slot="${TOOLBAR_SLOT}"][data-viewer-chrome]`) as HTMLElement | null;
        if (!chrome) {
            chrome = createViewerChrome();
            chrome.slot = TOOLBAR_SLOT;
            self.appendChild(chrome);
        } else if (!chrome.slot) {
            chrome.slot = TOOLBAR_SLOT;
        }

        const shadow = self.shadowRoot ?? self.attachShadow({ mode: "open" });
        if (!shadow.querySelector("[data-toolbar-panel]")) {
            const styleEl = document.createElement("style");
            styleEl.textContent = `
                :host {
                    display: block;
                    box-sizing: border-box;
                    min-inline-size: 0;
                    min-block-size: 0;
                    inline-size: 100%;
                }

                .cw-markdown-toolbar-frame__panel {
                    display: block;
                    box-sizing: border-box;
                    inline-size: 100%;
                    min-inline-size: 0;
                    min-block-size: 0;
                }

                .cw-markdown-toolbar-frame__panel > slot {
                    display: block;
                }
            `;
            const panel = document.createElement("div");
            panel.className = "cw-markdown-toolbar-frame__panel";
            panel.toggleAttribute("data-toolbar-panel", true);
            panel.innerHTML = `<slot name="${TOOLBAR_SLOT}"></slot>`;
            shadow.replaceChildren(styleEl, panel);
        }

        return this;
    }

    connectedCallback(): this {
        return this.ensureReady();
    }
}

export function ensureMarkdownToolbarFrame(): string {
    if (!customElements.get(TOOLBAR_TAG)) {
        customElements.define(TOOLBAR_TAG, MarkdownToolbarFrameElement);
    }
    return TOOLBAR_TAG;
}
