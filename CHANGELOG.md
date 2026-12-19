# Changelog

Every released version of CAPSULE, with what changed and, where it applies,
what stopped being true. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- **An Android app** (`apps/android`): the web app packaged with Capacitor 8,
  laid out for a phone with three tabs, a menu and no scrolling. It asks only
  for the Internet permission. Saving a received file, or the key of a new
  site, writes it straight to Downloads (Android 10 and newer, no permission),
  and falls back to the share sheet. Built with `VITE_APP_SHELL=mobile`; see
  the README. Release builds are signed with a key kept out of the
  repository; the README lists its certificate fingerprint.

### Fixed

- **Sending through mixes failed for anything over about 64 KB in the web app.**
  The web app uploaded chunks larger than one mix message can carry and showed
  "the file or the expiry exceeds this relay's limit". It now uses the mix chunk
  size, as the command line already did, both when sending and when publishing a
  site. `publishSite` accepts `chunkSize`.

### Changed

- **Vitest 5.1.** The tests ran on Vitest 3, whose worker pool, `tinypool`, had
  two critical advisories (GHSA-5gmw-xhrv-c9v3, GHSA-85c8-ppgw-ccpr). Nothing
  of it reached a relay or a client: it only ran the tests. `npm audit` is
  clean again.

## [1.6.1]: 2026-12-19

Two numbers on the realtime page. Nothing changes between relays and clients.

### Added

- **The realtime page counts capsules**: how many the relay holds, and how many
  finished capsules it removed because they expired, with the date that count
  began. Both are counted when the relay starts and then on the hour, so
  nobody watching the page can tell when one upload finished. Beside them, the
  page says what the relay cannot open and what it can see. `/v1/realtime`
  returns `capsules`, `capsulesExpired`, `capsulesExpiredSince` and
  `capsulesCountedAt`.

### Changed

- `@noble/curves` and `@noble/hashes` 2.5.1.

## [1.6.0]: 2026-12-17

The smaller items of the roadmap. Nothing changes between relays and clients:
1.4, 1.5 and 1.6 understand each other.

### Security

- **Pictures kept a second picture nobody mentioned.** Many phones append a
  preview, a depth map or a video after the end of a JPEG, often with its own
  position in it. `--scrub` copied what followed the end of a JPEG, a PNG or a
  GIF as it was and did not say so. It is now removed.
- **Videos kept the date they were filmed.** MP4 and MOV lose it now. A track
  with data recorded next to the video, which is where an action camera or a
  phone can keep its position, is reported by name because it cannot be removed
  safely.

### Added

- **`--scrub` understands TIFF, HEIF and AVIF, and audio**: MP3, AAC, FLAC, Ogg
  (Opus, Vorbis, Theora, Speex), WAV and AIFF. The picture and the sound do not
  change. Raw photographs are left alone and reported, because the camera data in
  them is what develops them.
- **Reading only**, in the extension's settings: no site runs scripts, and none
  can be allowed to while it is on.
- **Metrics for operators**, off by default (`CAPSULE_METRICS_PORT`). They are
  served to the relay's own machine only, hold no identifier, name or address,
  and count what people do in whole hours, so a number going up does not mark
  the moment somebody read something.
- **`/.well-known/security.txt`** on every relay, with the operator's address
  from `CAPSULE_SECURITY_CONTACT`, or the project's private form without one.
- **A guide for agents**, in [AGENTS.md](AGENTS.md), on the site and on every
  relay at `/llms.txt`: how to use CAPSULE, what is a secret and what to ask a
  person before sending anything. A relay also has a `robots.txt` that keeps
  crawlers out of its API. A bridge has neither.
- **A link to download Tor** wherever the app and the documents recommend it.
- **Signed releases.** A version is built by GitHub from its tag, signed without
  a key that could be stolen, and published with its sums.
  [RUN_A_RELAY.md](docs/RUN_A_RELAY.md) §2 says how to check one.

### Changed

- **A cleaned photograph keeps the right way up.** Removing the EXIF of a JPEG, a
  WebP or a PNG also removed the note that says how to turn it, so pictures taken
  upright arrived lying down. That one note stays.
- **A cleaned JPEG keeps its colours.** The marker that says how they are stored
  was removed with the metadata, and some pictures came out in the wrong ones.
- **The extension no longer says a relay cannot read a site.** It cannot forge
  one. Sites are public, and the relay that holds one can open it like anybody.
- **The page shows up properly when it is searched for or shared**, with a shorter
  title and description, and a picture.
- **The same sources give the same files on Windows and on Linux.** Line endings
  differed, and the list of sums was sorted by the language of the machine. Every
  change is now built on both and compared.

## [1.5.0]: 2026-12-17

What the roadmap listed and could be closed by writing code. Relays and clients
of 1.4 and 1.5 understand each other.

### Security

- **Mix keys expire.** A relay had one key for life, so whoever stole it could
  open its layer of everything recorded before. It now uses a key for a day,
  keeps it one more to open what was on its way, and destroys it
  (`CAPSULE_MIX_KEY_LIFETIME_MS`). The next one is announced a day ahead as
  `mixNextPublicKey`. The permanent key an older version left in `identity.json`
  becomes the first to expire; the relay's name does not change.
- **A recorded mix packet is refused for as long as it can be opened**, not for
  an hour. After that its key no longer exists.
