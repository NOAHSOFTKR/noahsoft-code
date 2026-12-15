// End-to-end encrypted channel between a paired device and its host.
// The relay forwards these frames but holds no key that can open or forge them.
import {
  aesDecrypt, aesEncrypt, aesKey, ecdh, fingerprint, generateEphemeral, hkdf, hmac, sign, transcript, verify,
  type EphemeralKey, type IdentityKeyPair,
} from './crypto.js';
import { b64url, bytesEqual, concatBytes, fromB64url, fromUtf8, randomBytes, utf8 } from './encoding.js';
import { ChannelFrame, PROTOCOL_VERSION } from './protocol.js';

/** Maximum allowed clock difference for handshake timestamps. */
export const HANDSHAKE_SKEW_MS = 120_000;

type Direction = 'd2h' | 'h2d';

export class ChannelError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function iv(direction: Direction, counter: number): Uint8Array {
  const out = new Uint8Array(12);
  out[3] = direction === 'd2h' ? 1 : 2;
  new DataView(out.buffer).setBigUint64(4, BigInt(counter));
  return out;
}

/**
 * Sealed, ordered, replay-protected message stream. Each direction has its own key and a
 * counter that must increase by exactly one; any replayed, dropped or reordered frame fails.
 */
export class SecureChannel {
  private sendCounter = 0;
  private recvCounter = 0;
  private sendChain: Promise<unknown> = Promise.resolve();
  private openChain: Promise<unknown> = Promise.resolve();
  private broken = false;

  constructor(
    private readonly sendKey: CryptoKey,
    private readonly recvKey: CryptoKey,
    private readonly sendDir: Direction,
    private readonly binding: string,
  ) {}

  private aad(direction: Direction, n: number) { return utf8(`cvp-remote/v${PROTOCOL_VERSION}|${this.binding}|${direction}|${n}`); }

  /** Encrypts in strict order; `deliver` receives frames in counter order. */
  seal(message: unknown, deliver: (frame: string) => void): Promise<void> {
    const run = this.sendChain.then(async () => {
      if (this.broken) throw new ChannelError('closed', '채널이 닫혔습니다.');
      const n = this.sendCounter++;
      const ct = await aesEncrypt(this.sendKey, iv(this.sendDir, n), utf8(JSON.stringify(message)), this.aad(this.sendDir, n));
      deliver(JSON.stringify({ k: 'msg', n, ct: b64url(ct) }));
    });
    this.sendChain = run.catch(() => undefined);
    return run;
  }

  /** Decrypts frames strictly in order. A replayed or forged frame permanently breaks the channel. */
  open(frame: { n: number; ct: string }): Promise<unknown> {
    const run = this.openChain.then(async () => {
      if (this.broken) throw new ChannelError('closed', '채널이 닫혔습니다.');
      const recvDir: Direction = this.sendDir === 'd2h' ? 'h2d' : 'd2h';
      if (frame.n !== this.recvCounter) {
        this.broken = true;
        throw new ChannelError('replay', `메시지 순서가 올바르지 않습니다(기대 ${this.recvCounter}, 수신 ${frame.n}). 재전송 또는 변조로 보고 채널을 닫습니다.`);
      }
      let plain: Uint8Array;
      try {
        plain = await aesDecrypt(this.recvKey, iv(recvDir, frame.n), fromB64url(frame.ct), this.aad(recvDir, frame.n));
      } catch {
        this.broken = true;
        throw new ChannelError('tampered', '메시지 인증에 실패했습니다. 채널을 닫습니다.');
      }
      this.recvCounter++;
      return JSON.parse(fromUtf8(plain));
    });
    this.openChain = run.catch(() => undefined);
    return run;
  }

  close() { this.broken = true; }
}

async function deriveChannel(secret: Uint8Array, nonceD: string, nonceH: string, hostId: string, deviceId: string, role: 'device' | 'host', label: string): Promise<SecureChannel> {
  const salt = concatBytes(fromB64url(nonceD), fromB64url(nonceH));
  const d2h = await aesKey(await hkdf(secret, salt, `cvp-remote/v${PROTOCOL_VERSION} ${label} d2h ${hostId} ${deviceId}`));
  const h2d = await aesKey(await hkdf(secret, salt, `cvp-remote/v${PROTOCOL_VERSION} ${label} h2d ${hostId} ${deviceId}`));
  const binding = `${label}|${hostId}|${deviceId}`;
  return role === 'device' ? new SecureChannel(d2h, h2d, 'd2h', binding) : new SecureChannel(h2d, d2h, 'h2d', binding);
}

