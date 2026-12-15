// WebCrypto primitives shared by host and browser. P-256 is used because every target
// (Node 22+, current Chromium/Safari/Firefox) supports ECDSA/ECDH P-256 in WebCrypto.
import { b64url, concatBytes, fromB64url, utf8 } from './encoding.js';

const subtle = () => globalThis.crypto.subtle;
/** Copy into a fresh ArrayBuffer-backed view (WebCrypto typing rejects shared buffers). */
const ab = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

const SIGN = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN_HASH = { name: 'ECDSA', hash: 'SHA-256' } as const;
const DH = { name: 'ECDH', namedCurve: 'P-256' } as const;

export interface IdentityKeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  /** Uncompressed SEC1 public key, base64url. */
  publicRaw: string;
}

export async function generateIdentity(extractable: boolean): Promise<IdentityKeyPair> {
  const pair = await subtle().generateKey(SIGN, extractable, ['sign', 'verify']) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, publicRaw: b64url(raw) };
}

export async function exportIdentityJwk(pair: IdentityKeyPair): Promise<JsonWebKey> {
  return subtle().exportKey('jwk', pair.privateKey);
}

export async function importIdentityJwk(jwk: JsonWebKey): Promise<IdentityKeyPair> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string') throw new Error('잘못된 식별 키입니다.');
  const privateKey = await subtle().importKey('jwk', jwk, SIGN, false, ['sign']);
  const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true };
  const publicKey = await subtle().importKey('jwk', publicJwk, SIGN, true, ['verify']);
  const raw = new Uint8Array(await subtle().exportKey('raw', publicKey));
  return { privateKey, publicKey, publicRaw: b64url(raw) };
}

export async function importVerifyKey(publicRaw: string): Promise<CryptoKey> {
  const raw = fromB64url(publicRaw);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('잘못된 공개 키입니다.');
  return subtle().importKey('raw', ab(raw), SIGN, false, ['verify']);
}

export async function sign(key: CryptoKey, data: Uint8Array): Promise<string> {
  return b64url(new Uint8Array(await subtle().sign(SIGN_HASH, key, ab(data))));
}

export async function verify(publicRaw: string, signature: string, data: Uint8Array): Promise<boolean> {
  try {
    const key = await importVerifyKey(publicRaw);
    const sig = fromB64url(signature);
    if (sig.length !== 64) return false;
    return await subtle().verify(SIGN_HASH, key, ab(sig), ab(data));
  } catch {
    return false;
  }
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest('SHA-256', ab(data)));
}

/** Human-comparable fingerprint of a public key. */
export async function fingerprint(publicRaw: string): Promise<string> {
  const digest = await sha256(fromB64url(publicRaw));
  return b64url(digest).slice(0, 32);
}

export interface EphemeralKey {
  privateKey: CryptoKey;
  publicRaw: string;
}

export async function generateEphemeral(): Promise<EphemeralKey> {
  const pair = await subtle().generateKey(DH, false, ['deriveBits']) as CryptoKeyPair;
  const raw = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicRaw: b64url(raw) };
}

export async function ecdh(own: EphemeralKey, peerPublicRaw: string): Promise<Uint8Array> {
  const raw = fromB64url(peerPublicRaw);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('잘못된 키 교환 공개 키입니다.');
  const peer = await subtle().importKey('raw', ab(raw), DH, false, []);
  return new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: peer }, own.privateKey, 256));
}

export async function hkdf(secret: Uint8Array, salt: Uint8Array, info: string, length = 32): Promise<Uint8Array> {
  const base = await subtle().importKey('raw', ab(secret), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: ab(salt), info: ab(utf8(info)) }, base, length * 8));
}

export async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle().importKey('raw', ab(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', k, ab(data)));
}

export async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error('AES 키 길이가 올바르지 않습니다.');
  return subtle().importKey('raw', ab(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function aesEncrypt(key: CryptoKey, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: ab(iv), additionalData: ab(aad) }, key, ab(plaintext)));
}

export async function aesDecrypt(key: CryptoKey, iv: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: ab(iv), additionalData: ab(aad) }, key, ab(ciphertext)));
}

/** Canonical bytes for signatures: fields joined with a separator that cannot occur in base64url/ids. */
export function transcript(label: string, ...fields: (string | number)[]): Uint8Array {
  for (const f of fields) if (String(f).includes('\n')) throw new Error('잘못된 핸드셰이크 필드입니다.');
  return concatBytes(utf8(label), utf8('\n'), utf8(fields.map(String).join('\n')));
}
