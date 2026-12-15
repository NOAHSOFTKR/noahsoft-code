// Remote-controllable sessions. HeadlessSession runs an AgentSession on the host without a
// terminal and keeps running when every client disconnects. The existing permission policy,
// cost tracking, Steer, background tasks and turn evidence are reused unchanged.
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { AgentSession, type AgentStreamEvent, type CommandEvidence } from '../../agent.js';
import { redactSecrets } from '../../auth.js';
import type { ResolvedConfig } from '../../config.js';
import { BudgetExceededError, CostTracker } from '../../cost.js';
import { newPermissionState, parsePermissionMode, PathGuard, permissionRank, type ApprovalContext, type CvpPermissionMode, type PermissionState } from '../../permissions.js';
import { TurnHistory, TURN_HISTORY_LIMIT, type TurnRecord } from '../../turn-history.js';
import { captureTurnFiles, compareTurnFiles, worktreeDiff } from '../../worktree-diff.js';
import type { ApprovalView, QueueEntryView, SessionEvent, SessionStatus, SessionView, UsageView } from '../shared/protocol.js';
import type { ApprovalBroker } from './approvals.js';
import { EventLog } from './events.js';

export class RemoteError extends Error {
  constructor(readonly code: import('../shared/protocol.js').ErrorCode, message: string) { super(message); }
}

/**
 * Normalizes remote prompt text the same way the terminal input does (VT sequences and control
 * characters removed) and refuses anything that would run as a slash command after that.
 */
