import { createServer, type Server } from "node:http";
import { CAPSULE_VERSION } from "@capsule/protocol";

/**
 * Numbers for the person running a relay, in the format Prometheus reads.
 *
 * A counter somebody polls every few seconds is a log with the names taken
 * out: the moment `read` goes from 41 to 42 is the moment one person read one
 * capsule, and anybody who can see both ends has matched them. So what people
 * do is published in whole hours, after the hour is over. What is broken is
 * shown at once, because it says nothing about anybody.
 *
 * Nothing here holds an address, a name or an identifier, and the labels are
 * the fixed lists below, so none can get in through a request.
 */

const STEP_MS = 60 * 60_000;

const OPERATIONS: Readonly<Record<string, string>> = {
  "POST /v1/capsules": "create",
  "PUT /v1/capsules/:id/chunks/:index": "upload",
  "POST /v1/capsules/:id/finalize": "finalize",
  "GET /v1/capsules/:id/manifest": "read",
  "GET /v1/capsules/:id/chunks/:index": "read",
  "GET /v1/capsules/:id/status": "status",
  "DELETE /v1/capsules/:id": "delete",
  "GET /v1/sites": "sites_read",
  "GET /v1/sites/:name": "sites_read",
  "PUT /v1/sites/:name": "sites_publish",
  "POST /v1/peers/announce": "announce",
  "POST /v1/mix": "mix",
  "GET /v1/mix/mailbox/:token": "mix",
};

export type FailingPart =
  "request" | "cleanup" | "peer_sync" | "replication" | "storage";

/** A number that is true now, as opposed to one that only goes up. */
export interface Gauge {
  name: string;
  help: string;
  value: number;
}

function outcomeOf(status: number): string {
  if (status === 429) return "limited";
  if (status >= 500) return "error";
  return status >= 400 ? "refused" : "ok";
}

export class RelayMetrics {
  private readonly counted = new Map<string, number>();
  private published = new Map<string, number>();
  private readonly failures = new Map<FailingPart, number>();
  private step: number;

  constructor(private readonly now: () => number = Date.now) {
    this.step = this.currentStep();
  }

  /** Counts one answer. `route` is the pattern, never the path asked for. */
  request(method: string, route: string | undefined, status: number): void {
    this.publish();
    const operation = OPERATIONS[`${method} ${route}`] ?? "other";
    const labels = `operation="${operation}",outcome="${outcomeOf(status)}"`;
    this.counted.set(labels, (this.counted.get(labels) ?? 0) + 1);
    if (status >= 500) this.failed("request");
  }

  failed(part: FailingPart, times = 1): void {
    this.failures.set(part, (this.failures.get(part) ?? 0) + times);
  }

  text(gauges: readonly Gauge[] = []): string {
    this.publish();
    const lines = [
      "# HELP capsule_relay_info The version of this relay.",
      "# TYPE capsule_relay_info gauge",
      `capsule_relay_info{version="${CAPSULE_VERSION}"} 1`,
      "# HELP capsule_relay_requests_total Requests answered, up to the last whole hour.",
      "# TYPE capsule_relay_requests_total counter",
      ...[...this.published]
        .sort()
        .map(
          ([labels, count]) =>
            `capsule_relay_requests_total{${labels}} ${count}`,
        ),
      "# HELP capsule_relay_failures_total Things that went wrong in this relay.",
      "# TYPE capsule_relay_failures_total counter",
      ...[...this.failures]
        .sort()
        .map(
          ([part, count]) =>
            `capsule_relay_failures_total{part="${part}"} ${count}`,
        ),
    ];
    for (const { name, help, value } of gauges) {
      lines.push(
        `# HELP capsule_relay_${name} ${help}`,
        `# TYPE capsule_relay_${name} gauge`,
        `capsule_relay_${name} ${value}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }

  private currentStep(): number {
    return Math.floor(this.now() / STEP_MS);
  }

  private publish(): void {
    const step = this.currentStep();
    if (step === this.step) return;
    this.step = step;
    this.published = new Map(this.counted);
  }
}

/**
 * Serves the numbers on a port of their own, to this machine and nobody else.
 *
 * Not a route of the relay: those go out through whatever reverse proxy is in
 * front, and a page that is private only while nobody edits a proxy rule is
 * not private.
 */
export function startMetricsServer(
  port: number,
  read: () => Promise<string>,
): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/metrics") {
      response.writeHead(404).end();
      return;
    }
    read().then(
      (text) =>
        response
          .writeHead(200, {
            "content-type": "text/plain; version=0.0.4; charset=utf-8",
            "cache-control": "no-store",
          })
          .end(text),
      () => response.writeHead(500).end("Could not read the metrics\n"),
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
