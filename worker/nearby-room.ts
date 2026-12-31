import { DurableObject } from "cloudflare:workers";
import {
  ERROR_TEXT,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  MAX_SIGNAL_BYTES,
  NEARBY_ANIMAL_COUNT,
  NEARBY_CAP,
  NEARBY_COLOR_COUNT,
  NEARBY_OFFERS_PER_MINUTE,
  isValidCode,
  type NearbyClientMessage,
  type NearbyLabel,
  type NearbyPeer,
  type NearbyServerMessage,
  type ServerErrorCode,
} from "../shared/protocol";

const REJECT_TAG = "reject";
const SILENT = 4004;
const SILENT_AFTER_MS = 120_000;
const RATE_WINDOW_MS = 60_000;

interface MemberAttachment {
  id: string;
  label: NearbyLabel;
  /** Timestamps of offers sent in the last minute for per-socket rate limiting. */
  offers?: number[];
  gone?: true;
}

/**
 * In-memory presence room for foreground home screens on the same public network
 * (IPv4 /32 or IPv6 /64, hashed by the Worker before reaching here).
 *
 * Writes nothing to Durable Object storage: the moment the last screen closes or
 * backgrounds, the room holds zero state. Members see only random colour+animal labels,
 * never device names or identifiers, and joining still requires the receiver to accept
 * after comparing the 4-digit code.
 */
export class NearbyRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/join") return new Response("not found", { status: 404 });

    this.retireSilent();
    const active = this.liveMembers();

    if (active.length >= NEARBY_CAP) {
      const { server, response } = this.acceptSocket(REJECT_TAG);
      send(server, { t: "crowded" });
      try {
        server.close(4005, "crowded");
      } catch {
        /* already gone */
      }
      return response;
    }

    const id = randomHandle();
    const label = pickUniqueLabel(active.map((m) => m.meta.label));
    const peers: NearbyPeer[] = active.map((m) => ({ id: m.meta.id, label: m.meta.label }));

    const { server, response } = this.acceptSocket(id);
    server.serializeAttachment({ id, label } satisfies MemberAttachment);

    send(server, { t: "nearby", self: label, peers });
    this.broadcast({ t: "joined", peer: { id, label } }, id);
    return response;
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string" || raw.length > MAX_SIGNAL_BYTES) return;
    const sender = readAttachment(ws);
    if (!sender || sender.gone) return;

    let msg: NearbyClientMessage;
    try {
      msg = JSON.parse(raw) as NearbyClientMessage;
    } catch {
      return;
    }

    if (msg.t === "offer") {
      if (typeof msg.to !== "string" || msg.to === sender.id || !isValidCode(msg.code)) return;
      const now = Date.now();
      const recent = (sender.offers ?? []).filter((at) => now - at < RATE_WINDOW_MS);
      if (recent.length >= NEARBY_OFFERS_PER_MINUTE) return;
      recent.push(now);
      ws.serializeAttachment({ ...sender, offers: recent } satisfies MemberAttachment);

      this.retireSilent(sender.id);
      const target = this.findMember(msg.to);
      if (!target) return;
      send(target.ws, { t: "offer", from: sender.id, label: sender.label, code: msg.code });
      return;
    }

    if (msg.t === "decline") {
      if (typeof msg.to !== "string" || msg.to === sender.id) return;
      const target = this.findMember(msg.to);
      if (!target) return;
      send(target.ws, { t: "declined", peer: sender.id });
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.announceDeparture(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.announceDeparture(ws);
  }

  private announceDeparture(ws: WebSocket): void {
    const meta = readAttachment(ws);
    if (!meta || meta.gone) return;
    ws.serializeAttachment({ ...meta, gone: true } satisfies MemberAttachment);
    this.broadcast({ t: "left", peer: meta.id }, meta.id);
  }

  private retireSilent(exceptId?: string): void {
    const now = Date.now();
    for (const { ws, meta } of this.liveMembers()) {
      if (meta.id === exceptId) continue;
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (!lastPing || now - lastPing.getTime() < SILENT_AFTER_MS) continue;

      ws.serializeAttachment({ ...meta, gone: true } satisfies MemberAttachment);
      try {
        ws.close(SILENT, "stopped answering");
      } catch {
        /* already gone */
      }
      this.broadcast({ t: "left", peer: meta.id }, meta.id);
    }
  }

  private liveMembers(): Array<{ ws: WebSocket; meta: MemberAttachment }> {
    const result: Array<{ ws: WebSocket; meta: MemberAttachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const tag = this.ctx.getTags(ws)[0];
      if (!tag || tag === REJECT_TAG) continue;
      const meta = readAttachment(ws);
      if (!meta || meta.gone) continue;
      result.push({ ws, meta });
    }
    return result;
  }

  private findMember(id: string): { ws: WebSocket; meta: MemberAttachment } | null {
    for (const ws of this.ctx.getWebSockets(id)) {
      const meta = readAttachment(ws);
      if (meta && !meta.gone) return { ws, meta };
    }
    return null;
  }

  private broadcast(msg: NearbyServerMessage, exceptId: string): void {
    for (const { ws, meta } of this.liveMembers()) {
      if (meta.id === exceptId) continue;
      send(ws, msg);
    }
  }

  private acceptSocket(tag: string): { server: WebSocket; response: Response } {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [tag]);
    return { server, response: new Response(null, { status: 101, webSocket: client }) };
  }

  /** Unused right now; kept consistent with SessionRoom/DeviceGroup error handling. */
  protected rejectSocket(code: ServerErrorCode): Response {
    const { server, response } = this.acceptSocket(REJECT_TAG);
    send(server, { t: "error", code, message: ERROR_TEXT[code] });
    try {
      server.close(4000, code);
    } catch {
      /* already gone */
    }
    return response;
  }
}

function readAttachment(ws: WebSocket): MemberAttachment | null {
  const raw: unknown = ws.deserializeAttachment();
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<MemberAttachment>;
  if (typeof candidate.id !== "string" || !candidate.label) return null;
  return candidate as MemberAttachment;
}

function pickUniqueLabel(used: NearbyLabel[]): NearbyLabel {
  const taken = new Set(used.map((l) => `${l.color}:${l.animal}`));
  const total = NEARBY_COLOR_COUNT * NEARBY_ANIMAL_COUNT;
  const buf = new Uint32Array(2);
  for (let attempt = 0; attempt < 24; attempt += 1) {
    crypto.getRandomValues(buf);
    const color = buf[0] % NEARBY_COLOR_COUNT;
    const animal = buf[1] % NEARBY_ANIMAL_COUNT;
    if (!taken.has(`${color}:${animal}`)) return { color, animal };
  }
  for (let i = 0; i < total; i += 1) {
    const color = Math.floor(i / NEARBY_ANIMAL_COUNT);
    const animal = i % NEARBY_ANIMAL_COUNT;
    if (!taken.has(`${color}:${animal}`)) return { color, animal };
  }
  return { color: 0, animal: 0 };
}

function randomHandle(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function send(ws: WebSocket, msg: NearbyServerMessage): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* socket already closing */
  }
}
