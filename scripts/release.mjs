#!/usr/bin/env node
/**
 * Produces the artefacts a release needs to be verifiable by someone who does
 * not trust the machine that built it:
 *
 * - `SHA256SUMS`, so a downloaded file can be checked against the announcement;
 * - `sbom.cdx.json`, a CycloneDX bill of materials naming every dependency and
 *   the integrity hash the lockfile pinned it to.
 *
 * It deliberately does not sign anything. The published files are signed by
 * the release workflow, with an identity GitHub gives to that run, so there is
 * no key to keep or to lose. What this is for is checking them: run it at the
 * same tag, on any system, and the sums have to be the same.
 *
 * Run with: npm run release
 */

import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = join(root, "release");

const ARTEFACTS = [
  "apps/cli/dist",
  "apps/relay/dist",
  "apps/web/dist",
  "apps/extension/dist",
  "packages/protocol/dist",
  "packages/protocol/vectors",
  "packages/sdk/dist",
  "packages/mixnet/dist",
  "packages/lan/dist",
];

async function* walk(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

async function checksums() {
  const lines = [];
  for (const artefact of ARTEFACTS) {
    const directory = join(root, artefact);
    try {
      await stat(directory);
    } catch {
      throw new Error(`Missing build output: ${artefact}. Run npm run build.`);
    }
    for await (const path of walk(directory)) {
      const digest = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
      lines.push(`${digest}  ${relative(root, path).replaceAll("\\", "/")}`);
    }
  }
  // Not `localeCompare`, which sorts by the language of the machine.
  const pathOf = (line) => line.slice(66);
  lines.sort((left, right) => (pathOf(left) < pathOf(right) ? -1 : 1));
  return lines;
}

function integrityToHash(integrity) {
  if (typeof integrity !== "string") return undefined;
  const [algorithm, value] = integrity.split("-");
  const alg = { sha512: "SHA-512", sha256: "SHA-256", sha1: "SHA-1" }[
    algorithm
  ];
  if (!alg || !value) return undefined;
  return { alg, content: Buffer.from(value, "base64").toString("hex") };
}

async function buildSbom(version) {
  const lock = JSON.parse(
    await readFile(join(root, "package-lock.json"), "utf8"),
  );
  const components = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === "" || !entry.version) continue;
    const name = entry.name ?? path.split("node_modules/").pop();
    if (!name) continue;
    const hash = integrityToHash(entry.integrity);
    components.push({
      type: "library",
      "bom-ref": `pkg:npm/${name}@${entry.version}`,
      name,
      version: entry.version,
      purl: `pkg:npm/${name}@${entry.version}`,
      scope: entry.dev ? "excluded" : "required",
      ...(entry.license
        ? { licenses: [{ license: { id: entry.license } }] }
        : {}),
      ...(hash ? { hashes: [hash] } : {}),
    });
  }
  components.sort((left, right) => (left.purl < right.purl ? -1 : 1));

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      // No timestamp: a reproducible build should produce an identical file.
      component: {
        type: "application",
        name: "capsule",
        version,
        description:
          "Private, temporary and resilient encrypted capsule transport.",
      },
      tools: [{ name: "capsule-release", version }],
    },
    components,
  };
}

const { version } = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
);

await rm(outputDirectory, { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });

const sums = await checksums();
await writeFile(join(outputDirectory, "SHA256SUMS"), `${sums.join("\n")}\n`);

const sbom = await buildSbom(version);
await writeFile(
  join(outputDirectory, "sbom.cdx.json"),
  `${JSON.stringify(sbom, null, 2)}\n`,
);

console.log(`CAPSULE ${version}`);
console.log(`  release/SHA256SUMS   ${sums.length} files`);
console.log(`  release/sbom.cdx.json  ${sbom.components.length} components`);
console.log("");
console.log("Compare with the sums published for this version:");
console.log(
  `  gh release download v${version} --repo missingus3r/CAPSULE --pattern SHA256SUMS --output - | diff - release/SHA256SUMS`,
);
