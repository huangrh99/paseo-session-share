import { ShareInvitePayloadSchema, type ShareInvitePayload } from "./protocol";

export const SHARE_INVITE_PREFIX = "paseo-share://v1/";

function utf8ToBytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let codePoint = str.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (codePoint < 0x80) {
      bytes.push(codePoint);
    } else if (codePoint < 0x800) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function bytesToUtf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      const cp =
        (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}
B64_LOOKUP["+".charCodeAt(0)] = 62;
B64_LOOKUP["/".charCodeAt(0)] = 63;

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;

    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (hasB1) out += B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (hasB2) out += B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

export function decodeBase64Url(input: string): Uint8Array {
  const cleaned = input.trim().replace(/=+$/, "");
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 128) throw new Error("Invalid base64url character");
    const val = B64_LOOKUP[code]!;
    if (val < 0) throw new Error("Invalid base64url character");
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function encodeShareInvite(payload: ShareInvitePayload): string {
  const validated = ShareInvitePayloadSchema.parse(payload);
  const json = JSON.stringify(validated);
  return `${SHARE_INVITE_PREFIX}${encodeBase64Url(utf8ToBytes(json))}`;
}

export function decodeShareInvite(raw: string): ShareInvitePayload {
  const trimmed = raw.trim();
  const body = trimmed.startsWith(SHARE_INVITE_PREFIX)
    ? trimmed.slice(SHARE_INVITE_PREFIX.length)
    : trimmed;
  if (!body) {
    throw new Error("Empty share invite code");
  }
  let parsed: unknown;
  try {
    const json = bytesToUtf8(decodeBase64Url(body));
    parsed = JSON.parse(json);
  } catch {
    throw new Error("Malformed share invite code");
  }
  const result = ShareInvitePayloadSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error("Invalid share invite payload");
  }
  if (!result.data.endpoints.direct && !result.data.endpoints.relay) {
    throw new Error("Share invite has no reachable endpoint");
  }
  return result.data;
}
