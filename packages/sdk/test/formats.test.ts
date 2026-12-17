import { crc32 } from "node:zlib";

import { describe, expect, it } from "vitest";
import { neutralFilename, scrubFileMetadata } from "../src/anonymize.js";

/**
 * Formats that used to be sent as they were, and the places inside the known
 * ones where a name or a position could stay behind without a word about it.
 *
 * Every file here is built by hand, so a test can say which bytes are the
 * picture or the sound and check that those are the ones that did not move.
 */

const latin = (value: string): Uint8Array =>
  Uint8Array.from(value, (character) => character.charCodeAt(0));
const read = (bytes: Uint8Array): string =>
  new TextDecoder("latin1").decode(bytes);

function concat(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...part]));
}

function be(value: number, width: number): Uint8Array {
  return Uint8Array.from({ length: width }, (_, index) =>
    Math.floor(value / 256 ** (width - 1 - index)),
  );
}

const le = (value: number, width: number) => be(value, width).reverse();

// --- TIFF -------------------------------------------------------------------

type Entry = [tag: number, type: number, value: number[] | string];
interface Directory {
  entries: Entry[];
  /** Directories an entry points at, by the tag that names them. */
  children?: Record<number, Directory>;
}

const WIDTH: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 7: 1 };

/** A one-strip image per page, with whatever entries a test wants in it. */
function tiff(
  pages: Directory[],
  { little = true, big = false, loose = "" } = {},
): Uint8Array {
  const number = little ? le : be;
  const word = big ? 8 : 4;
  let body = concat(
    latin(little ? "II" : "MM"),
    ...(big
      ? [number(43, 2), number(8, 2), number(0, 2), number(0, 8)]
      : [number(42, 2), number(0, 4)]),
  );
  const append = (bytes: Uint8Array): number => {
    const at = body.length;
    body = concat(body, bytes, new Uint8Array(bytes.length % 2));
    return at;
  };
  const patch = (at: number, bytes: Uint8Array) => body.set(bytes, at);

  const write = (directory: Directory): { at: number; next: number } => {
    const encoded = [...directory.entries];
    for (const [tag, child] of Object.entries(directory.children ?? {})) {
      encoded.push([Number(tag), 4, [write(child).at]]);
    }
    encoded.sort((left, right) => left[0] - right[0]);
    const rows = encoded.map(([tag, type, value]) => {
      const raw =
        typeof value === "string"
          ? latin(value)
          : concat(...value.map((item) => number(item, WIDTH[type] as number)));
      const count = raw.length / (WIDTH[type] as number);
      const inline =
        raw.length <= word
          ? concat(raw, new Uint8Array(word - raw.length))
          : number(append(raw), word);
      return concat(
        number(tag, 2),
        number(type, 2),
        number(count, word),
        inline,
      );
    });
    const at = append(
      concat(number(rows.length, big ? 8 : 2), ...rows, number(0, word)),
    );
    return { at, next: at + (big ? 8 : 2) + rows.length * (big ? 20 : 12) };
  };

  let link = big ? 8 : 4;
  for (const page of pages) {
    const pixels = append(latin("PIXELS--"));
    const { at, next } = write({
      ...page,
      entries: [
        [256, 3, [8]],
        [257, 3, [1]],
        [258, 3, [8]],
        [259, 3, [1]],
        [262, 3, [1]],
        [273, 4, [pixels]],
        [277, 3, [1]],
        [279, 4, [8]],
        ...page.entries,
      ],
    });
    patch(link, number(at, word));
    link = next;
  }
  return concat(body, latin(loose));
}

/** Tags of every page, as a reader that only follows the structure sees them. */
function tiffTags(bytes: Uint8Array): number[][] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = bytes[0] === 0x49;
  const big = view.getUint16(2, little) === 43;
  const word = (at: number) =>
    big ? Number(view.getBigUint64(at, little)) : view.getUint32(at, little);
  const pages: number[][] = [];
  for (let at = word(big ? 8 : 4); at !== 0;) {
    const count = big ? word(at) : view.getUint16(at, little);
    const start = at + (big ? 8 : 2);
    const size = big ? 20 : 12;
    pages.push(
      Array.from({ length: count }, (_, index) =>
        view.getUint16(start + index * size, little),
      ),
    );
    at = word(start + count * size);
  }
  return pages;
}

