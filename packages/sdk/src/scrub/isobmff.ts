/**
 * ISO base media: MP4, MOV, M4A, HEIC and AVIF.
 *
 * Metadata boxes are overwritten in place with `free` boxes of exactly the
 * same size rather than deleted. Sample tables (`stco`/`co64`) and item
 * locations (`iloc`) store absolute file offsets, so removing bytes anywhere
 * would break playback; padding keeps every offset valid.
 */

import {
  RAW_PHOTO,
  TRAILING,
  ascii,
  cleaned,
  hasContent,
  merge,
  overlap,
  unchanged,
  viewOf,
  type Range,
  type ScrubResult,
} from "./common.js";

const FREE = [0x66, 0x72, 0x65, 0x65];

interface Box extends Range {
  type: string;
  /** Where the content starts, after the header. */
  body: number;
}

/** The boxes in a stretch of the file, or nothing if it does not add up. */
function boxes(bytes: Uint8Array, range: Range): Box[] | undefined {
  const view = viewOf(bytes);
  const found: Box[] = [];
  let from = range.from;
  while (from + 8 <= range.to) {
    let size = view.getUint32(from);
    let header = 8;
    if (size === 1) {
      if (from + 16 > range.to) return undefined;
      size = view.getUint32(from + 8) * 2 ** 32 + view.getUint32(from + 12);
      header = 16;
    } else if (size === 0) {
      size = range.to - from;
    }
    if (size < header || from + size > range.to) return undefined;
    found.push({
      type: ascii(bytes, from + 4, 4),
      from,
      body: from + header,
      to: from + size,
    });
    from += size;
  }
  return found;
}

/** Reads values one after another, and fails instead of leaving the box. */
class Cursor {
  constructor(
    private readonly bytes: Uint8Array,
    private at: number,
    private readonly end: number,
  ) {}

  integer(width: number): number {
    if (this.at + width > this.end) throw new RangeError("Past the box");
    let value = 0;
    for (let index = 0; index < width; index += 1) {
      value = value * 256 + (this.bytes[this.at + index] as number);
    }
    if (!Number.isSafeInteger(value)) throw new RangeError("Too large");
    this.at += width;
    return value;
  }

  code(): string {
    const value = ascii(this.bytes, this.at, 4);
    this.integer(4);
    return value;
  }

  text(): string {
    const start = this.at;
    while (this.at < this.end && this.bytes[this.at] !== 0) this.at += 1;
    const value = ascii(this.bytes, start, Math.min(this.at - start, 128));
    this.at += 1;
    return value;
  }
}

// --- The items of a photograph ----------------------------------------------

const UNREADABLE = "metadatos que no se pudieron leer dentro de la foto";
/** Item types that are the picture, a piece of it or a smaller copy. */
const PICTURE_ITEMS = new Set([
  "hvc1",
  "hev1",
  "lhv1",
  "vvc1",
  "av01",
  "avc1",
  "j2k1",
  "jpeg",
  "unci",
  "grid",
  "iden",
  "iovl",
  "tmap",
  "mski",
]);
/** Properties that describe the picture to people rather than to a decoder. */
const PERSONAL_PROPERTIES = new Set(["udes", "crtt", "mdft"]);

/** A valid EXIF block that says nothing, after the offset HEIF puts first. */
const EMPTY_EXIF = [
  0, 0, 0, 0, 0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];

interface Item {
  type: string;
  mime: string;
}

function readItems(bytes: Uint8Array, info: Box): Map<number, Item> {
  const version = bytes[info.body] ?? 0;
  const entries = boxes(bytes, {
    from: info.body + 4 + (version === 0 ? 2 : 4),
    to: info.to,
  });
  if (!entries) throw new RangeError("Broken item list");
  const items = new Map<number, Item>();
  for (const entry of entries) {
    if (entry.type !== "infe") continue;
    const cursor = new Cursor(bytes, entry.body, entry.to);
    const entryVersion = cursor.integer(1);
    cursor.integer(3);
    if (entryVersion < 2) throw new RangeError("Old item list");
    const id = cursor.integer(entryVersion === 2 ? 2 : 4);
    cursor.integer(2);
    const type = cursor.code();
    cursor.text();
    items.set(id, { type, mime: type === "mime" ? cursor.text() : "" });
  }
  return items;
}

interface Location {
  /** What the offsets count from: 0 is the file, 1 is the `idat` box. */
  method: number;
  /** In another file altogether. */
  elsewhere: boolean;
  extents: Range[];
}

