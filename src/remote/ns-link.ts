// NS Account Service Account Linking for the relay.
//
// The relay is registered as an NS Account service (confidential client). A user signs in through
// NS Account's account-link flow (authorize → consent → code → server-side exchange with the
// service key), which yields the NS Account userId. The relay then issues its own short-lived access
// tokens (verified by this module as the relay's AccountVerifier) and rotating refresh tokens:
//   - browsers (Remote Web on the relay origin): refresh token in an httpOnly, SameSite=Strict cookie
//   - the host CLI (`cvp remote login`): loopback redirect + PKCE, refresh token returned in the body
// NS Account itself issues no tokens to the relay; only the service key (relay env) is used.
import type http from 'node:http';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AccountAuthError, type AccountIdentity, type AccountVerifier } from './account.js';
import type { AuditLog } from './audit.js';
import { readJson, writePrivateJson } from './fsutil.js';

export interface NsAccountLinkConfig {
  /** NS Account API origin, e.g. https://account.noahsoft.kr */
  accountBaseUrl: string;
  /** Service name registered in NS Account (authorize `service` parameter). */
  serviceName: string;
  /** NS Account service key (X-Service-Key). Relay environment only; never sent to clients. */
  serviceKey: string;
  /** Public relay origin. `${publicUrl}/v1/auth/callback` must be registered as the redirect_uri. */
  publicUrl: string;
  /** Signs relay access tokens. At least 32 bytes. */
  sessionSecret: string;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function baseUrl(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`${name}이(가) 필요합니다.`);
  let u: URL;
  try { u = new URL(value.trim()); } catch { throw new Error(`${name}이(가) 올바른 URL이 아닙니다.`); }
  if (u.username || u.password || u.search || u.hash) throw new Error(`${name}에는 사용자 정보·쿼리·프래그먼트를 넣을 수 없습니다.`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error(`${name}은(는) https여야 합니다(로컬 개발 제외).`);
  return u.toString().replace(/\/+$/, '');
}

/** NS Account link mode is on when CVP_NS_ACCOUNT_SERVICE_NAME is set; every other value is then required. */
export function nsAccountLinkConfig(env: NodeJS.ProcessEnv = process.env): NsAccountLinkConfig | undefined {
  const serviceName = env.CVP_NS_ACCOUNT_SERVICE_NAME?.trim();
  if (!serviceName) return undefined;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(serviceName)) throw new Error('CVP_NS_ACCOUNT_SERVICE_NAME 형식이 올바르지 않습니다.');
  const serviceKey = env.CVP_NS_ACCOUNT_SERVICE_KEY?.trim();
  if (!serviceKey || serviceKey.length < 16 || serviceKey.length > 512 || /[\s\x00-\x1f\x7f]/.test(serviceKey)) throw new Error('CVP_NS_ACCOUNT_SERVICE_KEY(NS Account 서비스 키)가 필요합니다.');
  const sessionSecret = env.CVP_RELAY_SESSION_SECRET;
  if (!sessionSecret || Buffer.byteLength(sessionSecret) < 32) throw new Error('CVP_RELAY_SESSION_SECRET에는 32바이트 이상의 임의 값이 필요합니다.');
  return {
    serviceName, serviceKey, sessionSecret,
    accountBaseUrl: baseUrl(env.CVP_NS_ACCOUNT_BASE_URL, 'CVP_NS_ACCOUNT_BASE_URL'),
    publicUrl: baseUrl(env.CVP_RELAY_PUBLIC_URL, 'CVP_RELAY_PUBLIC_URL'),
  };
}

const b64 = (buf: Buffer) => buf.toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');
const randomToken = (bytes = 32) => b64(randomBytes(bytes));

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
// Relay sessions: access tokens (stateless HMAC + family check) and rotating refresh tokens
// ---------------------------------------------------------------------------

export type SessionClient = 'web' | 'cli';

const ACCESS_PREFIX = 'cvpr.';
const REFRESH_PREFIX = 'cvprt_';
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

const AccessPayload = z.strictObject({
  v: z.literal(1), typ: z.literal('access'), aud: z.literal('cvp-remote-relay'),
  acct: z.string().regex(ACCOUNT_ID), sid: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), iat: z.number().int(), exp: z.number().int(),
});