const PERSONAL: Directory = {
  entries: [
    [270, 2, "Casamiento de Ana Pereira\0"],
    [271, 2, "Canon\0"],
    [305, 2, "Editor de Ana\0"],
    [306, 2, "2026:01:02 03:04:05\0"],
    [315, 2, "Ana Pereira\0"],
    [700, 1, [...latin("<x:xmpmeta>Ana Pereira</x:xmpmeta>")]],
  ],
  children: {
    34665: {
      entries: [
        [36867, 2, "2026:01:02 03:04:05\0"],
        [42033, 2, "SERIE-0012345\0"],
      ],
    },
    34853: { entries: [[29, 2, "2026:01:02\0"]] },
  },
};

describe("TIFF", () => {
  it.each([
    ["little endian", { little: true, big: false }],
    ["big endian", { little: false, big: false }],
    ["BigTIFF", { little: true, big: true }],
  ])("drops who, where and when from every page: %s", (_name, options) => {
    const file = tiff([PERSONAL, PERSONAL], options);
    const result = scrubFileMetadata(file);
    const cleaned = read(result.bytes);

    expect(result).toMatchObject({ format: "tiff", supported: true });
    for (const trace of ["Ana", "Canon", "2026", "SERIE", "xmpmeta"]) {
      expect(cleaned).not.toContain(trace);
    }
    // The strips are found by their position in the file.
    expect(result.bytes.length).toBe(file.length);
    expect(cleaned.split("PIXELS--")).toHaveLength(3);
    expect(tiffTags(result.bytes)).toEqual(
      Array(2).fill([256, 257, 258, 259, 262, 273, 277, 279]),
    );
    expect(result.remaining).toEqual([]);
    expect(result.removed.length).toBeGreaterThan(0);
  });

  it("returns the same bytes when there is nothing to remove", () => {
    const file = tiff([{ entries: [[274, 3, [6]]] }]);
    const result = scrubFileMetadata(file);
    expect(result).toMatchObject({
      supported: true,
      removed: [],
      remaining: [],
    });
    expect(result.bytes).toBe(file);
  });

  it("names the tags it does not know, and the position of a map", () => {
    const file = tiff([
      {
        entries: [
          [33922, 4, [1, 2, 3]],
          [65000, 2, "algo propio de un programa\0"],
        ],
      },
    ]);
    const result = scrubFileMetadata(file);
    expect(result.bytes).toBe(file);
    expect(result.remaining.join(" ")).toContain("65000");
    expect(result.remaining.join(" ")).toContain("GeoTIFF");
  });

  it("says when the file holds data that nothing in it points at", () => {
    const result = scrubFileMetadata(
      tiff([PERSONAL], { loose: "Ana Pereira, borrador anterior" }),
    );
    expect(result.remaining.join(" ")).toContain("sueltos");
  });

  it.each<[string, Directory]>([
    ["a raw photograph", { entries: [[50706, 1, [1, 4, 0, 0]]] }],
    [
      "a sensor image kept in a child directory",
      {
        entries: [],
        children: { 330: { entries: [[262, 3, [32803]]] } },
      },
    ],
  ])(
    "leaves %s alone, because its maker is needed to develop it",
    (_n, page) => {
      const file = tiff([
        {
          entries: [[271, 2, "Canon\0"], ...page.entries],
          ...(page.children ? { children: page.children } : {}),
        },
      ]);
      const result = scrubFileMetadata(file);
      expect(result.bytes).toBe(file);
      expect(result.supported).toBe(false);
      expect(result.remaining.join(" ")).toContain("RAW");
    },
  );

  it("drops the serial number of the camera", () => {
    const result = scrubFileMetadata(
      tiff([{ entries: [[50735, 2, "SN-278290"]] }]),
    );
    expect(read(result.bytes)).not.toContain("278290");
    expect(result.remaining).toEqual([]);
  });

  it("cleans a page once however many ways lead to it", () => {
    const circle = tiff([PERSONAL]);
    const view = new DataView(circle.buffer);
    const at = view.getUint32(4, true);
    view.setUint32(at + 2 + view.getUint16(at, true) * 12, at, true);
    const result = scrubFileMetadata(circle);
    expect(result.supported).toBe(true);
    expect(read(result.bytes)).not.toContain("Ana");
    expect(scrubFileMetadata(result.bytes).removed).toEqual([]);
  });

  it("gives up on directories outside the file", () => {
    const lost = tiff([PERSONAL]);
    const view = new DataView(lost.buffer);
    const at = view.getUint32(4, true);
    view.setUint32(at + 2 + view.getUint16(at, true) * 12, 0xfffffff0, true);
    const result = scrubFileMetadata(lost);
    expect(result.supported).toBe(false);
    expect(result.bytes).toBe(lost);
  });
});

