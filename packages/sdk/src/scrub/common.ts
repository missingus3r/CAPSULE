/** What every format-specific cleaner shares. See `../anonymize.ts`. */

export type ScrubFormat =
  | "jpeg"
  | "png"
  | "webp"
  | "gif"
  | "tiff"
  | "iso-bmff"
  | "zip"
  | "pdf"
  | "mp3"
  | "aac"
  | "flac"
  | "ogg"
  | "wav"
  | "aiff"
  | "unknown";

export interface ScrubResult {
  bytes: Uint8Array;
  /** Metadata containers that were removed. */
  removed: string[];
  /** Metadata detected but that this implementation cannot remove safely. */
  remaining: string[];
  /** False when the format is not understood and the bytes were left intact. */
  supported: boolean;
  format: ScrubFormat;
}

/** What phones and editors append to a finished picture. */
export const TRAILING = "datos después del final de la imagen";

/** Why a raw photograph is left as it is. */
export const RAW_PHOTO =
  "todo, porque es una foto RAW y sin los datos de la cámara no se puede revelar";

export const textEncoder = new TextEncoder();

export function startsWith(
  bytes: Uint8Array,
  prefix: readonly number[] | Uint8Array,
  at = 0,
): boolean {
  if (at < 0 || bytes.length < at + prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[at + index] !== prefix[index]) return false;
  }
  return true;
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && startsWith(left, right);
}

export function ascii(
  bytes: Uint8Array,
  offset: number,
  length: number,
): string {
  let value = "";
  for (let index = offset; index < offset + length; index += 1) {
    value += String.fromCharCode(bytes[index] ?? 0);
  }
  return value;
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function unchanged(
  bytes: Uint8Array,
  format: ScrubFormat,
  remaining: string[] = [],
): ScrubResult {
  return { bytes, removed: [], remaining, supported: false, format };
}

/** The result of cleaning a format this code understands. */
export function cleaned(
  original: Uint8Array,
  output: () => Uint8Array,
  format: ScrubFormat,
  removed: Iterable<string>,
  remaining: Iterable<string> = [],
): ScrubResult {
  const gone = [...removed];
  return {
    bytes: gone.length > 0 ? output() : original,
    removed: gone,
    remaining: [...remaining],
    supported: true,
    format,
  };
}

/** A stretch of a file: `from` is in it, `to` is not. */
export interface Range {
  from: number;
  to: number;
}

/** Sorts and joins ranges that touch, so overlaps can be looked up. */
export function merge(ranges: readonly Range[]): Range[] {
  const output: Range[] = [];
  for (const { from, to } of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = output[output.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else output.push({ from, to });
  }
  return output;
}

/** Whether two lists that came out of {@link merge} share a single byte. */
export function overlap(
  left: readonly Range[],
  right: readonly Range[],
): boolean {
  let a = 0;
  let b = 0;
  while (a < left.length && b < right.length) {
    const one = left[a] as Range;
    const other = right[b] as Range;
    if (one.from < other.to && other.from < one.to) return true;
    if (one.to <= other.to) a += 1;
    else b += 1;
  }
  return false;
}

/** Whether a stretch holds something, as opposed to padding. */
export function hasContent(
  bytes: Uint8Array,
  from: number,
  to: number,
  atLeast = 1,
): boolean {
  let found = 0;
  for (let at = from; at < to; at += 1) {
    if (bytes[at] !== 0) found += 1;
    if (found >= atLeast) return true;
  }
  return false;
}
