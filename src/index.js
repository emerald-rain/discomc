// Discord interactions endpoint (Cloudflare Worker, no libraries).
// The bot is one panel message with buttons (posted by /mc panel). It is redrawn from the
// real state (Hetzner + R2) after every click, every minute by the cron, and whenever the
// server calls POST /refresh (Minecraft online, backup started/saved). Long work runs on the
// server itself.

import cloudInit from "../server/cloud-init.yaml";
import compose from "../server/docker-compose.yml";

const LABEL = "app=discomc"; // Hetzner label of our server
const DOMAIN = "mc.knash.party";
const BUCKET = "mc-world"; // R2 bucket behind the WORLD binding
const BACKUPS = "backups/";
const KEEP = 5; // backups to keep
const STOP_TIMEOUT = 15 * 60e3;
const START_TIMEOUT = 20 * 60e3;

// State in R2
const PANEL = "state/panel"; // { channel, message }
const STOP = "state/stop"; // pending stop: { at }
const VM = "state/vm"; // written by the server: online | error: ... | saving | saved
const NOTE = "state/note"; // last error, shown on the panel until the next click
const LAST = "state/last"; // last drawn panel, to skip identical edits

// Tried in order; the first one Hetzner has in stock is used.
const CHOICES = [
  ["cx23", "hel1"],
  ["cx23", "nbg1"],
  ["cx23", "fsn1"],
  ["cpx12", "hel1"],
];
const actions = { start, stop, remove };

export default {
  async fetch(req, env, ctx) {
    const { origin, pathname } = new URL(req.url);

    if (req.method !== "POST") return new Response(null, { status: 405 });

    // The server reports a state change. No auth needed: it only redraws from the real state.
    if (pathname === "/refresh") {
      ctx.waitUntil(settle(env).catch(console.error));
      return new Response(null, { status: 204 });
    }

    const body = await req.text();
    const ok = await verify(
      env.DISCORD_PUBLIC_KEY,
      req.headers.get("x-signature-ed25519"),
      req.headers.get("x-signature-timestamp") + body,
    );
    if (!ok) return new Response("bad signature", { status: 401 });

    const interaction = JSON.parse(body);
    if (interaction.type === 1) return Response.json({ type: 1 }); // PING -> PONG

    // /mc panel: post the panel in this channel, answer privately.
    if (interaction.type === 2) {
      const url = messageUrl(env, interaction.token);
      ctx.waitUntil(
        postPanel(env, interaction.channel_id)
          .then(() => "Panel posted.", (e) => `Error: ${e.message}`)
          .then((content) => edit(url, content)),
      );
      return Response.json({ type: 5, data: { flags: 64 } }); // deferred, ephemeral
    }

    // Button on the panel.
    if (interaction.type === 3) {
      const id = interaction.data.custom_id;
      // Backup: private reply with a download link, the panel is not touched.
      if (id === "backup") {
        const data = await backupReply(env).catch((e) => ({ content: `Error: ${e.message}` }));
        return Response.json({ type: 4, data: { ...data, flags: 64 } });
      }
      ctx.waitUntil(
        del(env, NOTE)
          .then(() => actions[id]?.(env, { origin }))
          .catch((e) => put(env, NOTE, e.message))
          .then(() => refresh(env))
          .catch(console.error),
      );
      return Response.json({ type: 6 }); // DEFERRED_UPDATE_MESSAGE
    }

    return Response.json({ type: 4, data: { content: "Unknown interaction.", flags: 64 } });
  },

  async scheduled(_, env) {
    await tick(env);
    await refresh(env);
  },
};

// --- Actions ----------------------------------------------------------------

