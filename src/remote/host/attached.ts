// Exposes the session of an interactive terminal (cvp --remote, /remote start) to remote devices.
// The REPL keeps ownership: prompts from devices enter the REPL's own queue, and approvals
// race between the terminal and devices (first valid answer wins).
import { randomUUID } from 'node:crypto';
import type { AgentSession, AgentStreamEvent, TurnOutcome } from '../../agent.js';
import type { CostTracker } from '../../cost.js';
import { parsePermissionMode, permissionRank, type ApprovalContext, type Asker, type CvpPermissionMode, type PermissionState } from '../../permissions.js';
import type { TurnRecord } from '../../turn-history.js';
import type { QueueEntryView, SessionView } from '../shared/protocol.js';
import type { ApprovalAnswer, ApprovalBroker } from './approvals.js';
import { EventLog } from './events.js';
import { boundedDiff, queueForView, RemoteError, remotePromptText, summarizeTurns, toSessionEvent, usageOf, type RemoteSession } from './session.js';

export interface AttachedSessionOptions {
  title: string;
  cwd: string;
  apiKey?: string;
  ceiling: CvpPermissionMode;
  permState: PermissionState;
  broker: ApprovalBroker;
  agent: () => AgentSession;
  tracker: () => CostTracker;
  /** Adds a prompt to the terminal's FIFO. */
  submit: (text: string) => void;
  queue: () => string[];
  turns: () => Map<number, TurnRecord>;
  interrupt: () => Promise<void>;
  /** Drops prompts waiting in the terminal queue (emergency stop). */
  dropQueued: () => number;
  onModeChange: () => void;
  /** Shows on the terminal that a remote device answered its approval prompt. */
  onRemoteAnswer?: (answer: ApprovalAnswer) => void;
  audit: (event: string, fields: Record<string, unknown>) => void;
}

export class AttachedSession implements RemoteSession {
  readonly id = randomUUID();
  readonly kind = 'attached' as const;
  readonly log = new EventLog(this.id);
  private readonly createdAt = Date.now();
  private lastActivityAt = Date.now();
  private running = false;
  private currentTurn?: string;

  constructor(private readonly o: AttachedSessionOptions) {}

  // --- hooks called by the REPL -------------------------------------------
  agentEvent(e: AgentStreamEvent) { this.log.push(toSessionEvent(e)); }

  turnStart(text: string) {
    this.running = true;
    this.currentTurn = randomUUID();
    this.lastActivityAt = Date.now();
    this.log.push({ kind: 'turn_start', turnId: this.currentTurn, text, source: 'local' });
    this.stateChanged();
  }

  turnEnd(outcome: TurnOutcome | undefined, error?: string, turnNumber?: number) {
    this.running = false;
    this.log.push({ kind: 'turn_end', turnId: this.currentTurn ?? randomUUID(), ok: !error && !outcome?.error, error: error ?? outcome?.error, turnCostUsd: outcome?.turnCostUsd ?? 0, turnNumber,
      commands: outcome?.commandEvidence?.length, failedCommands: outcome?.commandEvidence?.filter(c => c.status === 'failure').length });
    if (this.o.tracker().sessionCost >= this.o.tracker().limitUsd) this.log.push({ kind: 'budget_exceeded', spentUsd: this.o.tracker().sessionCost, limitUsd: this.o.tracker().limitUsd });
    this.stateChanged();
  }

  stateChanged() { this.lastActivityAt = Date.now(); this.log.push({ kind: 'state', session: this.view() }); }

  /** Approval asker: races the terminal prompt against remote devices. */
  ask(question: string, signal: AbortSignal | undefined, context: ApprovalContext | undefined, local: Asker): Promise<string> {
    if (!context) return local(question, signal);
    return this.o.broker.request(this.id, context, signal, sig => local(question, sig), answer => { if (answer.source === 'remote') this.o.onRemoteAnswer?.(answer); });
  }