export function parseFrame(data: string): ChannelFrame {
  let raw: unknown;
  try { raw = JSON.parse(data); } catch { throw new ChannelError('bad_frame', '프레임 형식이 올바르지 않습니다.'); }
  const parsed = ChannelFrame.safeParse(raw);
  if (!parsed.success) throw new ChannelError('bad_frame', '프레임 형식이 올바르지 않습니다.');
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Session handshake (registered device ↔ host)
// ---------------------------------------------------------------------------

export interface DeviceHandshake { eph: EphemeralKey; nonce: string; frame: string; deviceId: string; hostId: string }

export async function deviceHello(identity: IdentityKeyPair, deviceId: string, hostId: string, now = Date.now()): Promise<DeviceHandshake> {
  const eph = await generateEphemeral();
  const nonce = b64url(randomBytes(32));
  const ts = Math.floor(now);
  const sig = await sign(identity.privateKey, transcript('cvp-remote/hs1', PROTOCOL_VERSION, hostId, deviceId, eph.publicRaw, nonce, ts));
  return { eph, nonce, deviceId, hostId, frame: JSON.stringify({ k: 'hs1', v: PROTOCOL_VERSION, deviceId, eph: eph.publicRaw, nonce, ts, sig }) };
}

export async function deviceFinish(state: DeviceHandshake, hs2: ChannelFrame, hostPublicRaw: string): Promise<SecureChannel> {
  if (hs2.k !== 'hs2' || hs2.v !== PROTOCOL_VERSION || hs2.hostId !== state.hostId) throw new ChannelError('bad_handshake', '호스트 핸드셰이크 응답이 올바르지 않습니다.');
  const ok = await verify(hostPublicRaw, hs2.sig, transcript('cvp-remote/hs2', PROTOCOL_VERSION, state.hostId, state.deviceId, state.eph.publicRaw, state.nonce, hs2.eph, hs2.nonce));
  if (!ok) throw new ChannelError('host_auth', '호스트 서명 검증에 실패했습니다. 등록된 호스트가 아닙니다.');
  return deriveChannel(await ecdh(state.eph, hs2.eph), state.nonce, hs2.nonce, state.hostId, state.deviceId, 'device', 'session');
}

/** Rejects reused handshake nonces within the timestamp window. */
export class NonceCache {
  private seen = new Map<string, number>();
  constructor(private readonly ttlMs = HANDSHAKE_SKEW_MS * 2 + 60_000, private readonly max = 10_000) {}
  claim(nonce: string, now = Date.now()): boolean {
    for (const [n, at] of this.seen) { if (now - at > this.ttlMs) this.seen.delete(n); else break; }
    if (this.seen.has(nonce)) return false;
    if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value!);
    this.seen.set(nonce, now);
    return true;
  }
}

export interface HostHandshakeDeps {
  hostId: string;
  identity: IdentityKeyPair;
  devicePublicKey: (deviceId: string) => string | undefined;
  nonces: NonceCache;
  now?: number;
}

export async function hostAccept(hs1: ChannelFrame, deps: HostHandshakeDeps): Promise<{ frame: string; channel: SecureChannel; deviceId: string }> {
  if (hs1.k !== 'hs1') throw new ChannelError('bad_handshake', '핸드셰이크가 필요합니다.');
  if (hs1.v !== PROTOCOL_VERSION) throw new ChannelError('unsupported_version', `지원하지 않는 채널 버전입니다: ${hs1.v}`);
  const now = deps.now ?? Date.now();
  if (Math.abs(now - hs1.ts) > HANDSHAKE_SKEW_MS) throw new ChannelError('stale', '핸드셰이크 시각이 허용 범위를 벗어났습니다.');
  const pub = deps.devicePublicKey(hs1.deviceId);
  if (!pub) throw new ChannelError('unknown_device', '등록되지 않았거나 폐기된 기기입니다.');
  const ok = await verify(pub, hs1.sig, transcript('cvp-remote/hs1', PROTOCOL_VERSION, deps.hostId, hs1.deviceId, hs1.eph, hs1.nonce, hs1.ts));
  if (!ok) throw new ChannelError('device_auth', '기기 서명 검증에 실패했습니다.');
  if (!deps.nonces.claim(hs1.nonce, now)) throw new ChannelError('replay', '이미 사용된 핸드셰이크입니다.');
  const eph = await generateEphemeral();
  const nonce = b64url(randomBytes(32));
  const sig = await sign(deps.identity.privateKey, transcript('cvp-remote/hs2', PROTOCOL_VERSION, deps.hostId, hs1.deviceId, hs1.eph, hs1.nonce, eph.publicRaw, nonce));
  const channel = await deriveChannel(await ecdh(eph, hs1.eph), hs1.nonce, nonce, deps.hostId, hs1.deviceId, 'host', 'session');
  return { frame: JSON.stringify({ k: 'hs2', v: PROTOCOL_VERSION, hostId: deps.hostId, eph: eph.publicRaw, nonce, sig }), channel, deviceId: hs1.deviceId };
}

// ---------------------------------------------------------------------------
// Pairing handshake (one-time code shown on the host, delivered out of band)
// ---------------------------------------------------------------------------

async function pairingKey(code: string, hostId: string): Promise<Uint8Array> {
  return hkdf(utf8(code), utf8(hostId), `cvp-remote/v${PROTOCOL_VERSION} pairing`);
}

export interface PairingStart { eph: EphemeralKey; nonce: string; frame: string; hostId: string; devicePub: string; code: string }

