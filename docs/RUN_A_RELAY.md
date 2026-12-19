# Run your own relay

**Status:** operational guide for CAPSULE 1.6
**Date:** 2026-12-17

There is no registration, no allow-list and nobody to ask. A CAPSULE relay is
any host that answers `/v1/info`. You start yours, point it at a relay you
already know, and from there they introduce themselves to each other.

## 1. What a relay is and is not

A relay stores ciphertext and hands it to whoever presents the right
capability. For a capsule sent as a link it **cannot** read the content, the
filename or the note: all of that travels encrypted and the key rides in a URL
fragment that browsers never send to a server.

What your relay does see, and therefore what you take on as an operator:

- IP addresses for the duration of each connection;
- the time and volume of each transfer;
- the size class of each capsule (the exact size only if the sender did not
  pad);
- how many times a capsule was read;
- **the full content of every `.capsule` site you hold**, because a site
  record carries the capability and the capability carries the key. That is
  what makes a name resolvable at any relay without a registry, and it means a
  site is public to you exactly as it is public to its readers.

So there are two different jobs in one process. Hosting capsules means holding
data you cannot inspect. Hosting sites means holding public pages you can read
and did not choose — including, if replication is on, pages that reached you
by gossip rather than by upload. Section 6 is about what you can do in each
case. Read [the threat model](./THREAT_MODEL.md), particularly the section on
abuse and illegal content, before exposing a relay to the internet.

## 2. Minimum start

```bash
git clone <this-repository> capsule && cd capsule
npm install
npm run build
CAPSULE_HOST=0.0.0.0 CAPSULE_STORAGE_DIR=/var/lib/capsule \
  node apps/relay/dist/main.js
```

To run exactly what was published, use a version's tag (`git checkout v1.6.1`)
and compare what you built with what GitHub signed:

```bash
npm run release
gh release download v1.6.1 --repo missingus3r/CAPSULE --pattern SHA256SUMS --dir published
gh attestation verify published/SHA256SUMS --repo missingus3r/CAPSULE
diff published/SHA256SUMS release/SHA256SUMS && echo "The same files"
```

The second command says the sums came from this repository, and the third that
your build matches them. It works on Linux and on Windows, with Node 26.

With Docker:

```bash
cd infra
CAPSULE_PUBLIC_URL=https://relay.example.org docker compose up -d
```

On its first start the relay generates its Ed25519 identity and writes it to
`identity.json` in the data directory, with mode `0600`. That file **is** your
relay's identity: lose it and the network sees a new relay. Back up the data
directory, or at least that file.

`mix-keys.json` is the opposite. It holds the keys your relay opens mix packets
with, which it replaces every day and destroys a day after that, so that a key
stolen tomorrow does not open what was recorded last week. A backup of it undoes
that: leave it out. If it is lost the relay makes new ones, and the packets that
were on their way are dropped.

The data directory also holds `capsules/`, one directory per capsule, and
`sites.json`, the `.capsule` records this relay serves. Both survive a restart.
Losing `sites.json` costs nothing permanent, publishers re-announce and peers
gossip, but until they do, the names it held resolve nowhere at this relay.

## 3. Joining the network

Two variables are enough:

```bash
# The address others can reach you at. Without it you can discover relays, but
# nobody can announce you: you are only a consumer of the directory.
CAPSULE_PUBLIC_URL=https://relay.example.org

# Relays you already know. One is enough. If you know none, this is the
# genesis relay, the one every client starts from:
CAPSULE_PEERS=https://68.211.136.69.sslip.io/relay
```

### What happens after you start it

Nothing has to be registered and nobody approves you. The relay does this on
its own, at start and then every five minutes:

1. **It asks each relay in `CAPSULE_PEERS` who it is**, by reading its
   `/v1/info`, and remembers it.
2. **It introduces itself**: it sends that relay an announcement carrying your
   `CAPSULE_PUBLIC_URL`, signed with your relay's key, with a little proof of
   work attached so that inventing a thousand relays is not free.
