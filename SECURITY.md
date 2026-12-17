# Security policy

CAPSULE has a frozen protocol, published test vectors and two internal security
reviews. It has **not** received an independent audit. When one happens, its
scope, method, date and remediation status will be published here.

Fixes go into the newest version. There are no older branches to update, so a
relay that is behind is a relay to update.

## Reporting a vulnerability

Do not place exploitable details in a public issue. Use
[**Report a vulnerability**](https://github.com/missingus3r/CAPSULE/security/advisories/new),
which only the maintainer can read, and include:

- affected component and version;
- reproduction steps or a minimal proof of concept;
- expected and observed behavior;
- likely impact;
- any suggested mitigation.

Please try it against a relay of your own, which takes a minute to start, and not
against the public one: other people's capsules are on it.

This is a small project with no promised response time. Once there is a fix it is
released with an advisory saying what was possible, since when, and who found
it, if they want to be named.

## Checking a download

Releases since 1.6 are signed by the workflow that builds them:

```bash
gh attestation verify <file> --repo missingus3r/CAPSULE
```

A file that fails this did not come from here, whatever page it was on.

## In scope

- capsule confidentiality or authentication failures;
- nonce or key reuse, in any code path including resumed uploads;
- unauthorized read, write or deletion;
- path traversal or storage escape in the relay;
- addresses that reach a relay operator's own network, or a client's, through
  the peer directory or discovery;
- forged, replayed or unverifiable relay announcements;
- reconstruction of a capsule from fewer than `k` shards;
- recovery blobs or shares that reveal something below their threshold;
- bypasses of size, TTL, quota or rate limits;
- capability leakage through logs, URLs, tickets or browser requests;
- metadata that survives scrubbing without being reported as remaining;
- cross-site scripting or unsafe filename handling;
- denial-of-service issues with a practical bounded reproduction.

## Explicit non-guarantees

- sender or receiver network anonymity in the web application;
- protection of transfer timing or volume;
- resistance to a global traffic observer;
- protection of a compromised endpoint;
- recall of plaintext already downloaded by a recipient;
- relay availability, or the availability of `k` of `n` relays;
- protection when the share URL is disclosed;
- removal of metadata from formats reported as unsupported, or from a PDF that is
  compressed, encrypted or signed where its author is kept;
- removal of what is part of the picture or the sound: colour profiles, encoder
  marks, sensor noise, watermarks;
- safe operation over untrusted plain HTTP outside local development.

## Known residual risks

These are tracked, not hidden. The reasoning for each is in
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) §13.4.

- Whoever steals a relay's mix keys can open its layer of the last two days.
- A PDF `/Info` dictionary may live inside a compressed object stream and is
  reported, not removed.
- Proof of work and per-operator caps raise the cost of a Sybil attack on the
  relay directory; they do not prevent one.
- Recovery blobs made before 1.5 use PBKDF2, which protects a passphrase less well
  than Argon2id against an attacker with GPUs.
