import type { PeerChannels } from "./peer";
import {
  HEADER_BYTES,
  decodeHeader,
  encodeHeader,
  type CancelCode,
  type FileMeta,
  type PeerControl,
  type TransferProblem,
} from "./protocol";
import {
  HttpUploadBlockedError,
  R2_CHUNK_BYTES,
  R2_DOWNLOAD_CONCURRENCY,
  R2_MAX_AHEAD_BYTES,
  R2_UPLOAD_CONCURRENCY,
  type R2RelayHandle,
} from "./relay-transport";
import type { StoredTransfer } from "./session-store";
import {
  UNLIMITED,
  canAccept,
  createCompletedSink,
  createSink,
  maxFileBytes,
  prepareStorage,
  readCompleted,
  reopenSink,
  type FileSink,
} from "./sink";
import type { SavableFile } from "./save";

/** How much of the source file to pull into memory at a time before framing it. */
const READ_BLOCK_BYTES = 4 * 1024 * 1024;

/**
 * Backpressure for WebRTC DataChannel: lower watermarks avoid multi-second cancel lag
 * and SCTP bufferbloat while still saturating 100+ MB/s LAN pipes.
 */
const HIGH_WATER_BYTES = 3 * 1024 * 1024;
const LOW_WATER_BYTES = 512 * 1024;

const ACK_INTERVAL_BYTES = 512 * 1024;
const ACK_INTERVAL_MS = 250;
/**
 * The most the sender lets run ahead of what the receiver has put on storage. Well
 * above what a normal link keeps in flight (the channel buffer above, the receiver's
 * write batch, a round trip of acks), so it only binds when the receiving disk is the
 * slower end — and then the difference waits on the sender's disk, not in the
 * receiver's memory.
 */
const ACK_WINDOW_BYTES = 32 * 1024 * 1024;
/** Backstop so a stalled channel can never hang the send loop indefinitely. */
const DRAIN_TIMEOUT_MS = 5_000;

export type TransferStatus = "pending" | "active" | "paused" | "done" | "cancelled" | "error";
export type Direction = "send" | "receive";

export interface TransferView {
  id: string;
  /** Monotonic session order (#1, #2, #3...) so items never tie or jump. */
  seq: number;
  name: string;
  size: number;
  mime: string;
  transferred: number;
  status: TransferStatus;
  direction: Direction;
  problem?: TransferProblem;
  downloadUrl?: string;
  /** Inline thumbnail URL for image transfers (outgoing File or finished incoming Blob). */
  previewUrl?: string;
  /** The person has already saved this one from browser storage, on its own or with the rest. */
  downloaded?: boolean;
  /** Set when the file went straight into the person's own folder, under this name. */
  savedAs?: string;
  startedAt: number;
  updatedAt: number;
}

export interface TextMessage {
  id: string;
  seq: number;
  body: string;
  at: number;
  mine: boolean;
}

interface OutgoingTransfer {
  seq: number;
  meta: FileMeta;
  file: File;
  batchId: string;
  sent: number;
  /** What the receiver reports as stored; the pump keeps within a window of it. */
  acked: number;
  status: TransferStatus;
  problem?: TransferProblem;
  previewUrl?: string;
  startedAt: number;
  updatedAt: number;
  /** Set when transport dropped: the sender must not resume until the receiver reports its offset. */
  awaitingResume: boolean;
  /** Abort in-flight HTTP chunk uploads on cancel or transport switch. */
  abortController?: AbortController;
  /** Releases the pump from whatever it is waiting on; it re-checks why before going on. */
  wake?: () => void;
}

interface R2ChunkNotice {
  index: number;
  offset: number;
  length: number;
}

interface IncomingR2State {
  queue: R2ChunkNotice[];
  seen: Set<number>;
  inFlight: number;
  ready: Map<number, { offset: number; data: Uint8Array }>;
  abortController: AbortController;
}

interface IncomingTransfer {
  seq: number;
  meta: FileMeta;
  sink: FileSink;
  received: number;
  /** How much of `received` storage has confirmed; the gap is held in memory meanwhile. */
  written: number;
  status: TransferStatus;
  problem?: TransferProblem;
  downloadUrl?: string;
  previewUrl?: string;
  /** Kept beside the URL so a batch can be shared without an await in the way. */
  blob?: Blob;
  downloaded: boolean;
  savedAs?: string;
  startedAt: number;
  updatedAt: number;
  lastAckAt: number;
  lastAckBytes: number;
  /** A held-back ack, sent once the throttle allows. */
  ackTimer?: ReturnType<typeof setTimeout>;
  /** State for concurrent E2EE R2 chunk downloads. */
  r2?: IncomingR2State;
}

