import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CAPSULE_VERSION } from "../packages/protocol/src/index.js";

const root = resolve(import.meta.dirname, "..");
const json = async (path: string) =>
  JSON.parse(await readFile(join(root, path), "utf8")) as {
    version: string;
    dependencies?: Record<string, string>;
  };

/**
 * One number, in one place. A relay announces it, the CLI prints it, the page
 * shows it, and somebody deciding whether to update has to be able to trust
 * that they are the same one.
 */
describe("the version", () => {
  it("is the same in every package", async () => {
    const manifests = ["package.json", "apps/extension/public/manifest.json"];
    for (const group of ["apps", "packages"]) {
      for (const name of await readdir(join(root, group))) {
        manifests.push(`${group}/${name}/package.json`);
      }
    }
    for (const path of manifests) {
      const manifest = await json(path);
      expect(manifest.version, path).toBe(CAPSULE_VERSION);
      for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
        if (name.startsWith("@capsule/")) {
          expect(range, `${path}: ${name}`).toBe(CAPSULE_VERSION);
        }
      }
    }
  });

  it("is what the CLI prints", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      join(root, "apps/cli/dist/index.js"),
      "--version",
    ]);
    expect(stdout.trim()).toBe(CAPSULE_VERSION);
  });

  it("has an entry in the changelog and is the one the site shows", async () => {
    const changelog = await readFile(join(root, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain(`## [${CAPSULE_VERSION}]`);
    const page = await readFile(join(root, "docs/index.html"), "utf8");
    expect(page).toContain(`"softwareVersion": "${CAPSULE_VERSION}"`);
  });
});
