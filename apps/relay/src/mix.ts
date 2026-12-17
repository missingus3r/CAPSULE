import { randomBytes, randomInt } from "node:crypto";
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MixCommand,
  NODE_ID_BYTES,
  PACKET_BYTES,
  createPacket,
  decodeRequest,
  encodeResponse,
  processPacket,
  sealReply,
  readMessage,
  type MixHop,
  type MixRequest,
  type MixResponse,
} from "@capsule/mixnet";
import { DEFAULTS, type RelayConfig } from "./config.js";
import type { MixKey, MixKeyring } from "./mix-keys.js";
import { outboundFetch } from "./outbound.js";

/**
 * The relay acting as a node in the mix network.
 *
 * Three jobs, and the order matters:
 *
 * 1. **Hold, then forward.** A packet waits for the delay its sender chose
 *    before moving on. That wait is the whole point: it is what stops an
 *    observer watching both ends of this node from pairing an incoming packet
 *    with an outgoing one by timing. Tor cannot do this, because a person
 *    waiting for a web page will not wait; a file transfer will.
 * 2. **Refuse repeats.** A packet processed twice would leave twice, and the
 *    pair would be trivially linkable. Each packet has a tag derived from the
 *    shared secret, and a tag is honoured once.
 * 3. **Answer, without knowing whom.** When a packet is addressed to this
 *    relay, it carries a reply block. The relay can send an answer through it
 *    and cannot tell where it goes.
 *
 * The node also sends packets to itself through random paths, so that a link
 * carrying nothing real still carries something.
 */

export const MIX_PACKET_BYTES = PACKET_BYTES;

export interface MixPeer {
  nodeId: Uint8Array;
  url: string;
  publicKey: Uint8Array;
}

export interface MixCapsuleExecutor {
  (request: MixRequest): Promise<MixResponse>;
}

export interface MixNodeOptions {
  config: RelayConfig;
  /** The keys packets may arrive for. They change while the node runs. */
  keys: MixKeyring;
  /** Resolves a node identifier to somewhere a packet can be sent. */
  resolve: (nodeId: Uint8Array) => MixPeer | undefined;
  /** Every mix this relay knows about, for cover traffic paths. */
  peers: () => MixPeer[];
  /** Runs a capsule operation addressed to this relay. */
  execute: MixCapsuleExecutor;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  log?: (message: string, details?: Record<string, unknown>) => void;
}

interface MailboxEntry {
  body: Uint8Array;
  storedAt: number;
}

const TAG_HEX_LENGTH = 32;

/** How often expired mailboxes and packet tags are swept, at most. */
const SWEEP_INTERVAL_MS = 60_000;
/** How long a tag may wait in memory before it is on disk. */
const TAG_FLUSH_MS = 250;
/**
 * Tags held before the oldest start to go. A flood of packets must not be able
 * to take the relay's memory, and this many is around 60 MB.
 */
const MAX_TAGS = 500_000;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** A random wait whose end says nothing about when it began. */
function exponential(mean: number): number {
  if (mean <= 0) return 0;
  return Math.round(-mean * Math.log(1 - randomInt(2 ** 47) / 2 ** 47));
}

/** Enough of a key's identifier to say which tags go when it does. */
function labelOf(key: MixKey): string {
  return hex(key.nodeId).slice(0, 8);
}

export class MixNode {
  readonly keys: MixKeyring;
  private readonly options: MixNodeOptions;
  private readonly request: (
    input: string,
    init?: RequestInit,
  ) => Promise<Response>;
  /** Per key, the packets it already opened, and when. */
  private readonly seen = new Map<string, Map<string, number>>();
  private readonly mailboxes = new Map<string, MailboxEntry[]>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly tagsPath: string;
  private pendingTags: string[] = [];
  private tagTimer: NodeJS.Timeout | undefined;
  private tagWrite: Promise<void> = Promise.resolve();
  private sweepTimer: NodeJS.Timeout | undefined;
  private messages = 0;
  private coverTimer: NodeJS.Timeout | undefined;
  private queued = 0;
  private forwarded = 0;
  private delivered = 0;
  private dropped = 0;

  constructor(options: MixNodeOptions) {
    this.options = options;
    this.keys = options.keys;
    this.request = outboundFetch(options.fetchImpl, {
      allowPrivate: options.config.allowPrivatePeers,
    });
    this.tagsPath = join(options.config.storageDir, "mix-seen.log");
  }

