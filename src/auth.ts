import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { agentConfigDir, cvpHome } from './config.js';

export type AuthMode = 'api-key' | 'wif';

export const WIF_AUDIENCE = 'https://api.anthropic.com';

export interface WifAuthContext {
  mode: 'wif';
  organizationId: string;
  federationRuleId: string;
  workspaceId?: string;
  serviceAccountId?: string;
  identity: {
    provider: 'file' | 'github-actions' | 'gcp';
    getToken: () => Promise<string>;
  };
}

export type AuthContext = { mode: 'api-key'; apiKey: string } | WifAuthContext;

export function parseAuthMode(value: string): AuthMode {
  if (value === 'api-key' || value === 'wif') return value;
  throw new Error('인증 방식은 api-key 또는 wif여야 합니다.');
}

export function resolveAuthMode(cli?: string, configured?: string): AuthMode {
  return parseAuthMode(cli ?? process.env.CVP_AUTH_MODE ?? configured ?? 'api-key');
}

const runFile = promisify(execFile);
const gcloudCwd = fileURLToPath(new URL('../', import.meta.url));

function gcloudCommand(args: string[]) {
  // All arguments are fixed constants. Windows Cloud SDK uses a .cmd launcher.
  return process.platform === 'win32'
    ? {
        file: path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
        args: ['/d', '/c', 'gcloud', ...args],
      }
    : { file: 'gcloud', args };
}

export async function loginGcp(): Promise<void> {
  const command = gcloudCommand(['auth', 'login']);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.file, command.args, { cwd: gcloudCwd, stdio: 'inherit', timeout: 300_000 });
    child.once('error', () => reject(new Error('Google Cloud CLI를 실행할 수 없습니다. gcloud 설치와 PATH를 확인하세요.')));
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error('GCP 로그인이 완료되지 않았습니다. gcloud 설치, PATH 및 브라우저 로그인 상태를 확인하세요.'));
    });
  });
}

function gcpIdentity(): WifAuthContext['identity'] {
  const account = process.env.CVP_GCP_SERVICE_ACCOUNT?.trim();
  if (!account || !/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(account)) {
    throw new Error('CVP_GCP_SERVICE_ACCOUNT에 Google 서비스 계정 이메일을 설정하세요.');
  }
  let previous: string | undefined;
  return {
    provider: 'gcp',
    async getToken() {
      try {
        const command = gcloudCommand(['auth', 'print-access-token', '--quiet']);
        const { stdout } = await runFile(command.file, command.args, {
          cwd: gcloudCwd, timeout: 20_000, maxBuffer: 65_536, windowsHide: true,
        });
        const accessToken = stdout.trim();
        if (!/^[a-zA-Z0-9._~+/-]+=*$/.test(accessToken)) throw new Error();
        const response = await fetch(
          `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(account)}:generateIdToken`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ audience: WIF_AUDIENCE, includeEmail: true }),
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!response.ok) throw new Error();
        const { token } = await response.json() as { token?: unknown };
        if (typeof token !== 'string' || token.length > 32_768 ||
            !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error();
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (claims.iss !== 'https://accounts.google.com' || claims.aud !== WIF_AUDIENCE || claims.email !== account ||
            claims.email_verified !== true || typeof claims.sub !== 'string' || !/^\d+$/.test(claims.sub) ||
            !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000) throw new Error();
        const digest = createHash('sha256').update(token).digest('base64url');
        if (digest === previous) throw new Error();
        previous = digest;
        return token;
      } catch {
        throw new Error('GCP ID 토큰 발급에 실패했습니다. gcloud 로그인과 서비스 계정의 ID 토큰 발급 권한을 확인하세요.');
      }
    },
  };
}

function fileIdentity(tokenFile: string): WifAuthContext['identity'] {
  let lastDigest: string | undefined;
  return {
    provider: 'file',
    async getToken() {
      try {
        const file = await open(tokenFile, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const stat = await file.stat();
          if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw new Error();
          const bytes = Buffer.alloc(32_769);
          const { bytesRead } = await file.read(bytes);
          if (bytesRead >= bytes.length) throw new Error();
          const token = bytes.toString('utf8', 0, bytesRead).trim();
          if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new Error();
          const digest = createHash('sha256').update(token).digest('base64url');
          if (digest === lastDigest) throw new Error();
          lastDigest = digest;
          return token;
        } finally {
          await file.close();
        }
      } catch {
        throw new Error('권한이 제한된 파일에서 새 OIDC JWT를 읽을 수 없습니다.');
      }
    },
  };
}

