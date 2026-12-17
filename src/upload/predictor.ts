import type { PdfValue } from "./pdf-object.js";

const BITS = new Set([1, 2, 4, 8, 16]);
const MAX_COLORS = 32;
const MAX_COLUMNS = 1 << 24;

/**
 * `data` with the PNG predictor (10 to 15) its Flate `/DecodeParms` names
 * undone, as a PDF reader does after inflating; `data` itself without
 * `/DecodeParms`, or under predictor 1 (no prediction), the default when
 * `/Predictor` is absent; undefined for TIFF predictor 2 or any other,
 * parameters it cannot read, or data that does not fit them.
 */
export function unpredict(data: Buffer, parms: PdfValue | undefined): Buffer | undefined {
  if (parms === undefined || parms.kind === "null") return data;
  if (parms.kind !== "dict" || parms.conflicts.size > 0) return undefined;
  const value = (key: string, fallback: number | undefined): number | undefined => {
    const entry = parms.entries.get(key);
    if (entry === undefined || entry.kind === "null") return fallback;
    return entry.kind === "number" && Number.isInteger(entry.value) ? entry.value : undefined;
  };
  const predictor = value("Predictor", 1);
  if (predictor === 1) return data;
  const colors = value("Colors", 1);
  const bits = value("BitsPerComponent", 8);
  const columns = value("Columns", 1);
  if (predictor === undefined || predictor < 10 || predictor > 15) return undefined;
  if (colors === undefined || bits === undefined || columns === undefined) return undefined;
  if (colors < 1 || colors > MAX_COLORS || !BITS.has(bits) || columns < 1 || columns > MAX_COLUMNS) return undefined;
  return png(data, Math.max(1, Math.ceil((colors * bits) / 8)), Math.ceil((colors * bits * columns) / 8));
}

/** PNG row filters: each row starts with its filter type, 0 (none) to 4 (Paeth). */
function png(data: Buffer, pixel: number, row: number): Buffer | undefined {
  const stride = row + 1;
  if (data.length % stride !== 0) return undefined;
  const rows = data.length / stride;
  const out = Buffer.alloc(rows * row);
  for (let r = 0; r < rows; r += 1) {
    const type = data[r * stride] ?? 0;
    if (type > 4) return undefined;
    const src = r * stride + 1;
    const dst = r * row;
    for (let i = 0; i < row; i += 1) {
      const left = i >= pixel ? (out[dst + i - pixel] ?? 0) : 0;
      const up = r > 0 ? (out[dst - row + i] ?? 0) : 0;
      const corner = r > 0 && i >= pixel ? (out[dst - row + i - pixel] ?? 0) : 0;
      out[dst + i] = ((data[src + i] ?? 0) + predict(type, left, up, corner)) & 0xff;
    }
  }
  return out;
}

function predict(type: number, left: number, up: number, corner: number): number {
  switch (type) {
    case 1:
      return left;
    case 2:
      return up;
    case 3:
      return (left + up) >> 1;
    case 4:
      return paeth(left, up, corner);
    default:
      return 0;
  }
}

function paeth(left: number, up: number, corner: number): number {
  const estimate = left + up - corner;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toCorner = Math.abs(estimate - corner);
  if (toLeft <= toUp && toLeft <= toCorner) return left;
  return toUp <= toCorner ? up : corner;
}