const SessionFile = z.object({
  families: z.record(z.string(), z.object({ accountId: z.string(), client: z.enum(['web', 'cli']), createdAt: z.number(), expiresAt: z.number(), revokedAt: z.number().optional() })),
  tokens: z.record(z.string(), z.object({ sid: z.string(), expiresAt: z.number(), usedAt: z.number().optional() })),
});
type SessionData = z.infer<typeof SessionFile>;

export interface IssuedTokens { accessToken: string; expiresAt: number; accountId: string; refreshToken?: string; refreshExpiresAt?: number }

export interface RelaySessionOptions {
  dataDir?: string;
  accessTtlMs?: number;
  refreshTtlMs?: number;
  /** Absolute lifetime of one sign-in (refresh token family). */
  familyTtlMs?: number;
  /** A just-rotated browser refresh token is still honoured this long (parallel tabs). */
  reuseGraceMs?: number;
  maxFamiliesPerAccount?: number;
}

export class RelaySessions implements AccountVerifier {
  readonly kind = 'ns-account' as const;
  private readonly key: Buffer;
  private data: SessionData = { families: {}, tokens: {} };
  audit?: AuditLog;

  constructor(secret: string, private readonly o: RelaySessionOptions = {}) {
    if (Buffer.byteLength(secret) < 32) throw new Error('세션 서명 키는 32바이트 이상이어야 합니다.');
    this.key = createHmac('sha256', secret).update('cvp-relay-access-v1').digest();
    if (o.dataDir) {
      const parsed = SessionFile.safeParse(readJson(this.file()) ?? { families: {}, tokens: {} });
      if (!parsed.success) throw new Error('Relay 로그인 세션 파일이 손상되었습니다.');
      this.data = parsed.data;
      this.prune();
    }
  }

  private file() { return path.join(this.o.dataDir!, 'auth-sessions.json'); }
  private save() { if (this.o.dataDir) writePrivateJson(this.file(), this.data); }
  private get accessTtl() { return this.o.accessTtlMs ?? 15 * 60_000; }

  private prune(now = Date.now()) {
    for (const [sid, f] of Object.entries(this.data.families)) if (f.revokedAt || f.expiresAt <= now) delete this.data.families[sid];
    for (const [h, t] of Object.entries(this.data.tokens)) if (t.expiresAt <= now || !this.data.families[t.sid]) delete this.data.tokens[h];
  }

  private familyActive(sid: string, now = Date.now()) {
    const f = this.data.families[sid];
    return f && !f.revokedAt && f.expiresAt > now ? f : undefined;
  }

  private mintAccess(accountId: string, sid: string): { accessToken: string; expiresAt: number } {
    const now = Date.now();
    const exp = Math.min(now + this.accessTtl, this.data.families[sid]?.expiresAt ?? now);
    const payload = { v: 1, typ: 'access', aud: 'cvp-remote-relay', acct: accountId, sid, iat: Math.floor(now / 1000), exp: Math.floor(exp / 1000) };
    const body = b64(Buffer.from(JSON.stringify(payload)));
    return { accessToken: `${ACCESS_PREFIX}${body}.${b64(createHmac('sha256', this.key).update(body).digest())}`, expiresAt: payload.exp * 1000 };
  }

  private mintRefresh(sid: string): { refreshToken: string; refreshExpiresAt: number } {
    const raw = REFRESH_PREFIX + randomToken();
    const expiresAt = Math.min(Date.now() + (this.o.refreshTtlMs ?? 30 * 24 * 3600_000), this.data.families[sid].expiresAt);
    this.data.tokens[sha256(raw)] = { sid, expiresAt };
    return { refreshToken: raw, refreshExpiresAt: expiresAt };
  }

