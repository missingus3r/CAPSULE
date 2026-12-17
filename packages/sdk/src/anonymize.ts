/**
 * Payload anonymisation.
 *
 * Encryption hides a file from the relay, but it does not hide the sender from
 * the receiver: cameras, phones, editors and office suites embed serial
 * numbers, GPS coordinates, author names, company names and timestamps inside
 * the file itself. These helpers remove those containers before the capsule is
 * encrypted, so the cleaned bytes are what actually gets stored and shared.
 *
 * This is format surgery, not magic. Three rules keep it honest:
 *
 * 1. Never corrupt a file to clean it. Where a container cannot be rewritten
 *    safely, the bytes are left alone and the caller is told.
 * 2. Report what was removed *and* what is still there, so an interface can
 *    say "we could not clean this" instead of implying success.
 * 3. Pixels, wording and structure are not touched: a watermark, a visible
 *    signature or a distinctive writing style survive all of this.
 */

import {
  scrubChunks,
  scrubFlac,
  scrubFrames,
  skipId3,
  soundAt,
} from "./scrub/audio.js";
import {
  TRAILING,
  ascii,
  cleaned,
  concat,
  hasContent,
  sameBytes,
  startsWith,
  textEncoder,
  unchanged,
  viewOf,
  type ScrubFormat,
  type ScrubResult,
} from "./scrub/common.js";
import { scrubIsoBmff } from "./scrub/isobmff.js";
import { scrubOgg } from "./scrub/ogg.js";
import { orientationOnly, scrubTiff } from "./scrub/tiff.js";

export type { ScrubFormat, ScrubResult };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

function detectFormat(bytes: Uint8Array): ScrubFormat {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
  if (startsWith(bytes, PNG_SIGNATURE)) return "png";
  if (startsWith(bytes, PDF_SIGNATURE)) return "pdf";
  if (startsWith(bytes, ZIP_SIGNATURE)) return "zip";
  if (
    bytes.length > 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 4) === "WEBP"
  ) {
    return "webp";
  }
  if (bytes.length > 6 && ascii(bytes, 0, 3) === "GIF") return "gif";
  if (bytes.length > 12 && ascii(bytes, 4, 4) === "ftyp") return "iso-bmff";
  const start = ascii(bytes, 0, 12);
  if (/^(?:II[*+]\0|MM\0[*+])/u.test(start)) return "tiff";
  if (start.startsWith("OggS")) return "ogg";
  if (/^(?:RIFF|RF64|BW64).{4}WAVE$/su.test(start)) return "wav";
  if (/^FORM.{4}AIF[FC]$/su.test(start)) return "aiff";
  const untagged = skipId3(bytes);
  if (ascii(bytes, untagged ?? 0, 4) === "fLaC") return "flac";
  // Behind a tag the sound is looked for with more patience than this.
  if (untagged !== 0) return "mp3";
  return soundAt(bytes, 0) ?? "unknown";
}

// --- JPEG -------------------------------------------------------------------

const EXIF_HEADER = textEncoder.encode("Exif\0\0");

/**
 * Application segments a decoder needs: JFIF, the interlacing of motion JPEG,
 * and Adobe's note of how the colours are stored, without which a CMYK or an
 * RGB picture comes out in the wrong ones.
 */
function isStructuralSegment(marker: number, payload: Uint8Array): boolean {
  if (marker === 0xe0) return /^(?:JFIF|AVI1)/u.test(ascii(payload, 0, 4));
  return marker === 0xee && ascii(payload, 0, 5) === "Adobe";
}

const isDisposable = (marker: number): boolean =>
  marker === 0xfe || (marker >= 0xe0 && marker <= 0xef);

/** Markers, besides the disposable ones, that can follow a scan. */
const AFTER_A_SCAN = new Set([0xc4, 0xcc, 0xd9, 0xda, 0xdb, 0xdc, 0xdd]);

/** Where the compressed data of a scan stops, at the marker that ends it. */
function endOfScan(bytes: Uint8Array, from: number): number {
  for (let at = from; at + 1 < bytes.length; at += 1) {
    if (bytes[at] !== 0xff) continue;
    const marker = bytes[at + 1] as number;
    if (AFTER_A_SCAN.has(marker) || isDisposable(marker)) return at;
  }
  return bytes.length;
}

