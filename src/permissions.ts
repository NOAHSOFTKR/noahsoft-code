import { delegationInput, SUBAGENT_TOOLS } from './subagents.js';
import { analyzeShell, isSensitivePath, type ShellVerdict } from './shell-policy.js';
import { ACTION_LABELS, type ContextualPermissions, type Decision } from './context-permissions.js';
import { cvpHome } from './config.js';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import type { CanUseTool, HookCallback, PermissionResult } from '@anthropic-ai/claude-agent-sdk';

/** 이 CLI가 모델에 노출하는 SDK 내장 도구 */
export function enabledTools(platform = process.platform): string[] {
  const tools = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'Agent', 'TaskStop'];
  // Windows에서는 SDK의 PowerShell 도구도 함께 제공(Bash 도구는 Git Bash 필요)
  if (platform === 'win32') tools.push('PowerShell');
  return tools;
}

const FILE_TOOLS_PATH_KEY: Record<string, string> = {
  Read: 'file_path',
  Edit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
  Glob: 'path',
  Grep: 'path',
};
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

function realish(p: string): string {
  // 존재하는 가장 가까운 상위 경로까지 realpath 로 정규화(심볼릭 링크 우회 방지)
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

export function isInside(target: string, root: string, platform = process.platform): boolean {
  const norm = (s: string) => (platform === 'win32' ? s.toLowerCase() : s);
  const rel = path.relative(norm(realish(root)), norm(realish(target)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class PathGuard {
  readonly roots: string[];
  constructor(cwd: string, additional: string[] = []) {
    this.roots = [cwd, ...additional].map((d) => path.resolve(d));
  }
  allows(p: string, cwd = this.roots[0]): boolean {
    const abs = path.resolve(cwd, p);
    return this.roots.some((r) => isInside(abs, r));
  }
  /** 파일 도구 입력에서 대상 경로를 추출(없으면 cwd) */
  targetOf(toolName: string, input: Record<string, unknown>): string | undefined {
    const key = FILE_TOOLS_PATH_KEY[toolName];
    if (!key) return undefined;
    const v = input[key];
    return typeof v === 'string' && v.trim() ? v : this.roots[0];
  }
  /**
   * 파일 도구가 실제로 닿는 모든 위치. Glob 패턴은 `path`와 별개로 절대 경로나 `..`을 담을 수 있으므로
   * 패턴에서 와일드카드 앞의 고정된 부분도 대상에 포함한다.
   */
  targetsOf(toolName: string, input: Record<string, unknown>, cwd = this.roots[0]): string[] {
    const target = this.targetOf(toolName, input);
    if (!target) return [];
    const targets = [path.resolve(cwd, target)];
    const pattern = toolName === 'Glob' ? input.pattern : toolName === 'Grep' ? input.glob : undefined;
    if (typeof pattern === 'string' && pattern) {
      const parts = pattern.split(/[\\/]/);
      const wild = parts.findIndex(part => /[*?[\]{}]/.test(part));
      const fixed = (wild < 0 ? parts : parts.slice(0, wild)).join('/');
      if (pattern.startsWith('~')) targets.push(path.parse(targets[0]).root);
      else if (fixed) targets.push(path.resolve(targets[0], fixed));
      else if (/^[\\/]/.test(pattern)) targets.push(path.parse(targets[0]).root);
    }
    return targets;
  }
  shellContext() {
    return { cwd: this.roots[0], allows: (target: string) => this.allows(target), protectedDirs: [cvpHome()] };
  }
}

/** CVP 자체 설정(권한 모드·MCP·예산 원장)은 어떤 모드에서도 모델이 파일 도구로 읽거나 바꿀 수 없다. */
export function isProtectedPath(target: string): boolean {
  return isInside(path.resolve(target), cvpHome());
}

/** 자동 승인 모드에서도 매번 사용자에게 확인하는 대상: 자격 증명 파일 접근과 .git 내부 변경. */
export function needsExplicitApproval(toolName: string, target: string): boolean {
  return isSensitivePath(target) || (WRITE_TOOLS.has(toolName) && /(^|[\\/])\.git([\\/]|$)/.test(path.resolve(target)));
}

/** 위험 명령 여부. 판정은 shell-policy의 구조 분석을 따른다. */
export function isDangerousCommand(cmd: string, tool: 'Bash' | 'PowerShell' = 'Bash'): boolean {
  const cwd = process.cwd();
  return analyzeShell(cmd, tool, { cwd, allows: (target) => isInside(target, cwd) }).risk === 'dangerous';
}

/** 승인 화면에 그대로 출력되는 모델 입력에서 화면을 조작할 수 있는 문자를 눈에 보이게 바꾼다. */
export function visible(text: string): string {
  return text.replace(/\x1b/g, '␛').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩]/g, '�');
}

/**
 * 승인 질문의 구조화된 내용. 기존 정책이 ASK로 판단한 뒤에만 만들어지며, 원격 승인 화면에 표시된다.
 * 판단은 이 파일의 기존 정책이 하고, 이 값은 그 결과와 근거를 전달할 뿐이다.
 */
export interface ApprovalContext {
  toolName: string;
  title: string;
  /** ANSI 없는 입력 설명(명령, 대상 파일, 변경 미리보기) */
  description: string;
  dangerous: boolean;
  sensitive: boolean;
  fromSubagent: boolean;
  reasons: string[];
  decisionReason?: string;
  /** 'a'(세션 동안 허용·편집 자동승인 전환)를 받을 수 있는지. 원격 승인은 이 값과 무관하게 1회 허용·거부만 보낸다. */
  allowAlways: boolean;
}

export type Asker = (question: string, signal?: AbortSignal, context?: ApprovalContext) => Promise<string>;

/**
 * 권한 모드
 * - default     : 파일 수정·명령 실행 모두 승인 요청
 * - acceptEdits : 작업 디렉터리 안 파일 수정은 자동 승인, 명령 실행은 승인 요청
 * - plan        : 읽기 전용. 파일 수정·명령 실행 거부(계획만 세움)
 * - bypass      : 작업 디렉터리 안 수정·명령 자동 승인. 위험 명령은 여전히 승인 요청(비대화형이면 거부)
 * - fullbypass  : 24시간 감독 확인 시 위험 명령·외부 파일 도구 접근까지 자동 승인
 * - auto        : 사용자가 대화에서 허용한 범위의 작업만 자동 승인, 명시적 금지는 거부, 불분명하면 승인 요청
 * fullbypass 외 모드에서 작업 디렉터리 밖 파일 도구 접근은 거부된다.
 */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypass', 'fullbypass', 'auto'] as const;
export type CvpPermissionMode = (typeof PERMISSION_MODES)[number];

/** Shift+Tab 순환 대상(bypass 는 실수로 켜지지 않도록 제외) */
export const CYCLE_MODES: CvpPermissionMode[] = ['default', 'acceptEdits', 'plan'];

const MODE_ALIASES: Record<string, CvpPermissionMode> = {
  default: 'default',
  ask: 'default',
  normal: 'default',
  acceptedits: 'acceptEdits',
  'accept-edits': 'acceptEdits',
  edits: 'acceptEdits',
  plan: 'plan',
  readonly: 'plan',
  'read-only': 'plan',
  bypass: 'bypass',
  bypasspermissions: 'bypass',
  yolo: 'bypass',
  fullbypass: 'fullbypass',
  'full-bypass': 'fullbypass',
  auto: 'auto',
  contextual: 'auto',
  context: 'auto',
};

export function parsePermissionMode(v: string): CvpPermissionMode {
  const m = MODE_ALIASES[v.trim().toLowerCase()];
  if (!m) throw new Error(`알 수 없는 권한 모드: ${v} (사용 가능: ${PERMISSION_MODES.join(', ')})`);
  return m;
}

export const MODE_INFO: Record<CvpPermissionMode, { label: string; desc: string }> = {
  default: { label: '기본', desc: '파일 수정·명령 실행 모두 승인 요청' },
  acceptEdits: { label: '편집 자동승인', desc: '작업 디렉터리 안 파일 수정 자동 승인, 명령 실행은 승인 요청' },
  plan: { label: '계획(읽기 전용)', desc: '파일 수정·명령 실행 거부, 읽기와 계획만' },
  fullbypass: { label: '감독하 완전 자동승인', desc: '24시간 감독 확인: 위험 명령·외부 파일을 포함한 도구 승인 자동 수락' },
  bypass: { label: '전체 자동승인', desc: '작업 디렉터리 안 수정·명령 자동 승인(위험 명령은 승인 요청)' },
  auto: { label: '문맥 자동승인', desc: '대화에서 허용한 범위만 자동 승인, 금지는 거부, 불분명하면 승인 요청' },
};

export interface PermissionState {
  mode: CvpPermissionMode;
  supervised?: boolean;
  /** 세션 동안 승인된 Bash/PowerShell 명령(정확히 일치) */
  allowedCommands: Set<string>;
  /** auto 모드의 문맥 권한 엔진. 서브에이전트는 부모의 엔진을 읽기만 한다(허용을 만들 수 없음). */
  contextual?: ContextualPermissions;
}

export function newPermissionState(mode: CvpPermissionMode = 'default', supervised = false): PermissionState {
  if (mode === 'fullbypass' && !supervised) throw new Error('fullbypass는 24시간 감독 확인(--supervised)이 필요합니다.');
  return { mode, supervised, allowedCommands: new Set() };
}

const PLAN_DENY =
  'CVP CLI: 현재 plan(읽기 전용) 모드라 파일 수정과 명령 실행이 거부됩니다. 파일을 바꾸지 말고, 읽은 내용을 바탕으로 변경 계획을 제시하세요. 실행하려면 사용자가 /mode 로 모드를 바꿔야 합니다.';

function preview(text: string, max = 1200): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max}자 생략)` : text;
}

export function describeToolInput(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'Bash':
    case 'PowerShell':
      return `명령: ${visible(String(input.command ?? ''))}${input.description ? chalk.dim(`\n설명(모델이 작성): ${visible(String(input.description))}`) : ''}`;
    case 'Write':
      return `파일: ${visible(String(input.file_path))}\n${chalk.dim(preview(visible(String(input.content ?? '')), 600))}`;
    case 'Edit':
      return (
        `파일: ${visible(String(input.file_path))}\n` +
        chalk.red(preview(visible(String(input.old_string ?? '')).replace(/^/gm, '- '), 500)) +
        '\n' +
        chalk.green(preview(visible(String(input.new_string ?? '')).replace(/^/gm, '+ '), 500))
      );
    default:
      return preview(visible(JSON.stringify(input, null, 2)), 600);
  }
}

/**
 * 애플리케이션 수준 접근 제한(PreToolUse 훅):
 * 작업 디렉터리(및 허용 디렉터리) 밖의 파일 도구 호출을 거부한다.
 * 이것은 SDK 샌드박스(OS 수준 격리)와 다르다 — 셸 명령이 바깥 경로에 접근하는 것은 막지 못한다.
 */
function isExternalMcpTool(name: string): boolean {
  return name.startsWith('mcp__') && !name.startsWith('mcp__cvp_agents__') && !name.startsWith('mcp__cvp_progress__');
}

export function pathGuardHook(guard: PathGuard, state?: PermissionState): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    if (input.agent_id && !SUBAGENT_TOOLS.includes(input.tool_name)) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CVP CLI: 서브에이전트에는 허용된 파일·명령 도구만 제공됩니다.' } };
    }
    if (input.tool_name === 'Agent' || input.tool_name === 'Task') {
      const updatedInput = delegationInput(toolInput);
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: updatedInput ? 'allow' : 'deny',
        permissionDecisionReason: 'CVP CLI: explorer/reviewer의 로컬 동기 실행만 허용됩니다.', ...(updatedInput ? { updatedInput } : {}) } };
    }
    if (isExternalMcpTool(input.tool_name)) {
      if (state?.mode !== 'plan') return { continue: true };
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PLAN_DENY } };
    }
    const targets = guard.targetsOf(input.tool_name, toolInput, input.cwd);
    if (targets.some(isProtectedPath)) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'CVP CLI 정책: CVP 설정 폴더는 파일 도구로 읽거나 바꿀 수 없습니다.' } };
    }
    if (state?.mode === 'fullbypass') {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: state.supervised ? 'allow' : 'deny', permissionDecisionReason: state.supervised ? 'CVP CLI: 감독하 fullbypass 자동 승인' : 'fullbypass 감독 확인이 필요합니다.' } };
    }
    const target = targets.find(item => !guard.allows(item));
    if (target) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `CVP CLI 정책: 작업 디렉터리 밖 경로(${target})에는 접근할 수 없습니다.`,
        },
      };
    }
    const mutating = SHELL_TOOLS.has(input.tool_name) || WRITE_TOOLS.has(input.tool_name);
    if (!mutating && state?.mode === 'auto' && state.contextual) {
      state.contextual.catchUp();
      await state.contextual.settled();
      const prohibition = state.contextual.readProhibition(targets);
      if (prohibition) {
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `CVP CLI: 사용자가 금지한 범위입니다(${prohibition.id}: “${prohibition.evidence.slice(0, 80)}”). 다른 방법을 찾거나 사용자에게 확인하세요.` } };
      }
    }
    if (mutating && state?.mode === 'plan') {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: PLAN_DENY } };
    }
    // 런타임이 '읽기 전용'으로 분류해 자동 승인하는 명령(예: echo, ls)도 포함해
    // 모든 셸 명령과 파일 수정은 반드시 canUseTool(사용자 승인)을 거치게 한다.
    if (mutating || targets.some(item => needsExplicitApproval(input.tool_name, item))) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: 'CVP CLI 정책: 파일 수정·명령 실행은 사용자 승인이 필요합니다.',
        },
      };
    }
    return { continue: true };
  };
}

/**
 * 각 모드가 자동 승인할 수 있는 범위의 부분 순서. auto와 acceptEdits는 서로 포함하지 않는다
 * (acceptEdits는 모든 수정을, auto는 허용받은 범위의 수정·명령을 자동 승인).
 */
const BELOW: Record<CvpPermissionMode, readonly CvpPermissionMode[]> = {
  plan: [],
  default: ['plan'],
  acceptEdits: ['plan', 'default'],
  auto: ['plan', 'default'],
  bypass: ['plan', 'default', 'acceptEdits', 'auto'],
  fullbypass: ['plan', 'default', 'acceptEdits', 'auto', 'bypass'],
};

/** child 모드의 자동 승인 범위가 parent 모드 안에 있는지 */
export function modeWithin(child: CvpPermissionMode, parent: CvpPermissionMode): boolean {
  return child === parent || BELOW[parent].includes(child);
}

export function childPermissionState(parent: PermissionState, requested?: CvpPermissionMode): PermissionState {
  if (requested && !modeWithin(requested, parent.mode)) {
    throw new Error(`부모 권한(${parent.mode})보다 높은 자식 권한(${requested})은 부여할 수 없습니다.`);
  }
  return {
    get mode() { return requested && modeWithin(requested, parent.mode) ? requested : parent.mode; },
    set mode(_mode: CvpPermissionMode) { /* child cannot raise its assigned ceiling */ },
    get supervised() { return parent.supervised; },
    // 자식은 부모의 문맥 권한을 그대로 따른다. 자식의 메시지는 해석 대상이 아니므로 새 허용을 만들 수 없다.
    get contextual() { return parent.contextual; },
    allowedCommands: new Set<string>(),
  };
}

/** Parent and child permission prompts share one queue. */
export class PermissionQueue {
  private pending: Promise<void> = Promise.resolve();
  run(action: () => Promise<PermissionResult>): Promise<PermissionResult> {
    const result = this.pending.then(action);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }
}

export interface CanUseToolDeps {
  guard: PathGuard;
  state: PermissionState;
  queue?: PermissionQueue;
  allowModeChange?: boolean;
  /** 사용자에게 묻는 함수. 없으면(비대화형) 위험 작업은 거부 */
  ask?: Asker;
  /** 프롬프트 표시 전/후 UI 정리(스피너 정지 등) */
  beforePrompt?: () => void;
  write?: (s: string) => void;
  /** 승인 프롬프트에서 모드가 바뀌었을 때 알림 */
  onModeChange?: (mode: CvpPermissionMode) => void;
}

/**
 * 터미널 질문과 외부 승인 인터페이스(예: Remote Control)에 같은 요청을 동시에 내고 먼저 온 답을 쓴다.
 * 외부 응답은 요청 ID에 묶여 한 번만 받으며, 다른 요청에 재사용되지 않는다.
 */
async function askWithExternal(engine: ContextualPermissions, decision: Decision, toolName: string, dangerous: boolean, question: string, ask: Asker, signal: AbortSignal, context?: ApprovalContext): Promise<string> {
  const local = new AbortController();
  const onAbort = () => local.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const external = engine.externalApproval({
      requestId: decision.id, tool: toolName, summary: decision.record.summary, agentId: decision.record.agentId,
      reason: decision.reason, actions: decision.record.actions.map(item => ({ kind: item.kind, detail: item.detail })), dangerous,
    }, local.signal).then(answer => {
      if (!answer) return new Promise<string>(() => undefined);
      engine.recordAnswer(decision.id, answer.answer === 'allow' ? 'allowed' : 'denied', answer.by);
      return answer.answer === 'allow' ? 'y' : 'n';
    });
    return await Promise.race([external, ask(question, local.signal, context)]);
  } finally {
    local.abort();
    signal.removeEventListener('abort', onAbort);
  }
}

/** SDK canUseTool 콜백: 파일 수정·명령 실행 전 사용자 승인 */
export function makeCanUseTool(deps: CanUseToolDeps): CanUseTool {
  const write = deps.write ?? ((s: string) => process.stdout.write(s));
  const queue = deps.queue ?? new PermissionQueue();
  return (toolName, input, opts): Promise<PermissionResult> => queue.run(async () => {
    if (opts.signal.aborted) return { behavior: 'deny', message: '중단됨', interrupt: true };
    if (['TaskStop','mcp__cvp_progress__update_todos','mcp__cvp_progress__get_todos','mcp__cvp_agents__spawn_agent','mcp__cvp_agents__send_message','mcp__cvp_agents__wait_agent','mcp__cvp_agents__list_tasks','mcp__cvp_agents__task_status','mcp__cvp_agents__stop_task'].includes(toolName)) return { behavior: 'allow', updatedInput: input };

    if (toolName === 'Agent' || toolName === 'Task') {
      const updatedInput = delegationInput(input);
      return updatedInput ? { behavior: 'allow', updatedInput } : { behavior: 'deny', message: 'explorer/reviewer의 로컬 동기 실행만 허용됩니다.' };
    }
    const externalMcp = isExternalMcpTool(toolName);
    if (externalMcp && deps.state.mode === 'plan') return { behavior: 'deny', message: PLAN_DENY };
    if (externalMcp && !deps.ask) return { behavior: 'deny', message: '외부 MCP 도구는 대화형 승인이 필요합니다.' };
    const targets = deps.guard.targetsOf(toolName, input);
    if (targets.some(isProtectedPath)) return { behavior: 'deny', message: 'CVP 설정 폴더는 파일 도구로 읽거나 바꿀 수 없습니다.' };
    if (!externalMcp && deps.state.mode === 'fullbypass') {
      return deps.state.supervised ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'fullbypass 감독 확인이 필요합니다.' };
    }
    const target = targets.find(item => !deps.guard.allows(item));
    if (target) {
      return { behavior: 'deny', message: `작업 디렉터리 밖 경로(${target})는 허용되지 않습니다.` };
    }
    const isShell = SHELL_TOOLS.has(toolName);
    const isWrite = WRITE_TOOLS.has(toolName);
    const command = isShell ? String(input.command ?? '') : '';
    // 자동 승인은 구조를 끝까지 읽어 안전하다고 확인한 명령에만 적용한다. 확인하지 못하면 사용자에게 묻는다.
    const shell: ShellVerdict = isShell ? analyzeShell(command, toolName as 'Bash' | 'PowerShell', deps.guard.shellContext()) : { risk: 'safe', reasons: [] };
    const dangerous = shell.risk === 'dangerous';
    const sensitive = targets.some(item => needsExplicitApproval(toolName, item));

    const mode = deps.state.mode;
    if ((isShell || isWrite) && mode === 'plan') return { behavior: 'deny', message: PLAN_DENY };
    // auto: 문맥 권한 엔진의 판정. ALLOW·DENY는 바로 적용하고 ASK는 아래 기존 승인 절차를 따른다.
    const engine = mode === 'auto' && (isShell || isWrite) ? deps.state.contextual : undefined;
    let contextual: Decision | undefined;
    if (engine) {
      contextual = await engine.decide({
        toolName, input, targets, sensitive, agentId: typeof opts.agentID === 'string' ? opts.agentID : undefined,
        summary: isShell ? command : String(targets[0] ?? ''), shell: isShell ? shell : undefined,
      });
      if (opts.signal.aborted) return { behavior: 'deny', message: '중단됨', interrupt: true };
      if (deps.state.mode === 'plan') return { behavior: 'deny', message: PLAN_DENY };
      const still = deps.state.mode === 'auto';
      if (still && contextual.decision === 'ALLOW') {
        write(chalk.dim(`  ⎿ 자동 승인 [ALLOW] ${visible(contextual.reason)} · ${contextual.id}\n`));
        return { behavior: 'allow', updatedInput: input };
      }
      if (contextual.decision === 'DENY') {
        write(chalk.yellow(`  ⎿ 거부 [DENY] ${visible(contextual.reason)} · ${contextual.id}\n`));
        return { behavior: 'deny', message: `CVP CLI: 사용자가 금지한 작업이라 거부했습니다(${contextual.reason}). 이 작업을 다시 시도하지 말고 다른 방법을 찾거나 사용자에게 확인하세요.` };
      }
    }
    if (isWrite && !sensitive && (mode === 'acceptEdits' || mode === 'bypass')) return { behavior: 'allow', updatedInput: input };
    if (isShell && shell.risk === 'safe' && mode === 'bypass') return { behavior: 'allow', updatedInput: input };
    // auto에서는 세션 허용 명령도 엔진의 허용(철회·중지 대상)으로만 다룬다. 다른 모드에서 쌓인 목록은 쓰지 않는다.
    if (isShell && !dangerous && !engine && deps.state.allowedCommands.has(command)) {
      return { behavior: 'allow', updatedInput: input };
    }
    if (!isShell && !isWrite) {
      // 읽기 도구가 SDK 기본 정책상 확인을 요구한 경우(예: 민감 파일) — 작업 디렉터리 안이면 허용
      if (!deps.ask && !sensitive) return { behavior: 'allow', updatedInput: input };
    }
    if (!deps.ask) {
      return {
        behavior: 'deny',
        message: dangerous
          ? `위험 명령으로 분류되어 승인이 필요하지만, 비대화형 실행이라 승인을 받을 수 없어 거부했습니다. (${shell.reasons.join('; ')})`
          : sensitive ? '자격 증명 파일 접근이나 .git 내부 변경은 승인이 필요하지만, 비대화형 실행이라 승인을 받을 수 없어 거부했습니다.'
          : shell.risk === 'review' && mode === 'bypass' ? `안전을 정적으로 확인할 수 없는 명령이라 승인이 필요하지만, 비대화형 실행이라 거부했습니다. (${shell.reasons.join('; ')})`
          : contextual ? `문맥 권한 판정이 ASK(${contextual.reason})라 승인이 필요하지만, 비대화형 실행이라 거부했습니다. 요청에 허용 범위를 명시하세요. (${contextual.id})`
          : '비대화형 실행에서는 파일 수정/명령 실행 승인을 받을 수 없어 거부했습니다. 대화형 모드(cvp)에서 실행하거나 --permission-mode 를 지정하세요.',
      };
    }

    deps.beforePrompt?.();
    // SDK 내장 explorer/reviewer의 요청도 이 콜백을 거친다. 누가 요청했는지 밝히고, 그 요청으로 부모의 모드를 올리지 않는다.
    const fromSubagent = typeof opts.agentID === 'string' && opts.agentID.length > 0;
    const title = (fromSubagent ? '[서브에이전트 요청] ' : '') + visible(opts.title ?? `${toolName} 실행 요청`);
    write(
      '\n' +
        (dangerous ? chalk.bgRed.white.bold(' 위험 ') + ' ' : chalk.yellow.bold('? ')) +
        chalk.bold(title) +
        '\n' +
        describeToolInput(toolName, input).replace(/^/gm, '  ') +
        '\n' +
        (shell.reasons.length ? (dangerous ? chalk.red : chalk.yellow)(`  확인 필요: ${shell.reasons.map(visible).join(' · ')}\n`) : '') +
        (sensitive ? chalk.yellow('  확인 필요: 자격 증명 파일이거나 .git 내부입니다. 자동 승인 모드에서도 매번 확인합니다.\n') : '') +
        (opts.decisionReason ? chalk.dim(`  사유: ${visible(opts.decisionReason)}\n`) : '') +
        (contextual ? chalk.cyan(`  문맥 판정: ASK · ${visible(contextual.reason)} · ${contextual.record.actions.map(item => ACTION_LABELS[item.kind]).filter((v, i, a) => a.indexOf(v) === i).join(', ')} · ${contextual.id}\n`) : '') +
        (isShell ? chalk.dim('  ※ 셸 명령은 작업 디렉터리 격리가 적용되지 않습니다(샌드박스 비활성 시).\n') : ''),
    );
    const autoFile = !!contextual && isWrite && !dangerous && !sensitive;
    const always = dangerous || sensitive || (contextual && isShell && shell.risk !== 'safe') ? '' : isShell ? ' / a=이 명령 세션 동안 허용' : autoFile ? ' / a=이 파일 세션 동안 허용' : isWrite && deps.allowModeChange !== false && !fromSubagent && mode !== 'auto' ? ' / a=편집 자동승인 모드로 전환' : '';
    const question = chalk.bold(`  허용할까요? [y=허용 / n=거부${always}] `);
    for (;;) {
      if (opts.signal.aborted) return { behavior: 'deny', message: '중단됨', interrupt: true };
      const context: ApprovalContext = {
        toolName, title, description: stripVTControlCharacters(describeToolInput(toolName, input)), dangerous, sensitive, fromSubagent,
        reasons: [...shell.reasons.map(visible), ...(sensitive ? ['자격 증명 파일이거나 .git 내부입니다.'] : [])],
        decisionReason: opts.decisionReason ? visible(opts.decisionReason) : undefined, allowAlways: !!always,
      };
      const ans = (contextual && engine?.hasApprovalListeners()
        ? await askWithExternal(engine, contextual, toolName, dangerous, question, deps.ask, opts.signal, context)
        : await deps.ask(question, opts.signal, context)).trim().toLowerCase();
      if (opts.signal.aborted) return { behavior: 'deny', message: '중단됨', interrupt: true };
      if (deps.guard.targetsOf(toolName, input).some(item => !deps.guard.allows(item) || isProtectedPath(item))) return { behavior: 'deny', message: '승인 대기 중 경로가 변경되어 거부했습니다.' };
      if ((isShell || isWrite || externalMcp) && deps.state.mode === 'plan') return { behavior: 'deny', message: PLAN_DENY };
      if (ans === 'y' || ans === 'yes') { if (contextual) engine?.recordAnswer(contextual.id, 'allowed', 'terminal'); return { behavior: 'allow', updatedInput: input }; }
      if (ans === 'a' && always) {
        if (contextual) engine?.recordAnswer(contextual.id, 'allowed', 'terminal');
        if (isShell && contextual) {
          const grant = engine?.grantFromPrompt(contextual, 'terminal');
          write(chalk.dim(grant ? `  ⎿ 세션 허용 추가 ${grant.id}\n` : '  ⎿ 이 명령은 세션 허용으로 만들 수 없어 이번 한 번만 허용해요.\n'));
        } else if (isShell) deps.state.allowedCommands.add(command);
        else if (autoFile) {
          const grant = engine?.grantFromPrompt(contextual!, 'terminal');
          if (grant) write(chalk.dim(`  ⎿ 세션 허용 추가 ${grant.id}\n`));
        } else if (isWrite) {
          deps.state.mode = 'acceptEdits';
          deps.onModeChange?.('acceptEdits');
        }
        return { behavior: 'allow', updatedInput: input };
      }
      if (ans === 'n' || ans === 'no' || ans === '') {
        if (contextual) engine?.recordAnswer(contextual.id, 'denied', 'terminal');
        return { behavior: 'deny', message: '사용자가 이 작업을 거부했습니다. 다른 방법을 제안하거나 사용자에게 확인하세요.' };
      }
    }
  });
}