  /** Starts a sign-in after NS Account confirmed the user. */
  issue(accountId: string, client: SessionClient): Required<IssuedTokens> {
    if (!ACCOUNT_ID.test(accountId)) throw new AccountAuthError('NS Account 사용자 ID 형식이 올바르지 않습니다.');
    const now = Date.now();
    this.prune(now);
    // Bound sign-ins per account: the oldest ones are signed out.
    const mine = Object.entries(this.data.families).filter(([, f]) => f.accountId === accountId).sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [sid] of mine.slice(0, Math.max(0, mine.length - (this.o.maxFamiliesPerAccount ?? 50) + 1))) this.revokeFamily(sid, 'limit', false);
    const sid = randomToken(24);
    this.data.families[sid] = { accountId, client, createdAt: now, expiresAt: now + (this.o.familyTtlMs ?? 90 * 24 * 3600_000) };
    const refresh = this.mintRefresh(sid);
    this.save();
    this.audit?.record('auth.signed_in', { account: accountId, client, session: sid.slice(0, 8) });
    return { ...this.mintAccess(accountId, sid), accountId, ...refresh };
  }

  /**
   * Rotates a refresh token. A token used again after rotation signs the whole family out
   * (stolen token), except a browser retry within the grace window, which gets an access token only.
   */
  refresh(raw: string, opts: { allowGrace: boolean }): IssuedTokens {
    if (typeof raw !== 'string' || !raw.startsWith(REFRESH_PREFIX) || raw.length > 200) throw new AccountAuthError('로그인이 만료되었습니다.');
    const now = Date.now();
    const hash = sha256(raw);
    const rec = this.data.tokens[hash];
    const fam = rec && this.familyActive(rec.sid, now);
    if (!rec || !fam || rec.expiresAt <= now) throw new AccountAuthError('로그인이 만료되었습니다.');
    if (rec.usedAt !== undefined) {
      if (opts.allowGrace && now - rec.usedAt <= (this.o.reuseGraceMs ?? 30_000)) return { ...this.mintAccess(fam.accountId, rec.sid), accountId: fam.accountId };
      this.revokeFamily(rec.sid, 'reuse');
      throw new AccountAuthError('로그인이 만료되었습니다.');
    }
    // Keep only the token being rotated out (for grace/reuse detection) and the new one.
    for (const [h, t] of Object.entries(this.data.tokens)) if (t.sid === rec.sid && t.usedAt !== undefined) delete this.data.tokens[h];
    rec.usedAt = now;
    const refresh = this.mintRefresh(rec.sid);
    this.save();
    return { ...this.mintAccess(fam.accountId, rec.sid), accountId: fam.accountId, ...refresh };
  }

  /** Signs out the family a refresh token belongs to. Unknown tokens are ignored. */
  logout(raw: string): void {
    if (typeof raw !== 'string' || !raw.startsWith(REFRESH_PREFIX)) return;
    const rec = this.data.tokens[sha256(raw)];
    if (rec) this.revokeFamily(rec.sid, 'logout');
  }

  private revokeFamily(sid: string, reason: 'logout' | 'reuse' | 'limit', save = true) {
    const f = this.data.families[sid];
    if (!f) return;
    this.audit?.record(reason === 'reuse' ? 'auth.refresh_reuse' : 'auth.signed_out', { account: f.accountId, reason, session: sid.slice(0, 8) });
    delete this.data.families[sid];
    for (const [h, t] of Object.entries(this.data.tokens)) if (t.sid === sid) delete this.data.tokens[h];
    if (save) this.save();
  }

  async verify(token: string): Promise<AccountIdentity> {
    if (typeof token !== 'string' || !token.startsWith(ACCESS_PREFIX)) throw new AccountAuthError('Relay 로그인 토큰이 아닙니다.');
    const [body, mac, extra] = token.slice(ACCESS_PREFIX.length).split('.');
    if (!body || !mac || extra !== undefined) throw new AccountAuthError('토큰 형식이 올바르지 않습니다.');
    const expected = createHmac('sha256', this.key).update(body).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AccountAuthError('토큰 서명이 올바르지 않습니다.');
    let p: z.infer<typeof AccessPayload>;
    try { p = AccessPayload.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))); }
    catch { throw new AccountAuthError('토큰 내용이 올바르지 않습니다.'); }
    if (p.exp * 1000 <= Date.now()) throw new AccountAuthError('토큰이 만료되었습니다.');
    // A signed-out family invalidates its access tokens at the next connection.
    if (!this.familyActive(p.sid)) throw new AccountAuthError('로그아웃된 세션입니다.');
    return { accountId: p.acct, subject: `ns:${p.acct}`, expiresAt: p.exp * 1000, development: false };
  }
}

