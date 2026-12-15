// Headless Session Manager: owns the remote-controllable sessions of one host process,
// persists what is needed to recover them, and separates stored sessions from runtime state.
import path from 'node:path';
import { z } from 'zod';
import type { ResolvedConfig } from '../../config.js';
import { cvpHome } from '../../config.js';
import { parsePermissionMode, permissionRank, type CvpPermissionMode } from '../../permissions.js';
import { AuditLog } from '../audit.js';
import { readJson, writePrivateJson } from '../fsutil.js';
import type { ApprovalView, AuthStatusView, HostEvent, SessionEventEnvelope, SessionView } from '../shared/protocol.js';
import { ApprovalBroker } from './approvals.js';
import { HeadlessSession, RemoteError, type PersistedSession, type RemoteSession, type SessionAuth } from './session.js';

export function remoteHome(): string {
  return path.join(cvpHome(), 'remote');
}

const QueueEntry = z.object({ id: z.string().uuid(), text: z.string().max(100_000), source: z.enum(['local', 'remote']), by: z.string().max(200).optional(), at: z.number() });
const StateFile = z.object({
  version: z.literal(1),
  sessions: z.array(z.object({
    id: z.string().uuid(), title: z.string().max(200), sdkSessionId: z.string().max(200).optional(), model: z.string().max(200),
    mode: z.string(), cwd: z.string(), queue: z.array(QueueEntry).max(100), queuePaused: z.boolean(),
    createdAt: z.number(), lastActivityAt: z.number(), running: z.boolean(),
  })).max(100),
});

export type AuthStatusProvider = () => AuthStatusView;

export interface SessionManagerOptions {
  cfg: ResolvedConfig;
  auth: SessionAuth;
  model: string;
  authStatus: AuthStatusProvider;
  /** Directory for host state and audit log. Defaults to ~/.cvp/remote. */
  stateDir?: string;
  approvalTimeoutMs?: number;
  /** Persist and restore headless sessions. Off for attached REPL sessions. */
  persist?: boolean;
  createAgent?: ConstructorParameters<typeof HeadlessSession>[0]['createAgent'];
  /** Observer for every session event (host auth monitoring). */
  onSessionEvent?: (e: SessionEventEnvelope) => void;
  log?: (line: string) => void;
}

export class SessionManager {
  readonly broker: ApprovalBroker;
  readonly audit: AuditLog;
  private readonly sessions = new Map<string, RemoteSession>();
  private readonly hostListeners = new Set<(e: HostEvent) => void>();
  private saveTimer?: NodeJS.Timeout;
  private lastAuth?: string;
  private authTimer?: NodeJS.Timeout;
  readonly ceiling: CvpPermissionMode;

  constructor(private readonly o: SessionManagerOptions) {
    this.ceiling = o.cfg.permissionMode;
    this.audit = new AuditLog(path.join(this.stateDir(), 'audit.log'), entry => o.log?.(`[audit] ${entry.event} ${JSON.stringify({ ...entry, at: undefined, event: undefined, prev: undefined, hash: undefined })}`));
    this.broker = new ApprovalBroker({
      timeoutMs: o.approvalTimeoutMs ?? 15 * 60_000,
      onRequested: view => {
        this.sessions.get(view.sessionId)?.log.push({ kind: 'approval_requested', approval: view });
        this.audit.record('approval.requested', { session: view.sessionId, approval: view.approvalId, tool: view.toolName, dangerous: view.dangerous });
      },
      onResolved: (view, answer) => {
        this.sessions.get(view.sessionId)?.log.push({ kind: 'approval_resolved', approvalId: view.approvalId, decision: answer.decision, by: answer.by, reason: answer.reason });
        this.audit.record('approval.resolved', { session: view.sessionId, approval: view.approvalId, decision: answer.decision, by: answer.by, source: answer.source, reason: answer.reason });
      },
      onRemoteExpired: view => {
        this.sessions.get(view.sessionId)?.log.push({ kind: 'approval_resolved', approvalId: view.approvalId, decision: 'deny', by: 'system', reason: 'remote_expired' });
        this.audit.record('approval.remote_expired', { session: view.sessionId, approval: view.approvalId });
      },
    });
    this.authTimer = setInterval(() => this.checkAuth(), 15_000);
    this.authTimer.unref();
  }

  stateDir() { return this.o.stateDir ?? remoteHome(); }
  private stateFile() { return path.join(this.stateDir(), 'host-state.json'); }

  onHostEvent(listener: (e: HostEvent) => void): () => void {
    this.hostListeners.add(listener);
    return () => this.hostListeners.delete(listener);
  }
  emitHost(event: HostEvent) { for (const l of this.hostListeners) { try { l(event); } catch { /* ignore */ } } }

  authStatus(): AuthStatusView { return this.o.authStatus(); }
  private checkAuth() {
    const status = this.o.authStatus();
    const key = `${status.state}|${status.detail ?? ''}`;
    if (key !== this.lastAuth) {
      this.lastAuth = key;
      this.emitHost({ kind: 'auth', auth: status });
      if (status.state !== 'ok' && status.state !== 'unknown') this.audit.record('host.auth_status', { state: status.state });
    }
  }