3. **The other relay checks you before it believes you.** A signature only
   proves who wrote the message, not that the address in it is yours, so it
   connects to your `CAPSULE_PUBLIC_URL` and reads `/v1/info` there. If the
   same identity answers, you are in its directory.
4. **It hands back the relays it knows**, and yours greets those in turn. From
   then on every relay that lists you tells the clients and relays that ask it.

Step 3 is where a new relay usually fails: the address has to work **from the
other relay's side**, not from your own machine. `localhost`, a private network
address, or a port your firewall does not let in are all refused. A relay that
stops answering is dropped after five rounds in a row and comes back on its own
once it answers again.

### Checking that it worked

From a machine that is not the relay:

```bash
# 1. It is up and reachable at the address you announced.
curl https://relay.example.org/health          # → {"status":"ok",...}

# 2. It knows other relays: peerCount is above zero.
curl https://relay.example.org/v1/info

# 3. Others know it: your relay is in the list the genesis relay gives out.
node apps/cli/dist/index.js relays --seed https://68.211.136.69.sslip.io/relay
```

For numbers that move, open `https://relay.example.org/realtime` in a browser
(section 4c): addresses seen in the last five minutes and relays in your
directory. That page is the answer to "is it carrying traffic, or merely
running".

Optional:

```bash
CAPSULE_RELAY_NAME="the neighbourhood club relay"  # label shown in the directory
CAPSULE_MAX_PEERS=200                              # cap on the local directory
CAPSULE_MAX_PEERS_PER_OPERATOR=4                   # cap per apparent domain
CAPSULE_PEER_SYNC_INTERVAL_MS=300000               # how often it greets its peers
CAPSULE_ANNOUNCE_POW_BITS=18                       # work demanded of an announcer
CAPSULE_ALLOW_PRIVATE_PEERS=false                  # true only on local networks
```

`CAPSULE_ANNOUNCE_POW_BITS` is what it costs a new relay to introduce itself:
each bit doubles the work. At 18 bits an honest relay spends a fraction of a
second per gossip round, and filling your directory with invented relays costs
that same fraction **for each one**. Raise it if you see junk announcements;
lower it to 0 only on a closed network.

`CAPSULE_ALLOW_PRIVATE_PEERS` is **not** a convenience: it is the switch that
lets an announced address point back into your own network. Leave it `false` on
any relay exposed to the internet.

### Sharing a host with another site

A relay does not need a hostname to itself. Behind a reverse proxy that also
serves something else, mount it under a path and announce that path as part of
its address:

```bash
CAPSULE_PUBLIC_URL=https://host.example.org/relay
```

```nginx
# The trailing slash on proxy_pass strips the prefix: the relay itself still
# answers /v1, /health and /realtime and never learns where it is mounted.
location /relay/ {
    proxy_pass http://127.0.0.1:8787/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Replaces whatever the client sent, so nobody can claim another address.
    proxy_set_header X-Forwarded-For $remote_addr;
    # An address next to a capsule and a time is a record of who read what.
    access_log off;
    error_log /var/log/nginx/error.log crit;
    client_max_body_size 64m;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    proxy_request_buffering off;
}
```

```bash
CAPSULE_TRUST_PROXY=127.0.0.1    # the proxy's address, never "everybody"
```

`security.txt` is looked for at the root of a host, where a relay under a path
does not answer. If the other site has none of its own, add:

```nginx
location = /.well-known/security.txt {
    proxy_pass http://127.0.0.1:8787/.well-known/security.txt;
    access_log off;
}
```

Without `CAPSULE_TRUST_PROXY` the relay sees every request arrive from the
proxy, so all its users share one rate limit and one quota. With it, the relay
believes the address the proxy passes on, and only from that proxy. The address
is hashed for counting and never logged.

