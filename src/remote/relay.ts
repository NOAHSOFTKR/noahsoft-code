// Remote Relay: authenticates hosts and devices with an account token, then forwards
// end-to-end encrypted frames between a device and its host. It cannot read or forge
// session content and never receives provider credentials (API keys, WIF tokens).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { z } from 'zod';
import type { AccountIdentity, AccountVerifier } from './account.js';
import { AuditLog } from './audit.js';
import { readJson, writePrivateJson } from './fsutil.js';
import type { NsAccountLinkEndpoints } from './ns-link.js';
import { transcript, verify } from './shared/crypto.js';
import { MAX_FRAME_CHARS, RelayAuth, RelayChallengeResponse, RelayFromHost, RelayFromPeer, type RelayToClient } from './shared/protocol.js';

export const DEFAULT_WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));

/** Environment variables that carry provider credentials. The relay never needs them. */
export const PROVIDER_SECRET_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_SERVICE_ACCOUNT_ID', 'ANTHROPIC_WORKSPACE_ID', 'CVP_GCP_SERVICE_ACCOUNT', 'GOOGLE_APPLICATION_CREDENTIALS',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'CVP_REMOTE_ACCOUNT_TOKEN',
];

/** Removes provider credentials from this process so nothing in the relay can read them. */
export function scrubProviderSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed = PROVIDER_SECRET_ENV.filter(name => env[name] !== undefined);
  for (const name of removed) delete env[name];
  return removed;
}

interface DeviceRecord { accountId: string; hostId: string; publicKey: string; name: string; registeredAt: string; revokedAt?: string }
interface Registry { hosts: Record<string, { accountId: string; firstSeen: string }>; devices: Record<string, DeviceRecord> }

const RegistryFile = z.object({
  hosts: z.record(z.string(), z.object({ accountId: z.string(), firstSeen: z.string() })),
  devices: z.record(z.string(), z.object({ accountId: z.string(), hostId: z.string(), publicKey: z.string(), name: z.string(), registeredAt: z.string(), revokedAt: z.string().optional() })),
});

interface Conn {
  id: string;
  ws: WebSocket;
  role: 'host' | 'device' | 'pairing';
  account: AccountIdentity;
  hostId: string;
  deviceId?: string;
  tokens: number;
  lastRefill: number;
  frames: number;
  alive: boolean;
  timer?: NodeJS.Timeout;
}

export interface RelayOptions {
  verifier: AccountVerifier;
  /** NS Account sign-in endpoints (/v1/auth/*). Without them those paths answer 404. */
  auth?: NsAccountLinkEndpoints;
  dataDir?: string;
  webRoot?: string;
  /** Allowed browser origins for WebSocket upgrades. Same-origin is always allowed. */
  allowedOrigins?: string[];
  maxConnectionsPerAccount?: number;
  maxConnections?: number;
  /** Messages per second per connection (token bucket). */
  rateLimit?: number;
  /**
   * Unauthenticated sockets per remote address. Off by default: behind a reverse proxy every client
   * shares the proxy's address, so only enable it when clients connect to the relay directly.
   */
  maxPendingPerAddress?: number;
  /** Registered devices (including revoked) per host, and hosts per account. */
  maxDevicesPerHost?: number;
  maxHostsPerAccount?: number;
  authTimeoutMs?: number;
  pairingTtlMs?: number;
  log?: (line: string) => void;
}

export class RelayServer {
  readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly conns = new Map<string, Conn>();
  private readonly hosts = new Map<string, Conn>();
  private unauthenticated = 0;
  private readonly pendingByIp = new Map<string, number>();
  private registry: Registry = { hosts: {}, devices: {} };
  readonly audit: AuditLog;
  private heartbeat?: NodeJS.Timeout;
  /** Frames the relay forwarded (test hook to prove it only sees ciphertext). */
  observed?: (data: string) => void;