  // --- RemoteSession ------------------------------------------------------
  view(): SessionView {
    const agent = this.o.agent();
    const tracker = this.o.tracker();
    const pending = this.o.broker.count(this.id);
    return {
      sessionId: this.id, kind: this.kind, title: this.o.title,
      status: agent.dead ? 'dead' : this.running ? (pending ? 'waiting_approval' : 'running') : tracker.sessionCost >= tracker.limitUsd ? 'budget_exceeded' : 'idle',
      sdkSessionId: agent.sessionId, model: agent.activeModel, permissionMode: this.o.permState.mode, permissionCeiling: this.o.ceiling, cwd: this.o.cwd,
      queueLength: this.o.queue().length, queuePaused: false, pendingApprovals: pending,
      runningTasks: agent.listTasks().filter(t => t.status === 'running').length, createdAt: this.createdAt, lastActivityAt: this.lastActivityAt,
      costUsd: tracker.sessionCost, epoch: this.log.epoch, seq: this.log.seq,
    };
  }

  private queueView(): QueueEntryView[] {
    return queueForView(this.o.queue().map(text => ({ id: randomUUID(), text, source: 'local', at: Date.now() })));
  }

  prompt(text: string, by: string): QueueEntryView {
    const value = remotePromptText(text);
    if (this.o.queue().length >= 100) throw new RemoteError('busy', '대기열이 가득 찼습니다.');
    this.o.submit(value);
    this.o.audit('session.prompt', { session: this.id, by });
    const entry: QueueEntryView = { id: randomUUID(), text: value, source: 'remote', by, at: Date.now() };
    this.log.push({ kind: 'queue', queue: this.queueView(), paused: false });
    return entry;
  }

  steer(text: string, by: string) {
    const agent = this.o.agent();
    let value: string;
    try { value = remotePromptText(text, 'steer'); } catch (e) { return { accepted: false, reason: (e as Error).message }; }
    const reason = agent.steerUnavailableReason();
    if (reason) return { accepted: false, reason };
    let steerId: string | undefined;
    const accepted = agent.steer(value, (id, status) => { steerId ??= id; this.log.push({ kind: 'steer', steerId: id, status }); });
    if (accepted) this.o.audit('session.steer', { session: this.id, by });
    return { accepted, steerId };
  }

  async interrupt(by: string) { this.o.audit('session.interrupt', { session: this.id, by }); await this.o.interrupt(); }

  setMode(mode: CvpPermissionMode, by: string) {
    const next = parsePermissionMode(mode);
    if (permissionRank(next) > permissionRank(this.o.permState.mode)) throw new RemoteError('policy', `원격에서는 권한 모드를 더 넓힐 수 없습니다(현재 ${this.o.permState.mode}).`);
    this.o.permState.mode = next;
    this.o.audit('session.mode', { session: this.id, by, mode: next });
    this.o.onModeChange();
    this.stateChanged();
  }

  queueList() { return { queue: this.queueView(), paused: false }; }
  private terminalOwned(): never { throw new RemoteError('policy', '터미널 세션의 대기열 편집은 터미널에서 하세요. 원격에서는 조회와 추가만 할 수 있어요.'); }
  queueRemove(): void { this.terminalOwned(); }
  queueMove(): void { this.terminalOwned(); }
  queueClear(): void { this.terminalOwned(); }
  queuePause(): void { this.terminalOwned(); }

  approvals() { return this.o.broker.list(this.id); }
  tasks() { return this.o.agent().listTasks(); }
  task(taskId: string) { return this.o.agent().taskStatus(taskId); }
  stopTask(taskId: string) { return this.o.agent().stopTask(taskId); }
  usage() { return usageOf(this.o.tracker()); }
  diff() { return boundedDiff(this.o.cwd); }
  turns() { return summarizeTurns(this.o.turns(), this.o.apiKey); }

  async emergencyStop(by: string) {
    this.o.broker.denyAll('emergency_stop', this.id);
    // Drop queued prompts first so the interrupted turn is not followed by the next one.
    const dropped = this.o.dropQueued();
    await this.o.interrupt().catch(() => undefined);
    const agent = this.o.agent();
    for (const t of agent.listTasks()) if (t.status === 'running') await agent.stopTask(t.task_id).catch(() => undefined);
    this.log.push({ kind: 'notice', text: `비상 중단: ${by}${dropped ? ` · 대기 요청 ${dropped}개 취소` : ''}` });
    this.log.push({ kind: 'queue', queue: this.queueView(), paused: false });
  }

  async close() { this.o.broker.denyAll('remote_stopped', this.id); this.log.flushText(); }
}
