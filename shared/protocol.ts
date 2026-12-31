/**
 * Wire protocol between the browser app and the Cloudflare Worker signalling server.
 * Shared by `worker/` and `src/` so both sides cannot drift apart.
 */

export const CODE_LENGTH = 4;

/** How long a freshly created code stays joinable (PLAN.md §2). */
export const CODE_TTL_MS = 60_000;

/**
 * How long a paired session is kept alive with no sockets attached.
 * This is what makes resume-after-network-switch possible: the code is long gone,
 * but the session (and its keys) survive for this window.
 */
export const RESUME_GRACE_MS = 5 * 60_000;

/** A paired session with no traffic at all is reaped after this long. */
export const SESSION_IDLE_MS = 60 * 60_000;

/** Brute-force guard for the 4-digit code, per client IP. */
export const JOIN_ATTEMPT_LIMIT = 12;
export const JOIN_ATTEMPT_WINDOW_MS = 60_000;

/** Signalling payloads are SDP and ICE candidates only; anything larger is abuse. */
export const MAX_SIGNAL_BYTES = 64 * 1024;

/**
 * Liveness probe on every signalling socket. The Durable Objects answer it with an
 * automatic response, which costs no wake-up there, and both are bare strings rather
 * than JSON so an older peer of either kind simply ignores them.
 */
export const HEARTBEAT_PING = "ping";
export const HEARTBEAT_PONG = "pong";

// --- paired devices ---------------------------------------------------------

/**
 * How long one derived rendezvous name stays in use. Deriving it once and for all
 * would hand the server a permanent identifier for a person's set of devices; rotating
 * it means the name says nothing beyond "these sockets belong together right now".
 *
 * The window is long because devices only agree by having roughly the same clock, and
 * short because that is the whole point. Six hours is far more than browser clock skew
 * and far less than a useful tracking horizon.
 */
export const GROUP_WINDOW_MS = 6 * 60 * 60_000;

/** Domain separator, so the derived name can never collide with another use of the key. */
export const RENDEZVOUS_LABEL = "gsend-rendezvous-v1:";

/** A rendezvous room holds one person's devices, not a crowd. */
export const MAX_GROUP_DEVICES = 8;

/** Rendezvous names are a full HMAC-SHA256 in hex; device ids are a truncated hash. */
export function isRendezvousName(name: string): boolean {
  return /^[0-9a-f]{64}$/.test(name);
}

export function isDeviceId(id: string): boolean {
  return /^[0-9a-f]{16}$/.test(id);
}

/** Who else is in the rendezvous room. Identity is proved peer to peer, not here. */
export interface GroupPeer {
  id: string;
}

export type GroupServerMessage =
  /** Sent on arrival: everyone already in the room. */
  | { t: "group"; self: string; peers: GroupPeer[] }
  | { t: "joined"; peer: GroupPeer }
  | { t: "left"; peer: string }
  | { t: "from"; peer: string; data: unknown }
  | { t: "ice"; iceServers: IceServer[] }
  | { t: "relay-grant"; grant: RelayGrant | null }
  | { t: "error"; code: ServerErrorCode; message: string };

export type GroupClientMessage =
  | { t: "to"; peer: string; data: unknown }
  | { t: "ice" }
  | { t: "relay-grant"; peer?: string }
  /** The same anonymous count a code session reports, sent by one side of a device session. */
  | { t: "stat"; outcome: ConnectionOutcome; path: ConnectionPath };

// --- nearby discovery (same-network foreground home screens) ----------------

export const NEARBY_CAP = 10;
export const NEARBY_OFFER_TTL_MS = 30_000;
export const NEARBY_OFFERS_PER_MINUTE = 6;
export const NEARBY_COLOR_COUNT = 12;
export const NEARBY_ANIMAL_COUNT = 16;

export interface NearbyLabel {
  color: number;
  animal: number;
}

export interface NearbyPeer {
  id: string;
  label: NearbyLabel;
}

