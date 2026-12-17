import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  allowScripts,
  readSettings,
  scriptsAllowed,
  setReadingOnly,
  writeSettings,
} from "../src/settings.js";

const NAME = "6dijvuvwrd5jqp4efjbb4hwcsmtsf6sgi3at4jeto63k7x5fkbwat2yb.capsule";

let stored: Record<string, unknown>;

beforeEach(() => {
  stored = {};
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async (keys: string[]) =>
          Object.fromEntries(
            keys
              .filter((key) => key in stored)
              .map((key) => [key, stored[key]]),
          ),
        set: async (patch: Record<string, unknown>) => {
          Object.assign(stored, patch);
        },
      },
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("reading only", () => {
  it("is off until somebody asks for it", async () => {
    expect((await readSettings()).readingOnly).toBe(false);
  });

  it("runs scripts only where they were allowed, one name at a time", async () => {
    expect(scriptsAllowed(await readSettings(), NAME)).toBe(false);
    await allowScripts(NAME, true);
    expect(scriptsAllowed(await readSettings(), NAME)).toBe(true);
    expect(scriptsAllowed(await readSettings(), "other.capsule")).toBe(false);
    await allowScripts(NAME, false);
    expect(scriptsAllowed(await readSettings(), NAME)).toBe(false);
  });

  it("wins over any permission already given, and forgets them", async () => {
    await allowScripts(NAME, true);
    await setReadingOnly(true);
    expect(scriptsAllowed(await readSettings(), NAME)).toBe(false);
    // Turning it off later must not quietly bring back an old decision.
    await setReadingOnly(false);
    expect(scriptsAllowed(await readSettings(), NAME)).toBe(false);
  });

  it("has no exceptions, not even one that reaches the storage", async () => {
    await setReadingOnly(true);
    await allowScripts(NAME, true);
    expect((await readSettings()).scriptSites).toEqual([]);
    await writeSettings({ scriptSites: [NAME] });
    expect(scriptsAllowed(await readSettings(), NAME)).toBe(false);
  });
});