// ---------------------------------------------------------------------------
// NS Account account-link exchange (server to server)
// ---------------------------------------------------------------------------

export type ExchangeCode = (code: string, redirectUri: string) => Promise<string>;

export function nsAccountExchange(cfg: NsAccountLinkConfig, timeoutMs = 10_000): ExchangeCode {
  return async (code, redirectUri) => {
    let res: Response;
    try {
      res = await fetch(`${cfg.accountBaseUrl}/internal/account-links/exchange`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', 'x-service-key': cfg.serviceKey },
        body: JSON.stringify({ code, redirectUri }),
      });
    } catch { throw new AccountAuthError('NS Account에 연결하지 못했습니다.'); }
    if (res.status !== 200) throw new AccountAuthError(`NS Account 코드 교환이 거부되었습니다(${res.status}).`);
    let body: unknown;
    try { body = await res.json(); } catch { throw new AccountAuthError('NS Account 응답을 읽을 수 없습니다.'); }
    const userId = (body as { userId?: unknown })?.userId;
    if (typeof userId !== 'string' || !ACCOUNT_ID.test(userId)) throw new AccountAuthError('NS Account 응답 형식이 올바르지 않습니다.');
    return userId;
  };
}

// ---------------------------------------------------------------------------
// HTTP endpoints under /v1/auth/
// ---------------------------------------------------------------------------

const LOGIN_COOKIE = 'cvp_login';
const REFRESH_COOKIE = 'cvp_refresh';
const COOKIE_PATH = '/v1/auth';
const STATE_TTL = 10 * 60_000;
const HANDOFF_TTL = 60_000;
const MAX_PENDING = 2000;

interface PendingLogin { nonceHash: string; createdAt: number; client: SessionClient; cli?: { redirect: string; challenge: string; state: string } }
interface Handoff { accountId: string; challenge: string; createdAt: number }

export interface AuthEndpointBindings { audit: AuditLog; originAllowed: (req: http.IncomingMessage) => boolean }

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function loopbackRedirect(value: string | null): string | undefined {
  if (!value || value.length > 300) return undefined;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' || !LOOPBACK.has(u.hostname) || u.username || u.password || u.hash || u.search) return undefined;
    return u.toString();
  } catch { return undefined; }
}

export class NsAccountLinkEndpoints {
  private readonly pending = new Map<string, PendingLogin>();
  private readonly handoffs = new Map<string, Handoff>();
  private b?: AuthEndpointBindings;
  readonly secureCookies: boolean;
  readonly callbackUrl: string;

  constructor(private readonly cfg: NsAccountLinkConfig, readonly sessions: RelaySessions, private readonly exchange: ExchangeCode = nsAccountExchange(cfg)) {
    this.secureCookies = cfg.publicUrl.startsWith('https:');
    this.callbackUrl = `${cfg.publicUrl}/v1/auth/callback`;
  }

  bind(b: AuthEndpointBindings) { this.b = b; this.sessions.audit = b.audit; }

  private cookie(name: string, value: string, maxAgeSec: number, sameSite: 'Lax' | 'Strict') {
    return `${name}=${value}; HttpOnly; SameSite=${sameSite}; Path=${COOKIE_PATH}; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}${this.secureCookies ? '; Secure' : ''}`;
  }

