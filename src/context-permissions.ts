import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { redactSecrets } from './auth.js';
import { cvpHome } from './config.js';
import type { ShellInvocation, ShellVerdict } from './shell-policy.js';

/**
 * 문맥 기반 자동 권한(auto 모드)의 최종 집행 엔진.
 *
 * - 문맥 해석은 PermissionInterpreter(모델)가 맡고, 이 엔진은 해석 결과를 결정적 규칙으로 검증한 뒤에만 반영한다.
 * - 사용자가 직접 입력한 메시지(프롬프트·Steer)와 승인 화면 답변만 권한의 근거가 된다.
 *   모델 출력·파일·도구 결과·MCP 응답·다른 에이전트 메시지는 해석 입력에 근거로 들어가지 않는다.
 * - 기존 강제 정책(작업 폴더 밖·CVP 설정 폴더 거부, 위험 명령·자격 증명 파일 확인, 정적 분석이 안전을 확인하지 못한 명령 확인)은
 *   어떤 해석 결과로도 완화되지 않는다.
 */

export const ACTION_KINDS = ['read', 'edit', 'delete', 'test', 'build', 'run', 'install', 'git_local', 'git_remote', 'network', 'process'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];
/** 영향이 크거나 외부로 나가는 행위. 사용자 문장이 그 행위를 직접 가리켜야 허용으로 반영한다. */
export const HIGH_RISK_ACTIONS: ReadonlySet<ActionKind> = new Set(['delete', 'install', 'git_remote', 'network', 'process']);
/** 허용 권한으로 부여할 수 있는 행위('read'는 정책상 이미 허용되며 금지 대상으로만 쓴다). */
const GRANTABLE: ReadonlySet<ActionKind> = new Set(ACTION_KINDS.filter(kind => kind !== 'read'));

export const ACTION_LABELS: Record<ActionKind, string> = {
  read: '읽기', edit: '파일 수정', delete: '삭제', test: '테스트', build: '빌드·린트', run: '프로그램 실행', install: '패키지 설치',
  git_local: 'Git 로컬 변경', git_remote: 'Git 원격(push·pull)', network: '네트워크 요청', process: '프로세스 종료',
};

/** 고위험 행위를 사용자 문장이 실제로 가리키는지 확인하는 보조 어휘(한국어·영어). 모델 환각 방지용 이중 확인이다. */
const HIGH_RISK_WORDS: Partial<Record<ActionKind, RegExp>> = {
  delete: /삭제|지우|지워|제거|없애|비워|정리|clean|delete|remove|\brm\b|erase|purge|wipe/i,
  install: /설치|의존성|패키지|라이브러리|install|\badd\b|dependenc|\bpackages?\b|\bnpm\s+(i|ci)\b|\bpip\b|\bupgrade\b|\bupdate\b|업데이트|업그레이드/i,
  git_remote: /push|푸시|푸쉬|올려|원격|remote|pull|풀|fetch|clone|배포|deploy|업로드|upload|publish|sync|동기화/i,
  network: /curl|wget|다운로드|내려받|download|\bfetch\b|https?:|\burl\b|네트워크|network|인터넷|internet/i,
  process: /kill|종료|프로세스|process|중지|죽여|끄|stop|restart|재시작/i,
};

