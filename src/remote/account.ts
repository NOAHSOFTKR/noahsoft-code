// NS Account integration point for Remote Control.
//
// The real NS Account token format and verification endpoint are not available in this
// repository, so nothing here assumes them. Two implementations exist:
//   - DevAccountAuth: HMAC-signed development tokens. Refuses to run in production.
//   - NsAccountVerifier: production entry point. Delegates to an operator-supplied adapter
//     module that implements the real NS Account verification. Without it the relay does not start.
// On the host side, NsAccountTokenProvider is the matching point for obtaining and refreshing the
// host's NS Account token through an operator-supplied provider module.
import { createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export interface AccountIdentity {
  /** Stable account identifier. Hosts and devices are only routed within one account. */
  accountId: string;
  /** Who presented the token (user/service), for audit only. */
  subject: string;
  expiresAt?: number;
  /** True only for development tokens. Production verifiers never return true. */
  development: boolean;
}

export interface AccountVerifier {
  readonly kind: 'dev' | 'ns-account';
  verify(token: string): Promise<AccountIdentity>;
}

/** Host/client side: where an account token for the relay comes from. */
export interface AccountTokenSource {
  readonly kind: 'dev' | 'ns-account';
  getToken(): Promise<string>;
  /** Drops a cached token after the relay refused it, so the next getToken() fetches a new one. */
  invalidate?(): void;
}

export class AccountAuthError extends Error {}

/** The account sign-in is gone (expired, signed out or revoked): retrying will not help until the user signs in again. */
export class AccountReauthRequired extends AccountAuthError {}

export type RelayEnvironment = 'development' | 'production';

export function relayEnvironment(env: NodeJS.ProcessEnv = process.env): RelayEnvironment {
  const value = env.CVP_RELAY_ENV?.trim();
  if (value === 'development' || value === 'production') return value;
  if (value) throw new Error('CVP_RELAY_ENV에는 development 또는 production이 필요합니다.');
  // Unset means production unless the operator opts into development explicitly.
  return 'production';
}

/** Development authentication must never back a production deployment. */
export function assertDevelopmentAllowed(env: NodeJS.ProcessEnv = process.env): void {
  if (relayEnvironment(env) !== 'development' || env.NODE_ENV === 'production') {
    throw new Error('개발용 인증은 CVP_RELAY_ENV=development 에서만 사용할 수 있습니다. 운영 환경은 NS Account 연동(CVP_NS_ACCOUNT_ADAPTER)이 필요합니다.');
  }
}

const DEV_PREFIX = 'cvpdev.';
const DevPayload = z.strictObject({
  sub: z.string().min(1).max(200),
  // `ns:` is reserved for NS Account sign-ins through the relay, so a development account never shares their state.
  acct: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).refine(a => !a.startsWith('ns:'), 'ns: 계정 ID는 개발용 인증에서 쓸 수 없습니다.'),
  aud: z.literal('cvp-remote-relay'),
  iat: z.number().int(),
  exp: z.number().int(),
  dev: z.literal(true),
});

export class DevAccountAuth implements AccountVerifier, AccountTokenSource {
  readonly kind = 'dev' as const;
  private readonly secret: Buffer;

  constructor(secret: string | undefined, private readonly options: { accountId?: string; subject?: string; ttlSeconds?: number; env?: NodeJS.ProcessEnv } = {}) {
    assertDevelopmentAllowed(options.env);
    if (!secret || Buffer.byteLength(secret) < 32) throw new Error('CVP_RELAY_DEV_SECRET에는 32바이트 이상의 임의 값이 필요합니다.');
    this.secret = Buffer.from(secret, 'utf8');
  }