The path is then the relay's address everywhere one is written: seeds
(`https://host.example.org/relay#<relayId>`), `CAPSULE_PEERS`, `--relay`,
`VITE_RELAY_URL` and the links a capsule is shared with. Only plain path
segments are accepted. A client older than this cannot use such an address: it
accepts an origin and nothing after it.

On each gossip round the relay:

1. greets the configured peers and the ones it already knows;
2. sends them a signed announcement with its proof of work solved;
3. receives the list of relays they know;
4. probes each new address with `GET /v1/info` and keeps it only if that
   address answers with an identity consistent with what was announced.

No address is stored because of trust in whoever passed it along, **not even
when it arrives signed**: a signature proves who wrote the message, not who
controls the address inside it. That is why even a direct announcement is
verified by contacting the announced address before believing it.

The relay also refuses to connect to an address pointing into its own network:
it discards loopback, link-local, private ranges, CGNAT and reserved addresses,
including the ways they can be written in IPv6 (`[::ffff:7f00:1]` is
`127.0.0.1`), and it **resolves** names to reject the ones that point there. If
you run the relay on a machine that also hosts internal services, isolating it
on the network is still the prudent thing.

With systemd that is one line in the relay's unit. Since 1.5 the relay checks the
address it is connecting to, so this is a second lock and not the only one:

```ini
IPAddressDeny=169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16
```

Loopback is left out because a reverse proxy on the same machine needs it.
Adding `User=` with an account of its own and `MemoryMax=` is worth the two
extra lines.

Verify from another machine:

```bash
curl https://relay.example.org/v1/info
node apps/cli/dist/index.js relays --seed https://relay.example.org
```

## 4. Capsules without expiry

They are **on** by default, and bounded: a relay nobody configured accepts them
up to **1 GiB in total** and **128 MiB per sender**. That bound is the point.
Storing files with no end date is a cost, and the default answer is a known
amount of disk rather than an open-ended promise or an option the apps offer
and the relay then refuses.

Raise the ceiling if you have the disk:

```bash
CAPSULE_MAX_PERSISTENT_BYTES=10737418240              # 10 GiB cap
CAPSULE_MAX_PERSISTENT_BYTES_PER_SENDER=1073741824    # 1 GiB per sender
```

Or refuse them outright, which is a legitimate policy and not a degraded relay:

```bash
CAPSULE_ALLOW_PERSISTENT_CAPSULES=false
```

The per-sender cap keeps the first person who arrives from taking all the
space. To tell senders apart without keeping a list of who they are, the relay
counts against a salted hash of the address, and the salt is discarded and
regenerated every window: when it rotates, the counters forget. That is
deliberate.

While it is on:

- the relay accepts `expiresInSeconds: null` and publishes that in
  `/v1/config`, so clients offer the option instead of trying and failing;
- periodic cleanup never touches those capsules once they are complete; one
  whose upload stopped is dropped after `CAPSULE_UNFINISHED_TTL_MS` (an hour);
- at the cap, the relay answers `507 insufficient_storage` to new capsules
  without expiry, without affecting the ones that have a TTL;
- the only way to remove them is the sender's owner capability, or you deleting
  the directory by hand.

Say it plainly in your service policy: it is not "permanent", it is "until
somebody deletes it or until this relay stops existing".

## 4b. Being a seed somebody pins

A seed is the relay a fresh install asks first, so it is the most valuable
address in the network to impersonate. If yours is going to be one, it has to
be handed out **pinned**, with the identifier a client can hold you to:

```bash
curl -s https://relay.example.org/v1/info | jq -r '.relayId'
# → the id; hand out the seed as:
#   https://relay.example.org#<relayId>
```

A client given that form sends a challenge and requires your relay to sign it.
Your relay answers on its own, with no configuration: the key it already has is
the one that signs. What this buys is precise: somebody who seizes the name,
the certificate or the host **cannot** stand in for you, because they cannot
produce the signature. What it does not buy is protection against you: a seed
that answers correctly still decides which relays a new install first hears
about, which is why more than one seed, run by more than one person, is worth
more than any check.

