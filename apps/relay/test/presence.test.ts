import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CAPSULE_REPOSITORY,
  CAPSULE_VERSION,
  DEFAULT_SEEDS,
  parseSeedRefs,
} from "@capsule/protocol";
import {
  PresenceCounter,
  readPresenceRecord,
  writePresenceRecord,
} from "../src/presence.js";

/**
 * What the counter must and must not do.
 *
 * It exists to answer "is anything happening here", and the tests that matter
 * are the ones about forgetting: a count that only grows is a log of who was
 * here, which is the thing this project spends its effort not keeping.
 */

describe("counting who is here", () => {
  it("counts an address once however often it asks", () => {
    const counter = new PresenceCounter();
    counter.see("a");
    counter.see("a");
    counter.see("b");
    expect(counter.snapshot(0).clients).toBe(2);
  });

  it("forgets an address that has gone quiet", () => {
    let now = 1_000;
    const counter = new PresenceCounter(60_000, () => now);
    counter.see("a");
    counter.see("b");
    expect(counter.snapshot(0).clients).toBe(2);

    now += 61_000;
    counter.see("b");
    // `a` fell out of the window; nothing about it is kept, including the fact
    // that it was ever there.
    expect(counter.snapshot(0).clients).toBe(1);
  });

  it("keeps the peak after the count falls", () => {
    let now = 0;
    const counter = new PresenceCounter(60_000, () => now);
    counter.see("a");
    counter.see("b");
    counter.see("c");
    expect(counter.snapshot(0)).toMatchObject({ clients: 3, clientsPeak: 3 });

    now += 61_000;
    const later = counter.snapshot(0);
    expect(later.clients).toBe(0);
    expect(later.clientsPeak).toBe(3);
  });

  it("tracks the relay peak from what it is told", () => {
    const counter = new PresenceCounter();
    expect(counter.snapshot(4)).toMatchObject({ relays: 4, relaysPeak: 4 });
    expect(counter.snapshot(2)).toMatchObject({ relays: 2, relaysPeak: 4 });
  });

  it("ignores an empty key rather than counting a phantom", () => {
    const counter = new PresenceCounter();
    counter.see("");
    expect(counter.snapshot(0).clients).toBe(0);
  });

  it("does not grow without bound when traffic stops", () => {
    let now = 0;
    const counter = new PresenceCounter(1_000, () => now);
    for (let index = 0; index < 500; index += 1) {
      counter.see(`key-${index}`);
      now += 10;
    }
    now += 2_000;
    // Everything aged out, so the map is empty rather than holding five
    // hundred digests for the life of the process.
    expect(counter.snapshot(0).clients).toBe(0);
  });
});

