import { randomUUID } from 'node:crypto';
import { query, type CanUseTool, type Options, type Query, type SDKMessage, type SDKUserMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import chalk from 'chalk';
import { RuntimeStatus } from './runtime-status.js';
import { BackgroundTasks } from './background-tasks.js';
import { TodoList, todoServer } from './todos.js';
import { AgentTools } from './agent-tools.js';
import { subagentDefinitions } from './subagents.js';
import { buildAgentEnv, redactSecrets } from './auth.js';
import { loadMcpServers } from './mcp.js';
import { CostTracker, type SdkModelUsage } from './cost.js';
import { classifyAgentError } from './errors.js';
import { enabledTools, makeCanUseTool, pathGuardHook, PathGuard, PermissionQueue, type Asker, type CvpPermissionMode, type PermissionState } from './permissions.js';
import { MarkdownStream, Spinner, ui } from './render.js';

/** 스트리밍 입력용 비동기 큐 */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;
  push(m: SDKUserMessage): void {
    if (this.closed) throw new Error('세션 입력이 이미 닫혔습니다.');
    const w = this.waiters.shift();
    if (w) w({ value: m, done: false });
    else this.items.push(m);
  }
  close(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const m = this.items.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** unconfirmed: 처리 여부를 확인하지 못함(늦게 반영될 수 있음). failed: 세션이 끝나 반영되지 않음. */
export type SteerReceiptStatus = 'pending' | 'same-turn' | 'follow-up' | 'unconfirmed' | 'failed';
export type SteerReceipt = (id: string, status: SteerReceiptStatus) => void;

export interface AgentSessionOptions {
  /** 턴 종료 뒤 Steer 처리 확인을 기다리는 시간(ms). 기본 15초. */
  steerConfirmMs?: number;
  /** 서브에이전트 턴 한도(0=없음)와 무응답 한도(초, 0=끔). 생략하면 기본값. */
  subagentMaxTurns?: number;
  subagentIdleSeconds?: number;
  apiKey?: string;
  federation?: Record<string, string>;
  model: string;
  effort?: Options['effort'];
  subagentTools?: boolean;
  cwd: string;
  resume?: string;
  continueLast?: boolean;
  tracker: CostTracker;
  guard: PathGuard;
  permState: PermissionState;
  ask?: Asker;
  sandbox: boolean;
  raw: boolean;
  out?: (s: string) => void;
  /** 결과 출력 없이 조용히(-p --json) */
  quiet?: boolean;
  reviewOnly?: boolean;
  onBackgroundUpdate?: () => void;
  onModeChange?: (mode: CvpPermissionMode) => void;
  /** 구조화된 진행 이벤트(원격 제어용). 터미널 출력(out)과 별도로 같은 내용을 전달한다. */
  onEvent?: (event: AgentStreamEvent) => void;
}

/** 원격 클라이언트가 화면을 그리는 데 쓰는 구조화 이벤트. 문자열은 비밀값을 가린 뒤 전달된다. */
export type AgentStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; summary: string }
  | { type: 'tool_result'; id: string; isError: boolean; preview: string }
  | { type: 'notice'; text: string }
  | { type: 'api_error'; category: string; message: string }
  | { type: 'permission'; tool: string; decision: 'ALLOW' | 'DENY'; reason?: string };

export interface CommandEvidence {
  command: string;
  status: 'success' | 'failure' | 'unknown';
  exitCode?: number;
  output?: string;
}

export interface TurnOutcome {
  commandEvidence?: readonly CommandEvidence[];
  result?: SDKResultMessage;
  turnCostUsd: number;
  error?: string;
}

function toolSummary(name: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  let s = '';
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      s = pick('command');
      break;
    case 'Agent':
    case 'Task':
      s = `${pick('subagent_type')}: ${pick('description')}`;
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
      s = pick('file_path');
      break;
    case 'Glob':
      s = pick('pattern');
      break;
    case 'Grep':
      s = `${pick('pattern')}${input.path ? ` in ${pick('path')}` : ''}`;
      break;
    default:
      s = JSON.stringify(input);
  }
  s = s.replace(/\s+/g, ' ');
  return s.length > 100 ? s.slice(0, 100) + '…' : s;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('');
  }
  return '';
}

