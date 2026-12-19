import {
  CAPSULE_REPOSITORY,
  CAPSULE_VERSION,
  DEFAULT_SEEDS,
  parseSeedRefs,
} from "@capsule/protocol";

/**
 * The page behind `/realtime`.
 *
 * A plain page served by the relay, not a `.capsule` site, so it may run its
 * own script and poll. It is written as one string with no build step because
 * the relay has no bundler and should not grow one to draw two numbers.
 */

export const REALTIME_POLL_MS = 2000;

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ENTITIES[character] ?? "");
}

/**
 * Whether this is the relay new installs start from.
 *
 * Read from the identifier the software pins, which follows from the relay's
 * key, and never from the name an operator typed in: anybody can call theirs
 * "genesis". What a page says about itself still proves nothing, which is why
 * the identifier is printed in full, to be compared with the one in the
 * repository. Clients do not rely on either, they make the relay sign.
 */
function isGenesis(relayId: string): boolean {
  return parseSeedRefs(DEFAULT_SEEDS).some((seed) => seed.relayId === relayId);
}

/**
 * The CAPSULE mark, inside the page rather than beside it: the relay serves no
 * files, and a path of its own would be one more thing to mount behind a proxy.
 */
const ICON = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="116" fill="#183f37"/><g transform="rotate(-35 256 256)"><rect x="118" y="202" width="276" height="108" rx="54" fill="#f6f0e5"/><path d="M256 202h84a54 54 0 0 1 0 108h-84z" fill="#ef7959"/><path d="M256 202v108" stroke="#183f37" stroke-width="12"/></g></svg>',
)}`;

export interface RealtimePageRelay {
  relayId: string;
  nickname?: string | undefined;
}

export function realtimePage(relay: RealtimePageRelay): string {
  const genesis = isGenesis(relay.relayId);
  const name = relay.nickname ? escapeHtml(relay.nickname) : "CAPSULE relay";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${name} &middot; CAPSULE</title>
    <link rel="icon" type="image/svg+xml" href="${ICON}" />
    <link rel="alternate" type="text/plain" title="Guide for agents" href="llms.txt" />
    <style>
      :root { color-scheme: light dark; --ink:#18352f; --muted:#6b7772; --faint:#9aa5a0; --bg:#f3efe6; --card:#fffdf8; --line:rgba(27,62,54,.13); --accent:#ef7959 }
      @media (prefers-color-scheme: dark) {
        :root { --ink:#e8efec; --muted:#9fb0aa; --faint:#6f807a; --bg:#12201d; --card:#18302b; --line:rgba(255,255,255,.09) }
      }
      * { box-sizing: border-box }
      body {
        margin: 0; min-height: 100vh; padding: 2rem 1.25rem;
        display: flex; align-items: center; justify-content: center;
        background: var(--bg); color: var(--ink);
        font: 16px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      main { width: 100%; max-width: 34rem; text-align: center; padding-top: 1rem }
      .who { margin-bottom: 1.5rem }
      .who h1 { margin: 0; font-size: 1.35rem; font-weight: 650; letter-spacing: -.01em }
      .who p { margin: .35rem 0 0; font-size: .78rem; color: var(--muted) }
      .badge { display: inline-block; margin-bottom: .6rem; padding: .2rem .7rem; border-radius: 99px; background: var(--ink); color: var(--bg); font-size: .72rem; font-weight: 650 }
      .id { display: block; margin-top: .3rem; font: .74rem/1.5 ui-monospace, Consolas, monospace; color: var(--ink); overflow-wrap: anywhere; user-select: all }
      .about { margin: 1rem 0 0; font-size: .78rem; color: var(--muted) }
      .about a { color: inherit }
      .held { margin-bottom: 1rem }
      .split { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem }
      .split > div + div { border-left: 1px dashed var(--line) }
      .sealed { margin: 0 0 1.5rem; font-size: .78rem; line-height: 1.62; color: var(--muted); text-align: left }
      .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem }
      .card { padding: 1.75rem 1rem; border: 1px solid var(--line); border-radius: 1.15rem; background: var(--card) }
      .n { font-size: clamp(2.6rem, 12vw, 3.6rem); font-weight: 300; line-height: 1; font-variant-numeric: tabular-nums; letter-spacing: -.03em }
      .k { margin-top: .5rem; font-size: .82rem; font-weight: 650; color: var(--ink) }
      .sub { margin-top: .2rem; font-size: .72rem; color: var(--faint) }
      .peak { margin-top: .9rem; padding-top: .7rem; border-top: 1px dashed var(--line); font-size: .74rem; color: var(--muted); font-variant-numeric: tabular-nums }
      .caveat { margin: 2rem 0 0; font-size: .78rem; line-height: 1.62; color: var(--muted); text-align: left }
      .since { margin: 1rem 0 0; font-size: .7rem; color: var(--faint); font-variant-numeric: tabular-nums }
      .off { color: var(--accent) }
      .dot { display: inline-block; width: .4rem; height: .4rem; margin: 0 .5rem .5rem 0; border-radius: 50%; background: var(--accent); vertical-align: middle; animation: pulse 2s ease-in-out infinite }
      @keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: .25 } }
      @media (prefers-reduced-motion: reduce) { .dot { animation: none } }
      @media (max-width: 26rem) {
        .pair, .split { grid-template-columns: 1fr }
        .split > div + div { border-left: 0; border-top: 1px dashed var(--line); padding-top: 1rem }
      }
    </style>
  </head>
  <body>
    <main>
      <header class="who">
        ${genesis ? '<span class="badge">Genesis relay</span>' : ""}
        <h1>${name}</h1>
        <p>
          Relay identifier
          <code class="id">${escapeHtml(relay.relayId)}</code>
        </p>
      </header>
      <div class="card held">
        <div class="split">
          <div>
            <div class="n" id="capsules">&ndash;</div>
            <div class="k">capsules held</div>
            <div class="sub">finished, and still within their time</div>
          </div>
          <div>
            <div class="n" id="capsules-expired">&ndash;</div>
            <div class="k">expired and gone</div>
            <div class="sub" id="capsules-expired-note">removed when their time ran out</div>
          </div>
        </div>
        <div class="peak" id="capsules-note">counted once an hour</div>
      </div>
      <p class="sealed">
        Every capsule is encrypted on the device that sent it, before it leaves.
        A file sent by link carries its key after the # in the link, a part that
        browsers never send to a server, so this relay keeps bytes it cannot
        open. No account and no name come with a capsule. What the relay does
        see is the address a capsule arrived from, unless the sender connects
        through Tor, a VPN that keeps no logs or a public network. Websites
        published as .capsule are the exception: they are public, to this relay
        as to anybody.
      </p>
      <div class="pair">
        <div class="card">
          <div class="n" id="clients"><span class="dot" aria-hidden="true"></span>&ndash;</div>
          <div class="k">addresses</div>
          <div class="sub" id="clients-note"></div>
          <div class="peak">peak <b id="clients-peak">&ndash;</b></div>
        </div>
        <div class="card">
          <div class="n" id="relays">&ndash;</div>
          <div class="k">relays</div>
          <div class="sub">in this relay's directory</div>
          <div class="peak">peak <b id="relays-peak">&ndash;</b></div>
        </div>
      </div>
      <p class="caveat">
        Addresses are not people. Two devices count as two, a household behind
        one router counts as one, and anyone routing through the mix network is
        counted as the relay that forwarded for them. The relay keeps a salted
        digest of the address for as long as the window lasts, which is the same
        value rate limiting already holds, and the salt rotates. Nothing here
        can be turned back into an address, or followed from one window into the
        next.
      </p>
      <p class="since" id="since"></p>
      <p class="about">
        CAPSULE v${CAPSULE_VERSION} &middot;
        <a href="${CAPSULE_REPOSITORY}" rel="noreferrer noopener">source code</a> &middot;
        <a href="llms.txt">guide for agents</a>
      </p>
    </main>
    <script>
      (function () {
        var set = function (id, value) {
          var node = document.getElementById(id);
          if (node) node.textContent = value;
        };

        var render = function (data) {
          if (typeof data.capsules === "number") {
            set("capsules", String(data.capsules));
            var counted = new Date(data.capsulesCountedAt);
            if (!isNaN(counted.getTime())) {
              set(
                "capsules-note",
                "counted at " +
                  counted.toLocaleTimeString("en", {
                    hour: "2-digit",
                    minute: "2-digit"
                  }) +
                  ", and again on the hour"
              );
            }
          }
          if (typeof data.capsulesExpired === "number") {
            set("capsules-expired", String(data.capsulesExpired));
            var from = new Date(data.capsulesExpiredSince);
            if (!isNaN(from.getTime())) {
              set(
                "capsules-expired-note",
                "removed when their time ran out, since " +
                  from.toLocaleDateString("en", {
                    day: "numeric",
                    month: "short",
                    year: "numeric"
                  })
              );
            }
          }
          set("clients", String(data.clients));
          set("clients-peak", String(data.clientsPeak));
          set("relays", String(data.relays));
          set("relays-peak", String(data.relaysPeak));
          set(
            "clients-note",
            "made a request in the last " +
              String(Math.round(data.windowSeconds / 60)) +
              " minutes"
          );
          var since = new Date(data.since);
          set(
            "since",
            isNaN(since.getTime())
              ? ""
              : "counting since " + since.toLocaleString("en")
          );
          document.getElementById("since").classList.remove("off");
        };

        var tick = function () {
          // Relative on purpose: behind a proxy the relay may be mounted under
          // a path, and this page is then at <mount>/realtime.
          fetch("v1/realtime", { cache: "no-store" })
            .then(function (r) { return r.ok ? r.json() : Promise.reject(); })
            .then(render)
            .catch(function () {
              var node = document.getElementById("since");
              node.textContent = "the relay is not answering";
              node.classList.add("off");
            });
        };
        tick();
        setInterval(tick, ${REALTIME_POLL_MS});
      })();
    </script>
  </body>
</html>
`;
}
