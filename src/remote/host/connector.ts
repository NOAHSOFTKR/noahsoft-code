// Remote Connector: keeps the host connected to the relay, runs the encrypted handshake with
// each device connection and hands decrypted requests to the controller.
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { AccountReauthRequired, DevAccountAuth, type AccountTokenSource } from '../account.js';
import { ChannelError, hostAccept, hostPairAccept, NonceCache, parseFrame, type SecureChannel } from '../shared/channel.js';
import { fingerprint } from '../shared/crypto.js';
import { b64url, utf8 } from '../shared/encoding.js';
import { RELAY_VERSION, type AppMessage } from '../shared/protocol.js';
import { DeviceConnection, RequestCache } from './controller.js';
import { DEFAULT_GRANT, type DeviceGrant, type DeviceStore, type HostIdentity } from './devices.js';
import type { SessionManager } from './manager.js';

export interface PairingOffer { code: string; expiresAt: number; grant: DeviceGrant; url: string; used?: boolean }

interface PeerState {
  role: 'device' | 'pairing';
  deviceId?: string;
  channel?: SecureChannel;
  controller?: DeviceConnection;
  handshaking?: boolean;
  failures: number;
}

export interface ConnectorOptions {
  relayUrl: string;
  tokens: AccountTokenSource;
  identity: HostIdentity;
  devices: DeviceStore;
  manager: SessionManager;
  /** Called before accepting a new device. Return false to refuse. */
  confirmPairing?: (info: { name: string; fingerprint: string }) => Promise<boolean>;
  log?: (line: string) => void;
}

export type ConnectorState = 'connecting' | 'online' | 'offline' | 'stopped' | 'rejected';

export function relayHttpBase(relayUrl: string): string {
  const u = new URL(relayUrl);
  if (u.protocol === 'ws:') u.protocol = 'http:';
  if (u.protocol === 'wss:') u.protocol = 'https:';
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Relay 주소는 http(s) 또는 ws(s)여야 합니다.');
  if (u.username || u.password) throw new Error('Relay 주소에 사용자 정보를 넣을 수 없습니다.');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && !local) throw new Error('원격 Relay는 https/wss만 허용됩니다(로컬 개발 제외).');
  u.pathname = u.pathname.replace(/\/+$/, '');
  u.search = ''; u.hash = '';
  return u.toString().replace(/\/$/, '');
}