export type NearbyServerMessage =
  | { t: "nearby"; self: NearbyLabel; peers: NearbyPeer[] }
  | { t: "joined"; peer: NearbyPeer }
  | { t: "left"; peer: string }
  | { t: "offer"; from: string; label: NearbyLabel; code: string }
  | { t: "declined"; peer: string }
  | { t: "crowded" }
  | { t: "error"; code: ServerErrorCode; message: string };

export type NearbyClientMessage =
  | { t: "offer"; to: string; code: string }
  | { t: "decline"; to: string };

/** Short-lived capability for same-origin E2EE R2 chunk relay. */
export interface RelayGrant {
  token: string;
  prefix: string;
  expiresAt: number;
}

export type Role = "host" | "guest";

export type ServerErrorCode =
  | "code_not_found"
  | "code_expired"
  | "session_full"
  | "bad_key"
  | "rate_limited"
  | "no_capacity"
  | "bad_request";

/** Why a room shut down, as a code so each side can phrase it in its own language. */
export type ClosedReason = "peer-left" | "idle";

export type ServerMessage =
  | {
      t: "hello";
      role: Role;
      code: string;
      sessionKey: string;
      joinExpiresAt: number;
      peerPresent: boolean;
    }
  | { t: "peer-joined" }
  | { t: "peer-left" }
  | { t: "peer-resumed" }
  | { t: "signal"; data: unknown }
  | { t: "ice"; iceServers: IceServer[] }
  | { t: "relay-grant"; grant: RelayGrant | null }
  | { t: "code-expired" }
  | { t: "closed"; reason: ClosedReason }
  | { t: "error"; code: ServerErrorCode; message: string };

export type ConnectionOutcome = "connected" | "failed";

/**
 * How the two browsers ended up talking. `lan` means both candidates were local, so
 * the devices were on the same network; `internet` means hole punching across NATs
 * actually worked. The ratio of these to `failed` is the evidence for whether this
 * project ever needs to pay for a TURN relay (PLAN.md §3.2).
 */
export type ConnectionPath = "lan" | "internet" | "relay-r2" | "relay" | "unknown";

export function isConnectionOutcome(value: unknown): value is ConnectionOutcome {
  return value === "connected" || value === "failed";
}

export function isConnectionPath(value: unknown): value is ConnectionPath {
  return (
    value === "lan" ||
    value === "internet" ||
    value === "relay-r2" ||
    value === "relay" ||
    value === "unknown"
  );
}

/** What a browser needs to hand to RTCPeerConnection. */
export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type ClientMessage =
  | { t: "signal"; data: unknown }
  /** Ask the room for relay credentials; the socket is already authenticated. */
  | { t: "ice" }
  /** Ask the room for a short-lived same-origin E2EE R2 relay grant. */
  | { t: "relay-grant" }
  | { t: "stat"; outcome: ConnectionOutcome; path: ConnectionPath }
  | { t: "bye" };

export interface DayCounts {
  connectedLan: number;
  connectedInternet: number;
  /** Hole punching failed and encrypted chunks rode the fast HTTP/3 R2 pipeline. */
  connectedRelayR2?: number;
  /** Hole punching failed and the bytes went through the TURN relay. */
  connectedRelay: number;
  connectedUnknown: number;
  failed: number;
}

export const EMPTY_DAY: DayCounts = {
  connectedLan: 0,
  connectedInternet: 0,
  connectedRelayR2: 0,
  connectedRelay: 0,
  connectedUnknown: 0,
  failed: 0,
};

export function isValidCode(code: string): boolean {
  return new RegExp(`^[0-9]{${CODE_LENGTH}}$`).test(code);
}

export const ERROR_TEXT: Record<ServerErrorCode, string> = {
  code_not_found: "That code does not exist. Check the digits and try again.",
  code_expired: "That code has expired. Ask for a fresh one.",
  session_full: "That code has already been used by another device.",
  bad_key: "This session could not be resumed.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  no_capacity: "The server is busy right now. Try again in a moment.",
  bad_request: "Malformed request.",
};