  constructor(private readonly o: RelayOptions) {
    if (o.dataDir) {
      const parsed = RegistryFile.safeParse(readJson(this.registryFile()) ?? { hosts: {}, devices: {} });
      if (!parsed.success) throw new Error('Relay 기기 등록 파일이 손상되었습니다.');
      this.registry = parsed.data;
    }
    this.audit = new AuditLog(o.dataDir ? path.join(o.dataDir, 'relay-audit.log') : undefined);
    o.auth?.bind({ audit: this.audit, originAllowed: req => this.originAllowed(req) });
    this.server = http.createServer((req, res) => this.serveHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_CHARS + 4096 });
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://relay');
      if (url.pathname !== '/v1/connect' || !this.originAllowed(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      // Unauthenticated sockets count too, and one address may hold only a few of them.
      const ip = req.socket.remoteAddress ?? '';
      if (this.conns.size + this.unauthenticated >= (o.maxConnections ?? 2000) || (o.maxPendingPerAddress !== undefined && (this.pendingByIp.get(ip) ?? 0) >= o.maxPendingPerAddress)) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, req));
    });
  }

  private registryFile() { return path.join(this.o.dataDir!, 'registry.json'); }
  private saveRegistry() { if (this.o.dataDir) writePrivateJson(this.registryFile(), this.registry); }

  private originAllowed(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // Non-browser clients (hosts) send no Origin.
    const host = req.headers.host;
    try {
      const o = new URL(origin);
      if (host && o.host === host) return true;
    } catch { return false; }
    return (this.o.allowedOrigins ?? []).includes(origin);
  }

  listen(port: number, hostname = '127.0.0.1'): Promise<{ port: number; url: string }> {
    this.heartbeat = setInterval(() => {
      for (const c of this.conns.values()) {
        if (!c.alive) { c.ws.terminate(); continue; }
        c.alive = false;
        try { c.ws.ping(); } catch { /* closing */ }
      }
    }, 30_000);
    this.heartbeat.unref();
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, hostname, () => {
        const address = this.server.address() as { port: number };
        const shown = hostname.includes(':') ? `[${hostname}]` : hostname;
        resolve({ port: address.port, url: `http://${shown}:${address.port}` });
      });
    });
  }

  async close(): Promise<void> {
    clearInterval(this.heartbeat);
    for (const c of this.conns.values()) c.ws.terminate();
    this.wss.close();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  // -------------------------------------------------------------------------
  // HTTP: health and the static Remote Web client
  // -------------------------------------------------------------------------

  private serveHttp(req: http.IncomingMessage, res: http.ServerResponse) {
    const headers: Record<string, string> = {
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    };
    const url = new URL(req.url ?? '/', 'http://relay');
    if (url.pathname.startsWith('/v1/auth/')) {
      if (this.o.auth) { void this.o.auth.handle(req, res, headers, url); return; }
      res.writeHead(404, { ...headers, 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, headers); res.end(); return; }
    if (url.pathname === '/healthz') {
      res.writeHead(200, { ...headers, 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, connections: this.conns.size, hosts: this.hosts.size }));
      return;
    }
    const root = path.resolve(this.o.webRoot ?? DEFAULT_WEB_ROOT);
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); } catch { res.writeHead(400, headers); res.end(); return; }
    let file = path.resolve(root, '.' + pathname);
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(404, headers); res.end(); return; }
    try {
      if (!fs.statSync(file).isFile()) throw new Error();
    } catch {
      // SPA fallback
      file = path.join(root, 'index.html');
      if (!fs.existsSync(file)) { res.writeHead(404, { ...headers, 'content-type': 'text/plain; charset=utf-8' }); res.end('Remote Web이 빌드되지 않았습니다(npm run build).'); return; }
    }
    const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };
    const ext = path.extname(file);
    const cache = ext === '.html' || path.basename(file) === 'sw.js' || ext === '.webmanifest' ? 'no-cache' : 'public, max-age=3600';
    res.writeHead(200, { ...headers, 'content-type': types[ext] ?? 'application/octet-stream', 'cache-control': cache });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  }

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------

  private send(c: Conn | undefined, msg: RelayToClient) {
    if (c && c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
  }

  private reject(ws: WebSocket, code: string, message: string, remote?: string) {
    this.audit.record('relay.reject', { code, remote });
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'error', code, message } satisfies RelayToClient));
    ws.close(4001, code);
  }

  private accept(ws: WebSocket, req: http.IncomingMessage) {
    const remote = req.socket.remoteAddress;
    const ip = remote ?? '';
    let counted = true;
    this.unauthenticated++;
    this.pendingByIp.set(ip, (this.pendingByIp.get(ip) ?? 0) + 1);
    const settle = () => {
      if (!counted) return;
      counted = false;
      this.unauthenticated--;
      const n = (this.pendingByIp.get(ip) ?? 1) - 1;
      if (n > 0) this.pendingByIp.set(ip, n); else this.pendingByIp.delete(ip);
    };
    let stage: 'auth' | 'challenge' | 'open' = 'auth';
    let pending: { auth: RelayAuth; account: AccountIdentity; nonce: string; device: DeviceRecord } | undefined;
    const authTimer = setTimeout(() => { if (stage !== 'open') this.reject(ws, 'auth_timeout', '인증 시간이 초과되었습니다.', remote); }, this.o.authTimeoutMs ?? 10_000);
    let conn: Conn | undefined;

    ws.on('message', (raw: RawData, isBinary: boolean) => {
      // Any failure (verifier, disk) rejects this connection instead of crashing the relay.
      handle(raw, isBinary).then(() => { if (stage === 'open') settle(); }, () => this.reject(ws, 'internal', '처리 중 오류가 발생했습니다.', remote));
    });
    const handle = async (raw: RawData, isBinary: boolean) => {
      if (isBinary) return this.reject(ws, 'bad_message', '텍스트 메시지만 허용됩니다.', remote);
      let msg: unknown;
      try { msg = JSON.parse(raw.toString()); } catch { return this.reject(ws, 'bad_message', '메시지 형식이 올바르지 않습니다.', remote); }
      if (stage === 'open' && conn) return this.onMessage(conn, msg);
      if (stage === 'auth') {
        stage = 'challenge'; // Ignore further messages until this one is processed.
        const parsed = RelayAuth.safeParse(msg);
        if (!parsed.success) return this.reject(ws, 'bad_auth', '인증 메시지 형식이 올바르지 않습니다.', remote);
        let account: AccountIdentity;
        try { account = await this.o.verifier.verify(parsed.data.token); }
        catch { return this.reject(ws, 'unauthorized', '계정 인증에 실패했습니다.', remote); }
        if (this.o.verifier.kind === 'ns-account' && account.development) return this.reject(ws, 'unauthorized', '개발용 계정은 허용되지 않습니다.', remote);
        const perAccount = [...this.conns.values()].filter(c => c.account.accountId === account.accountId).length;
        if (perAccount >= (this.o.maxConnectionsPerAccount ?? 50)) return this.reject(ws, 'too_many', '계정당 연결 수 한도를 넘었습니다.', remote);
        const auth = parsed.data;
        const hostOwner = this.registry.hosts[auth.hostId];
        if (auth.role === 'host') {
          if (auth.deviceId) return this.reject(ws, 'bad_auth', '호스트 연결에는 기기 ID를 쓸 수 없습니다.', remote);
          if (hostOwner && hostOwner.accountId !== account.accountId) return this.reject(ws, 'forbidden', '다른 계정에 등록된 호스트입니다.', remote);
          if (!hostOwner) {
            const owned = Object.values(this.registry.hosts).filter(h => h.accountId === account.accountId).length;
            if (owned >= (this.o.maxHostsPerAccount ?? 50)) return this.reject(ws, 'too_many', '계정당 호스트 수 한도를 넘었습니다.', remote);
            this.registry.hosts[auth.hostId] = { accountId: account.accountId, firstSeen: new Date().toISOString() };
            this.saveRegistry();
          }
          conn = this.open(ws, auth, account);
          stage = 'open';
          clearTimeout(authTimer);
          return;
        }
        if (!hostOwner || hostOwner.accountId !== account.accountId) return this.reject(ws, 'forbidden', '이 계정에서 접근할 수 없는 호스트입니다.', remote);
        if (auth.role === 'pairing') {
          if (auth.deviceId) return this.reject(ws, 'bad_auth', '페어링 연결에는 기기 ID를 쓸 수 없습니다.', remote);
          conn = this.open(ws, auth, account);
          stage = 'open';
          clearTimeout(authTimer);
          // Pairing connections are short-lived and capped in frame count.
          conn.timer = setTimeout(() => ws.close(4002, 'pairing_timeout'), this.o.pairingTtlMs ?? 120_000);
          return;
        }
        const device = auth.deviceId ? this.registry.devices[auth.deviceId] : undefined;
        if (!device || device.revokedAt || device.accountId !== account.accountId || device.hostId !== auth.hostId) {
          return this.reject(ws, 'device_unknown', '등록되지 않았거나 폐기된 기기입니다.', remote);
        }
        const nonce = randomBytes(32).toString('base64url');
        pending = { auth, account, nonce, device };
        this.send({ ws } as Conn, { t: 'challenge', nonce });
        return;
      }
      if (stage === 'challenge' && pending) {
        const parsed = RelayChallengeResponse.safeParse(msg);
        const p = pending;
        pending = undefined;
        if (!parsed.success) return this.reject(ws, 'bad_auth', '기기 확인 응답 형식이 올바르지 않습니다.', remote);
        const ok = await verify(p.device.publicKey, parsed.data.sig, transcript('cvp-relay/challenge', p.nonce, p.auth.deviceId!, p.auth.hostId));
        const current = this.registry.devices[p.auth.deviceId!];
        if (!ok || !current || current.revokedAt) return this.reject(ws, 'device_auth', '기기 키 확인에 실패했습니다.', remote);
        conn = this.open(ws, p.auth, p.account);
        stage = 'open';
        clearTimeout(authTimer);
      }
    };
    ws.on('pong', () => { if (conn) conn.alive = true; });
    ws.on('close', () => {
      settle();
      clearTimeout(authTimer);
      if (conn) this.drop(conn);
    });
    ws.on('error', () => undefined);
  }

  private open(ws: WebSocket, auth: RelayAuth, account: AccountIdentity): Conn {
    const c: Conn = { id: randomUUID(), ws, role: auth.role, account, hostId: auth.hostId, deviceId: auth.deviceId, tokens: this.burst(), lastRefill: Date.now(), frames: 0, alive: true };
    this.conns.set(c.id, c);
    if (c.role === 'host') {
      const previous = this.hosts.get(c.hostId);
      this.hosts.set(c.hostId, c);
      if (previous) { this.send(previous, { t: 'error', code: 'replaced', message: '같은 호스트의 새 연결로 교체되었습니다.' }); previous.ws.close(4003, 'replaced'); }
      for (const peer of this.conns.values()) if (peer.role !== 'host' && peer.hostId === c.hostId) this.send(peer, { t: 'host_status', online: true });
    }
    this.audit.record('relay.connect', { conn: c.id, role: c.role, account: account.accountId, host: c.hostId, device: c.deviceId, dev: account.development });
    this.send(c, { t: 'ready', connId: c.id, accountId: account.accountId, hostOnline: c.role === 'host' ? undefined : this.hosts.has(c.hostId) });
    return c;
  }

  private drop(c: Conn) {
    if (!this.conns.delete(c.id)) return;
    clearTimeout(c.timer);
    this.audit.record('relay.disconnect', { conn: c.id, role: c.role, host: c.hostId, device: c.deviceId });
    if (c.role === 'host') {
      if (this.hosts.get(c.hostId) === c) {
        this.hosts.delete(c.hostId);
        for (const peer of this.conns.values()) if (peer.role !== 'host' && peer.hostId === c.hostId) this.send(peer, { t: 'host_status', online: false });
      }
    } else {
      this.send(this.hosts.get(c.hostId), { t: 'peer_closed', connId: c.id });
    }
  }

  private burst() { return (this.o.rateLimit ?? 100) * 2; }

  private allow(c: Conn): boolean {
    const now = Date.now();
    const rate = this.o.rateLimit ?? 100;
    c.tokens = Math.min(this.burst(), c.tokens + ((now - c.lastRefill) / 1000) * rate);
    c.lastRefill = now;
    if (c.tokens < 1) return false;
    c.tokens -= 1;
    return true;
  }

  private onMessage(c: Conn, msg: unknown) {
    try { this.route(c, msg); }
    catch { this.send(c, { t: 'error', code: 'internal', message: '처리 중 오류가 발생했습니다.' }); }
  }

  private route(c: Conn, msg: unknown) {
    if (!this.allow(c)) { this.send(c, { t: 'error', code: 'rate_limited', message: '메시지가 너무 많습니다.' }); c.ws.close(4008, 'rate_limited'); return; }
    if (c.role === 'host') {
      const parsed = RelayFromHost.safeParse(msg);
      if (!parsed.success) { this.send(c, { t: 'error', code: 'bad_message', message: '허용되지 않은 메시지입니다.' }); return; }
      const m = parsed.data;
      switch (m.t) {
        case 'frame': {
          const target = this.conns.get(m.to);
          // A host may only address peers that connected to it within the same account.
          if (!target || target.role === 'host' || target.hostId !== c.hostId || target.account.accountId !== c.account.accountId) return;
          this.observed?.(m.data);
          this.send(target, { t: 'frame', data: m.data });
          return;
        }
        case 'disconnect': {
          const target = this.conns.get(m.to);
          if (target && target.role !== 'host' && target.hostId === c.hostId) target.ws.close(4004, 'host_disconnect');
          return;
        }
        case 'register_device': {
          const existing = this.registry.devices[m.deviceId];
          if (existing && (existing.accountId !== c.account.accountId || existing.hostId !== c.hostId)) return;
          if (!existing && Object.values(this.registry.devices).filter(d => d.hostId === c.hostId).length >= (this.o.maxDevicesPerHost ?? 200)) {
            this.send(c, { t: 'error', code: 'too_many', message: '호스트당 기기 수 한도를 넘었습니다.' });
            return;
          }
          this.registry.devices[m.deviceId] = { accountId: c.account.accountId, hostId: c.hostId, publicKey: m.publicKey, name: m.name, registeredAt: new Date().toISOString() };
          this.saveRegistry();
          this.audit.record('relay.device_registered', { host: c.hostId, device: m.deviceId });
          return;
        }
        case 'revoke_device': {
          const device = this.registry.devices[m.deviceId];
          if (!device || device.accountId !== c.account.accountId || device.hostId !== c.hostId) return;
          device.revokedAt = new Date().toISOString();
          this.saveRegistry();
          this.audit.record('relay.device_revoked', { host: c.hostId, device: m.deviceId });
          for (const peer of [...this.conns.values()]) {
            if (peer.role === 'device' && peer.deviceId === m.deviceId) { this.send(peer, { t: 'revoked' }); peer.ws.close(4005, 'revoked'); }
          }
          return;
        }
      }
      return;
    }
    const parsed = RelayFromPeer.safeParse(msg);
    if (!parsed.success) { this.send(c, { t: 'error', code: 'bad_message', message: '허용되지 않은 메시지입니다.' }); return; }
    if (c.role === 'pairing' && ++c.frames > 8) { c.ws.close(4006, 'pairing_limit'); return; }
    if (c.role === 'device' && (!c.deviceId || this.registry.devices[c.deviceId]?.revokedAt)) { c.ws.close(4005, 'revoked'); return; }
    const host = this.hosts.get(c.hostId);
    if (!host || host.account.accountId !== c.account.accountId) { this.send(c, { t: 'host_status', online: false }); return; }
    this.observed?.(parsed.data.data);
    this.send(host, { t: 'frame', from: c.id, role: c.role as 'device' | 'pairing', deviceId: c.deviceId, data: parsed.data.data });
  }
}
