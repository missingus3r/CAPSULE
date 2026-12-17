import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardedLookup, outboundFetch } from "../src/outbound.js";

/**
 * A name is checked before it is dialled, and by then it may say something
 * else. What counts is the address the connection goes to, so the check lives
 * there: `localhost` stands for any name that passed and now points inwards.
 */

let server: Server;
let hits = 0;
let url = "";

beforeEach(async () => {
  hits = 0;
  server = createServer((_request, response) => {
    hits += 1;
    response.end("internal");
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://localhost:${(server.address() as AddressInfo).port}/`;
});

afterEach(() => new Promise((resolve) => server.close(resolve)));

describe("requests a relay makes", () => {
  it("do not connect to a name that points inwards", async () => {
    await expect(outboundFetch()(url)).rejects.toThrow();
    expect(hits).toBe(0);
  });

  it("do when the operator allows private peers", async () => {
    const response = await outboundFetch(undefined, { allowPrivate: true })(
      url,
    );
    expect(await response.text()).toBe("internal");
  });

  it("are refused when only one of the addresses points inwards", async () => {
    const lookup = guardedLookup((_name, _options, done) =>
      done(null, [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ]),
    );
    await expect(
      new Promise((resolve, reject) =>
        lookup("relay.example.org", { all: true }, (error, found) =>
          error ? reject(error) : resolve(found),
        ),
      ),
    ).rejects.toThrow(/private/u);
  });

  it("connect to the address that was checked", async () => {
    const lookup = guardedLookup((_name, _options, done) =>
      done(null, [{ address: "93.184.216.34", family: 4 }]),
    );
    const ask = (all: boolean) =>
      new Promise((resolve) =>
        lookup("relay.example.org", { all }, (_error, ...found) =>
          resolve(found),
        ),
      );
    expect(await ask(false)).toEqual(["93.184.216.34", 4]);
    expect(await ask(true)).toEqual([
      [{ address: "93.184.216.34", family: 4 }],
    ]);
  });
});