// --- JPEG, PNG and GIF: what the first version let through --------------------

const segment = (marker: number, payload: Uint8Array) =>
  concat(Uint8Array.of(0xff, marker), be(payload.length + 2, 2), payload);

function exif(orientation: number): Uint8Array {
  return segment(
    0xe1,
    concat(
      latin("Exif\0\0MM\0*\0\0\0\x08"),
      be(2, 2),
      concat(be(0x0112, 2), be(3, 2), be(1, 4), be(orientation, 2), be(0, 2)),
      concat(be(0x010f, 2), be(2, 2), be(4, 4), latin("Ana\0")),
      be(0, 4),
    ),
  );
}

const SCAN = concat(
  segment(0xda, latin("\x01\x01\x00\x00\x3f\x00")),
  Uint8Array.of(1, 0xff, 0x00, 2, 0xff, 0xd0, 3),
);
const END = Uint8Array.of(0xff, 0xd9);

const pngChunk = (type: string, payload: Uint8Array) => {
  const content = concat(latin(type), payload);
  return concat(be(payload.length, 4), content, be(crc32(content), 4));
};
const pngOf = (...chunks: Uint8Array[]) =>
  concat(
    latin("\x89PNG\r\n\x1a\n"),
    ...chunks,
    pngChunk("IEND", new Uint8Array()),
  );

