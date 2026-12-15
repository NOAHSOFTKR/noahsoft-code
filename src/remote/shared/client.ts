// Remote client used by the Remote Web app and by tests. Runs in browsers and Node.
// Handles pairing, the encrypted session handshake, request IDs with safe retry,
// event sequence tracking and automatic recovery of missed events after reconnect.
import { deviceFinish, deviceHello, devicePairFinish, devicePairStart, parseFrame, type SecureChannel } from './channel.js';
import { sign, transcript, type IdentityKeyPair } from './crypto.js';
import { fromB64url, fromUtf8, randomId } from './encoding.js';
import {
  PROTOCOL_MIN_VERSION, PROTOCOL_VERSION, RELAY_VERSION,
  type AppMessage, type HostEvent, type HostInfoView, type MethodName, type SessionEventEnvelope,
} from './protocol.js';

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type SocketFactory = (url: string) => WebSocketLike;

export interface PairingLink { v: 1; r: string; h: string; n: string; c: string; f: string; x: number; t?: string }

export interface DeviceCredentials {
  relayUrl: string;
  hostId: string;
  hostName: string;
  hostPub: string;
  hostFingerprint: string;
  deviceId: string;
  token: string;
}

export class RemoteClientError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function parsePairingLink(input: string): PairingLink {
  const m = /(?:^|#|&)pair=([A-Za-z0-9_-]+)/.exec(input);
  if (!m) throw new RemoteClientError('bad_link', '페어링 링크가 아닙니다.');
  let link: PairingLink;
  try { link = JSON.parse(fromUtf8(fromB64url(m[1]))); } catch { throw new RemoteClientError('bad_link', '페어링 링크를 읽을 수 없습니다.'); }
  if (link?.v !== 1 || typeof link.r !== 'string' || typeof link.h !== 'string' || typeof link.c !== 'string' || typeof link.f !== 'string') {
    throw new RemoteClientError('bad_link', '페어링 링크 형식이 올바르지 않습니다.');
  }
  if (typeof link.x === 'number' && link.x < Date.now()) throw new RemoteClientError('expired', '페어링 링크가 만료되었습니다. 호스트에서 새 링크를 만드세요.');
  return link;
}

export function socketUrl(relayUrl: string): string {
  const u = new URL(relayUrl);
  u.protocol = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/$/, '')}/v1/connect`;
  u.hash = ''; u.search = '';
  return u.toString();
}

function textOf(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return fromUtf8(new Uint8Array(data));
  if (data && typeof (data as { toString(): string }).toString === 'function') return (data as { toString(): string }).toString();
  return '';
}

/** Opens a socket, authenticates with the relay and resolves once the relay says `ready`. */
function openRelay(factory: SocketFactory, relayUrl: string, auth: Record<string, unknown>, challenge?: (nonce: string) => Promise<string>): Promise<{ ws: WebSocketLike; hostOnline: boolean; queue: string[]; wait: () => Promise<string> }> {
  return new Promise((resolve, reject) => {
    const ws = factory(socketUrl(relayUrl));
    const queue: string[] = [];
    let waiter: ((s: string) => void) | undefined;
    let failer: ((e: Error) => void) | undefined;
    let ready = false;
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', v: RELAY_VERSION, ...auth }));
    ws.onerror = () => undefined;
    ws.onclose = (ev) => {
      const err = new RemoteClientError('closed', `Relay 연결이 닫혔습니다(${ev.code} ${ev.reason}).`);
      if (!ready) reject(err);
      failer?.(err);
    };
    ws.onmessage = async (ev) => {
      let msg: any;
      try { msg = JSON.parse(textOf(ev.data)); } catch { return; }
      if (!ready) {
        if (msg.t === 'challenge' && challenge) { ws.send(JSON.stringify({ t: 'challenge_response', sig: await challenge(msg.nonce) })); return; }
        if (msg.t === 'ready') { ready = true; resolve({ ws, hostOnline: msg.hostOnline !== false, queue, wait: () => new Promise((res, rej) => { const q = queue.shift(); if (q !== undefined) res(q); else { waiter = res; failer = rej; } }) }); return; }
        if (msg.t === 'error') { reject(new RemoteClientError(msg.code, msg.message)); ws.close(); }
        return;
      }
      if (msg.t === 'frame' && typeof msg.data === 'string') {
        if (waiter) { const w = waiter; waiter = undefined; failer = undefined; w(msg.data); } else queue.push(msg.data);
      } else if (msg.t === 'host_status' && msg.online === false) {
        failer?.(new RemoteClientError('host_offline', '호스트가 오프라인입니다.'));
      } else if (msg.t === 'error' || msg.t === 'revoked') {
        failer?.(new RemoteClientError(msg.code ?? 'revoked', msg.message ?? '기기가 폐기되었습니다.'));
      }
    };
  });
}

/** Pairs this device with a host using a one-time link from the host terminal. */
export async function pairDevice(o: { link: PairingLink; identity: IdentityKeyPair; name: string; socket: SocketFactory; token?: string; timeoutMs?: number }): Promise<DeviceCredentials> {
  const token = o.token ?? o.link.t;
  if (!token) throw new RemoteClientError('no_token', 'Relay 계정 토큰이 필요합니다(NS Account 로그인).');
  const relay = await openRelay(o.socket, o.link.r, { role: 'pairing', token, hostId: o.link.h });
  const timer = setTimeout(() => relay.ws.close(4000, 'timeout'), o.timeoutMs ?? 30_000);
  try {
    if (!relay.hostOnline) throw new RemoteClientError('host_offline', '호스트가 오프라인입니다. 호스트에서 원격 제어를 실행하세요.');
    const start = await devicePairStart(o.identity, o.link.h, o.link.c, o.name);
    relay.ws.send(JSON.stringify({ t: 'frame', data: start.frame }));
    const reply = parseFrame(await relay.wait());
    if (reply.k === 'err') throw new RemoteClientError(reply.code, `호스트가 페어링을 거부했습니다(${reply.code}).`);
    const { channel, hostPub } = await devicePairFinish(start, reply, o.link.f);
    const msgFrame = parseFrame(await relay.wait());
    if (msgFrame.k !== 'msg') throw new RemoteClientError('bad_frame', '페어링 응답이 올바르지 않습니다.');
    const paired = await channel.open(msgFrame) as { type: string; deviceId: string; hostId: string; hostName: string };
    if (paired.type !== 'paired' || paired.hostId !== o.link.h) throw new RemoteClientError('bad_frame', '페어링 응답이 올바르지 않습니다.');
    return { relayUrl: o.link.r, hostId: o.link.h, hostName: paired.hostName, hostPub, hostFingerprint: o.link.f, deviceId: paired.deviceId, token };
  } finally {
    clearTimeout(timer);
    relay.ws.close(1000, 'paired');
  }
}

export type ClientState = 'connecting' | 'online' | 'reconnecting' | 'host_offline' | 'closed' | 'revoked' | 'failed';

interface Pending { method: string; params: unknown; ts: number; resolve: (v: any) => void; reject: (e: Error) => void; sent: boolean }

export interface RemoteClientOptions {
  creds: DeviceCredentials;
  identity: IdentityKeyPair;
  socket: SocketFactory;
  clientName: string;
  onSessionEvent?: (e: SessionEventEnvelope) => void;
  onHostEvent?: (e: HostEvent) => void;
  onState?: (state: ClientState, detail?: string) => void;
  /** Called after each (re)connect with fresh host info. */
  onHello?: (info: HostInfoView) => void;
  /** Called when a subscription could not be continued exactly (events missed). */
  onGap?: (sessionId: string) => void;
  /**
   * NS Account token refresh point for devices. Called once when the relay refuses the stored
   * account token on reconnect; return a new token to retry, or undefined to require a new sign-in.
   */
  refreshToken?: (current: string) => Promise<string | undefined>;
  /** Called after refreshToken produced a token that the client will use from now on (persist it). */
  onTokenRefreshed?: (token: string) => void | Promise<void>;
  reconnect?: boolean;
  requestTimeoutMs?: number;
}

export class RemoteClient {
  private ws?: WebSocketLike;
  private channel?: SecureChannel;
  private pending = new Map<string, Pending>();
  private subs = new Map<string, { epoch?: string; seq: number }>();
  private closed = false;
  private retry = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private tokenRefreshTried = false;
  private refreshing = false;
  state: ClientState = 'connecting';
  info?: HostInfoView;

  constructor(private readonly o: RemoteClientOptions) {}

  private setState(state: ClientState, detail?: string) { this.state = state; this.o.onState?.(state, detail); }

  /** Resolves after the first successful handshake and hello. */
  async connect(): Promise<HostInfoView> {
    this.closed = false;
    this.tokenRefreshTried = false;
    try {
      return await this.open();
    } catch (e) {
      // An expired stored token (e.g. app cold start) gets one refresh attempt before failing.
      if ((e as RemoteClientError).code === 'unauthorized' && await this.refreshToken()) return this.open();
      throw e;
    }
  }

  private async open(): Promise<HostInfoView> {
    const { creds, identity } = this.o;
    this.setState(this.retry ? 'reconnecting' : 'connecting');
    const relay = await openRelay(this.o.socket, creds.relayUrl, { role: 'device', token: creds.token, hostId: creds.hostId, deviceId: creds.deviceId },
      nonce => sign(identity.privateKey, transcript('cvp-relay/challenge', nonce, creds.deviceId, creds.hostId)));
    if (!relay.hostOnline) {
      relay.ws.close(1000, 'host_offline');
      this.setState('host_offline');
      throw new RemoteClientError('host_offline', '호스트가 오프라인입니다.');
    }
    const hs = await deviceHello(identity, creds.deviceId, creds.hostId);
    relay.ws.send(JSON.stringify({ t: 'frame', data: hs.frame }));
    const reply = parseFrame(await relay.wait());
    if (reply.k === 'err') { relay.ws.close(); throw new RemoteClientError(reply.code, `호스트가 연결을 거부했습니다(${reply.code}).`); }
    const channel = await deviceFinish(hs, reply, creds.hostPub);
    this.ws = relay.ws;
    this.channel = channel;
    // From here on frames are decrypted in order.
    const handleFrame = (data: string) => {
      let frame;
      try { frame = parseFrame(data); } catch { relay.ws.close(4000, 'bad_frame'); return; }
      if (frame.k !== 'msg') return;
      channel.open(frame).then(m => this.onMessage(m as AppMessage), () => relay.ws.close(4000, 'channel'));
    };
    for (const q of relay.queue.splice(0)) handleFrame(q);
    relay.ws.onmessage = (ev) => {
      let msg: any;
      try { msg = JSON.parse(textOf(ev.data)); } catch { return; }
      if (msg.t === 'frame' && typeof msg.data === 'string') handleFrame(msg.data);
      else if (msg.t === 'host_status' && msg.online === false) { this.setState('host_offline'); relay.ws.close(1000, 'host_offline'); }
      else if (msg.t === 'revoked') { this.closed = true; this.setState('revoked'); }
    };
    relay.ws.onclose = (ev) => this.onClose(ev.code, ev.reason);
    const hello = await this.call<HostInfoView & { protocol: number }>('hello', { protocol: PROTOCOL_VERSION, minProtocol: PROTOCOL_MIN_VERSION, client: this.o.clientName }, randomId());
    this.retry = 0;
    this.tokenRefreshTried = false;
    this.info = hello;
    this.setState('online');
    this.o.onHello?.(hello);
    // Resend requests that were in flight when the connection dropped. The host deduplicates by ID.
    for (const [id, p] of this.pending) if (!p.sent) this.transmit(id, p);
    for (const [sessionId, sub] of this.subs) void this.resubscribe(sessionId, sub);
    return hello;
  }

  private onClose(code: number, reason: string) {
    this.ws = undefined;
    this.channel?.close();
    this.channel = undefined;
    for (const p of this.pending.values()) p.sent = false;
    if (this.closed || this.state === 'revoked') {
      for (const p of this.pending.values()) p.reject(new RemoteClientError('closed', '연결이 종료되었습니다.'));
      this.pending.clear();
      if (this.state !== 'revoked') this.setState('closed');
      return;
    }
    if (code === 4005 || reason === 'revoked') { this.closed = true; this.setState('revoked'); return; }
    if (this.state !== 'host_offline') this.setState('reconnecting', `${code} ${reason}`);
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.closed || this.o.reconnect === false || this.retryTimer || this.refreshing) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.retry++, 6)) * (0.75 + Math.random() * 0.5);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.open().catch((e: RemoteClientError) => {
        if (['device_unknown', 'device_auth', 'unknown_device', 'forbidden'].includes(e.code)) { this.closed = true; this.setState('revoked', e.message); return; }
        // An expired or rejected account token needs a new sign-in, not endless retries.
        if (e.code === 'unauthorized') { void this.refreshAfterRefusal(); return; }
        this.scheduleReconnect();
      });
    }, delay);
  }

  private async refreshAfterRefusal() {
    if (await this.refreshToken()) { this.scheduleReconnect(); return; }
    if (this.closed) return;
    this.closed = true;
    this.setState('failed', '계정 인증이 만료되었거나 거부되었습니다. 다시 로그인하세요.');
  }

  /** Asks refreshToken once per successful connection; true when a new token is now in use. */
  private async refreshToken(): Promise<boolean> {
    if (!this.o.refreshToken || this.tokenRefreshTried) return false;
    this.tokenRefreshTried = true;
    this.refreshing = true;
    let token: string | undefined;
    try { token = (await this.o.refreshToken(this.o.creds.token))?.trim(); } catch { token = undefined; }
    finally { this.refreshing = false; }
    if (this.closed) return false;
    if (!token || token === this.o.creds.token || token.length > 16_384 || /[\s\x00-\x1f\x7f]/.test(token)) return false;
    this.o.creds = { ...this.o.creds, token };
    try { await this.o.onTokenRefreshed?.(token); } catch { /* persisting is best effort; the client keeps the new token */ }
    return true;
  }

  /** Forces a reconnect now (e.g. after the app returns to the foreground). */
  reconnectNow() {
    if (this.closed) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    if (this.ws) { this.ws.close(4100, 'client_reconnect'); return; }
    this.retry = 0;
    this.scheduleReconnect();
  }

  /** Drops the transport without closing the client (testing reconnect). */
  dropConnection() { this.ws?.close(4101, 'drop'); }

  close() {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close(1000, 'client_close');
  }

  private transmit(id: string, p: Pending) {
    if (!this.channel || !this.ws) return;
    const ws = this.ws;
    p.sent = true;
    void this.channel.seal({ type: 'req', id, ts: p.ts, method: p.method, params: p.params }, f => ws.send(JSON.stringify({ t: 'frame', data: f }))).catch(() => { p.sent = false; });
  }

  private call<T>(method: string, params: unknown, id = randomId()): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { method, params, ts: Date.now(), resolve, reject, sent: false };
      this.pending.set(id, p);
      const timeout = this.o.requestTimeoutMs ?? 60_000;
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new RemoteClientError('timeout', `요청 시간이 초과되었습니다: ${method}`));
      }, timeout);
      p.resolve = (v) => { clearTimeout(timer); resolve(v); };
      p.reject = (e) => { clearTimeout(timer); reject(e); };
      this.transmit(id, p);
    });
  }

  /**
   * Sends a request. Pass a stable `id` to make a user action idempotent: if the connection
   * drops before the answer, the same id is resent after reconnect and the host executes it once.
   */
  request<T = any>(method: MethodName, params: Record<string, unknown> = {}, id?: string): Promise<T> {
    return this.call<T>(method, params, id);
  }

  /** Raw send used by tests to check host-side validation. */
  requestRaw<T = any>(method: string, params: unknown, id?: string): Promise<T> {
    return this.call<T>(method, params, id);
  }

  async subscribe(sessionId: string) {
    const sub = this.subs.get(sessionId) ?? { seq: 0 };
    this.subs.set(sessionId, sub);
    return this.resubscribe(sessionId, sub);
  }

  unsubscribe(sessionId: string) {
    this.subs.delete(sessionId);
    return this.request('session.unsubscribe', { sessionId }).catch(() => undefined);
  }

  /** Position of the last applied event, for display and tests. */
  position(sessionId: string) { return this.subs.get(sessionId); }

  private async resubscribe(sessionId: string, sub: { epoch?: string; seq: number }) {
    const result = await this.request<{ epoch: string; seq: number; gap: boolean; events: SessionEventEnvelope[]; session: unknown; approvals: unknown; queue: unknown }>('session.subscribe',
      sub.epoch ? { sessionId, epoch: sub.epoch, afterSeq: sub.seq } : { sessionId });
    if (result.gap || (sub.epoch && sub.epoch !== result.epoch)) this.o.onGap?.(sessionId);
    if (sub.epoch !== result.epoch) sub.seq = 0;
    sub.epoch = result.epoch;
    for (const e of result.events) this.applyEvent(e, true);
    if (sub.seq < result.seq && !result.events.length) sub.seq = result.seq;
    // The host sends a bounded page; fetch the rest from the new position.
    else if (sub.seq < result.seq && this.subs.get(sessionId) === sub) await this.resubscribe(sessionId, sub);
    return result;
  }

  private applyEvent(e: SessionEventEnvelope, replay = false) {
    const sub = this.subs.get(e.sessionId);
    if (!sub) return;
    if (sub.epoch && e.epoch !== sub.epoch) return;
    if (e.seq <= sub.seq) return; // duplicate
    if (!replay && sub.seq && e.seq !== sub.seq + 1) {
      // Missed events: fetch them before applying anything newer.
      void this.resubscribe(e.sessionId, sub);
      return;
    }
    sub.seq = e.seq;
    this.o.onSessionEvent?.(e);
  }

  private onMessage(m: AppMessage) {
    if (m.type === 'res') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new RemoteClientError(m.error.code, m.error.message));
      return;
    }
    if (m.type === 'event' && m.scope === 'session') { this.applyEvent(m); return; }
    if (m.type === 'event' && m.scope === 'host') {
      if (m.event.kind === 'device_revoked' && m.event.deviceId === this.o.creds.deviceId) { this.closed = true; this.setState('revoked'); }
      this.o.onHostEvent?.(m.event);
    }
  }
}