- **A client enters the mix network through one relay, not through all of
  them.** The first relay on a path sees an address, and choosing it again for
  every request showed that address to nearly all of them within one file.
  [MIXNET.md](docs/MIXNET.md) §3.6 has the numbers and what this costs.
- **A name cannot change its address between the check and the connection.** A
  relay now checks the address it is connecting to, which closes the DNS
  rebinding window in the code rather than leaving it to each operator's
  firewall.
- **Passphrases are stretched with Argon2id**, 64 MiB and three passes, instead
  of PBKDF2. Recovery blobs made by older versions still open; **older versions
  do not open the new ones**.

### Changed

- **Cover traffic leaves at random intervals.** At a fixed one, whatever was off
  the beat was real. `CAPSULE_MIX_COVER_INTERVAL_MS` is now the average.
- **PDF author, program and dates are blanked** by `--scrub`, where before they
  were only reported. What is compressed or encrypted is still reported. A
  signed PDF is left alone and reported, because any change breaks the
  signature.

### Added

- Tests run on every change, on Node 22 and 26, and the parsers get new random
  input every night.

## [1.4.0]: 2026-12-17

### Security

From a review of the whole system. Anybody running a relay should update.

- **A relay could be made to read its operator's network.** Addresses chosen by
  other people were checked before being dialled, and then a redirect from that
  address was followed without being checked. A site record was enough to have a
  relay fetch an internal page and hand it back. No request a relay makes
  follows a redirect any more.
- **Space without expiry could be taken without uploading anything.** It is
  reserved when a capsule is created, and a reservation never finished was kept
  for good; asking through the mix network skipped the per-sender limit; and
  requests arriving together were each promised the same last bytes. A
  reservation is now dropped an hour after its last chunk
  (`CAPSULE_UNFINISHED_TTL_MS`), everybody arriving through the mix shares one
  sender's allowance, and the space is taken in the same step that checks it.
- **Mailboxes nobody read could fill a relay's memory.** There was no total, and
  expired messages were only removed when somebody polled. There is now a total
  (`CAPSULE_MIX_MAX_MAILBOX_MESSAGES`, 1,024 of 64 KiB), the oldest message
  makes room for a new one, and expired ones go by the clock.
- **A relay could fill the disk of the machine it runs on.** It now stops taking
  bytes when less than `CAPSULE_MIN_FREE_BYTES` (512 MB) is free.
- **A recorded mix packet worked again after a restart.** The record of packets
  already seen was only in memory. It is now kept in `mix-seen.log`, with times
  rounded so the file does not say when each packet went by.

### Changed

- **Sizes are padded by default.** A relay saw the exact size of every file
  unless its sender asked for padding, which also told apart those who asked.
  Uploads now go out at a size class; `--no-pad` in the CLI and
  `padding: false` in the SDK turn it off. A file that only fits a relay's limit
  without padding is sent without it, and the report says so.
- **The app and the documents say how to be anonymous**, instead of only saying
  that CAPSULE does not make you so: through Tor, through a VPN that keeps no
  logs, or from a public network for a short time, with what each one leaves
  exposed.
- **The relay's `/realtime` page says which relay it is**: its name, its full
  identifier, the version it runs and a link to the source. The genesis relay
  is marked by its identifier rather than by the name it gives itself. The
  page carries the CAPSULE mark as its icon.
- **The app shows its version**, at the foot of the page. What a relay
  announces, what the CLI prints and what the app shows come from one place.
- **The request log names the route, not the path.** A path names the capsule,
  the site or the mailbox somebody asked for.
- **A relay behind a reverse proxy can tell its senders apart.** Without
  `CAPSULE_TRUST_PROXY` everybody arrives from the proxy's address and shares
  one rate limit and one quota.
- **The number of hops reported is the real one.** The way back leaves out both
  the destination and the mailbox, so it is shorter than the way there in a
  small network; the figure shown was the longer of the two.

### Fixed

- **The relay holding a mailbox could also be the way in**, and so see the same
  address ask and receive. It is now never the entry when there is another.
- **Accents and emoji changed the length of an encrypted manifest**, because the
  padding counted letters instead of bytes.
- Paths, delays and the choice of relays are drawn from the system's
  cryptographic generator instead of `Math.random`.
- **A relay kept answering for names with no site behind them.** A record
  outlives the capsule it points at, so once a site expired or was deleted its
  name still resolved, to nothing, and was still handed to every peer that
  asked. The genesis relay was listing three such names and its own index was
  asking for them every fifteen minutes. A relay now forgets a version of a
  name when every relay the record names answers that the capsule does not
  exist, three gossip rounds in a row over at least two gossip intervals, and
  it holds no copy itself. Only a
  relay's own "not found" counts: one that is down, slow or misrouted leaves
  the record alone, so an outage cannot cost anybody a name. The forgotten
  version is declined if a peer gossips it back, and a newer one from the
  publisher brings the name back.
- **`.capsule` addresses did not open at all.** The extension declared no host
  permission, and a `declarativeNetRequest` **redirect** rule, unlike `block`,
  only applies where the extension holds host access to the address being
  redirected. Chrome accepted the rule and ignored it, so every `.capsule`
  address fell through to DNS and failed like the extension was not installed.
  It now declares `*://*.capsule/*`, which matches nothing that resolves on the
  open web, and says so in the service worker log if it is ever taken away.
