import type { ExecutionProfile } from './profiles.js';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { SUBAGENT_IDLE_SECONDS, SUBAGENT_MAX_TURNS } from './subagents.js';
import { parsePermissionMode, type CvpPermissionMode } from './permissions.js';

/** CLI 전용 홈 디렉터리. CVP_HOME으로 바꿀 수 있다. */
export function cvpHome(): string {
  return process.env.CVP_HOME ? path.resolve(process.env.CVP_HOME) : path.join(os.homedir(), '.cvp');
}

export function configPath(): string {
  return path.join(cvpHome(), 'config.json');
}

/**
 * Agent SDK(Claude Code 런타임)가 사용할 격리된 설정 디렉터리.
 * 사용자의 ~/.claude(구독 로그인 자격 증명, 설정, 훅)를 읽지 않도록 분리한다.
 */
export function agentConfigDir(wif = false): string {
  return path.join(cvpHome(), wif ? 'agent-wif' : 'agent');
}

export type InputAction = 'newline' | 'queue' | 'interrupt' | 'steer';
export const DEFAULT_ENTER_ACTIONS = { enterAction: 'queue', ctrlEnterAction: 'steer', shiftEnterAction: 'newline' } as const;
/** 이전 키 배치: Enter=줄바꿈, Ctrl+Enter=전송, Shift+Enter=중단 후 전송, Esc는 작업을 중단하지 않음. */
export const LEGACY_ENTER_ACTIONS = { enterAction: 'newline', ctrlEnterAction: 'queue', shiftEnterAction: 'interrupt' } as const;
export type Keymap = 'default' | 'legacy';
type EnterActions = Record<keyof typeof DEFAULT_ENTER_ACTIONS, InputAction>;

function parseKeymap(value: unknown): Keymap {
  if (value === 'default' || value === 'legacy') return value;
  throw new Error('keymap에는 default 또는 legacy가 필요합니다.');
}

/** 개별 키 설정이 없으면 keymap의 기본 배치를 따른다. */
export function resolveEnterActions(file: FileConfig): EnterActions {
  const base = parseKeymap(file.keymap ?? 'default') === 'legacy' ? LEGACY_ENTER_ACTIONS : DEFAULT_ENTER_ACTIONS;
  const actions = {
    enterAction: parseInputAction(file.enterAction ?? base.enterAction),
    ctrlEnterAction: parseInputAction(file.ctrlEnterAction ?? base.ctrlEnterAction),
    shiftEnterAction: parseInputAction(file.shiftEnterAction ?? base.shiftEnterAction),
  };
  if (Object.values(actions).every(action => action === 'newline')) {
    throw new Error('Enter 계열 키 중 적어도 하나에는 queue, interrupt, steer 중 하나의 전송 동작을 지정해야 합니다.');
  }
  return actions;
}

export type InterruptKey = 'ctrl+g' | 'ctrl+k' | 'ctrl+u';

const INPUT_ACTIONS = ['newline', 'queue', 'interrupt', 'steer'] as const;
const BOOLEANS = ['true', 'false'] as const;
/** 실행 중 `/config set`으로 바꿀 수 있는 항목과 허용 값. 자동완성과 안내에 함께 쓴다. */
export const LIVE_SETTINGS = {
  keymap: ['default', 'legacy'],
  enterAction: INPUT_ACTIONS,
  ctrlEnterAction: INPUT_ACTIONS,
  shiftEnterAction: INPUT_ACTIONS,
  slashEnterSubmit: BOOLEANS,
  steerEnabled: BOOLEANS,
  interruptKey: ['ctrl+g', 'ctrl+k', 'ctrl+u'],
  turnDetails: BOOLEANS,
} as const satisfies Partial<Record<keyof FileConfig, readonly string[]>>;
export type LiveSetting = keyof typeof LIVE_SETTINGS;

function parseInterruptKey(value: unknown): InterruptKey {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'ctrl+g' || normalized === 'ctrl+k' || normalized === 'ctrl+u') return normalized;
  throw new Error('interruptKey에는 ctrl+g, ctrl+k, ctrl+u 중 하나가 필요합니다.');
}

