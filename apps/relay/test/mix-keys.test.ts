import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MixCommand,
  createPacket,
  generateMixKeyPair,
  nodeIdFor,
} from "@capsule/mixnet";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRelayConfig } from "../src/config.js";
import { loadRelayIdentity } from "../src/identity.js";
import { MixKeyring } from "../src/mix-keys.js";
import { MixNode, type MixPeer } from "../src/mix.js";
import { PeerDirectory } from "../src/peers.js";

/**
 * A mix key that never changes opens everything ever recorded the day it is
 * stolen. These are about it changing without anybody losing a packet, and
 * about the old one really being gone.
 */

const DAY = 24 * 60 * 60_000;
const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function storage(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "capsule-keys-"));
  directories.push(directory);
  return directory;
}

function keyring(storageDir: string, clock: { now: number }) {
  return MixKeyring.load({
    storageDir,
    lifetimeMs: DAY,
    now: () => clock.now,
  });
}

const ids = (ring: MixKeyring) => ring.live.map((key) => key.publicKey);

describe("mix keys", () => {
  it("change every day, having been announced the day before", async () => {
    const clock = { now: 1_000 * DAY };
    const ring = await keyring(await storage(), clock);
    const first = ring.current.publicKey;
    const announced = ring.next.publicKey;
    expect(announced).not.toBe(first);

    clock.now += DAY;
    await ring.advance();
    expect(ring.current.publicKey).toBe(announced);
    expect(ring.next.publicKey).not.toBe(announced);
    // Whoever built a path a moment ago used the one before.
    expect(ids(ring)).toContain(first);
  });

  it("are destroyed a day after they stop being used", async () => {
    const clock = { now: 1_000 * DAY };
    const storageDir = await storage();
    const ring = await keyring(storageDir, clock);
    const first = ring.current;

    clock.now += 2 * DAY;
    await ring.advance();
    expect(ids(ring)).not.toContain(first.publicKey);
    expect(
      await readFile(join(storageDir, "mix-keys.json"), "utf8"),
    ).not.toContain(Buffer.from(first.privateKey).toString("base64url"));
  });

  it("survive a restart, and a long time switched off", async () => {
    const clock = { now: 1_000 * DAY };
    const storageDir = await storage();
    const before = await keyring(storageDir, clock);
    const again = await keyring(storageDir, clock);
    expect(ids(again)).toEqual(ids(before));

    clock.now += 90 * DAY;
    const later = await keyring(storageDir, clock);
    expect(ids(later)).toHaveLength(2);
    expect(ids(later)).not.toContain(before.current.publicKey);
  });

  it("are tried again when they could not be written", async () => {
    const clock = { now: 1_000 * DAY };
    const storageDir = await storage();
    const ring = await keyring(storageDir, clock);
    const old = Buffer.from(ring.current.privateKey).toString("base64url");
    const path = join(storageDir, "mix-keys.json");

    // Something in the way of the temporary file, as a full disk would be.
    await mkdir(`${path}.tmp`);
    clock.now += 2 * DAY;
    await expect(ring.advance()).rejects.toThrow();
    await rm(`${path}.tmp`, { recursive: true });

    await ring.advance();
    expect(await readFile(path, "utf8")).not.toContain(old);
    expect(ids(await keyring(storageDir, clock))).toEqual(ids(ring));
  });

  it("start from the permanent key older versions kept, and forget it", async () => {
    const storageDir = await storage();
    const permanent = generateMixKeyPair();
    const encoded = Buffer.from(permanent.privateKey).toString("base64url");
    const { relayId } = await loadRelayIdentity(storageDir);
    const path = join(storageDir, "identity.json");
    const stored = JSON.parse(await readFile(path, "utf8")) as object;
    await writeFile(
      path,
      JSON.stringify({ ...stored, mixPrivateKey: encoded }),
    );

    const ring = await keyring(storageDir, { now: 1_000 * DAY });
    expect(ring.current.publicKey).toBe(
      Buffer.from(permanent.publicKey).toString("base64url"),
    );
    expect(await readFile(path, "utf8")).not.toContain(encoded);
    expect((await loadRelayIdentity(storageDir)).relayId).toBe(relayId);
  });
});