/** What takes the place of a segment that says something about somebody. */
function replacementFor(marker: number, payload: Uint8Array): Uint8Array {
  const kept =
    marker === 0xe1 && startsWith(payload, EXIF_HEADER)
      ? orientationOnly(payload)
      : undefined;
  if (!kept) return new Uint8Array(0);
  const length = 2 + EXIF_HEADER.length + kept.length;
  return concat([
    Uint8Array.of(0xff, marker, length >> 8, length & 0xff),
    EXIF_HEADER,
    kept,
  ]);
}

function scrubJpeg(bytes: Uint8Array): ScrubResult {
  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  const removed = new Set<string>();
  let offset = 2;
  let scanning = false;

  while (offset + 1 < bytes.length) {
    let markerOffset = offset;
    while (bytes[markerOffset] === 0xff) markerOffset += 1; // Fill bytes.
    const marker = bytes[markerOffset];
    if (marker === undefined) break;

    if (markerOffset > offset && marker === 0xd9) {
      // A phone can keep a second picture after this one, with a position of
      // its own, and no program that shows the first would mention it.
      const end = markerOffset + 1;
      parts.push(bytes.subarray(offset, end));
      if (hasContent(bytes, end, bytes.length)) removed.add(TRAILING);
      offset = bytes.length;
      break;
    }
    if (
      markerOffset > offset &&
      (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8))
    ) {
      parts.push(bytes.subarray(offset, markerOffset + 1));
      offset = markerOffset + 1;
      continue;
    }

    if (markerOffset > offset && marker === 0xda) scanning = true;
    const lengthOffset = markerOffset + 1;
    const length =
      ((bytes[lengthOffset] ?? 0) << 8) | (bytes[lengthOffset + 1] ?? 0);
    let end = lengthOffset + length;
    if (markerOffset === offset || length < 2 || end > bytes.length) {
      // Half of a damaged picture can still be seen, so from here on it stays
      // as it is. Before it starts there is nothing to save.
      if (scanning) break;
      return unchanged(bytes, "jpeg");
    }
    if (marker === 0xda) end = endOfScan(bytes, end);

    const segment = bytes.subarray(offset, end);
    const payload = bytes.subarray(lengthOffset + 2, end);
    offset = end;
    if (!isDisposable(marker) || isStructuralSegment(marker, payload)) {
      parts.push(segment);
      continue;
    }
    const replacement = replacementFor(marker, payload);
    parts.push(replacement);
    if (sameBytes(segment, replacement)) continue;
    removed.add(
      marker === 0xfe
        ? "comentario JPEG"
        : `segmento APP${(marker - 0xe0).toString(16).toUpperCase()}`,
    );
  }

  if (!scanning) return unchanged(bytes, "jpeg");
  if (offset < bytes.length) parts.push(bytes.subarray(offset));
  return cleaned(bytes, () => concat(parts), "jpeg", removed);
}

// --- PNG --------------------------------------------------------------------

const PNG_METADATA_CHUNKS = new Set([
  "tEXt",
  "zTXt",
  "iTXt",
  "eXIf",
  "tIME",
  "dSIG",
  // Content credentials: who made the picture and with what, signed.
  "caBX",
]);

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = concat([
    new Uint8Array(4),
    textEncoder.encode(type),
    data,
    new Uint8Array(4),
  ]);
  viewOf(chunk).setUint32(0, data.length);
  viewOf(chunk).setUint32(
    chunk.length - 4,
    crc32(chunk.subarray(4, chunk.length - 4)),
  );
  return chunk;
}