Handing out the bare origin instead is trust-on-first-use, which is fine for
somebody typing it in and wrong for anything that ships with the software.

## 4c. Seeing whether anything is happening

```
https://your-relay.example/realtime
```

A page that says which relay this is, with its name, its full identifier and the
version it runs, followed by two numbers and their peaks: addresses that made a
request in the last five minutes, and relays in your directory. The genesis
relay is marked as such by its identifier, not by its name, which anybody can
pick. It is there so an operator can
tell a relay that is carrying traffic from one that is merely running, without
installing anything.

Read `addresses` as addresses. It is not a user count and cannot become one:
two devices are two, a household behind one router is one, and anybody using
the mix network is counted as the relay that forwarded for them. The page holds
nothing: the relay keeps a salted digest of the address for the length of the
window, which is the same value rate limiting already keeps, and the salt
rotates, so a digest cannot be followed from one window into the next.

The two peaks and the date counting began are kept in `presence.json` in the
data directory, so they belong to the relay rather than to the process: a
restart does not send them back to zero. That file is three numbers and nothing
about anybody.

Above those two, the page shows how many capsules the relay holds, and how many
finished capsules it removed because their time ran out. Both are counted when
the relay starts and then on the hour, never as capsules come and go, because
anybody can read this page (see §20 of the threat model). The capsules held are
counted from the data directory: finished, still within their time, and not on
your denylist. The expired total is kept in `expired.json` beside them, two
numbers and nothing that names a capsule, and starts at zero the first time a
relay runs a version that keeps it. Capsules deleted early by their owner, uploads
nobody finished and copies of sites are not in it.

**A history, if you want one.** The relay keeps no series of its own, on
purpose. `infra/stats/` has a small script and a systemd timer that record what
`/v1/realtime` says every five minutes, as counts in a CSV file an operator
owns:

```bash
sudo cp infra/stats/capsule-stats.service infra/stats/capsule-stats.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now capsule-stats.timer

# later: one line per day, average and highest
python3 infra/stats/capsule-stats.py report
```

It expects the repository at `/opt/capsule` and the relay on
`127.0.0.1:8787`; `CAPSULE_STATS_RELAY` and `CAPSULE_STATS_FILE` change either.
What it writes is what the page already shows to anybody, so it adds nothing a
visitor could not have collected themselves.

## 4d. What an agent or a crawler finds

`/llms.txt` tells an agent that lands on your relay what it is, how to use it and
what to ask a person before it sends anything. `/robots.txt` keeps search engines
out of `/v1/`. Both are written by the relay from its own settings and say
nothing that `/v1/info` does not. A bridge serves neither.

## 4e. Metrics

```bash
CAPSULE_METRICS_PORT=9464    # off when it is 0, which is the default
```

```bash
curl http://127.0.0.1:9464/metrics
```

Numbers in the format Prometheus reads: requests by kind and outcome, failures,
free disk, how full the two storage limits are, relays and sites known. They
answer on the relay's own machine and nowhere else. To read them from another
one, open a tunnel (`ssh -L 9464:127.0.0.1:9464 your-relay`) and do not add a
rule to the reverse proxy.

Requests are published in whole hours, after the hour is over, so a graph of them
moves in steps. That is on purpose: a count that goes up the moment somebody
reads a capsule tells whoever is watching it when that was. Failures and disk
space are shown as they are, and those are the ones to put an alarm on:

- `capsule_relay_disk_free_bytes` near `CAPSULE_MIN_FREE_BYTES`, where the relay
  stops accepting capsules;
- `capsule_relay_failures_total` going up at all.

Capsules that arrive through the mix network are counted as `mix`, because that
is all the request says.

## 5. Operational privacy

```bash
CAPSULE_IP_BLIND=true    # the default
```