describe("a mix node whose keys change", () => {
  async function node(clock: { now: number }, storageDir?: string) {
    const directory = storageDir ?? (await storage());
    const keys = await keyring(directory, clock);
    const mix = new MixNode({
      config: loadRelayConfig({ CAPSULE_STORAGE_DIR: directory }),
      keys,
      resolve: () => undefined,
      peers: () => [],
      execute: () => Promise.reject(new Error("not asked")),
    });
    await mix.initialize();
    return { mix, keys, directory };
  }

  /** A packet that ends in a mailbox of the node holding this key. */
  function packetFor(publicKey: string): Uint8Array {
    const key = new Uint8Array(Buffer.from(publicKey, "base64url"));
    return createPacket(
      [{ id: nodeIdFor(key), publicKey: key, delayMs: 0 }],
      { command: MixCommand.Mailbox, id: new Uint8Array(16).fill(7) },
      new Uint8Array(8),
    ).packet;
  }

  it("opens packets made for the key before and for the next one", async () => {
    const clock = { now: 1_000 * DAY };
    const { mix, keys } = await node(clock);
    const first = keys.current.publicKey;
    clock.now += DAY;
    await keys.advance();

    expect(mix.accept(packetFor(first))).toBe("accepted");
    expect(mix.accept(packetFor(keys.current.publicKey))).toBe("accepted");
    expect(mix.accept(packetFor(keys.next.publicKey))).toBe("accepted");
    await mix.stop();
  });

  it("refuses a repeated packet for as long as the key can open it", async () => {
    const clock = { now: 1_000 * DAY };
    const { mix, keys, directory } = await node(clock);
    const packet = packetFor(keys.current.publicKey);
    expect(mix.accept(packet)).toBe("accepted");

    // Long past the hour that used to be all it was remembered for.
    clock.now += 1.5 * DAY;
    await mix.sweep();
    expect(mix.accept(packet)).toBe("rejected");
    await mix.stop();

    const restarted = await node(clock, directory);
    expect(restarted.mix.accept(packet)).toBe("rejected");

    clock.now += DAY;
    await restarted.mix.sweep();
    // Now nothing here can open it, and there is nothing left to remember.
    expect(restarted.mix.accept(packet)).toBe("rejected");
    await restarted.mix.stop();
    expect(await readFile(join(directory, "mix-seen.log"), "utf8")).toBe("");
  });

  it("sends cover traffic at times nobody can predict", async () => {
    vi.useFakeTimers();
    const directory = await storage();
    const { publicKey } = generateMixKeyPair();
    const peer: MixPeer = {
      nodeId: nodeIdFor(publicKey),
      url: "https://relay.example.org",
      publicKey,
    };
    const sent: number[] = [];
    const mix = new MixNode({
      config: {
        ...loadRelayConfig({ CAPSULE_STORAGE_DIR: directory }),
        mixCoverIntervalMs: 1_000,
      },
      keys: await MixKeyring.load({ storageDir: directory, lifetimeMs: DAY }),
      resolve: () => peer,
      peers: () => [peer],
      execute: () => Promise.reject(new Error("not asked")),
      fetchImpl: () => {
        sent.push(Date.now());
        return Promise.resolve(new Response(null, { status: 202 }));
      },
    });
    mix.start();
    await vi.advanceTimersByTimeAsync(200_000);
    await mix.stop();

    const gaps = sent.slice(1).map((at, index) => at - (sent[index] ?? 0));
    const mean = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
    const deviation = Math.sqrt(
      gaps.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / gaps.length,
    );
    // As many as before on average, and spread the way an exponential is:
    // about as wide as its mean, where a fixed interval has no width at all.
    expect(mean).toBeGreaterThan(700);
    expect(mean).toBeLessThan(1_400);
    expect(deviation).toBeGreaterThan(mean / 2);
  });
});

describe("the directory, when a relay changes its key", () => {
  it("still finds the relay by the key before and by the next one", async () => {
    const storageDir = await storage();
    const identityDir = await storage();
    const other = await loadRelayIdentity(identityDir);
    const keys = Array.from(
      { length: 3 },
      () => generateMixKeyPair().publicKey,
    );
    const text = keys.map((key) => Buffer.from(key).toString("base64url"));
    let day = 0;
    const peers = new PeerDirectory(
      {
        ...loadRelayConfig({ CAPSULE_STORAGE_DIR: storageDir }),
        peers: ["http://127.0.0.1:9"],
        allowPrivatePeers: true,
      },
      await loadRelayIdentity(storageDir),
      {
        fetchImpl: (url) =>
          Promise.resolve(
            url.endsWith("/v1/info")
              ? Response.json({
                  relayId: other.relayId,
                  publicKey: other.publicKey,
                  mixPublicKey: text[day],
                  mixNextPublicKey: text[day + 1],
                })
              : Response.json({ peers: [] }),
          ),
      },
    );
    const known = () =>
      keys.map((key) => peers.findMixNode(nodeIdFor(key)) !== undefined);

    await peers.sync();
    expect(known()).toEqual([true, true, false]);
    day = 1;
    await peers.sync();
    expect(known()).toEqual([true, true, true]);
    // A path is built with the key in use, not with every one that works.
    expect(peers.mixNodes()).toHaveLength(1);
  });
});
