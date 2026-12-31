import {
  CODE_LENGTH,
  ERROR_TEXT,
  isDeviceId,
  isRendezvousName,
  isValidCode,
  type ServerErrorCode,
} from "../shared/protocol";

export { SessionRoom } from "./session-room";
export { DeviceGroup } from "./device-group";
export { NearbyRoom } from "./nearby-room";
export { JoinGuard } from "./join-guard";
export { Metrics } from "./metrics";

import { handleRelayRequest, isLocalRequest } from "./relay";
import { checkRelay } from "./turn";

/** How many random codes to try before giving up on finding a free one. */
const CODE_ATTEMPTS = 8;

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/ws") return openSocket(request, env, url);
    // Only reached when no service worker is installed to intercept it; without this
    // the asset server answers a share POST with a bare 405.
    if (url.pathname === "/share") return Response.redirect(new URL("/", url).toString(), 303);

    if (url.pathname === "/api/health") return Response.json({ ok: true });

    // Says whether the relay is usable. Reveals no credential — only whether one is
    // present and what Cloudflare made of it.
    if (url.pathname === "/api/relay") {
      // A status endpoint that can be cached reports the past, which is worse than
      // reporting nothing: it hid a working relay behind a stale failure.
      return Response.json(
        { ...(await checkRelay(env)), r2Configured: Boolean(env.RELAY_BUCKET) },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (url.pathname.startsWith("/api/relay/")) {
      return handleRelayRequest(request, env, url);
    }

    // Public on purpose: these are anonymous counts with nothing to protect, and
    // showing them is part of being honest about what this service records.
    if (url.pathname === "/api/stats") {
      const metrics = env.METRICS.get(env.METRICS.idFromName("global"));
      return Response.json(await metrics.summary());
    }
    if (url.pathname.startsWith("/api/")) return new Response("not found", { status: 404 });

    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

async function openSocket(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("expected a WebSocket upgrade", { status: 426 });
  }

  switch (url.searchParams.get("role")) {
    case "host":
      return openHost(request, env);
    case "guest":
      return openGuest(request, env, url);
    case "resume":
      return openResume(request, env, url);
    case "rendezvous":
      return openRendezvous(request, env, url);
    case "nearby":
      return openNearby(request, env);
    default:
      return rejectSocket("bad_request");
  }
}

async function openHost(request: Request, env: Env): Promise<Response> {
  const dev = isLocalRequest(request) ? "&dev=1" : "";
  // The code is the Durable Object's name, so claiming one means asking that
  // object whether it is free. Collisions just cost another round trip.
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    const code = randomCode();
    const room = env.SESSION.get(env.SESSION.idFromName(code));
    const response = await room.fetch(
      new Request(`https://session/host?code=${code}${dev}`, request),
    );
    if (response.status === 101) return response;
  }
  return rejectSocket("no_capacity");
}

async function openGuest(request: Request, env: Env, url: URL): Promise<Response> {
  const code = url.searchParams.get("code") ?? "";
  if (!isValidCode(code)) return rejectSocket("bad_request");

  const ip = request.headers.get("CF-Connecting-IP") ?? "anonymous";
  const guard = env.JOIN_GUARD.get(env.JOIN_GUARD.idFromName(ip));
  if (!(await guard.consume())) return rejectSocket("rate_limited");

  const room = env.SESSION.get(env.SESSION.idFromName(code));
  return room.fetch(new Request("https://session/guest", request));
}

async function openResume(request: Request, env: Env, url: URL): Promise<Response> {
  const code = url.searchParams.get("code") ?? "";
  const key = url.searchParams.get("key") ?? "";
  const as = url.searchParams.get("as") ?? "";
  if (!isValidCode(code) || !key || (as !== "host" && as !== "guest")) {
    return rejectSocket("bad_request");
  }

  const room = env.SESSION.get(env.SESSION.idFromName(code));
  return room.fetch(
    new Request(`https://session/resume?as=${as}&key=${encodeURIComponent(key)}`, request),
  );
}

/**
 * Paired devices address their room by a name they derive from a shared secret, so
 * there is nothing here to guess and nothing to rate limit: an attacker without the
 * secret cannot name a room that anyone is in. The per-IP guard is deliberately not
 * applied, because it would spend a device's budget on its own reconnects.
 */
async function openRendezvous(request: Request, env: Env, url: URL): Promise<Response> {
  const room = url.searchParams.get("room") ?? "";
  const device = url.searchParams.get("device") ?? "";
  if (!isRendezvousName(room) || !isDeviceId(device)) return rejectSocket("bad_request");

  const dev = isLocalRequest(request) ? "&dev=1" : "";
  const group = env.DEVICE_GROUP.get(env.DEVICE_GROUP.idFromName(room));
  return group.fetch(new Request(`https://group/join?device=${device}${dev}`, request));
}

/**
 * Same-network nearby discovery room (docs/nearby-discovery.md).
 * Groups by Cloudflare-supplied IPv4 /32 or IPv6 /64, HMAC-hashed so raw IPs never
 * enter Durable Object names or logs. Never trusts client-supplied addresses.
 */
async function openNearby(request: Request, env: Env): Promise<Response> {
  const roomKey = await nearbyRoomKey(request, env);
  if (!roomKey) return rejectSocket("bad_request");
  const room = env.NEARBY.get(env.NEARBY.idFromName(roomKey));
  return room.fetch(new Request("https://nearby/join", request));
}

async function nearbyRoomKey(request: Request, env: Env): Promise<string | null> {
  const isDev = isLocalRequest(request);
  const rawIp =
    request.headers.get("CF-Connecting-IPv6")?.trim() ||
    request.headers.get("CF-Connecting-IP")?.trim() ||
    (isDev ? "127.0.0.1" : "");
  if (!rawIp) return null;

  const normalized = normalizeNetworkIp(rawIp);
  if (!normalized) return null;

  const secret =
    env.NEARBY_KEY?.trim() ||
    env.RELAY_SECRET?.trim() ||
    env.TURN_KEY_API_TOKEN?.trim() ||
    (isDev ? "gsend-dev-local-nearby-key" : "");
  if (!secret) return null;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`gsend-nearby-v1:${normalized}`),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** IPv4 -> `4:a.b.c.d`, IPv4-mapped IPv6 -> `4:a.b.c.d`, IPv6 -> `6:h0:h1:h2:h3` (/64 prefix). */
function normalizeNetworkIp(raw: string): string | null {
  const ip = raw.toLowerCase().trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return `4:${ip}`;
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return `4:${mapped[1]}`;

  if (!ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (full.length !== 8) return null;
  const prefix = full.slice(0, 4).map((h) => h.padStart(4, "0")).join(":");
  return `6:${prefix}`;
}

/**
 * A plain 4xx makes the browser report an opaque "connection failed", so errors
 * that a real user can hit are delivered over an accepted socket instead.
 */
function rejectSocket(code: ServerErrorCode): Response {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  server.accept();
  server.send(JSON.stringify({ t: "error", code, message: ERROR_TEXT[code] }));
  server.close(4000, code);
  return new Response(null, { status: 101, webSocket: client });
}

function randomCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const max = 10 ** CODE_LENGTH;
  return String(buf[0] % max).padStart(CODE_LENGTH, "0");
}
