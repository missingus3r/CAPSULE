import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  generateMixKeyPair,
  mixKeyPairFromScalar,
  nodeIdFor,
} from "@capsule/mixnet";
import { dropPermanentMixKey, readPermanentMixKey } from "./identity.js";

/**
 * The keys this relay opens mix packets with, which expire.
 *
 * A packet can be recorded today and opened the day its relay's key is stolen,
 * so a key that never changes protects nothing in the past. Each one is used
 * for a lifetime and kept for another, then destroyed:
 *
 * - **next** is published but nobody builds paths with it yet. A packet that
 *   names a node nobody has heard of is dropped, so the other relays have to
 *   learn a key before any client uses it.
 * - **current** is the one to build paths with.
 * - **previous** still opens what was already on its way, and the paths of a
 *   client that read the directory a while ago.
 *
 * So what a stolen key opens reaches back two lifetimes at most. Deleting a
 * file does not promise its bytes are gone from the disk; a relay that cares
 * keeps its data directory encrypted.
 */

export interface MixKey {
  nodeId: Uint8Array;
  publicKeyBytes: Uint8Array;
  /** The same key as the directory carries it, base64url. */
  publicKey: string;
  privateKey: Uint8Array;
  activeFrom: number;
}

interface StoredKeys {
  schemaVersion: 1;
  keys: Array<{ privateKey: string; activeFrom: number }>;
}

export interface MixKeyringOptions {
  storageDir: string;
  lifetimeMs: number;
  now?: () => number;
}

function keyFrom(
  pair: { publicKey: Uint8Array; privateKey: Uint8Array },
  activeFrom: number,
): MixKey {
  return {
    nodeId: nodeIdFor(pair.publicKey),
    publicKeyBytes: pair.publicKey,
    publicKey: Buffer.from(pair.publicKey).toString("base64url"),
    privateKey: pair.privateKey,
    activeFrom,
  };
}

function isStoredKeys(value: unknown): value is StoredKeys {
  const keys = (value as Partial<StoredKeys> | null)?.keys;
  return (
    Array.isArray(keys) &&
    keys.every(
      (key) =>
        typeof key?.privateKey === "string" &&
        Buffer.from(key.privateKey, "base64url").length === 32 &&
        Number.isSafeInteger(key.activeFrom),
    )
  );
}

export class MixKeyring {
  private readonly path: string;
  private readonly lifetimeMs: number;
  private readonly now: () => number;
  /** Oldest first, always ending in one that is not in use yet. */
  private keys: MixKey[] = [];

  private constructor(options: MixKeyringOptions) {
    this.path = join(options.storageDir, "mix-keys.json");
    this.lifetimeMs = options.lifetimeMs;
    this.now = options.now ?? (() => Date.now());
  }

  static async load(options: MixKeyringOptions): Promise<MixKeyring> {
    const ring = new MixKeyring(options);
    let text: string | undefined;
    try {
      text = await readFile(ring.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (text !== undefined) {
      let stored: unknown;
      try {
        stored = JSON.parse(text);
      } catch {
        // Nothing here is worth keeping a relay down for: new keys are made
        // and the rest of the network learns them.
      }
      if (isStoredKeys(stored)) {
        ring.keys = stored.keys.map((key) =>
          keyFrom(
            mixKeyPairFromScalar(
              new Uint8Array(Buffer.from(key.privateKey, "base64url")),
            ),
            key.activeFrom,
          ),
        );
      }
    } else {
      const permanent = await readPermanentMixKey(options.storageDir);
      if (permanent) {
        ring.keys = [keyFrom(mixKeyPairFromScalar(permanent), ring.now())];
      }
    }
    await ring.advance();
    await dropPermanentMixKey(options.storageDir);
    return ring;
  }

  /** The key to build paths with, by the clock rather than by the last sweep. */
  get current(): MixKey {
    const now = this.now();
    const active = this.keys.filter((key) => key.activeFrom <= now);
    return (active.at(-1) ?? this.keys[0]) as MixKey;
  }

  /** The one that follows, for the others to learn in time. */
  get next(): MixKey {
    return this.keys.at(-1) as MixKey;
  }

  /** Every key a packet may still arrive for, the likeliest first. */
  get live(): MixKey[] {
    const current = this.current;
    return [current, ...this.keys.filter((key) => key !== current)];
  }

  /**
   * Destroys what has expired and makes what is missing. Returns whether the
   * set changed, so whatever was remembered per key can go with it.
   */
  async advance(): Promise<boolean> {
    const now = this.now();
    const before = this.keys;
    const keys = before.filter(
      (key) => now < key.activeFrom + 2 * this.lifetimeMs,
    );
    const active = keys.filter((key) => key.activeFrom <= now).at(-1);
    // Switched off for too long, or the first run: start one now.
    let from = active?.activeFrom ?? now;
    if (!active || now >= active.activeFrom + this.lifetimeMs) {
      from = now;
      keys.push(keyFrom(generateMixKeyPair(), now));
    }
    if (!keys.some((key) => key.activeFrom > now)) {
      keys.push(keyFrom(generateMixKeyPair(), from + this.lifetimeMs));
    }
    keys.sort((left, right) => left.activeFrom - right.activeFrom);
    const changed =
      keys.length !== before.length ||
      keys.some((key, index) => key !== before[index]);
    if (!changed) return false;

    const document: StoredKeys = {
      schemaVersion: 1,
      keys: keys.map((key) => ({
        privateKey: Buffer.from(key.privateKey).toString("base64url"),
        activeFrom: key.activeFrom,
      })),
    };
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, `${JSON.stringify(document)}\n`, {
      mode: 0o600,
    });
    await rename(temporary, this.path);
    // Only once it is written: a change that failed is tried again, and a key
    // is never announced that a restart would lose.
    this.keys = keys;
    return true;
  }
}