async function start(env, { origin }) {
  if ((await servers(env)).length) throw new Error("Server already exists.");
  const [type, location] = await pick(env);
  await del(env, VM);

  const backup = latest(await listAll(env.WORLD, BACKUPS));
  const mcEnv = [
    `BACKUP=${backup?.key ?? ""}`,
    `WORKER=${origin}`, // the server calls $WORKER/refresh on state changes
    "RCLONE_CONFIG_R2_TYPE=s3",
    "RCLONE_CONFIG_R2_PROVIDER=Cloudflare",
    `RCLONE_CONFIG_R2_ACCESS_KEY_ID=${env.R2_ACCESS_KEY_ID}`,
    `RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=${env.R2_SECRET_ACCESS_KEY}`,
    `RCLONE_CONFIG_R2_ENDPOINT=https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    "RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true",
    "RCLONE_CONFIG_R2_NO_HEAD=true", // R2 has no HEAD ?versionId=, which rclone runs after small uploads
  ].join("\n");

  const { server } = await hetzner(env, "/servers", {
    method: "POST",
    body: JSON.stringify({
      name: "mc",
      server_type: type,
      location,
      image: "debian-13",
      labels: { app: "discomc" },
      ssh_keys: env.HETZNER_SSH_KEY ? [env.HETZNER_SSH_KEY] : [], // a key here avoids the root password email
      user_data: cloudInit.replace("__MC_ENV__", b64(mcEnv + "\n")).replace("__COMPOSE__", b64(compose)),
    }),
  });
  await setDns(env, server.public_net.ipv4.ip);
}

// ACPI shutdown; the server backs itself up while shutting down (mc-backup.service).
async function stop(env) {
  const [s] = await servers(env);
  if (!s || (await env.WORLD.head(STOP))) return;
  await put(env, STOP, JSON.stringify({ at: Date.now() }));
  if (s.status !== "off") await hetzner(env, `/servers/${s.id}/actions/shutdown`, { method: "POST" });
}

// Delete without saving. Only offered when something went wrong.
async function remove(env) {
  const [s] = await servers(env);
  if (s) await hetzner(env, `/servers/${s.id}`, { method: "DELETE" });
  await Promise.all([del(env, VM), del(env, STOP)]);
}

// First [type, location] from CHOICES that Hetzner reports as available (read-only).
async function pick(env) {
  const { server_types } = await hetzner(env, "/server_types?per_page=50");
  const found = CHOICES.find(([type, loc]) =>
    server_types.find((t) => t.name === type)?.locations?.some((l) => l.name === loc && l.available),
  );
  if (!found) throw new Error("No free server: cx23 (hel1, nbg1, fsn1) and cpx12 (hel1) are all unavailable.");
  return found;
}

// Latest backup as a temporary R2 link (the file is too big for a Discord attachment).
async function backupReply(env) {
  const b = latest(await listAll(env.WORLD, BACKUPS));
  if (!b) return { content: "No saves yet." };
  const url = await presign(env, b.key, 3600);
  return {
    content: `Latest save: ${utc(b.uploaded)}, ${size(b.size)}. The link works for 1 hour.`,
    components: [{ type: 1, components: [{ type: 2, style: 5, label: "Download", url }] }],
  };
}

// --- Stop handling ----------------------------------------------------------

// Delete a server that has powered off with a fresh backup (after Stop, the idle timer or
// a poweroff from the Hetzner panel). Returns true while a saved server is still shutting down.
async function tick(env) {
  const [[s], pending, vm] = await Promise.all([servers(env), json(env, STOP), get(env, VM)]);
  if (!s) {
    if (pending) await del(env, STOP);
    return false;
  }

  if (s.status !== "off") {
    if (pending && Date.now() - pending.at > STOP_TIMEOUT) {
      await Promise.all([put(env, NOTE, `Server is still ${s.status} 15 min after Stop.`), del(env, STOP)]);
    }
    return vm === "saved";
  }

  try {
    await finish(env, s, pending?.at ?? Date.parse(s.created)); // a backup counts if newer than this
  } catch (e) {
    console.log(e.message);
    if (pending) await put(env, NOTE, e.message);
  }
  if (pending) await del(env, STOP);
  return false;
}

async function finish(env, s, at) {
  const backups = (await listAll(env.WORLD, BACKUPS)).sort((a, b) => b.uploaded - a.uploaded);
  if (!(backups[0]?.uploaded > at)) return; // the panel shows this as a problem

  await hetzner(env, `/servers/${s.id}`, { method: "DELETE" });
  const old = backups.slice(KEEP).map((o) => o.key);
  if (old.length) await env.WORLD.delete(old);
  await del(env, VM);
}

// After a server report: redraw, and if the backup is saved, keep checking for a few
// seconds until the server is off, so the panel shows "Offline" right away.
async function settle(env) {
  for (let i = 0; i < 8 && (await tick(env)); i++) {
    await refresh(env);
    await sleep(3000);
  }
  await refresh(env);
}

// --- Panel ------------------------------------------------------------------

async function postPanel(env, channel) {
  const old = await json(env, PANEL);
  const body = JSON.stringify(await view(env));
  const msg = await discord(env, `/channels/${channel}/messages`, { method: "POST", body });
  await Promise.all([put(env, PANEL, JSON.stringify({ channel, message: msg.id })), put(env, LAST, body)]);
  if (old) await discord(env, `/channels/${old.channel}/messages/${old.message}`, { method: "DELETE" }).catch(() => {});
}

async function refresh(env) {
  const panel = await json(env, PANEL);
  if (!panel) return;
  const body = JSON.stringify(await view(env));
  if (body === (await get(env, LAST))) return;
  await discord(env, `/channels/${panel.channel}/messages/${panel.message}`, { method: "PATCH", body });
  await put(env, LAST, body);
}

// Panel look (mockup: discohook).
const NAME = "Шузик";
const COLORS = { offline: 0x3498db, starting: 0xf1c40f, online: 0x2ecc71, stopping: 0xf1c40f, problem: 0xe74c3c };
const R2_FREE = "10 GB";
// Animated application emojis (Developer Portal -> Emojis).
const emoji = (name, id) => ({ name, id, animated: true });
const E = {
  wakeup: emoji("shuzik_wakeup", "1576019403714330635"),
  backup: emoji("shuzik_backup", "1576019391579955210"),
  map: emoji("shuzik_map", "1576019398110486628"),
  waking: emoji("shuzik_waking", "1576019420298346606"),
  save: emoji("shuzik_save", "1576019399939199206"),
  idle: emoji("shuzik_idle", "1576019395661275287"),
  sleeping: emoji("shuzik_sleeping", "1576019401986154647"),
  delete: emoji("shuzik_delete", "1576019393299746927"),
};
const LOGO = [
  "▐▌▗▞▘▐▌   ▗▞▀▚▖▐▛▀▚▖▐▙▖ ▐▌▗▞▀▚▖▗▞▀▀▘▐▌ ▐▌",
  "▐▛▚▖ ▐▌   ▐▛▀▜▌▐▌ ▐▌▐▌▝▚▟▌▐▛▀▜▌ ▝▀▚▖▐▛▀▜▌",
  "▝▘ ▝▘▝▀▀▀▘▝▘ ▝▘▝▀▀▘ ▝▘  ▝▘▝▘ ▝▘▝▀▀▘ ▝▘ ▝▘",
].join("\n");
const V2 = 1 << 15; // IS_COMPONENTS_V2 message flag

// Panel message for the current state: one container whose stripe color shows the state.
async function view(env) {
  const [[s], objects, pending, vm, note] = await Promise.all([
    servers(env),
    listAll(env.WORLD),
    env.WORLD.head(STOP),
    get(env, VM),
    get(env, NOTE),
  ]);
  const backups = objects.filter((o) => o.key.startsWith(BACKUPS)).sort((a, b) => b.uploaded - a.uploaded);
  const used = objects.reduce((sum, o) => sum + o.size, 0);

  const map = link("Live map", E.map, `https://${DOMAIN}`);
  let state, problem, buttons;
  const fail = (text) => {
    [state, problem] = ["problem", text];
    buttons = [
      ...(s.status === "running" ? [button("Stop and save", E.save, 4, "stop")] : []),
      button("Delete without saving", E.delete, 2, "remove"),
    ];
  };

  if (!s) {
    state = "offline";
    buttons = [button(`Wake up ${NAME}`, E.wakeup, 3, "start"), map, button("Backup", E.backup, 2, backups[0] && "backup")];
  } else if (s.status === "off" && !pending) fail("Server is off, no new backup in R2. Server kept.");
  else if (pending || vm === "saving" || vm === "saved") {
    state = "stopping";
    buttons = [button(`${NAME} falls asleep ...`, E.sleeping, 1), map];
  } else if (vm?.startsWith("error")) fail(vm.replace(/^error: */, ""));
  else if (s.status === "running" && vm === "online") {
    state = "online";
    buttons = [button("Stop and save", E.save, 4, "stop"), map, button("Stop when idle", E.idle, 3)];
  } else if (Date.now() - Date.parse(s.created) > START_TIMEOUT) fail("Not online 20 min after start (no \"online\" report from the server).");
  else {
    state = "starting";
    buttons = [button(`${NAME} wakes up ...`, E.waking, 1), map];
  }

  const seen = backups[0] ? utc(backups[0].uploaded) : "never";
  // Fixed-length chips (monospace), so the text line is as wide in every state.
  // Discord has no width setting: the card is as wide as its widest line.
  const chips = [pad(state.toUpperCase(), 8), `R2: ${(used / 1e9).toFixed(2)} GB / ${R2_FREE}`, `LAST SAVE: ${seen}`];
  const warn = [problem, note].filter(Boolean).map((t) => `⚠️ ${t}`).join("\n");
  const parts = [
    text(chips.map((c) => `\` ${c} \``).join(" ")),
    warn && text(warn),
    text("```\n" + LOGO + "\n```"),
    { type: 1, components: buttons },
  ].filter(Boolean);
  return { flags: V2, components: [{ type: 17, accent_color: COLORS[state], components: parts }] };
}

const text = (content) => ({ type: 10, content });
// A button without an action (custom_id) is drawn disabled.
const button = (label, emoji, style, custom_id) =>
  ({ type: 2, style, label, emoji, custom_id: custom_id ?? label, disabled: !custom_id });
// Link buttons are disabled for now (the live map is not built yet).
const link = (label, emoji, url) => ({ type: 2, style: 5, label, emoji, url, disabled: true });
const pad = (s, n) => s.padEnd(n, "\u00a0"); // no-break spaces are not collapsed
const utc = (ms) => new Date(ms).toISOString().replace(/^(\d+)-(\d+)-(\d+)T(\d+:\d+).*/, "$3.$2.$1 $4 UTC");

// --- APIs -------------------------------------------------------------------

const messageUrl = (env, token) =>
  `https://discord.com/api/v10/webhooks/${env.DISCORD_APP_ID}/${token}/messages/@original`;

const edit = (url, content) =>
  fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: content.slice(0, 2000) }),
  });

