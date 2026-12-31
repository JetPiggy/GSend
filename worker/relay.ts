import type { RelayGrant } from "../shared/protocol";

/**
 * Same-origin end-to-end encrypted chunk relay backed by Cloudflare R2.
 *
 * The Worker never sees plaintext, filenames, or sizes: browsers encrypt every chunk
 * with AES-256-GCM before uploading, and delete each chunk as soon as it is received
 * and persisted. Routing through the same origin (`gsend.cc/api/relay/...`) avoids
 * external cloud-storage domain blocks, while keeping each chunk well below the 100 MB
 * Worker request body cap (4–8 MiB per chunk, transferred concurrently over HTTP/3).
 */

const GRANT_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024 + 65_536;
const DOMAIN_SEP = "gsend-r2-token-v1:";
const DEV_FALLBACK_SECRET = "gsend-dev-local-relay-secret";

const PREFIX_RE = /^[0-9a-f]{24,64}$/;
const FILE_ID_RE = /^[0-9a-zA-Z_-]{4,64}$/;
const INDEX_RE = /^\d{1,7}$/;

function resolveSecret(env: Env, isDev: boolean): string | null {
  const configured = env.RELAY_SECRET?.trim() || env.TURN_KEY_API_TOKEN?.trim();
  if (configured) return configured;
  return isDev ? DEV_FALLBACK_SECRET : null;
}

export function isLocalRequest(request: Request): boolean {
  const host = new URL(request.url).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/** Mint a short-lived capability scoped to one opaque R2 prefix. */
export async function mintRelayGrant(
  env: Env,
  prefix: string,
  isDev = false,
): Promise<RelayGrant | null> {
  if (!env.RELAY_BUCKET) return null;
  const secret = resolveSecret(env, isDev);
  if (!secret || !PREFIX_RE.test(prefix)) return null;

  const expiresAt = Date.now() + GRANT_TTL_MS;
  const sig = await signToken(secret, prefix, expiresAt);
  return {
    token: `${expiresAt}.${sig}`,
    prefix,
    expiresAt,
  };
}

export function randomPrefix(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Remove any leftover ciphertext chunks for a finished session. */
export async function purgeRelayPrefix(env: Env, prefix: string): Promise<void> {
  if (!env.RELAY_BUCKET || !PREFIX_RE.test(prefix)) return;
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const listed = await env.RELAY_BUCKET.list({ prefix: `${prefix}/`, limit: 500, cursor });
      if (listed.objects.length > 0) {
        await env.RELAY_BUCKET.delete(listed.objects.map((obj) => obj.key));
      }
      if (!listed.truncated) break;
      cursor = listed.cursor;
    }
  } catch {
    /* best-effort cleanup; R2 lifecycle rule catches any stragglers */
  }
}

export async function handleRelayRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (!env.RELAY_BUCKET) {
    return Response.json({ error: "relay_unavailable" }, { status: 503, headers: noStore() });
  }

  const isDev = isLocalRequest(request);
  const secret = resolveSecret(env, isDev);
  if (!secret) {
    return Response.json({ error: "relay_unavailable" }, { status: 503, headers: noStore() });
  }

  // Probe endpoint: lets the client verify in ~150ms whether the local network/proxy
  // permits HTTP uploads to this origin before committing to the R2 pipeline.
  if (url.pathname === "/api/relay/probe" && request.method === "POST") {
    const prefix = request.headers.get("X-GSend-Prefix") ?? "";
    const token = request.headers.get("X-GSend-Token") ?? "";
    if (!(await verifyToken(secret, prefix, token))) {
      return new Response("unauthorized", { status: 401, headers: noStore() });
    }
    const buf = await request.arrayBuffer();
    if (buf.byteLength > 8192) {
      return new Response("probe too large", { status: 413, headers: noStore() });
    }
    return Response.json({ ok: true, bytes: buf.byteLength }, { headers: noStore() });
  }

  // Cleanup whole prefix on session end: DELETE /api/relay/prefix/:prefix
  if (url.pathname.startsWith("/api/relay/prefix/") && request.method === "DELETE") {
    const prefix = url.pathname.slice("/api/relay/prefix/".length);
    const token = request.headers.get("X-GSend-Token") ?? "";
    if (!PREFIX_RE.test(prefix) || !(await verifyToken(secret, prefix, token))) {
      return new Response("unauthorized", { status: 401, headers: noStore() });
    }
    await purgeRelayPrefix(env, prefix);
    return new Response(null, { status: 204, headers: noStore() });
  }

  // Chunk endpoint: PUT / GET / DELETE /api/relay/chunk/:prefix/:fileId/:index
  if (url.pathname.startsWith("/api/relay/chunk/")) {
    const parts = url.pathname.slice("/api/relay/chunk/".length).split("/");
    if (parts.length !== 3) return new Response("bad request", { status: 400, headers: noStore() });

    const [prefix, fileId, index] = parts;
    if (!PREFIX_RE.test(prefix) || !FILE_ID_RE.test(fileId) || !INDEX_RE.test(index)) {
      return new Response("bad request", { status: 400, headers: noStore() });
    }

    const token = request.headers.get("X-GSend-Token") ?? "";
    if (!(await verifyToken(secret, prefix, token))) {
      return new Response("unauthorized", { status: 401, headers: noStore() });
    }

    const key = `${prefix}/${fileId}/${index}`;

    if (request.method === "PUT") {
      const lengthHeader = request.headers.get("Content-Length");
      const declared = lengthHeader ? Number(lengthHeader) : Number.NaN;
      if (Number.isFinite(declared) && declared > MAX_CHUNK_BYTES) {
        return new Response("chunk too large", { status: 413, headers: noStore() });
      }
      if (!request.body) {
        return new Response("empty body", { status: 400, headers: noStore() });
      }

      if (Number.isFinite(declared) && declared > 0) {
        await env.RELAY_BUCKET.put(key, request.body);
      } else {
        const body = await request.arrayBuffer();
        if (body.byteLength === 0 || body.byteLength > MAX_CHUNK_BYTES) {
          return new Response("invalid chunk size", { status: 413, headers: noStore() });
        }
        await env.RELAY_BUCKET.put(key, body);
      }
      return Response.json({ ok: true }, { headers: noStore() });
    }

    if (request.method === "GET") {
      const obj = await env.RELAY_BUCKET.get(key);
      if (!obj) return new Response("not found", { status: 404, headers: noStore() });
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(obj.size),
          "Cache-Control": "no-store",
        },
      });
    }

    if (request.method === "DELETE") {
      await env.RELAY_BUCKET.delete(key);
      return new Response(null, { status: 204, headers: noStore() });
    }

    return new Response("method not allowed", { status: 405, headers: noStore() });
  }

  return new Response("not found", { status: 404, headers: noStore() });
}

function noStore(): Record<string, string> {
  return { "Cache-Control": "no-store" };
}

async function signToken(secret: string, prefix: string, expiresAt: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${DOMAIN_SEP}${prefix}:${expiresAt}`),
  );
  return base64url(new Uint8Array(sig));
}

async function verifyToken(secret: string, prefix: string, token: string): Promise<boolean> {
  if (!PREFIX_RE.test(prefix) || !token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || exp <= Date.now() || !sig) return false;
  const expected = await signToken(secret, prefix, exp);
  return constantTimeEqual(sig, expected);
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
