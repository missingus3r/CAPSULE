import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  MixCommand,
  MixRelayTransport,
  MixClient,
  createPacket,
  nodeIdFor,
} from "@capsule/mixnet";
import {
  createCapsuleSecrets,
  encodeShareCapability,
  signSiteRecord,
  siteNameFor,
  toBase64Url,
} from "@capsule/protocol";
import { loadRelayConfig, type RelayConfig } from "../src/config.js";
import { buildRelayServer, type RelayRuntimeOptions } from "../src/server.js";

/**
 * The ways a relay could be turned against its operator or its other users.
 *
 * Each of these worked once. They run with the defaults an operator gets,
 * because a limit that only holds under a test configuration holds nowhere.
 */

const directories: string[] = [];
const servers: FastifyInstance[] = [];
const listeners: Array<{ close: () => void }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const listener of listeners.splice(0)) listener.close();
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

interface Started {
  app: FastifyInstance;
  config: RelayConfig;
  url: string;
}

async function startRelay(
  overrides: Partial<RelayConfig> = {},
  options: {
    storageDir?: string;
    runtime?: RelayRuntimeOptions;
    fastify?: FastifyServerOptions;
  } = {},
): Promise<Started> {
  const storageDir =
    options.storageDir ?? (await mkdtemp(join(tmpdir(), "capsule-hard-")));
  if (!directories.includes(storageDir)) directories.push(storageDir);
  const config: RelayConfig = {
    ...loadRelayConfig({ CAPSULE_STORAGE_DIR: storageDir }),
    port: 0,
    peerSyncIntervalMs: 0,
    cleanupIntervalMs: 0,
    denylistReloadMs: 0,
    mixCoverIntervalMs: 0,
    ...overrides,
  };
  const app = await buildRelayServer(
    config,
    options.fastify ?? { logger: false },
    options.runtime,
  );
  servers.push(app);
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  config.publicUrl = url;
  return { app, config, url };
}

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  listeners.push({ close: () => server.close() });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  return `http://127.0.0.1:${address.port}`;
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The condition was never met");
}

const MANIFEST = toBase64Url(new Uint8Array(64).fill(7));
const MB = 1024 * 1024;

function random(bytes: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(bytes));
}

async function create(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${url}/v1/capsules`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      encryptedManifest: MANIFEST,
      chunkCount: 1,
      totalCiphertextBytes: 64,
      expiresInSeconds: 60,
      ...body,
    }),
  });
}

function mixKey(app: FastifyInstance): Uint8Array {
  return new Uint8Array(
    Buffer.from(app.capsuleMix.keys.current.publicKey, "base64url"),
  );
}

function mailboxPacket(app: FastifyInstance, token: Uint8Array): Uint8Array {
  const publicKey = mixKey(app);
  return createPacket(
    [{ id: nodeIdFor(publicKey), publicKey, delayMs: 0 }],
    { command: MixCommand.Mailbox, id: token },
    new Uint8Array(10),
  ).packet;
}

async function sendMix(url: string, packet: Uint8Array): Promise<void> {
  await fetch(`${url}/v1/mix`, {
    method: "POST",
    headers: { "Content-Type": "application/capsule-mix" },
    body: Buffer.from(packet),
  });
}

async function mailbox(url: string, token: Uint8Array): Promise<number> {
  const hex = Buffer.from(token).toString("hex");
  const response = await fetch(`${url}/v1/mix/mailbox/${hex}`);
  return ((await response.json()) as { messages: string[] }).messages.length;
}

describe("requests a relay makes to addresses it did not choose", () => {
  // Stands in for a public address that belongs to an attacker.
  const PUBLIC = "http://93.184.216.34";

  it("does not follow a site's relay into the operator's network", async () => {
    const secret = "only visible from inside";
    let reached = 0;
    const internal = await listen((_request, response) => {
      reached += 1;
      response.end(secret);
    });
    let redirected = 0;
    const attacker = await listen((request, response) => {
      if (request.url?.endsWith("/status")) {
        response.end(
          JSON.stringify({
            state: "ready",
            chunkCount: 1,
            totalCiphertextBytes: secret.length,
          }),
        );
        return;
      }
      if (request.url?.endsWith("/manifest")) {
        response.end(Buffer.alloc(64, 7));
        return;
      }
      redirected += 1;
      response.writeHead(302, { Location: `${internal}/admin` }).end();
    });
    const { url } = await startRelay(
      {},
      {
        runtime: {
          fetchImpl: (input, init) =>
            fetch(input.replace(PUBLIC, attacker), init),
        },
      },
    );

    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const name = await siteNameFor(
      new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey)),
    );
    const secrets = createCapsuleSecrets();
    const record = await signSiteRecord(
      {
        version: 1,
        name,
        sequence: 1,
        publishedAt: new Date().toISOString(),
        capability: encodeShareCapability({
          version: 3,
          relayUrl: PUBLIC,
          capsuleId: toBase64Url(random(24)),
          readToken: toBase64Url(random(32)),
          key: secrets.key,
          noncePrefix: secrets.noncePrefix,
        }),
      },
      keys.privateKey,
    );
    const announced = await fetch(`${url}/v1/sites/${name}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(record),
    });
    expect(announced.status).toBe(202);

    await until(() => redirected > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reached).toBe(0);
  });

  it("does not follow a peer somewhere else", async () => {
    let reached = 0;
    const internal = await listen((_request, response) => {
      reached += 1;
      response.end("{}");
    });
    let asked = 0;
    const peer = await listen((request, response) => {
      asked += 1;
      response
        .writeHead(302, { Location: `${internal}${request.url ?? "/"}` })
        .end();
    });
    const { app } = await startRelay({
      allowPrivatePeers: true,
      peers: [peer],
    });

    await app.capsulePeers.sync();

    expect(asked).toBeGreaterThan(0);
    expect(reached).toBe(0);
  });
});