function scrubPng(bytes: Uint8Array): ScrubResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  const removed = new Set<string>();
  let offset = 8;

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    const end = offset + 12 + length;
    if (!Number.isSafeInteger(end) || end > bytes.length) {
      return unchanged(bytes, "png");
    }
    const chunk = bytes.subarray(offset, end);
    const turned =
      type === "eXIf"
        ? orientationOnly(bytes.subarray(offset + 8, end - 4))
        : undefined;
    const kept = turned ? pngChunk(type, turned) : undefined;
    if (!PNG_METADATA_CHUNKS.has(type)) parts.push(chunk);
    else if (kept) parts.push(kept);
    if (PNG_METADATA_CHUNKS.has(type) && !(kept && sameBytes(chunk, kept))) {
      removed.add(`chunk ${type}`);
    }
    offset = end;
    if (type === "IEND") {
      if (hasContent(bytes, end, bytes.length)) removed.add(TRAILING);
      offset = bytes.length;
    }
  }

  if (offset < bytes.length) parts.push(bytes.subarray(offset));
  return cleaned(bytes, () => concat(parts), "png", removed);
}

// --- WebP -------------------------------------------------------------------

const WEBP_EXIF_FLAG = 0b1000;
const WEBP_XMP_FLAG = 0b0100;

function scrubWebp(bytes: Uint8Array): ScrubResult {
  const view = viewOf(bytes);
  const parts: Uint8Array[] = [bytes.slice(0, 12)];
  const removed = new Set<string>();
  let features: Uint8Array | undefined;
  let turned = false;
  let offset = 12;

  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const end = offset + 8 + length + (length % 2);
    if (end > bytes.length) return unchanged(bytes, "webp");
    const chunk = bytes.subarray(offset, end);
    offset = end;

    if (type === "VP8X" && length >= 1) {
      features = chunk.slice();
      parts.push(features);
      continue;
    }
    if (type !== "EXIF" && type !== "XMP ") {
      parts.push(chunk);
      continue;
    }
    // Only a file that declares its features can have EXIF among them.
    const kept =
      type === "EXIF" && features && !turned
        ? orientationOnly(chunk.subarray(8, 8 + length))
        : undefined;
    const replacement = kept
      ? concat([chunk.slice(0, 4), Uint8Array.of(kept.length, 0, 0, 0), kept])
      : new Uint8Array(0);
    if (kept) turned = true;
    parts.push(replacement);
    if (!sameBytes(chunk, replacement)) removed.add(`chunk ${type.trim()}`);
  }

  return cleaned(
    bytes,
    () => {
      // The flags have to agree with what is left, or decoders complain.
      if (features) {
        features[8] =
          ((features[8] as number) & ~(WEBP_EXIF_FLAG | WEBP_XMP_FLAG)) |
          (turned ? WEBP_EXIF_FLAG : 0);
      }
      const output = concat(parts);
      viewOf(output).setUint32(4, output.length - 8, true);
      return output;
    },
    "webp",
    removed,
  );
}

// --- GIF --------------------------------------------------------------------

function scrubGif(bytes: Uint8Array): ScrubResult {
  const removed = new Set<string>();
  const parts: Uint8Array[] = [];
  let offset = 6; // Header.
  if (bytes.length < 13) return unchanged(bytes, "gif");

  const flags = bytes[10] ?? 0;
  offset = 13;
  if (flags & 0x80) offset += 3 * 2 ** ((flags & 0x07) + 1);
  if (offset > bytes.length) return unchanged(bytes, "gif");
  parts.push(bytes.subarray(0, offset));

  const skipSubBlocks = (from: number): number => {
    let cursor = from;
    while (cursor < bytes.length) {
      const size = bytes[cursor] ?? 0;
      cursor += 1;
      if (size === 0) return cursor;
      cursor += size;
    }
    return -1;
  };

  while (offset < bytes.length) {
    const marker = bytes[offset];
    if (marker === 0x3b) {
      parts.push(bytes.subarray(offset, offset + 1));
      if (hasContent(bytes, offset + 1, bytes.length)) removed.add(TRAILING);
      offset = bytes.length;
      break;
    }
    if (marker === 0x21) {
      const label = bytes[offset + 1];
      const blockEnd = skipSubBlocks(offset + 2);
      if (blockEnd === -1) return unchanged(bytes, "gif");
      const isComment = label === 0xfe;
      const isApplication = label === 0xff;
      // The NETSCAPE2.0 application extension carries the loop count, not
      // metadata, so animated images keep working.
      const isLoop =
        isApplication && ascii(bytes, offset + 3, 11) === "NETSCAPE2.0";
      if (isComment || (isApplication && !isLoop)) {
        removed.add(isComment ? "comentario GIF" : "extensión de aplicación");
      } else {
        parts.push(bytes.subarray(offset, blockEnd));
      }
      offset = blockEnd;
      continue;
    }
    if (marker === 0x2c) {
      if (offset + 10 > bytes.length) return unchanged(bytes, "gif");
      const localFlags = bytes[offset + 9] ?? 0;
      let cursor = offset + 10;
      if (localFlags & 0x80) cursor += 3 * 2 ** ((localFlags & 0x07) + 1);
      cursor += 1; // LZW minimum code size.
      const imageEnd = skipSubBlocks(cursor);
      if (imageEnd === -1) return unchanged(bytes, "gif");
      parts.push(bytes.subarray(offset, imageEnd));
      offset = imageEnd;
      continue;
    }
    return unchanged(bytes, "gif");
  }

  return {
    bytes: removed.size > 0 ? concat(parts) : bytes,
    removed: [...removed],
    remaining: [],
    supported: true,
    format: "gif",
  };
}