  private prune(now = Date.now()) {
    for (const [k, v] of this.pending) if (now - v.createdAt > STATE_TTL) this.pending.delete(k);
    for (const [k, v] of this.handoffs) if (now - v.createdAt > HANDOFF_TTL) this.handoffs.delete(k);
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, headers: Record<string, string>, url: URL): Promise<void> {
    const h = { ...headers, 'cache-control': 'no-store' };
    const json = (status: number, body: unknown, extra: Record<string, string | string[]> = {}) => {
      res.writeHead(status, { ...h, 'content-type': 'application/json', ...extra });
      res.end(JSON.stringify(body));
    };
    const redirect = (location: string, cookies: string[] = []) => {
      res.writeHead(302, { ...h, location, ...(cookies.length ? { 'set-cookie': cookies } : {}) });
      res.end();
    };
    try {
      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case 'GET /v1/auth/config': return json(200, { login: true });
        case 'GET /v1/auth/login': return this.login(url, redirect, json);
        case 'GET /v1/auth/callback': return await this.callback(req, url, redirect, json);
        case 'POST /v1/auth/token': return await this.token(req, json);
        case 'POST /v1/auth/refresh': return await this.refresh(req, json);
        case 'POST /v1/auth/logout': return await this.logout(req, res, h);
        default: return json(404, { error: 'not_found' });
      }
    } catch (error) {
      if (!res.headersSent) json(error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.code : 'internal' });
    }
  }

  private login(url: URL, redirect: (l: string, c?: string[]) => void, json: (s: number, b: unknown) => void) {
    this.prune();
    if (this.pending.size >= MAX_PENDING) return json(503, { error: 'busy' });
    const client: SessionClient = url.searchParams.get('client') === 'cli' ? 'cli' : 'web';
    let cli: PendingLogin['cli'];
    if (client === 'cli') {
      const target = loopbackRedirect(url.searchParams.get('redirect_uri'));
      const challenge = url.searchParams.get('code_challenge') ?? '';
      const state = url.searchParams.get('state') ?? '';
      if (!target || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{16,128}$/.test(state)) return json(400, { error: 'bad_request' });
      cli = { redirect: target, challenge, state };
    }
    const state = randomToken();
    const nonce = randomToken();
    this.pending.set(state, { nonceHash: sha256(nonce), createdAt: Date.now(), client, cli });
    const authorize = new URL(`${this.cfg.accountBaseUrl}/account-links/authorize`);
    authorize.searchParams.set('service', this.cfg.serviceName);
    authorize.searchParams.set('redirect_uri', this.callbackUrl);
    authorize.searchParams.set('state', state);
    // Lax: the callback arrives as a top-level navigation from the NS Account origin.
    redirect(authorize.toString(), [this.cookie(LOGIN_COOKIE, nonce, STATE_TTL / 1000, 'Lax')]);
  }

  private async callback(req: http.IncomingMessage, url: URL, redirect: (l: string, c?: string[]) => void, json: (s: number, b: unknown) => void) {
    const state = url.searchParams.get('state') ?? '';
    const p = this.pending.get(state);
    const nonce = parseCookies(req.headers.cookie)[LOGIN_COOKIE] ?? '';
    // The flow must finish in the browser that started it.
    if (!p || Date.now() - p.createdAt > STATE_TTL || !safeEqual(sha256(nonce), p.nonceHash)) {
      this.b?.audit.record('auth.callback_rejected', { reason: 'state' });
      return json(400, { error: 'invalid_state' });
    }
    this.pending.delete(state);
    const clearLogin = this.cookie(LOGIN_COOKIE, '', 0, 'Lax');
    const back = (error: string) => p.cli
      ? redirect(`${p.cli.redirect}?error=${error}&state=${encodeURIComponent(p.cli.state)}`, [clearLogin])
      : redirect(`/#login=${error === 'access_denied' ? 'denied' : 'failed'}`, [clearLogin]);
    if (url.searchParams.get('error')) return back('access_denied');
    const code = url.searchParams.get('code');
    if (!code || code.length > 512) return back('invalid_request');
    let accountId: string;
    try { accountId = await this.exchange(code, this.callbackUrl); }
    catch (error) {
      this.b?.audit.record('auth.exchange_failed', { message: (error as Error).message });
      return back('server_error');
    }
    if (p.cli) {
      this.prune();
      const handoff = randomToken();
      this.handoffs.set(handoff, { accountId, challenge: p.cli.challenge, createdAt: Date.now() });
      return redirect(`${p.cli.redirect}?code=${handoff}&state=${encodeURIComponent(p.cli.state)}`, [clearLogin]);
    }
    const t = this.sessions.issue(accountId, 'web');
    redirect('/#login=ok', [clearLogin, this.cookie(REFRESH_COOKIE, t.refreshToken, (t.refreshExpiresAt - Date.now()) / 1000, 'Strict')]);
  }

  /** CLI: one-time handoff code + PKCE verifier → tokens in the body. Browsers may not use it. */
  private async token(req: http.IncomingMessage, json: (s: number, b: unknown) => void) {
    if (req.headers.origin) throw new HttpError(403, 'forbidden');
    const body = await readJsonBody(req);
    const parsed = z.strictObject({ code: z.string().max(100), code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) }).safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'bad_request');
    const h = this.handoffs.get(parsed.data.code);
    this.handoffs.delete(parsed.data.code);
    if (!h || Date.now() - h.createdAt > HANDOFF_TTL || !safeEqual(sha256(parsed.data.code_verifier), h.challenge)) throw new HttpError(400, 'invalid_grant');
    json(200, this.sessions.issue(h.accountId, 'cli'));
  }

  private async refresh(req: http.IncomingMessage, json: (s: number, b: unknown, e?: Record<string, string | string[]>) => void) {
    if (req.headers.origin) {
      // Browser: same-origin only, refresh token from the httpOnly cookie.
      if (!this.b?.originAllowed(req) || !sameHost(req)) throw new HttpError(403, 'forbidden');
      const raw = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
      try {
        const t = this.sessions.refresh(raw ?? '', { allowGrace: true });
        const set: Record<string, string> = t.refreshToken ? { 'set-cookie': this.cookie(REFRESH_COOKIE, t.refreshToken, ((t.refreshExpiresAt ?? 0) - Date.now()) / 1000, 'Strict') } : {};
        return json(200, { accessToken: t.accessToken, expiresAt: t.expiresAt, accountId: t.accountId }, set);
      } catch {
        return json(401, { error: 'unauthorized' }, { 'set-cookie': this.cookie(REFRESH_COOKIE, '', 0, 'Strict') });
      }
    }
    const body = await readJsonBody(req);
    const parsed = z.strictObject({ refreshToken: z.string().max(200) }).safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'bad_request');
    try { json(200, this.sessions.refresh(parsed.data.refreshToken, { allowGrace: false })); }
    catch { json(401, { error: 'unauthorized' }); }
  }

  private async logout(req: http.IncomingMessage, res: http.ServerResponse, h: Record<string, string>) {
    let raw: string | undefined;
    if (req.headers.origin) {
      if (!this.b?.originAllowed(req) || !sameHost(req)) throw new HttpError(403, 'forbidden');
      raw = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
    } else {
      const parsed = z.strictObject({ refreshToken: z.string().max(200) }).safeParse(await readJsonBody(req));
      if (!parsed.success) throw new HttpError(400, 'bad_request');
      raw = parsed.data.refreshToken;
    }
    if (raw) this.sessions.logout(raw);
    res.writeHead(204, { ...h, 'set-cookie': this.cookie(REFRESH_COOKIE, '', 0, 'Strict') });
    res.end();
  }
}