describe("what was left behind in pictures", () => {
  it("drops the second picture a phone hides after the first one", () => {
    const main = concat(Uint8Array.of(0xff, 0xd8), SCAN, SCAN, END);
    const hidden = concat(Uint8Array.of(0xff, 0xd8), exif(1), SCAN, END);
    const result = scrubFileMetadata(concat(main, hidden));
    expect(result.bytes).toEqual(main);
    expect(result.removed.join(" ")).toContain("después del final");
  });

  it("does not clean a JPEG until nothing is left of it", () => {
    const cut = concat(Uint8Array.of(0xff, 0xd8), exif(1));
    expect(scrubFileMetadata(cut).bytes).toBe(cut);
    expect(scrubFileMetadata(cut).supported).toBe(false);
  });

  it("cleans what sits between two scans of one picture", () => {
    const start = Uint8Array.of(0xff, 0xd8);
    const result = scrubFileMetadata(
      concat(start, SCAN, segment(0xfe, latin("Ana")), SCAN, END),
    );
    expect(result.bytes).toEqual(concat(start, SCAN, SCAN, END));
  });

  it("keeps a photograph the right way up, and nothing else of its EXIF", () => {
    const result = scrubFileMetadata(
      concat(Uint8Array.of(0xff, 0xd8), exif(6), SCAN, END),
    );
    const cleaned = read(result.bytes);
    expect(cleaned).not.toContain("Ana");
    const at = cleaned.indexOf("Exif\0\0");
    expect(at).toBeGreaterThan(0);
    const inner = result.bytes.subarray(at + 6);
    expect(tiffTags(inner)).toEqual([[274]]);
    expect(inner[19]).toBe(6);
    expect(result.removed).toContain("segmento APP1");
    // Cleaning it again finds nothing left to clean.
    expect(scrubFileMetadata(result.bytes)).toMatchObject({ removed: [] });
  });

  it("keeps the marker that says how the colours are stored", () => {
    const adobe = segment(0xee, latin("Adobe\0\x64\0\0\0\0\x02"));
    const result = scrubFileMetadata(
      concat(
        Uint8Array.of(0xff, 0xd8),
        adobe,
        segment(0xee, latin("Ana Pereira")),
        SCAN,
        END,
      ),
    );
    expect(result.bytes).toEqual(
      concat(Uint8Array.of(0xff, 0xd8), adobe, SCAN, END),
    );
  });

  it("drops what follows the end of a PNG and of a GIF", () => {
    const png = pngOf(pngChunk("IDAT", latin("pixels")));
    const gif = latin("GIF89a\x01\0\x01\0\0\0\0\x3b");
    for (const file of [png, gif]) {
      const result = scrubFileMetadata(concat(file, latin("Ana Pereira")));
      expect(result.bytes).toEqual(file);
      expect(result.removed.join(" ")).toContain("después del final");
    }
  });

  it.each(["png", "webp"])("keeps a %s the right way up too", (format) => {
    const block = exif(6).slice(10); // Without the JPEG wrapping.
    const chunk = (type: string, payload: Uint8Array) =>
      concat(latin(type), le(payload.length, 4), payload);
    const webp = concat(
      chunk("VP8X", Uint8Array.of(0b1000, 0, 0, 0, 0, 0, 0, 0, 0, 0)),
      chunk("VP8 ", latin("PIXELS")),
      chunk("EXIF", block),
    );
    const input =
      format === "png"
        ? pngOf(pngChunk("eXIf", block))
        : concat(latin("RIFF"), le(webp.length + 4, 4), latin("WEBP"), webp);
    const result = scrubFileMetadata(input);
    expect(result.removed).toHaveLength(1);
    expect(read(result.bytes)).not.toContain("Ana");
    const at = read(result.bytes).indexOf("MM\0*");
    expect(at).toBeGreaterThan(0);
    expect(result.bytes[at + 19]).toBe(6);
    if (format === "webp") expect(result.bytes[20]).toBe(0b1000);
    else {
      const tiffBytes = result.bytes.slice(at, at + 26);
      expect(result.bytes).toEqual(pngOf(pngChunk("eXIf", tiffBytes)));
    }
    expect(scrubFileMetadata(result.bytes).removed).toEqual([]);
  });

  it("drops the signed history a PNG can carry", () => {
    const png = pngOf(pngChunk("caBX", latin("Ana Pereira")));
    expect(read(scrubFileMetadata(png).bytes)).not.toContain("Ana");
  });
});

// --- HEIF and MP4 -------------------------------------------------------------

const box = (type: string, ...payload: Uint8Array[]) => {
  const body = concat(...payload);
  return concat(be(body.length + 8, 4), latin(type), body);
};
const full = (type: string, version: number, ...payload: Uint8Array[]) =>
  box(type, be(version, 1), be(0, 3), ...payload);

interface Item {
  id: number;
  type: string;
  mime?: string;
  data: Uint8Array;
}

/** A HEIF file whose items sit in `mdat`, located the way phones do it. */
function heif(items: Item[], { method = 0 } = {}): Uint8Array {
  const build = (base: number) => {
    let offset = base;
    const locations = items.map((item) => {
      const row = concat(
        be(item.id, 2),
        be(method, 2),
        be(0, 2),
        be(1, 2),
        be(offset, 4),
        be(item.data.length, 4),
      );
      offset += item.data.length;
      return row;
    });
    const data = concat(...items.map((item) => item.data));
    const meta = full(
      "meta",
      0,
      full("hdlr", 0, be(0, 4), latin("pict"), be(0, 12), latin("\0")),
      full("pitm", 0, be(1, 2)),
      full(
        "iinf",
        0,
        be(items.length, 2),
        ...items.map((item) =>
          full(
            "infe",
            2,
            be(item.id, 2),
            be(0, 2),
            latin(item.type),
            latin("\0"),
            latin(item.mime ? `${item.mime}\0` : ""),
          ),
        ),
      ),
      full("iloc", 1, be(0x44, 1), be(0, 1), be(items.length, 2), ...locations),
      ...(method === 1 ? [box("idat", data)] : []),
    );
    const head = concat(
      box("ftyp", latin("heic"), be(0, 4), latin("mif1")),
      meta,
    );
    return method === 1 ? head : concat(head, box("mdat", data));
  };
  if (method === 1) return build(0);
  const size = build(0).length - items.reduce((n, i) => n + i.data.length, 0);
  return build(size);
}

