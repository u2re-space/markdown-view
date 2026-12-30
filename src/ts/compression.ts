/**
 * Single-file compression wrappers (gzip, brotli, bzip2, single-entry zip).
 * Libraries load lazily so plain text/hex documents do not pay for codecs.
 */

// @ts-expect-error Vite ?url import for wasm asset
import bzip2WasmUrl from "bzip2-wasm/bzip2-1.0.8/bzip2.wasm?url";

export type DocumentCompressionFormat = "gzip" | "brotli" | "bzip2" | "zip";

export type DecompressedDocument =
    | {
          status: "ok";
          format: DocumentCompressionFormat;
          bytes: Uint8Array;
          decodedName: string;
          entryName?: string;
      }
    | {
          status: "error";
          format: DocumentCompressionFormat;
          message: string;
      };

const basename = (raw: string): string => String(raw || "").replace(/\\/g, "/").split("/").pop() || "";

const stripSuffix = (name: string, re: RegExp): string => {
    const base = basename(name);
    const stripped = base.replace(re, "");
    return stripped || base || "decoded";
};

export const detectDocumentCompression = (bytes: Uint8Array, name?: string): DocumentCompressionFormat | null => {
    const n = String(name || "").toLowerCase();
    const b = bytes || new Uint8Array(0);
    if ((b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) || /\.(?:gz|gzip|svgz)$/.test(n)) return "gzip";
    if ((b.length >= 3 && b[0] === 0x42 && b[1] === 0x5a && b[2] === 0x68) || /\.(?:bz2|bz)$/.test(n)) return "bzip2";
    if ((b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5) && (b[3] === 4 || b[3] === 6)) || /\.zip$/.test(n)) {
        return "zip";
    }
    if (/\.br$/.test(n)) return "brotli";
    return null;
};

type Bzip2WasmModule = {
    HEAPU8: Uint8Array;
    _malloc(size: number): number;
    _free(ptr: number): void;
    setValue(ptr: number, value: number, type: string): void;
    getValue(ptr: number, type: string): number;
    _BZ2_bzBuffToBuffDecompress(
        dest: number,
        destLenPtr: number,
        src: number,
        srcLen: number,
        small: number,
        verbosity: number
    ): number;
    _BZ2_bzBuffToBuffCompress(
        dest: number,
        destLenPtr: number,
        src: number,
        srcLen: number,
        blockSize100k: number,
        verbosity: number,
        workFactor: number
    ): number;
};

let bzip2Loader: Promise<Bzip2WasmModule> | null = null;
const loadBzip2 = async (): Promise<Bzip2WasmModule> => {
    if (!bzip2Loader) {
        bzip2Loader = (async () => {
            // @ts-expect-error bzip2-wasm ships no type declarations
            const mod = await import("bzip2-wasm/bzip2-1.0.8/bzip2.mjs");
            const factory = (mod?.default || mod) as (opts?: Record<string, unknown>) => Promise<Bzip2WasmModule>;
            return await factory({ locateFile: () => bzip2WasmUrl });
        })();
    }
    return bzip2Loader;
};

const bzip2Run = (
    mod: Bzip2WasmModule,
    compressed: Uint8Array,
    outCapacity: number,
    compress: boolean
): Uint8Array => {
    const srcPtr = mod._malloc(compressed.length);
    const destPtr = mod._malloc(outCapacity);
    const lenPtr = mod._malloc(4);
    try {
        mod.HEAPU8.set(compressed, srcPtr);
        mod.setValue(lenPtr, outCapacity, "i32");
        const rc = compress
            ? mod._BZ2_bzBuffToBuffCompress(destPtr, lenPtr, srcPtr, compressed.length, 9, 0, 30)
            : mod._BZ2_bzBuffToBuffDecompress(destPtr, lenPtr, srcPtr, compressed.length, 0, 0);
        if (rc !== 0) {
            const err = new Error(`bzip2 ${compress ? "compress" : "decompress"} error ${rc}`);
            (err as Error & { code?: number }).code = rc;
            throw err;
        }
        const outLen = mod.getValue(lenPtr, "i32");
        const out = new Uint8Array(outLen);
        out.set(mod.HEAPU8.subarray(destPtr, destPtr + outLen));
        return out;
    } finally {
        mod._free(srcPtr);
        mod._free(destPtr);
        mod._free(lenPtr);
    }
};