describe("storage without expiry", () => {
  it("is metered when it is asked for through the mix network", async () => {
    const { app, config, url } = await startRelay();
    const publicKey = mixKey(app);
    const node = { nodeId: nodeIdFor(publicKey), url, publicKey };
    const transport = new MixRelayTransport(
      url,
      new MixClient({
        nodes: [node],
        provider: node,
        pathLength: 1,
        meanDelayMs: 0,
        pollIntervalMs: 10,
        timeoutMs: 5_000,
      }),
      node,
      {} as never,
    );
    const ask = () =>
      transport.create({
        encryptedManifest: MANIFEST,
        chunkCount: 100,
        totalCiphertextBytes: 100 * MB,
        expiresInSeconds: null,
      });

    await ask();
    await expect(ask()).rejects.toThrow(/limits how much/u);
    expect(app.capsuleStorage.persistentBytesUsed).toBeLessThanOrEqual(
      config.maxPersistentBytesPerSender,
    );
  });

  it("is not promised twice to requests that arrive together", async () => {
    const { app, url } = await startRelay({ maxPersistentBytes: 10 * MB });
    const answers = await Promise.all(
      Array.from({ length: 6 }, () =>
        create(url, {
          chunkCount: 10,
          totalCiphertextBytes: 10 * MB,
          expiresInSeconds: null,
        }),
      ),
    );
    expect(answers.filter(({ status }) => status === 201)).toHaveLength(1);
    expect(app.capsuleStorage.persistentBytesUsed).toBe(10 * MB);
  });

  it("is given back when nothing was uploaded into it", async () => {
    const { app, url } = await startRelay({ unfinishedTtlMs: 60 });
    const response = await create(url, {
      chunkCount: 10,
      totalCiphertextBytes: 10 * MB,
      expiresInSeconds: null,
    });
    expect(response.status).toBe(201);
    expect(app.capsuleStorage.persistentBytesUsed).toBe(10 * MB);

    await new Promise((resolve) => setTimeout(resolve, 100));
    await app.capsuleStorage.cleanupExpired();

    expect(app.capsuleStorage.persistentBytesUsed).toBe(0);
  });

  it("is kept for as long as it takes once the upload finished", async () => {
    const { app, url } = await startRelay({ unfinishedTtlMs: 60 });
    const created = (await (
      await create(url, { expiresInSeconds: null })
    ).json()) as { capsuleId: string; writeToken: string };
    const headers = { Authorization: `Bearer ${created.writeToken}` };
    await fetch(`${url}/v1/capsules/${created.capsuleId}/chunks/0`, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/octet-stream" },
      body: Buffer.alloc(64, 1),
    });
    const finalized = await fetch(
      `${url}/v1/capsules/${created.capsuleId}/finalize`,
      { method: "POST", headers },
    );
    expect(finalized.status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 100));
    await app.capsuleStorage.cleanupExpired();

    expect(app.capsuleStorage.persistentBytesUsed).toBe(64);
  });
});

