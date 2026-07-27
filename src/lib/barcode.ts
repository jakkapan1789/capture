/**
 * Barcode and QR decoding, in the frontend.
 *
 * This sits on the opposite side of the split from OCR, deliberately. Text
 * recognition is in Rust because both platforms ship an engine worth calling -
 * Vision on macOS, `Windows.Media.Ocr` on Windows. Barcodes have no such
 * counterpart: Windows exposes nothing that decodes a symbol out of a bitmap
 * (`Windows.Devices.PointOfService` drives scanner hardware and cameras, not
 * images), so a decoder has to be bundled whichever side it lives on.
 *
 * Once that is settled the frontend is the cheaper home. The pixels are already
 * on a canvas, so there is no IPC hop and nothing to encode; and one
 * implementation runs on both platforms, which leaves no per-OS behaviour to
 * verify - the thing that makes the OCR module twice the size it looks.
 */
import type { ReadResult } from "zxing-wasm/reader";

// Emitted as an app asset and located from there. Left alone, zxing-wasm
// resolves its own wasm to a jsDelivr URL at runtime: reading a code would fail
// on a machine that is offline, and an app whose entire premise is that
// screenshots stay on the machine would be reaching out to a CDN to open a
// screenshot tool.
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";

export interface ScannedCode {
  text: string;
  /** Symbology as ZXing names it: `QRCode`, `Code128`, `EAN13`, ... */
  format: string;
}

/**
 * Decoder module, instantiated once and only when a code is first scanned.
 *
 * A dynamic import keeps the glue and the ~1MB of wasm out of the editor's
 * startup path - most sessions never scan anything. A failed load is not
 * cached, so a second attempt can still succeed.
 */
let reader: Promise<typeof import("zxing-wasm/reader")> | null = null;

const loadReader = () => {
  if (reader) return reader;

  const pending = (async () => {
    const zxing = await import("zxing-wasm/reader");
    zxing.prepareZXingModule({ overrides: { locateFile: () => wasmUrl } });
    return zxing;
  })();

  reader = pending;
  pending.catch(() => {
    if (reader === pending) reader = null;
  });
  return pending;
};

/** How ZXing spells a format against how it is worth showing someone. */
const FORMAT_LABELS: Record<string, string> = {
  QRCode: "QR code",
  MicroQRCode: "Micro QR code",
  RMQRCode: "rMQR code",
  DataMatrix: "Data Matrix",
  Aztec: "Aztec code",
  PDF417: "PDF417",
  Codabar: "Codabar",
  ITF: "ITF",
};

export const formatLabel = (format: string) => FORMAT_LABELS[format] ?? format;

/**
 * Read every code in a canvas, in the order ZXing found them.
 *
 * `ImageData` rather than a PNG blob: the canvas already holds the pixels the
 * decoder wants, and encoding them only to have it decode them again is the
 * most expensive step in the whole operation.
 */
export const scanCanvas = async (canvas: HTMLCanvasElement): Promise<ScannedCode[]> => {
  const context = canvas.getContext("2d");
  if (!context) return [];
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);

  const { readBarcodes } = await loadReader();
  const results: ReadResult[] = await readBarcodes(pixels, {
    // Every symbology the reader build supports.
    formats: [],
    // A screen capture is not a camera frame - it is sharp, square-on and
    // costs one decode, so the slow path is affordable and worth having for a
    // code that is small on screen or sitting on a coloured background.
    tryHarder: true,
    // Screenshots of documents and dashboards do hold several codes, and
    // stopping at the first would silently drop the rest.
    maxNumberOfSymbols: 8,
  });

  return results
    .filter((result) => result.isValid && result.text.length > 0)
    .map((result) => ({ text: result.text, format: result.format }));
};
