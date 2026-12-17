import { describe, expect, it } from "vitest";
import { scrubFileMetadata } from "../src/index.js";

/**
 * Cleaning runs on whatever file somebody picks, broken ones included. It may
 * give up on one, and it must never throw, hang, or change the length of a
 * format it edits in place.
 */

function seeds(count: number): number[] {
  const first = Number(process.env.CAPSULE_FUZZ_SEED ?? 1);
  const rounds = Number(process.env.CAPSULE_FUZZ_ROUNDS ?? 1);
  return Array.from({ length: count * rounds }, (_, index) => first + index);
}

function makeRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

const bytes = (text: string) =>
  Uint8Array.from(text, (character) => character.charCodeAt(0));

const PDF = bytes(
  "%PDF-1.7\n2 0 obj\n<< /Author (Ana \\(P\\)) /Title <416E61> >>\nendobj\n" +
    '<?xpacket begin=""?><x:xmpmeta/><?xpacket end="w"?>\n' +
    "trailer\n<< /Root 1 0 R /Info 2 0 R >>\n%%EOF",
);

const OTHERS = [
  "\xff\xd8\xff\xe1\x00\x10Exif\x00\x00aaaaaaaa\xff\xda\x00\x02zz\xff\xd9",
  "\x89PNG\r\n\x1a\n\x00\x00\x00\x04tEXtaaaa\x00\x00\x00\x00\x00\x00\x00\x00IEND\xaeB`\x82",
  "GIF89a\x01\x00\x01\x00\x00\x00\x00\x21\xfe\x03abc\x00\x3b",
  "RIFF\x14\x00\x00\x00WEBPEXIF\x04\x00\x00\x00aaaa",
  "\x00\x00\x00\x14ftypheic\x00\x00\x00\x00mif1\x00\x00\x00\x0cudtaaaaa",
  "PK\x03\x04" + "\x00".repeat(26) + "PK\x05\x06" + "\x00".repeat(18),
].map(bytes);

function mutate(random: () => number, original: Uint8Array): Uint8Array {
  const output = [...original];
  const pieces = ["(", ")", "<<", ">>", "<", "\\", " 2 0 R", "endobj", "%"];
  for (let left = 1 + Math.floor(random() * 5); left > 0; left -= 1) {
    const at = Math.floor(random() * output.length);
    const choice = random();
    if (choice < 0.5) output[at] = Math.floor(random() * 256);
    else if (choice < 0.7) output.splice(at, Math.ceil(random() * 8));
    else {
      const piece = pieces[Math.floor(random() * pieces.length)] as string;
      output.splice(at, 0, ...bytes(piece));
    }
  }
  return Uint8Array.from(output);
}

describe("cleaning files that are not what they should be", () => {
  it("never throws, whatever the format", () => {
    for (const seed of seeds(400)) {
      const random = makeRandom(seed * 7919);
      const original = OTHERS[seed % OTHERS.length] as Uint8Array;
      const file = mutate(random, original);
      expect(() => scrubFileMetadata(file), `seed ${seed}`).not.toThrow();
    }
  });

  it("keeps every byte of a PDF where it was, outside what it blanks", () => {
    for (const seed of seeds(600)) {
      const file = mutate(makeRandom(seed * 104_729), PDF);
      const before = file.slice();
      const result = scrubFileMetadata(file);
      expect(file, `seed ${seed} changed its input`).toEqual(before);
      expect(result.bytes.length, `seed ${seed}`).toBe(file.length);
      if (result.removed.length === 0) {
        expect(result.bytes, `seed ${seed}`).toEqual(before);
      }
    }
  });
});