async function api(url, authorization, init = {}) {
  const res = await fetch(url, { ...init, headers: { authorization, "content-type": "application/json" } });
  const body = res.status === 204 ? null : await res.json();
  if (!res.ok) {
    const msg = body?.error?.message ?? body?.errors?.[0]?.message ?? body?.message ?? "unknown error";
    throw new Error(`${new URL(url).hostname} ${res.status}: ${msg}`);
  }
  return body;
}

const hetzner = (env, path, init) => api(`https://api.hetzner.cloud/v1${path}`, `Bearer ${env.HETZNER_TOKEN}`, init);
const discord = (env, path, init) => api(`https://discord.com/api/v10${path}`, `Bot ${env.DISCORD_BOT_TOKEN}`, init);
const servers = async (env) => (await hetzner(env, `/servers?label_selector=${LABEL}`)).servers;

// Point DOMAIN at ip (DNS only: Cloudflare's proxy does not carry Minecraft traffic).
async function setDns(env, ip) {
  const base = `https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/dns_records`;
  const auth = `Bearer ${env.CF_DNS_TOKEN}`;
  const { result } = await api(`${base}?type=A&name=${DOMAIN}`, auth);
  const record = JSON.stringify({ type: "A", name: DOMAIN, content: ip, ttl: 60, proxied: false });
  const id = result[0]?.id;
  await api(id ? `${base}/${id}` : base, auth, { method: id ? "PUT" : "POST", body: record });
}