- **Turning scripts on for a site did nothing.** The page was handed to the
  frame through `srcdoc`, and a `srcdoc` document inherits the
  Content-Security-Policy of the page embedding it: `script-src 'self'` for an
  extension page. The policy the viewer injects can only add restrictions to an
  inherited one, never lift one, so a site's own scripts were blocked whatever
  the visitor chose, with the violation reported against a policy the visitor
  never set. With scripts on the page now goes into a frame declared under
  `sandbox` in the manifest, which Chrome gives its own policy and an opaque
  origin with no extension API in it. `connect-src 'none'` still applies on top,
  so a site with scripts allowed can compute anything and still cannot send it
  anywhere: checked in a browser rather than assumed.
- **A relay forgot every `.capsule` name when it restarted.** Records were held
  in memory only, while the capsules they point at were on disk, so a restart
  emptied a relay's half of the name space, including names its own operator had
  published minutes earlier. They are now kept in `sites.json` in the data
  directory and re-verified on load: the name is re-derived from the key, the
  signature checked and the age limit applied, so a file edited on disk can no
  more insert a record than a lying peer can. An unreadable file is logged and
  the relay starts empty rather than refusing to start.

- **A site with scripts allowed could still navigate the tab.** The frame
  carried `allow-top-navigation-by-user-activation`, which is what a
  scripts-off page uses to follow a link and is safe there because nothing can
  run to abuse it. Once scripts actually ran, it became the way out: a
  navigation is not a request subject to CSP, so a script could put whatever it
  had computed into a URL and take the visitor there on any click. The frame no
  longer has that reach. Links are passed up to the viewer, which honours a page
  of the site on screen and turns everything else, including an address a
  script invented, into the confirmation naming where it goes.

### Added

- **A relay's peaks survive a restart, and an operator can keep a history.**
  The peaks on `/realtime` and the date counting began went back to zero every
  time the process restarted, so "peak" meant "since the last deploy". They
  are now kept in `presence.json` in the data directory: three numbers and
  nothing about anybody. A peak is also noticed when it happens rather than
  only when somebody is looking at the page. The relay still keeps no series
  of its own; `infra/stats/` has a script and a systemd timer for an operator
  who wants one, recording the same counts the page shows every five minutes.

- **A relay can share a host with another site.** A relay address was an
  origin and nothing else, so a relay needed a hostname to itself. It may now
  carry the path it is mounted under, `https://host.example/relay`, and that
  path is part of the address wherever one is written: seeds, `CAPSULE_PEERS`,
  `CAPSULE_PUBLIC_URL`, `--relay`, `VITE_RELAY_URL` and share capabilities.
  Only plain path segments are accepted, in the one spelling the URL parser
  leaves alone, so two spellings of an address never compare different and the
  checks that keep a peer from pointing into a private network read the same
  host as before. A client older than this refuses such an address.

  The genesis relay moves to `https://68.211.136.69.sslip.io/relay`, because
  that host also serves another site. Same key, same pin. The bare origin still
  answers, so capsules and seeds that name it keep working.

- **Relays carry the sites they gossip, instead of only pointing at them.** A
  relay that accepts a `.capsule` record now fetches the capsule behind it and
  stores it under the same `capsuleId` and read token, so it answers for that
  content exactly as the origin does. Clients pass the relays they already know
  (`relayUrls` on `fetchSiteBytes`, the CLI's `--seed` pool, the extension's
  relay list) and those are tried after the ones named in the capability.

  This closes a gap between what the design claimed and what it did. Gossip
  spread records and nothing else, so every relay knew the _name_ of a page
  whose bytes sat on the one machine its publisher uploaded to: the pointer was
  the part nobody could withdraw and the site was the part one power cut
  removed. The identifiers are what makes the fix work — a capability is signed
  and cannot be amended, so a copy is only reachable if it answers to the
  identifier the record already names.

  Bounded rather than unlimited, because an operator has to be able to live
  with the default: `CAPSULE_MAX_REPLICA_BYTES` (256 MB) caps the total, each
  copy is a `CAPSULE_REPLICA_TTL_SECONDS` lease (7 days) renewed only while the
  record is still gossiped, superseded versions are released, and
  `CAPSULE_SITE_REPLICATION=false` turns it off. Capsules shared as a link are
  never replicated — their key and read token live in a URL fragment no relay
  ever sees — and neither are sharded capsules, where each relay holds a shard
  rather than a copy.

- **An operator denylist**, `CAPSULE_DENYLIST_FILE` (`data/denylist.json` by
  default): capsule identifiers and `.capsule` names a relay will not serve.
  An entry is refused at the door, dropped from the gossiped directory, and
  removed from the disk, and the file is re-read while the relay runs so it
  takes effect without a restart. A denied capsule answers with the same `404`
  as an identifier that was never there.

  The documentation promised this — "delete by `capsuleId` when you receive a
  well-founded complaint", "the operator's ability to withdraw an identified
  capsule" — and the code had no such thing: `DELETE /v1/capsules/:id` needs
  the owner's token, and a record deleted from `sites.json` came back on the
  next gossip round. The only working answer to a complaint was stopping the
  relay, which drops everyone else's capsules to deal with one.

  It is per-operator and shared with nobody. No relay can add to another's
  list, nothing signs it, no endpoint writes to it, and what one relay drops
  stays reachable at every relay that kept it. That is an exit policy, not a
  blocklist.

