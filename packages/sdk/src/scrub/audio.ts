/**
 * Audio: MP3, AAC, FLAC, WAV and AIFF. Ogg is in `ogg.ts`.
 *
 * None of these find their own sound by its position in the file, so the tags
 * around it are cut out and the sound moves as one piece.
 *
 * What an encoder leaves inside the sound itself, like its name in the first
 * MP3 frame, is part of the stream and stays.
 */

import {
  ascii,
  cleaned,
  concat,
  hasContent,
  unchanged,
  viewOf,
  type ScrubResult,
} from "./common.js";

const ID3 = "etiquetas ID3 (artista, título, carátula)";
const TRAILING_SOUND = "datos después del final del audio";

/** The length in an ID3 tag, which never uses the top bit of a byte. */
function syncsafe(bytes: Uint8Array, at: number): number | undefined {
  let value = 0;
  for (let index = 0; index < 4; index += 1) {
    const byte = bytes[at + index];
    if (byte === undefined || byte > 0x7f) return undefined;
    value = value * 128 + byte;
  }
  return value;
}

/** Where the file goes on once every ID3v2 tag in front of it is skipped. */
export function skipId3(bytes: Uint8Array): number | undefined {
  let at = 0;
  while (ascii(bytes, at, 3) === "ID3") {
    const size = syncsafe(bytes, at + 6);
    if (size === undefined) return undefined;
    at += 10 + size + ((bytes[at + 5] ?? 0) & 0x10 ? 10 : 0);
    if (at > bytes.length) return undefined;
  }
  return at;
}

/** Where the last tag behind the sound starts, and what it is. */
function lastTag(
  bytes: Uint8Array,
  end: number,
): { from: number; label: string } | undefined {
  if (ascii(bytes, end - 128, 3) === "TAG") {
    const extended = ascii(bytes, end - 128 - 227, 4) === "TAG+" ? 227 : 0;
    return { from: end - 128 - extended, label: ID3 };
  }
  if (ascii(bytes, end - 10, 3) === "3DI") {
    const from = end - 20 - (syncsafe(bytes, end - 4) ?? Infinity);
    return ascii(bytes, from, 3) === "ID3" ? { from, label: ID3 } : undefined;
  }
  if (ascii(bytes, end - 32, 8) === "APETAGEX") {
    const view = viewOf(bytes);
    const body = view.getUint32(end - 20, true);
    const header = (bytes[end - 9] as number) & 0x80 ? 32 : 0;
    return body < 32
      ? undefined
      : { from: end - body - header, label: "etiquetas APE" };
  }
  if (ascii(bytes, end - 9, 9) === "LYRICS200") {
    const from = end - 15 - Number(ascii(bytes, end - 15, 6));
    return ascii(bytes, from, 11) === "LYRICSBEGIN"
      ? { from, label: "letra de la canción" }
      : undefined;
  }
  return undefined;
}

/** Where the sound ends once the tags written behind it are skipped. */
function soundEnd(
  bytes: Uint8Array,
  start: number,
  removed: Set<string>,
): number {
  let end = bytes.length;
  for (;;) {
    const tag = lastTag(bytes, end);
    if (!tag || !(tag.from >= start)) return end;
    removed.add(tag.label);
    end = tag.from;
  }
}

// --- MP3 and AAC ------------------------------------------------------------