  /**
   * Remembers across a restart which packets already went through.
   *
   * Whoever recorded a packet on the wire only has to wait for the relay to
   * restart to send it again and watch where the copy comes out. A tag on disk
   * says nothing without the packet it came from, nor when that went by.
   */
  async initialize(): Promise<void> {
    let stored = "";
    try {
      stored = await readFile(this.tagsPath, "utf8");
    } catch {
      // The first run, or a file that cannot be read: start empty.
    }
    const now = Date.now();
    const live = this.options.keys.live;
    const current = labelOf(this.options.keys.current);
    const labels = new Set(live.map(labelOf));
    for (const line of stored.split("\n")) {
      const [, tag, rest = ""] =
        /^([0-9a-f]+) ([0-9a-f]{8}|[0-9]{13})$/u.exec(line) ?? [];
      if (!tag) continue;
      // Before 1.5 a tag carried an expiry and there was one key to belong to.
      const label = rest.length === 13 ? current : rest;
      if (labels.has(label)) this.tagsOf(label).set(tag, now);
    }
    await this.rewriteTags();
  }

  private tagsOf(label: string): Map<string, number> {
    let tags = this.seen.get(label);
    if (!tags) {
      tags = new Map();
      this.seen.set(label, tags);
    }
    return tags;
  }

  private rewriteTags(): Promise<void> {
    this.pendingTags = [];
    const lines = [...this.seen].flatMap(([label, tags]) =>
      [...tags.keys()].map((tag) => `${tag} ${label}\n`),
    );
    return this.writeTags(async () => {
      const temporary = `${this.tagsPath}.tmp`;
      await writeFile(temporary, lines.join(""), { mode: 0o600 });
      await rename(temporary, this.tagsPath);
    });
  }

  private flushTags(): Promise<void> {
    if (this.tagTimer) clearTimeout(this.tagTimer);
    this.tagTimer = undefined;
    const lines = this.pendingTags.splice(0);
    if (lines.length === 0) return this.tagWrite;
    return this.writeTags(() =>
      appendFile(this.tagsPath, lines.join(""), { mode: 0o600 }),
    );
  }

  /** One write at a time, so an append cannot land in a file being replaced. */
  private writeTags(write: () => Promise<void>): Promise<void> {
    this.tagWrite = this.tagWrite.then(write).catch((error: unknown) =>
      this.options.log?.("Could not write the mix replay record", {
        err: String(error),
      }),
    );
    return this.tagWrite;
  }

  get stats(): Record<string, number> {
    return {
      queued: this.queued,
      forwarded: this.forwarded,
      delivered: this.delivered,
      dropped: this.dropped,
      mailboxes: this.mailboxes.size,
    };
  }

