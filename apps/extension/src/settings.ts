import {
  canonicalRelayUrl,
  DEFAULT_SEEDS,
  defaultSeedOrigins,
} from "@capsule/protocol";

/**
 * What the extension remembers, and deliberately what it does not.
 *
 * It keeps the relays to ask, the highest sequence number seen for each name —
 * without which a relay could quietly serve an old version of a site forever —
 * and the names the visitor has allowed to run scripts. It keeps no history,
 * no per-visit record and nothing that survives without being asked for.
 */

/**
 * Where a fresh install looks first.
 *
 * `DEFAULT_SEEDS` is empty until somebody operating a relay fills it in, and
 * it must be filled in as `url#relayId`: a seed that ships with the extension
 * is the address every new install believes before anything else, so an
 * unpinned one hands whoever controls it the opening view of the network. The
 * local relay is the fallback for somebody running their own.
 */
export const DEFAULT_RELAYS: string[] =
  DEFAULT_SEEDS.length > 0 ? defaultSeedOrigins() : ["http://localhost:8787"];

export interface Settings {
  relays: string[];
  /** Highest sequence seen per `.capsule` name. Rollback protection. */
  pins: Record<string, number>;
  /** Names allowed to run scripts, one explicit decision at a time. */
  scriptSites: string[];
  /**
   * Route through the mix network when enough relays are reachable.
   *
   * On by default. Reading a site otherwise tells the relay holding it which
   * name an address asked for, which is the one thing a reader most wants
   * kept apart from who they are. It costs seconds per page, and it falls
   * back to a direct request — visibly — when there are not enough relays to
   * lay a path through.
   */
  mix: boolean;
  /**
   * Runs no site's scripts, with no exceptions.
   *
   * Scripts are already off everywhere they were not allowed. This is for
   * somebody who does not want the question: a page that asks nicely, or a
   * click in a hurry, cannot turn them on while this is.
   */
  readingOnly: boolean;
}

const DEFAULTS: Settings = {
  relays: DEFAULT_RELAYS,
  pins: {},
  scriptSites: [],
  mix: true,
  readingOnly: false,
};

export async function readSettings(): Promise<Settings> {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return {
    relays: Array.isArray(stored.relays)
      ? (stored.relays as string[])
      : DEFAULTS.relays,
    pins:
      stored.pins && typeof stored.pins === "object"
        ? (stored.pins as Record<string, number>)
        : {},
    scriptSites: Array.isArray(stored.scriptSites)
      ? (stored.scriptSites as string[])
      : [],
    mix: typeof stored.mix === "boolean" ? stored.mix : DEFAULTS.mix,
    readingOnly: stored.readingOnly === true,
  };
}

export async function writeSettings(patch: Partial<Settings>): Promise<void> {
  await chrome.storage.local.set(patch);
}

export function scriptsAllowed(settings: Settings, name: string): boolean {
  return !settings.readingOnly && settings.scriptSites.includes(name);
}

export async function allowScripts(name: string, on: boolean): Promise<void> {
  const { readingOnly, scriptSites } = await readSettings();
  if (on && readingOnly) return;
  const others = scriptSites.filter((entry) => entry !== name);
  await writeSettings({ scriptSites: on ? [...others, name] : others });
}

/**
 * The permissions given so far go when it is turned on, so turning it off
 * starts from nothing allowed instead of from decisions nobody remembers.
 */
export async function setReadingOnly(on: boolean): Promise<void> {
  await writeSettings({ readingOnly: on, ...(on ? { scriptSites: [] } : {}) });
}

/** Turns relay URLs into the host permission patterns Chrome wants. */
export function originsOf(relays: readonly string[]): string[] {
  const origins = new Set<string>();
  for (const relay of relays) {
    try {
      const url = new URL(relay);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      origins.add(`${url.protocol}//${url.host}/*`);
    } catch {
      // A relay that is not a URL cannot be asked for anything anyway.
    }
  }
  return [...origins];
}

/**
 * Accepts an origin, or an origin and the path a relay is mounted under: no
 * query, no credentials.
 */
export function normalizeRelayUrl(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    return (
      canonicalRelayUrl(new URL(`${url.origin}${url.pathname}`)) ?? url.origin
    );
  } catch {
    return undefined;
  }
}
