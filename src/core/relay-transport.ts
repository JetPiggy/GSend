import type { RelayGrant } from "../../shared/protocol";
import type { SessionCrypto } from "./e2ee";

/**
 * Same-origin end-to-end encrypted HTTP/3 chunk relay backed by Cloudflare R2.
 *
 * Uses 4 MiB chunks with 4 concurrent HTTP/3 streams in both directions so mobile
 * cellular and firewalled links saturate available bandwidth (10x–50x faster than
 * WebRTC TURN SCTP-over-TCP) while keeping all encryption off the main thread.
 */

export const R2_CHUNK_BYTES = 8 * 1024 * 1024;
/** Desktops drive 6 parallel HTTP/3 streams; phones stay at 4 to keep RAM comfortable. */
export function r2Concurrency(): number {
  if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) return 4;
  return 6;
}
export const R2_UPLOAD_CONCURRENCY = r2Concurrency();
export const R2_DOWNLOAD_CONCURRENCY = r2Concurrency();
/**
 * How far ahead of receiver storage acks the sender may buffer encrypted chunks in R2.
 * Generous enough that a phone briefly switching to WhatsApp never stalls the sender,
 * while capping transient R2 usage per large transfer.
 */
export const R2_MAX_AHEAD_BYTES = 128 * 1024 * 1024;

const REQUEST_RETRY_LIMIT = 3;
const PROBE_TIMEOUT_MS = 3_500;

export class HttpUploadBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HttpUploadBlockedError";
  }
}

export interface R2RelayHandle {
  readonly grant: RelayGrant;
  readonly crypto: SessionCrypto;
  uploadChunk(
    fileId: string,
    index: number,
    offset: number,
    plain: ArrayBuffer,
    signal?: AbortSignal,
  ): Promise<void>;
  downloadChunk(
    fileId: string,
    index: number,
    offset: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  deleteChunk(fileId: string, index: number): void;
  purgeAll(): void;
  onHttpBlocked(): void;
}

/**
 * Fast 256-byte upload probe to verify that the current network/proxy permits
 * same-origin HTTP uploads to `/api/relay/probe`. Returns false immediately if
 * blocked (e.g. corporate DLP 403/407 or connection reset), letting the client
 * fall back cleanly to WebRTC TURN.
 */
export async function probeRelayUpload(grant: RelayGrant): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const body = new Uint8Array(256);
    crypto.getRandomValues(body);
    const res = await fetch("/api/relay/probe", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-GSend-Prefix": grant.prefix,
        "X-GSend-Token": grant.token,
      },
      body,
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function createR2RelayHandle(
  grant: RelayGrant,
  sessionCrypto: SessionCrypto,
  onBlocked: () => void,
): R2RelayHandle {
  let blockedReported = false;
  const reportBlocked = () => {
    if (blockedReported) return;
    blockedReported = true;
    onBlocked();
  };

  return {
    grant,
    crypto: sessionCrypto,

    async uploadChunk(
      fileId: string,
      index: number,
      offset: number,
      plain: ArrayBuffer,
      signal?: AbortSignal,
    ): Promise<void> {
      const aad = chunkAad(fileId, index, offset);
      const encrypted = await sessionCrypto.encryptChunk(plain, aad);
      const url = `/api/relay/chunk/${grant.prefix}/${encodeURIComponent(fileId)}/${index}`;

      let lastErr: unknown;
      for (let attempt = 0; attempt < REQUEST_RETRY_LIMIT; attempt += 1) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        try {
          const res = await fetch(url, {
            method: "PUT",
            headers: {
              "Content-Type": "application/octet-stream",
              "X-GSend-Token": grant.token,
            },
            body: encrypted,
            signal,
          });
          if (res.ok) return;
          // 403 / 407 / 413 / 451 strongly signal a proxy or policy block on HTTP uploads.
          if (res.status === 403 || res.status === 407 || res.status === 413 || res.status === 451) {
            reportBlocked();
            throw new HttpUploadBlockedError(`HTTP upload blocked (${res.status})`);
          }
          if (res.status === 401 || res.status === 503) {
            throw new Error(`Relay upload rejected (${res.status})`);
          }
          lastErr = new Error(`HTTP ${res.status}`);
        } catch (err) {
          if (err instanceof HttpUploadBlockedError) throw err;
          if ((err as DOMException)?.name === "AbortError") throw err;
          lastErr = err;
        }
        await sleep(300 * 2 ** attempt);
      }

      // If even the very first chunk cannot upload across retries, treat as HTTP blocked
      // so the client can fall back to TURN rather than stranding the user.
      if (index === 0) {
        reportBlocked();
        throw new HttpUploadBlockedError(String(lastErr));
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    },

    async downloadChunk(
      fileId: string,
      index: number,
      offset: number,
      signal?: AbortSignal,
    ): Promise<Uint8Array> {
      const url = `/api/relay/chunk/${grant.prefix}/${encodeURIComponent(fileId)}/${index}`;
      const aad = chunkAad(fileId, index, offset);

      let lastErr: unknown;
      for (let attempt = 0; attempt < REQUEST_RETRY_LIMIT; attempt += 1) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        try {
          const res = await fetch(url, {
            method: "GET",
            headers: { "X-GSend-Token": grant.token },
            cache: "no-store",
            signal,
          });
          if (res.ok) {
            const encrypted = await res.arrayBuffer();
            const plain = await sessionCrypto.decryptChunk(encrypted, aad);
            return new Uint8Array(plain);
          }
          lastErr = new Error(`HTTP ${res.status}`);
        } catch (err) {
          if ((err as DOMException)?.name === "AbortError") throw err;
          lastErr = err;
        }
        await sleep(250 * 2 ** attempt);
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    },

    deleteChunk(fileId: string, index: number): void {
      const url = `/api/relay/chunk/${grant.prefix}/${encodeURIComponent(fileId)}/${index}`;
      void fetch(url, {
        method: "DELETE",
        headers: { "X-GSend-Token": grant.token },
        keepalive: true,
      }).catch(() => undefined);
    },

    purgeAll(): void {
      const url = `/api/relay/prefix/${grant.prefix}`;
      void fetch(url, {
        method: "DELETE",
        headers: { "X-GSend-Token": grant.token },
        keepalive: true,
      }).catch(() => undefined);
    },

    onHttpBlocked: reportBlocked,
  };
}

function chunkAad(fileId: string, index: number, offset: number): string {
  return `chunk:${fileId}:${index}:${offset}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