export interface FileConfig {
  authMode?: import('./auth.js').AuthMode;
  workspaceMode?: boolean;
  /** 키 배치 기본값. legacy는 이전 배치(Enter=줄바꿈)를 복구한다. */
  keymap?: Keymap;
  /** 턴이 끝날 때 토큰·압축·캐시 상세를 함께 출력한다. 기본은 한 줄 요약. */
  turnDetails?: boolean;
  /** 보낸 프롬프트를 작업 폴더별로 디스크에 보관한다(↑ 회수용). false면 읽지도 쓰지도 않는다. */
  promptHistory?: boolean;
  /** 서브에이전트 한 번 실행의 턴 한도(기본 60, 0=없음)와 무응답 중단 시간(초, 기본 900, 0=끔). */
  subagentMaxTurns?: number;
  subagentIdleSeconds?: number;
  interruptKey?: InterruptKey;
  enterAction?: InputAction;
  ctrlEnterAction?: InputAction;
  shiftEnterAction?: InputAction;
  slashEnterSubmit?: boolean;
  steerEnabled?: boolean;
  model?: string;
  subagentTools?: boolean;
  effort?: EffortLevel;
  maxSessionCostUsd?: number;
  /** SDK 샌드박스(Linux bubblewrap / macOS seatbelt) 사용 여부. Windows에서는 지원되지 않는다. */
  sandbox?: boolean;
  /** 작업 디렉터리 외에 접근을 허용할 디렉터리(절대 경로). */
  additionalDirectories?: string[];
  /** SDK 기본 가격표에 없는 모델의 단가(USD / 1M tokens). 비용 추정에만 사용된다. */
  pricing?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }>;
  expectedOrgId?: string;
  /** 기본 권한 모드: default | acceptEdits | plan | bypass | fullbypass | auto */
  permissionMode?: string;
  /** auto 모드의 문맥 권한 해석 모델. 비우면 현재 세션 모델 */
  permissionClassifierModel?: string;
  /** Remote Control Relay 주소(https://… , 로컬 개발은 http://127.0.0.1:…) */
  remoteRelayUrl?: string;
  /** 원격 승인 요청 만료 시간(초). 기본 900. */
  remoteApprovalTimeoutSeconds?: number;
}

const CONFIG_KEYS: Record<string, 'string' | 'number' | 'boolean' | 'list' | 'mode' | 'effort' | 'inputAction' | 'interruptKey' | 'keymap'> = {
  workspaceMode: 'boolean',
  keymap: 'keymap',
  turnDetails: 'boolean',
  subagentMaxTurns: 'number',
  subagentIdleSeconds: 'number',
  promptHistory: 'boolean',
  interruptKey: 'interruptKey',
  enterAction: 'inputAction',
  ctrlEnterAction: 'inputAction',
  shiftEnterAction: 'inputAction',
  slashEnterSubmit: 'boolean',
  steerEnabled: 'boolean',
  model: 'string',
  subagentTools: 'boolean',
  effort: 'effort',
  maxSessionCostUsd: 'number',
  sandbox: 'boolean',
  additionalDirectories: 'list',
  expectedOrgId: 'string',
  authMode: 'string',
  permissionMode: 'mode',
  permissionClassifierModel: 'string',
  remoteRelayUrl: 'string',
  remoteApprovalTimeoutSeconds: 'number',
};
/** `cvp config set` 에서 쓰는 별칭 */
const KEY_ALIASES: Record<string, string> = {
  'max-session-cost-usd': 'maxSessionCostUsd',
  budget: 'maxSessionCostUsd',
  'additional-directories': 'additionalDirectories',
  'expected-org-id': 'expectedOrgId',
  'permission-mode': 'permissionMode',
  'permission-classifier-model': 'permissionClassifierModel',
  classifierModel: 'permissionClassifierModel',
  mode: 'permissionMode',
};

export function loadFileConfig(): FileConfig {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8')) as FileConfig;
  } catch {
    return {};
  }
}