class HttpError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }

function sameHost(req: http.IncomingMessage): boolean {
  try { return new URL(req.headers.origin!).host === req.headers.host; } catch { return false; }
}

function readJsonBody(req: http.IncomingMessage, limit = 4096): Promise<unknown> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return Promise.reject(new HttpError(415, 'unsupported_media_type'));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'bad_json')); } });
    req.on('error', () => reject(new HttpError(400, 'bad_request')));
  });
}

/** Relay authentication from the environment: NS Account link mode, an adapter, or development. */
export async function createRelayAuth(env: NodeJS.ProcessEnv, dataDir: string | undefined, createVerifier: (env: NodeJS.ProcessEnv) => Promise<AccountVerifier>):
  Promise<{ verifier: AccountVerifier; endpoints?: NsAccountLinkEndpoints }> {
  const cfg = nsAccountLinkConfig(env);
  if (!cfg) return { verifier: await createVerifier(env) };
  if (env.CVP_NS_ACCOUNT_ADAPTER?.trim()) throw new Error('CVP_NS_ACCOUNT_SERVICE_NAME(계정 연결)과 CVP_NS_ACCOUNT_ADAPTER는 함께 설정할 수 없습니다.');
  if (env.CVP_RELAY_ENV?.trim() === 'development') throw new Error('NS Account 계정 연결은 운영 모드에서만 사용합니다(CVP_RELAY_ENV를 비우세요).');
  const sessions = new RelaySessions(cfg.sessionSecret, { dataDir });
  return { verifier: sessions, endpoints: new NsAccountLinkEndpoints(cfg, sessions) };
}