const PICTURE: Item = { id: 1, type: "hvc1", data: latin("PIXELS--") };
const EXIF_ITEM: Item = {
  id: 2,
  type: "Exif",
  data: concat(be(6, 4), latin("Exif\0\0"), tiff([PERSONAL])),
};
const XMP_ITEM: Item = {
  id: 3,
  type: "mime",
  mime: "application/rdf+xml",
  data: latin("<x:xmpmeta>Ana Pereira</x:xmpmeta>"),
};

describe("HEIF and AVIF", () => {
  it.each([0, 1])(
    "blanks the EXIF and XMP of a photograph in place (method %i)",
    (method) => {
      const file = heif([PICTURE, EXIF_ITEM, XMP_ITEM], { method });
      const result = scrubFileMetadata(file);
      const cleaned = read(result.bytes);
      for (const trace of ["Ana", "Canon", "SERIE", "xmpmeta"]) {
        expect(cleaned).not.toContain(trace);
      }
      expect(cleaned).toContain("PIXELS--");
      expect(result.bytes.length).toBe(file.length);
      expect(result.removed.join(" ")).toContain("EXIF");
      expect(result.removed.join(" ")).toContain("XMP");
      expect(result.remaining).toEqual([]);
      expect(scrubFileMetadata(result.bytes).removed).toEqual([]);
    },
  );

  it("says nothing is left when a photograph carries no metadata", () => {
    const file = heif([PICTURE]);
    const result = scrubFileMetadata(file);
    expect(result).toMatchObject({ removed: [], remaining: [] });
    expect(result.bytes).toBe(file);
  });

  it("names an item it does not know how to clean", () => {
    const file = heif([
      PICTURE,
      { id: 4, type: "mime", mime: "text/plain", data: latin("Ana Pereira") },
    ]);
    const result = scrubFileMetadata(file);
    expect(result.bytes).toBe(file);
    expect(result.remaining.join(" ")).toContain("text/plain");
  });

  it("does not touch metadata that claims to be where the picture is", () => {
    const file = heif([PICTURE, XMP_ITEM]);
    const at = read(file).indexOf("iloc") + 8;
    // Second location row: same offset as the first one.
    file.copyWithin(at + 4 + 16 + 8, at + 4 + 8, at + 4 + 12);
    const result = scrubFileMetadata(file);
    expect(result.bytes).toBe(file);
    expect(result.remaining.join(" ")).toContain("XMP");
  });
});

describe("MP4 and MOV", () => {
  const header = (type: string, version: 0 | 1) => {
    const word = version === 1 ? 8 : 4;
    return full(
      type,
      version,
      be(3_800_000_000, word),
      be(3_800_000_001, word),
      latin("the rest of the header"),
    );
  };

  it.each([0, 1] as const)(
    "clears the dates of version %i headers",
    (version) => {
      const file = concat(
        box("ftyp", latin("isom")),
        box(
          "moov",
          header("mvhd", version),
          box(
            "trak",
            header("tkhd", version),
            box("mdia", header("mdhd", version)),
          ),
        ),
      );
      const result = scrubFileMetadata(file);
      const word = version === 1 ? 8 : 4;
      const expected = new Uint8Array(word * 2);
      for (const type of ["mvhd", "tkhd", "mdhd"]) {
        const at = read(result.bytes).indexOf(type) + 8;
        expect(result.bytes.subarray(at, at + word * 2)).toEqual(expected);
      }
      expect(read(result.bytes).split("the rest of the header")).toHaveLength(
        4,
      );
      expect(result.removed.join(" ")).toContain("fechas");
      expect(scrubFileMetadata(result.bytes).removed).toEqual([]);
    },
  );

  it("empties the notes a camera leaves about the whole file", () => {
    const notes = full(
      "meta",
      0,
      full("hdlr", 0, be(0, 4), latin("nrtm"), new Uint8Array(13)),
      full("xml ", 0, latin('<Device serialNo="4103344"/>')),
    );
    const file = concat(box("ftyp", latin("XAVC"), be(0, 4)), notes);
    const result = scrubFileMetadata(file);
    expect(result.bytes).toHaveLength(file.length);
    expect(read(result.bytes)).not.toContain("4103344");
    expect(result.remaining).toEqual([]);
  });

  it.each(["mpvd", "sefd"])("empties what a phone adds behind: %s", (type) => {
    const file = concat(
      box("ftyp", latin("heic"), be(0, 4)),
      box(type, latin("a whole video, or the hour")),
    );
    const result = scrubFileMetadata(file);
    expect(result.bytes).toHaveLength(file.length);
    expect(read(result.bytes)).not.toContain("video");
    expect(result.remaining).toEqual([]);
  });

  it("names what it finds next to the picture and does not know", () => {
    const file = concat(
      box("ftyp", latin("heic"), be(0, 4)),
      box("abcd", latin("who knows")),
    );
    const result = scrubFileMetadata(file);
    expect(result.bytes).toBe(file);
    expect(result.remaining.join()).toContain("abcd");
  });

  it("says when a track records something other than sound and picture", () => {
    const file = concat(
      box("ftyp", latin("isom")),
      box(
        "moov",
        box(
          "trak",
          box("mdia", full("hdlr", 0, be(0, 4), latin("meta"), be(0, 12))),
        ),
      ),
    );
    expect(scrubFileMetadata(file).remaining.join(" ")).toContain("GPS");
  });
});