function githubActionsIdentity(): WifAuthContext['identity'] {
  const url = URL.parse(process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? '');
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!bearer || !url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !url.hostname.endsWith('.actions.githubusercontent.com')) {
    throw new Error('GitHub Actions의 id-token: write 권한과 유효한 OIDC 요청 환경변수가 필요합니다.');
  }
  url.searchParams.set('audience', WIF_AUDIENCE);
  let lastJti: string | undefined;
  return {
    provider: 'github-actions',
    async getToken() {
      try {
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${bearer}` },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error();
        const { value } = await response.json() as { value?: unknown };
        if (typeof value !== 'string' || value.length > 32_768 ||
            !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) throw new Error();
        const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'));
        if (claims.iss !== 'https://token.actions.githubusercontent.com' || claims.aud !== WIF_AUDIENCE ||
            !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000 ||
            typeof claims.sub !== 'string' || !claims.sub ||
            typeof claims.jti !== 'string' || !claims.jti || claims.jti === lastJti) throw new Error();
        // Anthropic verifies the signature and evaluates the federation rule.
        lastJti = claims.jti;
        return value;
      } catch {
        throw new Error('GitHub Actions에서 새 OIDC JWT를 발급받지 못했습니다.');
      }
    },
  };
}

export function resolveWifAuth(): WifAuthContext {
  const organizationId = process.env.ANTHROPIC_ORGANIZATION_ID?.trim();
  const federationRuleId = process.env.ANTHROPIC_FEDERATION_RULE_ID?.trim();
  const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
  const serviceAccountId = process.env.ANTHROPIC_SERVICE_ACCOUNT_ID?.trim();
  const tokenFile = process.env.ANTHROPIC_IDENTITY_TOKEN_FILE?.trim();
  if (!organizationId || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(organizationId)) {
    throw new Error('ANTHROPIC_ORGANIZATION_ID에 조직 UUID를 설정하세요.');
  }
  if (!federationRuleId || !/^fdrl_[a-zA-Z0-9]+$/.test(federationRuleId)) {
    throw new Error('ANTHROPIC_FEDERATION_RULE_ID에 federation rule ID를 설정하세요.');
  }
  if (workspaceId && !/^wrkspc_[a-zA-Z0-9]+$/.test(workspaceId)) throw new Error('ANTHROPIC_WORKSPACE_ID가 올바르지 않습니다.');
  if (serviceAccountId && !/^svac_[a-zA-Z0-9]+$/.test(serviceAccountId)) throw new Error('ANTHROPIC_SERVICE_ACCOUNT_ID가 올바르지 않습니다.');
  const provider = process.env.CVP_WIF_PROVIDER ?? 'file';
  let identity: WifAuthContext['identity'];
  if (provider === 'gcp') {
    identity = gcpIdentity();
  } else if (provider === 'github-actions') {
    identity = githubActionsIdentity();
  } else if (provider === 'file') {
    if (!tokenFile || !path.isAbsolute(tokenFile)) throw new Error('ANTHROPIC_IDENTITY_TOKEN_FILE에 절대 경로를 설정하세요.');
    identity = fileIdentity(tokenFile);
  } else {
    throw new Error('CVP_WIF_PROVIDER는 file, github-actions 또는 gcp여야 합니다.');
  }
  return { mode: 'wif', organizationId, federationRuleId, workspaceId, serviceAccountId, identity };
}

export type KeyKind = 'console-api-key' | 'oauth-token' | 'admin-key' | 'unknown-format' | 'missing';

export interface KeyCheck {
  kind: KeyKind;
  ok: boolean;
  masked?: string;
  message: string;
}

export function maskKey(key: string): string {
  if (key.length <= 16) return '****';
  return `${key.slice(0, 14)}…${key.slice(-4)}`;
}

const SECRET_SHAPES = /\b(sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/g;

/** 디스크에 남기거나 화면에 다시 보여 주는 문자열에서 API 키 모양의 값을 가린다. */
export function redactSecrets(text: string, apiKey?: string): string {
  const withoutKey = apiKey && apiKey.length >= 16 ? text.split(apiKey).join(maskKey(apiKey)) : text;
  return withoutKey.replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED JWT]').replace(SECRET_SHAPES, match => `${match.slice(0, match.startsWith('sk-ant-') ? 10 : 4)}…[REDACTED]`);
}

/**
 * ANTHROPIC_API_KEY 의 형식만 검사한다(네트워크 호출 없음).
 * Console API 키는 `sk-ant-api` 로 시작한다. 구독(claude.ai) OAuth 토큰(`sk-ant-oat`)과
 * Admin 키(`sk-ant-admin`)는 메시지 호출용 키가 아니므로 거부한다.
 */
export function checkApiKey(key: string | undefined): KeyCheck {
  const k = key?.trim();
  if (!k) {
    return {
      kind: 'missing',
      ok: false,
      message: 'ANTHROPIC_API_KEY 환경변수가 설정되지 않았습니다. Console(platform.claude.com)에서 CVP 조직의 API 키를 발급해 설정하세요.',
    };
  }
  const masked = maskKey(k);
  if (k.startsWith('sk-ant-oat')) {
    return {
      kind: 'oauth-token',
      ok: false,
      masked,
      message: 'Claude 구독(claude.ai) OAuth 토큰으로 보입니다. 이 CLI는 Console API 키만 사용합니다(구독 로그인과 혼동 금지).',
    };
  }
  if (k.startsWith('sk-ant-admin')) {
    return {
      kind: 'admin-key',
      ok: false,
      masked,
      message: 'Admin API 키는 모델 호출에 사용할 수 없습니다. 일반 Console API 키를 사용하세요.',
    };
  }
  if (k.startsWith('sk-ant-api')) {
    return { kind: 'console-api-key', ok: true, masked, message: 'Console API 키 형식입니다.' };
  }
  return {
    kind: 'unknown-format',
    ok: true,
    masked,
    message: '알려진 Console API 키 접두사(sk-ant-api)가 아닙니다. 실제 API 호출로 유효성을 확인하세요.',
  };
}

/** Agent SDK 자식 프로세스에 넘길 환경변수 중, 다른 인증 경로로 새어 나갈 수 있는 항목 */
const STRIPPED_ENV = [
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'ANTHROPIC_PROFILE',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_WORKSPACE_ID',
  'ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
  // 이 CLI가 직접 고르는 값과 충돌하지 않도록 제거
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

/**
 * Agent SDK 에 전달할 환경을 만든다.
 * - 선택한 Console API 키 또는 WIF 설정만 인증에 사용한다.
 * - CLAUDE_CONFIG_DIR 를 CLI 전용 디렉터리로 바꿔, 사용자의 Claude 구독 로그인 자격 증명이나
 *   ~/.claude 설정(apiKeyHelper, 권한 규칙, 훅)이 섞이지 않도록 한다.
 */
export function buildAgentEnv(apiKey: string | undefined, federation?: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  const stripped = new Set(STRIPPED_ENV);
  for (const name of Object.keys(env)) {
    const key = name.toUpperCase();
    if (stripped.has(key) || key === 'ANTHROPIC_API_KEY' ||
        (federation && (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_') ||
          key === 'CLAUDE_CONFIG_DIR'))) delete env[name];
  }
  if (apiKey !== undefined) env.ANTHROPIC_API_KEY = apiKey;
  Object.assign(env, federation);
  env.CLAUDE_CONFIG_DIR = agentConfigDir(!!federation);
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'cvp-cli/0.1.0';
  // 텔레메트리·자동 업데이트 등 부가 트래픽 차단
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.DISABLE_AUTOUPDATER = '1';
  env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS = '1';
  env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '1';
  // 런타임만 API 키를 갖는다. 모델이 실행하는 셸 명령·MCP stdio 서버의 환경에서는 SDK가 자격 증명을 지운다.
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  return env;
}

export async function openAgentFederation(auth: WifAuthContext, warn: (message: string) => void) {
  await mkdir(cvpHome(), { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(cvpHome(), 'wif-'));
  const tokenFile = path.join(directory, 'identity.jwt');
  const pendingFile = path.join(directory, 'identity.pending');
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: WIF_AUDIENCE,
    ANTHROPIC_CONFIG_DIR: directory,
    CLAUDE_CODE_FEDERATION_CACHE_DIR: path.join(directory, 'cache'),
    ANTHROPIC_ORGANIZATION_ID: auth.organizationId,
    ANTHROPIC_FEDERATION_RULE_ID: auth.federationRuleId,
    ANTHROPIC_IDENTITY_TOKEN_FILE: tokenFile,
  };
  if (auth.workspaceId) env.ANTHROPIC_WORKSPACE_ID = auth.workspaceId;
  if (auth.serviceAccountId) env.ANTHROPIC_SERVICE_ACCOUNT_ID = auth.serviceAccountId;

  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  let closed = false;
  let warned = false;
  // 원격 제어 화면에 호스트 인증 상태를 보여 주기 위한 값(토큰 자체는 보관하지 않음)
  let expiresAt: number | undefined;
  let lastFailureAt: number | undefined;

  function schedule(delay: number) {
    if (closed) return;
    timer = setTimeout(() => {
      pending = refresh().catch(() => {
        lastFailureAt = Date.now();
        if (!closed && !warned) warn('WIF ID 토큰 갱신에 실패했습니다. Google 로그인 상태를 확인하세요.');
        warned = true;
        schedule(30_000);
      });
    }, delay).unref();
  }

  async function refresh() {
    const token = await auth.identity.getToken();
    if (closed) return;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    await writeFile(pendingFile, token, { mode: 0o600 });
    await rename(pendingFile, tokenFile);
    warned = false;
    lastFailureAt = undefined;
    if (Number.isFinite(payload.exp)) expiresAt = payload.exp * 1000;
    schedule(Math.max(30_000, payload.exp * 1000 - Date.now() - 300_000));
  }

  async function close() {
    closed = true;
    clearTimeout(timer);
    await pending;
    await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  function status(): { expiresAt?: number; lastFailureAt?: number } {
    return { expiresAt, lastFailureAt };
  }

  try {
    await refresh();
    return { env, close, status };
  } catch (error) {
    await close();
    throw error;
  }
}
