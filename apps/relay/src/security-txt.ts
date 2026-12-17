import { CAPSULE_REPOSITORY } from "@capsule/protocol";

/**
 * `/.well-known/security.txt` (RFC 9116): who to tell about a problem.
 *
 * Without an operator's address the contact is the project's private report
 * form. That is the right place for a fault in the software, which is most of
 * what somebody looking at a relay will find, and the file says so.
 */

const PROJECT_CONTACT = `${CAPSULE_REPOSITORY}/security/advisories/new`;

/**
 * The file has to expire, so nobody trusts an abandoned one. It is written
 * when it is asked for: a relay that still answers is one still being run.
 */
const VALID_FOR_MS = 30 * 24 * 60 * 60_000;

export function parseSecurityContacts(value: string | undefined): string[] {
  const contacts = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const contact of contacts) {
    if (!/^(?:mailto:|https:\/\/|tel:)[\x21-\x7e]+$/u.test(contact)) {
      throw new Error(
        "CAPSULE_SECURITY_CONTACT must list mailto:, https:// or tel: addresses, separated by commas",
      );
    }
  }
  return contacts;
}

export function securityTxt(
  contacts: readonly string[] = [],
  now = Date.now(),
): string {
  // Whole days: the file has no reason to show this machine's clock.
  const day = 24 * 60 * 60_000;
  const expires = new Date(Math.floor((now + VALID_FOR_MS) / day) * day);
  return [
    contacts.length > 0
      ? "# The operator of this CAPSULE relay."
      : "# The CAPSULE project. The operator of this relay left no address.",
    ...(contacts.length > 0 ? contacts : [PROJECT_CONTACT]).map(
      (contact) => `Contact: ${contact}`,
    ),
    ...(contacts.length > 0
      ? [`# For a fault in the software itself: ${PROJECT_CONTACT}`]
      : []),
    `Expires: ${expires.toISOString()}`,
    `Policy: ${CAPSULE_REPOSITORY}/blob/main/SECURITY.md`,
    "",
  ].join("\n");
}
