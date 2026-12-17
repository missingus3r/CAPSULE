/**
 * TIFF, classic and BigTIFF.
 *
 * A TIFF is a web of absolute positions, so nothing is moved: the entries that
 * say who, where and when are taken out of each directory, the values they
 * pointed at are overwritten with zeros, and the picture stays where it was.
 *
 * Raw photographs are TIFFs too, and are left alone: the make and model that
 * would be removed are what a program needs to develop them.
 */

import {
  RAW_PHOTO,
  ascii,
  cleaned,
  hasContent,
  merge,
  overlap,
  unchanged,
  viewOf,
  startsWith,
  textEncoder,
  type Range,
  type ScrubResult,
} from "./common.js";

/** Bytes per value of each field type. */
const TYPE_BYTES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
  16: 8,
  17: 8,
  18: 8,
};

const span = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

const LABELED: Array<[label: string, tags: number[]]> = [
  ["títulos y descripción", [269, 270, 285]],
  ["marca, modelo y número de serie del equipo", [271, 272, 50708, 50735]],
  ["programa y computadora", [305, 316]],
  ["fechas", [306]],
  ["autor y derechos", [315, 33432]],
  ["XMP", [700]],
  ["IPTC", [33723]],
  ["datos de Photoshop", [34377, 37724]],
  ["GPS", [34853]],
  ["propiedades de Windows", [18246, 18249, ...span(40091, 40095)]],
  [
    "EXIF",
    [
      34665,
      50341,
      // Fields that some writers put straight into the main directory.
      33434,
      33437,
      34850,
      34852,
      34855,
      ...span(34864, 34869),
      36864,
      36867,
      36868,
      ...span(36880, 36882),
      37121,
      37122,
      ...span(37377, 37386),
      37393,
      37396,
      37500,
      37510,
      ...span(37520, 37522),
      ...span(37888, 37893),
      ...span(40960, 40965),
      41483,
      41484,
      ...span(41486, 41488),
      41492,
      41493,
      41495,
      ...span(41728, 41730),
      ...span(41985, 41996),
      42016,
      ...span(42032, 42040),
      ...span(42080, 42082),
      42240,
    ],
  ],
];
const LABELS = new Map(
  LABELED.flatMap(([label, tags]) =>
    tags.map((tag): [number, string] => [tag, label]),
  ),
);

/** Directories of metadata that another directory points at. */
const METADATA_DIRECTORIES = new Set([34665, 34853, 40965]);
const SUB_IMAGES = 330;

/** What a decoder needs to show the picture. */
const STRUCTURAL = new Set([
  ...span(254, 259),
  ...span(262, 266),
  273,
  274,
  ...span(277, 284),
  ...span(286, 293),
  296,
  297,
  301,
  ...span(317, 328),
  SUB_IMAGES,
  ...span(332, 334),
  ...span(336, 347),
  351,
  ...span(512, 521),
  ...span(529, 532),
  ...span(32995, 32998),
  ...span(33300, 33305),
  ...span(34016, 34030),
  34675,
  ...span(34908, 34910),
  37439,
  42113,
  50674,
]);

/** Where on Earth a map is. Removing it leaves a picture, not a map. */
const GEOGRAPHIC = new Set([33550, 33920, 33922, 34264, 34735, 34736, 34737]);

/** Colour filter arrays and the compressions only raw files use. */
const RAW_PHOTOMETRIC = new Set([32803, 34892]);
const RAW_COMPRESSION = new Set([32767, 32769, 32770, 34713, 65000, 65535]);
const DNG_VERSION = 50706;

/** Where a pair of tags says which bytes are the picture. */
const DATA_TAGS: ReadonlyArray<readonly [offsets: number, lengths: number]> = [
  [273, 279],
  [324, 325],
  [513, 514],
];
/** Offsets to tables whose length is written nowhere. */
const OPEN_TABLES = new Set([519, 520, 521]);

const GAP = "datos sueltos que ninguna parte de la imagen usa";
/** Fewer stray bytes than this are alignment, not something left behind. */
const GAP_BYTES = 8;

class Malformed extends Error {}

interface Field {
  tag: number;
  type: number;
  count: number;
  /** Where the entry itself is. */
  at: number;
  /** Where its value is, inside the entry or somewhere else. */
  value: Range;
  external: boolean;
}

interface Directory {
  at: number;
  fields: Field[];
  /** Where the pointer to the next directory is. */
  link: number;
  end: number;
}

class Reader {
  readonly view: DataView;
  readonly little: boolean;
  readonly big: boolean;
  /** Bytes in a position, in a count of values, and in an inline value. */
  readonly word: number;
  readonly countBytes: number;
  readonly entryBytes: number;
  /** Where the pointer to the first directory is. */
  readonly first: number;