// --- ZIP containers (OOXML, ODF, EPUB) --------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc =
      (CRC_TABLE[(crc ^ (bytes[index] as number)) & 0xff] as number) ^
      (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const OOXML_CORE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>`;
const OOXML_APP = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"/>`;
const OOXML_CUSTOM = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"/>`;
const ODF_META = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.2"><office:meta/></office:document-meta>`;

/**
 * Metadata parts are replaced with a valid empty document rather than deleted,
 * so the relationships that reference them stay intact and the file still
 * opens.
 */
function zipReplacement(
  name: string,
): { content: string; label: string } | undefined {
  if (name === "docProps/core.xml") {
    return {
      content: OOXML_CORE,
      label: "propiedades del documento (autor, empresa, revisiones)",
    };
  }
  if (name === "docProps/app.xml") {
    return {
      content: OOXML_APP,
      label: "propiedades extendidas (programa, tiempo de edición)",
    };
  }
  if (name === "docProps/custom.xml") {
    return { content: OOXML_CUSTOM, label: "propiedades personalizadas" };
  }
  if (name === "meta.xml") {
    return { content: ODF_META, label: "metadatos ODF (autor, estadísticas)" };
  }
  return undefined;
}

interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  internalAttributes: number;
  externalAttributes: number;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const limit = Math.max(0, bytes.length - 0xffff - 22);
  for (let offset = bytes.length - 22; offset >= limit; offset -= 1) {
    if (
      bytes[offset] === 0x50 &&
      bytes[offset + 1] === 0x4b &&
      bytes[offset + 2] === 0x05 &&
      bytes[offset + 3] === 0x06
    ) {
      return offset;
    }
  }
  return -1;
}

