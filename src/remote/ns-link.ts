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
  /**
   * Sends PKCE (S256) with the account link and the verifier with the exchange, so a leaked callback
   * code is useless without it. Needs an NS Account that supports PKCE for confidential services.
   */
  pkce: boolean;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function baseUrl(value: string | undefined, name: string, originOnly = false): string {
  if (!value?.trim()) throw new Error(`${name}이(가) 필요합니다.`);
  let u: URL;
  try { u = new URL(value.trim()); } catch { throw new Error(`${name}이(가) 올바른 URL이 아닙니다.`); }
  if (u.username || u.password || u.search || u.hash) throw new Error(`${name}에는 사용자 정보·쿼리·프래그먼트를 넣을 수 없습니다.`);
  if (originOnly && u.pathname !== '/') throw new Error(`${name}에는 경로를 넣을 수 없습니다(origin만 지정하세요).`);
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
  const pkceValue = env.CVP_NS_ACCOUNT_PKCE?.trim().toLowerCase() ?? '';
  if (!['', '0', 'false', '1', 'true'].includes(pkceValue)) throw new Error('CVP_NS_ACCOUNT_PKCE는 1/true 또는 0/false여야 합니다.');
  const sessionSecret = env.CVP_RELAY_SESSION_SECRET;
  if (!sessionSecret || Buffer.byteLength(sessionSecret) < 32) throw new Error('CVP_RELAY_SESSION_SECRET에는 32바이트 이상의 임의 값이 필요합니다.');
  const publicUrl = baseUrl(env.CVP_RELAY_PUBLIC_URL, 'CVP_RELAY_PUBLIC_URL', true);
  const pkce = pkceValue === '1' || pkceValue === 'true';
  // NS Account treats PKCE with an http loopback redirect as a public (desktop) client, which the
  // relay's server-side exchange cannot use.
  if (pkce && publicUrl.startsWith('http:')) throw new Error('CVP_NS_ACCOUNT_PKCE는 https CVP_RELAY_PUBLIC_URL에서만 쓸 수 있습니다(NS Account는 loopback http 콜백의 PKCE를 데스크톱 클라이언트로 취급합니다).');
  return {
    serviceName, serviceKey, sessionSecret, pkce, publicUrl,
    accountBaseUrl: baseUrl(env.CVP_NS_ACCOUNT_BASE_URL, 'CVP_NS_ACCOUNT_BASE_URL'),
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
/** NS Account userId as returned by the exchange. */
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Relay account IDs are namespaced so they never collide with development or adapter accounts. */
const ACCOUNT_ID = /^ns:[A-Za-z0-9_-]{1,128}$/;
export const nsAccountId = (userId: string) => `ns:${userId}`;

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
  /**
   * A just-rotated refresh token is still honoured this long (parallel browser tabs, a lost CLI
   * response): it gets the same successor token again instead of signing the family out.
   */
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
  private get grace() { return this.o.reuseGraceMs ?? 30_000; }

  /** Applies a change and persists it; a failed write leaves memory as it was (not a sign-out). */
  private transact<T>(change: () => T): T {
    const before = structuredClone(this.data);
    try {
      const result = change();
      this.save();
      return result;
    } catch (error) {
      this.data = before;
      throw error;
    }
  }
  private get accessTtl() { return this.o.accessTtlMs ?? 15 * 60_000; }

  private prune(now = Date.now()) {
    // Families from before account IDs were namespaced cannot mint verifiable tokens: sign them out.
    for (const [sid, f] of Object.entries(this.data.families)) if (f.revokedAt || f.expiresAt <= now || !ACCOUNT_ID.test(f.accountId)) delete this.data.families[sid];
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

  /**
   * The successor of a rotated token is derived from the old token's hash with the server key, so a
   * retry within the grace window gets the same token again, also after a relay restart.
   */
  private successorOf(oldHash: string) { return REFRESH_PREFIX + b64(createHmac('sha256', this.key).update(`refresh-successor\n${oldHash}`).digest()); }

  private mintRefresh(sid: string, raw = REFRESH_PREFIX + randomToken()): { refreshToken: string; refreshExpiresAt: number } {
    const expiresAt = Math.min(Date.now() + (this.o.refreshTtlMs ?? 30 * 24 * 3600_000), this.data.families[sid].expiresAt);
    this.data.tokens[sha256(raw)] = { sid, expiresAt };
    return { refreshToken: raw, refreshExpiresAt: expiresAt };
  }

  /** Starts a sign-in after NS Account confirmed the user (`userId` from the exchange). */
  issue(userId: string, client: SessionClient): Required<IssuedTokens> {
    if (!USER_ID.test(userId)) throw new AccountAuthError('NS Account 사용자 ID 형식이 올바르지 않습니다.');
    const accountId = nsAccountId(userId);
    const now = Date.now();
    const issued = this.transact(() => {
      this.prune(now);
      // Bound sign-ins per account and client type: the oldest ones of the same type are signed out,
      // so many browser sign-ins never push the host's CLI sign-in out.
      const mine = Object.entries(this.data.families).filter(([, f]) => f.accountId === accountId && f.client === client).sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (const [sid] of mine.slice(0, Math.max(0, mine.length - (this.o.maxFamiliesPerAccount ?? 50) + 1))) this.revokeFamily(sid, 'limit', false);
      const sid = randomToken(24);
      this.data.families[sid] = { accountId, client, createdAt: now, expiresAt: now + (this.o.familyTtlMs ?? 90 * 24 * 3600_000) };
      const refresh = this.mintRefresh(sid);
      return { ...this.mintAccess(accountId, sid), accountId, ...refresh, sid };
    });
    this.audit?.record('auth.signed_in', { account: accountId, client, session: issued.sid.slice(0, 8) });
    const { sid: _sid, ...tokens } = issued;
    return tokens;
  }

  /**
   * Rotates a refresh token of a `client` sign-in. A token used again after rotation signs the
   * whole family out (stolen token), except within the grace window, where the same successor is
   * returned again (parallel tabs, a response lost on the way to the CLI).
   */
  refresh(raw: string, client: SessionClient): IssuedTokens {
    if (typeof raw !== 'string' || !raw.startsWith(REFRESH_PREFIX) || raw.length > 200) throw new AccountAuthError('로그인이 만료되었습니다.');
    const now = Date.now();
    const hash = sha256(raw);
    const rec = this.data.tokens[hash];
    const fam = rec && this.familyActive(rec.sid, now);
    // A token only works through the channel of the client it was issued to (cookie vs body).
    if (!rec || !fam || rec.expiresAt <= now || fam.client !== client) throw new AccountAuthError('로그인이 만료되었습니다.');
    if (rec.usedAt !== undefined) {
      if (now - rec.usedAt <= this.grace) {
        // Same successor again; if that one was rotated already, this request lost the race.
        const next = this.successorOf(hash);
        const nextRec = this.data.tokens[sha256(next)];
        if (!nextRec) throw new AccountAuthError('로그인이 만료되었습니다.');
        return { ...this.mintAccess(fam.accountId, rec.sid), accountId: fam.accountId, refreshToken: next, refreshExpiresAt: nextRec.expiresAt };
      }
      this.transact(() => this.revokeFamily(rec.sid, 'reuse', false));
      throw new AccountAuthError('로그인이 만료되었습니다.');
    }
    const issued = this.transact(() => {
      // Keep only the token being rotated out (for grace/reuse detection) and the new one.
      for (const [h, t] of Object.entries(this.data.tokens)) if (t.sid === rec.sid && t.usedAt !== undefined) delete this.data.tokens[h];
      this.data.tokens[hash].usedAt = now;
      return this.mintRefresh(rec.sid, this.successorOf(hash));
    });
    return { ...this.mintAccess(fam.accountId, rec.sid), accountId: fam.accountId, ...issued };
  }

  /** Signs out the family a refresh token belongs to. Unknown tokens are ignored. */
  logout(raw: string): void {
    if (typeof raw !== 'string' || !raw.startsWith(REFRESH_PREFIX)) return;
    const rec = this.data.tokens[sha256(raw)];
    if (rec) this.transact(() => this.revokeFamily(rec.sid, 'logout', false));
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
    return { accountId: p.acct, subject: p.acct, expiresAt: p.exp * 1000, development: false };
  }
}

// ---------------------------------------------------------------------------
// NS Account account-link exchange (server to server)
// ---------------------------------------------------------------------------

export type ExchangeCode = (code: string, redirectUri: string, codeVerifier?: string) => Promise<string>;

export function nsAccountExchange(cfg: NsAccountLinkConfig, timeoutMs = 10_000): ExchangeCode {
  return async (code, redirectUri, codeVerifier) => {
    let res: Response;
    try {
      res = await fetch(`${cfg.accountBaseUrl}/internal/account-links/exchange`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', 'x-service-key': cfg.serviceKey },
        body: JSON.stringify(codeVerifier ? { code, redirectUri, codeVerifier } : { code, redirectUri }),
      });
    } catch { throw new AccountAuthError('NS Account에 연결하지 못했습니다.'); }
    // NS Account limits exchanges per client address; all relay users share the relay's address.
    if (res.status === 429) throw new AccountAuthError('NS Account 요청 한도를 넘었습니다. 잠시 후 다시 시도하세요.');
    if (res.status !== 200) throw new AccountAuthError(`NS Account 코드 교환이 거부되었습니다(${res.status}).`);
    let body: unknown;
    try { body = await res.json(); } catch { throw new AccountAuthError('NS Account 응답을 읽을 수 없습니다.'); }
    const userId = (body as { userId?: unknown })?.userId;
    if (typeof userId !== 'string' || !USER_ID.test(userId)) throw new AccountAuthError('NS Account 응답 형식이 올바르지 않습니다.');
    return userId;
  };
}

// ---------------------------------------------------------------------------
// HTTP endpoints under /v1/auth/
// ---------------------------------------------------------------------------

const COOKIE_PATH = '/v1/auth';
const STATE_TTL = 10 * 60_000;
/** The CLI handoff code is single-use and PKCE-bound; this leaves time to read the confirmation page. */
const HANDOFF_TTL = 5 * 60_000;
/** Login cookies kept per browser (parallel logins); older ones are cleared on a new login. */
const MAX_LOGIN_COOKIES = 3;
/** Bounds the replay set of consumed login states; states also expire after STATE_TTL. */
const MAX_USED_STATES = 20_000;

/** Browser state of one login, carried in a signed cookie (the relay keeps nothing before the callback). */
const LoginCookie = z.strictObject({
  n: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  t: z.number().int(),
  cli: z.strictObject({ r: z.string().max(300), ch: z.string().regex(/^[A-Za-z0-9_-]{43}$/), s: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) }).optional(),
});
type LoginState = z.infer<typeof LoginCookie>;
interface Handoff { userId: string; challenge: string; createdAt: number }

