/**
 * Same-network nearby discovery client (docs/nearby-discovery.md Proposal B).
 *
 * Only connects while the home screen is open in the foreground and active within the
 * last 10 minutes, and when the user has "Show this device nearby" enabled (default on).
 * Clicking a nearby animal starts an ordinary 4-digit code session and delivers that
 * code to the chosen peer, which only joins after the person confirms the code matches.
 */
import {
  NEARBY_OFFER_TTL_MS,
  type NearbyClientMessage,
  type NearbyLabel,
  type NearbyPeer,
  type NearbyServerMessage,
} from "../../shared/protocol";
import { Heartbeat } from "./heartbeat";

const PREF_KEY = "gsend.nearby";
const BACKGROUND_GRACE_MS = 60_000;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const MIN_RETRY_MS = 1_500;
const MAX_RETRY_MS = 30_000;
const CROWDED_CODE = 4005;

export interface NearbyOffer {
  from: string;
  label: NearbyLabel;
  code: string;
  expiresAt: number;
}

export interface NearbySnapshot {
  enabled: boolean;
  self: NearbyLabel | null;
  peers: NearbyPeer[];
  crowded: boolean;
  idleExpired: boolean;
  offer: NearbyOffer | null;
}

export interface NearbyHandlers {
  onChange(state: NearbySnapshot): void;
  onDeclined(peerId: string): void;
}

export class NearbyLink {
  private socket: WebSocket | null = null;
  private enabled = loadEnabled();
  private homeVisible = false;
  private keepAliveForOffer = false;
  private self: NearbyLabel | null = null;
  private peers: NearbyPeer[] = [];
  private crowded = false;
  private idleExpired = false;
  private offer: NearbyOffer | null = null;
  private offerTimer: ReturnType<typeof setTimeout> | null = null;
  private rejectedSources = new Set<string>();
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private bgTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivity = Date.now();
  private readonly heartbeat = new Heartbeat((socket) => this.dropDead(socket));

  constructor(private readonly handlers: NearbyHandlers) {
    if (typeof window !== "undefined") {
      const bump = () => this.recordActivity();
      window.addEventListener("pointerdown", bump, { passive: true });
      window.addEventListener("keydown", bump, { passive: true });
      document.addEventListener("visibilitychange", () => this.onVisibility());
    }
  }

  snapshot(): NearbySnapshot {
    return {
      enabled: this.enabled,
      self: this.self,
      peers: this.peers,
      crowded: this.crowded,
      idleExpired: this.idleExpired,
      offer: this.offer,
    };
  }

  /** Whether the app is currently on the idle home screen. */
  setHomeActive(active: boolean): void {
    if (this.homeVisible === active) return;
    this.homeVisible = active;
    if (active) this.recordActivity();
    else this.clearOffer();
    this.sync();
  }

  /** Temporarily keep the socket open long enough to send an offer after creating a code. */
  holdForOffer(hold: boolean): void {
    this.keepAliveForOffer = hold;
    this.sync();
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    try {
      localStorage.setItem(PREF_KEY, enabled ? "1" : "0");
    } catch {
      /* private browsing */
    }
    if (!enabled) this.clearOffer();
    else {
      this.idleExpired = false;
      this.lastActivity = Date.now();
    }
    this.sync();
    this.emit();
  }

  /** Re-enter the nearby room after the 10-minute inactivity timeout. */
  resume(): void {
    this.idleExpired = false;
    this.lastActivity = Date.now();
    this.sync();
    this.emit();
  }