export async function devicePairStart(identity: IdentityKeyPair, hostId: string, code: string, name: string, now = Date.now()): Promise<PairingStart> {
  const eph = await generateEphemeral();
  const nonce = b64url(randomBytes(32));
  const ts = Math.floor(now);
  const body = transcript('cvp-remote/pair1', PROTOCOL_VERSION, hostId, identity.publicRaw, eph.publicRaw, nonce, ts, name);
  const mac = b64url(await hmac(await pairingKey(code, hostId), body));
  const sig = await sign(identity.privateKey, body);
  return { eph, nonce, hostId, code, devicePub: identity.publicRaw, frame: JSON.stringify({ k: 'pair1', v: PROTOCOL_VERSION, hostId, devicePub: identity.publicRaw, eph: eph.publicRaw, nonce, ts, name, mac, sig }) };
}

export async function devicePairFinish(state: PairingStart, pair2: ChannelFrame, expectedHostFingerprint: string): Promise<{ channel: SecureChannel; hostPub: string }> {
  if (pair2.k !== 'pair2' || pair2.v !== PROTOCOL_VERSION || pair2.hostId !== state.hostId) throw new ChannelError('bad_handshake', '페어링 응답이 올바르지 않습니다.');
  if (await fingerprint(pair2.hostPub) !== expectedHostFingerprint) throw new ChannelError('host_auth', '호스트 지문이 페어링 링크와 다릅니다. 연결을 중단합니다.');
  const ok = await verify(pair2.hostPub, pair2.sig, transcript('cvp-remote/pair2', PROTOCOL_VERSION, state.hostId, pair2.hostPub, state.devicePub, state.eph.publicRaw, state.nonce, pair2.eph, pair2.nonce));
  if (!ok) throw new ChannelError('host_auth', '호스트 서명 검증에 실패했습니다.');
  const secret = concatBytes(await ecdh(state.eph, pair2.eph), await pairingKey(state.code, state.hostId));
  return { channel: await deriveChannel(secret, state.nonce, pair2.nonce, state.hostId, state.devicePub.slice(0, 43), 'device', 'pairing'), hostPub: pair2.hostPub };
}

export interface PairingOfferCheck { code: string }

/** Host side: finds the matching one-time code, verifies proof of possession and answers. */
export async function hostPairAccept(
  pair1: ChannelFrame,
  deps: { hostId: string; identity: IdentityKeyPair; offers: () => PairingOfferCheck[]; nonces: NonceCache; now?: number },
): Promise<{ frame: string; channel: SecureChannel; offer: PairingOfferCheck; devicePub: string; name: string }> {
  if (pair1.k !== 'pair1') throw new ChannelError('bad_handshake', '페어링 요청이 필요합니다.');
  if (pair1.v !== PROTOCOL_VERSION) throw new ChannelError('unsupported_version', `지원하지 않는 채널 버전입니다: ${pair1.v}`);
  if (pair1.hostId !== deps.hostId) throw new ChannelError('bad_handshake', '다른 호스트를 위한 페어링 요청입니다.');
  const now = deps.now ?? Date.now();
  if (Math.abs(now - pair1.ts) > HANDSHAKE_SKEW_MS) throw new ChannelError('stale', '페어링 요청 시각이 허용 범위를 벗어났습니다.');
  const body = transcript('cvp-remote/pair1', PROTOCOL_VERSION, pair1.hostId, pair1.devicePub, pair1.eph, pair1.nonce, pair1.ts, pair1.name);
  let match: PairingOfferCheck | undefined;
  const mac = fromB64url(pair1.mac);
  for (const offer of deps.offers()) {
    if (bytesEqual(await hmac(await pairingKey(offer.code, deps.hostId), body), mac)) match = offer;
  }
  if (!match) throw new ChannelError('bad_code', '페어링 코드가 올바르지 않거나 만료되었습니다.');
  if (!await verify(pair1.devicePub, pair1.sig, body)) throw new ChannelError('device_auth', '기기 서명 검증에 실패했습니다.');
  if (!deps.nonces.claim(pair1.nonce, now)) throw new ChannelError('replay', '이미 사용된 페어링 요청입니다.');
  const eph = await generateEphemeral();
  const nonce = b64url(randomBytes(32));
  const sig = await sign(deps.identity.privateKey, transcript('cvp-remote/pair2', PROTOCOL_VERSION, deps.hostId, deps.identity.publicRaw, pair1.devicePub, pair1.eph, pair1.nonce, eph.publicRaw, nonce));
  const secret = concatBytes(await ecdh(eph, pair1.eph), await pairingKey(match.code, deps.hostId));
  const channel = await deriveChannel(secret, pair1.nonce, nonce, deps.hostId, pair1.devicePub.slice(0, 43), 'host', 'pairing');
  return { frame: JSON.stringify({ k: 'pair2', v: PROTOCOL_VERSION, hostId: deps.hostId, hostPub: deps.identity.publicRaw, eph: eph.publicRaw, nonce, sig }), channel, offer: match, devicePub: pair1.devicePub, name: pair1.name };
}
