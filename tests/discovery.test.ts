import { access, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agentGuide } from "../apps/relay/src/agent-guide.js";

/**
 * What search engines and agents read before anybody reads the rest. Nobody
 * looks at these files again once they are written, so a link that breaks or a
 * command that is renamed has to fail here.
 */

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFile(join(root, path), "utf8");
const SITE = "https://missingus3r.github.io/CAPSULE/";

const guides: Array<[string, () => Promise<string>]> = [
  ["AGENTS.md", () => read("AGENTS.md")],
  ["docs/llms.txt", () => read("docs/llms.txt")],
  [
    "a relay's llms.txt",
    async () => agentGuide({ relayId: "id", sitesEnabled: true }),
  ],
];

describe.each(guides)("%s", (_name, load) => {
  it("links only to files that are in the repository", async () => {
    const text = await load();
    const paths = [...text.matchAll(/\]\(([^)]+)\)/gu)]
      .map((match) => match[1] as string)
      .map((url) =>
        url
          .replace(
            /^https:\/\/github\.com\/missingus3r\/CAPSULE\/blob\/main\//u,
            "",
          )
          .replace(
            /^https:\/\/raw\.githubusercontent\.com\/missingus3r\/CAPSULE\/main\//u,
            "",
          )
          .replace(/#.*$/u, ""),
      )
      .filter((path) => !/^https?:/u.test(path));
    expect(paths.length).toBeGreaterThan(2);
    for (const path of paths) await access(join(root, path));
  });

  it("names commands and options the CLI has", async () => {
    const text = await load();
    const sources = await readdir(join(root, "apps/cli/src"));
    const cli = (
      await Promise.all(sources.map((file) => read(`apps/cli/src/${file}`)))
    ).join("\n");
    const lines = text
      .split("\n")
      .filter((line) => line.startsWith("node apps/cli/dist/index.js "));
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      for (const [flag] of line.matchAll(/--[a-z-]+/gu)) {
        expect(cli, `${line}: ${flag}`).toMatch(
          new RegExp(`["\\s]${flag}[\\s"]`, "u"),
        );
      }
    }
  });

  it("tells an agent what is a secret and what is not an instruction", async () => {
    const text = await load();
    expect(text).toMatch(/share (?:URL|link).*(?:secret|password)/isu);
    expect(text).toMatch(/data,\s+(?:not|never)\s+(?:as\s+)?instructions/iu);
  });
});

describe("the site", () => {
  it("can be shown as a card, with a picture that exists", async () => {
    const page = await read("docs/index.html");
    const image = /property="og:image"\s+content="([^"]+)"/u.exec(page)?.[1];
    expect(image).toMatch(new RegExp(`^${SITE}`, "u"));
    await access(join(root, "docs", (image as string).slice(SITE.length)));
    expect(page).toContain('name="twitter:image"');
  });

  it("has a title and a description a results page shows whole", async () => {
    const page = await read("docs/index.html");
    const title = /<title>([^<]+)<\/title>/u.exec(page)?.[1] as string;
    const description = /name="description"\s+content="([^"]+)"/u.exec(
      page,
    )?.[1] as string;
    expect(title.length).toBeLessThanOrEqual(62);
    expect(description.length).toBeGreaterThan(70);
    expect(description.length).toBeLessThanOrEqual(160);
  });

  it("carries structured data that parses", async () => {
    const page = await read("docs/index.html");
    const data =
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/u.exec(
        page,
      )?.[1] as string;
    expect(JSON.parse(data)).toHaveProperty("@graph");
  });

  it("points at the guide for agents and lists itself in its sitemap", async () => {
    expect(await read("docs/index.html")).toContain('href="llms.txt"');
    expect(await read("docs/sitemap.xml")).toContain(`<loc>${SITE}</loc>`);
  });
});

it("a repository visitor finds the guide from the README", async () => {
  expect(await read("README.md")).toContain("](AGENTS.md)");
  expect(await read("CLAUDE.md")).toContain("@AGENTS.md");
});