type TransportBinding =
  | { kind: "webrtc"; channels: PeerChannels }
  | { kind: "r2"; relay: R2RelayHandle };

export interface TransferCallbacks {
  sendControl(msg: PeerControl): boolean;
  onChange(): void;
  onText(msg: TextMessage): void;
  /** Fired when the set of in-flight transfers changes and is worth persisting. */
  onTransfersChanged(): void;
  /** Fired whenever the boolean "at least one transfer is actively moving" flips (for WakeLock). */
  onActiveChange?(active: boolean): void;
  /** Fired on the receiver when an incoming file exceeds browser storage quota. */
  onTooLargeRejected?(): void;
}

function isPreviewableImage(mime: string, name: string): boolean {
  if (mime.startsWith("image/") && !mime.includes("svg")) return true;
  return /\.(png|jpe?g|webp|gif|avif|heic)$/i.test(name);
}

export class TransferEngine {
  private transport: TransportBinding | null = null;
  private attachWaiters: Array<() => void> = [];
  private nextWireId = 1;
  private nextSeq = 1;
  private wasActive = false;
  /** Remote device's reported receive limit: undefined = unknown, null = unlimited disk. */
  private peerMaxReceiveBytes: number | null | undefined = undefined;

  private readonly outgoing = new Map<string, OutgoingTransfer>();
  private readonly incoming = new Map<string, IncomingTransfer>();
  /** Binary frames carry the compact wire id, so incoming frames resolve through this. */
  private readonly wireIndex = new Map<number, string>();
  /** Sends that a reload destroyed; the peer is told to stop waiting once reattached. */
  private lostOutgoing: string[] = [];

  constructor(private readonly callbacks: TransferCallbacks) {}