  constructor(readonly bytes: Uint8Array) {
    this.view = viewOf(bytes);
    const order = ascii(bytes, 0, 2);
    if (bytes.length < 8 || (order !== "II" && order !== "MM")) {
      throw new Malformed();
    }
    this.little = order === "II";
    const magic = this.view.getUint16(2, this.little);
    if (magic !== 42 && magic !== 43) throw new Malformed();
    this.big = magic === 43;
    this.word = this.big ? 8 : 4;
    this.countBytes = this.big ? 8 : 2;
    this.entryBytes = this.big ? 20 : 12;
    this.first = this.big ? 8 : 4;
  }

  integer(at: number, width: number): number {
    if (at < 0 || at + width > this.bytes.length) throw new Malformed();
    if (width === 1) return this.view.getUint8(at);
    if (width === 2) return this.view.getUint16(at, this.little);
    if (width === 4) return this.view.getUint32(at, this.little);
    const value = Number(this.view.getBigUint64(at, this.little));
    if (!Number.isSafeInteger(value)) throw new Malformed();
    return value;
  }

  directory(at: number): Directory {
    const count = this.integer(at, this.countBytes);
    const start = at + this.countBytes;
    const link = start + count * this.entryBytes;
    if (link + this.word > this.bytes.length) throw new Malformed();
    const fields: Field[] = [];
    for (let index = 0; index < count; index += 1) {
      const entry = start + index * this.entryBytes;
      const type = this.integer(entry + 2, 2);
      const values = this.integer(entry + 4, this.word);
      const inline = entry + 4 + this.word;
      const length = values * (TYPE_BYTES[type] ?? 0);
      const external = length > this.word;
      const from = external ? this.integer(inline, this.word) : inline;
      if (from + length > this.bytes.length) throw new Malformed();
      fields.push({
        tag: this.integer(entry, 2),
        type,
        count: values,
        at: entry,
        value: { from, to: from + length },
        external,
      });
    }
    return { at, fields, link, end: link + this.word };
  }

  /** The whole numbers a field holds. */
  numbers(field: Field): number[] {
    const width = TYPE_BYTES[field.type];
    if (width === undefined || ![1, 3, 4, 13, 16, 18].includes(field.type)) {
      throw new Malformed();
    }
    return Array.from({ length: field.count }, (_, index) =>
      this.integer(field.value.from + index * width, width),
    );
  }
}

interface Plan {
  /** Every directory that describes a picture, and what stays in each. */
  images: Array<{ directory: Directory; keep: Field[] }>;
  keep: Range[];
  blank: Range[];
  removed: Set<string>;
  unknown: Set<number>;
  geographic: boolean;
  raw: boolean;
  /** Whether every byte the picture uses is accounted for. */
  complete: boolean;
}

function plan(reader: Reader): Plan {
  const result: Plan = {
    images: [],
    keep: [{ from: 0, to: reader.first + reader.word }],
    blank: [],
    removed: new Set(),
    unknown: new Set(),
    geographic: false,
    raw: ascii(reader.bytes, 8, 2) === "CR",
    complete: true,
  };
  // More than one way can lead to a directory, and some files go in circles.
  const seen = new Set<number>([0]);
  const isNew = (at: number): boolean => !seen.has(at) && !!seen.add(at);

  /** Marks a value for erasing, and whatever it points at with it. */
  const discard = (field: Field): void => {
    if (field.external) result.blank.push(field.value);
    if (!METADATA_DIRECTORIES.has(field.tag)) return;
    for (const at of reader.numbers(field)) {
      if (!isNew(at)) continue;
      const directory = reader.directory(at);
      result.blank.push({ from: at, to: directory.end });
      directory.fields.forEach(discard);
    }
  };

  const pending = [reader.integer(reader.first, reader.word)];
  while (pending.length > 0) {
    const at = pending.pop() as number;
    if (!isNew(at)) continue;
    const directory = reader.directory(at);
    const keep: Field[] = [];
    result.images.push({ directory, keep });
    result.keep.push({ from: at, to: directory.end });
    pending.push(reader.integer(directory.link, reader.word));

    for (const field of directory.fields) {
      const { tag } = field;
      const label = LABELS.get(tag);
      if (label !== undefined) {
        result.removed.add(label);
        discard(field);
        continue;
      }
      keep.push(field);
      if (field.external) result.keep.push(field.value);
      const first = () => reader.numbers(field)[0] ?? 0;
      if (
        tag === DNG_VERSION ||
        (tag === 262 && RAW_PHOTOMETRIC.has(first())) ||
        (tag === 259 && RAW_COMPRESSION.has(first()))
      ) {
        result.raw = true;
      }
      if (tag === SUB_IMAGES) pending.push(...reader.numbers(field));
      if (OPEN_TABLES.has(tag)) result.complete = false;
      if (GEOGRAPHIC.has(tag)) result.geographic = true;
      else if (!STRUCTURAL.has(tag)) {
        result.unknown.add(tag);
        // A private tag can point at anything, by a rule only its maker knows.
        result.complete = false;
      }
    }

    for (const [offsetTag, lengthTag] of DATA_TAGS) {
      const offsets = keep.find(({ tag }) => tag === offsetTag);
      if (!offsets) continue;
      const lengths = keep.find(({ tag }) => tag === lengthTag);
      if (!lengths || lengths.count !== offsets.count) {
        result.complete = false;
        continue;
      }
      const sizes = reader.numbers(lengths);
      reader.numbers(offsets).forEach((from, index) => {
        // A truncated picture still shows what it has.
        const to = Math.min(
          reader.bytes.length,
          from + (sizes[index] as number),
        );
        if (to > from) result.keep.push({ from, to });
      });
    }
  }
  return result;
}