/** 철회·금지 표현. 해석이 이를 반영하지 못하면 이번 턴의 자동 승인을 멈춘다(보수적 백업). */
const STOP_WORDS = /하지\s*마|하지마|하지\s*말|말아|말고|멈춰|멈추|중단|그만|취소|금지|안\s*돼|안돼|건드리지|손대지|되돌려|철회|\bstop\b|don'?t|do not|never|cancel|revoke|halt|abort|no more|not allowed/i;
/** "묻지 말고", "확인 없이", "don't ask"처럼 확인 절차를 생략하라는 표현은 금지가 아니라 위임이다. */
const SKIP_ASKING = /(묻|물어보|물어|확인하|확인받|승인받|승인 받|허락받|허락 받|컨펌하)(지|지도|지는)\s*(말고|마|않아도|않고)|확인\s*없이|묻지\s*않고|without (asking|confirmation|checking with me)|(don'?t|do not|no need to|never) (ask|check with me|confirm)/gi;

function isStopPhrase(text: string): boolean {
  return STOP_WORDS.test(text.replace(SKIP_ASKING, ' '));
}

// ───────────────────────── 데이터 모델 ─────────────────────────

export type GrantScope = 'once' | 'turn' | 'session';
export type ItemStatus = 'active' | 'revoked' | 'expired' | 'consumed' | 'lifted';

export interface Grant {
  id: string;
  createdAt: string;
  turn: number;
  /** 근거가 된 사용자 메시지 ID(m-…) 또는 승인 화면 응답(prompt:r-…) */
  sourceMessageId: string;
  /** 사용자 메시지에서 그대로 인용한 근거 문장 */
  evidence: string;
  /** 짧은 동의("응")가 가리킨 직전 AI 제안 인용. 범위 해석에만 쓰고 근거로 쓰지 않는다. */
  refersTo?: string;
  basis: 'explicit' | 'affirmation' | 'prompt';
  actions: ActionKind[];
  /** 작업 폴더 기준 상대 glob. 비어 있으면 작업 폴더 전체 */
  paths: string[];
  /** 셸 명령 접두(토큰 단위). 비어 있으면 행위 분류만으로 판단 */
  commands: string[];
  purpose: string;
  constraints: string[];
  scope: GrantScope;
  expiresAt?: string;
  rationale: string;
  status: ItemStatus;
  statusAt?: string;
  statusBy?: string;
  statusReason?: string;
  uses: number;
}

export interface Prohibition {
  id: string;
  createdAt: string;
  turn: number;
  sourceMessageId: string;
  evidence: string;
  actions: ActionKind[];
  paths: string[];
  commands: string[];
  scope: 'turn' | 'session';
  rationale: string;
  status: ItemStatus;
  statusAt?: string;
  statusBy?: string;
  statusReason?: string;
}

export type Verdict = 'ALLOW' | 'ASK' | 'DENY';

export interface RequestedAction {
  kind: ActionKind;
  /** 표시용 설명(명령 또는 경로) */
  detail: string;
  /** 절대 경로. undefined 원소는 정적으로 알 수 없는 경로 */
  paths: (string | undefined)[];
  /** 셸 하위 명령 토큰(정적인 것만). 파일 도구는 undefined */
  tokens?: (string | null)[];
}

export interface DecisionRecord {
  id: string;
  at: string;
  turn: number;
  tool: string;
  summary: string;
  agentId?: string;
  decision: Verdict;
  reason: string;
  actions: { kind: ActionKind; detail: string; matched?: string; via?: 'policy' | 'grant' | 'prohibition' }[];
  grantIds: string[];
  prohibitionIds: string[];
  outcome?: 'auto-allowed' | 'auto-denied' | 'allowed' | 'denied';
  answeredBy?: string;
}

/** deferred: auto가 아닐 때 받아 해석을 미룬 메시지(auto로 돌아오면 순서대로 해석) */
export interface MessageRecord { id: string; at: string; turn: number; source: 'prompt' | 'steer'; text: string; deferred?: boolean }

export interface InterpretationRecord {
  messageId: string;
  at: string;
  ok: boolean;
  model?: string;
  costUsd?: number;
  error?: string;
  notes?: string;
  ambiguous?: boolean;
  accepted: string[];
  rejected: { item: string; reason: string }[];
  suspended?: string;
}

// ───────────────────────── 해석기 출력 형식 ─────────────────────────

const actionSchema = z.enum(ACTION_KINDS);
const quote = z.string().trim().min(1).max(400);
/** 해석기(모델) 출력. 엔진은 이 형식이 아니면 아무것도 반영하지 않는다. */
export const interpretationSchema = z.object({
  grants: z.array(z.object({
    actions: z.array(actionSchema).min(1).max(ACTION_KINDS.length),
    paths: z.array(z.string().max(300)).max(20).optional(),
    commands: z.array(z.string().max(200)).max(20).optional(),
    purpose: z.string().max(300).optional(),
    constraints: z.array(z.string().max(300)).max(10).optional(),
    scope: z.enum(['once', 'turn', 'session']).optional(),
    duration_minutes: z.number().int().min(1).max(1440).optional(),
    basis: z.enum(['explicit', 'affirmation']),
    evidence: quote,
    refers_to: z.string().max(2000).optional(),
    action_evidence: z.record(z.string(), z.string().max(400)).optional(),
    rationale: z.string().max(600).optional(),
  })).max(8).default([]),
  prohibitions: z.array(z.object({
    actions: z.array(actionSchema).min(1).max(ACTION_KINDS.length),
    paths: z.array(z.string().max(300)).max(20).optional(),
    commands: z.array(z.string().max(200)).max(20).optional(),
    scope: z.enum(['turn', 'session']).optional(),
    evidence: quote,
    rationale: z.string().max(600).optional(),
  })).max(8).default([]),
  revocations: z.array(z.object({
    target: z.string().max(40).optional(),
    actions: z.array(actionSchema).max(ACTION_KINDS.length).optional(),
    evidence: quote,
  })).max(8).default([]),
  lift_prohibitions: z.array(z.object({ target: z.string().max(40), evidence: quote })).max(8).default([]),
  ambiguous: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
});
export type Interpretation = z.infer<typeof interpretationSchema>;

export interface InterpretInput {
  message: string;
  source: 'prompt' | 'steer';
  recentUserMessages: string[];
  assistantText?: string;
  activeGrants: { id: string; summary: string }[];
  prohibitions: { id: string; summary: string }[];
}

export interface InterpretResult { output: unknown; model?: string; costUsd?: number }

/** 문맥 해석기. 구현은 교체할 수 있으며(모델·테스트용 스크립트), 출력은 항상 엔진이 검증한다. */
export interface PermissionInterpreter {
  interpret(input: InterpretInput, signal: AbortSignal): Promise<InterpretResult>;
}

// ───────────────────────── 외부 승인 인터페이스 ─────────────────────────

/** UI·터미널에 종속되지 않는 승인 요청. Remote Control 등 외부 승인 인터페이스가 구독한다. */
export interface ApprovalRequest {
  requestId: string;
  tool: string;
  summary: string;
  agentId?: string;
  reason: string;
  actions: { kind: ActionKind; detail: string }[];
  dangerous: boolean;
}
export type ApprovalAnswer = 'allow' | 'deny';
export type ApprovalListener = (request: ApprovalRequest) => void;

// ───────────────────────── 저장소 ─────────────────────────

const MAX_EVENTS_BEFORE_COMPACT = 4000;
const KEEP_DECISIONS = 500;
const KEEP_MESSAGES = 200;
const MAX_FILE_BYTES = 16 * 1024 * 1024;

type StoreEvent =
  | { t: 'message'; message: MessageRecord }
  | { t: 'interpretation'; record: InterpretationRecord }
  | { t: 'grant'; grant: Grant }
  | { t: 'prohibition'; prohibition: Prohibition }
  | { t: 'status'; id: string; status: Exclude<ItemStatus, 'active'>; at: string; by: string; reason: string }
  | { t: 'use'; id: string }
  | { t: 'decision'; record: DecisionRecord }
  | { t: 'answer'; requestId: string; outcome: 'allowed' | 'denied'; by: string }
  | { t: 'turn'; turn: number }
  | { t: 'assistant'; text: string };

const scopeList = z.array(z.string().max(300)).max(20);
const grantSchema = z.object({
  id: z.string().regex(/^g-[0-9a-f]{8}$/), createdAt: z.string().max(40), turn: z.number().int().min(0), sourceMessageId: z.string().max(60),
  evidence: z.string().max(2000), refersTo: z.string().max(2000).optional(), basis: z.enum(['explicit', 'affirmation', 'prompt']),
  actions: z.array(actionSchema).min(1), paths: scopeList, commands: z.array(z.string().max(400)).max(20), purpose: z.string().max(600),
  constraints: z.array(z.string().max(600)).max(10), scope: z.enum(['once', 'turn', 'session']), expiresAt: z.string().max(40).optional(),
  rationale: z.string().max(1200), status: z.literal('active'), uses: z.number().int().min(0),
});
const prohibitionSchema = z.object({
  id: z.string().regex(/^p-[0-9a-f]{8}$/), createdAt: z.string().max(40), turn: z.number().int().min(0), sourceMessageId: z.string().max(60),
  evidence: z.string().max(2000), actions: z.array(actionSchema).min(1), paths: scopeList, commands: z.array(z.string().max(400)).max(20),
  scope: z.enum(['turn', 'session']), rationale: z.string().max(1200), status: z.literal('active'),
});

function storeFile(sessionId: string): string {
  const key = createHash('sha256').update(sessionId).digest('hex');
  return path.join(cvpHome(), 'permissions', `${key}.jsonl`);
}

function newId(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}

// ───────────────────────── 범위 판정 유틸 ─────────────────────────

function realish(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const r = fs.realpathSync.native(cur);
      return tail.length ? path.join(r, ...tail.reverse()) : r;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

const caseless = process.platform === 'win32';

/** 작업 폴더 기준 상대 경로(슬래시). 작업 폴더 밖이면 undefined */
function relativeToRoot(target: string, root: string): string | undefined {
  const norm = (s: string) => (caseless ? s.toLowerCase() : s);
  const rel = path.relative(norm(realish(root)), norm(realish(target)));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join('/');
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, caseless ? 'i' : '');
}

/** 범위 glob이 상대 경로에 해당하는지. 와일드카드가 없으면 그 경로와 하위 경로를 모두 포함한다. */
export function pathMatches(pattern: string, rel: string): boolean {
  if (pattern === '' || pattern === '.' || pattern === '**') return true;
  if (!/[*?]/.test(pattern)) {
    const a = caseless ? pattern.toLowerCase() : pattern;
    const b = caseless ? rel.toLowerCase() : rel;
    return b === a || b.startsWith(`${a}/`);
  }
  return globToRegExp(pattern).test(rel);
}

/** 해석기가 낸 경로 범위를 작업 폴더 기준 상대 glob으로 정규화. 작업 폴더 밖이나 상위 이동은 거부 */
function normalizeScopePath(raw: string, cwd: string): string | undefined {
  let value = raw.trim().replaceAll('\\', '/');
  if (!value || /[\x00-\x1f]/.test(value)) return undefined;
  if (value.startsWith('~')) return undefined;
  if (path.isAbsolute(value) || /^[a-zA-Z]:\//.test(value)) {
    const rel = relativeToRoot(value, cwd);
    if (rel === undefined) return undefined;
    value = rel || '.';
  }
  value = value.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (value.split('/').some(part => part === '..')) return undefined;
  if (!value || value === '.') return '.';
  // 와일드카드 앞의 고정 경로는 심볼릭 링크를 풀어 실제 경로 기준으로 맞춘다(요청 경로도 실제 경로로 비교한다).
  const parts = value.split('/');
  const wild = parts.findIndex(part => /[*?]/.test(part));
  const fixed = (wild < 0 ? parts : parts.slice(0, wild)).join('/');
  if (!fixed) return value;
  const real = relativeToRoot(path.join(cwd, fixed), cwd);
  if (real === undefined) return undefined;
  return [real || '.', ...(wild < 0 ? [] : parts.slice(wild))].join('/').replace(/^\.\//, '');
}

function normalizeCommand(raw: string): string | undefined {
  const value = raw.trim().replace(/\s+/g, ' ');
  if (!value || value.length > 200 || /[;&|`$<>\x00-\x1f]/.test(value)) return undefined;
  return value;
}

function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[“”"'‘’`]/g, '').replace(/\s+/g, ' ').trim();
}

function quoted(text: string, within: string): boolean {
  const q = normalizeText(text);
  return q.length > 0 && normalizeText(within).includes(q);
}

/** 허용 근거로 쓸 만큼 구체적인 문구인지. "a", "do"처럼 어디에나 들어가는 짧은 조각은 근거가 될 수 없다. */
function substantial(text: string | undefined, min: number): boolean {
  return !!text && normalizeText(text).replace(/[\s.,!?~…·]/g, '').length >= min;
}

/** 작업 폴더 기준 상대 경로를 심볼릭 링크를 풀지 않은 표기 그대로 구한다. 밖이면 null */
function lexicalRel(target: string, root: string): string | null {
  const norm = (value: string) => (caseless ? value.toLowerCase() : value);
  const abs = norm(path.resolve(target));
  for (const base of new Set([path.resolve(root), realish(root)])) {
    const rel = path.relative(norm(base), abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  return null;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// ───────────────────────── 행위 분류(결정적) ─────────────────────────

const READ_ONLY = new Set(['ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'echo', 'printf', 'pwd', 'which', 'where', 'whereis',
  'file', 'stat', 'diff', 'cmp', 'tree', 'sort', 'uniq', 'cut', 'tr', 'jq', 'yq', 'date', 'true', 'false', 'test', '[', 'basename', 'dirname', 'realpath', 'readlink', 'du', 'df',
  'uname', 'whoami', 'id', 'hostname', 'nproc', 'sleep', 'cd', 'chdir', 'pushd', 'popd', 'set-location', 'sl', 'get-childitem', 'gci', 'get-content', 'gc', 'get-location', 'gl',
  'select-string', 'sls', 'write-output', 'write-host', 'measure-object', 'test-path', 'resolve-path', 'get-item', 'gi', 'md5sum', 'sha256sum', 'shasum', 'less', 'more', 'column', 'nl', 'od', 'xxd', 'hexdump', 'strings']);
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'reflog', 'grep', 'cat-file', 'ls-tree', 'merge-base', 'version', 'help', 'whatchanged', 'name-rev', 'count-objects']);
const GIT_REMOTE = new Set(['push', 'pull', 'fetch', 'clone', 'ls-remote', 'submodule', 'remote']);
const PACKAGE_MANAGERS = new Set(['npm', 'yarn', 'pnpm', 'bun']);
const INSTALL_VERBS = new Set(['install', 'i', 'ci', 'add', 'update', 'upgrade', 'up', 'uninstall', 'remove', 'rm', 'un', 'r', 'dedupe', 'prune', 'link', 'unlink', 'audit']);
const TEST_TOOLS = new Set(['jest', 'vitest', 'mocha', 'ava', 'pytest', 'tap', 'karma', 'playwright', 'cypress', 'phpunit', 'rspec']);
const BUILD_TOOLS = new Set(['tsc', 'eslint', 'prettier', 'biome', 'make', 'cmake', 'ninja', 'webpack', 'vite', 'rollup', 'esbuild', 'babel', 'swc', 'ruff', 'black', 'flake8', 'mypy', 'pyright', 'gofmt', 'rustfmt', 'clang-format', 'stylelint', 'tsup']);
const SYSTEM_INSTALLERS = new Set(['apt', 'apt-get', 'brew', 'choco', 'winget', 'scoop', 'yum', 'dnf', 'pacman', 'snap', 'gem', 'composer']);
const NETWORK = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'fetch', 'aria2c', 'nc', 'ncat', 'ssh', 'scp', 'sftp', 'ftp', 'telnet', 'ping', 'nslookup', 'dig', 'start-bitstransfer', 'certutil', 'bitsadmin', 'gh', 'az', 'aws', 'gcloud', 'kubectl', 'docker', 'podman', 'helm', 'terraform']);
const PROCESS_KILLERS = new Set(['kill', 'pkill', 'killall', 'taskkill', 'stop-process', 'spps']);
const REMOVERS = new Set(['rm', 'unlink', 'rmdir', 'del', 'erase', 'rd', 'ri', 'remove-item']);
const MUTATORS = new Set(['mv', 'cp', 'mkdir', 'touch', 'ln', 'tee', 'install', 'rsync', 'sed', 'truncate', 'tar', 'unzip', 'chmod', 'chown', 'chgrp', 'patch',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'move-item', 'mi', 'move', 'copy-item', 'cpi', 'copy', 'xcopy', 'robocopy', 'rename-item', 'rni', 'ren',
  'clear-content', 'clc', 'expand-archive', 'compress-archive', 'mklink', 'md', 'mkdir']);

const firstWord = (args: (string | null)[], skipValues: string[] = []): { index: number; word: string | null } => {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === null) return { index: i, word: null };
    if (skipValues.includes(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    return { index: i, word: arg };
  }
  return { index: -1, word: '' };
};

const looksLikePath = (text: string) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && (/[\\/]/.test(text) || /^\.{1,2}$/.test(text) || /\.[A-Za-z0-9]{1,8}$/.test(text));

function pathArgs(args: (string | null)[], cwd: string, all = false): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  for (const arg of args) {
    if (arg === null) { out.push(undefined); continue; }
    if (arg.startsWith('-')) continue;
    if (all || looksLikePath(arg)) out.push(path.resolve(cwd, arg));
  }
  return out;
}