/** Kilobits per second, by MPEG version and layer. */
const KBPS: Record<string, readonly number[]> = {
  "1-1": [32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "2-3": [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES = [44_100, 48_000, 32_000];

interface Frame {
  format: "mp3" | "aac";
  length: number;
}

function frameAt(bytes: Uint8Array, at: number): Frame | undefined {
  const byte = (index: number): number => bytes[at + index] ?? 0;
  if (byte(0) !== 0xff || (byte(1) & 0xe0) !== 0xe0) return undefined;
  if ((byte(1) & 0xf6) === 0xf0) {
    const length = ((byte(3) & 3) << 11) | (byte(4) << 3) | (byte(5) >> 5);
    return length < 7 ? undefined : { format: "aac", length };
  }
  const version = (byte(1) >> 3) & 3; // 3 is MPEG-1, 2 is MPEG-2, 0 is 2.5.
  const layer = 4 - ((byte(1) >> 1) & 3);
  const rate = SAMPLE_RATES[(byte(2) >> 2) & 3];
  const kbps = KBPS[`${version === 3 ? 1 : 2}-${layer}`]?.[(byte(2) >> 4) - 1];
  if (version === 1 || rate === undefined || kbps === undefined) {
    return undefined;
  }
  const hertz = rate / (version === 3 ? 1 : version === 2 ? 2 : 4);
  const padding = (byte(2) >> 1) & 1;
  if (layer === 1) {
    const slots = Math.floor((12_000 * kbps) / hertz) + padding;
    return { format: "mp3", length: slots * 4 };
  }
  const scale = layer === 3 && version !== 3 ? 72_000 : 144_000;
  return {
    format: "mp3",
    length: Math.floor((scale * kbps) / hertz) + padding,
  };
}

/** Two frames in a row: one alone is four bytes that anything can contain. */
export function soundAt(
  bytes: Uint8Array,
  at: number,
): "mp3" | "aac" | undefined {
  const frame = frameAt(bytes, at);
  return frame && frameAt(bytes, at + frame.length)?.format === frame.format
    ? frame.format
    : undefined;
}

/** How far behind a tag the sound may start; some writers leave padding. */
const PADDING_LIMIT = 64 * 1024;

export function scrubFrames(bytes: Uint8Array): ScrubResult {
  const tagged = skipId3(bytes);
  if (tagged === undefined) return unchanged(bytes, "mp3");
  const limit = Math.min(
    bytes.length,
    tagged === 0 ? 1 : tagged + PADDING_LIMIT,
  );
  let start = tagged;
  while (start < limit && !soundAt(bytes, start)) start += 1;
  const format = soundAt(bytes, start);
  if (!format) return unchanged(bytes, "unknown");
  const removed = new Set<string>(start > 0 ? [ID3] : []);
  const end = soundEnd(bytes, start, removed);
  return cleaned(bytes, () => bytes.slice(start, end), format, removed);
}

// --- FLAC -------------------------------------------------------------------

/** The blocks of a FLAC that say something about it, by type. */
export const FLAC_LABELS: Readonly<Record<number, string>> = {
  2: "datos de un programa",
  4: "comentarios (artista, título, programa)",
  5: "índice del disco",
  6: "carátula",
};
const FLAC_PADDING = 1;
const FLAC_COMMENT = 4;
const CHANNELS = /^WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x[0-9a-f]{1,8}$/iu;

/**
 * A comment block with nothing in it but which speaker each channel is for,
 * which FLAC has no other place to keep. Nothing if the block does not say.
 */
function speakersOnly(block: Uint8Array): Uint8Array | undefined {
  const view = viewOf(block);
  let at = 0;
  const text = (): Uint8Array | undefined => {
    if (at + 4 > block.length) return undefined;
    const from = at + 4;
    const to = from + view.getUint32(at, true);
    at = to;
    return to > block.length ? undefined : block.subarray(from, to);
  };
  if (!text() || at + 4 > block.length) return undefined;
  const count = view.getUint32(at, true);
  at += 4;
  for (let index = 0; index < count; index += 1) {
    const value = text();
    if (!value) return undefined;
    if (value.length > 64 || !CHANNELS.test(ascii(value, 0, value.length))) {
      continue;
    }
    const output = new Uint8Array(12 + value.length);
    const header = viewOf(output);
    header.setUint32(4, 1, true);
    header.setUint32(8, value.length, true);
    output.set(value, 12);
    return output;
  }
  return undefined;
}

export function scrubFlac(bytes: Uint8Array): ScrubResult {
  const start = skipId3(bytes);
  if (start === undefined || ascii(bytes, start, 4) !== "fLaC") {
    return unchanged(bytes, "flac");
  }
  const removed = new Set<string>(start > 0 ? [ID3] : []);
  const blocks: Array<{ type: number; data: Uint8Array }> = [];
  let at = start + 4;
  for (let last = false; !last;) {
    if (at + 4 > bytes.length) return unchanged(bytes, "flac");
    const header = viewOf(bytes).getUint32(at);
    last = header >= 0x8000_0000;
    const type = (header >>> 24) & 0x7f;
    const length = header & 0xff_ffff;
    const data = bytes.subarray(at + 4, at + 4 + length);
    if (data.length !== length) return unchanged(bytes, "flac");
    at += 4 + length;

    if (type === FLAC_PADDING) {
      if (hasContent(data, 0, length)) removed.add("restos en el relleno");
      continue;
    }
    const label = FLAC_LABELS[type];
    const kept =
      label === undefined
        ? data
        : type === FLAC_COMMENT
          ? speakersOnly(data)
          : undefined;
    if (kept) blocks.push({ type, data: kept });
    if (label !== undefined && kept?.length !== length) removed.add(label);
  }
  if (blocks[0]?.type !== 0) return unchanged(bytes, "flac");
  const end = soundEnd(bytes, at, removed);
  const write = (): Uint8Array =>
    concat([
      bytes.subarray(start, start + 4),
      ...blocks.flatMap(({ type, data }, index) => {
        const header = new Uint8Array(4);
        viewOf(header).setUint32(0, data.length);
        header[0] = type | (index === blocks.length - 1 ? 0x80 : 0);
        return [header, data];
      }),
      bytes.subarray(at, end),
    ]);
  return cleaned(
    bytes,
    write,
    "flac",
    removed,
    blocks.some(({ type }) => type > 6) ? ["bloque FLAC desconocido"] : [],
  );
}

// --- WAV and AIFF -----------------------------------------------------------

/** Chunks a player needs. Everything else is somebody's note. */
const SOUND_CHUNKS = {
  wav: new Set(["fmt ", "data", "fact", "cue ", "smpl", "inst", "plst"]),
  aiff: new Set(["COMM", "SSND", "FVER", "MARK", "INST", "CHAN"]),
};

export function scrubChunks(bytes: Uint8Array): ScrubResult {
  const magic = ascii(bytes, 0, 4);
  const format = magic === "FORM" ? "aiff" : "wav";
  if (magic !== "RIFF" && magic !== "FORM") {
    return unchanged(bytes, format, [
      "todo, porque es un WAV de formato largo (RF64)",
    ]);
  }
  const little = format === "wav";
  const view = viewOf(bytes);
  const removed = new Set<string>();
  const parts: Uint8Array[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const type = ascii(bytes, at, 4);
    const needed = SOUND_CHUNKS[format].has(type);
    const length = view.getUint32(at + 4, little);
    const end = at + 8 + length;
    if (end > bytes.length) {
      // A recorder that was cut off leaves a length that was never filled in.
      // What follows is sound, or cannot be told apart from it.
      if (!needed) return unchanged(bytes, format);
      parts.push(bytes.subarray(at));
      at = bytes.length;
      break;
    }
    if (needed) {
      parts.push(bytes.subarray(at, end), new Uint8Array(length % 2));
    } else if (hasContent(bytes, at + 8, end)) {
      removed.add(`bloque ${type.trim().replace(/[^\w]/gu, "?") || "?"}`);
    }
    at = end + (length % 2);
  }
  if (hasContent(bytes, at, bytes.length)) removed.add(TRAILING_SOUND);

  const write = (): Uint8Array => {
    const output = concat([bytes.slice(0, 12), ...parts]);
    const declared = view.getUint32(4, little);
    // The same goes for the length of the whole file.
    if (declared !== 0xffff_ffff && declared !== 0) {
      viewOf(output).setUint32(4, output.length - 8, little);
    }
    return output;
  };
  return cleaned(bytes, write, format, removed);
}