  /**
   * Rebuild in-flight receives after a reload. The bytes are still in the
   * origin-private filesystem, so only the bookkeeping has to come back.
   */
  async restore(incoming: StoredTransfer[], lostOutgoing: string[]): Promise<void> {
    this.lostOutgoing = [...lostOutgoing];
    const now = Date.now();

    for (const stored of incoming) {
      const meta: FileMeta = {
        id: stored.id,
        wireId: stored.wireId,
        name: stored.name,
        size: stored.size,
        mime: stored.mime,
      };

      if (stored.savedAs) {
        if (!stored.done) continue;
        this.incoming.set(stored.id, {
          seq: this.nextSeq++,
          meta,
          sink: createCompletedSink(stored.savedAs),
          received: stored.size,
          written: stored.size,
          status: "done",
          downloaded: false,
          savedAs: stored.savedAs,
          startedAt: now,
          updatedAt: now,
          lastAckAt: 0,
          lastAckBytes: 0,
        });
        continue;
      }

      if (stored.done) {
        const blob = await readCompleted(stored.id, stored.mime);
        if (!blob) continue;
        const downloadUrl = URL.createObjectURL(blob);
        this.incoming.set(stored.id, {
          seq: this.nextSeq++,
          meta,
          sink: createCompletedSink(),
          received: stored.size,
          written: stored.size,
          status: "done",
          downloadUrl,
          previewUrl: isPreviewableImage(stored.mime, stored.name) ? downloadUrl : undefined,
          blob,
          downloaded: stored.downloaded ?? false,
          startedAt: now,
          updatedAt: now,
          lastAckAt: 0,
          lastAckBytes: 0,
        });
        continue;
      }

      const reopened = await reopenSink(stored.id);
      if (!reopened) continue;

      const received = Math.min(reopened.received, stored.size);
      this.incoming.set(stored.id, {
        seq: this.nextSeq++,
        meta,
        sink: reopened.sink,
        received,
        written: received,
        status: "paused",
        downloaded: false,
        startedAt: now,
        updatedAt: now,
        lastAckAt: 0,
        lastAckBytes: 0,
      });
      this.wireIndex.set(stored.wireId, stored.id);
      this.nextWireId = Math.max(this.nextWireId, stored.wireId + 1);
    }

    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  persistableIncoming(): StoredTransfer[] {
    const rows: StoredTransfer[] = [];
    for (const transfer of this.incoming.values()) {
      const inFlight = transfer.status === "active" || transfer.status === "paused";
      if (!inFlight && transfer.status !== "done") continue;
      rows.push({
        id: transfer.meta.id,
        wireId: transfer.meta.wireId,
        name: transfer.meta.name,
        size: transfer.meta.size,
        mime: transfer.meta.mime,
        done: transfer.status === "done",
        downloaded: transfer.downloaded || undefined,
        savedAs: transfer.savedAs,
      });
    }
    return rows;
  }

  persistableOutgoing(): string[] {
    const ids: string[] = [];
    for (const [id, transfer] of this.outgoing) {
      if (transfer.status === "done" || transfer.status === "cancelled") continue;
      ids.push(id);
    }
    return ids;
  }

  attach(channels: PeerChannels): void {
    channels.data.bufferedAmountLowThreshold = LOW_WATER_BYTES;
    this.bindTransport({ kind: "webrtc", channels });
  }

  attachR2(relay: R2RelayHandle): void {
    this.bindTransport({ kind: "r2", relay });
  }

  private bindTransport(next: TransportBinding): void {
    this.transport = next;

    const waiters = this.attachWaiters;
    this.attachWaiters = [];
    for (const wake of waiters) wake();

    const offsets: Record<string, number> = {};
    for (const [id, transfer] of this.incoming) {
      if (transfer.status === "active" || transfer.status === "paused") {
        transfer.status = "active";
        offsets[id] = transfer.received;
      }
    }
    this.callbacks.sendControl({ t: "resume", offsets });

    for (const fileId of this.lostOutgoing) {
      this.callbacks.sendControl({
        t: "cancel",
        fileId,
        reason: "sender-reloaded",
      });
    }
    this.lostOutgoing = [];

    this.announceCapabilities();
    this.notifyChange();
  }

  /** Tell the peer how large a single file this device can currently receive. */
  announceCapabilities(): void {
    void prepareStorage().then(() => {
      if (!this.transport) return;
      const limit = maxFileBytes();
      this.callbacks.sendControl({
        t: "caps",
        maxReceiveBytes: limit === UNLIMITED || !Number.isFinite(limit) ? null : limit,
      });
    });
  }

  peerLimitBytes(): number | null | undefined {
    return this.peerMaxReceiveBytes;
  }

  detach(): void {
    this.transport = null;
    for (const transfer of this.outgoing.values()) {
      transfer.abortController?.abort();
      transfer.abortController = undefined;
      if (transfer.status === "active") {
        transfer.status = "paused";
        transfer.awaitingResume = true;
        transfer.wake?.();
      }
    }
    for (const transfer of this.incoming.values()) {
      transfer.r2?.abortController.abort();
      transfer.r2 = undefined;
      if (transfer.status === "active") transfer.status = "paused";
    }
    this.notifyChange();
  }

  reset(): void {
    this.transport = null;
    this.peerMaxReceiveBytes = undefined;
    for (const transfer of this.outgoing.values()) {
      transfer.abortController?.abort();
      if (transfer.previewUrl) URL.revokeObjectURL(transfer.previewUrl);
    }
    for (const transfer of this.incoming.values()) {
      transfer.r2?.abortController.abort();
      if (transfer.ackTimer) clearTimeout(transfer.ackTimer);
      if (transfer.downloadUrl) URL.revokeObjectURL(transfer.downloadUrl);
    }
    this.outgoing.clear();
    this.incoming.clear();
    this.wireIndex.clear();
    this.attachWaiters = [];
    this.lostOutgoing = [];
    this.nextSeq = 1;
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  snapshotOutgoing(): TransferView[] {
    return [...this.outgoing.entries()].map(([id, t]) => ({
      id,
      seq: t.seq,
      name: t.meta.name,
      size: t.meta.size,
      mime: t.meta.mime,
      transferred: t.sent,
      status: t.status,
      direction: "send" as const,
      problem: t.problem,
      previewUrl: t.previewUrl,
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
    }));
  }

  snapshotIncoming(): TransferView[] {
    return [...this.incoming.entries()].map(([id, t]) => ({
      id,
      seq: t.seq,
      name: t.meta.name,
      size: t.meta.size,
      mime: t.meta.mime,
      transferred: t.received,
      status: t.status,
      direction: "receive" as const,
      problem: t.problem,
      downloadUrl: t.downloadUrl,
      previewUrl: t.previewUrl,
      downloaded: t.downloaded,
      savedAs: t.savedAs,
      startedAt: t.startedAt,
      updatedAt: t.updatedAt,
    }));
  }

  /** Finished files still sitting in browser storage unsaved, in the order they arrived. */
  unsavedDownloads(): SavableFile[] {
    const files: SavableFile[] = [];
    for (const [id, t] of this.incoming) {
      if (t.status !== "done" || t.downloaded || !t.downloadUrl || !t.blob) continue;
      files.push({ id, name: t.meta.name, url: t.downloadUrl, blob: t.blob });
    }
    return files;
  }

  markDownloaded(fileId: string, savedAs?: string): void {
    const transfer = this.incoming.get(fileId);
    if (!transfer || transfer.downloaded) return;
    transfer.downloaded = true;
    if (savedAs) transfer.savedAs = savedAs;
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  sendFiles(files: File[]): void {
    if (files.length === 0) return;

    const batchId = randomId();
    const now = Date.now();
    const metas: FileMeta[] = files.map((file) => ({
      id: randomId(),
      wireId: this.nextWireId++,
      name: file.name,
      size: file.size,
      mime: file.type,
    }));

    metas.forEach((meta, index) => {
      const file = files[index];
      const previewUrl = isPreviewableImage(meta.mime, meta.name)
        ? URL.createObjectURL(file)
        : undefined;
      this.outgoing.set(meta.id, {
        seq: this.nextSeq++,
        meta,
        file,
        batchId,
        sent: 0,
        acked: 0,
        status: "pending",
        previewUrl,
        startedAt: now,
        updatedAt: now,
        awaitingResume: false,
      });
    });

    this.callbacks.sendControl({ t: "offer", batchId, files: metas });
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  sendText(body: string): void {
    const msg = { id: randomId(), body, at: Date.now() };
    if (!this.callbacks.sendControl({ t: "text", ...msg })) return;
    this.callbacks.onText({ ...msg, seq: this.nextSeq++, mine: true });
  }

  cancel(fileId: string): void {
    const outgoing = this.outgoing.get(fileId);
    if (outgoing && outgoing.status !== "done") {
      outgoing.status = "cancelled";
      outgoing.updatedAt = Date.now();
      outgoing.abortController?.abort();
      outgoing.wake?.();
      this.callbacks.sendControl({ t: "cancel", fileId, reason: "sender-cancelled" });
    }

    const incoming = this.incoming.get(fileId);
    if (incoming && incoming.status !== "done") {
      incoming.status = "cancelled";
      incoming.updatedAt = Date.now();
      incoming.r2?.abortController.abort();
      incoming.r2 = undefined;
      this.wireIndex.delete(incoming.meta.wireId);
      void incoming.sink.abort();
      this.callbacks.sendControl({ t: "cancel", fileId, reason: "receiver-cancelled" });
    }

    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  handleControl(raw: string): void {
    let msg: PeerControl;
    try {
      msg = JSON.parse(raw) as PeerControl;
    } catch {
      return;
    }

    switch (msg.t) {
      case "offer":
        void this.onOffer(msg.batchId, msg.files);
        break;
      case "accept":
        void this.onAccept(msg.batchId, msg.offsets);
        break;
      case "ack":
        this.onAck(msg.fileId, msg.received);
        break;
      case "done":
        this.onRemoteDone(msg.fileId);
        break;
      case "cancel":
        this.onRemoteCancel(msg.fileId, { code: msg.reason, limit: msg.limit });
        break;
      case "resume":
        this.onResume(msg.offsets);
        break;
      case "caps":
        this.peerMaxReceiveBytes =
          msg.maxReceiveBytes === null || typeof msg.maxReceiveBytes === "number"
            ? msg.maxReceiveBytes
            : undefined;
        this.callbacks.onChange();
        break;
      case "r2-chunk":
        this.onR2Chunk(msg.fileId, msg.index, msg.offset, msg.length);
        break;
      case "text":
        this.callbacks.onText({ id: msg.id, seq: this.nextSeq++, body: msg.body, at: msg.at, mine: false });
        break;
      default:
        break;
    }
  }

  handleFrame(frame: ArrayBuffer): void {
    const header = decodeHeader(frame);
    if (!header) return;

    const fileId = this.wireIndex.get(header.wireId);
    if (!fileId) return;

    const transfer = this.incoming.get(fileId);
    if (!transfer || transfer.status === "cancelled" || transfer.status === "done") return;

    const payload = new Uint8Array(frame, HEADER_BYTES);
    this.acceptOrderedBytes(fileId, transfer, header.offset, payload);
  }

  private acceptOrderedBytes(
    fileId: string,
    transfer: IncomingTransfer,
    offset: number,
    payload: Uint8Array,
  ): void {
    const skip = transfer.received - offset;
    if (skip < 0) {
      this.failIncoming(transfer, fileId, "stream-gap");
      return;
    }
    if (skip >= payload.byteLength) return;

    const slice = skip === 0 ? payload : payload.subarray(skip);
    const writeAt = transfer.received;
    transfer.status = "active";
    transfer.received += slice.byteLength;
    transfer.updatedAt = Date.now();

    const end = transfer.received;
    void transfer.sink.write(writeAt, slice).then(
      () => this.onWritten(fileId, transfer, end),
      () => this.failIncoming(transfer, fileId, "write-failed"),
    );

    if (transfer.received >= transfer.meta.size) void this.completeIncoming(fileId, transfer);

    this.notifyChange();
  }

  /** Writes land in order, so each one settling moves a single watermark on. */
  private onWritten(fileId: string, transfer: IncomingTransfer, end: number): void {
    transfer.written = Math.max(transfer.written, end);
    queueMicrotask(() => this.maybeAck(fileId, transfer));
  }

  // --- R2 concurrent receiver ----------------------------------------------

  private onR2Chunk(fileId: string, index: number, offset: number, length: number): void {
    const transfer = this.incoming.get(fileId);
    if (!transfer || transfer.status === "cancelled" || transfer.status === "done") return;
    if (offset + length <= transfer.received) {
      // Already written before a reconnect; delete any duplicate from R2.
      if (this.transport?.kind === "r2") this.transport.relay.deleteChunk(fileId, index);
      return;
    }

    if (!transfer.r2) {
      transfer.r2 = {
        queue: [],
        seen: new Set(),
        inFlight: 0,
        ready: new Map(),
        abortController: new AbortController(),
      };
    }

    if (transfer.r2.seen.has(index)) return;
    transfer.r2.seen.add(index);
    transfer.r2.queue.push({ index, offset, length });
    // Keep queue ordered by offset so the earliest missing chunks always download first.
    transfer.r2.queue.sort((a, b) => a.offset - b.offset);
    this.pumpR2Downloads(fileId, transfer);
  }

  private pumpR2Downloads(fileId: string, transfer: IncomingTransfer): void {
    const state = transfer.r2;
    const binding = this.transport;
    if (!state || !binding || binding.kind !== "r2") return;
    if (transfer.status === "cancelled" || transfer.status === "done" || transfer.status === "error") return;

    while (state.inFlight < R2_DOWNLOAD_CONCURRENCY && state.queue.length > 0) {
      const item = state.queue.shift()!;
      state.inFlight += 1;
      const relay = binding.relay;
      const signal = state.abortController.signal;

      void relay
        .downloadChunk(fileId, item.index, item.offset, signal)
        .then((bytes) => {
          state.inFlight -= 1;
          if (transfer.r2 !== state || transfer.status === "cancelled" || transfer.status === "error") return;
          state.ready.set(item.offset, { offset: item.offset, data: bytes });
          relay.deleteChunk(fileId, item.index);
          this.flushReadyR2Chunks(fileId, transfer, state);
          this.pumpR2Downloads(fileId, transfer);
        })
        .catch((err: unknown) => {
          state.inFlight -= 1;
          if ((err as DOMException)?.name === "AbortError") return;
          if (transfer.r2 !== state || transfer.status === "cancelled") return;
          this.failIncoming(transfer, fileId, "stream-gap");
        });
    }
  }

  private flushReadyR2Chunks(
    fileId: string,
    transfer: IncomingTransfer,
    state: IncomingR2State,
  ): void {
    while (true) {
      // Find a chunk that covers `transfer.received`.
      let nextKey: number | null = null;
      for (const [offset, entry] of state.ready) {
        if (offset <= transfer.received && offset + entry.data.byteLength > transfer.received) {
          nextKey = offset;
          break;
        }
        if (offset + entry.data.byteLength <= transfer.received) {
          state.ready.delete(offset);
        }
      }
      if (nextKey === null) break;
      const chunk = state.ready.get(nextKey)!;
      state.ready.delete(nextKey);
      this.acceptOrderedBytes(fileId, transfer, chunk.offset, chunk.data);
      if (transfer.status !== "active") break;
    }
  }

  // --- offer / accept ------------------------------------------------------

  private async onOffer(batchId: string, files: FileMeta[]): Promise<void> {
    const now = Date.now();
    const offsets: Record<string, number> = {};

    for (const meta of files) {
      const existing = this.incoming.get(meta.id);
      if (existing) {
        offsets[meta.id] = existing.received;
        continue;
      }

      if (!(await canAccept(meta.size))) {
        const limit = Math.round(maxFileBytes() / 1024 / 1024);
        this.callbacks.sendControl({ t: "cancel", fileId: meta.id, reason: "too-large", limit });
        this.callbacks.onTooLargeRejected?.();
        continue;
      }

      const incoming: IncomingTransfer = {
        seq: this.nextSeq++,
        meta,
        sink: await createSink(meta.id, meta.name),
        received: 0,
        written: 0,
        status: "active",
        downloaded: false,
        startedAt: now,
        updatedAt: now,
        lastAckAt: 0,
        lastAckBytes: 0,
      };
      this.incoming.set(meta.id, incoming);
      this.wireIndex.set(meta.wireId, meta.id);
      offsets[meta.id] = 0;

      if (meta.size === 0) {
        void this.completeIncoming(meta.id, incoming);
      }
    }

    this.callbacks.sendControl({ t: "accept", batchId, offsets });
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  private async onAccept(batchId: string, offsets: Record<string, number>): Promise<void> {
    const queue = [...this.outgoing.entries()]
      .filter(([, t]) => t.batchId === batchId && t.status === "pending")
      // Small-file priority: photos/docs finish right away instead of queuing behind a 5 GB video.
      .sort(([, a], [, b]) => a.meta.size - b.meta.size);

    for (const [fileId, transfer] of queue) {
      transfer.sent = offsets[fileId] ?? 0;
      transfer.acked = transfer.sent;
      transfer.status = "active";
      if (transfer.meta.size === 0) {
        transfer.status = "done";
        this.notifyChange();
        continue;
      }
      await this.pump(transfer);
    }
  }

  private stopped(transfer: OutgoingTransfer): boolean {
    return transfer.status === "cancelled" || transfer.status === "error" || transfer.status === "done";
  }

  private async pump(transfer: OutgoingTransfer): Promise<void> {
    while (transfer.sent < transfer.meta.size) {
      if (this.stopped(transfer)) return;

      const binding = await this.waitForTransport();
      if (transfer.awaitingResume) {
        await this.waitForResume(transfer);
        if (this.stopped(transfer)) return;
        continue;
      }

      if (binding.kind === "r2") {
        await this.pumpR2(transfer, binding);
      } else {
        await this.pumpWebRtc(transfer, binding);
      }
    }
  }

  private async pumpWebRtc(
    transfer: OutgoingTransfer,
    binding: Extract<TransportBinding, { kind: "webrtc" }>,
  ): Promise<void> {
    const { channels } = binding;
    const blockEnd = Math.min(transfer.sent + READ_BLOCK_BYTES, transfer.meta.size);
    let block: ArrayBuffer;
    try {
      block = await transfer.file.slice(transfer.sent, blockEnd).arrayBuffer();
    } catch {
      transfer.status = "error";
      transfer.problem = { code: "read-failed" };
      this.notifyChange();
      return;
    }

    const blockStart = transfer.sent;
    const blockView = new Uint8Array(block);
    let cursor = 0;

    // Reuse a single scratch frame buffer across the block to slash GC pressure on mobile.
    const frameBuf = new Uint8Array(HEADER_BYTES + channels.maxPayload);

    while (cursor < block.byteLength) {
      if (this.stopped(transfer)) return;
      if (this.transport !== binding || transfer.awaitingResume) return;

      if (transfer.sent - transfer.acked > ACK_WINDOW_BYTES) {
        await this.waitForWindow(transfer, binding, ACK_WINDOW_BYTES);
        if (this.stopped(transfer) || this.transport !== binding || transfer.awaitingResume) return;
      }
      if (channels.data.bufferedAmount > HIGH_WATER_BYTES) {
        await this.waitForDrain(channels);
        if (this.transport !== binding || transfer.awaitingResume) return;
      }

      const size = Math.min(channels.maxPayload, block.byteLength - cursor);
      const total = HEADER_BYTES + size;
      encodeHeader(frameBuf, transfer.meta.wireId, blockStart + cursor);
      frameBuf.set(blockView.subarray(cursor, cursor + size), HEADER_BYTES);

      try {
        // send() copies synchronously into the browser's SCTP buffer, so passing a subarray view is safe.
        channels.data.send(frameBuf.subarray(0, total));
      } catch {
        return;
      }

      cursor += size;
      transfer.sent = blockStart + cursor;
      transfer.updatedAt = Date.now();
      this.notifyChange();
    }
  }

  private async pumpR2(
    transfer: OutgoingTransfer,
    binding: Extract<TransportBinding, { kind: "r2" }>,
  ): Promise<void> {
    const { relay } = binding;
    const totalChunks = Math.ceil(transfer.meta.size / R2_CHUNK_BYTES);
    const startIndex = Math.floor(transfer.sent / R2_CHUNK_BYTES);
    const controller = new AbortController();
    transfer.abortController = controller;

    let nextIndex = startIndex;
    let completedBytes = startIndex * R2_CHUNK_BYTES;
    let httpBlocked = false;
    let fatalError = false;

    const worker = async (): Promise<void> => {
      while (true) {
        if (
          this.stopped(transfer) ||
          this.transport !== binding ||
          transfer.awaitingResume ||
          httpBlocked ||
          fatalError
        ) {
          return;
        }

        const index = nextIndex;
        if (index >= totalChunks) return;
        nextIndex += 1;

        const offset = index * R2_CHUNK_BYTES;
        const end = Math.min(offset + R2_CHUNK_BYTES, transfer.meta.size);
        const length = end - offset;

        // Respect receiver window for very large files so R2 buffer stays bounded,
        // while allowing up to 128 MiB ahead so brief phone app switches never stall upload.
        if (offset - transfer.acked > R2_MAX_AHEAD_BYTES) {
          await this.waitForWindow(transfer, binding, R2_MAX_AHEAD_BYTES, offset);
          if (
            this.stopped(transfer) ||
            this.transport !== binding ||
            transfer.awaitingResume ||
            httpBlocked ||
            fatalError
          ) {
            return;
          }
        }

        let plain: ArrayBuffer;
        try {
          plain = await transfer.file.slice(offset, end).arrayBuffer();
        } catch {
          fatalError = true;
          transfer.status = "error";
          transfer.problem = { code: "read-failed" };
          controller.abort();
          this.notifyChange();
          return;
        }

        try {
          await relay.uploadChunk(transfer.meta.id, index, offset, plain, controller.signal);
        } catch (err) {
          if (err instanceof HttpUploadBlockedError) {
            httpBlocked = true;
            transfer.awaitingResume = true;
            controller.abort();
            return;
          }
          if ((err as DOMException)?.name === "AbortError") return;
          fatalError = true;
          transfer.status = "error";
          transfer.problem = { code: "stream-gap" };
          controller.abort();
          this.callbacks.sendControl({ t: "cancel", fileId: transfer.meta.id, reason: "stream-gap" });
          this.notifyChange();
          return;
        }

        if (this.stopped(transfer) || this.transport !== binding) return;

        completedBytes = Math.min(transfer.meta.size, completedBytes + length);
        transfer.sent = Math.max(transfer.sent, completedBytes);
        transfer.updatedAt = Date.now();
        this.callbacks.sendControl({
          t: "r2-chunk",
          fileId: transfer.meta.id,
          index,
          offset,
          length,
        });
        this.notifyChange();
      }
    };

    const workers = Array.from({ length: Math.min(R2_UPLOAD_CONCURRENCY, totalChunks - startIndex) }, () =>
      worker(),
    );
    await Promise.all(workers);
    if (transfer.abortController === controller) transfer.abortController = undefined;

    if (!httpBlocked && !fatalError && !this.stopped(transfer) && this.transport === binding) {
      transfer.sent = transfer.meta.size;
      transfer.updatedAt = Date.now();
      this.notifyChange();
    }
  }

  private async waitForTransport(): Promise<TransportBinding> {
    while (!this.transport) {
      await new Promise<void>((resolve) => this.attachWaiters.push(resolve));
    }
    return this.transport;
  }

  private async waitForResume(transfer: OutgoingTransfer): Promise<void> {
    await new Promise<void>((resolve) => {
      transfer.wake = resolve;
    });
    transfer.wake = undefined;
  }

  private async waitForWindow(
    transfer: OutgoingTransfer,
    binding: TransportBinding,
    windowBytes: number,
    headBytes?: number,
  ): Promise<void> {
    while ((headBytes ?? transfer.sent) - transfer.acked > windowBytes) {
      if (this.stopped(transfer) || this.transport !== binding || transfer.awaitingResume) return;

      const woken = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS);
        const prev = transfer.wake;
        transfer.wake = () => {
          clearTimeout(timer);
          prev?.();
          resolve(true);
        };
      });
      transfer.wake = undefined;
      if (!woken) return;
    }
  }

  private async waitForDrain(channels: PeerChannels): Promise<void> {
    if (channels.data.readyState !== "open") return;
    if (channels.data.bufferedAmount <= HIGH_WATER_BYTES) return;

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        channels.data.removeEventListener("bufferedamountlow", done);
        channels.data.removeEventListener("close", done);
        channels.data.removeEventListener("error", done);
        resolve();
      };
      const timer = setTimeout(done, DRAIN_TIMEOUT_MS);
      channels.data.addEventListener("bufferedamountlow", done);
      channels.data.addEventListener("close", done);
      channels.data.addEventListener("error", done);
    });
  }