function readLocations(bytes: Uint8Array, box: Box): Map<number, Location> {
  const cursor = new Cursor(bytes, box.body, box.to);
  const version = cursor.integer(1);
  cursor.integer(3);
  if (version > 2) throw new RangeError("Unknown version");
  const sizes = cursor.integer(1);
  const more = cursor.integer(1);
  const indexBytes = version === 0 ? 0 : more & 15;
  // Pieces without a length take no room, so a list of them has no end.
  if ((sizes & 15) === 0) throw new RangeError("No lengths");
  const idBytes = version < 2 ? 2 : 4;
  const locations = new Map<number, Location>();
  for (let left = cursor.integer(idBytes); left > 0; left -= 1) {
    const id = cursor.integer(idBytes);
    const method = version === 0 ? 0 : cursor.integer(2) & 15;
    const elsewhere = cursor.integer(2) !== 0;
    const base = cursor.integer(more >> 4);
    const extents: Range[] = [];
    for (let pieces = cursor.integer(2); pieces > 0; pieces -= 1) {
      cursor.integer(indexBytes);
      const from = base + cursor.integer(sizes >> 4);
      extents.push({ from, to: from + cursor.integer(sizes & 15) });
    }
    locations.set(id, { method, elsewhere, extents });
  }
  return locations;
}

function kindOf({ type, mime }: Item): "EXIF" | "XMP" | undefined {
  if (type === "Exif") return "EXIF";
  return type === "mime" && mime === "application/rdf+xml" ? "XMP" : undefined;
}

/**
 * Cleans the `meta` box of a photograph.
 *
 * The picture is in there as one item among several, so the box stays and only
 * the items that are EXIF or XMP are emptied.
 */
function scrubItems(
  output: Uint8Array,
  meta: Box,
  media: readonly Range[],
  removed: Set<string>,
  remaining: Set<string>,
): void {
  const children = boxes(output, { from: meta.body + 4, to: meta.to }) ?? [];
  const child = (type: string) => children.find((box) => box.type === type);
  if (!child("iprp") && !child("iinf")) remaining.add(UNREADABLE);

  const inside = (box: Box | undefined): Box[] =>
    (box && boxes(output, { from: box.body, to: box.to })) ?? [];
  for (const container of inside(child("iprp"))) {
    if (container.type !== "ipco") continue;
    for (const property of inside(container)) {
      if (!PERSONAL_PROPERTIES.has(property.type)) continue;
      // Properties are referred to by position, so it stays as an empty one.
      output.set(FREE, property.from + 4);
      output.fill(0, property.body, property.to);
      removed.add("descripción y fechas de la foto");
    }
  }

  const info = child("iinf");
  const where = child("iloc");
  if (!info) return;
  let items: Map<number, Item>;
  let locations: Map<number, Location>;
  try {
    items = readItems(output, info);
    locations = where ? readLocations(output, where) : new Map();
  } catch {
    remaining.add(UNREADABLE);
    return;
  }

  const inline = child("idat");
  /** The bytes of an item, if they are somewhere items are allowed to be. */
  const bytesOf = (id: number): Range[] | undefined => {
    const location = locations.get(id);
    if (!location || location.elsewhere || location.method > 1)
      return undefined;
    const homes =
      location.method === 0
        ? media
        : inline
          ? [{ from: inline.body, to: inline.to }]
          : [];
    const shift = location.method === 1 ? (inline?.body ?? 0) : 0;
    const extents = location.extents.map(({ from, to }) => ({
      from: from + shift,
      to: to + shift,
    }));
    const valid = extents.every(
      ({ from, to }) =>
        to > from && homes.some((home) => from >= home.from && to <= home.to),
    );
    return valid && extents.length > 0 ? extents : undefined;
  };

  const others: Range[] = [];
  for (const [id, item] of items) {
    if (kindOf(item)) continue;
    others.push(...(bytesOf(id) ?? []));
    if (!PICTURE_ITEMS.has(item.type)) {
      remaining.add(
        `dato «${item.mime || item.type.trim()}» dentro de la foto`,
      );
    }
  }
  const picture = merge(others);

  for (const [id, item] of items) {
    const kind = kindOf(item);
    if (!kind) continue;
    const label = `${kind} de la foto`;
    const extents = bytesOf(id);
    if (!extents || overlap(merge(extents), picture)) {
      remaining.add(label);
      continue;
    }
    const length = extents.reduce((sum, { from, to }) => sum + to - from, 0);
    const empty = length < EMPTY_EXIF.length ? [] : EMPTY_EXIF;
    let index = 0;
    for (const { from, to } of extents) {
      for (let at = from; at < to; at += 1) {
        const value = kind === "XMP" ? 0x20 : (empty[index] ?? 0);
        index += 1;
        if (output[at] === value) continue;
        output[at] = value;
        removed.add(label);
      }
    }
  }
}