  /** Restores persisted headless sessions. Nothing is executed during recovery. */
  restore(): number {
    if (!this.o.persist) return 0;
    const raw = readJson(this.stateFile());
    if (raw === undefined) return 0;
    const parsed = StateFile.safeParse(raw);
    if (!parsed.success) { this.audit.record('host.state_invalid', {}); return 0; }
    let count = 0;
    for (const s of parsed.data.sessions) {
      if (s.cwd !== this.o.cfg.cwd) continue; // A host serves one workspace.
      let mode: CvpPermissionMode;
      try { mode = parsePermissionMode(s.mode); } catch { continue; }
      if (permissionRank(mode) > permissionRank(this.ceiling)) mode = this.ceiling;
      const restored: PersistedSession = { ...s, mode };
      this.add(new HeadlessSession(this.sessionOptions({ title: s.title, mode, restored })));
      this.audit.record('session.recovered', { session: s.id, interrupted: s.running, queued: s.queue.length });
      count++;
    }
    return count;
  }

  private sessionOptions(p: { title: string; mode: CvpPermissionMode; model?: string; restored?: PersistedSession }) {
    return {
      title: p.title, cfg: this.o.cfg, auth: this.o.auth, model: p.model ?? this.o.model, mode: p.mode, ceiling: this.ceiling,
      supervised: this.o.cfg.supervised, broker: this.broker, restored: p.restored, createAgent: this.o.createAgent,
      onChange: () => this.scheduleSave(),
      persistNow: this.o.persist ? () => this.saveNow() : undefined,
      audit: (event: string, fields: Record<string, unknown>) => this.audit.record(event, fields),
    };
  }

  add(session: RemoteSession): RemoteSession {
    this.sessions.set(session.id, session);
    if (this.o.onSessionEvent) session.log.subscribe(this.o.onSessionEvent);
    session.log.subscribe(e => { if (e.event.kind === 'state') this.publishSessionsSoon(); });
    this.publishSessions();
    return session;
  }

  create(p: { title?: string; mode?: CvpPermissionMode; model?: string; resume?: string; by: string }): RemoteSession {
    if (this.sessions.size >= 20) throw new RemoteError('busy', '세션 수 한도(20)에 도달했습니다.');
    const mode = p.mode ?? this.ceiling;
    if (permissionRank(mode) > permissionRank(this.ceiling)) throw new RemoteError('policy', `권한 모드 ${mode}는 호스트 상한 ${this.ceiling}을 넘습니다.`);
    if (p.model && p.model !== this.o.model) throw new RemoteError('policy', '원격에서는 호스트에 설정된 모델만 사용할 수 있습니다. 모델 변경은 호스트에서 하세요.');
    const restored: PersistedSession | undefined = p.resume ? {
      id: crypto.randomUUID(), title: p.title ?? `재개 ${p.resume.slice(0, 8)}`, sdkSessionId: p.resume, model: this.o.model, mode, cwd: this.o.cfg.cwd,
      queue: [], queuePaused: false, createdAt: Date.now(), lastActivityAt: Date.now(), running: false,
    } : undefined;
    const session = new HeadlessSession({ ...this.sessionOptions({ title: p.title ?? `세션 ${this.sessions.size + 1}`, mode, restored }), restored });
    this.add(session);
    this.audit.record('session.created', { session: session.id, by: p.by, mode, resume: p.resume });
    this.scheduleSave();
    return session;
  }

  get(id: string): RemoteSession {
    const s = this.sessions.get(id);
    if (!s) throw new RemoteError('not_found', '세션을 찾을 수 없습니다.');
    return s;
  }

  list(): SessionView[] { return [...this.sessions.values()].map(s => s.view()); }
  all(): RemoteSession[] { return [...this.sessions.values()]; }

  async closeSession(id: string, by: string) {
    const s = this.get(id);
    await s.close();
    this.sessions.delete(id);
    this.audit.record('session.closed', { session: id, by });
    this.publishSessions();
    this.scheduleSave();
  }

  approvals(sessionId?: string): ApprovalView[] { return this.broker.list(sessionId); }

  async emergencyStop(by: string, reason?: string) {
    this.audit.record('host.emergency_stop', { by, reason });
    this.broker.denyAll('emergency_stop');
    await Promise.allSettled(this.all().map(s => s.emergencyStop(by)));
    this.emitHost({ kind: 'emergency_stop', by, reason });
    this.publishSessions();
    this.scheduleSave();
  }

  publishSessions() { this.emitHost({ kind: 'sessions', sessions: this.list() }); }
  private publishTimer?: NodeJS.Timeout;
  private publishSessionsSoon() {
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => { this.publishTimer = undefined; this.publishSessions(); }, 250);
    this.publishTimer.unref();
  }

  private scheduleSave() {
    if (!this.o.persist) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.saveNow(); }, 200);
    this.saveTimer.unref();
  }

  saveNow(): boolean {
    if (!this.o.persist) return true;
    const sessions = this.all().filter((s): s is HeadlessSession => s instanceof HeadlessSession).map(s => s.persisted());
    try { writePrivateJson(this.stateFile(), { version: 1, sessions }); return true; }
    catch { this.o.log?.('호스트 상태를 저장하지 못했습니다.'); this.audit.record('host.state_save_failed', {}); return false; }
  }

  async close() {
    clearInterval(this.authTimer);
    clearTimeout(this.publishTimer);
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    // Persist before closing so a clean shutdown is not reported as an interruption.
    const closing = this.all();
    for (const s of closing) if (s instanceof HeadlessSession) s.beginShutdown();
    this.broker.denyAll('host_shutdown');
    // Attached terminal sessions belong to the REPL and keep running.
    await Promise.allSettled(closing.filter(s => s.kind === 'headless').map(s => s.interrupt('host_shutdown')));
    this.saveNow();
    await Promise.allSettled(closing.map(s => s.close()));
  }
}