const decompressBzip2 = async (bytes: Uint8Array): Promise<Uint8Array> => {
    const bz = await loadBzip2();
    let size = Math.max(4096, Math.min(128 * 1024 * 1024, bytes.length * 4));
    let lastError: unknown = null;
    for (let i = 0; i < 14; i++) {
        try {
            return bzip2Run(bz, bytes, size, false);
        } catch (error) {
            lastError = error;
            const code = (error as { code?: number })?.code;
            if (code !== -8 && !/OUTBUFF|full|-8/i.test(String((error as { message?: string })?.message || ""))) {
                throw error;
            }
            if (size >= 128 * 1024 * 1024) break;
            size *= 2;
        }
    }
    throw lastError instanceof Error ? lastError : new Error("bzip2 decompression failed");
};

const compressBzip2 = async (bytes: Uint8Array): Promise<Uint8Array> => {
    const bz = await loadBzip2();
    let capacity = Math.max(256, Math.ceil(bytes.length * 1.15) + 4096);
    let lastError: unknown = null;
    for (let i = 0; i < 8; i++) {
        try {
            return bzip2Run(bz, bytes, capacity, true);
        } catch (error) {
            lastError = error;
            const code = (error as { code?: number })?.code;
            if (code !== -8) throw error;
            capacity = Math.ceil(capacity * 1.6);
        }
    }
    throw lastError instanceof Error ? lastError : new Error("bzip2 compression failed");
};

export const decompressDocumentBytes = async (
    bytes: Uint8Array,
    name: string
): Promise<DecompressedDocument | null> => {
    const format = detectDocumentCompression(bytes, name);
    if (!format) return null;
    try {
        if (format === "gzip") {
            const { gunzipSync } = await import("fflate");
            const isSvgz = /\.svgz$/i.test(basename(name));
            return {
                status: "ok",
                format,
                bytes: gunzipSync(bytes),
                decodedName: isSvgz
                    ? `${stripSuffix(name, /\.svgz$/i)}.svg`
                    : stripSuffix(name, /\.(?:gz|gzip)$/i)
            };
        }
        if (format === "brotli") {
            const { decompress } = await import("brotli/decompress");
            return {
                status: "ok",
                format,
                bytes: decompress(bytes),
                decodedName: stripSuffix(name, /\.br$/i)
            };
        }
        if (format === "bzip2") {
            return {
                status: "ok",
                format,
                bytes: await decompressBzip2(bytes),
                decodedName: stripSuffix(name, /\.(?:bz2|bz)$/i)
            };
        }
        const { unzipSync } = await import("fflate");
        const files = unzipSync(bytes);
        const entries = Object.entries(files).filter(([entryName]) => !entryName.endsWith("/"));
        if (entries.length === 0) {
            return { status: "error", format, message: "ZIP archive is empty" };
        }
        if (entries.length > 1) {
            return {
                status: "error",
                format,
                message: `ZIP has ${entries.length} files — only single-entry ZIP is supported`
            };
        }
        const [entryName, entryBytes] = entries[0];
        return {
            status: "ok",
            format,
            bytes: entryBytes,
            entryName,
            decodedName: basename(entryName) || stripSuffix(name, /\.zip$/i)
        };
    } catch (error) {
        return {
            status: "error",
            format,
            message: `Could not decompress ${format}: ${String((error as { message?: string })?.message || error || "error")}`
        };
    }
};

export type CompressionOptions = { entryName?: string };

export const compressDocumentBytes = async (
    format: DocumentCompressionFormat,
    bytes: Uint8Array,
    opts?: CompressionOptions
): Promise<Uint8Array> => {
    if (format === "gzip") {
        const { gzipSync } = await import("fflate");
        return gzipSync(bytes);
    }
    if (format === "brotli") {
        const { compress } = await import("brotli/compress");
        const out = await compress(bytes);
        if (!out) throw new Error("Brotli compression failed");
        return out;
    }
    if (format === "bzip2") {
        return compressBzip2(bytes);
    }
    const { zipSync } = await import("fflate");
    const entryName = String(opts?.entryName || "data.bin").replace(/^\/+/, "") || "data.bin";
    return zipSync({ [entryName]: bytes });
};
