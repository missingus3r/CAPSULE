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
    const entries = await entriesUsed(directory, provider, destination, 60);
    expect(entries.size).toBeGreaterThan(1);
  });
});
