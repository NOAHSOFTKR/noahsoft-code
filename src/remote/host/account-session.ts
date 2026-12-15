// Host sign-in to the relay with NS Account (`cvp remote login`) and the token source that keeps
// the relay access token fresh from the stored refresh token.
//
// Login uses the relay's NS Account link flow with a loopback redirect and PKCE. When the browser
// runs on another machine (SSH), the final address can be pasted into the terminal instead.
// The refresh token is kept owner-only in the CVP remote home and rotated on every refresh; a file
// lock serialises refreshes between host processes that share it (rotation reuse signs out).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AccountAuthError, AccountReauthRequired, type AccountTokenSource } from '../account.js';
import { readJson, writePrivateJson } from '../fsutil.js';
import { relayHttpBase } from './connector.js';

/** Relay account IDs of NS Account sign-ins (`ns:<NS Account userId>`). */
const ACCOUNT_ID = /^ns:[A-Za-z0-9_-]{1,128}$/;

const SessionFile = z.strictObject({
  relayUrl: z.string(),
  accountId: z.string().regex(ACCOUNT_ID),
  refreshToken: z.string().startsWith('cvprt_').max(200),
  savedAt: z.string(),
});
type Session = z.infer<typeof SessionFile>;

const TokenResponse = z.object({
  accessToken: z.string().startsWith('cvpr.').max(4096),
  expiresAt: z.number(),
  accountId: z.string().regex(ACCOUNT_ID),
  refreshToken: z.string().startsWith('cvprt_').max(200),
});

export const accountSessionFile = (dir: string) => path.join(dir, 'account-session.json');

function readSession(dir: string): Session | undefined {
  const parsed = SessionFile.safeParse(readJson(accountSessionFile(dir)));
  return parsed.success ? parsed.data : undefined;
}

async function postJson(url: string, body: unknown, timeoutMs = 15_000): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch { throw new AccountAuthError('Relay에 연결하지 못했습니다.'); }
  let parsed: unknown;
  try { parsed = res.status === 204 ? undefined : await res.json(); } catch { parsed = undefined; }
  return { status: res.status, body: parsed };
}

const STALE_LOCK_MS = 30_000;