// Presigned GET URL for an R2 object (AWS SigV4, query string auth).
async function presign(env, key, seconds) {
  const host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const path = `/${BUCKET}/${key.split("/").map(enc).join("/")}`;
  const time = new Date().toISOString().replace(/[-:]|\.\d+/g, ""); // 20261130T120000Z
  const day = time.slice(0, 8);
  const scope = `${day}/auto/s3/aws4_request`;
  const file = `world-${key.split("/").pop().replace(/:/g, "-")}`; // no ":" in file names on Windows
  const query = Object.entries({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${env.R2_ACCESS_KEY_ID}/${scope}`,
    "X-Amz-Date": time,
    "X-Amz-Expires": String(seconds),
    "X-Amz-SignedHeaders": "host",
    "response-content-disposition": `attachment; filename=${file}`,
  })
    .map(([k, v]) => `${enc(k)}=${enc(v)}`)
    .sort()
    .join("&");
  const request = ["GET", path, query, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(request));
  const toSign = ["AWS4-HMAC-SHA256", time, scope, toHex(digest)].join("\n");
  let k = new TextEncoder().encode(`AWS4${env.R2_SECRET_ACCESS_KEY}`);
  for (const part of [day, "auto", "s3", "aws4_request", toSign]) k = await hmac(k, part);
  return `https://${host}${path}?${query}&X-Amz-Signature=${toHex(k)}`;
}

async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
}

// RFC 3986 encoding, as SigV4 wants it.
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function listAll(bucket, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    out.push(...page.objects);
    cursor = page.truncated && page.cursor;
  } while (cursor);
  return out;
}

const get = async (env, key) => (await env.WORLD.get(key))?.text();
const json = async (env, key) => JSON.parse((await get(env, key)) ?? "null");
const put = (env, key, value) => env.WORLD.put(key, value);
const del = (env, key) => env.WORLD.delete(key);

// --- Helpers ----------------------------------------------------------------

const latest = (objects) => objects.sort((a, b) => b.uploaded - a.uploaded)[0];
const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verify(keyHex, sigHex, message) {
  if (!keyHex || !sigHex) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hex(keyHex), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hex(sigHex), new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

const hex = (s) => Uint8Array.from(s.match(/../g), (b) => parseInt(b, 16));
