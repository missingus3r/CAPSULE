import { argon2idAsync } from "@noble/hashes/argon2.js";
import {
  asArrayBuffer,
  fromBase64Url,
  getCrypto,
  randomBytes,
  toBase64Url,
} from "./bytes.js";

/**
 * Passphrase-protected recovery blobs.
 *
 * A capsule without expiry can only be withdrawn with its owner capability, so
 * losing that string loses control of the capsule for good. This wraps a
 * capability under a passphrase so it can be written down, mailed to oneself
 * or stored in a password manager without handing anyone the capability
 * itself.
 *
 * Recovery is always an extra path to the secret. It is opt-in, it never
 * involves the relay, and the relay operator gains nothing from it.
 *
 * The key derivation is Argon2id, which makes every guess cost memory and so
 * takes away most of what a GPU gains over a laptop. Web Crypto does not have
 * it, so it comes from the same audited library as the mix packets. Blobs made
 * before 1.5 used PBKDF2-HMAC-SHA-256 and still open. Either way, a short
 * passphrase is a short passphrase.
 */

export const RECOVERY_PREFIX = "capsule-recovery:";
export const RECOVERY_FORMAT_VERSION = 1;
/** OWASP's 2023 floor for PBKDF2-HMAC-SHA-256. */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MINIMUM_PBKDF2_ITERATIONS = 100_000;
const MAXIMUM_PBKDF2_ITERATIONS = 10_000_000;
/**
 * 64 MiB and three passes, the second recommendation of RFC 9106 with one lane
 * instead of four, because there are no threads to fill them here. Around a
 * second on a laptop, which somebody guessing pays every time.
 */
export const DEFAULT_ARGON2_MEMORY_KIB = 64 * 1024;
export const DEFAULT_ARGON2_ITERATIONS = 3;
/** OWASP's floor for Argon2id: 19 MiB and two passes. */
const MINIMUM_ARGON2_MEMORY_KIB = 19 * 1024;
const MINIMUM_ARGON2_ITERATIONS = 2;
/** Above these, opening a blob is an attack on whoever opens it. */
const MAXIMUM_ARGON2_MEMORY_KIB = 256 * 1024;
const MAXIMUM_ARGON2_ITERATIONS = 10;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;

export type RecoveryKdf = "argon2id" | "pbkdf2-sha256";

export interface RecoveryBlob {
  version: typeof RECOVERY_FORMAT_VERSION;
  kdf: RecoveryKdf;
  iterations: number;
  /** Argon2id only. */
  memoryKiB?: number;
  salt: string;
  nonce: string;
  ciphertext: string;
  /** Free-form label so a person can tell two blobs apart. Not secret. */
  label?: string;
}

function additionalData(blob: Omit<RecoveryBlob, "ciphertext">): Uint8Array {
  // Binding the parameters means an attacker cannot quietly downgrade the
  // cost of a stored blob and have it still decrypt.
  const cost =
    blob.kdf === "argon2id"
      ? `${blob.memoryKiB}/${blob.iterations}`
      : `${blob.iterations}`;
  return new TextEncoder().encode(
    `CAPSULE/recovery/v${blob.version}/${blob.kdf}/${cost}/${blob.salt}`,
  );
}

function passphraseBytes(passphrase: string): Uint8Array {
  return new TextEncoder().encode(passphrase.normalize("NFKC"));
}

/** Argon2id, version 0x13, one lane, 32 bytes out. */
export function argon2idKey(
  passphrase: string,
  salt: Uint8Array,
  cost: { memoryKiB: number; iterations: number },
): Promise<Uint8Array> {
  return argon2idAsync(passphraseBytes(passphrase), salt, {
    m: cost.memoryKiB,
    t: cost.iterations,
    p: 1,
    dkLen: 32,
  });
}