With this the relay writes no addresses to its logs and rate limiting uses a
hash with a rotating salt instead of the IP. Whatever this is set to, the log
names the kind of request and never which capsule, site or mailbox. It reduces what you **retain**,
not what you observe: the operating system and the proxy still see the
connection.

Also:

- terminate TLS with HTTPS and never put a capability in a query string (the
  protocol already uses `Authorization`; keep it that way);
- configure your reverse proxy **not** to log IPs or the `Authorization`
  header;
- do not put third-party analytics in front of the relay;
- if you publish an onion service, the `.onion` works unchanged: it is just
  another HTTP URL to the protocol, and the CLI reaches it with `--tor`.

## 6. Limits and abuse

```bash
CAPSULE_MAX_CAPSULE_BYTES=104857600
CAPSULE_MAX_CHUNK_COUNT=10000
CAPSULE_MAX_TTL_SECONDS=604800
CAPSULE_RATE_LIMIT_MAX=300
CAPSULE_CREATE_RATE_LIMIT_MAX=30
CAPSULE_MIN_FREE_BYTES=536870912          # disk left alone for the host
CAPSULE_MIX_MAX_MAILBOX_MESSAGES=1024     # 64 KiB of memory each
```

For capsules you cannot moderate by content: you cannot see it. What you can
do is bound size, time and frequency, publish a policy and a contact route,
and refuse a specific `capsuleId` when you receive a well-founded complaint.
For sites you can also read what you hold, so "I could not know" is not
available to you the way it is for capsules.

Refusing is a file:

```json
// data/denylist.json
{
  "capsules": [{ "id": "<capsuleId>", "reason": "your note" }],
  "sites": [{ "name": "<name>.capsule", "reason": "your note" }]
}
```

```bash
CAPSULE_DENYLIST_FILE=./data/denylist.json   # the default, inside your data dir
CAPSULE_DENYLIST_RELOAD_MS=15000             # re-read while running; 0 = at startup only
```

Adding an entry does three things at once, and it needs all three to be worth
anything: the content is refused at the door, dropped from `sites.json` so
this relay stops gossiping the name, and removed from the disk. Without the
first, gossip hands the record straight back on the next round. Without the
third, you are still hosting it. A denied capsule then answers with the same
`404` as an identifier that was never here.

Two properties worth being explicit about, because they are the reason this is
a file and not an endpoint:

- **Nobody can add to your list but you.** No relay, no peer, no request. What
  you refuse says nothing about what anyone else serves, and content you drop
  stays reachable at every relay that kept it. This is an exit policy, not a
  blocklist.
- **It is not a substitute for a policy.** The tool decides nothing for you.
  Write down what you will act on and where complaints reach you before the
  first one arrives, not after.

```bash
CAPSULE_SECURITY_CONTACT=mailto:security@example.org
```

Somebody who finds a fault in your relay looks for `/.well-known/security.txt`.
With this it has your address; without it, the project's private form, which is
right for a fault in the software and useless for one in your server. It takes
`mailto:`, `https://` and `tel:`, separated by commas. Anybody can read it.

What this replaces is worse: an operator whose only working answer to a
complaint is `systemctl stop` takes every other capsule on the machine down to
deal with one.

## 6b. Sites you did not upload

If `CAPSULE_SITES_ENABLED` is on, your relay gossips `.capsule` records. If
`CAPSULE_SITE_REPLICATION` is also on — it is by default — it fetches the
pages behind them too, and answers for them under the same identifiers the
publisher's record names.

```bash
CAPSULE_SITE_REPLICATION=true
CAPSULE_MAX_REPLICA_BYTES=268435456   # 256 MB of copies, total
CAPSULE_REPLICA_TTL_SECONDS=604800    # each copy is a week's lease, renewed while gossiped
```