export function remotePromptText(text: string, kind: 'prompt' | 'steer' = 'prompt'): string {
  const value = stripVTControlCharacters(text).replace(/\r\n|\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
  if (!value) throw new RemoteError('bad_request', '빈 프롬프트입니다.');
  if (value.startsWith('/')) throw new RemoteError('policy', kind === 'steer' ? 'Steer에는 일반 프롬프트만 보낼 수 있습니다.' : '원격에서는 슬래시 명령을 실행할 수 없습니다.');
  return value;
}

/** Queue entries as sent to devices: long prompts are shortened for display. */
export function queueForView(queue: readonly QueueEntryView[]): QueueEntryView[] {
  return queue.map(q => q.text.length > 2000 ? { ...q, text: `${q.text.slice(0, 2000)}…` } : { ...q });
}

export interface TurnSummary { turnNumber: number; commands: CommandEvidence[]; changedFiles: string[]; patch?: string; limited?: boolean }

export interface RemoteSession {
  readonly id: string;
  readonly kind: 'headless' | 'attached';
  readonly log: EventLog;
  view(): SessionView;
  prompt(text: string, by: string): QueueEntryView;
  steer(text: string, by: string): { accepted: boolean; reason?: string; steerId?: string };
  interrupt(by: string): Promise<void>;
  setMode(mode: CvpPermissionMode, by: string): void;
  queueList(): { queue: QueueEntryView[]; paused: boolean };
  queueRemove(entryId: string): void;
  queueMove(entryId: string, index: number): void;
  queueClear(): void;
  queuePause(paused: boolean): void;
  approvals(): ApprovalView[];
  tasks(): unknown;
  task(taskId: string): Promise<unknown>;
  stopTask(taskId: string): Promise<unknown>;
  usage(): UsageView;
  diff(): Promise<{ text: string; truncated: boolean }>;
  turns(): TurnSummary[];
  emergencyStop(by: string): Promise<void>;
  close(): Promise<void>;
}

export interface PersistedSession {
  id: string;
  title: string;
  sdkSessionId?: string;
  model: string;
  mode: CvpPermissionMode;
  cwd: string;
  queue: QueueEntryView[];
  queuePaused: boolean;
  createdAt: number;
  lastActivityAt: number;
  /** True while a turn was executing. Seen after a restart, it marks the turn as interrupted. */
  running: boolean;
}

export interface SessionAuth { apiKey?: string; federation?: Record<string, string> }

export const MAX_QUEUE = 100;

export function usageOf(tracker: CostTracker): UsageView {
  const totals = tracker.totals();
  return {
    sessionCostUsd: tracker.sessionCost,
    limitUsd: tracker.limitUsd,
    remainingUsd: tracker.remainingUsd,
    usageIncomplete: !!tracker.ledger.usageIncomplete,
    turns: tracker.ledger.turns,
    tokens: { input: totals.input, output: totals.output, cacheRead: totals.cacheRead, cacheWrite: totals.cacheWrite },
    byModel: Object.fromEntries(Object.entries(tracker.ledger.byModel).map(([m, t]) => [m, { inputTokens: t.inputTokens, outputTokens: t.outputTokens, cacheReadTokens: t.cacheReadTokens, cacheWriteTokens: t.cacheWriteTokens, costUsd: t.costUsd }])),
    budgetExceeded: tracker.sessionCost >= tracker.limitUsd,
  };
}

/** Maps AgentSession stream events to protocol events. */
export function toSessionEvent(e: AgentStreamEvent): SessionEvent {
  switch (e.type) {
    case 'text': return { kind: 'text', text: e.text };
    case 'tool_use': return { kind: 'tool_use', toolId: e.id, name: e.name, summary: e.summary };
    case 'tool_result': return { kind: 'tool_result', toolId: e.id, isError: e.isError, preview: e.preview };
    case 'notice': return { kind: 'notice', text: e.text };
    case 'api_error': return { kind: 'error', message: `API 오류 [${e.category}]: ${e.message}` };
    case 'permission': return { kind: 'permission', tool: e.tool, decision: { decision: e.decision, engine: 'policy', reasons: e.reason ? [e.reason] : [] } };
  }
}

export async function boundedDiff(cwd: string, max = 200_000): Promise<{ text: string; truncated: boolean }> {
  const text = stripVTControlCharacters(await worktreeDiff(cwd));
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

export function summarizeTurns(records: Map<number, TurnRecord>, apiKey?: string): TurnSummary[] {
  return [...records].map(([turnNumber, r]) => ({
    turnNumber,
    commands: r.commands.map(c => ({ ...c, command: redactSecrets(c.command, apiKey), output: c.output && redactSecrets(c.output, apiKey) })),
    changedFiles: r.diff?.paths ?? [],
    patch: r.diff?.patch && redactSecrets(r.diff.patch, apiKey).slice(0, 200_000),
    limited: r.diff?.limited,
  }));
}

export interface HeadlessSessionOptions {
  id?: string;
  title: string;
  cfg: ResolvedConfig;
  auth: SessionAuth;
  model: string;
  /** Requested mode; must not exceed `ceiling`. */
  mode: CvpPermissionMode;
  /** Host-side permission ceiling (from the host's own configuration). */
  ceiling: CvpPermissionMode;
  supervised: boolean;
  broker: ApprovalBroker;
  restored?: PersistedSession;
  onChange: () => void;
  /** Saves host state now; false when it could not be written. */
  persistNow?: () => boolean;
  audit: (event: string, fields: Record<string, unknown>) => void;
  /** Test hook: replace AgentSession construction. */
  createAgent?: (options: ConstructorParameters<typeof AgentSession>[0]) => AgentSession;
}

export class HeadlessSession implements RemoteSession {
  readonly id: string;
  readonly kind = 'headless' as const;
  readonly log: EventLog;
  readonly title: string;
  private agent?: AgentSession;
  private tracker: CostTracker;
  private readonly permState: PermissionState;
  private readonly guard: PathGuard;
  private queue: QueueEntryView[] = [];
  private paused = false;
  private running = false;
  private closed = false;
  private model: string;
  private sdkSessionId?: string;
  private readonly createdAt: number;
  private lastActivityAt: number;
  private recoveryNote?: string;
  private budgetExceeded = false;
  private shuttingDown = false;
  private turnRecords = new Map<number, TurnRecord>();
  private turnNumber = 0;
  private history?: TurnHistory;

  constructor(private readonly o: HeadlessSessionOptions) {
    const r = o.restored;
    this.id = r?.id ?? o.id ?? randomUUID();
    this.title = r?.title ?? o.title;
    this.log = new EventLog(this.id);
    if (permissionRank(o.mode) > permissionRank(o.ceiling)) throw new RemoteError('policy', `요청한 권한 모드(${o.mode})가 호스트 상한(${o.ceiling})을 넘습니다.`);
    this.permState = newPermissionState(o.mode, o.mode === 'fullbypass' && o.supervised);
    this.guard = new PathGuard(o.cfg.cwd, o.cfg.additionalDirectories);
    this.model = r?.model ?? o.model;
    this.sdkSessionId = r?.sdkSessionId;
    this.createdAt = r?.createdAt ?? Date.now();
    this.lastActivityAt = r?.lastActivityAt ?? this.createdAt;
    this.tracker = new CostTracker(this.sdkSessionId, o.cfg.maxSessionCostUsd, o.cfg.pricing);
    this.bindHistory();
    if (r) {
      this.queue = r.queue.slice(0, MAX_QUEUE);
      this.paused = r.queuePaused;
      if (r.running) {
        // The turn in flight when the host stopped is NOT replayed. Waiting prompts stay paused.
        this.recoveryNote = '호스트가 요청 실행 중에 종료되었습니다. 진행 중이던 요청과 명령은 다시 실행하지 않았습니다. 대기열은 일시 정지 상태로 보존됩니다.';
        this.paused = this.queue.length > 0 || this.paused;
      }
    }
    this.budgetExceeded = this.tracker.sessionCost >= this.tracker.limitUsd;
  }

  private bindHistory() {
    if (!this.sdkSessionId) return;
    this.history = new TurnHistory(this.sdkSessionId);
    try { this.turnRecords = this.history.load(); } catch { this.turnRecords = new Map(); }
    this.turnNumber = [...this.turnRecords.keys()].at(-1) ?? 0;
  }

  private emit(event: SessionEvent) { this.log.push(event); }
  private changed() { this.lastActivityAt = Date.now(); this.emit({ kind: 'state', session: this.view() }); this.o.onChange(); }
  private queueChanged() { this.emit({ kind: 'queue', queue: queueForView(this.queue), paused: this.paused }); this.changed(); }

  status(): SessionStatus {
    if (this.closed) return 'stopped';
    if (this.agent?.dead) return 'dead';
    if (this.running) return this.o.broker.count(this.id) ? 'waiting_approval' : 'running';
    if (this.budgetExceeded) return 'budget_exceeded';
    if (this.recoveryNote) return 'interrupted';
    return 'idle';
  }

  view(): SessionView {
    return {
      sessionId: this.id, kind: this.kind, title: this.title, status: this.status(), sdkSessionId: this.sdkSessionId ?? this.agent?.sessionId,
      model: this.agent?.activeModel ?? this.model, permissionMode: this.permState.mode, permissionCeiling: this.o.ceiling, cwd: this.o.cfg.cwd,
      queueLength: this.queue.length, queuePaused: this.paused, pendingApprovals: this.o.broker.count(this.id),
      runningTasks: this.agent ? this.agent.listTasks().filter(t => t.status === 'running').length : 0,
      createdAt: this.createdAt, lastActivityAt: this.lastActivityAt, recovered: !!this.o.restored, recoveryNote: this.recoveryNote,
      costUsd: this.tracker.sessionCost, epoch: this.log.epoch, seq: this.log.seq,
    };
  }

  persisted(): PersistedSession {
    return { id: this.id, title: this.title, sdkSessionId: this.sdkSessionId ?? this.agent?.sessionId, model: this.model, mode: this.permState.mode, cwd: this.o.cfg.cwd,
      queue: [...this.queue], queuePaused: this.paused, createdAt: this.createdAt, lastActivityAt: this.lastActivityAt, running: this.running };
  }

  private ensureAgent(): AgentSession {
    if (this.agent && !this.agent.dead) return this.agent;
    const previous = this.agent;
    if (previous) void previous.close().catch(() => undefined);
    const options: ConstructorParameters<typeof AgentSession>[0] = {
      apiKey: this.o.auth.apiKey, federation: this.o.auth.federation, model: this.model, effort: this.o.cfg.effort,
      subagentTools: this.o.cfg.subagentTools, subagentMaxTurns: this.o.cfg.subagentMaxTurns, subagentIdleSeconds: this.o.cfg.subagentIdleSeconds,
      cwd: this.o.cfg.cwd, resume: this.sdkSessionId, tracker: this.tracker, guard: this.guard, permState: this.permState,
      ask: (question, signal, context) => this.ask(question, signal, context),
      sandbox: this.o.cfg.sandbox, raw: true, quiet: true, out: () => undefined,
      onEvent: e => this.emit(toSessionEvent(e)),
      onBackgroundUpdate: () => this.changed(),
    };
    this.agent = this.o.createAgent ? this.o.createAgent(options) : new AgentSession(options);
    return this.agent;
  }

  /** Approval prompts from the existing policy. Non-approval questions get no remote answer. */
  private async ask(_question: string, signal?: AbortSignal, context?: ApprovalContext): Promise<string> {
    if (!context) return 'n';
    this.changed();
    try { return await this.o.broker.request(this.id, context, signal); }
    finally { this.changed(); }
  }

  prompt(text: string, by: string): QueueEntryView {
    if (this.closed) throw new RemoteError('conflict', '종료된 세션입니다.');
    // Slash commands could change modes or budgets: they stay local-only.
    const value = remotePromptText(text);
    if (this.queue.length >= MAX_QUEUE) throw new RemoteError('busy', '대기열이 가득 찼습니다.');
    const entry: QueueEntryView = { id: randomUUID(), text: value, source: 'remote', by, at: Date.now() };
    this.queue.push(entry);
    this.recoveryNote = undefined;
    this.queueChanged();
    this.pump();
    return entry;
  }

  private pump() {
    if (this.running || this.paused || this.closed || this.shuttingDown || !this.queue.length) return;
    const entry = this.queue.shift()!;
    this.running = true;
    this.queueChanged();
    // Record "running" durably before the turn starts, so a crash can never make it look queued
    // (and so re-run) after a restart. If that cannot be saved, the turn does not start.
    if (this.o.persistNow && !this.o.persistNow()) {
      this.running = false;
      this.queue.unshift(entry);
      this.paused = true;
      this.emit({ kind: 'error', message: '호스트 상태를 저장할 수 없어 요청을 시작하지 않았습니다. 디스크 공간·권한을 확인한 뒤 대기열을 재개하세요.' });
      this.queueChanged();
      return;
    }
    void this.runTurn(entry).finally(() => {
      this.running = false;
      try { this.changed(); this.pump(); }
      catch (error) { this.o.audit('session.pump_failed', { session: this.id, error: error instanceof Error ? error.message : String(error) }); }
    });
  }

  /** Host shutdown: no further queued prompt may start. The queue itself is kept as it is. */
  beginShutdown() { this.shuttingDown = true; }

  private async runTurn(entry: QueueEntryView) {
    const turnId = entry.id;
    const started = Date.now();
    this.emit({ kind: 'turn_start', turnId, text: entry.text, source: entry.source, by: entry.by });
    this.o.audit('session.turn_start', { session: this.id, turn: turnId, by: entry.by });
    let before: Awaited<ReturnType<typeof captureTurnFiles>>;
    try {
      this.tracker.assertWithinBudget();
      const agent = this.ensureAgent();
      before = await captureTurnFiles(this.o.cfg.cwd).catch(() => undefined);
      const outcome = await agent.send(entry.text);
      if (agent.sessionId && agent.sessionId !== this.sdkSessionId) { this.sdkSessionId = agent.sessionId; this.bindHistory(); }
      const after = before ? await captureTurnFiles(this.o.cfg.cwd).catch(() => undefined) : undefined;
      const diff = before && after ? await compareTurnFiles(before, after).catch(() => undefined) : undefined;
      const commands = [...(outcome.commandEvidence ?? [])];
      const record: TurnRecord = { diff, commands };
      let number = this.turnNumber + 1;
      try { if (this.history) number = this.history.append(record, number, this.o.auth.apiKey ?? ''); } catch { /* kept in memory */ }
      this.turnNumber = number;
      this.turnRecords.set(number, record);
      if (this.turnRecords.size > TURN_HISTORY_LIMIT) this.turnRecords.delete(this.turnRecords.keys().next().value!);
      this.emit({ kind: 'turn_end', turnId, ok: !outcome.error, error: outcome.error, turnCostUsd: outcome.turnCostUsd, durationMs: Date.now() - started,
        turnNumber: number, commands: commands.length, failedCommands: commands.filter(c => c.status === 'failure').length, changedFiles: diff?.paths.length });
      this.o.audit('session.turn_end', { session: this.id, turn: turnId, ok: !outcome.error, cost: outcome.turnCostUsd });
      if (this.tracker.sessionCost >= this.tracker.limitUsd) this.onBudgetExceeded();
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        // The prompt never reached the model: keep it at the front, paused.
        this.queue.unshift(entry);
        this.onBudgetExceeded();
        this.emit({ kind: 'turn_end', turnId, ok: false, error: error.message, turnCostUsd: 0, durationMs: Date.now() - started });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        this.emit({ kind: 'error', message: redactSecrets(message, this.o.auth.apiKey) });
        this.emit({ kind: 'turn_end', turnId, ok: false, error: redactSecrets(message, this.o.auth.apiKey), turnCostUsd: 0, durationMs: Date.now() - started });
      }
    }
  }

  private onBudgetExceeded() {
    this.budgetExceeded = true;
    this.paused = true;
    this.emit({ kind: 'budget_exceeded', spentUsd: this.tracker.sessionCost, limitUsd: this.tracker.limitUsd });
    this.o.audit('session.budget_exceeded', { session: this.id, spent: this.tracker.sessionCost, limit: this.tracker.limitUsd });
    this.queueChanged();
  }

  steer(text: string, by: string) {
    const agent = this.agent;
    let value: string;
    try { value = remotePromptText(text, 'steer'); } catch (e) { return { accepted: false, reason: (e as Error).message }; }
    const reason = agent ? agent.steerUnavailableReason() : '실행 중인 요청이 없어요.';
    if (reason || !agent) return { accepted: false, reason };
    let steerId: string | undefined;
    const accepted = agent.steer(value, (id, status) => { steerId ??= id; this.emit({ kind: 'steer', steerId: id, status }); });
    if (accepted) this.o.audit('session.steer', { session: this.id, by });
    return { accepted, steerId, reason: accepted ? undefined : 'Steer를 보낼 수 없습니다.' };
  }

  async interrupt(by: string) {
    this.o.audit('session.interrupt', { session: this.id, by });
    await this.agent?.interrupt();
  }

  setMode(mode: CvpPermissionMode, by: string) {
    const next = parsePermissionMode(mode);
    // Remote clients may only tighten the policy, never relax it.
    if (permissionRank(next) > permissionRank(this.permState.mode)) throw new RemoteError('policy', `원격에서는 권한 모드를 더 넓힐 수 없습니다(현재 ${this.permState.mode}).`);
    this.permState.mode = next;
    this.o.audit('session.mode', { session: this.id, by, mode: next });
    this.changed();
  }

  queueList() { return { queue: queueForView(this.queue), paused: this.paused }; }
  queueRemove(entryId: string) {
    const index = this.queue.findIndex(e => e.id === entryId);
    if (index < 0) throw new RemoteError('not_found', '대기열 항목이 없습니다.');
    this.queue.splice(index, 1);
    this.queueChanged();
  }
  queueMove(entryId: string, index: number) {
    const from = this.queue.findIndex(e => e.id === entryId);
    if (from < 0) throw new RemoteError('not_found', '대기열 항목이 없습니다.');
    const [entry] = this.queue.splice(from, 1);
    this.queue.splice(Math.min(index, this.queue.length), 0, entry);
    this.queueChanged();
  }
  queueClear() { this.queue = []; this.queueChanged(); }
  queuePause(paused: boolean) {
    if (!paused && this.budgetExceeded && this.tracker.sessionCost >= this.tracker.limitUsd) throw new RemoteError('budget_exceeded', '세션 예산 한도에 도달했습니다. 호스트에서 예산을 변경해야 합니다.');
    this.paused = paused;
    if (!paused) this.recoveryNote = undefined;
    this.queueChanged();
    this.pump();
  }

  approvals() { return this.o.broker.list(this.id); }
  tasks() { return this.agent?.listTasks() ?? []; }
  async task(taskId: string) { if (!this.agent) throw new RemoteError('not_found', '작업이 없습니다.'); return this.agent.taskStatus(taskId); }
  async stopTask(taskId: string) { if (!this.agent) throw new RemoteError('not_found', '작업이 없습니다.'); return this.agent.stopTask(taskId); }
  usage() { return usageOf(this.tracker); }
  diff() { return boundedDiff(this.o.cfg.cwd); }
  turns() { return summarizeTurns(this.turnRecords, this.o.auth.apiKey); }

  async emergencyStop(by: string) {
    this.paused = true;
    this.o.broker.denyAll('emergency_stop', this.id);
    await this.agent?.interrupt().catch(() => undefined);
    for (const t of this.agent?.listTasks() ?? []) {
      if (t.status === 'running') await this.agent!.stopTask(t.task_id).catch(() => undefined);
    }
    this.emit({ kind: 'notice', text: `비상 중단: ${by}` });
    this.queueChanged();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.paused = true;
    this.o.broker.denyAll('session_closed', this.id);
    await this.agent?.close().catch(() => undefined);
    this.log.flushText();
    this.changed();
  }
}