  /**
   * Takes a packet off the wire. Returns as soon as the packet is accepted:
   * the caller must not learn how long it will be held, or where it goes.
   */
  accept(packet: Uint8Array): "accepted" | "rejected" {
    if (packet.byteLength !== PACKET_BYTES) return "rejected";
    if (this.queued >= this.options.config.mixMaxQueued) {
      this.dropped += 1;
      return "rejected";
    }

    const opened = this.open(packet);
    if (!opened) {
      this.dropped += 1;
      return "rejected";
    }
    const { processed, key } = opened;

    const tag = hex(processed.tag);
    const label = labelOf(key);
    const tags = this.tagsOf(label);
    if (tags.has(tag)) {
      this.dropped += 1;
      return "rejected";
    }
    tags.set(tag, Date.now());
    this.pendingTags.push(`${tag} ${label}\n`);
    this.tagTimer ??= setTimeout(() => void this.flushTags(), TAG_FLUSH_MS);

    // The sender's delay is honoured up to the node's own ceiling, so one
    // sender cannot pin a node's queue open for an arbitrary time.
    const delay = Math.min(
      processed.delayMs,
      this.options.config.mixMaxDelayMs,
    );
    this.queued += 1;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.queued -= 1;
      void this.dispatch(processed, key).catch((error: unknown) =>
        this.options.log?.("Mix dispatch failed", { err: String(error) }),
      );
    }, delay);
    timer.unref();
    this.timers.add(timer);
    return "accepted";
  }

  /**
   * Peels a layer with whichever key it was made for. A packet does not say
   * which, because that would tell an observer something, so the likeliest is
   * tried first and the others after it.
   */
  private open(
    packet: Uint8Array,
  ): { processed: ReturnType<typeof processPacket>; key: MixKey } | undefined {
    for (const key of this.options.keys.live) {
      try {
        return { processed: processPacket(key.privateKey, packet), key };
      } catch {
        // Made for another key, or noise.
      }
    }
    return undefined;
  }

  private async dispatch(
    processed: ReturnType<typeof processPacket>,
    key: MixKey,
  ): Promise<void> {
    if (processed.command === MixCommand.Discard) {
      // A loop that came home. Its only job was to exist.
      this.dropped += 1;
      return;
    }

    if (processed.command === MixCommand.Forward) {
      const peer = this.options.resolve(processed.id);
      if (!peer || !processed.packet) {
        this.dropped += 1;
        return;
      }
      await this.send(peer.url, processed.packet);
      this.forwarded += 1;
      return;
    }

    if (processed.command === MixCommand.Mailbox) {
      if (!processed.body) return;
      this.deposit(processed.id, processed.body);
      this.delivered += 1;
      return;
    }

    // Deliver: the packet was addressed to this relay.
    if (!processed.body) return;
    if (hex(processed.id) !== hex(key.nodeId)) {
      this.dropped += 1;
      return;
    }
    const message = readMessage(processed.body);
    if (!message) {
      // Tampered on the way: the body is noise and there is nothing to answer.
      this.dropped += 1;
      return;
    }

    let request: MixRequest;
    try {
      request = decodeRequest(message);
    } catch {
      this.dropped += 1;
      return;
    }

    let response: MixResponse;
    try {
      response = await this.options.execute(request);
    } catch (error) {
      response = {
        ok: false,
        data: Buffer.from(
          JSON.stringify({
            error: error instanceof Error ? error.message : "relay error",
          }),
        ),
      };
    }
    this.delivered += 1;

    const firstHop = this.options.resolve(request.replyBlock.firstHopId);
    if (!firstHop) {
      this.dropped += 1;
      return;
    }
    await this.send(
      firstHop.url,
      sealReply(request.replyBlock, encodeResponse(response)),
    );
  }

  private async send(url: string, packet: Uint8Array): Promise<void> {
    try {
      await this.request(`${url}/v1/mix`, {
        method: "POST",
        headers: { "Content-Type": "application/capsule-mix" },
        body: Buffer.from(packet),
        signal: AbortSignal.timeout(this.options.config.mixSendTimeoutMs),
      });
    } catch (error) {
      this.dropped += 1;
      this.options.log?.("Mix forward failed", { err: String(error) });
    }
  }

  private deposit(token: Uint8Array, body: Uint8Array): void {
    const key = hex(token);
    const entries = this.mailboxes.get(key) ?? [];
    if (entries.length >= this.options.config.mixMailboxDepth) {
      entries.shift();
      this.messages -= 1;
    }
    const limit =
      this.options.config.mixMaxMailboxMessages ??
      DEFAULTS.mixMaxMailboxMessages;
    if (this.messages >= limit) this.evictOldest();
    // Copied, because the body is a view into the packet it arrived in and
    // would keep all of it alive.
    entries.push({ body: body.slice(), storedAt: Date.now() });
    this.messages += 1;
    this.mailboxes.set(key, entries);
  }

  /**
   * Makes room by dropping the message that has waited longest to be read.
   *
   * Turning new ones away instead would let one burst of packets addressed to
   * nobody close every mailbox here until they expired.
   */
  private evictOldest(): void {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [key, entries] of this.mailboxes) {
      const at = entries[0]?.storedAt ?? Infinity;
      if (at >= oldestAt) continue;
      oldestKey = key;
      oldestAt = at;
    }
    const entries = oldestKey ? this.mailboxes.get(oldestKey) : undefined;
    if (!oldestKey || !entries) return;
    entries.shift();
    this.messages -= 1;
    this.dropped += 1;
    if (entries.length === 0) this.mailboxes.delete(oldestKey);
  }

  /** Empties a mailbox. A body is handed over once and then forgotten. */
  collect(token: string): Uint8Array[] {
    if (!/^[0-9a-f]{32}$/u.test(token)) return [];
    this.pruneMailboxes();
    const entries = this.mailboxes.get(token) ?? [];
    this.mailboxes.delete(token);
    this.messages -= entries.length;
    return entries.map((entry) => entry.body);
  }

  /**
   * Everything that happens by the clock: keys that expired are destroyed and
   * what was remembered for them goes too, since nothing can open those
   * packets any more.
   */
  async sweep(): Promise<void> {
    this.pruneMailboxes();
    await this.options.keys.advance();
    const labels = new Set(this.options.keys.live.map(labelOf));
    let forgotten = false;
    for (const label of this.seen.keys()) {
      if (labels.has(label)) continue;
      this.seen.delete(label);
      forgotten = true;
    }
    if (this.evictTags() || forgotten) await this.rewriteTags();
  }

  /** Drops the oldest tags above the cap, never one inside the window. */
  private evictTags(): boolean {
    let excess =
      [...this.seen.values()].reduce((sum, tags) => sum + tags.size, 0) -
      MAX_TAGS;
    const cutoff = Date.now() - this.options.config.mixReplayWindowMs;
    let evicted = false;
    for (const tags of this.seen.values()) {
      for (const [tag, at] of tags) {
        if (excess <= 0 || at > cutoff) break;
        tags.delete(tag);
        excess -= 1;
        evicted = true;
      }
    }
    return evicted;
  }

  private pruneMailboxes(): void {
    const cutoff = Date.now() - this.options.config.mixMailboxTtlMs;
    for (const [key, entries] of this.mailboxes) {
      const kept = entries.filter((entry) => entry.storedAt > cutoff);
      this.messages -= entries.length - kept.length;
      if (kept.length === 0) this.mailboxes.delete(key);
      else this.mailboxes.set(key, kept);
    }
  }

  /**
   * Sends a packet to itself through a random path. A link that carries only
   * real traffic tells an observer when there is real traffic; a link that
   * always carries something tells them nothing.
   */
  async sendLoop(): Promise<void> {
    const peers = this.options.peers();
    if (peers.length === 0) return;

    const hops: MixHop[] = [];
    const chosen = new Set<string>();
    const length = Math.min(
      this.options.config.mixPathLength,
      peers.length + 1,
    );
    for (let index = 0; index < length - 1; index += 1) {
      const peer = peers[randomInt(peers.length)] as MixPeer;
      if (chosen.has(hex(peer.nodeId))) continue;
      chosen.add(hex(peer.nodeId));
      hops.push({
        id: peer.nodeId,
        publicKey: peer.publicKey,
        delayMs: this.randomDelay(),
      });
    }
    const own = this.options.keys.current;
    hops.push({ id: own.nodeId, publicKey: own.publicKeyBytes, delayMs: 0 });

    const { packet } = createPacket(
      hops,
      { command: MixCommand.Discard, id: new Uint8Array(NODE_ID_BYTES) },
      randomBytes(64),
    );
    const first = this.options.resolve((hops[0] as MixHop).id);
    if (first) await this.send(first.url, packet);
  }

  private randomDelay(): number {
    // Exponentially distributed, so the number of packets a node is holding at
    // any moment does not depend on when they arrived.
    return Math.min(
      this.options.config.mixMaxDelayMs,
      exponential(this.options.config.mixMeanDelayMs),
    );
  }

  /**
   * Sends a loop after a random wait, and then another. At a fixed interval
   * the loops would be the packets that leave on the beat, and everything off
   * it would be real.
   */
  private scheduleCover(): void {
    this.coverTimer = setTimeout(() => {
      void this.sendLoop().catch(() => undefined);
      this.scheduleCover();
    }, exponential(this.options.config.mixCoverIntervalMs));
    this.coverTimer.unref();
  }

  start(): void {
    this.sweepTimer = setInterval(
      () =>
        void this.sweep().catch((error: unknown) =>
          this.options.log?.("Mix sweep failed", { err: String(error) }),
        ),
      Math.min(SWEEP_INTERVAL_MS, this.options.config.mixMailboxTtlMs),
    );
    this.sweepTimer.unref();
    if (this.options.config.mixCoverIntervalMs > 0) this.scheduleCover();
  }

  async stop(): Promise<void> {
    if (this.coverTimer) clearTimeout(this.coverTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.queued = 0;
    await this.flushTags();
  }
}

export { TAG_HEX_LENGTH };