async function deriveKey(
  passphrase: string,
  header: Pick<RecoveryBlob, "kdf" | "iterations" | "memoryKiB" | "salt">,
): Promise<CryptoKey> {
  const { subtle } = getCrypto();
  const salt = fromBase64Url(header.salt);
  if (header.kdf === "argon2id") {
    const key = await argon2idKey(passphrase, salt, {
      memoryKiB: header.memoryKiB ?? 0,
      iterations: header.iterations,
    });
    return subtle.importKey("raw", asArrayBuffer(key), "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  }
  const material = await subtle.importKey(
    "raw",
    asArrayBuffer(passphraseBytes(passphrase)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: asArrayBuffer(salt),
      iterations: header.iterations,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const within = (value: unknown, minimum: number, maximum: number): boolean =>
  Number.isSafeInteger(value) &&
  (value as number) >= minimum &&
  (value as number) <= maximum;

function hasAcceptableCost(blob: Partial<RecoveryBlob>): boolean {
  if (blob.kdf === "argon2id") {
    return (
      within(
        blob.memoryKiB,
        MINIMUM_ARGON2_MEMORY_KIB,
        MAXIMUM_ARGON2_MEMORY_KIB,
      ) &&
      within(
        blob.iterations,
        MINIMUM_ARGON2_ITERATIONS,
        MAXIMUM_ARGON2_ITERATIONS,
      )
    );
  }
  return (
    blob.kdf === "pbkdf2-sha256" &&
    blob.memoryKiB === undefined &&
    within(
      blob.iterations,
      MINIMUM_PBKDF2_ITERATIONS,
      MAXIMUM_PBKDF2_ITERATIONS,
    )
  );
}

export interface WrapRecoveryOptions {
  /** Argon2id unless something has to be opened by a version before 1.5. */
  kdf?: RecoveryKdf;
  iterations?: number;
  memoryKiB?: number;
  label?: string;
}

/** Wraps a secret string under a passphrase. */
export async function wrapWithPassphrase(
  secret: string,
  passphrase: string,
  options: WrapRecoveryOptions = {},
): Promise<string> {
  if (!secret) throw new Error("There is nothing to protect");
  if (passphrase.trim().length < 8) {
    throw new Error("Use a passphrase of at least 8 characters");
  }
  const kdf = options.kdf ?? "argon2id";
  const nonce = randomBytes(NONCE_BYTES);
  const header: Omit<RecoveryBlob, "ciphertext"> = {
    version: RECOVERY_FORMAT_VERSION,
    kdf,
    iterations:
      options.iterations ??
      (kdf === "argon2id"
        ? DEFAULT_ARGON2_ITERATIONS
        : DEFAULT_PBKDF2_ITERATIONS),
    ...(kdf === "argon2id"
      ? { memoryKiB: options.memoryKiB ?? DEFAULT_ARGON2_MEMORY_KIB }
      : {}),
    salt: toBase64Url(randomBytes(SALT_BYTES)),
    nonce: toBase64Url(nonce),
    ...(options.label ? { label: options.label.slice(0, 64) } : {}),
  };
  if (!hasAcceptableCost(header)) {
    throw new Error("The cost of the key derivation is out of range");
  }

  const key = await deriveKey(passphrase, header);
  const ciphertext = await getCrypto().subtle.encrypt(
    {
      name: "AES-GCM",
      iv: asArrayBuffer(nonce),
      additionalData: asArrayBuffer(additionalData(header)),
      tagLength: 128,
    },
    key,
    asArrayBuffer(new TextEncoder().encode(secret)),
  );

  const blob: RecoveryBlob = {
    ...header,
    ciphertext: toBase64Url(new Uint8Array(ciphertext)),
  };
  return `${RECOVERY_PREFIX}${toBase64Url(
    new TextEncoder().encode(JSON.stringify(blob)),
  )}`;
}

export function decodeRecoveryBlob(value: string): RecoveryBlob {
  const trimmed = value.trim();
  if (!trimmed.startsWith(RECOVERY_PREFIX)) {
    throw new Error("Not a CAPSULE recovery blob");
  }
  const parsed: unknown = JSON.parse(
    new TextDecoder().decode(
      fromBase64Url(trimmed.slice(RECOVERY_PREFIX.length)),
    ),
  );
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid CAPSULE recovery blob");
  }
  const blob = parsed as Partial<RecoveryBlob>;
  if (
    blob.version !== RECOVERY_FORMAT_VERSION ||
    !hasAcceptableCost(blob) ||
    typeof blob.salt !== "string" ||
    fromBase64Url(blob.salt).byteLength !== SALT_BYTES ||
    typeof blob.nonce !== "string" ||
    fromBase64Url(blob.nonce).byteLength !== NONCE_BYTES ||
    typeof blob.ciphertext !== "string" ||
    fromBase64Url(blob.ciphertext).byteLength <= 16 ||
    (blob.label !== undefined &&
      (typeof blob.label !== "string" || blob.label.length > 64))
  ) {
    throw new Error("Invalid CAPSULE recovery blob");
  }
  return blob as RecoveryBlob;
}

/** Unwraps a recovery blob. A wrong passphrase fails; it never half-succeeds. */
export async function unwrapWithPassphrase(
  value: string,
  passphrase: string,
): Promise<string> {
  const blob = decodeRecoveryBlob(value);
  const { ciphertext, ...header } = blob;
  const key = await deriveKey(passphrase, header);
  try {
    const plaintext = await getCrypto().subtle.decrypt(
      {
        name: "AES-GCM",
        iv: asArrayBuffer(fromBase64Url(blob.nonce)),
        additionalData: asArrayBuffer(additionalData(header)),
        tagLength: 128,
      },
      key,
      asArrayBuffer(fromBase64Url(ciphertext)),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new Error("The passphrase does not open this recovery blob");
  }
}
