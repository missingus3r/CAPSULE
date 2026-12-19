/**
 * The release this code belongs to. What a relay announces, what the CLI
 * prints and what the page shows all read it from here, and
 * `tests/version.test.ts` keeps it equal to every `package.json`.
 *
 * Not to be confused with `CAPSULE_PROTOCOL_VERSION`, which is the format on
 * the wire and changes far less often.
 */
export const CAPSULE_VERSION = "1.6.1";

/** Where the source is, for whatever tells somebody what they are running. */
export const CAPSULE_REPOSITORY = "https://github.com/missingus3r/CAPSULE";
