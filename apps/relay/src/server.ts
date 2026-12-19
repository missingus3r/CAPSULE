import { createHash, randomBytes } from "node:crypto";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import { DEFAULTS, type RelayConfig } from "./config.js";
import {
  RelayHttpError,
  badRequest,
  insufficientStorage,
  notFound,
  payloadTooLarge,
} from "./errors.js";
import { RelayBridge, loadBridgeKey } from "./bridge.js";
import { Denylist } from "./denylist.js";
import { loadRelayIdentity, type RelayIdentity } from "./identity.js";
import { RelayMetrics } from "./metrics.js";
import { MixKeyring } from "./mix-keys.js";
import { MixNode, type MixPeer } from "./mix.js";
import { outboundFetch } from "./outbound.js";
import { PeerDirectory, type RelayAnnouncement } from "./peers.js";
import {
  PresenceCounter,
  readPresenceRecord,
  writePresenceRecord,
} from "./presence.js";
import { agentGuide, robotsTxt } from "./agent-guide.js";
import { HeldCounter } from "./held.js";
import { realtimePage } from "./realtime-page.js";
import { SenderQuota } from "./quota.js";
import { securityTxt } from "./security-txt.js";
import { SiteReplicator } from "./replication.js";
import { SiteDirectory } from "./sites.js";
import {
  CapsuleStorage,
  parseBearerToken,
  parseChunkIndex,
  type CreateCapsuleInput,
  type CreateCapsuleOutput,
} from "./storage.js";
import {
  MixOp,
  PACKET_BYTES,
  type MixRequest,
  type MixResponse,
} from "@capsule/mixnet";
import {
  CAPSULE_VERSION,
  RELAY_CHALLENGE_CONTEXT,
  encodeBridgeLine,
  randomBridgeKey,
  toBase64Url,
  fromBase64Url,
} from "@capsule/protocol";

const RELAY_API_VERSION = 1;
export const RELAY_SOFTWARE = `capsule-relay/${CAPSULE_VERSION}`;
const SUPPORTED_PROTOCOL_VERSIONS = [1, 2, 3];
const IP_SALT_ROTATION_MS = 60 * 60_000;
/**
 * Delays for the first gossip attempts. A relay and the peer it was pointed at
 * are often started together, so the first attempt regularly arrives before the
 * peer is listening. Without these retries such a relay would sit alone until
 * the next full interval, which is the difference between joining the network
 * in seconds and joining it in minutes.
 */
const BOOTSTRAP_DELAYS_MS = [0, 1_000, 3_000, 8_000, 20_000, 60_000, 120_000];

interface CapsuleParameters {
  id: string;
}

interface ChunkParameters extends CapsuleParameters {
  index: string;
}

export interface RelayRuntimeOptions {
  /** Injected for tests so peer gossip can run against in-process relays. */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  identity?: RelayIdentity;
}

function createInputFromBody(
  body: unknown,
  defaultTtlSeconds: number,
): CreateCapsuleInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("invalid_request", "Request body must be a JSON object");
  }
  const candidate = body as Record<string, unknown>;
  const allowed = new Set([
    "encryptedManifest",
    "chunkCount",
    "totalCiphertextBytes",
    "expiresInSeconds",
  ]);
  if (Object.keys(candidate).some((key) => !allowed.has(key))) {
    throw badRequest(
      "invalid_request",
      "Request body contains unsupported properties",
    );
  }
  if (typeof candidate.encryptedManifest !== "string") {
    throw badRequest(
      "invalid_manifest",
      "encryptedManifest must be a base64url string",
    );
  }
  if (typeof candidate.chunkCount !== "number") {
    throw badRequest("invalid_chunk_count", "chunkCount must be a number");
  }
  if (typeof candidate.totalCiphertextBytes !== "number") {
    throw badRequest(
      "invalid_total_ciphertext_bytes",
      "totalCiphertextBytes must be a number",
    );
  }
  if (
    candidate.expiresInSeconds !== undefined &&
    candidate.expiresInSeconds !== null &&
    typeof candidate.expiresInSeconds !== "number"
  ) {
    throw badRequest(
      "invalid_expiry",
      "expiresInSeconds must be a number or null",
    );
  }
  return {
    encryptedManifest: candidate.encryptedManifest,
    chunkCount: candidate.chunkCount,
    totalCiphertextBytes: candidate.totalCiphertextBytes,
    expiresInSeconds:
      candidate.expiresInSeconds === undefined
        ? defaultTtlSeconds
        : (candidate.expiresInSeconds as number | null),
  };
}

function announcementFromBody(body: unknown): RelayAnnouncement {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("invalid_request", "Request body must be a JSON object");
  }
  const candidate = body as Record<string, unknown>;
  const required = [
    "url",
    "relayId",
    "publicKey",
    "announcedAt",
    "nonce",
    "signature",
  ];
  for (const field of required) {
    if (typeof candidate[field] !== "string") {
      throw badRequest("invalid_announcement", `${field} must be a string`);
    }
  }
  return {
    url: candidate.url as string,
    relayId: candidate.relayId as string,
    publicKey: candidate.publicKey as string,
    announcedAt: candidate.announcedAt as string,
    nonce: candidate.nonce as string,
    signature: candidate.signature as string,
  };
}

/**
 * Wraps a logger configuration so request logs carry the method and the route
 * but never the client address, port or headers.
 *
 * The route is the pattern, not the path. A path names the capsule, the site
 * or the mailbox somebody asked for, and a log of those is a record of what
 * was read and when, kept by a relay whose point is not to have one.
 */