export interface AuthEndpointBindings { audit: AuditLog; originAllowed: (req: http.IncomingMessage) => boolean }

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** CLI redirect: the loopback listener of `cvp remote login` (IP literal, explicit port, /callback). */
function loopbackRedirect(value: string | null): string | undefined {
  if (!value || value.length > 300) return undefined;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') || !u.port
      || u.pathname !== '/callback' || u.username || u.password || u.hash || u.search) return undefined;
    return u.toString();
  } catch { return undefined; }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class NsAccountLinkEndpoints {
  private readonly handoffs = new Map<string, Handoff>();
  /** Consumed login states (state → expiry), so a callback URL cannot be replayed. */
  private readonly usedStates = new Map<string, number>();
  private readonly loginKey: Buffer;
  private b?: AuthEndpointBindings;
  readonly secureCookies: boolean;
  readonly callbackUrl: string;
  /** `__Secure-` on https: such a cookie cannot be set or overwritten over plain http. */
  readonly refreshCookie: string;
  private readonly loginCookiePrefix: string;
  private readonly publicOrigin: string;

  constructor(private readonly cfg: NsAccountLinkConfig, readonly sessions: RelaySessions, private readonly exchange: ExchangeCode = nsAccountExchange(cfg)) {
    this.secureCookies = cfg.publicUrl.startsWith('https:');
    this.callbackUrl = `${cfg.publicUrl}/v1/auth/callback`;
    this.publicOrigin = new URL(cfg.publicUrl).origin;
    const prefix = this.secureCookies ? '__Secure-' : '';
    this.refreshCookie = `${prefix}cvp_refresh`;
    this.loginCookiePrefix = `${prefix}cvp_login_`;
    this.loginKey = createHmac('sha256', cfg.sessionSecret).update('cvp-relay-login-v1').digest();
  }

  bind(b: AuthEndpointBindings) { this.b = b; this.sessions.audit = b.audit; }

  private cookie(name: string, value: string, maxAgeSec: number, sameSite: 'Lax' | 'Strict') {
    return `${name}=${value}; HttpOnly; SameSite=${sameSite}; Path=${COOKIE_PATH}; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}${this.secureCookies ? '; Secure' : ''}`;
  }

  /**
   * PKCE verifier toward NS Account, derived from the (signed) state with the relay key: nothing is
   * stored and it never reaches the browser. 43 base64url characters (RFC 7636).
   */
  private pkceVerifier(state: string) { return b64(createHmac('sha256', this.loginKey).update(`ns-pkce\n${state}`).digest()); }

  private mac(kind: string, value: string) { return b64(createHmac('sha256', this.loginKey).update(`${kind}\n${value}`).digest()).slice(0, 32); }

  /** Same-origin browser request from the relay's public origin (scheme, host and port). */
  private sameOrigin(req: http.IncomingMessage): boolean {
    if (!this.b?.originAllowed(req)) return false;
    try { return new URL(req.headers.origin!).origin === this.publicOrigin; } catch { return false; }
  }

  private prune(now = Date.now()) {
    for (const [k, v] of this.handoffs) if (now - v.createdAt > HANDOFF_TTL) this.handoffs.delete(k);
    for (const [k, until] of this.usedStates) if (until <= now) this.usedStates.delete(k);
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
    const page = (body: string, cookies: string[]) => {
      res.writeHead(200, {
        ...h, 'content-type': 'text/html; charset=utf-8', 'set-cookie': cookies,
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'",
        'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      });
      res.end(body);
    };
    try {
      const route = `${req.method} ${url.pathname}`;
      switch (route) {
        case 'GET /v1/auth/config': return json(200, { login: true });
        case 'GET /v1/auth/login': return this.login(req, url, redirect, json);
        case 'GET /v1/auth/callback': return await this.callback(req, url, redirect, page, json);
        case 'POST /v1/auth/token': return await this.token(req, json);
        case 'POST /v1/auth/refresh': return await this.refresh(req, json);
        case 'POST /v1/auth/logout': return await this.logout(req, res, h);
        default: return json(404, { error: 'not_found' });
      }
    } catch (error) {
      if (!(error instanceof HttpError)) this.b?.audit.record('auth.error', { message: (error as Error)?.message ?? String(error) });
      if (!res.headersSent) json(error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.code : 'internal' });
    }
  }

  /**
   * Starts a login. Nothing is stored on the relay: the state (≤191 chars for NS Account) binds the
   * issue time and the nonce hash with an HMAC, and the nonce plus CLI parameters travel in a signed
   * httpOnly cookie whose name is derived from the state, so parallel logins do not overwrite each other.
   */
  private login(req: http.IncomingMessage, url: URL, redirect: (l: string, c?: string[]) => void, json: (s: number, b: unknown) => void) {
    const login: LoginState = { n: randomToken(), t: Date.now() };
    if (url.searchParams.get('client') === 'cli') {
      const target = loopbackRedirect(url.searchParams.get('redirect_uri'));
      const challenge = url.searchParams.get('code_challenge') ?? '';
      const state = url.searchParams.get('state') ?? '';
      if (!target || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !/^[A-Za-z0-9_-]{16,128}$/.test(state)) return json(400, { error: 'bad_request' });
      login.cli = { r: target, ch: challenge, s: state };
    }
    const nh = sha256(login.n).slice(0, 22);
    const head = `${login.t.toString(36)}.${nh}`;
    const state = `${head}.${this.mac('state', head)}`;
    const value = b64(Buffer.from(JSON.stringify(login)));
    const authorize = new URL(`${this.cfg.accountBaseUrl}/account-links/authorize`);
    authorize.searchParams.set('service', this.cfg.serviceName);
    authorize.searchParams.set('redirect_uri', this.callbackUrl);
    authorize.searchParams.set('state', state);
    if (this.cfg.pkce) {
      authorize.searchParams.set('code_challenge', sha256(this.pkceVerifier(state)));
      authorize.searchParams.set('code_challenge_method', 'S256');
    }
    // Lax: the callback arrives as a top-level navigation from the NS Account origin.
    redirect(authorize.toString(), [...this.staleLoginCookies(req), this.cookie(this.loginCookiePrefix + nh, `${value}.${this.mac('cookie', value)}`, STATE_TTL / 1000, 'Lax')]);
  }

  /** Clears all but the newest login cookies of this browser, so repeated logins cannot pile cookies up. */
  private staleLoginCookies(req: http.IncomingMessage): string[] {
    const mine = Object.entries(parseCookies(req.headers.cookie)).filter(([k]) => k.startsWith(this.loginCookiePrefix)).map(([k, v]) => {
      let t = 0;
      try { t = Number(JSON.parse(Buffer.from(v.slice(0, v.lastIndexOf('.')), 'base64url').toString('utf8'))?.t) || 0; } catch { /* unreadable: oldest */ }
      return { k, t };
    }).sort((a, b) => b.t - a.t);
    return mine.slice(MAX_LOGIN_COOKIES - 1).map(({ k }) => this.cookie(k, '', 0, 'Lax'));
  }

  /** Verifies the state and the browser's login cookie; undefined when the flow did not start here. */
  private readLogin(req: http.IncomingMessage, state: string, now: number): { login: LoginState; cookieName: string } | undefined {
    if (state.length > 191) return undefined;
    const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{32})$/.exec(state);
    if (!m || !safeEqual(m[3], this.mac('state', `${m[1]}.${m[2]}`))) return undefined;
    const t = parseInt(m[1], 36);
    if (!(now - t >= 0 && now - t <= STATE_TTL) || this.usedStates.has(state)) return undefined;
    const cookieName = this.loginCookiePrefix + m[2];
    const raw = parseCookies(req.headers.cookie)[cookieName] ?? '';
    const dot = raw.lastIndexOf('.');
    if (dot <= 0 || !safeEqual(raw.slice(dot + 1), this.mac('cookie', raw.slice(0, dot)))) return undefined;
    let login: LoginState;
    try { login = LoginCookie.parse(JSON.parse(Buffer.from(raw.slice(0, dot), 'base64url').toString('utf8'))); } catch { return undefined; }
    if (login.t !== t || !safeEqual(sha256(login.n).slice(0, 22), m[2])) return undefined;
    if (login.cli && loopbackRedirect(login.cli.r) !== login.cli.r) return undefined;
    return { login, cookieName };
  }

  private async callback(req: http.IncomingMessage, url: URL, redirect: (l: string, c?: string[]) => void,
    page: (body: string, c: string[]) => void, json: (s: number, b: unknown) => void) {
    const now = Date.now();
    this.prune(now);
    const state = url.searchParams.get('state') ?? '';
    const found = this.readLogin(req, state, now);
    // The flow must finish in the browser that started it.
    if (!found) {
      this.b?.audit.record('auth.callback_rejected', { reason: 'state' });
      return json(400, { error: 'invalid_state' });
    }
    const { login, cookieName } = found;
    if (this.usedStates.size >= MAX_USED_STATES) this.usedStates.delete(this.usedStates.keys().next().value!);
    this.usedStates.set(state, login.t + STATE_TTL);
    const clearLogin = this.cookie(cookieName, '', 0, 'Lax');
    const cli = login.cli;
    const back = (error: string) => cli
      ? redirect(`${cli.r}?error=${error}&state=${encodeURIComponent(cli.s)}`, [clearLogin])
      : redirect(`/#login=${error === 'access_denied' ? 'denied' : 'failed'}`, [clearLogin]);
    if (url.searchParams.get('error')) return back('access_denied');
    const code = url.searchParams.get('code');
    if (!code || code.length > 512) return back('invalid_request');
    let userId: string;
    try { userId = await this.exchange(code, this.callbackUrl, this.cfg.pkce ? this.pkceVerifier(state) : undefined); }
    catch (error) {
      this.b?.audit.record('auth.exchange_failed', { message: (error as Error).message });
      return back('server_error');
    }
    const accountId = nsAccountId(userId);
    if (cli) {
      const handoff = randomToken();
      this.handoffs.set(handoff, { userId, challenge: cli.ch, createdAt: Date.now() });
      const target = `${cli.r}?code=${handoff}&state=${encodeURIComponent(cli.s)}`;
      // An explicit confirmation before the sign-in is handed to a program on this computer, so a
      // login link from someone else does not silently sign a local program in.
      return page(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NOAHSOFT Code 로그인</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5">
<h1 style="font-size:1.25rem">터미널 로그인 확인</h1>
<p>NS Account 계정 <b>${escapeHtml(accountId)}</b>(으)로 이 컴퓨터의 <code>cvp remote login</code>에 로그인합니다.</p>
<p>직접 터미널에서 <code>cvp remote login</code>을 실행한 경우에만 계속하세요. 그렇지 않다면 이 창을 닫으세요.</p>
<p><a id="continue" href="${escapeHtml(target)}" style="display:inline-block;padding:.5rem 1rem;background:#2563eb;color:#fff;border-radius:.375rem;text-decoration:none">계속</a></p>
</body></html>`, [clearLogin]);
    }
    const t = this.sessions.issue(userId, 'web');
    redirect('/#login=ok', [clearLogin, this.cookie(this.refreshCookie, t.refreshToken, (t.refreshExpiresAt - Date.now()) / 1000, 'Strict')]);
  }

  /** CLI: one-time handoff code + PKCE verifier → tokens in the body. Browsers may not use it. */
  private async token(req: http.IncomingMessage, json: (s: number, b: unknown) => void) {
    if (req.headers.origin) throw new HttpError(403, 'forbidden');
    const body = await readJsonBody(req);
    const parsed = z.strictObject({ code: z.string().max(100), code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) }).safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'bad_request');
    this.prune();
    const h = this.handoffs.get(parsed.data.code);
    this.handoffs.delete(parsed.data.code);
    if (!h || Date.now() - h.createdAt > HANDOFF_TTL || !safeEqual(sha256(parsed.data.code_verifier), h.challenge)) throw new HttpError(400, 'invalid_grant');
    json(200, this.sessions.issue(h.userId, 'cli'));
  }

  private async refresh(req: http.IncomingMessage, json: (s: number, b: unknown, e?: Record<string, string | string[]>) => void) {
    if (req.headers.origin) {
      // Browser: same-origin only, refresh token from the httpOnly cookie.
      if (!this.sameOrigin(req)) throw new HttpError(403, 'forbidden');
      const raw = parseCookies(req.headers.cookie)[this.refreshCookie];
      let t: IssuedTokens;
      try { t = this.sessions.refresh(raw ?? '', 'web'); }
      catch (error) {
        // A storage error stays a server error. The cookie is left alone: a late request of another tab
        // may carry an older token than the cookie the browser holds now.
        if (!(error instanceof AccountAuthError)) throw error;
        return json(401, { error: 'unauthorized' });
      }
      const set: Record<string, string> = t.refreshToken ? { 'set-cookie': this.cookie(this.refreshCookie, t.refreshToken, ((t.refreshExpiresAt ?? 0) - Date.now()) / 1000, 'Strict') } : {};
      return json(200, { accessToken: t.accessToken, expiresAt: t.expiresAt, accountId: t.accountId }, set);
    }
    const body = await readJsonBody(req);
    const parsed = z.strictObject({ refreshToken: z.string().max(200) }).safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'bad_request');
    let t: IssuedTokens;
    try { t = this.sessions.refresh(parsed.data.refreshToken, 'cli'); }
    catch (error) {
      if (!(error instanceof AccountAuthError)) throw error;
      return json(401, { error: 'unauthorized' });
    }
    json(200, t);
  }

  private async logout(req: http.IncomingMessage, res: http.ServerResponse, h: Record<string, string>) {
    let raw: string | undefined;
    if (req.headers.origin) {
      if (!this.sameOrigin(req)) throw new HttpError(403, 'forbidden');
      raw = parseCookies(req.headers.cookie)[this.refreshCookie];
    } else {
      const parsed = z.strictObject({ refreshToken: z.string().max(200) }).safeParse(await readJsonBody(req));
      if (!parsed.success) throw new HttpError(400, 'bad_request');
      raw = parsed.data.refreshToken;
    }
    if (raw) this.sessions.logout(raw);
    res.writeHead(204, { ...h, 'set-cookie': this.cookie(this.refreshCookie, '', 0, 'Strict') });
    res.end();
  }
}

class HttpError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }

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