/** Whether a `meta` box is a camera's notes rather than a photograph. */
function isNotes(bytes: Uint8Array, meta: Box): boolean {
  const inner = boxes(bytes, { from: meta.body + 4, to: meta.to });
  const handler = inner?.find(({ type }) => type === "hdlr");
  return !!handler && ascii(bytes, handler.body + 8, 4) !== "pict";
}

// --- The whole file ----------------------------------------------------------

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf"]);
/** What Samsung puts behind a photograph: the video around it, and the hour. */
const APPENDED = new Set(["mpvd", "sefd"]);
/** What belongs at the top of a file, or is cleaned when it is there. */
const TOP_LEVEL = new Set([
  ...["ftyp", "styp", "pdin", "wide", "mdat", "moov", "moof", "mfra"],
  ...["sidx", "ssix", "prft", "emsg"],
  ...["meta", "udta", "uuid", "free", "skip", ...APPENDED],
]);
const DATED = new Set(["mvhd", "tkhd", "mdhd"]);
/** What a track can be without recording where or how it was filmed. */
const PLAIN_TRACKS = new Set([
  "vide",
  "soun",
  "pict",
  "auxv",
  "text",
  "sbtl",
  "subt",
  "clcp",
  "tmcd",
  "hint",
]);

export function scrubIsoBmff(bytes: Uint8Array): ScrubResult {
  // Canon's raw photographs are MP4 files with the picture in their own boxes.
  if (ascii(bytes, 8, 4) === "crx ") {
    return unchanged(bytes, "iso-bmff", [RAW_PHOTO]);
  }
  const output = bytes.slice();
  const removed = new Set<string>();
  const remaining = new Set<string>();

  const blank = ({ from, to }: Box, label: string): void => {
    viewOf(output).setUint32(from, to - from);
    output.set(FREE, from + 4);
    output.fill(0, from + 8, to);
    removed.add(label);
  };

  const top = boxes(output, { from: 0, to: output.length });
  if (!top) return unchanged(bytes, "iso-bmff");
  const media = top
    .filter(({ type }) => type === "mdat")
    .map(({ body, to }) => ({ from: body, to }));

  /** False when a box does not add up, and the file is better left alone. */
  const walk = (children: Box[], parent?: string): boolean => {
    for (const box of children) {
      if (box.type === "udta") {
        blank(box, "caja udta (autor, GPS, dispositivo)");
      } else if (box.type === "uuid") {
        blank(box, "caja uuid (XMP)");
      } else if (parent === undefined && APPENDED.has(box.type)) {
        blank(box, TRAILING);
      } else if (box.type === "meta") {
        // Inside `moov` or a track it holds tags. At the top level of
        // HEIC/AVIF it holds the image itself, so only its items are cleaned.
        if (parent !== undefined || isNotes(output, box)) {
          blank(box, "caja meta");
        } else scrubItems(output, box, media, removed, remaining);
      } else if (box.type === "free" || box.type === "skip") {
        if (!hasContent(output, box.body, box.to)) continue;
        output.fill(0, box.body, box.to);
        removed.add("restos en el espacio libre");
      } else if (DATED.has(box.type)) {
        const version = output[box.body] ?? 0;
        const from = box.body + 4;
        const to = from + (version === 1 ? 16 : 8);
        if (version > 1 || to > box.to || !hasContent(output, from, to)) {
          continue;
        }
        output.fill(0, from, to);
        removed.add("fechas de grabación");
      } else if (box.type === "hdlr" && parent === "mdia") {
        if (!PLAIN_TRACKS.has(ascii(output, box.body + 8, 4))) {
          remaining.add(
            "pista de datos grabada junto al video (puede tener GPS o sensores)",
          );
        }
      } else if (CONTAINERS.has(box.type)) {
        const inner = boxes(output, { from: box.body, to: box.to });
        if (!inner || !walk(inner, box.type)) return false;
      }
      if (parent === undefined && !TOP_LEVEL.has(box.type)) {
        remaining.add(`caja «${box.type.replace(/[^\w]/gu, "?")}» desconocida`);
      }
    }
    return true;
  };
  if (!walk(top)) return unchanged(bytes, "iso-bmff");

  return cleaned(bytes, () => output, "iso-bmff", removed, remaining);
}