// --- Audio --------------------------------------------------------------------

const syncsafe = (value: number) =>
  Uint8Array.from([21, 14, 7, 0], (shift) => (value >> shift) & 0x7f);
const id3 = (text: string) =>
  concat(latin("ID3\x04\0\0"), syncsafe(text.length), latin(text));
const id3v1 = concat(latin("TAG"), latin("Ana Pereira".padEnd(125, "\0")));
/** MPEG-1 layer III, 128 kbit/s at 44.1 kHz: 417 bytes a frame. */
const mp3Frame = concat(
  Uint8Array.of(0xff, 0xfb, 0x90, 0x64),
  new Uint8Array(413),
);
const MP3 = concat(mp3Frame, mp3Frame, mp3Frame);
const adts = concat(
  Uint8Array.of(0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc),
  new Uint8Array(9),
);
const AAC = concat(adts, adts, adts);
const apeItem = latin("Ana Pereira");
const apeFooter = (flags: number) =>
  concat(
    latin("APETAGEX"),
    le(2000, 4),
    le(apeItem.length + 32, 4),
    le(1, 4),
    le(flags, 4),
    new Uint8Array(8),
  );

describe("MP3 and AAC", () => {
  it.each([
    ["a tag in front", concat(id3("TPE1 Ana Pereira"), MP3)],
    ["two tags in front", concat(id3("Ana"), id3("Ana"), MP3)],
    ["a tag behind", concat(MP3, id3v1)],
    ["an APE tag", concat(MP3, apeItem, apeFooter(0))],
    [
      "an APE tag with a header, and one more",
      concat(
        MP3,
        apeFooter(0xa000_0000),
        apeItem,
        apeFooter(0x8000_0000),
        id3v1,
      ),
    ],
    [
      "lyrics",
      concat(
        MP3,
        latin("LYRICSBEGINAna Pereira"),
        latin("000022LYRICS200"),
        id3v1,
      ),
    ],
    [
      "a tag at the very end",
      concat(
        MP3,
        latin("ID3\x04\0\x10"),
        syncsafe(3),
        latin("Ana"),
        latin("3DI\x04\0\x10"),
        syncsafe(3),
      ),
    ],
  ])("takes off %s and leaves the sound", (_name, file) => {
    const result = scrubFileMetadata(file);
    expect(result).toMatchObject({ format: "mp3", supported: true });
    expect(result.bytes).toEqual(MP3);
    expect(result.removed.length).toBeGreaterThan(0);
  });

  it("does the same for AAC", () => {
    const result = scrubFileMetadata(concat(id3("Ana"), AAC, id3v1));
    expect(result.format).toBe("aac");
    expect(result.bytes).toEqual(AAC);
  });

  it("does not take text for sound", () => {
    const text = Uint8Array.from([
      0xff,
      0xfe,
      ...latin("h\0o\0l\0a\0".repeat(300)),
    ]);
    expect(scrubFileMetadata(text)).toMatchObject({
      format: "unknown",
      supported: false,
    });
  });

  it("leaves a tag whose length makes no sense", () => {
    const file = concat(latin("ID3\x04\0\0\xff\xff\xff\xff"), MP3);
    const result = scrubFileMetadata(file);
    expect(result.supported).toBe(false);
    expect(result.bytes).toBe(file);
  });
});

