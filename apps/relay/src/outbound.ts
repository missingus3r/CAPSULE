export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/**
 * How a relay makes every request it makes.
 *
 * The addresses come from other people: a peer list, an announcement, a site
 * record. Each is checked before it is dialled, and a redirect undoes that
 * check, because the server that passed it gets to name a second address
 * nobody looked at, from inside the operator's network. No relay answers the
 * protocol with a redirect, so one is an error rather than something to check
 * again.
 */
export function outboundFetch(base?: FetchLike): FetchLike {
  const request: FetchLike = base ?? ((input, init) => fetch(input, init));
  return (input, init) => request(input, { ...init, redirect: "error" });
}