function relaySocketUrl(relayUrl: string): string {
  const u = new URL(relayHttpBase(relayUrl));
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/$/, '')}/v1/connect`;
  return u.toString();
}

export class RemoteConnector {
  private ws?: WebSocket;
  private peers = new Map<string, PeerState>();
  private offers: PairingOffer[] = [];
  private readonly nonces = new NonceCache();
  private readonly cache = new RequestCache();
  private retry = 0;
  /** Consecutive account-token refusals since the last accepted connection. */
  private authFailures = 0;
  private retryTimer?: NodeJS.Timeout;
  private stopped = false;
  state: ConnectorState = 'offline';
  lastError?: string;
  connectedAt?: number;

  constructor(private readonly o: ConnectorOptions) {}

  start(): void {
    this.stopped = false;
    this.authFailures = 0;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    for (const p of this.peers.values()) { p.controller?.close(); p.channel?.close(); }
    this.peers.clear();
    this.offers = [];
    this.state = 'stopped';
    const ws = this.ws;
    this.ws = undefined;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>(resolve => { ws.once('close', () => resolve()); ws.close(1000, 'host_stop'); setTimeout(resolve, 1000).unref(); });
    }
  }

  status() {
    return { state: this.state, relay: relayHttpBase(this.o.relayUrl), hostId: this.o.identity.hostId, fingerprint: this.o.identity.fingerprint,
      connectedDevices: [...this.peers.values()].filter(p => p.controller).length, pairingOffers: this.offers.filter(o => !o.used && o.expiresAt > Date.now()).length,
      lastError: this.lastError, connectedAt: this.connectedAt };
  }

  private log(line: string) { this.o.log?.(line); }

  private connect() {
    if (this.stopped) return;
    this.state = 'connecting';
    // Get the account token before opening the socket, so a slow token provider does not run
    // into the relay's authentication timeout.
    this.o.tokens.getToken().then(token => this.openSocket(token), (error) => {
      if (this.stopped) return;
      this.lastError = `계정 토큰을 가져오지 못했습니다: ${(error as Error).message}`;
      this.log(this.lastError);
      // A sign-in that is gone needs the user (cvp remote login); retrying cannot fix it.
      if (error instanceof AccountReauthRequired) { this.state = 'rejected'; this.stopped = true; return; }
      this.state = 'offline';
      this.scheduleReconnect();
    });
  }

  private openSocket(token: string) {
    if (this.stopped) return;
    let ws: WebSocket;
    try { ws = new WebSocket(relaySocketUrl(this.o.relayUrl), { maxPayload: 2_000_000, handshakeTimeout: 15_000 }); }
    catch (error) { this.lastError = (error as Error).message; this.state = 'offline'; this.scheduleReconnect(); return; }
    this.ws = ws;
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'auth', v: RELAY_VERSION, role: 'host', token, hostId: this.o.identity.hostId, hostName: this.o.identity.hostName }));
    });
    ws.on('message', (raw) => { void this.onRelayMessage(ws, raw.toString()); });
    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      for (const p of this.peers.values()) { p.controller?.close(); p.channel?.close(); }
      this.peers.clear();
      if (this.state !== 'rejected') this.state = this.stopped ? 'stopped' : 'offline';
      if (!this.stopped) this.scheduleReconnect();
    });
    ws.on('error', (error) => { this.lastError = error.message; });
  }

  private scheduleReconnect() {
    if (this.stopped || this.retryTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.retry++, 5)) * (0.75 + Math.random() * 0.5);
    this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.connect(); }, delay);
    this.retryTimer.unref();
  }

  private relaySend(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async onRelayMessage(ws: WebSocket, text: string) {
    let msg: any;
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg?.t) {
      case 'ready':
        this.state = 'online';
        this.retry = 0;
        this.authFailures = 0;
        this.lastError = undefined;
        this.connectedAt = Date.now();
        this.log(`Relay 연결됨 (${relayHttpBase(this.o.relayUrl)})`);
        // Re-announce devices so a relay that lost its registry can route them again.
        for (const d of this.o.devices.list()) {
          if (d.revokedAt) this.relaySend({ t: 'revoke_device', deviceId: d.deviceId });
          else this.relaySend({ t: 'register_device', deviceId: d.deviceId, publicKey: d.publicKey, name: d.name });
        }
        return;
      case 'error':
        this.lastError = `${msg.code}: ${msg.message}`;
        if (msg.code === 'unauthorized') this.o.tokens.invalidate?.();
        if (msg.code === 'unauthorized' && this.o.tokens.invalidate && ++this.authFailures <= 2) {
          // A refreshable token source gets a fresh token on the next connection attempt.
          this.log('Relay가 계정 토큰을 거부해 새 토큰으로 다시 연결합니다.');
        } else if (['unauthorized', 'forbidden', 'bad_auth'].includes(msg.code)) { this.state = 'rejected'; this.stopped = true; }
        this.log(`Relay 오류: ${this.lastError}`);
        return;
      case 'peer_closed': {
        const p = this.peers.get(msg.connId);
        p?.controller?.close();
        p?.channel?.close();
        this.peers.delete(msg.connId);
        return;
      }
      case 'frame':
        if (typeof msg.from === 'string' && typeof msg.data === 'string' && (msg.role === 'device' || msg.role === 'pairing')) await this.onPeerFrame(msg.from, msg.role, msg.deviceId, msg.data);
        return;
    }
  }

  private sendFrame(connId: string, data: string) { this.relaySend({ t: 'frame', to: connId, data }); }
  private disconnect(connId: string) { this.relaySend({ t: 'disconnect', to: connId }); this.peers.delete(connId); }

  private async onPeerFrame(connId: string, role: 'device' | 'pairing', relayDeviceId: string | undefined, data: string) {
    let peer = this.peers.get(connId);
    if (!peer) { peer = { role, deviceId: relayDeviceId, failures: 0 }; this.peers.set(connId, peer); }
    if (peer.role !== role) return this.disconnect(connId);
    let frame;
    try { frame = parseFrame(data); } catch { return this.disconnect(connId); }
    try {
      if (!peer.channel) {
        if (peer.handshaking) return;
        peer.handshaking = true;
        if (role === 'pairing') return await this.pair(connId, peer, frame);
        if (frame.k !== 'hs1') throw new ChannelError('bad_handshake', '핸드셰이크가 필요합니다.');
        // The relay-authenticated device id and the signed handshake must name the same device.
        if (frame.deviceId !== relayDeviceId) throw new ChannelError('device_auth', '기기 ID가 일치하지 않습니다.');
        const r = await hostAccept(frame, { hostId: this.o.identity.hostId, identity: this.o.identity.keys, devicePublicKey: id => this.o.devices.get(id)?.publicKey, nonces: this.nonces });
        peer.channel = r.channel;
        peer.deviceId = r.deviceId;
        this.sendFrame(connId, r.frame);
        peer.controller = new DeviceConnection(r.deviceId, {
          manager: this.o.manager, devices: this.o.devices, hostId: this.o.identity.hostId, hostName: this.o.identity.hostName, cache: this.cache,
          revokeDevice: (id, by) => this.revokeDevice(id, by),
        }, (m: AppMessage) => { void peer!.channel?.seal(m, f => this.sendFrame(connId, f)).catch(() => undefined); });
        this.o.manager.audit.record('remote.connected', { device: r.deviceId, conn: connId });
        return;
      }
      if (frame.k !== 'msg') throw new ChannelError('bad_frame', '암호화된 메시지만 허용됩니다.');
      const message = await peer.channel.open(frame);
      if (!peer.deviceId || !this.o.devices.get(peer.deviceId)) throw new ChannelError('revoked', '폐기된 기기입니다.');
      await peer.controller?.handle(message);
    } catch (error) {
      const code = error instanceof ChannelError ? error.code : 'internal';
      this.o.manager.audit.record('remote.channel_rejected', { conn: connId, device: peer.deviceId ?? relayDeviceId, code });
      if (!peer.channel) this.sendFrame(connId, JSON.stringify({ k: 'err', code }));
      peer.controller?.close();
      peer.channel?.close();
      this.disconnect(connId);
    }
  }

  // -------------------------------------------------------------------------
  // Pairing
  // -------------------------------------------------------------------------

  async createPairingOffer(options: { grant?: DeviceGrant; ttlMs?: number } = {}): Promise<PairingOffer> {
    const code = b64url(new Uint8Array(randomBytes(16)));
    const expiresAt = Date.now() + (options.ttlMs ?? 10 * 60_000);
    const base = relayHttpBase(this.o.relayUrl);
    const link: Record<string, unknown> = { v: 1, r: base, h: this.o.identity.hostId, n: this.o.identity.hostName, c: code, f: this.o.identity.fingerprint, x: expiresAt };
    // Development only: the device gets a development account token. Production devices sign in with NS Account.
    if (this.o.tokens instanceof DevAccountAuth && this.o.tokens.accountId) link.t = this.o.tokens.mint(this.o.tokens.accountId, 'device', 30 * 24 * 3600);
    const offer: PairingOffer = { code, expiresAt, grant: options.grant ?? { ...DEFAULT_GRANT }, url: `${base}/#pair=${b64url(utf8(JSON.stringify(link)))}` };
    this.offers = this.offers.filter(o => !o.used && o.expiresAt > Date.now()).concat(offer).slice(-5);
    this.o.manager.audit.record('pairing.offer_created', { expiresAt, capabilities: offer.grant.capabilities });
    return offer;
  }

  private async pair(connId: string, peer: PeerState, frame: ReturnType<typeof parseFrame>) {
    const r = await hostPairAccept(frame, {
      hostId: this.o.identity.hostId, identity: this.o.identity.keys, nonces: this.nonces,
      offers: () => this.offers.filter(o => !o.used && o.expiresAt > Date.now()),
    });
    const offer = r.offer as PairingOffer;
    // One-time: two attempts with the same code can both pass the checks above (they await);
    // only the first to get here may use the offer.
    if (offer.used || offer.expiresAt <= Date.now()) throw new ChannelError('pairing_used', '이미 사용했거나 만료된 페어링 링크입니다.');
    offer.used = true;
    const fp = await fingerprint(r.devicePub);
    if (this.o.confirmPairing && !await this.o.confirmPairing({ name: r.name, fingerprint: fp })) {
      this.o.manager.audit.record('pairing.refused', { name: r.name, fingerprint: fp });
      throw new ChannelError('refused', '호스트에서 기기 등록을 거부했습니다.');
    }
    const device = await this.o.devices.add(r.name, r.devicePub, offer.grant);
    this.relaySend({ t: 'register_device', deviceId: device.deviceId, publicKey: device.publicKey, name: device.name });
    this.o.manager.audit.record('pairing.device_added', { device: device.deviceId, name: device.name, fingerprint: device.fingerprint, capabilities: device.grant.capabilities });
    this.log(`기기 등록: ${device.name} (${device.fingerprint})`);
    this.sendFrame(connId, r.frame);
    await r.channel.seal({ type: 'paired', deviceId: device.deviceId, hostId: this.o.identity.hostId, hostName: this.o.identity.hostName, grant: device.grant }, f => this.sendFrame(connId, f));
    peer.channel = r.channel;
    setTimeout(() => this.disconnect(connId), 1000).unref();
  }

  async revokeDevice(deviceId: string, by: string): Promise<void> {
    this.o.devices.revoke(deviceId);
    this.cache.drop(deviceId);
    this.relaySend({ t: 'revoke_device', deviceId });
    for (const [connId, p] of this.peers) {
      if (p.deviceId === deviceId) { p.controller?.close(); p.channel?.close(); this.disconnect(connId); }
    }
    this.o.manager.audit.record('device.revoked', { device: deviceId, by });
    this.o.manager.emitHost({ kind: 'device_revoked', deviceId });
  }
}