describe("FLAC", () => {
  const block = (type: number, data: Uint8Array, last = false) =>
    concat(be(type | (last ? 0x80 : 0), 1), be(data.length, 3), data);
  const stream = block(0, new Uint8Array(34).fill(7));
  const comment = (...fields: string[]) =>
    concat(
      le(6, 4),
      latin("editor"),
      le(fields.length, 4),
      ...fields.flatMap((field) => [le(field.length, 4), latin(field)]),
    );
  const sound = Uint8Array.of(0xff, 0xf8, 1, 2, 3);

  it("keeps what is needed to play it and drops the rest", () => {
    const result = scrubFileMetadata(
      concat(
        id3("Ana"),
        latin("fLaC"),
        stream,
        block(2, latin("Ana Pereira")),
        block(3, new Uint8Array(18)),
        block(4, comment("ARTIST=Ana Pereira")),
        block(6, latin("cover by Ana")),
        block(1, new Uint8Array(40), true),
        sound,
      ),
    );
    expect(result).toMatchObject({ format: "flac", supported: true });
    expect(result.bytes).toEqual(
      concat(latin("fLaC"), stream, block(3, new Uint8Array(18), true), sound),
    );
  });

  it("keeps which speaker each channel is for", () => {
    const mask = "WAVEFORMATEXTENSIBLE_CHANNEL_MASK=0x0003";
    const result = scrubFileMetadata(
      concat(
        latin("fLaC"),
        stream,
        block(4, comment("ARTIST=Ana", mask), true),
        sound,
      ),
    );
    expect(read(result.bytes)).toContain(mask);
    expect(read(result.bytes)).not.toContain("Ana");
    expect(read(result.bytes)).not.toContain("editor");
    expect(scrubFileMetadata(result.bytes).removed).toEqual([]);
  });
});

describe("Ogg", () => {
  function crc(bytes: Uint8Array): number {
    let value = 0;
    for (const byte of bytes) {
      value ^= byte << 24;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 0x8000_0000 ? (value << 1) ^ 0x04c1_1db7 : value << 1;
      }
    }
    return value >>> 0;
  }
  function page(
    serial: number,
    sequence: number,
    flags: number,
    lacing: number[],
    data: Uint8Array,
  ): Uint8Array {
    const bytes = concat(
      latin("OggS\0"),
      be(flags, 1),
      new Uint8Array(8),
      le(serial, 4),
      le(sequence, 4),
      new Uint8Array(4),
      be(lacing.length, 1),
      Uint8Array.from(lacing),
      data,
    );
    bytes.set(le(crc(bytes), 4), 22);
    return bytes;
  }
  const checkPages = (bytes: Uint8Array) => {
    let pages = 0;
    for (let at = 0; at < bytes.length; pages += 1) {
      const count = bytes[at + 26] as number;
      const size =
        27 +
        count +
        bytes.subarray(at + 27, at + 27 + count).reduce((n, v) => n + v, 0);
      const copy = bytes.slice(at, at + size);
      const stored = copy.slice(22, 26);
      copy.fill(0, 22, 26);
      expect(stored).toEqual(le(crc(copy), 4));
      at += size;
    }
    return pages;
  };
  const tags = (magic: string, end = "") => {
    const artist = `ARTIST=Ana Pereira ${"x".repeat(300)}`;
    return concat(
      latin(magic),
      le(8, 4),
      latin("Lavf Ana"),
      le(1, 4),
      le(artist.length, 4),
      latin(artist),
      latin(end),
    );
  };

  it.each([
    ["Opus", latin("OpusHead\x01\x02"), tags("OpusTags")],
    ["Vorbis", latin("\x01vorbis rest"), tags("\x03vorbis", "\x01")],
  ])("empties the comments of %s, split over two pages", (_n, head, packet) => {
    const rest = packet.length - 255;
    const file = concat(
      page(9, 0, 2, [head.length], head),
      page(9, 1, 0, [255], packet.subarray(0, 255)),
      page(9, 2, 1, [rest, 5], concat(packet.subarray(255), latin("setup"))),
      page(9, 3, 4, [5], latin("sound")),
    );
    const result = scrubFileMetadata(file);
    const cleaned = read(result.bytes);
    expect(result).toMatchObject({ format: "ogg", supported: true });
    expect(cleaned).not.toContain("Ana");
    expect(cleaned).toContain("setup");
    expect(cleaned).toContain("sound");
    expect(result.bytes.length).toBe(file.length);
    expect(checkPages(result.bytes)).toBe(4);
    expect(result.remaining).toEqual([]);
    expect(scrubFileMetadata(result.bytes).removed).toEqual([]);
  });

  it("names a stream it does not know", () => {
    const file = page(1, 0, 2, [7], latin("unknown"));
    const result = scrubFileMetadata(file);
    expect(result.bytes).toBe(file);
    expect(result.remaining).not.toEqual([]);
  });
});