export function saveFileConfig(cfg: FileConfig): void {
  fs.mkdirSync(cvpHome(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

export function setConfigValue(rawKey: string, rawValue: string): { key: string; value: unknown } {
  const key = KEY_ALIASES[rawKey] ?? rawKey;
  const kind = CONFIG_KEYS[key];
  if (!kind) {
    throw new Error(`알 수 없는 설정 키: ${rawKey} (사용 가능: ${Object.keys(CONFIG_KEYS).join(', ')})`);
  }
  if (key === 'authMode' && rawValue !== 'api-key' && rawValue !== 'wif') {
    throw new Error('authMode에는 api-key 또는 wif가 필요합니다.');
  }
  let value: unknown;
  switch (kind) {
    case 'number': {
      const n = Number(rawValue);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${key}에는 0 이상의 숫자가 필요합니다.`);
      value = n;
      break;
    }
    case 'boolean':
      if (!['true', 'false'].includes(rawValue)) throw new Error(`${key}에는 true 또는 false가 필요합니다.`);
      value = rawValue === 'true';
      break;
    case 'interruptKey':
      value = parseInterruptKey(rawValue);
      break;
    case 'inputAction':
      value = parseInputAction(rawValue);
      break;
    case 'keymap':
      value = parseKeymap(rawValue);
      break;
    case 'effort':
      value = parseEffort(rawValue);
      break;
    case 'mode':
      value = parsePermissionMode(rawValue);
      break;
    case 'list':
      value = rawValue.split(',').map((s) => path.resolve(s.trim())).filter(Boolean);
      break;
    default:
      if (!rawValue.trim()) throw new Error(`${key} 값이 비어 있습니다.`);
      value = rawValue.trim();
  }
  const cfg = loadFileConfig() as Record<string, unknown>;
  cfg[key] = value;
  if (['keymap', 'enterAction', 'ctrlEnterAction', 'shiftEnterAction'].includes(key)) resolveEnterActions(cfg as FileConfig);
  saveFileConfig(cfg as FileConfig);
  return { key, value };
}

export function unsetConfigValue(rawKey: string): string {
  const key = KEY_ALIASES[rawKey] ?? rawKey;
  const cfg = loadFileConfig() as Record<string, unknown>;
  delete cfg[key];
  saveFileConfig(cfg as FileConfig);
  return key;
}

/**
 * 작업 폴더 .env에서 받아들이는 항목. 작업 폴더는 내려받은 저장소일 수 있으므로 신뢰하지 않는다.
 * API 주소(ANTHROPIC_BASE_URL), 권한 모드, CVP_HOME, NODE_OPTIONS, 프록시처럼 키의 전송 대상이나
 * 승인 정책·실행 코드를 바꾸는 값은 사용자의 셸 환경에서만 설정할 수 있다.
 */
export const DOTENV_ALLOWED = ['ANTHROPIC_API_KEY', 'CVP_MODEL', 'CVP_EFFORT', 'CVP_MAX_SESSION_COST_USD', 'CVP_EXPECTED_ORG_ID'] as const;

/** 작업 디렉터리의 .env 를 읽는다(이미 설정된 환경변수는 덮어쓰지 않음). 허용 목록 밖 항목은 적용하지 않고 이름만 돌려준다. */
export function loadDotEnv(cwd: string): { file?: string; ignored: string[] } {
  const file = path.join(cwd, '.env');
  let parsed: Record<string, string | undefined>;
  try {
    parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ignored: [] };
  }
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (!(DOTENV_ALLOWED as readonly string[]).includes(key)) ignored.push(key);
    else if (process.env[key] === undefined && value !== undefined) process.env[key] = value;
  }
  return { file, ignored };
}

export interface ResolvedConfig {
  workspaceMode: boolean;
  keymap: Keymap;
  turnDetails: boolean;
  promptHistory: boolean;
  subagentMaxTurns: number;
  subagentIdleSeconds: number;
  interruptKey?: InterruptKey;
  enterAction: InputAction;
  ctrlEnterAction: InputAction;
  shiftEnterAction: InputAction;
  slashEnterSubmit: boolean;
  steerEnabled: boolean;
  model?: string;
  subagentTools?: boolean;
  effort?: EffortLevel;
  modelSource: 'flag' | 'profile' | 'env' | 'config' | 'none';
  maxSessionCostUsd: number;
  budgetSource: 'flag' | 'profile' | 'env' | 'config' | 'default';
  sandbox: boolean;
  additionalDirectories: string[];
  pricing: FileConfig['pricing'];
  expectedOrgId?: string;
  permissionMode: CvpPermissionMode;
  supervised: boolean;
  permissionModeSource: 'flag' | 'profile' | 'env' | 'config' | 'default';
  /** auto 모드 권한 해석 모델(CVP_PERMISSION_CLASSIFIER_MODEL > config). 없으면 세션 모델 */
  permissionClassifierModel?: string;
  cwd: string;
}

export function parseInputAction(value: unknown): InputAction {
  if (typeof value !== 'string' || !['newline', 'queue', 'interrupt', 'steer'].includes(value)) {
    throw new Error('입력 동작에는 newline, queue, interrupt, steer 중 하나가 필요합니다.');
  }
  return value as InputAction;
}

export function parseEffort(value: unknown): EffortLevel {
  if (typeof value !== 'string' || !['low', 'medium', 'high', 'xhigh', 'max'].includes(value)) {
    throw new Error('effort에는 low, medium, high, xhigh, max 중 하나가 필요합니다.');
  }
  return value as EffortLevel;
}

export const DEFAULT_BUDGET_USD = 1.0;

export function resolveConfig(flags: { supervised?: boolean; subagentTools?: boolean; model?: string; effort?: string; budget?: number; cwd?: string; permissionMode?: string }, profile?: ExecutionProfile): ResolvedConfig {
  const file = loadFileConfig();
  const env = process.env;
  let model: string | undefined;
  let modelSource: ResolvedConfig['modelSource'] = 'none';
  if (flags.model) [model, modelSource] = [flags.model, 'flag'];
  else if (profile?.model) [model, modelSource] = [profile.model, 'profile'];
  else if (env.CVP_MODEL?.trim()) [model, modelSource] = [env.CVP_MODEL.trim(), 'env'];
  else if (file.model) [model, modelSource] = [file.model, 'config'];

  let budget = DEFAULT_BUDGET_USD;
  let budgetSource: ResolvedConfig['budgetSource'] = 'default';
  const envBudget = env.CVP_MAX_SESSION_COST_USD?.trim();
  if (flags.budget !== undefined) [budget, budgetSource] = [flags.budget, 'flag'];
  else if (profile) [budget, budgetSource] = [profile.maxSessionCostUsd, 'profile'];
  else if (envBudget) {
    const n = Number(envBudget);
    if (!Number.isFinite(n) || n < 0) throw new Error(`CVP_MAX_SESSION_COST_USD 값이 올바르지 않습니다: ${envBudget}`);
    [budget, budgetSource] = [n, 'env'];
  } else if (typeof file.maxSessionCostUsd === 'number') [budget, budgetSource] = [file.maxSessionCostUsd, 'config'];

  let permissionMode: CvpPermissionMode = 'default';
  let permissionModeSource: ResolvedConfig['permissionModeSource'] = 'default';
  if (flags.permissionMode) [permissionMode, permissionModeSource] = [parsePermissionMode(flags.permissionMode), 'flag'];
  else if (profile) [permissionMode, permissionModeSource] = [profile.permissionMode, 'profile'];
  else if (env.CVP_PERMISSION_MODE?.trim()) [permissionMode, permissionModeSource] = [parsePermissionMode(env.CVP_PERMISSION_MODE), 'env'];
  else if (file.permissionMode) [permissionMode, permissionModeSource] = [parsePermissionMode(file.permissionMode), 'config'];

  const { enterAction, ctrlEnterAction, shiftEnterAction } = resolveEnterActions(file);
  const limit = (key: 'subagentMaxTurns' | 'subagentIdleSeconds', fallback: number) => {
    const value = file[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${key}에는 0 이상의 숫자가 필요합니다.`);
    return Math.floor(value);
  };
  for (const key of ['slashEnterSubmit', 'steerEnabled', 'turnDetails', 'promptHistory'] as const) {
    if (file[key] !== undefined && typeof file[key] !== 'boolean') {
      throw new Error(`${key}에는 true 또는 false가 필요합니다.`);
    }
  }
  return {
    steerEnabled: file.steerEnabled ?? true,
    keymap: parseKeymap(file.keymap ?? 'default'),
    turnDetails: file.turnDetails ?? false,
    promptHistory: file.promptHistory ?? true,
    subagentMaxTurns: limit('subagentMaxTurns', SUBAGENT_MAX_TURNS),
    subagentIdleSeconds: limit('subagentIdleSeconds', SUBAGENT_IDLE_SECONDS),
    workspaceMode: file.workspaceMode === true,
    interruptKey: file.interruptKey === undefined ? undefined : parseInterruptKey(file.interruptKey),
    enterAction, ctrlEnterAction, shiftEnterAction, slashEnterSubmit: file.slashEnterSubmit ?? true,
    model,
    modelSource,
    subagentTools: flags.subagentTools ?? file.subagentTools ?? false,
    effort: flags.effort !== undefined ? parseEffort(flags.effort)
      : profile?.effort !== undefined ? profile.effort
      : env.CVP_EFFORT !== undefined ? parseEffort(env.CVP_EFFORT)
      : file.effort !== undefined ? parseEffort(file.effort) : undefined,
    permissionMode,
    permissionModeSource,
    permissionClassifierModel: env.CVP_PERMISSION_CLASSIFIER_MODEL?.trim() || (typeof file.permissionClassifierModel === 'string' ? file.permissionClassifierModel.trim() || undefined : undefined),
    supervised: flags.supervised === true,
    maxSessionCostUsd: budget,
    budgetSource,
    sandbox: file.sandbox ?? false,
    additionalDirectories: file.additionalDirectories ?? [],
    pricing: file.pricing,
    expectedOrgId: env.CVP_EXPECTED_ORG_ID?.trim() || file.expectedOrgId,
    cwd: path.resolve(flags.cwd ?? profile?.cwd ?? process.cwd()),
  };
}