- `examples/site/`, a small `.capsule` site to publish against a local relay.
  Three of its checks are deliberate: an external image the viewer must drop, an
  inline script it must not run, and an outbound link it must ask about first.
- **An index running in production, and the link to it in the app.**
  `nubiyua5tkgc54mklml3xr4piafhgtqcvdy6gjscxddu7pepv3iyqiyb.capsule`
  is published by the genesis operator and rebuilt daily by a systemd timer,
  with a seven-day TTL so one failed run is not an index that vanishes. The web
  app links to it beside send, receive and publish, saying that opening it
  needs the extension. Hardcoding this name is safe in a way a relay address is
  not: a `.capsule` name is a public key and its record is signed, so it can be
  seized from nobody: there is nothing extra to pin.
- **The relay's root redirects to the project page** instead of answering 404.
  It is an exact-match location: everything under `/v1` still reaches the
  relay, which was checked rather than assumed.
- **A genesis relay, pinned.**
  `https://68.211.136.69.sslip.io#W0rKZRPcxcCWT4So5LorArlH4O3slgXiUxs4EWx4n2M`
  ships as the default seed, so a fresh checkout reaches the network without
  also running a relay. The hostname is the address `68.211.136.69` spelled so
  a certificate can exist for it: Let's Encrypt does not sign bare IPs through
  the ordinary flow, and `<ip>.sslip.io` resolves to that IP and nothing else.
  The pin is the point: the relay signs a challenge the client just generated,
  so seizing the name, the certificate or the host is not enough to stand in
  for it. Verified against the running relay, not only in tests.

  It is one relay run by one person, which is not a network: it sees the
  address, the timing and the size of everything sent through it, and a mix
  path across relays a single party operates protects nobody. The README and
  the showcase page say so where they name it.

- **A pinned seed now has to prove itself, and the check it replaces was
  decorative.** `fetchRelayInfo` compared the `relayId` a relay sent back
  against the pinned one, but `relayId` and `publicKey` are both public, so
  anyone who fetched a relay's `/v1/info` once could serve those values and
  pass. A pinned lookup sends a fresh challenge and requires an Ed25519
  signature over it, and derives `relayId` from the key rather than reading it,
  so an identifier cannot be claimed for a key the relay does not hold. A
  relay too old to answer a challenge is **refused when pinned** rather than
  believed. Unpinned discovery is unchanged, and the query parameter is
  optional, so nothing else moved. Specified in
  [docs/PROTOCOL.md](docs/PROTOCOL.md) §`GET /v1/info`; the attack is in
  `tests/seeds.test.ts`, written from the impostor's side.
- **One place to put the seeds a fresh install starts from.**
  `DEFAULT_SEEDS` in `@capsule/protocol`, shared by the CLI, the web app and
  the extension, in `url#relayId` form. It **ships empty**: a seed that arrives
  with the software is the address every new install believes before anything
  else, and an unpinned one would hand whoever controls it the opening view of
  the network for everybody. The web app also remembers the relays it reached
  and tries them, pinned to what they announced, before falling back to a seed:
  a default should be how a browser finds the network once, not a party it
  depends on for good.
- **`capsule index`, a directory of sites that asked to be listed.** It reads
  every name the reachable relays admit to holding, downloads each bundle,
  keeps the ones whose `capsule.json` opts in, and publishes the result as a
  `.capsule` site of its own. Three things it does deliberately: **a site that
  says nothing is treated as one that said no**, since a relay listing a name
  is not its author asking to be catalogued; the page is a snapshot rather
  than a live search, because a `.capsule` page cannot query anything; and
  every site is fetched to find out whether it wanted to be there, because a
  bundle has no partial download. With scripts off the page is a full list,
  and allowing them reveals a filter over the rows already rendered: the
  rebuilder strips every `<script>`, so a page whose data lived in one would
  show nothing. Titles and descriptions come from other people's sites and are
  escaped; `apps/cli/test/indexer.test.ts` covers that boundary.
- **A link to an index in the web app**, beside send, receive and publish,
  saying that opening it needs the extension. Configured with
  `VITE_CAPSULE_INDEX` and hidden when unset.
- **A one-click Hello world in the publish tab.** It goes up for an hour and
  does not ask to be indexed, so trying the feature out leaves nothing behind.
- **A site can be published from the web app.** The **Publish** tab takes a
  folder or a `.zip`, packs and encrypts it in the page, and announces the
  signed record: the same `publishSite` the CLI calls, given its files from a
  `FileList` instead of a directory walk, and routed through the mix network
  like everything else. The zip reader is a hundred lines over
  `DecompressionStream` rather than a dependency inside the page that handles a
  signing key; ZIP64, encrypted entries and unusual compression methods are
  refused by name instead of dropping files silently, and `.DS_Store`,
  `__MACOSX/` and friends are left out with a count shown.
- **`capsule.json`, an opt-in to being indexed.** A switch in the publish form
  writes it into the bundle. Nothing indexes CAPSULE yet; when something does,
  the rule is that **a site which says nothing has not opted in**, because
  publishing openly is not the same as asking to be catalogued. It lives in the
  bundle rather than the record deliberately: the record's signed message is a
  fixed field list, so adding to it would make records existing clients cannot
  verify, and a client that cannot verify a record refuses the site entirely.
  Inside the bundle it is covered by the same signature chain as the pages, and
  no version of anything had to change. Specified in
  [docs/PROTOCOL.md](docs/PROTOCOL.md) §17.3.1.
