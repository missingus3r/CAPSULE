/**
 * Ogg: Opus, Vorbis, Theora, Speex and FLAC inside it.
 *
 * The file is a run of pages, each with a number and a checksum, and the
 * comments are one packet that can spread over several of them. It is emptied
 * where it is, keeping its length, so the only other thing that changes is the
 * checksum of the pages it was on.
 */

import { FLAC_LABELS } from "./audio.js";
import {
  ascii,
  cleaned,
  concat,
  hasContent,
  startsWith,
  textEncoder,
  unchanged,
  viewOf,
  type Range,
  type ScrubResult,
} from "./common.js";

const CRC_TABLE = Int32Array.from({ length: 256 }, (_, index) => {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value < 0 ? (value << 1) ^ 0x04c1_1db7 : value << 1;
  }
  return value;
});

const COMMENTS = FLAC_LABELS[4] as string;

type Kind = "vorbis" | "theora" | "opus" | "speex" | "flac";

const word = (first: number, text: string): number[] => [
  first,
  ...textEncoder.encode(text),
];
/** How the first packet of each kind of stream starts. */
const IDENTITY: Record<Kind, readonly number[]> = {
  vorbis: word(0x01, "vorbis"),
  theora: word(0x80, "theora"),
  opus: [...textEncoder.encode("OpusHead")],
  speex: [...textEncoder.encode("Speex   ")],
  flac: word(0x7f, "FLAC"),
};
/** How the second one does, which is where the comments are. */
const COMMENT: Record<Exclude<Kind, "flac">, readonly number[]> = {
  vorbis: word(0x03, "vorbis"),
  theora: word(0x81, "theora"),
  opus: [...textEncoder.encode("OpusTags")],
  speex: [],
};

/**
 * Writes a list of no comments over a list of some.
 *
 * The length cannot change, and only Opus lets padding follow the list. In the
 * others what is left over becomes one long, blank program name.
 */
function emptyComments(packet: Uint8Array, from: number, kind: Kind): boolean {
  const framing = kind === "vorbis" ? 1 : 0;
  const spare = packet.length - from - 8 - framing;
  if (spare < 0) return false;
  packet.fill(0, from);
  if (kind !== "opus") {
    viewOf(packet).setUint32(from, spare, true);
    packet.fill(0x20, from + 4, from + 4 + spare);
  }
  if (framing) packet[packet.length - 1] = 1;
  return true;
}

/**
 * Cleans one header packet in place and says what it held. Nothing when it has
 * nothing to clean, and `false` when it is not what it should be.
 */
function scrubHeader(
  kind: Kind,
  packet: Uint8Array,
): string | false | undefined {
  if (kind !== "flac") {
    const magic = COMMENT[kind];
    return startsWith(packet, magic) &&
      emptyComments(packet, magic.length, kind)
      ? COMMENTS
      : false;
  }
  // Each packet is a FLAC metadata block, header included.
  const type = (packet[0] ?? 0) & 0x7f;
  const label = FLAC_LABELS[type];
  if (label === undefined) return undefined;
  if (type === 4) return emptyComments(packet, 4, kind) ? label : false;
  packet[0] = ((packet[0] as number) & 0x80) | 1; // Padding.
  packet.fill(0, 4);
  return label;
}

interface Stream {
  kind: Kind | undefined;
  /** Packets finished so far; the headers are the first ones. */
  packets: number;
  /** Pieces of the packet being read, and the page each one is on. */
  pieces: Array<Range & { page: number }>;
  /** No more headers to look at. */
  done: boolean;
}

export function scrubOgg(bytes: Uint8Array): ScrubResult {
  const output = bytes.slice();
  const view = viewOf(output);
  const streams = new Map<number, Stream>();
  const pages: Range[] = [];
  const touched = new Set<number>();
  const removed = new Set<string>();
  const remaining = new Set<string>();

  const finishPacket = (stream: Stream): void => {
    const pieces = stream.pieces;
    stream.pieces = [];
    stream.packets += 1;
    const packet = concat(
      pieces.map(({ from, to }) => output.subarray(from, to)),
    );
    if (stream.packets === 1) {
      stream.kind = (Object.keys(IDENTITY) as Kind[]).find((kind) =>
        startsWith(packet, IDENTITY[kind]),
      );
      if (stream.kind) return;
      stream.done = true;
      remaining.add("una pista Ogg de un tipo desconocido");
      return;
    }
    const kind = stream.kind as Kind;
    // FLAC has as many header packets as it likes, up to the first frame.
    stream.done = kind !== "flac" || packet[0] === 0xff;
    if (kind === "flac" && stream.done) return;

    const before = packet.slice();
    const label = scrubHeader(kind, packet);
    if (label === false) remaining.add(COMMENTS);
    if (!label || startsWith(packet, before)) return;
    removed.add(label);
    let at = 0;
    for (const { from, to, page } of pieces) {
      output.set(packet.subarray(at, at + to - from), from);
      at += to - from;
      touched.add(page);
    }
  };

  let at = 0;
  while (at < output.length && ascii(output, at, 4) === "OggS") {
    const count = output[at + 26];
    if (count === undefined || at + 27 + count > output.length) {
      return unchanged(bytes, "ogg");
    }
    const lengths = output.subarray(at + 27, at + 27 + count);
    let cursor = at + 27 + count;
    const end = lengths.reduce((sum, value) => sum + value, cursor);
    if (end > output.length) return unchanged(bytes, "ogg");
    const page = pages.push({ from: at, to: end }) - 1;
    const isFirst = ((output[at + 5] as number) & 2) !== 0;
    const serial = view.getUint32(at + 14, true);
    if (isFirst) {
      streams.set(serial, {
        kind: undefined,
        packets: 0,
        pieces: [],
        done: false,
      });
    }
    const stream = streams.get(serial);
    for (const length of lengths) {
      // A stream with no first page was cut, and its headers with it.
      if (!stream || stream.done) break;
      stream.pieces.push({ from: cursor, to: cursor + length, page });
      cursor += length;
      if (length < 255) finishPacket(stream);
    }
    at = end;
  }
  if (hasContent(output, at, output.length)) {
    remaining.add("datos después del final del audio");
  }

  for (const index of touched) {
    const { from, to } = pages[index] as Range;
    view.setUint32(from + 22, 0);
    let value = 0;
    for (let position = from; position < to; position += 1) {
      const next = (value >>> 24) ^ (output[position] as number);
      value = (value << 8) ^ (CRC_TABLE[next] as number);
    }
    view.setUint32(from + 22, value >>> 0, true);
  }
  return cleaned(bytes, () => output, "ogg", removed, remaining);
}
