/**
 * Dedicated Web Worker for AES-256-GCM encryption and decryption of relay chunks
 * and control envelopes. Keeping crypto off the main thread keeps mobile UI smooth
 * at 50+ MB/s and avoids blocking WebRTC/DOM events.
 */

const IV_BYTES = 12;

type CryptoRequest =
  | { seq: number; t: "set-key"; raw: ArrayBuffer }
  | { seq: number; t: "enc-bin"; data: ArrayBuffer; aad: string }
  | { seq: number; t: "dec-bin"; data: ArrayBuffer; aad: string }
  | { seq: number; t: "enc-txt"; text: string; aad: string }
  | { seq: number; t: "dec-txt"; encoded: string; aad: string };

const ctx = globalThis as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<CryptoRequest>) => void): void;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let aesKey: CryptoKey | null = null;

async function encryptBytes(plain: Uint8Array, aad: string): Promise<ArrayBuffer> {
  if (!aesKey) throw new Error("e2ee key not ready");
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    aesKey,
    plain as unknown as BufferSource,
  );
  const packed = new Uint8Array(IV_BYTES + cipher.byteLength);
  packed.set(iv, 0);
  packed.set(new Uint8Array(cipher), IV_BYTES);
  return packed.buffer;
}

async function decryptBytes(packed: ArrayBuffer, aad: string): Promise<ArrayBuffer> {
  if (!aesKey) throw new Error("e2ee key not ready");
  if (packed.byteLength <= IV_BYTES + 16) throw new Error("ciphertext too short");
  const iv = new Uint8Array(packed, 0, IV_BYTES);
  const body = new Uint8Array(packed, IV_BYTES);
  return crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    aesKey,
    body,
  );
}

function toBase64url(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

ctx.addEventListener("message", (event) => {
  const req = event.data;
  void (async () => {
    switch (req.t) {
      case "set-key": {
        aesKey = await crypto.subtle.importKey("raw", req.raw, { name: "AES-GCM" }, false, [
          "encrypt",
          "decrypt",
        ]);
        ctx.postMessage({ seq: req.seq, ok: true });
        break;
      }
      case "enc-bin": {
        const out = await encryptBytes(new Uint8Array(req.data), req.aad);
        ctx.postMessage({ seq: req.seq, ok: true, value: out }, [out]);
        break;
      }
      case "dec-bin": {
        const out = await decryptBytes(req.data, req.aad);
        ctx.postMessage({ seq: req.seq, ok: true, value: out }, [out]);
        break;
      }
      case "enc-txt": {
        const out = await encryptBytes(encoder.encode(req.text), req.aad);
        ctx.postMessage({ seq: req.seq, ok: true, value: toBase64url(new Uint8Array(out)) });
        break;
      }
      case "dec-txt": {
        const bytes = fromBase64url(req.encoded);
        const raw = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const plain = await decryptBytes(raw, req.aad);
        ctx.postMessage({ seq: req.seq, ok: true, value: decoder.decode(plain) });
        break;
      }
    }
  })().catch((error: unknown) => {
    ctx.postMessage({ seq: req.seq, ok: false, message: String(error) });
  });
});