- **The extension routes `.capsule` reads through the mix network, by
  default.** Opening a site used to tell the relay holding it which address
  asked for which name: the gap [docs/SITES.md](docs/SITES.md) §7 called the
  most important one in this version. Both halves of the read now go over the
  mix: the record lookup through a new operation `8`, and the capsule download
  through the same path. It uses only relays the visitor has already allowed,
  needs at least two of them, and when it cannot lay a path it asks directly
  and says on screen that it did rather than letting the protection be assumed.
  A switch in the settings turns it off.
- **Mix operation `8`, reading a `.capsule` record.** It answers exactly what
  `GET /v1/sites/<name>` answers, including for a name the relay does not hold,
  so the mix path is not a different oracle from the direct one. A relay that
  predates it answers `unsupported operation` and the caller treats that like
  any other relay that did not answer, so no version bump was needed.
- **The web app can route through the mix network.** A switch beside anonymous
  mode sends every request over three hops, so the relay storing the capsule
  never learns who uploaded or fetched it: the thing `--mix` has done in the
  CLI since 1.1. Under the switch it prints what the live network actually
  offers, because a four-node network is not anonymity and should not be sold
  as it. The switch is off when no relay in reach forwards for others, and says
  so rather than failing at upload.

### Changed

- **Running a relay is explained for somebody who has not run one** (#1). The
  README has a short version for Linux, macOS and Windows that names the
  genesis relay as the peer instead of a placeholder, and three checks that say
  whether it worked. The operator guide says what happens after a relay
  starts, step by step, and where a new one usually fails: its public address
  has to answer from the other relay's side. The steps on the project page link
  to the instructions behind them, and the README says plainly what exists to
  run: no desktop app, and no Firefox or Safari extension yet.
- **Publishing a site puts it on three relays, not one.** The web app and
  `capsule site publish` now default to two mirrors besides the relay being
  published through; `--mirror 0` opts out. The old default of none was what
  made "a signed pointer to a static site already replicated across relays" an
  aspiration rather than a description.
- **`docs/SITES.md` no longer says a relay cannot read a site.** It can: the
  record carries the capability and the capability carries the key, which is
  what lets a name resolve at any relay without a registry. That was always
  true and stated the other way round; the sentence that matters — anything
  private is sent as a capsule, not published as a site — was already there.
  `README.md`, `docs/RUN_A_RELAY.md` and `docs/THREAT_MODEL.md` now say the
  same thing in the places an operator reads before taking a relay online.

- **The mailbox never sits on the relay a request is addressed to.**
  `buildMixNetwork` picked the mailbox provider at random from every relay it
  knew, including the destination. When they were the same relay it learned the
  reply token by answering the request, and saw the address polling for that
  token: enough to put a name and an address back together and undo the point
  of routing at all. The mailbox now moves to another relay whenever the
  destination is the provider and there is anywhere else to put it. Found by
  the integration test written for the extension's path, not by reading.
- **Site keys in the browser are stored as handles, not as bytes.** Creating a
  name downloads its `.capsulekey` before the key is used for anything, and
  what the browser keeps afterwards is the non-extractable `CryptoKey` that
  `loadSiteIdentity` produces, in IndexedDB by structured clone so the flag
  survives. It can sign the next version and cannot be exported by the page or
  by anything else reaching the origin. Publishing from another machine needs
  the backup file, which is the point of handing it over first.
- **Mix routing is on by default in the web app**, not an option to discover.
  The protection worth defaulting to is the one that holds in a small network:
  the relay storing a capsule does not learn who sent it.
- **The mix packet layer runs in a browser.** It was built on `node:crypto`,
  which is the whole reason mix routing was CLI-only: X25519, HKDF, AES-CTR and
  HMAC now come from the audited `@noble` packages, and the byte helpers from
  `@capsule/protocol`, which the browser already had. **Nothing about the wire
  format changed**, every primitive was compared against what `node:crypto`
  produced, a packet built by either version is processed by the other, and
  `packages/mixnet/test/interop.test.ts` pins those bytes so a relay on an older
  version and one on a newer version cannot drift apart. The functions stayed
  synchronous: Web Crypto has no synchronous form and cannot derive a public key
  from a private one, so using it would have turned the packet layer into
  promises for no gain.
- **Capsules without expiry are accepted by default.**
  `CAPSULE_ALLOW_PERSISTENT_CAPSULES` was `false`, so the ordinary relay refused
  an option the apps had already put in front of the sender, and the web app
  showed "no expiry" as unavailable on almost every relay there was. It is now
  `true`, bounded by the quota that was already there: 1 GiB in total and
  128 MiB per sender unless the operator raises it. An operator who does not
  want to hold anything with no end date sets it to `false`, and the apps go
  back to showing the option as unavailable rather than failing at upload.
  Relays already running are unaffected until they restart, and one that set
  the variable explicitly keeps what it set. The reasoning, and the residual
  risk this accepts, are in
  [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) §12.2.
- The publishing examples asked for `--ttl 30d`, which a relay with the default
  seven-day ceiling refuses. They ask for `--ttl 7d`, and the ceiling is named
  where it bites.

## [1.3.0]: 2026-08-30

Three of the four gaps the comparison table called out, and an honest note
about the fourth.

**Before anything else:** a bridge stops a censor enumerating and probing. It
does not stop one who obtains the bridge line, and it does not hide the TLS
fingerprint. An offline capsule works with no network at all, and is not a mesh.
The anonymity set is still small and no commit changes that. See
[docs/CENSORSHIP.md](docs/CENSORSHIP.md), [docs/OFFLINE.md](docs/OFFLINE.md)
and [docs/COMPARISON.md](docs/COMPARISON.md).

### Added

**Bridges: reaching the network when it is blocked**

- A relay started with `CAPSULE_BRIDGE=true` never announces itself, so it
  appears in nobody's peer list. Enumerating the public directory does not find
  it.
- Every route hides behind a secret path prefix derived from the bridge key. A
  scan for `/v1/info` finds nothing.
- Every real request carries a **session-cookie authenticator** over its own
  method and path, so a cookie captured on one request cannot be replayed onto
  another, and a recorded request cannot be replayed at all.
- The cookie's name is derived from the key and chosen from ordinary session
  cookie names, so two bridges do not look alike and there is no single string
  to write a DPI rule for.
- Everything without a valid one, wrong prefix, missing cookie, malformed,
  expired, replayed, or for another path, gets exactly what an unconfigured web
  server gives: a page at `/` and a 404 everywhere else. The operator can point
  `CAPSULE_BRIDGE_DECOY` at a real file.
- `--bridge <line>` in the CLI works everywhere, because it wraps `fetch`
  rather than the relay client: transfers, relay discovery, `.capsule`
  resolution and record announcements all included. It stacks with `--tor`.

**Working with no internet**

- `capsule offline pack` / `open` puts a capsule in one file that travels on a
  memory stick or across an air gap. **Sealed by default**: the file is
  ciphertext and the key goes by another route, so a lost stick is a lost stick.
  `--with-key` puts the key inside and says what that costs.
- `capsule lan` finds a relay over UDP multicast with no DNS, no seed list and
  no uplink. A relay announces itself only with `CAPSULE_LAN=true`, which is off
  by default because a beacon tells the whole network that CAPSULE is running
  here.
- A beacon may only name a plain `http(s)` origin, no path, no credentials, no
  other scheme, because anybody on the network can send one.

**The part of the anonymity set that code can affect**

- **Every encrypted manifest is now padded to a size class.** AES-GCM does not
  hide length, so the manifest used to measure the filename and the note: a
  capsule called `x.txt` and one called `Ana Pereira - passport scan.jpg` were
  visibly different to the relay. It is unconditional on purpose: an anonymity
  feature some senders enable splits everyone into two distinguishable groups.
- `capsule network` reports what the live network can offer: relays reachable,
  apparent operators, mix nodes, mix operators. It also says plainly that the
  anonymity set itself cannot be measured here, because there are no accounts
  and no counters, so there is nobody to count.

### Changed

- **The documentation is in English.** Every file in `docs/` and this changelog.
- **Wire format:** manifests changed length. It is visible on the wire but
  compatible in both directions, readers ignore unknown fields, and the test
  vectors were regenerated. Manifest padding is specified in
  [docs/PROTOCOL.md](docs/PROTOCOL.md) §13.4.
- The showcase page is monochrome, with a capsule mark in the header.
- `npm run build:libs` now builds `@capsule/lan` as well.

### Documentation

- [docs/CENSORSHIP.md](docs/CENSORSHIP.md): what a probe gets, what a bridge
  does not protect against, and how to run one.
- [docs/OFFLINE.md](docs/OFFLINE.md): offline capsules and LAN discovery, and
  why neither is a mesh.
- `PROTOCOL.md` §13.4, §18 and §19; `THREAT_MODEL.md` §16; `RUN_A_RELAY.md`
  §10 and §11; `ROADMAP.md` §16.

### Still unresolved

- **Bridge distribution.** A censor who gets the line has the bridge. Tor has
  spent fifteen years on this; CAPSULE has no answer at all.
- **The TLS fingerprint is Node's**, not a browser's.
- **No pluggable transports.** For protocol obfuscation, put Tor or obfs4
  underneath with `--proxy`.
- **No mesh or radio transport.** Where there is no IP and nobody to carry a
  file, Briar and Meshtastic work and this does not.
- **The anonymity set is still small**, and that is adoption rather than
  engineering.
- **A general-purpose TCP tunnel** is designed but not built; see
  [docs/ROADMAP.md](docs/ROADMAP.md) §16.1.

## [1.2.0]: 2026-08-30

Websites with a name of their own. The capsule format, the relay API and the
capabilities are unchanged: a site is an ordinary v3 capsule plus a naming
layer on top.

**Before anything else:** a `.capsule` site is **public**. Anyone who obtains
the record can read it, and records circulate between relays on purpose. What a
site guarantees is that nobody can replace your pages or hand you an old
version without it being noticed. Anything private is sent as a capsule, not
published as a site. See [docs/SITES.md](docs/SITES.md).

### Added

- **Self-certifying `.capsule` names.** The name is an Ed25519 public key in
  base32 with a checksum and a version: 56 characters plus `.capsule`. There is
  no registry, no registrar and no certificate to renew.
- **Signed site records**, with a monotonic sequence number. A relay cannot
  forge one because it has no key, nor roll back to an old one because the
  browser remembers the highest it accepted.
- **A site bundle format** (`CAPSITE1`): a whole folder inside one capsule. No
  partial download, on purpose: asking file by file would tell the relay which
  pages were read.
- **Three relay endpoints**, `GET`/`PUT /v1/sites/:name` and `GET /v1/sites`,
  and record gossip between relays, so a name resolves anywhere rather than only
  where its author announced it. Turned off with `CAPSULE_SITES_ENABLED=false`.
- **`capsule site` commands**: `key`, `publish`, `resolve`, `get` and
  `announce`. Size-class padding and a neutral filename are the default when
  publishing, not something to remember to switch on.
- **A browser extension (MV3)** that opens `http://<name>.capsule/` in any
  Chromium. It intercepts the navigation before DNS, resolves the name, verifies
  the signature, downloads the capsule and **rebuilds the page**: every
  reference that resolves inside the bundle becomes a `data:` URL and every one
  pointing outside is removed.
- **A `.capsule` site cannot make any network request.** The frame runs with no
  `allow-scripts` and `connect-src 'none'`; not a font, not a pixel, not a
  beacon. Scripts are enabled per site, with the warning that a script can take
  the frame to an external address.
- **Host permissions on demand** in the extension: it asks for none up front and
  asks for a relay's when somebody adds it, for that origin and nothing else.
- **Diagrams** generated from `scripts/diagrams.mjs`, and a single-file showcase
  page (`docs/index.html`) for GitHub Pages.
- **[docs/COMPARISON.md](docs/COMPARISON.md)**: the 21 networks on the map,
  each one's limitation, and whether CAPSULE covers it.

### Changed

- The README leads with what it is and what it is for, with two diagrams and a
  four-step installation guide. The reference material stays below.
- `npm run build` builds the extension too; `npm run build:extension` builds it
  alone and `npm run diagrams` regenerates the SVGs and re-inlines them into the
  page.

### Still unresolved

- **The extension talks to relays directly.** A relay sees an address asking
  about a name. The CLI can go through the mix network; the extension cannot,
  because that requires Node.
- **Chromium only.** Firefox and Safari need a port of the extension.
- **The page rebuilder is not audited.** It is a hand-written security boundary
  tested against the cases we thought of.

## [1.1.0]: 2026-08-30

CAPSULE has its own mix network. The capsule format, the relay API and the
capabilities do not change: a capsule sent through the network is identical to
one sent directly.

**Before anything else:** a network's anonymity comes from the size of the set
you hide in, not from its code. With few nodes and one operator this is not an
anonymity network, and the tool says so on every send rather than suggesting
otherwise. The full design and its limits are in
[docs/MIXNET.md](docs/MIXNET.md).

### Added

**The mix network**

- Sphinx packets of a single size (65,920 bytes), with the header blinded at
  every hop, filler that prevents deducing a position in the path, and a body
  encrypted with LIONESS: changing one bit randomises the whole packet, which
  is what defeats tagging.
- Per-hop delays drawn from an exponential distribution. This is what Tor
  cannot do, somebody waiting for a web page will not wait, and it is what
  breaks end-to-end timing correlation.
- Single-use reply blocks: the relay answers without knowing whom.
- Mailboxes on a provider relay, for clients that cannot receive connections.
- Cover traffic: every node sends packets to itself along random paths,
  indistinguishable from real ones.
- Replay protection by a tag derived from the shared secret.
- **No exit nodes**: the destination is the relay storing the capsule, so no
  party sees the request in the clear without being its recipient.
- Every relay is a mix node by default, with its own Curve25519 key published in
  `/v1/info` and propagated by the existing gossip.

**In the CLI**

- `--mix` on `send`, `receive` and `delete`, with `--mix-hops`, `--mix-delay`
  and `--mix-provider`.
- It combines with `--tor`: Tor hides CAPSULE from your internet provider, the
  mix hides you from the relays.
- Before every send it prints how many nodes and how many apparent operators
  there are, and what that number means.

**In the SDK**

- `RelayTransport`, the interface a transfer needs from a relay. The direct
  client and the network one implement it identically, so uploading and
  downloading work without knowing which way they travel.

### Fixed

- **A relay stopped propagating the directory as soon as it knew one
  neighbour**, and kept a partial view until the next gossip cycle. With the mix
  network that stops being a detail: a node that has not heard of the node a
  packet names has no choice but to drop it. It now keeps propagating until the
  directory stops growing.
- **Mix traffic and mailbox polling counted against the API rate limit**, which
  exhausted it exactly when the network was working. They now have their own
  limit, and what bounds the mix is the size of its queue.
- A relay shutting down cancels in-flight probes instead of waiting for them to
  time out.

### Still unresolved

- The web application does not use the network: it needs X25519 in Web Crypto.
- There are no guard nodes; the first hop is re-chosen on every request, and
  that decision deserves the analysis Tor actually did.
- An active n−1 attack remains open, as in the literature.
- There is no censorship resistance: no bridges and no pluggable transports.
- This composition has no external cryptographic review.

## [1.0.0]: 2026-08-29

The first stable release: the capsule format, the relay API and the
capabilities are frozen and published with test vectors. v1 and v2 capsules are
still read unchanged.

### Added

**Content anonymisation**

- Stripping embedded metadata before encrypting, with support for JPEG (APPn
  and comments), PNG (`tEXt`/`zTXt`/`iTXt`/`eXIf`/`tIME`), WebP (`EXIF`/`XMP`
  and the `VP8X` flags), GIF (comments and application extensions, keeping the
  NETSCAPE2.0 loop), MP4/MOV/HEIC/AVIF (`udta`, `uuid` and `meta` boxes
  overwritten in place) and ZIP containers (Office/ODF/EPUB: document
  properties emptied and timestamps normalised).
- In PDF, XMP packets are blanked without moving a single byte; the `/Info`
  dictionary is **reported** as not removable instead of pretending it was
  cleaned.
- A neutral filename and MIME type in the manifest.
- Size-class padding: the relay sees a category, not the real size.
- Optional jitter between chunks.

**Transport anonymisation**

- A hand-rolled SOCKS5 client in the CLI (`--proxy`, `--tor`), with no new
  dependencies, name resolution at the proxy and `.onion` support.
- The relay operates without retaining addresses: no IPs in logs and rate
  limiting by a hash with a rotating salt (`CAPSULE_IP_BLIND`, on by default).

**Capsules without expiry**

- `expiresAt: null` in the manifest and `expiresInSeconds: null` in the API.
- Off by default; the operator enables it and sets a global quota and a
  per-sender one.

**An open relay network**

- An Ed25519 identity per relay, generated at startup and persisted.
- `GET /v1/info`, `GET /v1/peers` and `POST /v1/peers/announce` with signed
  announcements and configurable proof of work.
- Gossip with startup retries, verification of every learned address against
  `/v1/info`, a cap per apparent operator, and SSRF defence.
- Client-side discovery with pinnable seeds (`url#relayId`) and selection that
  prefers distinct operators.

**Replication and availability**

- Full mirrors on several relays, with read failover and deletion addressed to
  all of them with an honest report.
- Optional `k`-of-`n` erasure coding: no relay stores enough to reconstruct the
  capsule, and it costs `n/k` instead of `n`. A relay serving corrupt shards
  does not break the download: another combination is tried.

**Recovery (opt-in)**

- Capabilities protected with a passphrase (PBKDF2-SHA-256 + AES-GCM).
- Shamir `k`-of-`n` splitting of a capability between people or devices.

**Operation**

- Resumable uploads via a ticket, and retries with backoff.
- Conformance vectors published in
  `packages/protocol/vectors/capsule-test-vectors.json`.
- Fuzzing of every parser and of the relay's HTTP surface.
- `npm run release`: SHA-256 checksums and a CycloneDX SBOM.

### Changed

- Protocol version **3**. The AAD is bound to the capsule's version, so a
  downgrade fails authentication instead of passing unnoticed.
- A relay with `CAPSULE_PUBLIC_URL` accepts CORS from any origin by default:
  without that it cannot serve web applications it does not host itself.
  Capabilities are explicit bearer tokens, never cookies, so a permissive policy
  grants no ambient authority.
- The web application's CSP allows `https:` in `connect-src`, necessary to talk
  to relays discovered in the network. The development server adds loopback; the
  production build does not.

### Fixed

- A relay that started before its seed stayed isolated until the next gossip
  interval (5 minutes by default). It now retries startup with a short backoff.

### Security

Findings from this version's security review, all fixed before publishing. The
detail and the reasoning are in [the threat model](docs/THREAT_MODEL.md) §13.3.

- **The relay's address filter could be bypassed (medium).** The blocklist
  compared strings: `127.0.0.1` was blocked and `[::ffff:7f00:1]`, the same
  address in IPv6, passed. Anyone could make a public relay query its
  operator's internal services and republish that address to the whole network.
  Replaced with a parser that normalises every equivalent form and blocks
  private, loopback, link-local, CGNAT, multicast, reserved and documentation
  ranges; the relay also resolves names and refuses those that point there.
- **Client-side discovery had no such filter, and the CSP allowed it
  (medium).** A hostile relay could return loopback addresses in its peer list
  and the browser of whoever opened the application would query them. The SDK
  now applies the same filter; following private addresses is an explicit option
  the application enables only when its own relay is already local. The
  production CSP went back to `connect-src 'self' https:`.
- **The announcement signature did not cover the relay's name (low).** The name
  was removed from the announcement: it now claims only "I am this relay at this
  address", and everything else is read from that address.
- **A valid announcement did not prove control of the announced address
  (low).** The receiver now queries the address before believing it.
- **Resuming with a different file of the same size could reuse a nonce
  (low).** The ticket carries a commitment to the content and any other file is
  refused; in addition a chunk is re-sent to every relay as soon as one is
  missing it, so a relay that already had it verifies the bytes.

Reviewed with no findings: the GF(256) arithmetic, Reed-Solomon and Shamir, the
nonce space, the binding of the AAD to the version, the PBKDF2 parameters, TLS
validation through the SOCKS5 proxy, the relay's authorisation and path
handling, the seven binary parsers, and the absence of secrets in logs.

### Still unresolved

These are not omissions: they are known limits documented in
[the threat model](docs/THREAT_MODEL.md).

- The web application does not route through Tor; only the CLI can.
- The timing and volume of a transfer remain observable.
- There is no P2P or proximity transport.
- There is no mix routing and no resistance to a global observer.
- A PDF's `/Info` dictionary and the metadata of exotic TIFF/HEIF are not
  cleaned.

## [0.1.0]: 2026-08-29

- The first runnable version: web, CLI, SDK and a temporary relay
  interoperating, with AES-256-GCM encryption on the client, capability links
  and a TTL.