/** Whether something sits where neither the picture nor its metadata is. */
function hasGap(bytes: Uint8Array, used: readonly Range[]): boolean {
  let from = 0;
  for (const range of [...used, { from: bytes.length, to: bytes.length }]) {
    if (hasContent(bytes, from, range.from, GAP_BYTES)) return true;
    from = range.to;
  }
  return false;
}

export function scrubTiff(bytes: Uint8Array): ScrubResult {
  let reader: Reader;
  let found: Plan;
  try {
    reader = new Reader(bytes);
    found = plan(reader);
  } catch (error) {
    if (error instanceof Malformed) return unchanged(bytes, "tiff");
    throw error;
  }
  if (found.raw) return unchanged(bytes, "tiff", [RAW_PHOTO]);

  const keep = merge(found.keep);
  const blank = merge(found.blank);
  // Metadata that claims to be where the picture is: one of them is lying.
  if (overlap(keep, blank)) return unchanged(bytes, "tiff");

  const remaining: string[] = [];
  if (found.geographic) {
    remaining.push("ubicación del mapa (GeoTIFF), que es parte del contenido");
  }
  if (found.unknown.size > 0) {
    const tags = [...found.unknown].sort((left, right) => left - right);
    remaining.push(`etiquetas TIFF desconocidas (${tags.join(", ")})`);
  }
  if (found.complete && hasGap(bytes, merge([...keep, ...blank]))) {
    remaining.push(GAP);
  }

  const write = (): Uint8Array => {
    const output = bytes.slice();
    const view = viewOf(output);
    for (const { from, to } of blank) output.fill(0, from, to);
    for (const { directory, keep: fields } of found.images) {
      if (fields.length === directory.fields.length) continue;
      if (reader.big) {
        view.setBigUint64(directory.at, BigInt(fields.length), reader.little);
      } else {
        view.setUint16(directory.at, fields.length, reader.little);
      }
      let at = directory.at + reader.countBytes;
      for (const field of fields) {
        output.copyWithin(at, field.at, field.at + reader.entryBytes);
        at += reader.entryBytes;
      }
      output.copyWithin(at, directory.link, directory.end);
      output.fill(0, at + reader.word, directory.end);
    }
    return output;
  };
  return cleaned(bytes, write, "tiff", found.removed, remaining);
}

const EXIF_HEADER = textEncoder.encode("Exif\0\0");

/** Which way up an EXIF block says the picture goes, when it says so. */
function orientationOf(tiff: Uint8Array): number | undefined {
  try {
    const reader = new Reader(tiff);
    const { fields } = reader.directory(
      reader.integer(reader.first, reader.word),
    );
    const field = fields.find(({ tag }) => tag === 274);
    const value = field && reader.numbers(field)[0];
    return value !== undefined && value >= 1 && value <= 8 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What is left of an EXIF block once only the way up is kept, or nothing if
 * the picture goes as it is stored.
 *
 * Phones save what the sensor saw and turn it with this, so without it half
 * the photographs taken upright would arrive lying down.
 */
export function orientationOnly(exif: Uint8Array): Uint8Array | undefined {
  const start = startsWith(exif, EXIF_HEADER) ? EXIF_HEADER.length : 0;
  const orientation = orientationOf(exif.subarray(start)) ?? 1;
  if (orientation === 1) return undefined;
  return Uint8Array.from([
    // Big endian, with one directory at 8 that has one entry.
    ...[0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1],
    ...[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0],
    ...[0, 0, 0, 0],
  ]);
}