/** Exclusive lock file with stale-lock recovery. */
async function withLock<T>(file: string, fn: () => Promise<T>, waitMs = 20_000): Promise<T> {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Owner token: the lock is only removed by the process that still holds it.
  const owner = `${process.pid}.${randomBytes(9).toString('hex')}`;
  const end = Date.now() + waitMs;
  for (;;) {
    try { fs.writeFileSync(lock, owner, { flag: 'wx', mode: 0o600 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (isStale(lock)) { stealStale(lock); continue; }
      if (Date.now() > end) throw new AccountAuthError('다른 프로세스가 Relay 로그인을 갱신하고 있습니다. 잠시 후 다시 시도하세요.');
      await new Promise(r => setTimeout(r, 100));
    }
  }
  try { return await fn(); } finally {
    try { if (fs.readFileSync(lock, 'utf8') === owner) fs.unlinkSync(lock); } catch { /* gone */ }
  }
}

function isStale(lock: string): boolean {
  try { return Date.now() - fs.statSync(lock).mtimeMs > STALE_LOCK_MS; } catch { return false; }
}

/**
 * Removes a stale lock. The rename is atomic, so of several processes only one takes the file; if
 * what it took was a fresh lock that another process created in between, it is put back (link
 * fails instead of overwriting when yet another lock exists, and that lock then wins).
 */
function stealStale(lock: string) {
  const taken = `${lock}.${process.pid}.${randomBytes(6).toString('hex')}`;
  try { fs.renameSync(lock, taken); } catch { return; }
  try {
    if (!isStale(taken)) { try { fs.linkSync(taken, lock); } catch { /* a newer lock exists */ } }
  } finally { try { fs.unlinkSync(taken); } catch { /* gone */ } }
}

export class RelaySessionTokenSource implements AccountTokenSource {
  readonly kind = 'ns-account' as const;
  private cached?: { token: string; expiresAt: number };
  private inflight?: Promise<string>;

  private constructor(private readonly dir: string, private readonly relayUrl: string) {}

  /** The stored sign-in for this relay, if any. */
  static load(dir: string, relayUrl: string): RelaySessionTokenSource | undefined {
    const base = relayHttpBase(relayUrl);
    const s = readSession(dir);
    return s && s.relayUrl === base ? new RelaySessionTokenSource(dir, base) : undefined;
  }

  invalidate(): void { this.cached = undefined; }

  async getToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - 60_000 > Date.now()) return this.cached.token;
    this.inflight ??= this.refresh().finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private async refresh(): Promise<string> {
    const file = accountSessionFile(this.dir);
    return withLock(file, async () => {
      // Re-read inside the lock: another process may have rotated the token already.
      const s = readSession(this.dir);
      if (!s || s.relayUrl !== this.relayUrl) throw new AccountReauthRequired('Relay 로그인이 없습니다. cvp remote login 으로 다시 로그인하세요.');
      const r = await postJson(`${this.relayUrl}/v1/auth/refresh`, { refreshToken: s.refreshToken });
      if (r.status === 401) throw new AccountReauthRequired('Relay 로그인이 만료되었거나 해제되었습니다. cvp remote login 으로 다시 로그인하세요.');
      const t = TokenResponse.safeParse(r.body);
      if (r.status !== 200 || !t.success) throw new AccountAuthError(`Relay 로그인 갱신에 실패했습니다(${r.status}).`);
      // Persist the rotated refresh token before using the new access token.
      writePrivateJson(file, { relayUrl: this.relayUrl, accountId: t.data.accountId, refreshToken: t.data.refreshToken, savedAt: new Date().toISOString() });
      this.cached = { token: t.data.accessToken, expiresAt: t.data.expiresAt };
      return t.data.accessToken;
    });
  }
}

const LOGIN_TIMEOUT = 10 * 60_000;

/**
 * `cvp remote login`: opens the relay sign-in in a browser (the user opens the printed address),
 * receives the one-time code on a loopback address or as a pasted URL, and stores the sign-in.
 */
export async function loginWithRelay(relay: string, dir: string, write: (s: string) => void, o: { input?: NodeJS.ReadableStream; timeoutMs?: number; onUrl?: (url: string) => void } = {}): Promise<{ accountId: string }> {
  const relayUrl = relayHttpBase(relay);
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');

  let finish!: (r: { code?: string; error?: string }) => void;
  const done = new Promise<{ code?: string; error?: string }>(resolve => { finish = resolve; });
  const accept = (raw: string): boolean => {
    let u: URL;
    try { u = new URL(raw.trim(), 'http://127.0.0.1'); } catch { return false; }
    if (u.searchParams.get('state') !== state) return false;
    const code = u.searchParams.get('code') ?? undefined;
    const error = u.searchParams.get('error') ?? undefined;
    if (!code && !error) return false;
    finish({ code, error });
    return true;
  };

  const server = http.createServer((req, res) => {
    const ok = req.method === 'GET' && (req.url ?? '').startsWith('/callback?') && accept(req.url ?? '');
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" });
    res.end(ok ? '<!doctype html><meta charset="utf-8"><p>CVP Remote 로그인을 받았습니다. 터미널로 돌아가세요.</p>' : '<!doctype html><meta charset="utf-8"><p>잘못된 요청입니다.</p>');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  const login = new URL(`${relayUrl}/v1/auth/login`);
  login.searchParams.set('client', 'cli');
  login.searchParams.set('redirect_uri', `http://127.0.0.1:${port}/callback`);
  login.searchParams.set('code_challenge', challenge);
  login.searchParams.set('state', state);
  write(`\n브라우저에서 아래 주소를 열어 NS Account로 로그인하세요(10분 안에):\n  ${login}\n` +
    `브라우저가 다른 컴퓨터에 있어 마지막 페이지가 열리지 않으면, 그 주소창의 전체 주소(http://127.0.0.1:${port}/callback?...)를 여기에 붙여 넣으세요.\n`);
  o.onUrl?.(login.toString());

  const input = o.input ?? (process.stdin.isTTY ? process.stdin : undefined);
  const rl = input ? readline.createInterface({ input }) : undefined;
  rl?.on('line', line => { if (line.trim() && !accept(line)) write('로그인 주소가 아니거나 다른 로그인의 주소입니다. 다시 붙여 넣으세요.\n'); });
  const timer = setTimeout(() => finish({ error: 'timeout' }), o.timeoutMs ?? LOGIN_TIMEOUT);
  try {
    const r = await done;
    if (r.error) throw new AccountAuthError(r.error === 'access_denied' ? 'NS Account 연결을 거부했습니다.' : r.error === 'timeout' ? '로그인 시간이 지났습니다.' : `로그인에 실패했습니다(${r.error}).`);
    const t = await postJson(`${relayUrl}/v1/auth/token`, { code: r.code, code_verifier: verifier });
    const parsed = TokenResponse.safeParse(t.body);
    if (t.status !== 200 || !parsed.success) throw new AccountAuthError(`Relay 로그인 토큰을 받지 못했습니다(${t.status}).`);
    const file = accountSessionFile(dir);
    const previous = await withLock(file, async () => {
      const old = readSession(dir);
      writePrivateJson(file, { relayUrl, accountId: parsed.data.accountId, refreshToken: parsed.data.refreshToken, savedAt: new Date().toISOString() });
      return old;
    });
    // The replaced sign-in is signed out at its relay so it does not stay valid unseen (best effort).
    if (previous && previous.refreshToken !== parsed.data.refreshToken) await postJson(`${previous.relayUrl}/v1/auth/logout`, { refreshToken: previous.refreshToken }, 5_000).catch(() => undefined);
    return { accountId: parsed.data.accountId };
  } finally {
    clearTimeout(timer);
    rl?.close();
    server.close();
  }
}

/** Signs the stored sign-in out at the relay (best effort) and deletes it. */
export async function logoutFromRelay(dir: string): Promise<boolean> {
  const file = accountSessionFile(dir);
  // Under the lock, so a concurrent refresh cannot write a rotated token back after the delete.
  const s = await withLock(file, async () => {
    const current = readSession(dir);
    if (current) { try { fs.unlinkSync(file); } catch { /* gone */ } }
    return current;
  });
  if (!s) return false;
  await postJson(`${s.relayUrl}/v1/auth/logout`, { refreshToken: s.refreshToken }, 5_000).catch(() => undefined);
  return true;
}