function scrubZip(bytes: Uint8Array): ScrubResult {
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd === -1) return unchanged(bytes, "zip");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const entryCount = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (
    entryCount === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff ||
    directoryOffset + directorySize > bytes.length
  ) {
    // Zip64 or a corrupt archive: rewriting it safely is out of scope.
    return unchanged(bytes, "zip");
  }

  const entries: ZipEntry[] = [];
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (
      cursor + 46 > bytes.length ||
      view.getUint32(cursor, true) !== 0x02014b50
    ) {
      return unchanged(bytes, "zip");
    }
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    entries.push({
      name: new TextDecoder().decode(
        bytes.subarray(cursor + 46, cursor + 46 + nameLength),
      ),
      method: view.getUint16(cursor + 10, true),
      crc: view.getUint32(cursor + 16, true),
      compressedSize: view.getUint32(cursor + 20, true),
      uncompressedSize: view.getUint32(cursor + 24, true),
      localOffset: view.getUint32(cursor + 42, true),
      internalAttributes: view.getUint16(cursor + 36, true),
      externalAttributes: view.getUint32(cursor + 38, true),
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  const removed = new Set<string>();
  const localParts: Uint8Array[] = [];
  const directoryParts: Uint8Array[] = [];
  let writeOffset = 0;

  for (const entry of entries) {
    const local = entry.localOffset;
    if (
      local + 30 > bytes.length ||
      view.getUint32(local, true) !== 0x04034b50
    ) {
      return unchanged(bytes, "zip");
    }
    const localNameLength = view.getUint16(local + 26, true);
    const localExtraLength = view.getUint16(local + 28, true);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    if (dataStart + entry.compressedSize > bytes.length) {
      return unchanged(bytes, "zip");
    }

    const replacement = zipReplacement(entry.name);
    let method = entry.method;
    let crc = entry.crc;
    let compressed: Uint8Array;
    let uncompressedSize = entry.uncompressedSize;

    if (replacement) {
      const content = textEncoder.encode(replacement.content);
      method = 0;
      crc = crc32(content);
      compressed = content;
      uncompressedSize = content.byteLength;
      removed.add(replacement.label);
    } else {
      compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);
    }

    const nameBytes = textEncoder.encode(entry.name);
    const header = new Uint8Array(30 + nameBytes.byteLength);
    const headerView = new DataView(header.buffer);
    headerView.setUint32(0, 0x04034b50, true);
    headerView.setUint16(4, 20, true); // Version needed.
    headerView.setUint16(6, 0, true); // No data descriptor, no encryption.
    headerView.setUint16(8, method, true);
    // A fixed 1980-01-01 timestamp: modification times are metadata too, and
    // dropping the extra field removes NTFS and Unix timestamps with it.
    headerView.setUint16(10, 0, true);
    headerView.setUint16(12, 0x0021, true);
    headerView.setUint32(14, crc, true);
    headerView.setUint32(18, compressed.byteLength, true);
    headerView.setUint32(22, uncompressedSize, true);
    headerView.setUint16(26, nameBytes.byteLength, true);
    headerView.setUint16(28, 0, true);
    header.set(nameBytes, 30);

    const directory = new Uint8Array(46 + nameBytes.byteLength);
    const directoryView = new DataView(directory.buffer);
    directoryView.setUint32(0, 0x02014b50, true);
    directoryView.setUint16(4, 20, true); // Version made by.
    directoryView.setUint16(6, 20, true); // Version needed.
    directoryView.setUint16(8, 0, true);
    directoryView.setUint16(10, method, true);
    directoryView.setUint16(12, 0, true);
    directoryView.setUint16(14, 0x0021, true);
    directoryView.setUint32(16, crc, true);
    directoryView.setUint32(20, compressed.byteLength, true);
    directoryView.setUint32(24, uncompressedSize, true);
    directoryView.setUint16(28, nameBytes.byteLength, true);
    directoryView.setUint16(30, 0, true);
    directoryView.setUint16(32, 0, true);
    directoryView.setUint16(34, 0, true);
    directoryView.setUint16(36, entry.internalAttributes, true);
    directoryView.setUint32(38, entry.externalAttributes, true);
    directoryView.setUint32(42, writeOffset, true);
    directory.set(nameBytes, 46);

    localParts.push(header, compressed);
    directoryParts.push(directory);
    writeOffset += header.byteLength + compressed.byteLength;
  }

  const directoryBytes = concat(directoryParts);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, directoryBytes.byteLength, true);
  endView.setUint32(16, writeOffset, true);

  return {
    bytes: concat([...localParts, directoryBytes, end]),
    removed: [
      ...removed,
      "marcas de tiempo y campos extra de cada archivo del contenedor",
    ],
    remaining: [],
    supported: true,
    format: "zip",
  };
}

// --- PDF --------------------------------------------------------------------

/**
 * XMP packets are designed to be rewritable in place: the standard requires
 * trailing padding precisely so a packet can be overwritten without moving any
 * other byte. That lets us blank them without touching the cross-reference
 * table, which is what makes editing a PDF risky.
 *
 * The `/Info` dictionary gets the same treatment: the text of its values is
 * overwritten with spaces, so every offset in the file stays right. What cannot
 * be done that way is left alone and reported: a dictionary inside a compressed
 * object stream, an encrypted file, or one that does not read as it should. A
 * signed file is not touched at all, because any change breaks the signature
 * and the signature names its author anyway.
 */