  private onResume(offsets: Record<string, number>): void {
    for (const [fileId, transfer] of this.outgoing) {
      if (transfer.status !== "paused" && !transfer.awaitingResume) continue;

      const offset = offsets[fileId];
      if (offset === undefined) {
        transfer.status = "cancelled";
        transfer.problem = { code: "peer-lost" };
      } else {
        transfer.sent = offset;
        transfer.acked = offset;
        transfer.status = "active";
      }

      transfer.awaitingResume = false;
      transfer.updatedAt = Date.now();
      transfer.wake?.();
    }
    this.notifyChange();
  }

  private onAck(fileId: string, received: number): void {
    const transfer = this.outgoing.get(fileId);
    if (!transfer || received <= transfer.acked) return;
    transfer.acked = received;
    transfer.wake?.();
  }

  private onRemoteDone(fileId: string): void {
    const transfer = this.outgoing.get(fileId);
    if (!transfer) return;
    transfer.status = "done";
    transfer.sent = transfer.meta.size;
    transfer.acked = transfer.meta.size;
    transfer.updatedAt = Date.now();
    transfer.wake?.();
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  private onRemoteCancel(fileId: string, problem: TransferProblem): void {
    const outgoing = this.outgoing.get(fileId);
    if (outgoing && outgoing.status !== "done") {
      outgoing.status = "cancelled";
      outgoing.problem = problem;
      outgoing.abortController?.abort();
      outgoing.wake?.();
    }
    const incoming = this.incoming.get(fileId);
    if (incoming && incoming.status !== "done") {
      incoming.status = "cancelled";
      incoming.problem = problem;
      incoming.r2?.abortController.abort();
      incoming.r2 = undefined;
      this.wireIndex.delete(incoming.meta.wireId);
      void incoming.sink.abort();
    }
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  private maybeAck(fileId: string, transfer: IncomingTransfer): void {
    if (transfer.status !== "active" || transfer.written <= transfer.lastAckBytes) return;

    const now = Date.now();
    const grown = transfer.written - transfer.lastAckBytes >= ACK_INTERVAL_BYTES;
    const wait = transfer.lastAckAt + ACK_INTERVAL_MS - now;
    if (!grown && wait > 0) {
      transfer.ackTimer ??= setTimeout(() => {
        transfer.ackTimer = undefined;
        this.maybeAck(fileId, transfer);
      }, wait);
      return;
    }

    clearTimeout(transfer.ackTimer);
    transfer.ackTimer = undefined;
    if (!this.callbacks.sendControl({ t: "ack", fileId, received: transfer.written })) return;
    transfer.lastAckAt = now;
    transfer.lastAckBytes = transfer.written;
  }

  private async completeIncoming(fileId: string, transfer: IncomingTransfer): Promise<void> {
    if (transfer.status === "done" || transfer.status === "cancelled" || transfer.status === "error") return;
    transfer.status = "done";
    transfer.r2 = undefined;
    try {
      const blob = await transfer.sink.finish(transfer.meta.mime);
      if (blob) {
        transfer.blob = blob;
        transfer.downloadUrl = URL.createObjectURL(blob);
        if (isPreviewableImage(transfer.meta.mime, transfer.meta.name)) {
          transfer.previewUrl = transfer.downloadUrl;
        }
      } else {
        transfer.savedAs = transfer.sink.savedAs ?? transfer.meta.name;
      }
      transfer.updatedAt = Date.now();
      this.wireIndex.delete(transfer.meta.wireId);
      this.callbacks.sendControl({ t: "done", fileId });
    } catch {
      transfer.status = "active";
      this.failIncoming(transfer, fileId, "assemble-failed");
      return;
    }
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  private failIncoming(transfer: IncomingTransfer, fileId: string, code: CancelCode): void {
    if (transfer.status === "cancelled" || transfer.status === "error" || transfer.status === "done") {
      return;
    }
    transfer.status = "error";
    transfer.problem = { code };
    transfer.updatedAt = Date.now();
    transfer.r2?.abortController.abort();
    transfer.r2 = undefined;
    this.wireIndex.delete(transfer.meta.wireId);
    void transfer.sink.abort();
    this.callbacks.sendControl({ t: "cancel", fileId, reason: code });
    this.notifyChange();
    this.callbacks.onTransfersChanged();
  }

  private notifyChange(): void {
    const active = this.hasActiveTransfer();
    if (active !== this.wasActive) {
      this.wasActive = active;
      this.callbacks.onActiveChange?.(active);
    }
    this.callbacks.onChange();
  }

  private hasActiveTransfer(): boolean {
    for (const t of this.outgoing.values()) {
      if (t.status === "active") return true;
    }
    for (const t of this.incoming.values()) {
      if (t.status === "active") return true;
    }
    return false;
  }
}

export function randomId(): string {
  return crypto.randomUUID().slice(0, 8);
}