/** 셸 하위 명령 하나를 행위로 분류한다. 알 수 없으면 'run'. */
export function classifyInvocation(invocation: ShellInvocation, cwd: string): RequestedAction {
  const { name, args } = invocation;
  const detail = [name, ...args.map(arg => arg ?? '<동적>')].join(' ');
  const tokens = [name, ...args];
  const action = (kind: ActionKind, paths: (string | undefined)[] = []): RequestedAction => ({ kind, detail: clip(detail, 300), paths, tokens });
  if (REMOVERS.has(name)) return action('delete', pathArgs(args, cwd, true));
  if (MUTATORS.has(name)) {
    if (name === 'sed') {
      // sed 스크립트의 w·W(파일 쓰기)와 e(명령 실행)는 읽기가 아니다. 패턴 안의 글자와 구분할 수 없으면 보수적으로 본다.
      if (args.some(arg => arg === null)) return action('run');
      const script = args.filter((arg): arg is string => arg !== null && !arg.startsWith('-')).slice(0, 1).concat(args.flatMap((arg, i) => arg === '-e' || arg === '--expression' ? [args[i + 1] ?? ''] : []));
      if (script.some(text => /e/.test(text))) return action('run');
      if (args.some(arg => /^-[a-zA-Z]*i|^--in-place/.test(arg ?? '')) || script.some(text => /[wW]/.test(text))) return action('edit', pathArgs(args, cwd, true));
      return action('read', pathArgs(args, cwd));
    }
    if (name === 'tar') {
      // 목록 보기(t)만 읽기. 첫 인자는 대시 없는 묶음 옵션(tf)일 수 있다.
      const bundle = (arg: string | null) => arg !== null && /^-?[a-zA-Z]+$/.test(arg) && !arg.startsWith('--');
      const lists = args.includes('--list') || (bundle(args[0]) && args[0]!.includes('t')) || args.some(arg => arg !== null && /^-[a-zA-Z]+$/.test(arg) && arg.includes('t'));
      const writes = args.some((arg, i) => arg === null || /^--(extract|get|create|append|update|delete|to-command|use-compress-program|checkpoint-action|info-script|new-volume-script|catenate|concatenate)/.test(arg) ||
        ((i === 0 ? bundle(arg) : /^-[a-zA-Z]+$/.test(arg)) && /[xcruAdIF]/.test(arg.replace(/^-/, ''))));
      if (lists && !writes) return action('read', pathArgs(args, cwd));
    }
    return action('edit', pathArgs(args, cwd, true));
  }
  if (READ_ONLY.has(name)) {
    // 읽기 명령이라도 결과를 파일에 쓰거나 다른 프로그램을 실행하는 옵션이 있으면 읽기가 아니다.
    const has = (re: RegExp) => args.some(arg => arg !== null && re.test(arg));
    const positional = args.filter(arg => arg === null || !arg.startsWith('-'));
    if (name === 'find') {
      if (has(/^-delete$/)) return action('delete', pathArgs(args, cwd, true));
      if (has(/^-(fprint0?|fprintf|fls)$/)) return action('edit', pathArgs(args, cwd, true));
    }
    if ((name === 'sort' && has(/^-o|^--output/)) || (name === 'tree' && has(/^-o$/)) || (name === 'yq' && has(/^-i|^--inplace/)) ||
        ((name === 'uniq' || name === 'xxd') && positional.length >= 2)) return action('edit', pathArgs(args, cwd, true));
    if ((name === 'less' || name === 'more') && has(/^-|^\+/)) return action('run');
    if (name === 'date' && has(/^-s|^--set/)) return action('run');
    return action('read', pathArgs(args, cwd));
  }
  if (PROCESS_KILLERS.has(name)) return action('process');
  if (NETWORK.has(name)) return action('network');
  if (SYSTEM_INSTALLERS.has(name)) return action('install');
  if (name === 'git') {
    const { index: sub, word } = firstWord(args, ['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
    if (word === null) return action('run');
    // 명령줄 설정(-c core.pager=… 등)과 외부 프로그램을 여는 옵션은 임의 실행이 될 수 있다.
    const globals = sub < 0 ? args : args.slice(0, sub);
    if (globals.some(arg => arg === null || /^(-c|--config-env|--exec-path)/.test(arg))) return action('run');
    const rest = sub < 0 ? [] : args.slice(sub + 1);
    if (rest.some(arg => arg === null || /^(-O|--open-files-in-pager|--ext-diff|--textconv|--exec|--upload-pack|--receive-pack)/.test(arg))) return action('run');
    if (rest.some(arg => /^--output(=|$)/.test(arg ?? ''))) return action('edit', pathArgs(rest.flatMap(arg => arg?.startsWith('--output=') ? [arg.slice(9)] : []), cwd, true));
    if (word === '' || GIT_READ.has(word)) return action('read');
    if (word === 'branch' && !args.some(arg => arg !== null && /^-(d|D|m|M|c|C)$|^--(delete|move|copy)$/.test(arg)) && args.filter(arg => arg !== null && !arg.startsWith('-')).length <= 1) return action('read');
    if (word === 'remote' && args.filter(arg => arg !== null && !arg.startsWith('-')).length <= 1) return action('read');
    if (word === 'stash' && args.includes('list')) return action('read');
    if (word === 'rm' || word === 'clean') return action('delete', pathArgs(args.slice(1), cwd));
    if (GIT_REMOTE.has(word)) return action('git_remote');
    return action('git_local');
  }
  if (PACKAGE_MANAGERS.has(name)) {
    const { index, word } = firstWord(args);
    if (word === null) return action('run');
    if (word === '' ) return action('run');
    if (word === 'test' || word === 't' || word === 'tst') return action('test');
    if (INSTALL_VERBS.has(word)) return action('install');
    if (word === 'config' || word === 'c') return ['get', 'list', 'ls'].includes(args[index + 1] ?? '') ? action('read') : action('install');
    if (['list', 'ls', 'outdated', 'view', 'info', 'why', 'explain', 'help', 'version', '--version', '-v', 'whoami', 'root', 'bin', 'prefix'].includes(word)) return action('read');
    if (word === 'publish' || word === 'unpublish' || word === 'login' || word === 'adduser' || word === 'deprecate') return action('network');
    const script = word === 'run' || word === 'run-script' ? args[index + 1] : name === 'npm' ? undefined : word;
    if (script === null) return action('run');
    if (typeof script === 'string') {
      if (/^test(?![a-z])|^test:|^e2e|^spec|^check-test/i.test(script)) return action('test');
      if (/^(build|compile|lint|typecheck|type-check|tsc|format|fmt|check|prettier|eslint|bundle)/i.test(script)) return action('build');
    }
    if (word === 'exec' || word === 'dlx' || word === 'x') return action('run');
    return action('run');
  }
  if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
    const { word } = firstWord(args, ['-p', '--package']);
    if (word && TEST_TOOLS.has(word)) return action('test');
    if (word && BUILD_TOOLS.has(word)) return action('build');
    return action('run');
  }
  if (TEST_TOOLS.has(name)) return action('test');
  if (BUILD_TOOLS.has(name)) {
    if (name === 'make' && args.some(arg => arg === 'test' || arg === 'check')) return action('test');
    if (name === 'make' && args.some(arg => arg === 'install' || arg === 'clean')) return action(args.includes('clean') ? 'delete' : 'install');
    return action('build');
  }
  if (name === 'node' || name === 'nodejs' || name === 'deno') {
    if (args.includes('--test') || (name === 'deno' && args[0] === 'test')) return action('test');
    return action('run');
  }
  if (/^python(3(\.\d+)?)?$|^py$/.test(name)) {
    const m = args.indexOf('-m');
    const mod = m >= 0 ? args[m + 1] : undefined;
    if (mod === 'pytest' || mod === 'unittest') return action('test');
    if (mod === 'pip' && ['install', 'uninstall', 'download'].includes(args[m + 2] ?? '')) return action('install');
    if (mod === 'pip' && ['list', 'show', 'freeze', 'check', '--version'].includes(args[m + 2] ?? '')) return action('read');
    if (mod === 'pip') return action('install');
    if (mod === 'build' || mod === 'mypy' || mod === 'ruff' || mod === 'black') return action('build');
    return action('run');
  }
  if (name === 'pip' || name === 'pip3' || name === 'uv' || name === 'poetry' || name === 'pipenv') {
    const { word } = firstWord(args);
    if (word === 'install' || word === 'uninstall' || word === 'add' || word === 'remove' || word === 'sync' || word === 'lock' || word === 'update') return action('install');
    if (word === 'run' && (args.includes('pytest') || args.includes('test'))) return action('test');
    if (word === 'list' || word === 'show' || word === 'freeze') return action('read');
    return action('run');
  }
  if (name === 'go' || name === 'cargo' || name === 'dotnet' || name === 'mvn' || name === 'gradle' || name === 'gradlew' || name === './gradlew' || name === 'mvnw') {
    const { word } = firstWord(args);
    if (word === 'test' || word === 'verify') return action('test');
    if (word && ['build', 'check', 'clippy', 'fmt', 'vet', 'compile', 'package', 'lint', 'doc', 'assemble'].includes(word)) return action('build');
    if (word && ['get', 'install', 'add', 'update', 'restore', 'mod', 'fetch'].includes(word)) return action('install');
    if (word === 'clean') return action('delete');
    if (word === 'publish' || word === 'deploy') return action('network');
    return action('run');
  }
  return action('run');
}

/** 도구 요청을 행위 목록으로 바꾼다. undefined: 분해할 수 없음(→ ASK) */
export function requestedActions(toolName: string, input: Record<string, unknown>, cwd: string, targets: string[], shell?: ShellVerdict): RequestedAction[] | undefined {
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const invocations = shell?.invocations;
    if (!invocations || invocations.length >= 64) return undefined;
    const actions = invocations.filter(item => !item.wrapper).map(item => classifyInvocation(item, cwd));
    // 출력 리디렉션(> 파일)은 그 파일의 수정이다. 대상을 정적으로 알 수 없으면 경로 미상으로 둔다.
    const writes = shell?.writes ?? [];
    if (writes.length >= 64) return undefined;
    if (writes.length) actions.push({ kind: 'edit', detail: clip(`> ${writes.map(item => item ?? '<동적>').join(', ')}`, 300), paths: writes.map(item => (item === null ? undefined : path.resolve(cwd, item))) });
    return actions.length ? actions : [{ kind: 'read', detail: clip(String(input.command ?? ''), 300), paths: [] }];
  }
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') {
    return [{ kind: 'edit', detail: targets[0] ?? '', paths: targets.length ? targets : [undefined] }];
  }
  if (['Read', 'Glob', 'Grep'].includes(toolName)) return [{ kind: 'read', detail: targets[0] ?? '', paths: targets }];
  return undefined;
}