/**
 * Claude Agent SDK query() 를 스트리밍 입력 모드로 감싼 다중 턴 세션.
 */
export class AgentSession {
  private q: Query | undefined;
  private agentTools?: AgentTools;
  private permissionQueue = new PermissionQueue();
  private turnStartCost = 0;
  readonly runtimeStatus = new RuntimeStatus();
  readonly todos = new TodoList();
  private backgroundTasks = new BackgroundTasks();
  private turnStartedAt = 0;
  private contextQueryUnavailable = false;
  private nativeUsagePending = false;
  private input = new InputQueue();
  private pending: { id: string; resolve: (o: TurnOutcome) => void } | undefined;
  private steerIds = new Map<string, SteerReceipt | undefined>();
  private rootResultReceived = false;
  private turnError: string | undefined;
  private canSteer = false;
  private steerReceiptTimer?: ReturnType<typeof setTimeout>;
  /** 턴이 끝날 때까지 확인되지 않은 Steer. 뒤늦게 결과가 오면 '읽음'으로 바꾼다. */
  private lateSteers = new Map<string, SteerReceipt | undefined>();
  private loop: Promise<void> | undefined;
  private spinner: Spinner;
  private md: MarkdownStream;
  private out: (s: string) => void;
  private toolNames = new Map<string, string>();
  private printedHeader = false;
  sessionId: string | undefined;
  apiKeySource: string | undefined;
  activeModel: string;
  sdkVersion: string | undefined;
  tools: string[] = [];
  dead: string | undefined;
  busy = false;
  lastText = '';

  constructor(private o: AgentSessionOptions) {
    const emit = o.out ?? ((s: string) => process.stdout.write(s));
    // 모델이 키를 그대로 되풀이해도 화면과 기록에는 가린 값만 남긴다(한 번에 출력되는 범위 안에서).
    this.out = (s) => emit(o.federation || (o.apiKey && s.includes(o.apiKey)) ? redactSecrets(s, o.apiKey) : s);
    this.spinner = new Spinner(o.out ? { isTTY: false } as NodeJS.WriteStream : process.stdout);
    this.md = new MarkdownStream(this.out, o.raw);
    this.activeModel = o.model;
    this.sessionId = o.resume;
    if(o.resume)this.todos.bind(o.resume);
  }

  private emit(event: AgentStreamEvent): void {
    if (!this.o.onEvent) return;
    const clean = (text: string) => redactSecrets(text, this.o.apiKey);
    try {
      switch (event.type) {
        case 'text': case 'notice': this.o.onEvent({ ...event, text: clean(event.text) }); return;
        case 'tool_use': this.o.onEvent({ ...event, summary: clean(event.summary) }); return;
        case 'tool_result': this.o.onEvent({ ...event, preview: clean(event.preview) }); return;
        case 'api_error': this.o.onEvent({ ...event, message: clean(event.message) }); return;
        case 'permission': this.o.onEvent({ ...event, reason: event.reason && clean(event.reason) }); return;
      }
    } catch { /* 관찰자 오류가 세션을 멈추지 않게 한다. */ }
  }

  private readonly commands = new Map<string, CommandEvidence>();
  private readonly backgroundCommands = new Set<string>();

