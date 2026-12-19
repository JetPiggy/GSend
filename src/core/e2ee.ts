import { fromBase64url, toBase64url } from "./identity";

/**
 * Ephemeral per-session ECDH P-256 -> HKDF-SHA256 -> AES-256-GCM context.
 *
 * Used whenever bytes or control messages ride the same-origin R2 HTTP/3 relay so
 * Cloudflare Workers and R2 only ever handle authenticated ciphertext. Heavy chunk
 * encryption/decryption runs inside a dedicated Web Worker; falls back transparently
 * to main-thread SubtleCrypto if Workers are unavailable.
 */

const HKDF_INFO = new TextEncoder().encode("gsend-e2ee-v1");
const IV_BYTES = 12;

interface WorkerReply {
  seq: number;
  ok: boolean;
  value?: unknown;
  message?: string;
}

export class SessionCrypto {
  private keyPair: CryptoKeyPair | null = null;
  private localPub = "";
  private remotePub: string | null = null;
  private fallbackKey: CryptoKey | null = null;
  private worker: Worker | null = null;
  private seq = 0;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readyFlag = false;
  private initPromise: Promise<string>;
  private disposed = false;

  constructor() {
    this.initPromise = this.init();
  }

  get ready(): boolean {
    return this.readyFlag;
  }

  async publicKey(): Promise<string> {
    return this.initPromise;
  }

  private async init(): Promise<string> {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const exported = await crypto.subtle.exportKey("raw", pair.publicKey);
    this.keyPair = pair;
    this.localPub = toBase64url(exported);
    return this.localPub;
  }

  async derive(remotePublicKey: string): Promise<void> {
    if (this.disposed) return;
    if (this.remotePub === remotePublicKey && this.readyFlag) return;
    await this.initPromise;
    if (this.disposed || !this.keyPair) return;

    const remoteRaw = fromBase64url(remotePublicKey);
    const peerKey = await crypto.subtle.importKey(
      "raw",
      remoteRaw as unknown as BufferSource,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );

    const sharedBits = await crypto.subtle.deriveBits(
      { name: "ECDH", public: peerKey },
      this.keyPair.privateKey,
      256,
    );

    // Deterministic salt from both public keys in lexicographic order so both peers
    // derive the identical AES-256-GCM key regardless of role.
    const sorted = [this.localPub, remotePublicKey].sort().join(":");
    const salt = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sorted));

    const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveBits"]);
    const aesRaw = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: HKDF_INFO },
      hkdfKey,
      256,
    );

    if (this.disposed) return;
    this.remotePub = remotePublicKey;

    if (typeof Worker !== "undefined") {
      try {
        await this.setupWorker(aesRaw.slice(0));
        this.readyFlag = true;
        return;
      } catch {
        /* fall back to main thread SubtleCrypto */
      }
    }

    this.fallbackKey = await crypto.subtle.importKey("raw", aesRaw, { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
    this.readyFlag = true;
  }

  private async setupWorker(rawKey: ArrayBuffer): Promise<void> {
    if (!this.worker) {
      const worker = new Worker(new URL("./crypto-worker.ts", import.meta.url), { type: "module" });
      worker.addEventListener("message", (event: MessageEvent<WorkerReply>) => {
        const waiter = this.pending.get(event.data.seq);
        if (!waiter) return;
        this.pending.delete(event.data.seq);
        if (event.data.ok) waiter.resolve(event.data.value);
        else waiter.reject(new Error(event.data.message ?? "crypto worker error"));
      });
      this.worker = worker;
    }
    await this.callWorker({ t: "set-key", raw: rawKey }, [rawKey]);
  }

  private callWorker(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<unknown> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error("no crypto worker"));
    const seq = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(seq, { resolve, reject });
      worker.postMessage({ ...msg, seq }, transfer);
    });
  }

  async encryptChunk(plain: ArrayBuffer, aad: string): Promise<ArrayBuffer> {
    if (this.worker) {
      return (await this.callWorker({ t: "enc-bin", data: plain, aad }, [plain])) as ArrayBuffer;
    }
    if (!this.fallbackKey) throw new Error("e2ee key not ready");
    const iv = new Uint8Array(IV_BYTES);
    crypto.getRandomValues(iv);
    const cipher = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
      this.fallbackKey,
      plain,
    );
    const out = new Uint8Array(IV_BYTES + cipher.byteLength);
    out.set(iv, 0);
    out.set(new Uint8Array(cipher), IV_BYTES);
    return out.buffer;
  }

  async decryptChunk(packed: ArrayBuffer, aad: string): Promise<ArrayBuffer> {
    if (this.worker) {
      return (await this.callWorker({ t: "dec-bin", data: packed, aad }, [packed])) as ArrayBuffer;
    }
    if (!this.fallbackKey) throw new Error("e2ee key not ready");
    const iv = new Uint8Array(packed, 0, IV_BYTES);
    const body = new Uint8Array(packed, IV_BYTES);
    return crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(aad) },
      this.fallbackKey,
      body,
    );
  }

  async encryptControl(json: string): Promise<string> {
    if (this.worker) {
      return (await this.callWorker({ t: "enc-txt", text: json, aad: "ctrl" })) as string;
    }
    const plain = new TextEncoder().encode(json);
    const packed = await this.encryptChunk(
      plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer,
      "ctrl",
    );
    return toBase64url(packed);
  }

  async decryptControl(encoded: string): Promise<string> {
    if (this.worker) {
      return (await this.callWorker({ t: "dec-txt", encoded, aad: "ctrl" })) as string;
    }
    const bytes = fromBase64url(encoded);
    const raw = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const plain = await this.decryptChunk(raw, "ctrl");
    return new TextDecoder().decode(plain);
  }

  dispose(): void {
    this.disposed = true;
    this.readyFlag = false;
    this.worker?.terminate();
    this.worker = null;
    for (const waiter of this.pending.values()) waiter.reject(new Error("disposed"));
    this.pending.clear();
  }
}