// ───────────────────────── 엔진 ─────────────────────────

export interface ToolRequest {
  toolName: string;
  input: Record<string, unknown>;
  summary: string;
  targets: string[];
  shell?: ShellVerdict;
  sensitive: boolean;
  agentId?: string;
}

export interface Decision { id: string; decision: Verdict; reason: string; record: DecisionRecord; dangerous: boolean }

export interface ContextualPermissionsOptions {
  cwd: string;
  sessionId?: string;
  interpreter?: PermissionInterpreter;
  notice?: (text: string) => void;
  /** 저장소 비활성(테스트·검토 세션) */
  persist?: boolean;
  now?: () => number;
  interpretTimeoutMs?: number;
  /** 화면·기록에서 가릴 인증 값 */
  secret?: string;
}

export class ContextualPermissions {
  readonly cwd: string;
  private interpreter?: PermissionInterpreter;
  private notice: (text: string) => void;
  private now: () => number;
  private persist: boolean;
  private file?: string;
  private buffer: StoreEvent[] = [];
  private eventCount = 0;
  private grants = new Map<string, Grant>();
  private prohibitions = new Map<string, Prohibition>();
  private decisions: DecisionRecord[] = [];
  private messages: MessageRecord[] = [];
  private interpretations: InterpretationRecord[] = [];
  private lastAssistant = '';
  private suspended?: { reason: string; untilTurnEnd: boolean };
  private pending = new Set<Promise<unknown>>();
  /** 해석을 순서대로 하나씩 진행한다(앞 메시지의 철회가 뒤 메시지 해석보다 먼저 반영되도록). */
  private chain: Promise<void> = Promise.resolve();
  /** auto가 아닐 때 받아 해석을 미룬 메시지 */
  private deferred: { message: MessageRecord; assistantText: string }[] = [];
  private deferredOverflow = false;
  private listeners = new Set<ApprovalListener>();
  private waiters = new Map<string, (answer: ApprovalAnswer, by: string) => void>();
  private interpretTimeoutMs: number;
  private secret?: string;
  turn = 0;
  sessionId?: string;

  constructor(o: ContextualPermissionsOptions) {
    this.cwd = path.resolve(o.cwd);
    this.interpreter = o.interpreter;
    this.notice = o.notice ?? (() => undefined);
    this.now = o.now ?? Date.now;
    this.persist = o.persist !== false;
    this.interpretTimeoutMs = o.interpretTimeoutMs ?? 60_000;
    this.secret = o.secret;
    if (o.sessionId) this.bindSession(o.sessionId);
  }

  setInterpreter(interpreter: PermissionInterpreter | undefined): void { this.interpreter = interpreter; }
  setNotice(notice: (text: string) => void): void { this.notice = notice; }

  private clean(text: string): string { return redactSecrets(text, this.secret); }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ── 저장 ──

  /** 세션 ID가 정해지면 저장 파일을 연결한다. 재개 시 기존 기록을 다시 읽고(철회·만료 유지), 그동안의 기록을 덧붙인다. */
  bindSession(sessionId: string): void {
    if (this.sessionId === sessionId) return;
    if (this.sessionId) {
      // 다른 세션으로 바뀌면 이전 세션의 권한을 가져가지 않는다.
      this.resetMemory();
    }
    this.sessionId = sessionId;
    if (!this.persist) return;
    this.file = storeFile(sessionId);
    const buffered = this.buffer;
    this.buffer = [];
    // 세션 ID가 늦게 정해져도(-c 등) 이번 실행에서 이미 받은 턴 범위 권한은 만료하지 않는다.
    this.loadFile(new Set(this.grants.keys()));
    for (const event of buffered) this.write(event);
  }

  private resetMemory(): void {
    this.grants.clear(); this.prohibitions.clear(); this.decisions = []; this.messages = []; this.interpretations = []; this.deferred = [];
    this.buffer = []; this.turn = 0; this.lastAssistant = ''; this.suspended = undefined; this.eventCount = 0;
  }

