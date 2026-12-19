import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelayConfig } from "../src/config.js";
import { HELD_STEP_MS, HeldCounter } from "../src/held.js";
import { buildRelayServer } from "../src/server.js";

/**
 * The number of capsules a relay holds, as anybody can read it.
 *
 * The tests that matter are about when it moves. A public count that changed
 * the moment an upload finished would tell whoever also watches one end of a
 * connection which upload was whose, so it moves on the hour and only then.
 */

const SINCE = "2026-12-01T00:00:00.000Z";
const counted = (capsules: number, expired = 0) => ({
  capsules,
  expired,
  expiredSince: SINCE,
});

describe("counting capsules on the hour", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T10:20:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("says nothing before it has counted", () => {
    const held = new HeldCounter(async () => counted(5));
    expect(held.snapshot()).toEqual({
      capsules: null,
      capsulesExpired: null,
      capsulesExpiredSince: null,
      capsulesCountedAt: null,
    });
  });

  it("counts when it starts, then not again until the hour turns", async () => {
    let calls = 0;
    const held = new HeldCounter(async () => {
      calls += 1;
      return counted(calls * 10, calls);
    });
    await held.start();
    expect(held.snapshot()).toEqual({
      capsules: 10,
      capsulesExpired: 1,
      capsulesExpiredSince: SINCE,
      capsulesCountedAt: "2026-12-19T10:20:00.000Z",
    });

    // Uploads finish in between; the number does not follow them.
    await vi.advanceTimersByTimeAsync(39 * 60_000);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
    expect(held.snapshot()).toEqual({
      capsules: 20,
      capsulesExpired: 2,
      capsulesExpiredSince: SINCE,
      capsulesCountedAt: "2026-12-19T11:00:00.000Z",
    });

    await vi.advanceTimersByTimeAsync(HELD_STEP_MS);
    expect(calls).toBe(3);
    expect(held.snapshot().capsulesCountedAt).toBe("2026-12-19T12:00:00.000Z");
    await held.stop();
  });

  it("keeps the last number when a count fails", async () => {
    let fail = false;
    const errors: unknown[] = [];
    const held = new HeldCounter(
      async () => {
        if (fail) throw new Error("disk");
        return counted(7, 3);
      },
      (error) => errors.push(error),
    );
    await held.start();
    fail = true;
    await vi.advanceTimersByTimeAsync(HELD_STEP_MS);
    expect(held.snapshot()).toEqual({
      capsules: 7,
      capsulesExpired: 3,
      capsulesExpiredSince: SINCE,
      capsulesCountedAt: "2026-12-19T10:20:00.000Z",
    });
    expect(errors).toHaveLength(1);
    await held.stop();
  });

  it("stops counting when it is stopped", async () => {
    let calls = 0;
    const held = new HeldCounter(async () => counted(++calls));
    await held.start();
    await held.stop();
    await vi.advanceTimersByTimeAsync(3 * HELD_STEP_MS);
    expect(calls).toBe(1);
  });
});

