import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import { decodeBase64Url, encodeBase64Url } from "../shared/invite";

// ASN.1 SPKI DER prefix for raw 32-byte X25519 public keys
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const TAG_C2S = Buffer.from("C2S1", "ascii");
const TAG_S2C = Buffer.from("S2C1", "ascii");
const AUTH_AAD = Buffer.from("paseo-context-share:v1:auth", "utf8");
const FRAME_AAD = Buffer.from("paseo-context-share:v1:frame", "utf8");

export interface HostKeyPair {
  publicKeyB64Url: string;
  privateKeyPem: string;
}

export interface EphemeralKeyPair {
  publicKeyB64Url: string;
  privateKey: KeyObject;
}

export interface SessionKeys {
  c2sKey: Buffer;
  s2cKey: Buffer;
}

export function generateHostKeyPair(): HostKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  if (spki.length !== X25519_SPKI_PREFIX.length + 32) {
    throw new Error("Unexpected X25519 SPKI length");
  }
  const rawPub = spki.subarray(X25519_SPKI_PREFIX.length);
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    publicKeyB64Url: encodeBase64Url(rawPub),
    privateKeyPem,
  };
}

export function generateEphemeralKeyPair(): EphemeralKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const rawPub = spki.subarray(X25519_SPKI_PREFIX.length);
  return {
    publicKeyB64Url: encodeBase64Url(rawPub),
    privateKey,
  };
}

export function importPrivateKeyPem(pem: string): KeyObject {
  return createPrivateKey(pem);
}

export function importRawX25519PublicKey(publicKeyB64Url: string): KeyObject {
  const raw = Buffer.from(decodeBase64Url(publicKeyB64Url));
  if (raw.length !== 32) {
    throw new Error("Invalid X25519 public key length");
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

export function generateSecretToken(bytes = 32): string {
  return encodeBase64Url(randomBytes(bytes));
}

export function generateRandomNonce(bytes = 16): string {
  return encodeBase64Url(randomBytes(bytes));
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function verifyTokenHash(candidateToken: string, expectedHexHash: string): boolean {
  const candidate = Buffer.from(hashToken(candidateToken), "hex");
  const expected = Buffer.from(expectedHexHash, "hex");
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

export function deriveSessionKeys(
  localPrivateKey: KeyObject,
  remotePublicKeyB64Url: string,
  clientNonceB64Url: string,
): SessionKeys {
  const remotePub = importRawX25519PublicKey(remotePublicKeyB64Url);
  const sharedSecret = diffieHellman({
    privateKey: localPrivateKey,
    publicKey: remotePub,
  });
  const salt = Buffer.from(decodeBase64Url(clientNonceB64Url));
  if (salt.length < 12) {
    throw new Error("Client nonce too short");
  }
  const c2sKey = Buffer.from(
    hkdfSync("sha256", sharedSecret, salt, Buffer.from("paseo-context-share:v1:c2s", "utf8"), 32),
  );
  const s2cKey = Buffer.from(
    hkdfSync("sha256", sharedSecret, salt, Buffer.from("paseo-context-share:v1:s2c", "utf8"), 32),
  );
  return { c2sKey, s2cKey };
}

function buildNonce(tag: Buffer, seq: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  tag.copy(nonce, 0, 0, 4);
  nonce.writeBigUInt64BE(seq, 4);
  return nonce;
}

function encryptAesGcm(key: Buffer, nonce: Buffer, aad: Buffer, plaintext: string): string {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return encodeBase64Url(Buffer.concat([authTag, ciphertext]));
}

function decryptAesGcm(key: Buffer, nonce: Buffer, aad: Buffer, encoded: string): string {
  const raw = Buffer.from(decodeBase64Url(encoded));
  if (raw.length < 16) {
    throw new Error("Ciphertext too short");
  }
  const authTag = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

export function encryptAuthPayload(c2sKey: Buffer, payload: unknown): string {
  const nonce = buildNonce(TAG_C2S, 0n);
  return encryptAesGcm(c2sKey, nonce, AUTH_AAD, JSON.stringify(payload));
}

export function decryptAuthPayload<T = unknown>(c2sKey: Buffer, authCiphertext: string): T {
  const nonce = buildNonce(TAG_C2S, 0n);
  const text = decryptAesGcm(c2sKey, nonce, AUTH_AAD, authCiphertext);
  return JSON.parse(text) as T;
}

export class E2eeChannelCipher {
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private readonly sendTag: Buffer;
  private readonly recvTag: Buffer;
  private sendSeq: bigint;
  private recvSeq: bigint;

  constructor(role: "client" | "server", keys: SessionKeys) {
    if (role === "client") {
      this.sendKey = keys.c2sKey;
      this.recvKey = keys.s2cKey;
      this.sendTag = TAG_C2S;
      this.recvTag = TAG_S2C;
      // seq 0 on c2s is reserved for the auth payload in hello
      this.sendSeq = 1n;
      this.recvSeq = 1n;
    } else {
      this.sendKey = keys.s2cKey;
      this.recvKey = keys.c2sKey;
      this.sendTag = TAG_S2C;
      this.recvTag = TAG_C2S;
      this.sendSeq = 1n;
      this.recvSeq = 1n;
    }
  }

  encryptJson(value: unknown): string {
    const seq = this.sendSeq;
    this.sendSeq += 1n;
    const nonce = buildNonce(this.sendTag, seq);
    const body = encryptAesGcm(this.sendKey, nonce, FRAME_AAD, JSON.stringify(value));
    return JSON.stringify({ seq: seq.toString(), d: body });
  }

  decryptJson<T = unknown>(wireText: string): T {
    let parsed: { seq?: unknown; d?: unknown };
    try {
      parsed = JSON.parse(wireText) as { seq?: unknown; d?: unknown };
    } catch {
      throw new Error("Malformed encrypted frame");
    }
    if (typeof parsed.seq !== "string" || typeof parsed.d !== "string") {
      throw new Error("Invalid encrypted frame envelope");
    }
    const seq = BigInt(parsed.seq);
    if (seq !== this.recvSeq) {
      throw new Error(`Unexpected frame sequence: expected ${this.recvSeq}, got ${seq}`);
    }
    this.recvSeq += 1n;
    const nonce = buildNonce(this.recvTag, seq);
    const plaintext = decryptAesGcm(this.recvKey, nonce, FRAME_AAD, parsed.d);
    return JSON.parse(plaintext) as T;
  }
}