const PDF_INFO = "diccionario /Info (autor, programa, fechas)";

/** Where the text of each value in a dictionary is, or nothing if unsure. */
function pdfStringRanges(
  source: string,
  start: number,
): Array<{ from: number; to: number; hex: boolean }> | undefined {
  const ranges: Array<{ from: number; to: number; hex: boolean }> = [];
  const limit = Math.min(source.length, start + 65_536);
  let names = "";
  let depth = 0;
  let at = start;
  while (at < limit) {
    const pair = source.slice(at, at + 2);
    const character = source[at] as string;
    if (pair === "<<" || pair === ">>") {
      depth += pair === "<<" ? 1 : -1;
      at += 2;
      if (depth > 0) continue;
      // A stream, a typed object, or a value stored elsewhere is not a
      // dictionary whose text is all here.
      return /^\s*endobj/u.test(source.slice(at, at + 64)) &&
        !/\/Type(?![A-Za-z])|\d\s+\d+\s+R(?![A-Za-z])/u.test(names)
        ? ranges
        : undefined;
    }
    if (depth === 0) {
      if (!/\s/u.test(character)) return undefined;
      at += 1;
    } else if (character === "(") {
      const from = at + 1;
      let nested = 1;
      for (at = from; at < limit && nested > 0; at += 1) {
        if (source[at] === "\\") at += 1;
        else if (source[at] === "(") nested += 1;
        else if (source[at] === ")") nested -= 1;
      }
      if (nested > 0) return undefined;
      ranges.push({ from, to: at - 1, hex: false });
      names += " ";
    } else if (character === "<") {
      const to = source.indexOf(">", at);
      if (to === -1 || !/^[\s0-9A-Fa-f]*$/u.test(source.slice(at + 1, to))) {
        return undefined;
      }
      ranges.push({ from: at + 1, to, hex: true });
      names += " ";
      at = to + 1;
    } else if (character === "%") {
      // A comment can hide anything, including the end of the dictionary.
      return undefined;
    } else {
      names += character;
      at += 1;
    }
  }
  return undefined;
}

/** Blanks every `/Info` dictionary in place. False when something is left. */
function blankPdfInfo(source: string, output: Uint8Array): boolean {
  const references = new Set(
    [...source.matchAll(/\/Info\s+(\d{1,10})\s+(\d{1,5})\s+R/gu)].map(
      (match) => `${match[1]} ${match[2]}`,
    ),
  );
  const found: ReturnType<typeof pdfStringRanges>[] = [];
  for (const reference of references) {
    const [number, generation] = reference.split(" ");
    const objects = [
      ...source.matchAll(
        new RegExp(`(?<![0-9])${number}\\s+${generation}\\s+obj`, "gu"),
      ),
    ];
    if (objects.length === 0) return false;
    for (const object of objects) {
      found.push(pdfStringRanges(source, object.index + object[0].length));
    }
  }
  if (references.size === 0 || found.includes(undefined)) return false;

  for (const { from, to, hex } of found.flatMap((ranges) => ranges ?? [])) {
    for (let at = from; at < to; at += 1) {
      // `20` is a space in hexadecimal; an odd digit out reads as `20` too.
      output[at] = hex ? ((at - from) % 2 === 0 ? 0x32 : 0x30) : 0x20;
    }
  }
  // An older revision can keep its own copy in a compressed stream.
  return !(source.includes("/ObjStm") && source.split("%%EOF").length > 2);
}