describe("what the relay counts", () => {
  let app: FastifyInstance | undefined;
  let storageDirectory = "";

  beforeEach(async () => {
    storageDirectory = await mkdtemp(join(tmpdir(), "capsule-held-test-"));
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(storageDirectory, { recursive: true, force: true });
  });

  const config = (): RelayConfig =>
    ({
      host: "127.0.0.1",
      port: 0,
      storageDir: storageDirectory,
      corsOrigins: [],
      maxCapsuleBytes: 128,
      maxChunkBytes: 32,
      maxManifestBytes: 64,
      maxChunkCount: 8,
      defaultTtlSeconds: 60,
      maxTtlSeconds: 3_600,
      cleanupIntervalMs: 0,
      rateLimitMax: 1_000,
      rateLimitWindowMs: 60_000,
      createRateLimitMax: 100,
      publicUrl: undefined,
      nickname: undefined,
      peers: [],
      maxPeers: 50,
      peerSyncIntervalMs: 0,
      allowPrivatePeers: true,
      allowPersistentCapsules: false,
      maxPersistentBytes: 1024,
      maxPersistentBytesPerSender: 1024 * 1024,
      announceWorkBits: 0,
      maxPeersPerOperator: 8,
      lanBeacon: false,
      bridgeMode: false,
      bridgeKey: undefined,
      bridgeDecoyFile: undefined,
      sitesEnabled: true,
      maxSites: 64,
      siteGossipLimit: 32,
      siteReplication: false,
      maxReplicaBytes: 1024 * 1024,
      replicaTtlSeconds: 3_600,
      denylistFile: join(storageDirectory, "denylist.json"),
      denylistReloadMs: 0,
      ipBlind: true,
      mixEnabled: false,
      mixMaxQueued: 256,
      mixMaxDelayMs: 5_000,
      mixMeanDelayMs: 0,
      mixReplayWindowMs: 60_000,
      mixMailboxDepth: 64,
      mixMailboxTtlMs: 60_000,
      mixSendTimeoutMs: 5_000,
      mixCoverIntervalMs: 0,
      mixPathLength: 3,
      mixRateLimitMax: 100_000,
    }) as RelayConfig;

  /** Creates a capsule of one chunk and, unless told not to, finishes it. */
  const upload = async (
    server: FastifyInstance,
    finish = true,
  ): Promise<string> => {
    const created = await server.inject({
      method: "POST",
      url: "/v1/capsules",
      payload: {
        encryptedManifest: Buffer.from("sealed").toString("base64url"),
        chunkCount: 1,
        totalCiphertextBytes: 16,
        expiresInSeconds: 60,
      },
    });
    expect(created.statusCode).toBe(201);
    const { capsuleId, writeToken } = created.json<{
      capsuleId: string;
      writeToken: string;
    }>();
    if (!finish) return capsuleId;
    const headers = { authorization: `Bearer ${writeToken}` };
    const chunk = await server.inject({
      method: "PUT",
      url: `/v1/capsules/${capsuleId}/chunks/0`,
      headers: { ...headers, "content-type": "application/octet-stream" },
      payload: Buffer.alloc(16, 1),
    });
    expect(chunk.statusCode).toBe(204);
    const done = await server.inject({
      method: "POST",
      url: `/v1/capsules/${capsuleId}/finalize`,
      headers,
    });
    expect(done.statusCode).toBe(200);
    return capsuleId;
  };

  const realtime = async (server: FastifyInstance) =>
    (await server.inject("/v1/realtime")).json<{
      capsules: number | null;
      capsulesExpired: number | null;
      capsulesExpiredSince: string | null;
      capsulesCountedAt: string | null;
    }>();

  /** Moves a capsule's expiry into the past, as the clock eventually would. */
  const expire = async (capsuleId: string): Promise<void> => {
    const path = join(storageDirectory, "capsules", capsuleId, "record.json");
    const record = JSON.parse(await readFile(path, "utf8")) as {
      expiresAt: string;
    };
    record.expiresAt = new Date(Date.now() - 1_000).toISOString();
    await writeFile(path, JSON.stringify(record));
  };

  it("counts what a reader could open: finished, not expired, not refused", async () => {
    app = await buildRelayServer(config());
    const storage = app.capsuleStorage;
    expect(await storage.countHeld()).toBe(0);

    await upload(app, false);
    expect(await storage.countHeld()).toBe(0);

    const finished = await upload(app);
    const expiring = await upload(app);
    const refused = await upload(app);
    expect(await storage.countHeld()).toBe(3);

    await expire(expiring);
    expect(await storage.countHeld()).toBe(2);

    await app.close();
    await writeFile(
      join(storageDirectory, "denylist.json"),
      JSON.stringify({ capsules: [refused] }),
    );
    app = await buildRelayServer(config());
    expect(await app.capsuleStorage.countHeld()).toBe(1);
    expect(finished).not.toBe(refused);
  });

  it("publishes the count taken at start, not one that follows each upload", async () => {
    app = await buildRelayServer(config());
    const before = await realtime(app);
    expect(before.capsules).toBe(0);
    expect(Number.isFinite(Date.parse(before.capsulesCountedAt ?? ""))).toBe(
      true,
    );

    await upload(app);
    expect(await realtime(app)).toEqual(
      expect.objectContaining({
        capsules: 0,
        capsulesCountedAt: before.capsulesCountedAt,
      }),
    );

    await app.close();
    app = await buildRelayServer(config());
    expect((await realtime(app)).capsules).toBe(1);
  });

  it("keeps a running total of finished capsules that expired and were removed", async () => {
    app = await buildRelayServer(config());
    const storage = app.capsuleStorage;
    const started = storage.expiredCount;
    expect(started.expired).toBe(0);
    expect(Number.isFinite(Date.parse(started.since))).toBe(true);

    await expire(await upload(app));
    await expire(await upload(app));
    // An upload nobody finished was never a capsule anybody could open.
    await expire(await upload(app, false));
    // One still within its time is not touched.
    await upload(app);

    const { removed } = await storage.cleanupExpired();
    expect(removed).toBe(3);
    expect(storage.expiredCount).toEqual({ expired: 2, since: started.since });
    expect(await storage.countHeld()).toBe(1);

    // A second pass finds nothing new and counts nothing twice.
    await storage.cleanupExpired();
    expect(storage.expiredCount.expired).toBe(2);

    // The total survives a restart, with the day counting began.
    await app.close();
    app = await buildRelayServer(config());
    expect(await realtime(app)).toEqual(
      expect.objectContaining({
        capsules: 1,
        capsulesExpired: 2,
        capsulesExpiredSince: started.since,
      }),
    );
    const onDisk = JSON.parse(
      await readFile(join(storageDirectory, "expired.json"), "utf8"),
    ) as Record<string, unknown>;
    // Two numbers' worth and nothing that names a capsule.
    expect(Object.keys(onDisk).sort()).toEqual(["expired", "since"]);
  });
});