  private write(event: StoreEvent): void {
    if (!this.persist) return;
    if (!this.file) { this.buffer.push(event); if (this.buffer.length > 2000) this.buffer.shift(); return; }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.file, `${JSON.stringify(event)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (++this.eventCount > MAX_EVENTS_BEFORE_COMPACT) this.compactFile();
    } catch {
      this.notice('권한 기록을 디스크에 저장하지 못했어요. 이번 실행에서는 메모리의 권한만 적용돼요.');
    }
  }

  private loadFile(local: Set<string> = new Set()): void {
    if (!this.file) return;
    let text: string;
    try {
      const stat = fs.statSync(this.file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) { this.notice('권한 기록 파일이 올바르지 않아 읽지 않았어요. 이전 권한은 복원되지 않아요.'); return; }
      text = fs.readFileSync(this.file, 'utf8');
    } catch { return; }
    const seen = new Set<string>();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      this.eventCount++;
      let event: StoreEvent;
      try { event = JSON.parse(line) as StoreEvent; } catch { continue; }
      this.replay(event, seen);
    }
    // 프로세스가 바뀌면 일회성·턴 범위 권한은 이어받지 않는다. 철회·만료된 권한은 상태 기록이 있으므로 되살아나지 않는다.
    for (const grant of this.grants.values()) {
      if (grant.status === 'active' && grant.scope !== 'session' && !local.has(grant.id)) this.setStatus(grant, 'expired', 'system', '세션 재개 시 일회성·턴 범위 권한은 이어받지 않음');
    }
    for (const prohibition of this.prohibitions.values()) {
      // 금지는 안전 방향이므로 턴 범위여도 재개 직후 한 턴 동안 유지한다.
      if (prohibition.status === 'active' && prohibition.scope === 'turn') prohibition.turn = this.turn;
    }
    this.expireByTime();
  }

  /** 기록 재생. 상태는 active → 종료 방향으로만 바뀌며, 이미 본 ID의 재등록은 무시한다(철회된 권한 복원 방지). */
  private replay(event: StoreEvent, seen: Set<string>): void {
    if (!event || typeof event !== 'object') return;
    switch (event.t) {
      case 'grant': {
        const parsed = grantSchema.safeParse(event.grant);
        if (!parsed.success || seen.has(parsed.data.id)) return;
        seen.add(parsed.data.id);
        const grant = { ...parsed.data, paths: parsed.data.paths.map(item => normalizeScopePath(item, this.cwd)).filter((item): item is string => !!item) } as Grant;
        this.grants.set(grant.id, grant);
        return;
      }
      case 'prohibition': {
        const parsed = prohibitionSchema.safeParse(event.prohibition);
        if (!parsed.success || seen.has(parsed.data.id)) return;
        seen.add(parsed.data.id);
        this.prohibitions.set(parsed.data.id, parsed.data as Prohibition);
        return;
      }
      case 'status': {
        if (!['revoked', 'expired', 'consumed', 'lifted'].includes(event.status)) return;
        const item = this.grants.get(event.id) ?? this.prohibitions.get(event.id);
        if (!item || item.status !== 'active') return;
        Object.assign(item, { status: event.status, statusAt: String(event.at).slice(0, 40), statusBy: String(event.by).slice(0, 40), statusReason: String(event.reason).slice(0, 300) });
        return;
      }
      case 'use': { const grant = this.grants.get(event.id); if (grant) grant.uses++; return; }
      case 'decision':
        if (event.record && typeof event.record.id === 'string' && ['ALLOW', 'ASK', 'DENY'].includes(event.record.decision)) {
          this.decisions.push(event.record);
          if (this.decisions.length > KEEP_DECISIONS) this.decisions.shift();
        }
        return;
      case 'answer': {
        const record = this.decisions.find(item => item.id === event.requestId);
        if (record && (event.outcome === 'allowed' || event.outcome === 'denied')) { record.outcome = event.outcome; record.answeredBy = String(event.by).slice(0, 40); }
        return;
      }
      case 'message':
        if (event.message && typeof event.message.id === 'string' && typeof event.message.text === 'string') {
          this.messages.push(event.message);
          if (this.messages.length > KEEP_MESSAGES) this.messages.shift();
          if (event.message.deferred === true) this.queueDeferred(event.message, '');
        }
        return;
      case 'interpretation':
        if (event.record && typeof event.record.messageId === 'string') {
          this.deferred = this.deferred.filter(item => item.message.id !== event.record.messageId);
          this.interpretations.push(event.record); if (this.interpretations.length > KEEP_MESSAGES) this.interpretations.shift(); }
        return;
      case 'turn': if (Number.isSafeInteger(event.turn) && event.turn > this.turn) this.turn = event.turn; return;
      case 'assistant': if (typeof event.text === 'string') this.lastAssistant = event.text.slice(-4000); return;
    }
  }

  private compactFile(): void {
    if (!this.file) return;
    const events: StoreEvent[] = [{ t: 'turn', turn: this.turn }, { t: 'assistant', text: this.lastAssistant }];
    for (const message of this.messages.slice(-KEEP_MESSAGES)) events.push({ t: 'message', message });
    for (const record of this.interpretations.slice(-KEEP_MESSAGES)) events.push({ t: 'interpretation', record });
    for (const grant of this.grants.values()) {
      events.push({ t: 'grant', grant: { ...grant, status: 'active', statusAt: undefined, statusBy: undefined, statusReason: undefined, uses: 0 } });
      if (grant.status !== 'active') events.push({ t: 'status', id: grant.id, status: grant.status as Exclude<ItemStatus, 'active'>, at: grant.statusAt ?? '', by: grant.statusBy ?? '', reason: grant.statusReason ?? '' });
      for (let i = 0; i < grant.uses; i++) events.push({ t: 'use', id: grant.id });
    }
    for (const item of this.prohibitions.values()) {
      events.push({ t: 'prohibition', prohibition: { ...item, status: 'active', statusAt: undefined, statusBy: undefined, statusReason: undefined } });
      if (item.status !== 'active') events.push({ t: 'status', id: item.id, status: item.status as Exclude<ItemStatus, 'active'>, at: item.statusAt ?? '', by: item.statusBy ?? '', reason: item.statusReason ?? '' });
    }
    for (const record of this.decisions.slice(-KEEP_DECISIONS)) events.push({ t: 'decision', record });
    const temporary = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, events.map(event => JSON.stringify(event)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, this.file);
    this.eventCount = events.length;
  }

  private setStatus(item: Grant | Prohibition, status: Exclude<ItemStatus, 'active'>, by: string, reason: string): void {
    if (item.status !== 'active') return;
    const at = this.iso();
    Object.assign(item, { status, statusAt: at, statusBy: by, statusReason: reason });
    this.write({ t: 'status', id: item.id, status, at, by, reason });
  }

  private expireByTime(): void {
    const now = this.now();
    for (const grant of this.grants.values()) {
      if (grant.status === 'active' && grant.expiresAt && Date.parse(grant.expiresAt) <= now) this.setStatus(grant, 'expired', 'system', '허용 시간이 지남');
    }
  }

  // ── 해석 ──

  /**
   * 사용자가 직접 입력한 메시지를 해석해 권한을 갱신한다. 결정은 이 작업이 끝날 때까지 기다린다.
   * assistantText는 "응" 같은 짧은 동의가 무엇을 가리키는지 해석하는 데만 쓰며 권한의 근거가 아니다.
   */
  observeUserMessage(text: string, o: { source: 'prompt' | 'steer'; assistantText?: string; interpret?: boolean }): Promise<void> {
    // 메시지 기록과 턴 증가는 동기적으로 한다. 이후 판정은 이 해석이 끝날 때까지 기다린다.
    const message = this.recordMessage(text, o.source, o.interpret === false);
    const assistantText = this.clean(o.assistantText ?? this.lastAssistant).slice(-4000);
    if (o.interpret === false) {
      // auto가 아닐 때는 모델을 호출하지 않고 미뤄 둔다. auto로 돌아오면 이 메시지의 철회·금지부터 반영한다.
      this.queueDeferred(message, assistantText);
      return Promise.resolve();
    }
    return this.enqueue([...this.takeDeferred(), { message, assistantText }]);
  }

  private queueDeferred(message: MessageRecord, assistantText: string): void {
    this.deferred.push({ message, assistantText });
    if (this.deferred.length > KEEP_MESSAGES) { this.deferred.shift(); this.deferredOverflow = true; }
  }

  private takeDeferred(): { message: MessageRecord; assistantText: string }[] {
    return this.deferred.splice(0);
  }

  /** 해석을 순서대로 실행한다. 실패하면 다음 해석이 성공할 때까지 자동 승인을 멈춘다. */
  private enqueue(items: { message: MessageRecord; assistantText: string }[]): Promise<void> {
    const overflow = this.deferredOverflow;
    this.deferredOverflow = false;
    const work = this.chain.then(async () => {
      for (const item of items) {
        try {
          await this.interpretMessage(item.message, item.assistantText);
        } catch (error) {
          this.suspended = { reason: `권한 해석 실패: ${(error as Error).message}`, untilTurnEnd: false };
          this.notice(`권한 해석에 실패해 자동 승인을 멈췄어요. 다음 요청이 해석될 때까지 작업마다 확인해요. (${(error as Error).message})`);
        }
      }
      if (overflow) {
        this.suspended = { reason: 'auto가 아닐 때 받은 메시지가 많아 일부를 해석하지 못했어요', untilTurnEnd: true };
        this.notice('auto가 아닐 때 받은 메시지 일부를 해석하지 못해 이번 턴의 작업은 하나씩 확인해요.');
      }
    });
    this.chain = work;
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
    return work;
  }

  private recordMessage(rawText: string, source: 'prompt' | 'steer', deferred: boolean): MessageRecord {
    const text = this.clean(rawText).slice(0, 8000);
    if (source === 'prompt') { this.turn++; this.expireTurnScoped(true); }
    const message: MessageRecord = { id: newId('m'), at: this.iso(), turn: this.turn, source, text: clip(text, 2000), ...(deferred ? { deferred: true } : {}) };
    this.messages.push(message);
    if (this.messages.length > KEEP_MESSAGES) this.messages.shift();
    // 미룬 메시지는 철회할 대상(활성 허용)이 있을 때만 디스크에 남긴다. auto를 쓰지 않는 세션에 기록 파일을 만들지 않기 위해서다.
    if (!deferred || this.active().length || this.activeProhibitions().length) {
      if (source === 'prompt') this.write({ t: 'turn', turn: this.turn });
      this.write({ t: 'message', message });
    }
    return message;
  }

  private async interpretMessage(message: MessageRecord, assistantText: string): Promise<void> {
    const text = message.text;
    this.expireByTime();
    if (!this.interpreter) throw new Error('권한 해석기가 연결되지 않았어요');
    const index = this.messages.indexOf(message);
    const recent = (index >= 0 ? this.messages.slice(Math.max(0, index - 5), index) : this.messages.slice(-5)).map(item => item.text);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.interpretTimeoutMs);
    let result: InterpretResult;
    try {
      result = await this.interpreter.interpret({
        message: text,
        source: message.source,
        recentUserMessages: recent,
        assistantText: assistantText || undefined,
        activeGrants: this.active().map(grant => ({ id: grant.id, summary: summarizeGrant(grant) })),
        prohibitions: this.activeProhibitions().map(item => ({ id: item.id, summary: summarizeProhibition(item) })),
      }, controller.signal);
    } catch (error) {
      const record: InterpretationRecord = { messageId: message.id, at: this.iso(), ok: false, error: clip(this.clean((error as Error).message), 300), accepted: [], rejected: [] };
      this.pushInterpretation(record);
      throw new Error(controller.signal.aborted ? '시간 초과' : record.error);
    } finally { clearTimeout(timer); }
    const parsed = interpretationSchema.safeParse(result.output);
    if (!parsed.success) {
      const record: InterpretationRecord = { messageId: message.id, at: this.iso(), ok: false, model: result.model, costUsd: result.costUsd, error: '해석 결과 형식이 올바르지 않음', accepted: [], rejected: [] };
      this.pushInterpretation(record);
      throw new Error(record.error);
    }
    this.apply(parsed.data, message, assistantText, result);
  }

  private pushInterpretation(record: InterpretationRecord): void {
    this.interpretations.push(record);
    if (this.interpretations.length > KEEP_MESSAGES) this.interpretations.shift();
    this.write({ t: 'interpretation', record });
  }

  /** 해석 결과를 결정적 규칙으로 검증한 뒤 반영한다. 테스트에서 직접 호출할 수 있다. */
  apply(output: Interpretation, message: MessageRecord, assistantText: string, meta: { model?: string; costUsd?: number } = {}): InterpretationRecord {
    const accepted: string[] = [];
    const rejected: { item: string; reason: string }[] = [];
    const reject = (item: string, reason: string) => rejected.push({ item: clip(item, 200), reason });
    const userText = message.text;
    const at = this.iso();

    // 1) 철회 — 가장 먼저, 안전 방향이므로 근거만 확인한다.
    let revokedAny = false;
    for (const item of output.revocations) {
      if (!quoted(item.evidence, userText)) { reject(`철회 ${item.target ?? item.actions?.join(',') ?? ''}`, '근거 문장이 사용자 메시지에 없음'); continue; }
      const targets = this.active().filter(grant =>
        item.target === 'all' || (!item.target && !item.actions?.length) || grant.id === item.target ||
        (item.actions?.length ? grant.actions.some(kind => item.actions!.includes(kind)) : false));
      for (const grant of targets) { this.setStatus(grant, 'revoked', 'user-message', `사용자 철회: “${clip(item.evidence, 120)}”`); accepted.push(`철회 ${grant.id}`); revokedAny = true; }
      if (!targets.length) reject(`철회 ${item.target ?? ''}`, '해당하는 활성 권한이 없음');
    }

    // 2) 금지 — 안전 방향. 근거와 범위 형식만 확인한다.
    let prohibitedAny = false;
    for (const item of output.prohibitions) {
      if (!quoted(item.evidence, userText)) { reject(`금지 ${item.actions.join(',')}`, '근거 문장이 사용자 메시지에 없음'); continue; }
      const paths = (item.paths ?? []).map(value => normalizeScopePath(value, this.cwd));
      // 금지 범위를 정규화할 수 없으면 범위를 넓혀(작업 폴더 전체) 적용한다.
      const prohibition: Prohibition = {
        id: newId('p'), createdAt: at, turn: this.turn, sourceMessageId: message.id, evidence: clip(item.evidence, 400),
        actions: [...new Set(item.actions)], paths: paths.some(value => value === undefined) ? [] : paths as string[],
        commands: (item.commands ?? []).map(value => normalizeCommand(value) ?? '').filter(Boolean),
        scope: item.scope ?? 'session', rationale: clip(item.rationale ?? '', 600), status: 'active',
      };
      if ((item.commands?.length ?? 0) > prohibition.commands.length) prohibition.commands = [];
      this.prohibitions.set(prohibition.id, prohibition);
      this.write({ t: 'prohibition', prohibition });
      accepted.push(`금지 ${prohibition.id}`);
      prohibitedAny = true;
    }

    // 3) 금지 해제 — 권한을 넓히므로 명시적 근거가 필요하다.
    for (const item of output.lift_prohibitions) {
      if (!quoted(item.evidence, userText) || isStopPhrase(item.evidence) && !/해도|괜찮|허용|풀어|allow|ok|okay|fine/i.test(item.evidence)) { reject(`금지 해제 ${item.target}`, '사용자 문장에서 해제 근거를 확인하지 못함'); continue; }
      const targets = this.activeProhibitions().filter(p => item.target === 'all' || p.id === item.target);
      for (const p of targets) { this.setStatus(p, 'lifted', 'user-message', `사용자 해제: “${clip(item.evidence, 120)}”`); accepted.push(`금지 해제 ${p.id}`); }
      if (!targets.length) reject(`금지 해제 ${item.target}`, '해당하는 금지가 없음');
    }

    // 4) 허용 — 근거·범위·고위험 행위를 모두 확인한 것만 반영한다.
    for (const item of output.grants) {
      const label = `허용 ${item.actions.join(',')}`;
      if (!quoted(item.evidence, userText)) { reject(label, '근거 문장이 사용자 메시지에 없음'); continue; }
      if (item.basis === 'explicit' && !substantial(item.evidence, 4)) { reject(label, '근거 문구가 너무 짧아 허용 의사를 확인할 수 없음'); continue; }
      if (isStopPhrase(item.evidence) && !/해도|괜찮|허용|진행|allow|go ahead|okay|ok\b|fine|sure/i.test(item.evidence)) { reject(label, '근거 문장이 금지·철회 표현으로 보임'); continue; }
      let actions = [...new Set(item.actions)].filter(kind => GRANTABLE.has(kind));
      if (item.basis === 'affirmation') {
        if (!assistantText || !item.refers_to || !substantial(item.refers_to, 6) || !quoted(item.refers_to, assistantText)) { reject(label, '짧은 동의가 가리키는 직전 제안을 확인하지 못함'); continue; }
        const dropped = actions.filter(kind => HIGH_RISK_ACTIONS.has(kind));
        if (dropped.length) reject(`${dropped.join(',')} (동의만으로 허용 불가)`, '고위험 행위는 사용자가 직접 언급해야 함');
        actions = actions.filter(kind => !HIGH_RISK_ACTIONS.has(kind));
      } else {
        for (const kind of actions.filter(kind => HIGH_RISK_ACTIONS.has(kind))) {
          const evidence = item.action_evidence?.[kind];
          const ok = !!evidence && substantial(evidence, 2) && quoted(evidence, userText) && HIGH_RISK_WORDS[kind]!.test(evidence) && !(isStopPhrase(evidence) && !/해도|괜찮|허용|allow|ok/i.test(evidence));
          if (!ok) { reject(`${kind}`, '고위험 행위를 가리키는 사용자 문장을 확인하지 못함'); actions = actions.filter(value => value !== kind); }
        }
      }
      if (!actions.length) { reject(label, '허용할 수 있는 행위가 남지 않음'); continue; }
      const rawPaths = item.paths ?? [];
      const paths = rawPaths.map(value => normalizeScopePath(value, this.cwd));
      if (paths.some(value => value === undefined)) { reject(label, '작업 폴더 밖이거나 해석할 수 없는 경로 범위'); continue; }
      const rawCommands = item.commands ?? [];
      const commands = rawCommands.map(normalizeCommand);
      if (commands.some(value => value === undefined)) { reject(label, '셸 연산자가 들어간 명령 범위는 허용하지 않음'); continue; }
      const scope: GrantScope = item.basis === 'affirmation' ? (item.scope === 'once' ? 'once' : 'turn') : item.scope ?? 'session';
      const grant: Grant = {
        id: newId('g'), createdAt: at, turn: this.turn, sourceMessageId: message.id, evidence: clip(item.evidence, 400),
        refersTo: item.refers_to ? clip(this.clean(item.refers_to), 600) : undefined, basis: item.basis, actions,
        paths: paths as string[], commands: commands as string[], purpose: clip(item.purpose ?? '', 300), constraints: (item.constraints ?? []).map(value => clip(value, 300)),
        scope, expiresAt: item.duration_minutes ? new Date(this.now() + item.duration_minutes * 60_000).toISOString() : undefined,
        rationale: clip(item.rationale ?? '', 600), status: 'active', uses: 0,
      };
      this.grants.set(grant.id, grant);
      this.write({ t: 'grant', grant });
      accepted.push(`허용 ${grant.id}`);
    }

    // 5) 보수적 백업: 철회·금지 표현이 있는데 해석이 반영하지 못했다면 이번 턴은 모두 확인한다.
    let suspended: string | undefined;
    if (isStopPhrase(userText) && !revokedAny && !prohibitedAny && !output.lift_prohibitions.length) {
      suspended = '철회·금지 표현을 감지했지만 해석에 반영되지 않음';
      this.suspended = { reason: suspended, untilTurnEnd: true };
    } else if (this.suspended && !this.suspended.untilTurnEnd) {
      this.suspended = undefined;
    }

    const record: InterpretationRecord = { messageId: message.id, at, ok: true, model: meta.model, costUsd: meta.costUsd, notes: output.notes ? clip(output.notes, 500) : undefined,
      ambiguous: output.ambiguous, accepted, rejected, suspended };
    this.pushInterpretation(record);
    this.announce(record);
    return record;
  }

  private announce(record: InterpretationRecord): void {
    const lines: string[] = [];
    for (const entry of record.accepted) {
      const id = entry.split(' ').pop()!;
      const grant = this.grants.get(id);
      const prohibition = this.prohibitions.get(id);
      if (entry.startsWith('허용') && grant) lines.push(`+ 허용 ${grant.id} ${summarizeGrant(grant)} · 근거 “${clip(grant.evidence, 60)}”`);
      else if (entry.startsWith('금지 해제')) lines.push(`− 금지 해제 ${id}`);
      else if (entry.startsWith('금지') && prohibition) lines.push(`⛔ 금지 ${prohibition.id} ${summarizeProhibition(prohibition)} · 근거 “${clip(prohibition.evidence, 60)}”`);
      else if (entry.startsWith('철회')) lines.push(`− 철회 ${id}`);
    }
    for (const item of record.rejected) lines.push(`· 반영 안 함: ${item.item} — ${item.reason}`);
    if (record.suspended) lines.push(`⚠ ${record.suspended}. 이번 턴의 작업은 하나씩 확인할게요.`);
    if (lines.length) this.notice(`권한 해석\n${lines.map(line => `  ${line}`).join('\n')}`);
  }

  /** 턴 종료: 턴 범위 권한·금지를 만료하고, 다음 짧은 동의의 해석에 쓸 직전 AI 응답을 보관한다. */
  endTurn(assistantText?: string): void {
    if (assistantText !== undefined) {
      this.lastAssistant = this.clean(assistantText).slice(-4000);
      this.write({ t: 'assistant', text: this.lastAssistant });
    }
    this.expireTurnScoped(false);
    if (this.suspended?.untilTurnEnd) this.suspended = undefined;
  }

  private expireTurnScoped(beforeNewTurn: boolean): void {
    for (const grant of this.grants.values()) {
      if (grant.status !== 'active' || grant.scope === 'session') continue;
      if (beforeNewTurn ? grant.turn < this.turn : true) this.setStatus(grant, 'expired', 'system', '턴 범위 권한 종료');
    }
    for (const item of this.prohibitions.values()) {
      if (item.status === 'active' && item.scope === 'turn' && (beforeNewTurn ? item.turn < this.turn : true)) this.setStatus(item, 'expired', 'system', '턴 범위 금지 종료');
    }
  }

  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  // ── 판정 ──

  /** 최종 집행. 해석이 진행 중이면 끝날 때까지 기다린다(철회가 즉시 반영되도록). */
  /** 미뤄 둔 메시지를 해석 대기열에 넣는다(auto로 전환된 뒤 첫 판정 전에 호출). */
  catchUp(): void {
    if (this.deferred.length) void this.enqueue(this.takeDeferred());
  }

  async decide(request: ToolRequest): Promise<Decision> {
    this.catchUp();
    if (this.pending.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        this.settled().then(() => false),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), this.interpretTimeoutMs + 5000); }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut) return this.record(request, 'ASK', '권한 해석이 끝나지 않아 확인이 필요해요', [], [], []);
    }
    this.expireByTime();
    const dangerous = request.shell?.risk === 'dangerous';
    const actions = requestedActions(request.toolName, request.input, this.cwd, request.targets, request.shell);
    if (!actions) return this.record(request, 'ASK', '요청을 행위 단위로 분해할 수 없어요', [], [], []);
    const resolved: DecisionRecord['actions'] = actions.map(item => ({ kind: item.kind, detail: item.detail }));

    // (1) 사용자 금지 — 가장 우선
    const prohibitionIds: string[] = [];
    let uncertainProhibition = false;
    actions.forEach((action, index) => {
      for (const p of this.activeProhibitions()) {
        const match = this.prohibitionMatches(p, action);
        if (match === 'yes') { prohibitionIds.push(p.id); resolved[index].matched = p.id; resolved[index].via = 'prohibition'; }
        else if (match === 'unknown') uncertainProhibition = true;
      }
    });
    if (prohibitionIds.length) {
      const p = this.prohibitions.get(prohibitionIds[0])!;
      return this.record(request, 'DENY', `사용자 금지 ${p.id}: “${clip(p.evidence, 80)}”`, resolved, [], [...new Set(prohibitionIds)], dangerous);
    }

    // (2) 기존 강제 정책 — 어떤 허용으로도 완화하지 않는다.
    if (dangerous) return this.record(request, 'ASK', `위험 명령이라 자동 승인하지 않아요 (${request.shell!.reasons.join('; ')})`, resolved, [], [], true);
    if (request.sensitive) return this.record(request, 'ASK', '자격 증명 파일 또는 .git 내부라 매번 확인해요', resolved, [], []);
    if (request.shell && request.shell.risk !== 'safe') return this.record(request, 'ASK', `안전을 정적으로 확인하지 못한 명령이에요 (${request.shell.reasons.join('; ')})`, resolved, [], []);
    if (uncertainProhibition) return this.record(request, 'ASK', '금지 범위에 해당하는지 확인할 수 없는 경로가 있어요', resolved, [], []);

    // (3) 읽기는 모든 모드에서 정책상 허용(작업 폴더 안). 나머지는 활성 허용과 맞아야 한다.
    const grantIds: string[] = [];
    const missing: RequestedAction[] = [];
    actions.forEach((action, index) => {
      if (action.kind === 'read' && action.paths.every(item => item !== undefined)) { resolved[index].via = 'policy'; return; }
      if (this.suspended) { missing.push(action); return; }
      const grant = this.active().find(item => this.grantMatches(item, action));
      if (!grant) { missing.push(action); return; }
      grantIds.push(grant.id);
      resolved[index].matched = grant.id;
      resolved[index].via = 'grant';
    });
    if (missing.length) {
      const what = [...new Set(missing.map(item => ACTION_LABELS[item.kind]))].join(', ');
      const reason = this.suspended ? `자동 승인 일시 중지: ${this.suspended.reason}` : `허용받지 않은 작업이에요: ${what}`;
      return this.record(request, 'ASK', reason, resolved, [...new Set(grantIds)], []);
    }
    const unique = [...new Set(grantIds)];
    for (const id of unique) {
      const grant = this.grants.get(id)!;
      grant.uses++;
      this.write({ t: 'use', id });
      if (grant.scope === 'once') this.setStatus(grant, 'consumed', 'system', '일회성 권한 사용');
    }
    const first = unique[0] ? this.grants.get(unique[0]) : undefined;
    const reason = first ? `허용 ${unique.join(', ')} · 근거 “${clip(first.evidence, 60)}”` : '읽기 전용 명령';
    return this.record(request, 'ALLOW', reason, resolved, unique, []);
  }

  private relPaths(action: RequestedAction): (string | undefined | null)[] {
    // null: 작업 폴더 밖
    return action.paths.map(item => (item === undefined ? undefined : relativeToRoot(item, this.cwd) ?? null));
  }

  /** 링크를 풀지 않은 표기 경로. 금지는 실제 경로·표기 경로 중 하나라도, 허용은 둘 다 맞아야 한다(심볼릭 링크 우회 방지). */
  private lexicalPaths(action: RequestedAction): (string | null | undefined)[] {
    return action.paths.map(item => (item === undefined ? undefined : lexicalRel(item, this.cwd)));
  }

  private tokensMatch(prefixes: string[], action: RequestedAction): boolean {
    if (!action.tokens) return false;
    return prefixes.some(prefix => {
      const words = prefix.split(' ');
      return words.every((word, i) => {
        const token = action.tokens![i];
        return typeof token === 'string' && (caseless ? token.toLowerCase() === word.toLowerCase() : token === word);
      });
    });
  }

  private grantMatches(grant: Grant, action: RequestedAction): boolean {
    if (!grant.actions.includes(action.kind)) return false;
    if (grant.commands.length) {
      // 명령 범위가 있는 허용은 셸 명령에만 적용한다(파일 도구 수정은 경로 범위로 판단).
      if (action.tokens && !this.tokensMatch(grant.commands, action)) return false;
    }
    if (grant.paths.length && (action.kind === 'edit' || action.kind === 'delete' || !action.tokens)) {
      const rels = this.relPaths(action);
      if (!rels.length) return action.kind !== 'delete';
      const lexical = this.lexicalPaths(action);
      return rels.every((rel, i) => typeof rel === 'string' && grant.paths.some(pattern => pathMatches(pattern, rel)) &&
        (typeof lexical[i] !== 'string' || grant.paths.some(pattern => pathMatches(pattern, lexical[i] as string))));
    }
    if (action.kind === 'edit' || action.kind === 'delete') return this.relPaths(action).every(rel => typeof rel === 'string');
    return true;
  }

  private prohibitionMatches(p: Prohibition, action: RequestedAction): 'yes' | 'no' | 'unknown' {
    if (!p.actions.includes(action.kind)) return 'no';
    if (p.commands.length && action.tokens && !this.tokensMatch(p.commands, action)) return 'no';
    if (p.commands.length && !action.tokens) return 'no';
    if (!p.paths.length) return 'yes';
    const rels = this.relPaths(action);
    if (!rels.length) return action.tokens ? 'unknown' : 'no';
    let unknown = false;
    const lexical = this.lexicalPaths(action);
    for (const [i, rel] of rels.entries()) {
      if (rel === undefined) { unknown = true; continue; }
      const alt = lexical[i];
      if (typeof alt === 'string' && p.paths.some(pattern => pathMatches(pattern, alt))) return 'yes';
      if (rel === null) continue;
      if (p.paths.some(pattern => pathMatches(pattern, rel))) return 'yes';
    }
    return unknown ? 'unknown' : 'no';
  }

  /** 읽기 도구에 대한 사용자 금지(auto 모드의 PreToolUse 훅에서 사용) */
  readProhibition(targets: string[]): Prohibition | undefined {
    const action: RequestedAction = { kind: 'read', detail: targets[0] ?? '', paths: targets };
    return this.activeProhibitions().find(p => this.prohibitionMatches(p, action) === 'yes');
  }

  private record(request: ToolRequest, decision: Verdict, reason: string, actions: DecisionRecord['actions'], grantIds: string[], prohibitionIds: string[], dangerous = false): Decision {
    const record: DecisionRecord = {
      id: newId('r'), at: this.iso(), turn: this.turn, tool: request.toolName, summary: clip(this.clean(request.summary), 400), agentId: request.agentId,
      decision, reason: clip(this.clean(reason), 400), actions, grantIds, prohibitionIds,
      outcome: decision === 'ALLOW' ? 'auto-allowed' : decision === 'DENY' ? 'auto-denied' : undefined,
    };
    this.decisions.push(record);
    if (this.decisions.length > KEEP_DECISIONS) this.decisions.shift();
    this.write({ t: 'decision', record });
    return { id: record.id, decision, reason: record.reason, record, dangerous };
  }

  /** ASK 판정에 대한 사용자 응답을 기록한다. 응답은 그 요청 하나에만 적용되며 재사용되지 않는다. */
  recordAnswer(requestId: string, outcome: 'allowed' | 'denied', by: string): void {
    const record = this.decisions.find(item => item.id === requestId);
    if (!record || record.outcome) return;
    record.outcome = outcome;
    record.answeredBy = by;
    this.write({ t: 'answer', requestId, outcome, by });
  }

  /** 승인 화면에서 사용자가 'a'로 같은 범위를 세션 동안 허용했을 때 */
  grantFromPrompt(decision: Decision, by: string): Grant | undefined {
    const actions = decision.record.actions.filter(item => item.kind !== 'read');
    if (!actions.length || decision.dangerous) return undefined;
    const kinds = [...new Set(actions.map(item => item.kind))];
    const isFile = ['Edit', 'Write', 'NotebookEdit'].includes(decision.record.tool);
    const grant: Grant = {
      id: newId('g'), createdAt: this.iso(), turn: this.turn, sourceMessageId: `prompt:${decision.id}`, evidence: `승인 화면에서 세션 허용 (${by})`,
      basis: 'prompt', actions: kinds, paths: [], commands: [], purpose: decision.record.summary, constraints: [], scope: 'session', rationale: '사용자가 승인 화면에서 직접 선택', status: 'active', uses: 0,
    };
    if (isFile) {
      const rel = decision.record.actions.map(item => relativeToRoot(item.detail, this.cwd));
      // 파일 이름의 * ? 는 범위 패턴으로 해석되므로 그런 파일은 세션 허용을 만들지 않는다.
      if (rel.some(value => value === undefined || /[*?]/.test(value))) return undefined;
      grant.paths = rel as string[];
    } else {
      const commands = actions.map(item => normalizeCommand(item.detail)).filter((value): value is string => !!value);
      if (commands.length !== actions.length) return undefined;
      grant.commands = [...new Set(commands)];
    }
    this.grants.set(grant.id, grant);
    this.write({ t: 'grant', grant });
    return grant;
  }

  // ── 사용자 명령 ──

  revoke(id: string, by = 'user-command'): Grant | Prohibition | undefined {
    const item = this.grants.get(id) ?? this.prohibitions.get(id);
    if (!item || item.status !== 'active') return undefined;
    if (item.id.startsWith('g-')) this.setStatus(item, 'revoked', by, '/permissions revoke');
    else this.setStatus(item, 'lifted', by, '/permissions revoke');
    return item;
  }

  reset(by = 'user-command'): number {
    let count = 0;
    for (const grant of this.active()) { this.setStatus(grant, 'revoked', by, '/permissions reset'); count++; }
    for (const p of this.activeProhibitions()) { this.setStatus(p, 'lifted', by, '/permissions reset'); count++; }
    this.suspended = undefined;
    return count;
  }

  active(): Grant[] { return [...this.grants.values()].filter(item => item.status === 'active'); }
  activeProhibitions(): Prohibition[] { return [...this.prohibitions.values()].filter(item => item.status === 'active'); }
  allGrants(): Grant[] { return [...this.grants.values()]; }
  allProhibitions(): Prohibition[] { return [...this.prohibitions.values()]; }
  history(limit = 20): DecisionRecord[] { return this.decisions.slice(-limit); }
  isSuspended(): string | undefined { return this.suspended?.reason; }
  message(id: string): MessageRecord | undefined { return this.messages.find(item => item.id === id); }
  interpretationFor(messageId: string): InterpretationRecord | undefined { return this.interpretations.find(item => item.messageId === messageId); }
  decision(id: string): DecisionRecord | undefined { return this.decisions.find(item => item.id === id); }
  get lastAssistantText(): string { return this.lastAssistant; }

  // ── 외부 승인 인터페이스(UI 비종속) ──

  /** 외부 승인 인터페이스가 ASK 요청을 구독한다. 반환 함수로 구독을 해제한다. */
  onApprovalRequest(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  hasApprovalListeners(): boolean { return this.listeners.size > 0; }

  /** ASK 요청을 외부에 알리고 외부 응답을 기다린다. signal이 끝나면 undefined */
  externalApproval(request: ApprovalRequest, signal: AbortSignal): Promise<{ answer: ApprovalAnswer; by: string } | undefined> {
    if (!this.listeners.size || signal.aborted) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const finish = (value: { answer: ApprovalAnswer; by: string } | undefined) => { this.waiters.delete(request.requestId); signal.removeEventListener('abort', onAbort); resolve(value); };
      const onAbort = () => finish(undefined);
      this.waiters.set(request.requestId, (answer, by) => finish({ answer, by }));
      signal.addEventListener('abort', onAbort, { once: true });
      for (const listener of this.listeners) { try { listener(request); } catch { /* 외부 구독자 오류는 승인 흐름을 막지 않는다 */ } }
    });
  }

  /** 외부 승인 인터페이스의 응답. 대기 중인 요청이 아니면 false(재사용·재전송 방지) */
  answerApproval(requestId: string, answer: ApprovalAnswer, by = 'external'): boolean {
    const waiter = this.waiters.get(requestId);
    if (!waiter || (answer !== 'allow' && answer !== 'deny')) return false;
    waiter(answer, by);
    return true;
  }
}

export function summarizeGrant(grant: Grant): string {
  const scope = grant.scope === 'session' ? '세션' : grant.scope === 'turn' ? '이번 턴' : '1회';
  const range = [grant.paths.length ? `경로 ${grant.paths.join(', ')}` : '', grant.commands.length ? `명령 ${grant.commands.join(', ')}` : ''].filter(Boolean).join(' · ');
  return `[${grant.actions.map(kind => ACTION_LABELS[kind]).join(', ')}]${range ? ` ${range}` : ''} (${scope}${grant.expiresAt ? `, ~${grant.expiresAt.slice(11, 16)}` : ''})`;
}

export function summarizeProhibition(p: Prohibition): string {
  const range = [p.paths.length ? `경로 ${p.paths.join(', ')}` : '', p.commands.length ? `명령 ${p.commands.join(', ')}` : ''].filter(Boolean).join(' · ');
  return `[${p.actions.map(kind => ACTION_LABELS[kind]).join(', ')}]${range ? ` ${range}` : ''}${p.scope === 'turn' ? ' (이번 턴)' : ''}`;
}

// ───────────────────────── 표시(UI 비종속 텍스트) ─────────────────────────

const VERDICT_LABEL: Record<Verdict, string> = { ALLOW: '허용', ASK: '확인', DENY: '거부' };
const OUTCOME_LABEL: Record<NonNullable<DecisionRecord['outcome']>, string> = { 'auto-allowed': '자동 허용', 'auto-denied': '자동 거부', allowed: '사용자 허용', denied: '사용자 거부' };

export function formatContext(engine: ContextualPermissions): string {
  const lines: string[] = [];
  const grants = engine.active();
  const prohibitions = engine.activeProhibitions();
  lines.push(`문맥 권한 · 턴 ${engine.turn}${engine.sessionId ? ` · 세션 ${engine.sessionId}` : ''}`);
  const suspended = engine.isSuspended();
  if (suspended) lines.push(`  ⚠ 자동 승인 일시 중지: ${suspended}`);
  lines.push(`허용 ${grants.length}개`);
  for (const grant of grants) {
    lines.push(`  ${grant.id} ${summarizeGrant(grant)} · 사용 ${grant.uses}회`);
    lines.push(`      근거 “${clip(grant.evidence, 100)}”${grant.basis === 'affirmation' ? ` → 직전 제안 “${clip(grant.refersTo ?? '', 80)}”` : ''}`);
    if (grant.purpose) lines.push(`      목적 ${clip(grant.purpose, 100)}`);
    if (grant.constraints.length) lines.push(`      조건 ${grant.constraints.map(item => clip(item, 80)).join(' / ')}`);
  }
  lines.push(`금지 ${prohibitions.length}개`);
  for (const item of prohibitions) lines.push(`  ${item.id} ${summarizeProhibition(item)} · 근거 “${clip(item.evidence, 100)}”`);
  lines.push('항상 적용: 작업 폴더 밖·CVP 설정 폴더 거부, 위험 명령·자격 증명 파일·정적 분석 불가 명령은 확인');
  lines.push('자세히: /permissions history · /permissions explain <ID> · 철회: /permissions revoke <ID> · 전체 초기화: /permissions reset');
  return lines.join('\n');
}

export function formatHistory(engine: ContextualPermissions, limit = 20): string {
  const records = engine.history(limit);
  if (!records.length) return '아직 문맥 권한 판정 기록이 없어요.';
  return records.map(record => {
    const outcome = record.outcome ? ` → ${OUTCOME_LABEL[record.outcome]}` : ' → 응답 없음';
    return `${record.id} ${record.at.slice(11, 19)} [${record.decision} ${VERDICT_LABEL[record.decision]}]${outcome} ${record.tool}${record.agentId ? ' (서브에이전트)' : ''}: ${clip(record.summary.replace(/\s+/g, ' '), 80)}\n    ${clip(record.reason, 140)}`;
  }).join('\n');
}

function explainGrant(engine: ContextualPermissions, grant: Grant): string[] {
  const lines = [`허용 ${grant.id} · 상태 ${grant.status}${grant.statusReason ? ` (${grant.statusReason})` : ''}`, `  범위 ${summarizeGrant(grant)} · 사용 ${grant.uses}회 · 생성 ${grant.createdAt}`];
  const message = engine.message(grant.sourceMessageId);
  lines.push(`  근거 유형 ${grant.basis === 'explicit' ? '사용자 명시' : grant.basis === 'affirmation' ? '직전 제안에 대한 동의' : '승인 화면 선택'}`);
  lines.push(`  인용 “${grant.evidence}”`);
  if (message) lines.push(`  사용자 메시지 ${message.id} (턴 ${message.turn}, ${message.source === 'steer' ? 'Steer' : '요청'}): “${clip(message.text, 300)}”`);
  if (grant.refersTo) lines.push(`  가리킨 직전 AI 제안(근거 아님): “${clip(grant.refersTo, 200)}”`);
  if (grant.purpose) lines.push(`  목적 ${grant.purpose}`);
  if (grant.constraints.length) lines.push(`  조건 ${grant.constraints.join(' / ')}`);
  if (grant.rationale) lines.push(`  해석 근거 ${grant.rationale}`);
  const interpretation = engine.interpretationFor(grant.sourceMessageId);
  if (interpretation?.model) lines.push(`  해석 모델 ${interpretation.model}${interpretation.costUsd !== undefined ? ` · 비용 $${interpretation.costUsd.toFixed(5)}` : ''}`);
  return lines;
}

function explainProhibition(engine: ContextualPermissions, item: Prohibition): string[] {
  const lines = [`금지 ${item.id} · 상태 ${item.status}${item.statusReason ? ` (${item.statusReason})` : ''}`, `  범위 ${summarizeProhibition(item)} · 생성 ${item.createdAt}`, `  인용 “${item.evidence}”`];
  const message = engine.message(item.sourceMessageId);
  if (message) lines.push(`  사용자 메시지 ${message.id}: “${clip(message.text, 300)}”`);
  if (item.rationale) lines.push(`  해석 근거 ${item.rationale}`);
  return lines;
}

/** 요청(r-)·허용(g-)·금지(p-)·사용자 메시지(m-) ID의 판정 근거 */
export function formatExplain(engine: ContextualPermissions, id: string): string {
  const grant = engine.allGrants().find(item => item.id === id);
  if (grant) return explainGrant(engine, grant).join('\n');
  const prohibition = engine.allProhibitions().find(item => item.id === id);
  if (prohibition) return explainProhibition(engine, prohibition).join('\n');
  const message = engine.message(id);
  if (message) {
    const interpretation = engine.interpretationFor(id);
    const lines = [`사용자 메시지 ${message.id} (턴 ${message.turn}): “${clip(message.text, 600)}”`];
    if (interpretation) {
      lines.push(`  해석 ${interpretation.ok ? '성공' : `실패: ${interpretation.error ?? ''}`}${interpretation.model ? ` · ${interpretation.model}` : ''}${interpretation.costUsd !== undefined ? ` · $${interpretation.costUsd.toFixed(5)}` : ''}`);
      for (const item of interpretation.accepted) lines.push(`  반영 ${item}`);
      for (const item of interpretation.rejected) lines.push(`  반영 안 함 ${item.item} — ${item.reason}`);
      if (interpretation.suspended) lines.push(`  ⚠ ${interpretation.suspended}`);
      if (interpretation.notes) lines.push(`  메모 ${interpretation.notes}`);
    }
    return lines.join('\n');
  }
  const record = engine.decision(id);
  if (!record) return `기록에서 ${id}를 찾지 못했어요. /permissions history로 요청 ID를 확인하세요.`;
  const lines = [
    `요청 ${record.id} · ${record.at} · 턴 ${record.turn}${record.agentId ? ` · 서브에이전트 ${record.agentId}` : ''}`,
    `  도구 ${record.tool}: ${clip(record.summary, 300)}`,
    `  판정 ${record.decision}(${VERDICT_LABEL[record.decision]}) · ${record.reason}`,
    `  결과 ${record.outcome ? OUTCOME_LABEL[record.outcome] : '응답 없음'}${record.answeredBy ? ` (${record.answeredBy})` : ''}`,
    '  행위별 판단',
    ...record.actions.map(item => `    - ${ACTION_LABELS[item.kind]}: ${clip(item.detail, 120)} → ${item.via === 'policy' ? '정책상 허용(읽기)' : item.via === 'grant' ? `허용 ${item.matched}` : item.via === 'prohibition' ? `금지 ${item.matched}` : '해당 허용 없음'}`),
  ];
  for (const grantId of record.grantIds) {
    const item = engine.allGrants().find(value => value.id === grantId);
    if (item) lines.push(...explainGrant(engine, item).map(line => `  ${line}`));
  }
  for (const prohibitionId of record.prohibitionIds) {
    const item = engine.allProhibitions().find(value => value.id === prohibitionId);
    if (item) lines.push(...explainProhibition(engine, item).map(line => `  ${line}`));
  }
  return lines.join('\n');
}