describe("the disk a relay shares with its host", () => {
  it("is never filled to the last byte", async () => {
    const { url } = await startRelay({
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    });
    expect((await create(url, {})).status).toBe(507);
  });
});

describe("mailboxes nobody empties", () => {
  it("stop growing at a total, oldest out first", async () => {
    const { app, url } = await startRelay({ mixMaxMailboxMessages: 5 });
    const tokens = Array.from({ length: 9 }, () => random(16));
    for (const [index, token] of tokens.entries()) {
      await sendMix(url, mailboxPacket(app, token));
      await until(() => app.capsuleMix.stats.delivered === index + 1);
    }

    expect(app.capsuleMix.stats.mailboxes).toBe(5);
    expect(await mailbox(url, tokens[0] as Uint8Array)).toBe(0);
    expect(await mailbox(url, tokens[8] as Uint8Array)).toBe(1);
  });

  it("are emptied by the clock, without anybody asking", async () => {
    const { app, url } = await startRelay({ mixMailboxTtlMs: 50 });
    await sendMix(url, mailboxPacket(app, random(16)));
    await until(() => app.capsuleMix.stats.delivered === 1);

    await until(() => app.capsuleMix.stats.mailboxes === 0);
  });
});

describe("a mix packet recorded off the wire", () => {
  it("is refused after the relay restarts too", async () => {
    const storageDir = await mkdtemp(join(tmpdir(), "capsule-hard-"));
    const token = random(16);
    const before = await startRelay({}, { storageDir });
    const packet = mailboxPacket(before.app, token);
    await sendMix(before.url, packet);
    await until(async () => (await mailbox(before.url, token)) === 1);
    await before.app.close();

    const after = await startRelay({}, { storageDir });
    await sendMix(after.url, packet);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(await mailbox(after.url, token)).toBe(0);
  });
});

describe("a relay behind a reverse proxy", () => {
  const from = (address: string) => ({ "X-Forwarded-For": address });

  it("limits each sender on their own when it trusts the proxy", async () => {
    const { url } = await startRelay({
      trustProxy: ["127.0.0.1"],
      createRateLimitMax: 2,
    });
    for (let index = 0; index < 2; index += 1) {
      expect((await create(url, {}, from("203.0.113.1"))).status).toBe(201);
    }
    expect((await create(url, {}, from("203.0.113.1"))).status).toBe(429);
    expect((await create(url, {}, from("198.51.100.9"))).status).toBe(201);
  });

  it("ignores an address a client claims when it trusts nobody", async () => {
    const { url } = await startRelay({ createRateLimitMax: 1 });
    expect((await create(url, {}, from("203.0.113.1"))).status).toBe(201);
    expect((await create(url, {}, from("198.51.100.9"))).status).toBe(429);
  });

  it("reads the proxies to trust from the environment", () => {
    expect(loadRelayConfig({}).trustProxy).toEqual([]);
    expect(
      loadRelayConfig({ CAPSULE_TRUST_PROXY: "127.0.0.1, ::1" }).trustProxy,
    ).toEqual(["127.0.0.1", "::1"]);
    // Trusting everybody lets any client name its own address.
    expect(() => loadRelayConfig({ CAPSULE_TRUST_PROXY: "true" })).toThrow(
      /CAPSULE_TRUST_PROXY/u,
    );
  });
});

describe("the request log", () => {
  it("says what kind of request arrived, never which capsule", async () => {
    let log = "";
    const stream = new Writable({
      write(chunk, _encoding, done) {
        log += String(chunk);
        done();
      },
    });
    const { url } = await startRelay(
      {},
      { fastify: { logger: { level: "info", stream } } },
    );
    const capsuleId = toBase64Url(random(24));
    const token = Buffer.from(random(16)).toString("hex");
    await fetch(`${url}/v1/capsules/${capsuleId}/status`);
    await fetch(`${url}/v1/mix/mailbox/${token}`);
    const missing = await fetch(`${url}/nowhere/${capsuleId}`);
    expect(missing.status).toBe(404);

    expect(log).toContain("/v1/capsules/:id/status");
    expect(log).not.toContain(capsuleId);
    expect(log).not.toContain(token);
  });
});