This is what makes a `.capsule` name survive the loss of the machine it was
published to, and it is the only part of the design where you store something
nobody handed you. Copies are leases: each round renews the ones whose record
is still being gossiped and releases the rest, so superseded versions go and a
name the network stops carrying drains away. Private capsules are never
replicated — their keys never reach any relay — and neither are sharded ones.

Turn it off with `CAPSULE_SITE_REPLICATION=false` and your relay holds only
what was uploaded to it. Leave it on and the network stops depending on any
single host, which is the whole point of the thing. Either way, section 6 is
how you drop one you do not want.

## 7. Sharded capsules

If several relays in the network accept capsules, a sender can **split** one
instead of copying it: with `k` of `n`, each relay holds a shard that on its own
reconstructs nothing, and `k` separate operators are needed to read it.

For you as an operator that means two concrete things: you store about `1/k` of
each capsule instead of a whole copy, and if your disk is seized you do not
hold the complete ciphertext of anything. It needs no configuration: it is the
sender's decision, and your relay sees opaque shards exactly as it saw opaque
capsules.

## 8. Your relay is a mix node

By default, as well as storing capsules, your relay forwards packets for the
mix network. That is what lets the relay storing a capsule not see the address
of whoever uploaded it.

```bash
CAPSULE_MIX_ENABLED=true              # the default
CAPSULE_MIX_COVER_INTERVAL_MS=30000   # how often you emit a filler loop, on average
CAPSULE_MIX_KEY_LIFETIME_MS=86400000  # how long each key is used, then kept to open what is late
CAPSULE_MIX_MAX_DELAY_MS=300000       # cap on the delay a sender may ask of you
CAPSULE_MIX_MAX_QUEUED=2048           # packets you may be holding
CAPSULE_MIX_RATE_LIMIT_MAX=12000      # mix traffic is not API traffic
```

What your node sees: the address of the previous hop and of the next one.
Nothing else. Not the content, not the length of the path, not its position in
it, and it cannot relate the packet that came in to the one that went out.

Two things worth knowing before leaving it on:

- **It costs bandwidth.** Every packet is 65,920 bytes and crosses several
  nodes. Cover traffic adds to that even when nobody is sending anything: that
  is its job. If it is expensive for you, raise
  `CAPSULE_MIX_COVER_INTERVAL_MS` before turning it off entirely, because a
  link with no cover tells anyone watching exactly when there is real traffic.
- **You may be somebody's provider.** If a client picks you for its mailbox you
  will see an address polling it periodically. You know that person uses the
  network; you do not know what they asked or of whom.

Read [MIXNET.md](./MIXNET.md) before announcing your node as part of an
anonymity network. With few operators it is not one, and overstating it is
worse than not having it.

## 9. Your relay stores `.capsule` names

A `.capsule` site is an ordinary capsule plus a **signed record** saying which
capsule is the current version of a name. Your relay stores those records and
passes them to other relays.

```bash
CAPSULE_SITES_ENABLED=true      # the default
CAPSULE_MAX_SITES=5000          # records before the oldest is dropped
CAPSULE_SITE_GOSSIP_LIMIT=200   # records you pull from a peer per round
```

### 9.1 What you see and what you do not

**You see** the name, the version number, the date and the title if the author
set one. Records are public by design: circulating is what they are for.

**You do not see** the content. The capability is inside the record and can be
used to download the capsule, but the capsule is encrypted end to end and your
relay does not have the key, unless you also choose to download and decrypt it
as any visitor would. Like any site, it is public; there is nothing special
about you being able to read it too.

**You cannot** forge or alter a record: the signature is verified against the
key inside the name and you do not have it. Nor can you roll a site back
without it being noticed: browsers remember the highest version they accepted.

### 9.2 The only thing you can do is stay silent

You can refuse to store records, or serve an old one. That is why clients ask
several relays and keep the highest version that verifies. A silent relay is
indistinguishable from a dead one, and suppressing an update requires every
relay the visitor asks to be silent.

### 9.3 A name whose site is gone is forgotten