  sendOffer(to: string, code: string): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.sendRaw({ t: "offer", to, code });
    return true;
  }

  declineOffer(): void {
    const current = this.offer;
    if (!current) return;
    this.rejectedSources.add(current.from);
    this.sendRaw({ t: "decline", to: current.from });
    this.clearOffer();
    this.emit();
  }

  consumeOffer(): NearbyOffer | null {
    const current = this.offer;
    if (!current || current.expiresAt <= Date.now()) {
      this.clearOffer();
      this.emit();
      return null;
    }
    this.clearOffer();
    this.emit();
    return current;
  }

  private shouldConnect(): boolean {
    if (!this.enabled) return false;
    if (this.keepAliveForOffer) return true;
    if (!this.homeVisible) return false;
    if (this.idleExpired) return false;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
    return true;
  }

  private onVisibility(): void {
    if (document.visibilityState === "visible") {
      if (this.bgTimer) {
        clearTimeout(this.bgTimer);
        this.bgTimer = null;
      }
      if (this.homeVisible && !this.idleExpired) {
        this.recordActivity();
        if (this.socket?.readyState === WebSocket.OPEN) this.heartbeat.wake();
        else this.sync();
      }
      return;
    }
    // Leave after 60s in background so brief file pickers don't churn our label.
    if (this.bgTimer) clearTimeout(this.bgTimer);
    this.bgTimer = setTimeout(() => {
      this.bgTimer = null;
      if (document.visibilityState === "hidden" && !this.keepAliveForOffer) {
        this.disconnect();
        this.emit();
      }
    }, BACKGROUND_GRACE_MS);
  }

  private recordActivity(): void {
    this.lastActivity = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.homeVisible || !this.enabled) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (Date.now() - this.lastActivity < IDLE_TIMEOUT_MS - 1_000) return;
      if (!this.homeVisible) return;
      this.idleExpired = true;
      this.disconnect();
      this.emit();
    }, IDLE_TIMEOUT_MS);
  }

  private sync(): void {
    if (this.shouldConnect()) {
      if (!this.socket || this.socket.readyState > WebSocket.OPEN) this.connect();
    } else {
      this.disconnect();
    }
  }

  private connect(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.release();
    if (typeof location === "undefined") return;

    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${scheme}//${location.host}/api/ws?role=nearby`);
    this.socket = socket;
    this.crowded = false;

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      this.heartbeat.watch(socket);
    });

    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      if (this.heartbeat.handle(event.data)) return;
      if (typeof event.data !== "string") return;
      try {
        this.onMessage(JSON.parse(event.data) as NearbyServerMessage);
      } catch {
        /* ignore malformed frames */
      }
    });

    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.heartbeat.stop();
      this.self = null;
      this.peers = [];
      if (event.code === CROWDED_CODE) {
        this.crowded = true;
        this.emit();
        return;
      }
      this.emit();
      if (this.shouldConnect()) this.scheduleRetry();
    });

    socket.addEventListener("error", () => {
      /* close fires next */
    });
  }

  private onMessage(msg: NearbyServerMessage): void {
    switch (msg.t) {
      case "nearby":
        this.crowded = false;
        this.self = msg.self;
        this.peers = msg.peers;
        this.emit();
        break;
      case "joined":
        if (!this.peers.some((p) => p.id === msg.peer.id)) {
          this.peers = [...this.peers, msg.peer];
          this.emit();
        }
        break;
      case "left":
        this.peers = this.peers.filter((p) => p.id !== msg.peer);
        if (this.offer?.from === msg.peer) this.clearOffer();
        this.emit();
        break;
      case "offer":
        // One prompt at a time, never from a source already declined in this visit.
        if (this.offer || this.rejectedSources.has(msg.from)) return;
        this.offer = {
          from: msg.from,
          label: msg.label,
          code: msg.code,
          expiresAt: Date.now() + NEARBY_OFFER_TTL_MS,
        };
        this.offerTimer = setTimeout(() => {
          this.offerTimer = null;
          this.clearOffer();
          this.emit();
        }, NEARBY_OFFER_TTL_MS);
        this.emit();
        break;
      case "declined":
        this.handlers.onDeclined(msg.peer);
        break;
      case "crowded":
        this.crowded = true;
        this.self = null;
        this.peers = [];
        this.emit();
        break;
      case "error":
        this.socket?.close();
        break;
    }
  }

  private clearOffer(): void {
    if (this.offerTimer) clearTimeout(this.offerTimer);
    this.offerTimer = null;
    this.offer = null;
  }

  private sendRaw(msg: NearbyClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(msg));
    }
  }

  private disconnect(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.release();
    this.self = null;
    this.peers = [];
    this.crowded = false;
  }

  private release(): void {
    const socket = this.socket;
    this.socket = null;
    this.heartbeat.stop();
    if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000, "left nearby");
  }

  private dropDead(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.release();
    this.self = null;
    this.peers = [];
    this.emit();
    if (this.shouldConnect()) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    const delay = Math.min(MIN_RETRY_MS * 2 ** this.attempt, MAX_RETRY_MS);
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.shouldConnect()) this.connect();
    }, delay);
  }

  private emit(): void {
    this.handlers.onChange(this.snapshot());
  }
}

function loadEnabled(): boolean {
  try {
    return localStorage.getItem(PREF_KEY) !== "0";
  } catch {
    return true;
  }
}