function blindLogger(
  logger: FastifyServerOptions["logger"],
): FastifyServerOptions["logger"] {
  if (!logger || typeof logger !== "object") return logger;
  const options = logger as Record<string, unknown>;
  return {
    ...options,
    serializers: {
      req: (request: { method?: string; routeOptions?: { url?: string } }) => ({
        method: request.method,
        route: request.routeOptions?.url ?? "unknown",
      }),
      res: (reply: { statusCode?: number }) => ({
        statusCode: reply.statusCode,
      }),
      ...((options.serializers as Record<string, unknown>) ?? {}),
    },
  } as FastifyServerOptions["logger"];
}

function originMatcher(
  origins: RelayConfig["corsOrigins"],
): (origin: string | undefined) => boolean {
  if (origins === "*") return () => true;
  const allowed = new Set(origins);
  return (origin) => origin === undefined || allowed.has(origin);
}

/**
 * Who a request through the mix network is metered as. Nobody knows who sent
 * it, so everybody arriving that way shares one sender's allowance.
 */
const MIX_SENDER = "mix";

export async function buildRelayServer(
  config: RelayConfig,
  fastifyOptions: FastifyServerOptions = {},
  runtime: RelayRuntimeOptions = {},
): Promise<FastifyInstance> {
  // Built before the storage it guards, because the predicate has to exist by
  // the time a read can happen. It holds no entries until `initialize` runs,
  // which is after the logger exists and before any route is served.
  const denylist = new Denylist({
    path: config.denylistFile,
    reloadIntervalMs: config.denylistReloadMs,
    log: (message, details) => app.log.info(details ?? {}, message),
  });
  const storage = new CapsuleStorage(config, (capsuleId) =>
    denylist.deniesCapsule(capsuleId),
  );
  await storage.initialize();
  const identity =
    runtime.identity ?? (await loadRelayIdentity(config.storageDir));
  const mixKeys = config.mixEnabled
    ? await MixKeyring.load({
        storageDir: config.storageDir,
        lifetimeMs: config.mixKeyLifetimeMs ?? DEFAULTS.mixKeyLifetimeMs,
      })
    : undefined;

  // The relay never needs to know who a client is, so the fields that would
  // put an address into a log line are dropped before the logger sees them.
  const logger = config.ipBlind
    ? blindLogger(fastifyOptions.logger)
    : fastifyOptions.logger;
  // --- Bridge mode -----------------------------------------------------------
  //
  // Built before the server, because the URL rewriter that hides every route
  // behind the secret prefix has to exist by the time Fastify starts routing.
  const bridge = config.bridgeMode
    ? await RelayBridge.create({
        key: fromBase64Url(
          await loadBridgeKey(config.storageDir, config.bridgeKey),
        ),
        decoyFile: config.bridgeDecoyFile,
      })
    : undefined;
  const DECOY_ROUTE = "/__capsule_decoy";

  const serverOptions: FastifyServerOptions = {
    ...fastifyOptions,
    ...(logger !== undefined ? { logger } : {}),
    bodyLimit: Math.max(config.maxManifestBytes * 2, 64 * 1024),
    trustProxy: config.trustProxy?.length ? config.trustProxy : false,
  };
  if (bridge) {
    // Everything addressed to the secret prefix loses it and is routed
    // normally. Everything else — including a probe for `/v1/info` — is sent
    // to the decoy, which is all this server appears to be.
    serverOptions.rewriteUrl = function rewriteUrl(request): string {
      const url = request.url ?? "/";
      const inner = bridge.unwrap(url);
      if (inner === undefined) {
        return `${DECOY_ROUTE}?to=${encodeURIComponent(url)}`;
      }
      return inner;
    };
  }

  const app = Fastify(serverOptions);

  if (bridge) {
    /**
     * Everything that is not an authenticated request under the secret prefix
     * ends up here. It answers the way an unconfigured web server answers: a
     * page at the root, a plain 404 everywhere else. No CAPSULE header, no
     * JSON, no hint that a relay is running on this address.
     */
    const sendDecoy = (reply: FastifyReply, original: string): void => {
      const path = original.split("?")[0] ?? "/";
      if (path === "/" || path === "/index.html") {
        void reply
          .status(200)
          .header("Content-Type", bridge.decoyContentType)
          .send(bridge.decoyBody);
        return;
      }
      void reply
        .status(404)
        .header("Content-Type", "text/html; charset=utf-8")
        .send(
          "<!doctype html><title>404 Not Found</title><h1>Not Found</h1>\n",
        );
    };

    app.all<{ Querystring: { to?: string } }>(
      DECOY_ROUTE,
      async (request, reply) => {
        sendDecoy(reply, request.query.to ?? "/");
      },
    );

    /**
     * The prefix alone is not enough. Prefixes leak — into proxy logs, into a
     * screenshot, into somebody's history — and a censor who has one would
     * otherwise be able to confirm what this server is. Every real request
     * carries an authenticator over its own method and path, and a request
     * without one is answered exactly like a request to a path that does not
     * exist.
     */
    app.addHook("onRequest", async (request, reply) => {
      const url = request.url;
      if (url.startsWith(DECOY_ROUTE)) return;
      const authorized = await bridge.authorize(
        request.method,
        url,
        request.headers.cookie,
      );
      if (!authorized) {
        sendDecoy(reply, url);
        return reply;
      }
      return undefined;
    });
  }

  // A bridge learns the network but never announces itself into it. An
  // announced bridge appears in somebody's `/v1/peers`, and a bridge in a peer
  // list is not a bridge.
  const peerConfig = bridge ? { ...config, publicUrl: undefined } : config;
  const peers = new PeerDirectory(peerConfig, identity, {
    ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
    log: (message, details) => app.log.info(details ?? {}, message),
  });
  await peers.initialize();

  const sites = new SiteDirectory({
    maxSites: config.maxSites,
    denies: (name) => denylist.deniesSite(name),
    // Records live beside the capsules they point at: losing them meant every
    // `.capsule` name a relay knew disappeared on restart, including the ones
    // its own operator had just published.
    storageDir: config.storageDir,
    log: (message, details) => app.log.info(details ?? {}, message),
  });
  /**
   * Drops everything the operator now refuses, wherever it already got to.
   *
   * Refusing at the door is not enough on its own: a name added to the list
   * after its record arrived is already held, already being handed to peers,
   * and — if this relay carries sites — already on the disk. Running the same
   * purge at startup and on every reload is what makes an entry mean "this
   * relay does not have that" rather than "this relay stopped accepting more
   * of that".
   */
  const purgeDenied = async (): Promise<void> => {
    const names = sites.purgeDenied();
    let capsules = 0;
    for (const replica of await storage.listReplicas()) {
      if (!denylist.deniesSite(replica.siteName)) continue;
      if (await storage.removeAsOperator(replica.capsuleId)) capsules += 1;
    }
    for (const capsuleId of denylist.capsuleIds()) {
      if (await storage.removeAsOperator(capsuleId)) capsules += 1;
    }
    if (names.length > 0 || capsules > 0) {
      app.log.info(
        { sites: names.length, capsules },
        "Denied content removed from this relay",
      );
    }
  };

  await denylist.initialize(() => {
    void purgeDenied().catch((error: unknown) =>
      app.log.error({ err: error }, "Denylist purge failed"),
    );
  });
  if (config.sitesEnabled) await sites.initialize();
  await purgeDenied();

  /**
   * Fetches the sites this relay gossips, so a name outlives its origin.
   *
   * Runs after each gossip round rather than on a clock of its own: there is
   * nothing to replicate that did not arrive as a record, and a relay that is
   * not gossiping is not learning about sites either.
   */
  const replicator = new SiteReplicator({
    config,
    storage,
    records: () => sites.all(),
    deniesSite: (name) => denylist.deniesSite(name),
    forget: (record) => sites.forget(record.name, record.sequence),
    ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
    log: (message, details) => app.log.info(details ?? {}, message),
  });
  let replicationInFlight: Promise<void> | undefined;
  const runReplication = (): Promise<void> => {
    if (!config.sitesEnabled || !config.siteReplication)
      return Promise.resolve();
    if (replicationInFlight) return replicationInFlight;
    replicationInFlight = replicator
      .run()
      .then((round) => {
        if (
          round.adopted !== 0 ||
          round.released !== 0 ||
          round.deferred !== 0 ||
          round.forgotten !== 0
        ) {
          app.log.info(
            { ...round, bytes: storage.replicaBytesUsed },
            "Site replication round completed",
          );
        }
      })
      .catch((error: unknown) => {
        metrics?.failed("replication");
        app.log.error({ err: error }, "Site replication failed");
      })
      .finally(() => {
        replicationInFlight = undefined;
      });
    return replicationInFlight;
  };

  const isAllowedOrigin = originMatcher(config.corsOrigins);
  // A bridge answers no cross-origin preflight and advertises no policy: those
  // headers are a tell, and nothing that talks to a bridge needs them.
  // A browser reports a refused origin as a generic network failure, so from
  // the application it is indistinguishable from the relay being down. Saying
  // it here, once per origin, is the only place the real reason appears.
  const refusedOrigins = new Set<string>();
  if (!bridge)
    await app.register(cors, {
      origin(origin, callback) {
        const allowed = isAllowedOrigin(origin);
        if (!allowed && origin && !refusedOrigins.has(origin)) {
          refusedOrigins.add(origin);
          app.log.warn(
            { origin, corsOrigins: config.corsOrigins },
            "Refused a browser request from an origin that is not allowed. The app will report this as a connection failure. Set CAPSULE_CORS_ORIGIN to include it.",
          );
        }
        callback(null, allowed);
      },
      methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Authorization", "Content-Type"],
      maxAge: 86_400,
      strictPreflight: true,
    });

  // Rate limiting needs to tell clients apart without keeping a list of who
  // they are: the address is hashed with a secret that rotates on its own, so
  // the relay can count requests but cannot reconstruct an address later.
  let addressSalt = randomBytes(16);
  const saltTimer = config.ipBlind
    ? setInterval(() => {
        addressSalt = randomBytes(16);
      }, IP_SALT_ROTATION_MS)
    : undefined;
  saltTimer?.unref();
  const blindKey = (request: FastifyRequest): string =>
    createHash("sha256")
      .update(addressSalt)
      .update(request.ip ?? "")
      .digest("base64url");

  /**
   * Presence is counted from the same salted digest rate limiting uses, so it
   * holds nothing the relay was not already holding. Only CAPSULE API traffic
   * counts: the realtime page polls itself, and a page watching a number
   * should not be part of the number.
   */
  const presence = new PresenceCounter(
    undefined,
    undefined,
    await readPresenceRecord(config.storageDir),
  );
  /**
   * Keeps the peaks and the start of counting across a restart. Only when
   * they changed, which is rare: a peak is by definition not broken often.
   */
  let presenceWrite: Promise<void> = Promise.resolve();
  const keepPresence = (): Promise<void> => {
    const record = presence.takeRecord();
    if (!record) return presenceWrite;
    presenceWrite = presenceWrite
      .then(() => writePresenceRecord(config.storageDir, record))
      .catch((error: unknown) =>
        app.log.warn(
          { err: error },
          "Could not write the presence record; peaks will not survive a restart.",
        ),
      );
    return presenceWrite;
  };
  await keepPresence();
  app.addHook("onRequest", async (request) => {
    const url = request.url ?? "";
    if (!url.startsWith("/v1/") || url.startsWith("/v1/realtime")) return;
    presence.see(blindKey(request));
  });

  /**
   * The number of capsules on the realtime page: counted now and on the hour,
   * so it does not move with any one upload (see held.ts).
   */
  const held = new HeldCounter(
    async () => {
      const capsules = await storage.countHeld();
      const { expired, since } = storage.expiredCount;
      return { capsules, expired, expiredSince: since };
    },
    (error) =>
      app.log.warn({ err: error }, "Could not count the capsules held"),
  );
  await held.start();

  const metrics = config.metricsPort ? new RelayMetrics() : undefined;
  if (metrics) {
    app.addHook("onResponse", async (request, reply) =>
      metrics.request(
        request.method,
        request.routeOptions.url,
        reply.statusCode,
      ),
    );
  }

  await app.register(rateLimit, {
    global: true,
    hook: "onRequest",
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowMs,
    enableDraftSpec: true,
    ...(config.ipBlind ? { keyGenerator: blindKey } : {}),
    errorResponseBuilder: (_request, context) => ({
      statusCode: 429,
      error: "rate_limit_exceeded",
      code: "rate_limit_exceeded",
      message: `Rate limit exceeded; retry in ${context.after}`,
    }),
  });

  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: config.maxChunkBytes },
    (_request, body, done) => done(null, body),
  );

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    return payload;
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RelayHttpError) {
      if (error.statusCode === 401) {
        reply.header("WWW-Authenticate", 'Bearer realm="capsule-relay"');
      }
      return reply.status(error.statusCode).send({
        error: error.code,
        code: error.code,
        message: error.message,
      });
    }
    // Fastify plugins may throw plain response objects instead of Error instances.
    const normalizedError = error as Error & {
      code?: string;
      statusCode?: number;
    };
    if (normalizedError.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      const normalized = payloadTooLarge(
        "Request body exceeds the configured limit",
      );
      return reply.status(normalized.statusCode).send({
        error: normalized.code,
        code: normalized.code,
        message: normalized.message,
      });
    }
    if (
      typeof normalizedError.statusCode === "number" &&
      normalizedError.statusCode >= 400 &&
      normalizedError.statusCode < 500
    ) {
      const isRateLimit =
        normalizedError.statusCode === 429 &&
        normalizedError.code === "rate_limit_exceeded";
      return reply.status(normalizedError.statusCode).send({
        error: isRateLimit ? "rate_limit_exceeded" : "invalid_request",
        code: isRateLimit ? "rate_limit_exceeded" : "invalid_request",
        message:
          normalizedError.message ||
          (isRateLimit ? "Rate limit exceeded" : "Invalid request"),
      });
    }
    app.log.error({ err: error }, "Unhandled relay request error");
    return reply.status(500).send({
      error: "internal_error",
      code: "internal_error",
      message: "Internal relay error",
    });
  });

  // The default handler writes the path it did not find into the log.
  app.setNotFoundHandler((request, reply) =>
    reply.status(404).send({
      message: `Route ${request.method}:${request.url} not found`,
      error: "Not Found",
      statusCode: 404,
    }),
  );

  app.get("/health", async (_request, reply) => {
    try {
      await storage.checkHealth();
      return { status: "ok", version: 1, timestamp: new Date().toISOString() };
    } catch (error) {
      app.log.error({ err: error }, "Relay storage health check failed");
      return reply.status(503).send({ status: "unavailable" });
    }
  });

  app.get("/healthz", async () => ({
    status: "ok",
    version: 1,
    timestamp: new Date().toISOString(),
  }));

  const limits = () => ({
    maxCapsuleBytes: config.maxCapsuleBytes,
    maxChunkBytes: config.maxChunkBytes,
    maxManifestBytes: config.maxManifestBytes,
    maxChunkCount: config.maxChunkCount,
  });

  app.get("/v1/realtime", async () => {
    const snapshot = presence.snapshot(peers.size);
    void keepPresence();
    return { ...snapshot, ...held.snapshot() };
  });

  /**
   * A page rather than a document nobody reads: an operator, or anybody at
   * all, can see whether a relay is carrying traffic without installing
   * something or parsing JSON.
   */
  const statusPage = realtimePage({
    relayId: identity.relayId,
    nickname: config.nickname,
  });
  app.get("/realtime", async (_request, reply) => {
    reply.header("content-type", "text/html; charset=utf-8");
    // Nothing here is worth caching for even a second; the point is the now.
    reply.header("cache-control", "no-store");
    return statusPage;
  });

  app.get("/.well-known/security.txt", async (_request, reply) =>
    reply
      .type("text/plain; charset=utf-8")
      .send(securityTxt(config.securityContact)),
  );

  const guide = agentGuide({
    relayId: identity.relayId,
    sitesEnabled: config.sitesEnabled,
    publicUrl: config.publicUrl,
  });
  app.get("/llms.txt", async (_request, reply) =>
    reply.type("text/plain; charset=utf-8").send(guide),
  );
  app.get("/robots.txt", async (_request, reply) =>
    reply.type("text/plain; charset=utf-8").send(robotsTxt(config.publicUrl)),
  );

  app.get("/v1/config", async () => ({
    version: RELAY_API_VERSION,
    protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    maxCapsuleBytes: config.maxCapsuleBytes,
    maxChunkBytes: config.maxChunkBytes,
    maxManifestBytes: config.maxManifestBytes,
    maxChunkCount: config.maxChunkCount,
    defaultTtlSeconds: config.defaultTtlSeconds,
    maxTtlSeconds: config.maxTtlSeconds,
    persistentCapsules: config.allowPersistentCapsules,
    limits: limits(),
    ttl: {
      defaultSeconds: config.defaultTtlSeconds,
      maxSeconds: config.maxTtlSeconds,
      persistentAllowed: config.allowPersistentCapsules,
    },
    rateLimit: {
      max: config.rateLimitMax,
      windowMs: config.rateLimitWindowMs,
      createMax: config.createRateLimitMax,
    },
  }));

  // The identity card of a relay. Anyone can run one: publish this endpoint,
  // point the relay at a peer, and clients discover it through the directory.
  app.get<{ Querystring: { challenge?: string } }>(
    "/v1/info",
    async (request) => {
      /**
       * Proof, when asked for, that this relay holds the key it presents.
       *
       * `relayId` and `publicKey` are public, so a client that pins one and then
       * believes whoever repeats it back has pinned nothing. A caller sends a
       * challenge it just generated and gets a signature over it, which an
       * impostor cannot produce without the private key. Unasked, nothing
       * changes and an older client sees the document it expects.
       */
      const asked = request.query.challenge;
      const challenge =
        typeof asked === "string" && /^[A-Za-z0-9_-]{16,64}$/u.test(asked)
          ? asked
          : undefined;

      return {
        version: RELAY_API_VERSION,
        software: RELAY_SOFTWARE,
        protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
        relayId: identity.relayId,
        publicKey: identity.publicKey,
        ...(challenge
          ? {
              challenge,
              challengeSignature: identity.sign(
                `${RELAY_CHALLENGE_CONTEXT}
${identity.relayId}
${challenge}`,
              ),
            }
          : {}),
        ...(config.publicUrl ? { url: config.publicUrl } : {}),
        ...(config.nickname ? { nickname: config.nickname } : {}),
        persistentCapsules: config.allowPersistentCapsules,
        ...(mixKeys
          ? {
              mixPublicKey: mixKeys.current.publicKey,
              mixNextPublicKey: mixKeys.next.publicKey,
            }
          : {}),
        mixEnabled: config.mixEnabled,
        limits: limits(),
        defaultTtlSeconds: config.defaultTtlSeconds,
        maxTtlSeconds: config.maxTtlSeconds,
        peerCount: peers.size,
        acceptsAnnouncements: true,
        sitesEnabled: config.sitesEnabled,
        siteCount: sites.size,
      };
    },
  );

  app.get("/v1/peers", async () => ({
    version: RELAY_API_VERSION,
    self: {
      relayId: identity.relayId,
      publicKey: identity.publicKey,
      ...(config.publicUrl ? { url: config.publicUrl } : {}),
      ...(config.nickname ? { nickname: config.nickname } : {}),
    },
    peers: peers.list(),
  }));

  app.post(
    "/v1/peers/announce",
    {
      config: {
        rateLimit: {
          max: Math.min(config.createRateLimitMax, 60),
          timeWindow: config.rateLimitWindowMs,
        },
      },
    },
    async (request, reply) => {
      const announcement = announcementFromBody(request.body);
      const accepted = await peers.accept(announcement);
      if (!accepted) {
        throw badRequest(
          "invalid_announcement",
          "The announcement could not be verified",
        );
      }
      return reply.status(202).send({
        version: RELAY_API_VERSION,
        self: {
          relayId: identity.relayId,
          publicKey: identity.publicKey,
          ...(config.publicUrl ? { url: config.publicUrl } : {}),
          ...(config.nickname ? { nickname: config.nickname } : {}),
        },
        peers: peers.list(),
      });
    },
  );

  // --- `.capsule` sites ------------------------------------------------------

  if (config.sitesEnabled) {
    app.get<{ Querystring: { limit?: string } }>(
      "/v1/sites",
      async (request) => ({
        version: RELAY_API_VERSION,
        records: sites.list(
          Math.min(
            Number.parseInt(request.query.limit ?? "", 10) || 200,
            config.siteGossipLimit,
          ),
        ),
      }),
    );

    app.get<{ Params: { name: string } }>(
      "/v1/sites/:name",
      async (request) => {
        const record = sites.get(request.params.name);
        if (!record) throw notFound();
        return { version: RELAY_API_VERSION, record };
      },
    );

    app.put<{ Params: { name: string } }>(
      "/v1/sites/:name",
      {
        config: {
          rateLimit: {
            max: Math.min(config.createRateLimitMax, 60),
            timeWindow: config.rateLimitWindowMs,
          },
        },
      },
      async (request, reply) => {
        const body = request.body as { name?: unknown } | null;
        if (!body || typeof body !== "object") {
          throw badRequest("invalid_record", "Expected a site record");
        }
        // The name in the path and the name in the record must agree, or a
        // publisher could store a valid record where nobody will look for it.
        if (body.name !== request.params.name.trim().toLowerCase()) {
          throw badRequest(
            "invalid_record",
            "The record does not match the name in the path",
          );
        }
        const outcome = await sites.accept(body);
        if (outcome === "rejected") {
          throw badRequest(
            "invalid_record",
            "The site record could not be verified",
          );
        }
        // A publisher announcing here should not wait for the next gossip
        // round to be carried, but they should not wait for the download
        // either: the fetch is started and the answer goes out now.
        if (outcome === "stored") void runReplication();
        return reply
          .status(outcome === "stored" ? 202 : 200)
          .send({ version: RELAY_API_VERSION, outcome });
      },
    );
  }

  const persistentQuota = new SenderQuota(config.maxPersistentBytesPerSender);
  /**
   * Stores a capsule, metering the ones without expiry.
   *
   * Storage without expiry is the scarce resource, so it is metered per sender
   * as well as globally.
   */
  const createMetered = async (
    input: CreateCapsuleInput,
    sender: string,
  ): Promise<CreateCapsuleOutput> => {
    if (input.expiresInSeconds !== null) return storage.create(input);
    storage.validateCreateInput(input);
    if (!persistentQuota.reserve(sender, input.totalCiphertextBytes)) {
      throw insufficientStorage(
        "This relay limits how much one sender may store without expiry",
      );
    }
    try {
      return await storage.create(input);
    } catch (error) {
      persistentQuota.release(sender, input.totalCiphertextBytes);
      throw error;
    }
  };

  app.post(
    "/v1/capsules",
    {
      config: {
        rateLimit: {
          max: config.createRateLimitMax,
          timeWindow: config.rateLimitWindowMs,
        },
      },
    },
    async (request, reply) => {
      const input = createInputFromBody(request.body, config.defaultTtlSeconds);
      const created = await createMetered(input, request.ip ?? "");
      return reply.status(201).send(created);
    },
  );

  app.put<{ Params: ChunkParameters }>(
    "/v1/capsules/:id/chunks/:index",
    async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) {
        throw badRequest(
          "invalid_chunk",
          "Chunk body must use application/octet-stream",
        );
      }
      await storage.putChunk(
        request.params.id,
        parseChunkIndex(request.params.index),
        request.body,
        parseBearerToken(request.headers.authorization),
      );
      return reply.status(204).send();
    },
  );

  app.post<{ Params: CapsuleParameters }>(
    "/v1/capsules/:id/finalize",
    async (request) => {
      return storage.finalize(
        request.params.id,
        parseBearerToken(request.headers.authorization),
      );
    },
  );

  app.get<{ Params: CapsuleParameters }>(
    "/v1/capsules/:id/manifest",
    async (request, reply) => {
      const record = await storage.readRecord(request.params.id);
      storage.authorize(
        record,
        parseBearerToken(request.headers.authorization),
        "read",
      );
      storage.assertNotExpired(record);
      const manifest = await storage.manifest(record);
      return reply.type("application/octet-stream").send(manifest);
    },
  );

  app.get<{ Params: ChunkParameters }>(
    "/v1/capsules/:id/chunks/:index",
    async (request, reply) => {
      const record = await storage.readRecord(request.params.id);
      storage.authorize(
        record,
        parseBearerToken(request.headers.authorization),
        "read",
      );
      storage.assertNotExpired(record);
      const chunk = await storage.chunk(
        record,
        parseChunkIndex(request.params.index),
      );
      return reply.type("application/octet-stream").send(chunk);
    },
  );

  app.get<{ Params: CapsuleParameters }>(
    "/v1/capsules/:id/status",
    async (request) => {
      const record = await storage.readRecord(request.params.id);
      storage.authorizeStatus(
        record,
        parseBearerToken(request.headers.authorization),
      );
      storage.assertNotExpired(record);
      return storage.status(record);
    },
  );

  app.delete<{ Params: CapsuleParameters }>(
    "/v1/capsules/:id",
    async (request, reply) => {
      await storage.delete(
        request.params.id,
        parseBearerToken(request.headers.authorization),
      );
      return reply.status(204).send();
    },
  );

  let cleanupInFlight: Promise<void> | undefined;
  const runCleanup = (): void => {
    if (cleanupInFlight) return;
    cleanupInFlight = storage
      .cleanupExpired()
      .then(({ removed, errors }) => {
        if (errors > 0) metrics?.failed("cleanup", errors);
        if (removed > 0 || errors > 0)
          app.log.info({ removed, errors }, "Capsule cleanup completed");
      })
      .catch((error: unknown) => {
        metrics?.failed("cleanup");
        app.log.error({ err: error }, "Capsule cleanup failed");
      })
      .finally(() => {
        cleanupInFlight = undefined;
      });
  };
  const cleanupTimer =
    config.cleanupIntervalMs > 0
      ? setInterval(runCleanup, config.cleanupIntervalMs)
      : undefined;
  cleanupTimer?.unref();

  /**
   * Pulls site records from the relays this one knows about.
   *
   * Without this, a `.capsule` name would only resolve at the handful of
   * relays its publisher happened to announce to, and a visitor would have to
   * be told which those were — which is a registry with extra steps. Gossip
   * makes the name resolvable anywhere, and the signature makes it safe to
   * accept a record from a relay nobody trusts.
   */
  const siteFetch = outboundFetch(runtime.fetchImpl, {
    allowPrivate: config.allowPrivatePeers,
  });
  const syncSites = async (): Promise<number> => {
    if (!config.sitesEnabled || config.siteGossipLimit === 0) return 0;
    let stored = 0;
    for (const peer of peers.list()) {
      try {
        const response = await siteFetch(
          `${peer.url}/v1/sites?limit=${config.siteGossipLimit}`,
          { signal: AbortSignal.timeout(10_000) },
        );
        if (!response.ok) continue;
        const body = (await response.json()) as { records?: unknown[] };
        if (!Array.isArray(body.records)) continue;
        for (const record of body.records.slice(0, config.siteGossipLimit)) {
          if ((await sites.accept(record)) === "stored") stored += 1;
        }
      } catch {
        // A peer that will not answer about sites is not an error worth a log
        // line every five minutes.
      }
    }
    return stored;
  };

  let peerSyncInFlight: Promise<void> | undefined;
  const runPeerSync = (): void => {
    if (peerSyncInFlight) return;
    peerSyncInFlight = peers
      .sync()
      .then(async ({ peers: known, added }) => {
        if (added !== 0)
          app.log.info({ known, added }, "Relay directory updated");
        const records = await syncSites();
        if (records !== 0)
          app.log.info({ records, known: sites.size }, "Site records updated");
        await runReplication();
      })
      .catch((error: unknown) => {
        metrics?.failed("peer_sync");
        app.log.error({ err: error }, "Relay directory sync failed");
      })
      .finally(() => {
        peerSyncInFlight = undefined;
      });
  };
  const shouldGossip =
    config.peerSyncIntervalMs > 0 &&
    (config.peers.length > 0 || config.publicUrl !== undefined);
  const peerTimer = shouldGossip
    ? setInterval(runPeerSync, config.peerSyncIntervalMs)
    : undefined;
  peerTimer?.unref();

  const bootstrapTimers = new Set<NodeJS.Timeout>();
  let bootstrapAttempt = 0;
  let bootstrapKnown = -1;
  /**
   * Keeps gossiping until the directory stops growing, not until it is merely
   * non-empty. Knowing one peer is enough to be *in* the network and not
   * enough to be *useful* in it: a mix that has not heard of the node a packet
   * names has no choice but to drop it, so a partial view is a silent failure
   * for everything routed through this relay.
   */
  const bootstrap = (): void => {
    if (!shouldGossip) return;
    if (bootstrapAttempt >= BOOTSTRAP_DELAYS_MS.length) return;
    if (peers.size > 0 && peers.size === bootstrapKnown) return;
    const wait = BOOTSTRAP_DELAYS_MS[bootstrapAttempt] ?? 0;
    bootstrapAttempt += 1;
    const timer = setTimeout(() => {
      bootstrapTimers.delete(timer);
      bootstrapKnown = peers.size;
      void peers
        .sync()
        .then(() => syncSites())
        .then(() => runReplication())
        .catch((error: unknown) =>
          app.log.warn({ err: error }, "Relay bootstrap attempt failed"),
        )
        .finally(bootstrap);
    }, wait);
    timer.unref();
    bootstrapTimers.add(timer);
  };
  bootstrap();

  // --- The mix network -------------------------------------------------------

  /**
   * Runs a capsule operation that arrived through the mix. The relay is the
   * destination, not a proxy: it does exactly what it would do for a direct
   * request, having learned nothing about who asked.
   */
  const executeMixRequest = async (
    request: MixRequest,
  ): Promise<MixResponse> => {
    const asJson = (value: unknown): Uint8Array =>
      new Uint8Array(Buffer.from(JSON.stringify(value), "utf8"));
    try {
      switch (request.op) {
        case MixOp.Create: {
          const body: unknown = JSON.parse(
            Buffer.from(request.data ?? new Uint8Array()).toString("utf8"),
          );
          const created = await createMetered(
            createInputFromBody(body, config.defaultTtlSeconds),
            MIX_SENDER,
          );
          return { ok: true, data: asJson(created) };
        }
        case MixOp.PutChunk: {
          await storage.putChunk(
            request.capsuleId ?? "",
            request.index ?? 0,
            Buffer.from(request.data ?? new Uint8Array()),
            request.token,
          );
          return { ok: true, data: asJson({ stored: true }) };
        }
        case MixOp.Finalize: {
          const status = await storage.finalize(
            request.capsuleId ?? "",
            request.token,
          );
          return { ok: true, data: asJson(status) };
        }
        case MixOp.Status: {
          const record = await storage.readRecord(request.capsuleId ?? "");
          storage.authorizeStatus(record, request.token);
          storage.assertNotExpired(record);
          return { ok: true, data: asJson(await storage.status(record)) };
        }
        case MixOp.Manifest: {
          const record = await storage.readRecord(request.capsuleId ?? "");
          storage.authorize(record, request.token, "read");
          storage.assertNotExpired(record);
          return {
            ok: true,
            data: new Uint8Array(await storage.manifest(record)),
          };
        }
        case MixOp.GetChunk: {
          const record = await storage.readRecord(request.capsuleId ?? "");
          storage.authorize(record, request.token, "read");
          storage.assertNotExpired(record);
          return {
            ok: true,
            data: new Uint8Array(
              await storage.chunk(record, request.index ?? 0),
            ),
          };
        }
        case MixOp.Delete: {
          await storage.delete(request.capsuleId ?? "", request.token);
          return { ok: true, data: asJson({ deleted: true }) };
        }
        case MixOp.SiteRecord: {
          // Deliberately the same answer as the public endpoint, including
          // for a name this relay does not hold: the mix path must not be a
          // different oracle from the direct one.
          if (!config.sitesEnabled) {
            return { ok: false, data: asJson({ error: "sites_disabled" }) };
          }
          const record = sites.get(request.capsuleId ?? "");
          if (!record) {
            return { ok: false, data: asJson({ error: "not_found" }) };
          }
          return { ok: true, data: asJson({ record }) };
        }
        default:
          return {
            ok: false,
            data: asJson({ error: "unsupported operation" }),
          };
      }
    } catch (error) {
      // The same shape a direct caller would get, so the mix path is not a
      // different oracle from the plain one.
      const failure =
        error instanceof RelayHttpError
          ? { error: error.code, message: error.message }
          : { error: "internal_error", message: "Internal relay error" };
      return { ok: false, data: asJson(failure) };
    }
  };

  const mix = mixKeys
    ? new MixNode({
        config,
        keys: mixKeys,
        resolve: (nodeId): MixPeer | undefined => {
          const wanted = Buffer.from(nodeId);
          const own = mixKeys.live.find((key) => wanted.equals(key.nodeId));
          if (!own) return peers.findMixNode(nodeId);
          // The public URL is often only known once the server is listening, so
          // it is read when a packet needs routing rather than captured here.
          return config.publicUrl
            ? {
                nodeId: own.nodeId,
                url: config.publicUrl,
                publicKey: own.publicKeyBytes,
              }
            : undefined;
        },
        peers: () => peers.mixNodes(),
        execute: executeMixRequest,
        ...(runtime.fetchImpl ? { fetchImpl: runtime.fetchImpl } : {}),
        log: (message, details) => app.log.info(details ?? {}, message),
      })
    : undefined;

  if (mix) {
    app.addContentTypeParser(
      "application/capsule-mix",
      { parseAs: "buffer", bodyLimit: PACKET_BYTES + 64 },
      (_request, body, done) => done(null, body),
    );

    const mixRateLimit = {
      config: {
        rateLimit: {
          max: config.mixRateLimitMax,
          timeWindow: config.rateLimitWindowMs,
        },
      },
    };

    app.post("/v1/mix", mixRateLimit, async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) {
        throw badRequest(
          "invalid_mix_packet",
          "A mix packet must use application/capsule-mix",
        );
      }
      // Every answer is the same, whatever happened: a mix that reports why it
      // dropped a packet is an oracle for the packet's contents.
      mix.accept(new Uint8Array(request.body));
      return reply.status(202).send();
    });

    app.get<{ Params: { token: string } }>(
      "/v1/mix/mailbox/:token",
      mixRateLimit,
      async (request, reply) => {
        const bodies = mix.collect(request.params.token);
        return reply.type("application/json").send({
          version: RELAY_API_VERSION,
          messages: bodies.map((body) =>
            Buffer.from(body).toString("base64url"),
          ),
        });
      },
    );

    await mix.initialize();
    mix.start();
    app.decorate("capsuleMix", mix);
  }

  const readMetrics = async (relayMetrics: RelayMetrics): Promise<string> => {
    const free = await storage.freeDiskBytes().catch(() => {
      relayMetrics.failed("storage");
      return undefined;
    });
    return relayMetrics.text([
      ...(free === undefined
        ? []
        : [
            {
              name: "disk_free_bytes",
              help: "Space left where the capsules are stored.",
              value: free,
            },
          ]),
      {
        name: "persistent_bytes",
        help: "Ciphertext stored without an expiry.",
        value: storage.persistentBytesUsed,
      },
      {
        name: "persistent_limit_bytes",
        help: "The most this relay stores without an expiry.",
        value: config.maxPersistentBytes,
      },
      {
        name: "replica_bytes",
        help: "Ciphertext held as copies of sites.",
        value: storage.replicaBytesUsed,
      },
      {
        name: "replica_limit_bytes",
        help: "The most this relay holds as copies of sites.",
        value: config.maxReplicaBytes,
      },
      { name: "peers", help: "Relays this one knows.", value: peers.size },
      { name: "sites", help: "Site records held.", value: sites.size },
    ]);
  };
  app.decorate("capsuleMetrics", metrics ? () => readMetrics(metrics) : null);
  app.decorate("capsuleBridge", bridge ?? null);
  app.decorate("capsulePeers", peers);
  app.decorate("capsuleIdentity", identity);
  app.decorate("capsuleStorage", storage);

  app.addHook("onClose", async () => {
    if (cleanupTimer) clearInterval(cleanupTimer);
    if (peerTimer) clearInterval(peerTimer);
    if (saltTimer) clearInterval(saltTimer);
    await held.stop();
    for (const timer of bootstrapTimers) clearTimeout(timer);
    bootstrapTimers.clear();
    peers.close();
    await mix?.stop();
    denylist.stop();
    await cleanupInFlight;
    await peerSyncInFlight;
    await replicationInFlight;
    await sites.flush();
    // The relay count only reaches the counter when somebody reads it, so it
    // is read once more here: a peak nobody looked at is still kept.
    presence.snapshot(peers.size);
    await keepPresence();
  });

  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    capsuleBridge: RelayBridge | null;
    /** The operator's numbers, when they are on. */
    capsuleMetrics: (() => Promise<string>) | null;
    capsulePeers: PeerDirectory;
    capsuleIdentity: RelayIdentity;
    capsuleStorage: CapsuleStorage;
    capsuleMix: MixNode;
  }
}
