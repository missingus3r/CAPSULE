import { lookup as systemLookup, type LookupAddress } from "node:dns";
import { classifyHost } from "@capsule/protocol";
import { Agent, fetch as undiciFetch } from "undici";

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

type LookupOptions = { all?: boolean | undefined };
type LookupResult = (
  error: Error | null,
  address: string | LookupAddress[],
  family?: number,
) => void;
type ResolveAll = (
  hostname: string,
  options: { all: true },
  done: (error: Error | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * Name resolution for a connection, refusing addresses inside the operator's
 * network.
 *
 * A check made before connecting looks at one answer and the connection uses
 * another, and whoever runs the name's DNS decides both. Here there is only
 * one answer: the addresses that pass are the ones handed to the socket. One
 * private address among several is enough to refuse, because which of them
 * gets dialled is not ours to choose.
 */
export function guardedLookup(
  resolveAll: ResolveAll = (hostname, options, done) =>
    systemLookup(hostname, options, done),
) {
  return (
    hostname: string,
    options: LookupOptions,
    done: LookupResult,
  ): void => {
    resolveAll(hostname, { all: true }, (error, addresses) => {
      if (error) return done(error, []);
      const [first] = addresses;
      if (
        !first ||
        !addresses.every(({ address }) => classifyHost(address).routable)
      ) {
        return done(new Error("The name points at a private address"), []);
      }
      if (options.all) return done(null, addresses);
      return done(null, first.address, first.family);
    });
  };
}

/** One pool for the process: a connection is worth reusing across requests. */
let guarded: Agent | undefined;

function guardedFetch(input: string, init?: RequestInit): Promise<Response> {
  guarded ??= new Agent({ connect: { lookup: guardedLookup() } });
  // The same implementation as the global `fetch`, from the package because
  // the global one offers no way to choose how a name is resolved.
  return undiciFetch(input, {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: guarded,
  }) as unknown as Promise<Response>;
}

/**
 * How a relay makes every request it makes.
 *
 * The addresses come from other people: a peer list, an announcement, a site
 * record. Each is checked before it is dialled, and two things could undo that
 * check. A redirect lets the server that passed it name a second address
 * nobody looked at; no relay answers the protocol with one, so it is an error.
 * And a name can resolve to something else by the time of the connection, so
 * the connection itself refuses private addresses, unless the operator peers
 * over a local network on purpose.
 */
export function outboundFetch(
  base?: FetchLike,
  options: { allowPrivate?: boolean } = {},
): FetchLike {
  const request: FetchLike =
    base ??
    (options.allowPrivate ? (input, init) => fetch(input, init) : guardedFetch);
  return (input, init) => request(input, { ...init, redirect: "error" });
}