A record outlives the capsule it points at: the capsule expires or is deleted
and the signed line saying where it was is still valid. A relay that kept
serving it would tell every visitor that the name resolves and hand every peer
the same dead end.

So when your relay looks for a copy of a site and **every relay the record
names answers that it has no such capsule**, three gossip rounds in a row over
at least two gossip intervals (ten minutes by default), and
yours has none either, it forgets that version of the name. A relay that is
down or not answering never counts: only a relay's own "not found" does, so an
outage cannot cost anybody a name. The same version arriving again from a peer
is declined; the publisher publishing a newer one brings the name back.

This runs as part of carrying sites, so a relay with
`CAPSULE_SITE_REPLICATION=false` keeps every record it is given.

### 9.4 If you would rather not take part

`CAPSULE_SITES_ENABLED=false` turns off the three endpoints and the record
gossip. Your relay keeps storing capsules and being a mix node. It is a
reasonable decision: hosting names is hosting published content, with whatever
that means in your jurisdiction. Section 6 above on abuse and illegal content
applies equally.

## 10. Running a bridge instead

A bridge is a relay that never announces itself and answers everyone without
the key like an ordinary web server. It exists for people whose access to the
public relays is blocked.

```bash
CAPSULE_BRIDGE=true
CAPSULE_BRIDGE_HOST=bridge.example.org   # what goes in the bridge line
CAPSULE_BRIDGE_DECOY=/srv/www/index.html # optional: what a probe sees instead
```

It prints a bridge line once, on standard output, for you to hand to people
directly. The full design, what a probe gets, and what it does not protect
against are in [CENSORSHIP.md](./CENSORSHIP.md).

Two things to get right: **use HTTPS** (without TLS none of it hides anything,
and the relay warns you), and **still set `CAPSULE_PEERS`**, because a bridge
that does not know the network is an island.

## 11. Announcing yourself on a local network

```bash
CAPSULE_LAN=true
```

The relay then announces itself over UDP multicast so a client with no
internet, no DNS and no seed list can still find it: see
[OFFLINE.md](./OFFLINE.md).

It is off by default and it should be: **a beacon tells everyone on the network
that this machine is running CAPSULE.** Turn it on when the local network is the
only network there is.

## 12. Checklist before announcing yourself

- [ ] Valid HTTPS and `CAPSULE_PUBLIC_URL` with the real origin.
- [ ] `identity.json` backed up and mode `0600`; `mix-keys.json` left out of the
      backup.
- [ ] Data volume with monitored free space.
- [ ] `CAPSULE_IP_BLIND=true` and a reverse proxy that does not log IPs.
- [ ] Behind a proxy, `CAPSULE_TRUST_PROXY` with that proxy's address.
- [ ] Size and TTL limits that match your disk.
- [ ] Capsules without expiry: the 1 GiB default is a decision even when you
      leave it alone. Raise it, lower it, or turn it off, but know which.
- [ ] `CAPSULE_SECURITY_CONTACT` with an address you read.
- [ ] `CAPSULE_METRICS_PORT`, if you turned it on, does not answer from outside.
- [ ] An abuse policy and a contact route published, and a `denylist.json`
      path you know how to edit at 3am.
- [ ] Decided whether you carry sites published elsewhere
      (`CAPSULE_SITE_REPLICATION`, on by default) and with how much disk
      (`CAPSULE_MAX_REPLICA_BYTES`, 256 MB by default). Sites you carry are
      pages you can read and did not pick.
- [ ] `CAPSULE_ALLOW_PRIVATE_PEERS=false` (this is the anti-SSRF brake).
- [ ] `curl /v1/info` and `/v1/peers` answer from outside your network.
- [ ] Decided whether the mix node stays on, and with how much cover.
- [ ] Decided whether you host `.capsule` names (`CAPSULE_SITES_ENABLED`).
- [ ] If this is a bridge: HTTPS, a decoy worth looking at, and a plan for how
      the line reaches people.
