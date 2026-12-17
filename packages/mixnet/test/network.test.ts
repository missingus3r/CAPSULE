import { toBase64Url } from "@capsule/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MixClient,
  MixOp,
  PACKET_BYTES,
  buildMixNetwork,
  generateMixKeyPair,
  nodeIdFor,
  type MixDirectoryNode,
} from "../src/index.js";

type Relays = Parameters<typeof buildMixNetwork>[0]["relays"];

function relays(count: number): Relays {
  return Array.from({ length: count }, (_, index) => ({
    url: `https://relay${index}.example${index}.org`,
    relayId: "x".repeat(43),
    publicKey: "x".repeat(43),
    mixPublicKey: toBase64Url(generateMixKeyPair().publicKey),
    protocolVersions: [3],
    persistentCapsules: true,
    limits: {
      maxCapsuleBytes: 1,
      maxChunkBytes: 17,
      maxManifestBytes: 17,
      maxChunkCount: 1,
    },
    defaultTtlSeconds: 1,
    maxTtlSeconds: 1,
    peerCount: 0,
  })) as unknown as Relays;
}

function nodes(count: number): MixDirectoryNode[] {
  return Array.from({ length: count }, (_, index) => {
    const { publicKey } = generateMixKeyPair();
    return {
      nodeId: nodeIdFor(publicKey),
      url: `https://relay${index}.example${index}.org`,
      publicKey,
    };
  });
}

/** Where a client hands over its packets, over many requests. */
async function entriesUsed(
  directory: MixDirectoryNode[],
  provider: MixDirectoryNode,
  destination: MixDirectoryNode,
  requests: number,
): Promise<Set<string>> {
  const entries = new Set<string>();
  const client = new MixClient({
    nodes: directory,
    provider,
    pathLength: 3,
    meanDelayMs: 0,
    fetchImpl: async (input, init) => {
      expect((init?.body as ArrayBuffer).byteLength).toBe(PACKET_BYTES);
      entries.add(new URL(input).origin);
      throw new Error("far enough");
    },
  });
  for (let index = 0; index < requests; index += 1) {
    await expect(
      client.send(destination, { op: MixOp.Status }),
    ).rejects.toThrow("far enough");
  }
  return entries;
}

/**
 * A client and the entries it used. Every request is accepted; what happens to
 * the reply is up to the test, and failing is how each of them ends.
 */
function recorder(
  directory: MixDirectoryNode[],
  options: { lost?: boolean } = {},
) {
  const entries: string[] = [];
  const state = { down: "" };
  const [provider, other] = directory as [MixDirectoryNode, MixDirectoryNode];
  const client = new MixClient({
    nodes: directory,
    provider,
    meanDelayMs: 0,
    pollIntervalMs: 1,
    timeoutMs: 1,
    fetchImpl: async (input, init) => {
      const { origin } = new URL(input);
      if (init?.method === "POST") {
        entries.push(origin);
        if (origin === state.down) throw new Error("unreachable");
        return new Response(null, { status: 202 });
      }
      return Response.json({
        messages: options.lost ? [] : [toBase64Url(new Uint8Array(8))],
      });
    },
  });
  return {
    entries,
    state,
    send: (destination: MixDirectoryNode = other) =>
      client.send(destination, { op: MixOp.Status }).then(
        () => undefined,
        () => undefined,
      ),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("what the network says about itself", () => {
  // The way back never touches the destination or repeats the mailbox, so it
  // runs out of relays one sooner than the way there.
  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 3],
    [8, 3],
  ])("with %i relays it promises %i hops each way", (count, hops) => {
    const network = buildMixNetwork({ relays: relays(count), pathLength: 3 });
    expect(network.strength.pathLength).toBe(hops);
    expect(network.pathLength).toBe(hops);
  });
});

describe("the relay a client enters through", () => {
  it("is not the one holding its mailbox", async () => {
    const directory = nodes(3);
    const [destination, provider] = directory as [
      MixDirectoryNode,
      MixDirectoryNode,
    ];
    const entries = await entriesUsed(directory, provider, destination, 60);
    expect(entries).not.toContain(provider.url);
  });

  it("is not drawn from a predictable generator", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const directory = nodes(8);
    const [destination, provider] = directory as [
      MixDirectoryNode,
      MixDirectoryNode,
    ];
    const entries = new Set<string>();
    for (let client = 0; client < 60; client += 1) {
      for (const entry of await entriesUsed(
        directory,
        provider,
        destination,
        1,
      )) {
        entries.add(entry);
      }
    }
    expect(entries.size).toBeGreaterThan(1);
  });

  // A file is a request per chunk. Entering somewhere new each time would show
  // this address to nearly every relay there is before one file is over.
  it("is the same one for everything a client sends", async () => {
    const { send, entries } = recorder(nodes(12));
    for (let index = 0; index < 60; index += 1) await send();
    expect(new Set(entries).size).toBe(1);
  });

  it("stays the same when the mailbox has to move", async () => {
    const entries = new Set<string>();
    const network = buildMixNetwork({
      relays: relays(12),
      meanDelayMs: 0,
      pollIntervalMs: 1,
      timeoutMs: 1,
      fetchImpl: async (input, init) => {
        if (init?.method === "POST") entries.add(new URL(input).origin);
        return Response.json({ messages: [toBase64Url(new Uint8Array(8))] });
      },
    });
    const urls = [...network.nodes.keys()];
    for (const url of urls) await network.recordFor(url, "name");
    // One, and another for when that one is who the request is for.
    expect(entries.size).toBeLessThanOrEqual(2);
  });

  it("is never the relay the request is for", async () => {
    const directory = nodes(5);
    const { send, entries } = recorder(directory);
    for (const destination of directory.slice(1)) {
      await send(destination);
      expect(entries.at(-1)).not.toBe(destination.url);
    }
  });

  it("changes when it stops answering, not when one reply is lost", async () => {
    const { send, entries, state } = recorder(nodes(12));
    await send();
    await send();
    const [first] = entries;
    expect(entries).toEqual([first, first]);

    // However the draw falls, one that just failed is not tried again while
    // there are others.
    for (let round = 0; round < 25; round += 1) {
      state.down = entries.at(-1) as string;
      await send();
      expect(entries.at(-1)).toBe(state.down);
      await send();
      expect(entries.at(-1)).not.toBe(state.down);
    }
  });

  it("changes after several replies in a row are lost", async () => {
    const { send, entries } = recorder(nodes(12), { lost: true });
    for (let index = 0; index < 40; index += 1) await send();
    const used = new Set(entries).size;
    // Often enough to get away from a relay that swallows packets, and not so
    // often that swallowing them is a way to choose where this client goes.
    expect(used).toBeGreaterThan(1);
    expect(used).toBeLessThanOrEqual(8);
  });
});