  private buildOptions(): Options {
    const { o } = this;
    const remaining = Math.max(0, o.tracker.limitUsd - o.tracker.sessionCost);
    if (o.reviewOnly) {
      return {
        model: o.model, effort: o.effort, cwd: o.cwd,
        env: { ...buildAgentEnv(o.apiKey, o.federation), ENABLE_TOOL_SEARCH: 'false' },
        tools: [], strictMcpConfig: true, mcpServers: {}, settingSources: [], persistSession: false,
        canUseTool: async () => ({ behavior: 'deny', message: 'Patch review has no tools.' }),
        systemPrompt: 'Review only the supplied patch. Respond in the language used by the user interface.',
        maxBudgetUsd: remaining > 0 ? remaining : 0.000001,
        includePartialMessages: true,
      };
    }
    this.agentTools ??= new AgentTools({ apiKey: o.apiKey, federation: o.federation, cwd: o.cwd, guard: o.guard, model: () => this.activeModel, effort: o.effort, tracker: o.tracker,
      permState: o.permState, queue: this.permissionQueue, ask: o.ask, sandbox: o.sandbox,
      beforePrompt: () => { this.spinner.stop(); this.md.flush(); }, write: this.out,
      agentsEnabled: !!o.subagentTools, maxTurns: o.subagentMaxTurns, idleMs: o.subagentIdleSeconds === undefined ? undefined : o.subagentIdleSeconds * 1000, tasks: this.backgroundTasks, todos: this.todos,
      notice: (text)=>this.notice(text),listTasks:()=>this.listTasks(),readTask:(id)=>this.taskStatus(id),stopTask:(id)=>this.stopTask(id),
    });
    return {
      model: o.model,
      effort: o.effort,
      cwd: o.cwd,
      env: { ...buildAgentEnv(o.apiKey, o.federation), ENABLE_TOOL_SEARCH: 'false' },
      resume: o.resume,
      continue: o.continueLast && !o.resume ? true : undefined,
      tools: o.subagentTools ? enabledTools().filter((name) => name !== 'Agent') : enabledTools(),
      mcpServers: {
        ...loadMcpServers(),
        ...(this.agentTools ? {
          cvp_agents: this.agentTools.server(),
          cvp_progress: todoServer(this.todos, 'main', (text) => this.notice(text)),
        } : {}),
      },
      agents: o.subagentTools ? undefined : subagentDefinitions(o.effort, o.subagentMaxTurns),
      disallowedTools: ['Agent(fork)'],
      // 파일 시스템 설정(~/.claude/settings.json, 프로젝트 .claude/)을 읽지 않음: 권한 규칙·훅·apiKeyHelper 격리
      settingSources: [],
      permissionMode: 'default',
      canUseTool: this.observeDecisions(makeCanUseTool({
        guard: o.guard,
        state: o.permState,
        queue: this.permissionQueue,
        ask: o.ask,
        beforePrompt: () => {
          this.spinner.stop();
          this.md.flush();
        },
        write: this.out,
        onModeChange: o.onModeChange,
      })),
      hooks: { PreToolUse: [{ hooks: [pathGuardHook(o.guard, o.permState)], onFailure: 'block' }] },
      additionalDirectories: o.guard.roots.slice(1),
      includePartialMessages: true,
      // SDK 자체 예산 한도(이번 query() 시작 이후 지출 기준) — CLI 사전 차단과 이중으로 적용
      maxBudgetUsd: remaining > 0 ? remaining : 0.000001,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append:
          (o.subagentTools ? 'Use the cvp_agents spawn_agent, send_message, and wait_agent tools for delegation. Spawn returns an ID; wait for completion before using the result or sending follow-up work. Set background=true to keep an agent running after your turn; list_tasks, task_status, and stop_task manage tasks. Workers may edit and execute commands under their assigned permission_mode, which cannot exceed your current mode. They cannot delegate. Assign non-overlapping files to concurrent workers. ' : '') +
          'You are running inside "CVP CLI", a terminal tool. Work only inside the current working directory unless the user explicitly asks otherwise. Answer in the user\'s language. Maintain an update_todos task list for multi-step work and update pending/in_progress/completed as you work so the user can see progress. Bash may run_in_background (on Windows it can invoke powershell.exe); use list_tasks/task_status/stop_task for session tasks. Use explorer for code research and reviewer for independent review when useful or requested. Wait for their report before answering. Subagents must obey the assigned permission policy. Avoid concurrent edits to the same files.',
      },
      sandbox: o.sandbox ? { enabled: true, failIfUnavailable: false } : undefined,
      stderr: process.env.CVP_DEBUG ? (d) => process.stderr.write(chalk.dim(d)) : undefined,
    };
  }

  /** 기존 정책의 최종 판단(허용/거부)을 바꾸지 않고 관찰만 한다. */
  private observeDecisions(canUseTool: CanUseTool): CanUseTool {
    if (!this.o.onEvent) return canUseTool;
    return async (toolName, input, opts) => {
      const result = await canUseTool(toolName, input, opts);
      if (result) this.emit({ type: 'permission', tool: toolName, decision: result.behavior === 'allow' ? 'ALLOW' : 'DENY', reason: result.behavior === 'deny' ? result.message : undefined });
      return result;
    };
  }

  start(): void {
    this.q = query({ prompt: this.input, options: this.buildOptions() });
    this.loop = this.consume().catch((err) => {
      this.dead = err instanceof Error ? err.message : String(err);
      this.finishTurn({ turnCostUsd: 0, error: this.dead });
    });
  }

  private finishTurn(o: TurnOutcome): void {
    this.spinner.stop();
    this.md.flush();
    this.busy = false;
    this.canSteer = false;
    this.rootResultReceived = false;
    this.turnError = undefined;
    this.interrupted = false;
    if (this.steerReceiptTimer) clearTimeout(this.steerReceiptTimer);
    this.steerReceiptTimer = undefined;
    if (!this.o.reviewOnly) this.o.permState.contextual?.endTurn(this.lastText);
    for (const [id, receipt] of this.steerIds) {
      if (!this.dead) this.lateSteers.set(id, receipt);
      receipt?.(id, this.dead ? 'failed' : 'unconfirmed');
    }
    this.steerIds.clear();
    while (this.lateSteers.size > 32) this.lateSteers.delete(this.lateSteers.keys().next().value!);
    const p = this.pending;
    this.pending = undefined;
    p?.resolve({ ...o, commandEvidence: [...this.commands.values()] });
    this.commands.clear();
    this.backgroundCommands.clear();
  }

  /** 프롬프트 전송 후 턴이 끝날 때까지 대기 */
  async send(text: string): Promise<TurnOutcome> {
    if (this.dead) throw new Error(`세션이 종료되었습니다: ${this.dead}`);
    if(this.pending)throw new Error('현재 요청이 아직 실행 중입니다.');
    this.o.tracker.assertWithinBudget();
    if (!this.q) this.start();
    this.turnStartCost = this.o.tracker.sessionCost;
    this.turnStartedAt = Date.now();
    this.busy = true;
    this.canSteer = !this.o.reviewOnly && !text.trimStart().startsWith('/');
    this.lastText = '';
    const id=randomUUID();
    // 사용자가 직접 입력한 요청만 권한 해석에 보낸다. 도구 판정은 해석이 끝날 때까지 기다린다.
    // auto가 아니면 모델을 호출하지 않고 기록만 해 두었다가 auto로 돌아올 때 해석한다(그 사이의 철회·금지를 놓치지 않도록).
    if (!this.o.reviewOnly && !text.trimStart().startsWith('/')) {
      void this.o.permState.contextual?.observeUserMessage(text, { source: 'prompt', interpret: this.o.permState.mode === 'auto' });
    }
    const done = new Promise<TurnOutcome>((resolve) => (this.pending = { id, resolve }));
    this.spinner.start('응답 대기 중… (Ctrl+C 중단)');
    this.input.push({
      type: 'user',
      uuid: id,
      message: { role: 'user', content: this.withPermissionReminder(text) },
      parent_tool_use_id: null,
    } as SDKUserMessage);
    return done;
  }

  private withPermissionReminder(text: string): string {
    if (this.o.reviewOnly) return text;
    // plan 모드에서는 모델이 실행 대신 계획을 세우도록 짧은 안내를 덧붙인다
    return this.o.permState.mode === 'plan' && !/^\/compact(?:\s|$)/.test(text)
        ? `${text}

[CVP CLI 안내: 현재 plan(읽기 전용) 모드입니다. 파일을 수정하거나 명령을 실행하지 말고, 필요한 파일을 읽은 뒤 구체적인 변경 계획을 제시하세요.]`
        : this.o.permState.mode === 'fullbypass' && !/^\/compact(?:\s|$)/.test(text) ? `${text}\n\n[CVP CLI: fullbypass 모드, 사용자 감독 확인됨. 위험 명령·작업 폴더 밖 파일 도구 접근도 자동 승인됩니다. 인증·예산·도구 구성 제한은 유지됩니다.]` : text;
  }

  steerUnavailableReason(): string | undefined {
    if (this.dead) return '세션이 종료됐어요.';
    if (!this.pending || !this.busy) return '실행 중인 요청이 없어요.';
    if (this.interrupted) return '현재 요청을 중단하는 중이에요.';
    if (!this.canSteer) return '현재 요청이 마무리 중이거나 추가 지시를 받을 수 없는 종류예요.';
    if (this.steerIds.size >= 16) return '처리 확인을 기다리는 추가 지시가 너무 많아요.';
    return undefined;
  }

  /** Submit directly to the SDK without stopping the active turn or draining the local FIFO. */
  steer(text: string, onReceipt?: SteerReceipt): boolean {
    const value = text.trim();
    if (this.steerUnavailableReason() || !value || value.startsWith('/')) return false;
    const id = randomUUID();
    try {
      this.o.tracker.assertWithinBudget();
      this.input.push({
        type: 'user',
        uuid: id,
        priority: 'next',
        client_composed: true,
        message: { role: 'user', content: this.withPermissionReminder(value) },
        parent_tool_use_id: null,
      } as SDKUserMessage);
    } catch (error) {
      this.out(ui.warn(`Steer 전송 실패: ${error instanceof Error ? error.message : String(error)}\n`));
      return false;
    }
    this.steerIds.set(id, onReceipt);
    onReceipt?.(id, 'pending');
    if (!this.o.reviewOnly) void this.o.permState.contextual?.observeUserMessage(value, { source: 'steer', assistantText: this.lastText || undefined, interpret: this.o.permState.mode === 'auto' });
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.q || !this.busy || this.interrupted) return;
    this.spinner.stop();
    this.md.flush();
    this.out(ui.warn('\n⏹ 실행 중단 요청됨…\n'));
    this.interrupted = true;
    try {
      await Promise.allSettled([this.q.interrupt(), this.agentTools?.stopForeground()]);
    } catch {
      /* 이미 끝난 경우 무시 */
    }
  }

  async setModel(model: string): Promise<void> {
    if (this.q) await this.q.setModel(model);
    this.o.model = model;
    this.activeModel = model;
    this.runtimeStatus.invalidate();
  }

  async close(): Promise<void> {
    this.canSteer = false;
    this.input.close();
    await this.agentTools?.close();
    await this.backgroundTasks.stopAll();
    try {
      this.q?.close();
    } catch {
      /* noop */
    }
    await this.loop?.catch(() => undefined);
    if(this.nativeUsagePending){this.o.tracker.ledger.usageIncomplete=true;this.o.tracker.addDelegated(0,{});}
  }

  private async consume(): Promise<void> {
    if (!this.q) return;
    for await (const msg of this.q) await this.handle(msg);
    if (this.pending) this.finishTurn({ turnCostUsd: 0, error: this.dead ?? '세션 프로세스가 종료되었습니다.' });
  }

  private async handle(msg: SDKMessage): Promise<void> {
    switch (msg.type) {
      case 'system':
        return this.handleSystem(msg as SDKMessage & { type: 'system' });
      case 'stream_event':
        if (msg.parent_tool_use_id) return;
        if (msg.user_message_uuid && this.steerIds.has(msg.user_message_uuid) && this.steerReceiptTimer) {
          clearTimeout(this.steerReceiptTimer);
          this.steerReceiptTimer = undefined;
        }
        return this.handleStream(msg.event as unknown as Record<string, any>);
      case 'assistant': {
        if (msg.parent_tool_use_id) return;
        for (const block of msg.message.content) {
          if (block.type === 'tool_use') {
            this.toolNames.set(block.id, block.name);
            if (this.pending && (block.name === 'Bash' || block.name === 'PowerShell') && this.commands.size < 50) {
              const input = block.input as Record<string, unknown>;
              if (typeof input.command === 'string') {
                this.commands.set(block.id, {
                  command: redactSecrets(input.command, this.o.apiKey).slice(0, 4000),
                  status: 'unknown',
                });
                if (input.run_in_background === true) this.backgroundCommands.add(block.id);
              }
            }
            this.emit({ type: 'tool_use', id: block.id, name: block.name, summary: toolSummary(block.name, block.input as Record<string, unknown>) });
            this.spinner.stop();
            this.md.flush();
            this.out(`${ui.tool('●')} ${chalk.bold(block.name)}${chalk.dim(`(${toolSummary(block.name, block.input as Record<string, unknown>)})`)}\n`);
          }
        }
        if (msg.error) {
          const text = msg.message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
          const e = classifyAgentError(msg.error, text);
          this.spinner.stop();
          this.lastApiError = e.category;
          this.emit({ type: 'api_error', category: e.category, message: e.message });
          this.out(ui.err(`\n✖ API 오류 [${e.category}]: ${e.message}\n`) + ui.dim(`  → ${e.hint}\n`));
        }
        return;
      }
      case 'user': {
        if (msg.parent_tool_use_id) return;
        const content = msg.message.content;
        if (!Array.isArray(content)) return;
        for (const block of content as unknown as Array<Record<string, any>>) {
          if (block.type !== 'tool_result') continue;
          const text = resultText(block.content).trim();
          const command = this.commands.get(block.tool_use_id);
          if (command) {
            const metadata = content.length === 1 ? msg.tool_use_result as { exitCode?: unknown; backgroundTaskId?: unknown } | undefined : undefined;
            const background = this.backgroundCommands.has(block.tool_use_id) || Boolean(metadata?.backgroundTaskId);
            if (!background) {
              command.status = block.is_error === true ? 'failure' : block.is_error === false ? 'success' : 'unknown';
              if (typeof metadata?.exitCode === 'number' && Number.isInteger(metadata.exitCode)) {
                command.exitCode = metadata.exitCode;
                if (command.status !== 'failure') command.status = metadata.exitCode === 0 ? 'success' : 'failure';
              }
            }
            command.output = redactSecrets(text, this.o.apiKey).slice(0, 8000);
          }
          this.emit({ type: 'tool_result', id: String(block.tool_use_id), isError: block.is_error === true, preview: text.slice(0, 2000) });
          const first = text.split('\n')[0] ?? '';
          const lines = text ? text.split('\n').length : 0;
          const label = block.is_error ? ui.err(`  ⎿ 실패: ${first.slice(0, 160)}`) : ui.dim(`  ⎿ 완료${lines ? ` (${lines}줄)` : ''}`);
          this.out(label + '\n');
        }
        this.spinner.start('작업 중… (Ctrl+C 중단)');
        return;
      }
      case 'result':
        return this.handleResult(msg);
      case 'rate_limit_event':
        if (msg.rate_limit_info.status === 'rejected') this.out(ui.err('\n✖ Rate Limit 거부됨. 잠시 후 다시 시도하세요.\n'));
        return;
      default:
        return;
    }
  }

  private handleSystem(msg: Record<string, any>): void {
    if (msg.parent_tool_use_id) return;
    this.runtimeStatus.observeSystem(msg);
    if(msg.subtype==='status'&&msg.status==='requesting')this.nativeUsagePending=true;
    if(this.backgroundTasks.observe('main',msg,(id)=>this.q!.stopTask(id))&&['task_started','task_notification'].includes(msg.subtype))this.notice(`Task ${msg.task_id}: ${msg.status??'started'}`);
    if (msg.subtype === 'status' && msg.status === 'compacting') {
      this.spinner.stop(); this.md.flush(); this.out(ui.dim('\nCompact: 압축 중…\n'));
    }
    if (msg.subtype === 'compact_boundary') {
      this.spinner.stop(); this.md.flush(); this.out(ui.dim(`\n압축 완료 (${msg.compact_metadata?.trigger ?? '미확인'})\n`));
    }
    if (msg.subtype === 'init') {
      this.sessionId = msg.session_id;
      this.apiKeySource = msg.apiKeySource;
      if (msg.model && this.activeModel !== msg.model) this.runtimeStatus.invalidate();
      this.activeModel = msg.model ?? this.activeModel;
      this.sdkVersion = msg.claude_code_version;
      this.tools = msg.tools ?? [];
      this.o.tracker.bindSession(msg.session_id);
      if (!this.o.reviewOnly) this.todos.bind(msg.session_id);
      if (!this.o.reviewOnly) this.o.permState.contextual?.bindSession(msg.session_id);
      if (msg.apiKeySource !== (this.o.federation ? 'none' : 'ANTHROPIC_API_KEY')) {
        this.dead = `설정된 인증 방식과 SDK 인증 출처가 일치하지 않습니다(apiKeySource=${msg.apiKeySource}).`;
        this.out(ui.err(`\n✖ ${this.dead}\n`));
        void this.q?.interrupt().catch(() => undefined);
        this.input.close();
      }
      return;
    }
    if (msg.subtype === 'api_retry') {
      const e = classifyAgentError(msg.error, undefined, msg.error_status);
      this.spinner.stop();
      this.out(ui.warn(`  ↻ API 재시도 ${msg.attempt}/${msg.max_retries} (${e.category}${msg.error_status ? ` ${msg.error_status}` : ''}), ${Math.round(msg.retry_delay_ms / 1000)}초 후\n`));
      this.spinner.start('재시도 대기 중…');
      return;
    }
    if (msg.subtype === 'permission_denied') {
      this.out(ui.warn(`  ⎿ 권한 거부됨: ${msg.tool_name}\n`));
    }
  }

  private handleStream(ev: Record<string, any>): void {
    switch (ev.type) {
      case 'message_start':
        this.nativeUsagePending=true;
        this.currentUsage = { ...(ev.message.usage ?? {}) };
        this.runtimeStatus.observeCache(this.currentUsage, this.turnStartedAt);
        this.o.tracker.onMessageStart(ev.message.id, ev.message.model, ev.message.usage);
        this.currentMessageId = ev.message.id;
        return;
      case 'content_block_start': {
        const t = ev.content_block?.type;
        if (t === 'thinking' || t === 'redacted_thinking') {
          this.spinner.stop();
          this.spinner.start('생각 중… (Ctrl+C 중단)');
        } else if (t === 'text') {
          this.spinner.stop();
          if (!this.printedHeader) {
            this.out(chalk.bold.blue('\n[Claude]\n'));
            this.printedHeader = true;
          }
        } else if (t === 'tool_use') {
          this.spinner.stop();
          this.md.flush();
        }
        return;
      }
      case 'content_block_delta':
        if (ev.delta?.type === 'text_delta') {
          this.spinner.stop();
          this.lastText += ev.delta.text;
          this.emit({ type: 'text', text: ev.delta.text });
          if (!this.o.quiet) this.md.push(ev.delta.text);
        }
        return;
      case 'content_block_stop':
        this.md.flush();
        return;
      case 'message_delta':
        this.currentUsage = { ...this.currentUsage, ...(ev.usage ?? {}) };
        this.runtimeStatus.observeCache(this.currentUsage, this.turnStartedAt);
        if (this.currentMessageId) this.o.tracker.onMessageDelta(this.currentMessageId, ev.usage);
        return;
      case 'message_stop':
        if (this.currentMessageId) this.o.tracker.onMessageStop(this.currentMessageId);
        this.currentMessageId = undefined;
        this.lastText += '\n';
        return;
    }
  }
  private currentMessageId: string | undefined;
  private currentUsage: Record<string,unknown> = {};
  private lastApiError: string | undefined;
  private interrupted = false;

  notice(text:string):void {this.emit({ type: 'notice', text });this.spinner.stop();this.md.flush();this.out(ui.dim(`\n${text}\n`));this.o.onBackgroundUpdate?.();}
  listTasks(){return [...(this.agentTools?.list().map(task=>({...task,task_id:task.agent_id,type:'agent'}))??[]),...this.backgroundTasks.list()];}
  async taskStatus(id:string){return this.agentTools?.has(id)?this.agentTools.wait(id,0):this.backgroundTasks.read(id);}
  async stopTask(id:string){return this.agentTools?.has(id)?this.agentTools.stopOne(id):this.backgroundTasks.stop(id);}

  async refreshRuntimeStatus(): Promise<void> {
    if (!this.q || this.contextQueryUnavailable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const context = await Promise.race([this.q.getContextUsage({ detail: 'summary' }), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('context summary timeout')), 1500); })]);
      this.runtimeStatus.observeContext(context);
    } catch {
      this.contextQueryUnavailable = true;
      this.runtimeStatus.clearContext();
    } finally { if (timer) clearTimeout(timer); }
  }

  private async handleResult(msg: SDKResultMessage): Promise<void> {
    const ids=msg.user_message_uuids??(msg.user_message_uuid?[msg.user_message_uuid]:[]);
    // Synthetic background turns have no client UUID, even when queued_turn_count is 0.
    // Only a matching send (or a session-scoped startup failure) may settle our waiter.
    const startupFailure=msg.subtype!=='success'&&!!msg.startup_failure_reason;
    const forOriginal = !!this.pending && ids.includes(this.pending.id);
    const forSteer = ids.some(id => this.steerIds.has(id));
    for (const id of ids) {
      if (!this.lateSteers.has(id)) continue;
      this.lateSteers.get(id)?.(id, 'follow-up');
      this.lateSteers.delete(id);
    }
    const forPending = !!this.pending && (forOriginal || forSteer || startupFailure);
    if (forPending) this.canSteer = false;
    if (!this.pending || forPending) await this.agentTools?.stopForeground();
    this.spinner.stop();
    this.md.flush();
    this.printedHeader = false;
    this.o.tracker.onResult(
      msg.session_id,
      msg.total_cost_usd,
      msg.modelUsage as unknown as Record<string, SdkModelUsage>,
    );
    this.nativeUsagePending=false;
    this.sessionId = msg.session_id;
    await this.refreshRuntimeStatus();
    let error: string | undefined;
    if (msg.subtype === 'error_max_budget_usd') {
      error = `SDK 예산 한도(maxBudgetUsd)에 도달하여 중단되었습니다. 세션 누적 $${this.o.tracker.sessionCost.toFixed(4)}`;
    } else if (this.interrupted) {
      error = '사용자가 실행을 중단했습니다.';
    } else if (msg.subtype !== 'success') {
      error = `실행 오류(${msg.subtype})`;
    } else if (msg.is_error) {
      const e = classifyAgentError(this.lastApiError, msg.result, msg.api_error_status ?? null);
      // 같은 오류를 assistant 메시지에서 이미 자세히 표시했다면 요약만
      error = this.lastApiError ? `요청 실패 [${e.category}]` : `[${e.category}] ${msg.result}\n  → ${e.hint}`;
    }
    this.lastApiError = undefined;
    if (!forPending) {
      this.notice('백그라운드 응답 처리 완료 · 비용 집계 갱신');
      return;
    }

    if (forOriginal) this.rootResultReceived = true;
    this.turnError ??= error;
    this.interrupted = false;
    for (const id of ids) {
      if (!this.steerIds.has(id)) continue;
      const receipt = this.steerIds.get(id);
      this.steerIds.delete(id);
      receipt?.(id, forOriginal ? 'same-turn' : 'follow-up');
    }
    const outcome = { result: msg, turnCostUsd: this.o.tracker.sessionCost - this.turnStartCost, error: this.turnError };
    if (startupFailure || (this.rootResultReceived && !this.steerIds.size)) {
      this.finishTurn(outcome);
      return;
    }
    if (this.rootResultReceived && this.steerIds.size && (msg.queued_turn_count ?? 0) === 0) {
      // Allow input already in transit to enter the runtime before treating it as unconfirmed.
      // The session stays open: the prompt is never replayed, and a late result still settles its receipt.
      if (this.steerReceiptTimer) clearTimeout(this.steerReceiptTimer);
      this.steerReceiptTimer = setTimeout(() => {
        this.out(ui.warn('\n⚠ Steer 처리 여부를 확인하지 못했어요. 세션은 유지돼요. 반영되지 않았다면 다시 보내 주세요.\n'));
        this.finishTurn(outcome);
      }, this.o.steerConfirmMs ?? 15_000);
    }
  }
}