function scrubPdf(bytes: Uint8Array): ScrubResult {
  // One character per byte, so positions in the text are positions in the file.
  const source = new TextDecoder("latin1").decode(bytes);
  if (/\/ByteRange\s*\[/u.test(source)) {
    return {
      bytes,
      removed: [],
      remaining: [
        "todo, porque el PDF tiene una firma digital que cualquier cambio invalida, y la firma ya dice de quién es",
        ...(source.includes("/Info") ? [PDF_INFO] : []),
      ],
      supported: true,
      format: "pdf",
    };
  }

  const output = bytes.slice();
  const removed = new Set<string>();
  const remaining = new Set<string>();

  const begin = textEncoder.encode("<?xpacket begin=");
  const end = textEncoder.encode("<?xpacket end=");
  const space = 0x20;

  const indexOf = (needle: Uint8Array, from: number): number => {
    outer: for (
      let start = from;
      start + needle.length <= output.length;
      start += 1
    ) {
      for (let index = 0; index < needle.length; index += 1) {
        if (output[start + index] !== needle[index]) continue outer;
      }
      return start;
    }
    return -1;
  };

  let cursor = 0;
  while (cursor < output.length) {
    const packetStart = indexOf(begin, cursor);
    if (packetStart === -1) break;
    const packetEnd = indexOf(end, packetStart);
    if (packetEnd === -1) break;
    // Blank up to the closing marker; the marker itself and its trailing
    // `?>` stay so the object length and the file structure are untouched.
    output.fill(space, packetStart, packetEnd);
    removed.add("paquete XMP");
    cursor = packetEnd + end.length;
  }

  if (source.includes("/Info")) {
    const before = output.slice();
    const complete =
      !source.includes("/Encrypt") && blankPdfInfo(source, output);
    if (output.some((value, at) => value !== before[at])) removed.add(PDF_INFO);
    if (!complete) remaining.add(PDF_INFO);
  }

  return {
    bytes: removed.size > 0 ? output : bytes,
    removed: [...removed],
    remaining: [...remaining],
    // The format is understood, even when part of it cannot be cleaned here.
    supported: true,
    format: "pdf",
  };
}

// --- Entry points -----------------------------------------------------------

/** Removes embedded metadata containers from bytes when the format is known. */
export function scrubFileMetadata(bytes: Uint8Array): ScrubResult {
  switch (detectFormat(bytes)) {
    case "jpeg":
      return scrubJpeg(bytes);
    case "png":
      return scrubPng(bytes);
    case "webp":
      return scrubWebp(bytes);
    case "gif":
      return scrubGif(bytes);
    case "tiff":
      return scrubTiff(bytes);
    case "iso-bmff":
      return scrubIsoBmff(bytes);
    case "zip":
      return scrubZip(bytes);
    case "pdf":
      return scrubPdf(bytes);
    case "mp3":
    case "aac":
      return scrubFrames(bytes);
    case "flac":
      return scrubFlac(bytes);
    case "ogg":
      return scrubOgg(bytes);
    case "wav":
    case "aiff":
      return scrubChunks(bytes);
    default:
      return unchanged(bytes, "unknown");
  }
}

/** Same as {@link scrubFileMetadata} but for the browser/Node `Blob` type. */
export async function scrubBlobMetadata(
  blob: Blob,
): Promise<{ blob: Blob } & Omit<ScrubResult, "bytes">> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const result = scrubFileMetadata(bytes);
  const { bytes: cleaned, ...rest } = result;
  return {
    blob:
      cleaned === bytes
        ? blob
        : new Blob([cleaned.slice().buffer], { type: blob.type }),
    ...rest,
  };
}

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/tiff": "tif",
  "image/avif": "avif",
  "application/pdf": "pdf",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/aiff": "aiff",
  "audio/x-aiff": "aiff",
  "text/plain": "txt",
  "application/zip": "zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
};

/**
 * Replaces a filename with a neutral one. Names leak surprisingly often:
 * `CV Ana Pereira 2026 - final (firmado).pdf` identifies a person before the
 * file is even opened.
 */
export function neutralFilename(mimeType: string, fallback = "bin"): string {
  const extension = EXTENSION_BY_MIME[mimeType.split(";")[0]?.trim() ?? ""];
  return `capsule.${extension ?? fallback}`;
}

/** Formats a mime type as a coarse family so the manifest reveals less. */
export function coarseMimeType(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized in EXTENSION_BY_MIME
    ? normalized
    : "application/octet-stream";
}