describe("what survives a restart", () => {
  it("picks up the peaks and the start of counting where it left them", () => {
    const counter = new PresenceCounter(60_000, () => 5_000_000, {
      clientsPeak: 7,
      relaysPeak: 3,
      since: "2026-08-30T23:34:00.000Z",
    });
    counter.see("a");
    const snapshot = counter.snapshot(1);
    // One address now, seven at most ever: the peak is the relay's, not the
    // process's.
    expect(snapshot.clients).toBe(1);
    expect(snapshot.clientsPeak).toBe(7);
    expect(snapshot.relaysPeak).toBe(3);
    expect(snapshot.since).toBe("2026-08-30T23:34:00.000Z");
  });

  it("notices a peak nobody was watching", () => {
    const counter = new PresenceCounter();
    counter.takeRecord();
    counter.see("a");
    counter.see("b");
    // Nothing read the counter between those requests and this line.
    expect(counter.takeRecord()?.clientsPeak).toBe(2);
  });

  it("asks to be written once per change, not once per request", () => {
    const counter = new PresenceCounter();
    // A relay counting for the first time has a start to remember.
    expect(counter.takeRecord()?.clientsPeak).toBe(0);
    expect(counter.takeRecord()).toBeUndefined();

    counter.see("a");
    expect(counter.takeRecord()?.clientsPeak).toBe(1);
    counter.see("a");
    counter.snapshot(0);
    expect(counter.takeRecord()).toBeUndefined();
  });

  it("keeps three numbers on disk and nothing about anybody", async () => {
    const directory = await mkdtemp(join(tmpdir(), "capsule-presence-"));
    try {
      expect(await readPresenceRecord(directory)).toBeUndefined();

      const counter = new PresenceCounter();
      counter.see("an-address-digest");
      const record = counter.takeRecord();
      if (!record) throw new Error("expected a record to keep");
      await writePresenceRecord(directory, record);

      const written = await readFile(join(directory, "presence.json"), "utf8");
      expect(Object.keys(JSON.parse(written) as object).sort()).toEqual([
        "clientsPeak",
        "relaysPeak",
        "since",
      ]);
      expect(written).not.toContain("an-address-digest");
      expect(await readPresenceRecord(directory)).toEqual(record);

      // A file somebody edited by hand costs a peak, not a relay that starts.
      await writeFile(join(directory, "presence.json"), '{"clientsPeak":-1}');
      expect(await readPresenceRecord(directory)).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("the page it is drawn on", () => {
  const GENESIS_ID = parseSeedRefs(DEFAULT_SEEDS)[0]?.relayId ?? "";
  const page = async (
    relay: { relayId: string; nickname?: string } = { relayId: "another-id" },
  ) => (await import("../src/realtime-page.js")).realtimePage(relay);

  it("says which relay this is and which version it runs", async () => {
    const html = await page({ relayId: "another-id", nickname: "mine" });
    expect(html).toContain("another-id");
    expect(html).toContain("mine");
    expect(html).toContain(`v${CAPSULE_VERSION}`);
  });

  it("marks the genesis relay by its key, not by what it calls itself", async () => {
    expect(GENESIS_ID).not.toBe("");
    expect(await page({ relayId: GENESIS_ID })).toContain("Genesis relay");
    expect(
      await page({ relayId: "another-id", nickname: "genesis" }),
    ).not.toContain("Genesis relay");
  });

  it("carries its own icon, so a tab is recognisable with nothing to fetch", async () => {
    expect(await page()).toMatch(
      /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,[^"]+"/u,
    );
  });

  it("does not let a nickname write markup into the page", async () => {
    const html = await page({
      relayId: "another-id",
      nickname: '<img src=x onerror="alert(1)">',
    });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("asks the relay for its numbers and nothing else", async () => {
    const REALTIME_PAGE = await page();
    // A page that reached anywhere else would be telling somebody other than
    // the relay, which the reader was already talking to, that they are here.
    const urls = [...REALTIME_PAGE.matchAll(/fetch\("([^"]+)"/gu)].map(
      (m) => m[1],
    );
    // Relative, so it stays under whatever path the relay is mounted at.
    expect(urls).toEqual(["v1/realtime"]);
    // The only address elsewhere is the link to the source, which nobody
    // visits unless they click, and which is not told where they came from.
    expect(REALTIME_PAGE.match(/https?:\/\/[^"\s<]+/gu)).toEqual([
      CAPSULE_REPOSITORY,
    ]);
    expect(REALTIME_PAGE).toContain(
      `href="${CAPSULE_REPOSITORY}" rel="noreferrer noopener"`,
    );
  });

  it("shows how many capsules are held and when they were counted", async () => {
    const html = await page();
    expect(html).toContain('id="capsules"');
    expect(html).toContain("data.capsules");
    expect(html).toContain("data.capsulesCountedAt");
  });

  it("shows how many expired and are gone, and since when it counts", async () => {
    const html = await page();
    expect(html).toContain('id="capsules-expired"');
    expect(html).toContain("data.capsulesExpired");
    expect(html).toContain("data.capsulesExpiredSince");
  });

  it("says what the relay cannot open, and what it can", async () => {
    const text = (await page()).replace(/\s+/gu, " ");
    // The key of a file sent by link is after the #, which never reaches it.
    expect(text).toContain("after the #");
    expect(text).toContain("cannot open");
    // Sites are the exception, and saying otherwise would be false.
    expect(text).toContain("Websites published as .capsule are the exception");
    expect(text).toContain("they are public, to this relay as to anybody");
    // It still sees where a capsule came from.
    expect(text).toContain("address");
  });

  it("does not call the network anonymous", async () => {
    // docs/THREAT_MODEL.md §11.3 and §14.5: not until what they list is true.
    expect(await page()).not.toMatch(/anonym|untraceable/iu);
  });

  it("names every element its script writes into", async () => {
    // The script and the markup are two halves of one file with nothing
    // checking they agree; a renamed id is a number that silently stops
    // updating.
    const REALTIME_PAGE = await page();
    // Ids reach the DOM two ways here: straight through getElementById, and
    // as the first argument to the page's own `set` helper.
    const written = new Set([
      ...[...REALTIME_PAGE.matchAll(/getElementById\("([^"]+)"\)/gu)].map(
        (m) => m[1] as string,
      ),
      ...[...REALTIME_PAGE.matchAll(/set\("([^"]+)",/gu)].map(
        (m) => m[1] as string,
      ),
    ]);
    for (const id of written) {
      expect(REALTIME_PAGE, `no element has id ${id}`).toContain(`id="${id}"`);
    }
    expect(written.size).toBeGreaterThan(4);
  });
});