  mint(accountId: string, subject = 'dev-user', ttlSeconds = 3600): string {
    const now = Math.floor(Date.now() / 1000);
    const payload = DevPayload.parse({ sub: subject, acct: accountId, aud: 'cvp-remote-relay', iat: now, exp: now + ttlSeconds, dev: true });
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${DEV_PREFIX}${body}.${createHmac('sha256', this.secret).update(body).digest('base64url')}`;
  }

  get accountId(): string | undefined { return this.options.accountId; }

  async getToken(): Promise<string> {
    if (!this.options.accountId) throw new Error('개발용 계정 ID(CVP_REMOTE_DEV_ACCOUNT)가 필요합니다.');
    return this.mint(this.options.accountId, this.options.subject ?? 'host', this.options.ttlSeconds ?? 3600);
  }

  async verify(token: string): Promise<AccountIdentity> {
    if (!token.startsWith(DEV_PREFIX)) throw new AccountAuthError('개발용 토큰 형식이 아닙니다.');
    const [body, mac, extra] = token.slice(DEV_PREFIX.length).split('.');
    if (!body || !mac || extra !== undefined) throw new AccountAuthError('토큰 형식이 올바르지 않습니다.');
    const expected = createHmac('sha256', this.secret).update(body).digest();
    const given = Buffer.from(mac, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AccountAuthError('토큰 서명이 올바르지 않습니다.');
    let payload: z.infer<typeof DevPayload>;
    try { payload = DevPayload.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))); }
    catch { throw new AccountAuthError('토큰 내용이 올바르지 않습니다.'); }
    if (payload.exp * 1000 <= Date.now()) throw new AccountAuthError('토큰이 만료되었습니다.');
    return { accountId: payload.acct, subject: payload.sub, expiresAt: payload.exp * 1000, development: true };
  }
}

const AdapterResult = z.object({
  accountId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  subject: z.string().min(1).max(200),
  expiresAt: z.number().optional(),
});

/**
 * Production verifier. The adapter module (absolute path in CVP_NS_ACCOUNT_ADAPTER) must export
 * `verifyAccountToken(token: string): Promise<{ accountId, subject, expiresAt? }>` and implement
 * the real NS Account check. Its result is validated and development tokens are always refused.
 */
export class NsAccountVerifier implements AccountVerifier {
  readonly kind = 'ns-account' as const;
  constructor(private readonly adapter: (token: string) => Promise<unknown>) {}

  static async load(adapterPath: string | undefined): Promise<NsAccountVerifier> {
    if (!adapterPath) throw new Error('운영 환경에는 NS Account 연동 모듈이 필요합니다. CVP_NS_ACCOUNT_ADAPTER에 절대 경로를 설정하세요. (docs/remote-control/DEPLOYMENT.md)');
    if (!path.isAbsolute(adapterPath)) throw new Error('CVP_NS_ACCOUNT_ADAPTER에는 절대 경로가 필요합니다.');
    const mod = await import(pathToFileURL(adapterPath).href) as { verifyAccountToken?: unknown };
    if (typeof mod.verifyAccountToken !== 'function') throw new Error('NS Account 연동 모듈이 verifyAccountToken(token)을 내보내지 않습니다.');
    return new NsAccountVerifier(mod.verifyAccountToken as (token: string) => Promise<unknown>);
  }

  async verify(token: string): Promise<AccountIdentity> {
    if (token.startsWith(DEV_PREFIX)) throw new AccountAuthError('운영 환경에서는 개발용 토큰을 사용할 수 없습니다.');
    let result: unknown;
    try { result = await this.adapter(token); }
    catch { throw new AccountAuthError('NS Account 토큰 검증에 실패했습니다.'); }
    const parsed = AdapterResult.safeParse(result);
    if (!parsed.success) throw new AccountAuthError('NS Account 검증 결과가 올바르지 않습니다.');
    if (parsed.data.expiresAt !== undefined && parsed.data.expiresAt <= Date.now()) throw new AccountAuthError('토큰이 만료되었습니다.');
    return { ...parsed.data, development: false };
  }
}

const MAX_TOKEN_LENGTH = 16_384;
const ProviderResult = z.union([
  z.string(),
  z.strictObject({ token: z.string(), expiresAt: z.number().finite().optional() }),
]);

export interface NsAccountTokenProviderOptions {
  /** Fetch a new token this long before the cached one expires. Default 60s. */
  refreshSkewMs?: number;
  /** Upper bound for one provider call. Default 30s. */
  timeoutMs?: number;
}

/**
 * Host-side NS Account token refresh point. The provider module (absolute path in
 * CVP_NS_ACCOUNT_TOKEN_PROVIDER) must export
 * `getAccountToken(): Promise<string | { token: string; expiresAt?: number }>` and implement the real
 * NS Account issuance/refresh. Tokens are cached until shortly before `expiresAt`; a token without
 * `expiresAt` is reused until the relay refuses it (invalidate()). Concurrent callers share one call.
 */
export class NsAccountTokenProvider implements AccountTokenSource {
  readonly kind = 'ns-account' as const;
  private cached?: { token: string; expiresAt?: number };
  private inflight?: Promise<string>;

  constructor(private readonly provider: () => Promise<unknown>, private readonly options: NsAccountTokenProviderOptions = {}) {}

  static async load(providerPath: string, options: NsAccountTokenProviderOptions = {}): Promise<NsAccountTokenProvider> {
    if (!path.isAbsolute(providerPath)) throw new Error('CVP_NS_ACCOUNT_TOKEN_PROVIDER에는 절대 경로가 필요합니다.');
    const mod = await import(pathToFileURL(providerPath).href) as { getAccountToken?: unknown };
    if (typeof mod.getAccountToken !== 'function') throw new Error('NS Account 토큰 공급 모듈이 getAccountToken()을 내보내지 않습니다.');
    return new NsAccountTokenProvider(mod.getAccountToken as () => Promise<unknown>, options);
  }

  /** Expiry of the cached token, if the provider reported one. */
  get expiresAt(): number | undefined { return this.cached?.expiresAt; }

  invalidate(): void { this.cached = undefined; }

  async getToken(): Promise<string> {
    const c = this.cached;
    if (c && (c.expiresAt === undefined || c.expiresAt - (this.options.refreshSkewMs ?? 60_000) > Date.now())) return c.token;
    this.inflight ??= this.fetch().finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private async fetch(): Promise<string> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let result: unknown;
    try {
      result = await Promise.race([
        this.provider(),
        new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error('timeout')); }, this.options.timeoutMs ?? 30_000); timer.unref(); }),
      ]);
    } catch {
      // The provider's own message may carry credentials or endpoints; keep it out of logs and status.
      throw new AccountAuthError(timedOut
        ? 'NS Account 토큰 공급 모듈이 제한 시간 안에 응답하지 않아 토큰을 받지 못했습니다.'
        : 'NS Account 토큰 공급 모듈에서 토큰을 받지 못했습니다(모듈이 오류를 던짐).');
    } finally { clearTimeout(timer); }
    const parsed = ProviderResult.safeParse(result);
    if (!parsed.success) throw new AccountAuthError('NS Account 토큰 공급 결과가 올바르지 않습니다.');
    const value = typeof parsed.data === 'string' ? { token: parsed.data } : parsed.data;
    const token = value.token.trim();
    if (!token || token.length > MAX_TOKEN_LENGTH || /[\s\x00-\x1f\x7f]/.test(token)) throw new AccountAuthError('NS Account 토큰 형식이 올바르지 않습니다.');
    if (token.startsWith(DEV_PREFIX)) throw new AccountAuthError('NS Account 토큰 공급 모듈이 개발용 토큰을 반환했습니다.');
    if (value.expiresAt !== undefined && value.expiresAt <= Date.now()) throw new AccountAuthError('NS Account 토큰 공급 모듈이 이미 만료된 토큰을 반환했습니다.');
    this.cached = { token, expiresAt: value.expiresAt };
    return token;
  }
}

export async function createRelayVerifier(env: NodeJS.ProcessEnv = process.env): Promise<AccountVerifier> {
  if (relayEnvironment(env) === 'development') return new DevAccountAuth(env.CVP_RELAY_DEV_SECRET, { env });
  return NsAccountVerifier.load(env.CVP_NS_ACCOUNT_ADAPTER?.trim());
}

/** True when the environment names the host's account token explicitly (it then wins over `cvp remote login`). */
export function hasExplicitHostToken(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CVP_NS_ACCOUNT_TOKEN_PROVIDER?.trim() || env.CVP_REMOTE_ACCOUNT_TOKEN?.trim() || env.CVP_REMOTE_DEV_ACCOUNT?.trim());
}

/**
 * Host side token: an NS Account token provider module (refreshable), a fixed NS Account token
 * supplied by the operator, or a development token.
 */
export async function createHostTokenSource(env: NodeJS.ProcessEnv = process.env): Promise<AccountTokenSource> {
  const provider = env.CVP_NS_ACCOUNT_TOKEN_PROVIDER?.trim();
  const token = env.CVP_REMOTE_ACCOUNT_TOKEN?.trim();
  if (provider) {
    if (token) throw new Error('CVP_NS_ACCOUNT_TOKEN_PROVIDER와 CVP_REMOTE_ACCOUNT_TOKEN은 함께 설정할 수 없습니다. 하나만 사용하세요.');
    return NsAccountTokenProvider.load(provider);
  }
  if (token) {
    if (token.startsWith(DEV_PREFIX)) assertDevelopmentAllowed(env);
    return { kind: token.startsWith(DEV_PREFIX) ? 'dev' : 'ns-account', getToken: async () => token };
  }
  if (env.CVP_REMOTE_DEV_ACCOUNT) {
    return new DevAccountAuth(env.CVP_RELAY_DEV_SECRET, { env, accountId: env.CVP_REMOTE_DEV_ACCOUNT.trim(), subject: 'host' });
  }
  throw new Error('Relay 계정 토큰이 없습니다. cvp remote login 으로 로그인하거나, CVP_NS_ACCOUNT_TOKEN_PROVIDER(NS Account 토큰 공급 모듈) 또는 CVP_REMOTE_ACCOUNT_TOKEN(NS Account)을 설정하거나, 개발 환경에서는 CVP_RELAY_ENV=development, CVP_REMOTE_DEV_ACCOUNT, CVP_RELAY_DEV_SECRET을 설정하세요.');
}
