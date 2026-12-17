import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { CAPSULE_REPOSITORY, CAPSULE_VERSION } from "@capsule/protocol";
import { loadRelayConfig, type RelayConfig } from "../src/config.js";
import { RelayMetrics, startMetricsServer } from "../src/metrics.js";
import { buildRelayServer } from "../src/server.js";

/** What a relay tells the person running it, and who to write to about it. */

const closing: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

async function startRelay(
  overrides: Partial<RelayConfig> = {},
): Promise<FastifyInstance> {
  const storageDir = await mkdtemp(join(tmpdir(), "capsule-operator-"));
  closing.push(() => rm(storageDir, { recursive: true, force: true }));
  const app = await buildRelayServer({
    ...loadRelayConfig({ CAPSULE_STORAGE_DIR: storageDir }),
    cleanupIntervalMs: 0,
    mixEnabled: false,
    ...overrides,
  });
  closing.push(() => app.close());
  return app;
}

describe("security.txt", () => {
  const read = async (app: FastifyInstance) => {
    const response = await app.inject("/.well-known/security.txt");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
    return response.body.split("\n");
  };

  it("says where to report a problem when the operator says nothing", async () => {
    const lines = await read(await startRelay());
    expect(lines).toContain(
      `Contact: ${CAPSULE_REPOSITORY}/security/advisories/new`,
    );
    expect(lines).toContain(
      `Policy: ${CAPSULE_REPOSITORY}/blob/main/SECURITY.md`,
    );
    const expires = lines.filter((line) => line.startsWith("Expires: "));
    expect(expires).toHaveLength(1);
    const days =
      (Date.parse((expires[0] as string).slice(9)) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(7);
    expect(days).toBeLessThan(365);
  });

  it("puts the operator first when there is one to write to", async () => {
    const { securityContact } = loadRelayConfig({
      CAPSULE_SECURITY_CONTACT:
        "mailto:ops@example.org, https://example.org/pgp",
    });
    const lines = await read(
      await startRelay({ securityContact: securityContact ?? [] }),
    );
    expect(lines.filter((line) => line.startsWith("Contact: "))).toEqual([
      "Contact: mailto:ops@example.org",
      "Contact: https://example.org/pgp",
    ]);
  });

  it.each([
    "ops@example.org",
    "http://example.org",
    "javascript:alert(1)",
    "mailto:a@example.org\nPolicy: https://evil.example",
  ])("refuses %j as a contact", (contact) => {
    expect(() =>
      loadRelayConfig({ CAPSULE_SECURITY_CONTACT: contact }),
    ).toThrow("CAPSULE_SECURITY_CONTACT");
  });
});

describe("what a visiting agent or crawler finds", () => {
  it("has a guide that says which relay this is and where it answers", async () => {
    const app = await startRelay({
      publicUrl: "https://host.example.org/relay",
    });
    const { relayId } = (await app.inject("/v1/info")).json<{
      relayId: string;
    }>();
    const response = await app.inject("/llms.txt");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(response.body).toMatch(/^# CAPSULE relay\n\n> /u);
    expect(response.body).toContain(relayId);
    expect(response.body).toContain("https://host.example.org/relay/v1/info");
    expect(response.body).toContain(
      "https://raw.githubusercontent.com/missingus3r/CAPSULE/main/AGENTS.md",
    );
  });

  it("does not offer what this relay has turned off", async () => {
    const on = await startRelay();
    const off = await startRelay({ sitesEnabled: false });
    expect((await on.inject("/llms.txt")).body).toContain("/v1/sites/");
    expect((await off.inject("/llms.txt")).body).not.toContain("/v1/sites/");
  });

  it("keeps crawlers out of the API, under the path it is mounted at", async () => {
    const app = await startRelay({
      publicUrl: "https://host.example.org/relay",
    });
    const { body, headers } = await app.inject("/robots.txt");
    expect(headers["content-type"]).toBe("text/plain; charset=utf-8");
    const lines = body.split("\n");
    expect(lines).toContain("User-agent: *");
    expect(lines).toContain("Disallow: /v1/");
    expect(lines).toContain("Disallow: /relay/v1/");
  });

  it("links the guide from the page people are sent to", async () => {
    const page = (await (await startRelay()).inject("/realtime")).body;
    expect(page).toContain('href="llms.txt"');
  });
});

const HOUR = 60 * 60_000;

describe("metrics", () => {
  it("shows what people did only once the hour is over", () => {
    let now = 100 * HOUR + 1;
    const metrics = new RelayMetrics(() => now);
    metrics.request("POST", "/v1/capsules", 201);
    metrics.request("GET", "/v1/capsules/:id/chunks/:index", 200);
    metrics.request("GET", "/v1/capsules/:id/chunks/:index", 404);
    const line = 'capsule_relay_requests_total{operation="read",outcome="ok"} ';
    expect(metrics.text()).not.toContain(line);

    now = 101 * HOUR;
    metrics.request("GET", "/v1/capsules/:id/chunks/:index", 200);
    expect(metrics.text()).toContain(`${line}1\n`);
    expect(metrics.text()).toContain(
      'capsule_relay_requests_total{operation="create",outcome="ok"} 1\n',
    );
    expect(metrics.text()).toContain(
      'capsule_relay_requests_total{operation="read",outcome="refused"} 1\n',
    );

    now = 102 * HOUR;
    expect(metrics.text()).toContain(`${line}2\n`);
  });

  it("shows what is broken at once", () => {
    const metrics = new RelayMetrics();
    metrics.request("GET", "/v1/info", 500);
    metrics.failed("cleanup", 2);
    expect(metrics.text()).toContain(
      'capsule_relay_failures_total{part="request"} 1\n',
    );
    expect(metrics.text()).toContain(
      'capsule_relay_failures_total{part="cleanup"} 2\n',
    );
  });

  it("never repeats an address, a name or an identifier", async () => {
    const app = await startRelay({ metricsPort: 9 });
    const secret = "q".repeat(43);
    await app.inject(`/v1/capsules/${secret}/status`);
    await app.inject({ method: "DELETE", url: `/v1/capsules/${secret}` });
    await app.inject(`/${secret}?${secret}`);
    const text = await app.capsuleMetrics?.();
    expect(text).toContain(
      `capsule_relay_info{version="${CAPSULE_VERSION}"} 1`,
    );
    expect(text).toContain("capsule_relay_peers 0\n");
    expect(text).toMatch(/^capsule_relay_disk_free_bytes [1-9]\d*$/mu);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("127.0.0.1");
    // Every line is a comment or a number with fixed labels.
    for (const line of (text ?? "").trimEnd().split("\n")) {
      expect(line).toMatch(
        /^(# (HELP|TYPE) |capsule_relay_[a-z_]+(\{[a-z]+="[\w.-]+"(,[a-z]+="[\w.-]+")*\})? \d+$)/u,
      );
    }
  });

  it("is off by default and never on the address people use", async () => {
    expect(loadRelayConfig({}).metricsPort).toBe(0);
    expect((await startRelay()).capsuleMetrics).toBeNull();
    const app = await startRelay({ metricsPort: 9 });
    expect((await app.inject("/metrics")).statusCode).toBe(404);
  });

  it("answers on this machine only, and only that question", async () => {
    const server = await startMetricsServer(0, async () => "numbers\n");
    closing.push(() => new Promise((done) => server.close(done)));
    const { address, port } = server.address() as AddressInfo;
    expect(address).toBe("127.0.0.1");
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(await response.text()).toBe("numbers\n");
    expect(response.headers.get("content-type")).toContain("version=0.0.4");
    for (const [path, method] of [
      ["/", "GET"],
      ["/metrics", "POST"],
    ] as const) {
      const other = await fetch(`http://127.0.0.1:${port}${path}`, { method });
      expect(other.status).toBe(404);
    }
  });

  it("answers with an error rather than stopping the relay", async () => {
    const server = await startMetricsServer(0, async () => {
      throw new Error("disk gone");
    });
    closing.push(() => new Promise((done) => server.close(done)));
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("disk gone");
  });
});