describe("WAV and AIFF", () => {
  const chunk = (type: string, data: Uint8Array, number = le) =>
    concat(
      latin(type),
      number(data.length, 4),
      data,
      new Uint8Array(data.length % 2),
    );
  const riff = (...chunks: Uint8Array[]) => {
    const body = concat(latin("WAVE"), ...chunks);
    return concat(latin("RIFF"), le(body.length, 4), body);
  };
  const form = (...chunks: Uint8Array[]) => {
    const body = concat(latin("AIFF"), ...chunks);
    return concat(latin("FORM"), be(body.length, 4), body);
  };
  const format = chunk("fmt ", new Uint8Array(16).fill(1));
  const sound = chunk("data", latin("sound"));

  it("keeps the sound of a WAV and drops every note about it", () => {
    const result = scrubFileMetadata(
      riff(
        chunk("bext", latin("Ana Pereira, 2026-01-02")),
        format,
        chunk("LIST", latin("INFOIART\x04\0\0\0Ana\0")),
        sound,
        chunk("id3 ", latin("Ana")),
        chunk("_PMX", latin("<x:xmpmeta/>")),
      ),
    );
    expect(result).toMatchObject({ format: "wav", supported: true });
    expect(result.bytes).toEqual(riff(format, sound));
    expect(result.removed.join(" ")).toContain("bext");
  });

  it("keeps the sound of an AIFF and drops every note about it", () => {
    const common = chunk("COMM", new Uint8Array(18).fill(1), be);
    const samples = chunk("SSND", latin("sound"), be);
    const result = scrubFileMetadata(
      form(
        common,
        chunk("AUTH", latin("Ana Pereira"), be),
        samples,
        chunk("ID3 ", latin("Ana"), be),
      ),
    );
    expect(result).toMatchObject({ format: "aiff", supported: true });
    expect(result.bytes).toEqual(form(common, samples));
  });

  it("does not cut a recording that was never closed", () => {
    const open = concat(
      latin("RIFF"),
      le(0xffff_ffff, 4),
      latin("WAVE"),
      chunk("LIST", latin("INFOAna!")),
      format,
      latin("data"),
      le(0xffff_ffff, 4),
      latin("sound that goes on"),
    );
    const result = scrubFileMetadata(open);
    expect(read(result.bytes)).not.toContain("Ana");
    expect(read(result.bytes)).toMatch(/sound that goes on$/u);
  });

  it("says it cannot clean the long form of WAV", () => {
    const file = concat(latin("RF64"), le(0xffff_ffff, 4), latin("WAVEds64"));
    expect(scrubFileMetadata(file)).toMatchObject({
      format: "wav",
      supported: false,
    });
  });
});

describe("names for the new formats", () => {
  it.each([
    ["image/tiff", "tif"],
    ["image/heif", "heif"],
    ["audio/flac", "flac"],
    ["audio/ogg", "ogg"],
    ["audio/wav", "wav"],
    ["audio/x-wav", "wav"],
    ["audio/aac", "aac"],
    ["audio/mp4", "m4a"],
    ["audio/aiff", "aiff"],
  ])("%s keeps an extension that opens it", (type, extension) => {
    expect(neutralFilename(type)).toBe(`capsule.${extension}`);
  });
});
