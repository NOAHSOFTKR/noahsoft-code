// Approval broker: turns a policy "ASK" into a one-time, expiring request that the local
// terminal and remote devices may answer. The first valid answer wins; every later answer
// is rejected. A connection failure or expiry never approves anything.
import { randomBytes, randomUUID } from 'node:crypto';
import type { ApprovalContext } from '../../permissions.js';
import type { ApprovalView, ErrorCode } from '../shared/protocol.js';

export type ApprovalAnswer = { by: string; source: 'local' | 'remote' | 'system'; decision: 'allow' | 'deny'; raw: string; reason: string };

interface Pending {
  view: ApprovalView;
  settle: (answer: ApprovalAnswer) => void;
  remoteOpen: boolean;
  timer?: NodeJS.Timeout;
}

export interface ApprovalBrokerOptions {
  /** Remote approval lifetime. */
  timeoutMs: number;
  onRequested: (view: ApprovalView) => void;
  onResolved: (view: ApprovalView, answer: ApprovalAnswer) => void;
  onRemoteExpired?: (view: ApprovalView) => void;
}

export class ApprovalBroker {
  private readonly pending = new Map<string, Pending>();
  /** Recently settled ids, so late answers get `already_resolved` rather than `not_found`. */
  private readonly settled = new Map<string, number>();

  constructor(private readonly o: ApprovalBrokerOptions) {}

  /**
   * Asks for a decision. `local` is the terminal prompt when one exists (attached REPL);
   * with no local prompt, expiry denies the request.
   * Returns the answer string understood by the existing canUseTool prompt ('y', 'n', or the local answer).
   */
  request(sessionId: string, ctx: ApprovalContext, signal: AbortSignal | undefined, local?: (signal: AbortSignal) => Promise<string | null>, onAnswer?: (answer: ApprovalAnswer) => void): Promise<string> {
    const now = Date.now();
    const view: ApprovalView = {
      approvalId: randomUUID(),
      nonce: randomBytes(18).toString('base64url'),
      sessionId,
      toolName: ctx.toolName,
      title: ctx.title,
      description: ctx.description.slice(0, 4000),
      dangerous: ctx.dangerous,
      sensitive: ctx.sensitive,
      fromSubagent: ctx.fromSubagent,
      reasons: ctx.reasons.slice(0, 20),
      decision: { decision: 'ASK', engine: 'policy', reasons: ctx.reasons.slice(0, 20), rationale: ctx.decisionReason },
      createdAt: now,
      expiresAt: now + this.o.timeoutMs,
    };
    return new Promise<string>(resolve => {
      const localAbort = new AbortController();
      let done = false;
      const entry: Pending = {
        view,
        remoteOpen: true,
        settle: (answer) => {
          if (done) return;
          done = true;
          clearTimeout(entry.timer);
          signal?.removeEventListener('abort', onAbort);
          this.pending.delete(view.approvalId);
          this.settled.set(view.approvalId, Date.now());
          while (this.settled.size > 1000) this.settled.delete(this.settled.keys().next().value!);
          localAbort.abort();
          this.o.onResolved(view, answer);
          try { onAnswer?.(answer); } catch { /* display only */ }
          resolve(answer.raw);
        },
      };
      const onAbort = () => entry.settle({ by: 'system', source: 'system', decision: 'deny', raw: 'n', reason: 'interrupted' });
      this.pending.set(view.approvalId, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.timer = setTimeout(() => {
        if (local) {
          // A terminal prompt keeps working; only the remote side expires.
          entry.remoteOpen = false;
          this.o.onRemoteExpired?.(view);
        } else {
          entry.settle({ by: 'system', source: 'system', decision: 'deny', raw: 'n', reason: 'expired' });
        }
      }, this.o.timeoutMs);
      entry.timer.unref?.();
      this.o.onRequested(view);
      if (signal?.aborted) { onAbort(); return; }
      if (local) {
        void local(localAbort.signal).then(answer => {
          if (done || localAbort.signal.aborted || answer === null) return;
          const value = answer.trim().toLowerCase();
          const decision = value === 'y' || value === 'yes' || value === 'a' ? 'allow' : 'deny';
          entry.settle({ by: 'local-terminal', source: 'local', decision, raw: answer, reason: 'answered' });
        }, () => undefined);
      }
    });
  }

  /** Remote answer. Only allow-once or deny; never "always", never mode changes. */
  respond(sessionId: string, approvalId: string, nonce: string, decision: 'allow' | 'deny', by: string): { ok: true } | { ok: false; code: ErrorCode; message: string } {
    const entry = this.pending.get(approvalId);
    if (!entry) {
      if (this.settled.has(approvalId)) return { ok: false, code: 'already_resolved', message: '이미 처리된 승인 요청입니다.' };
      return { ok: false, code: 'not_found', message: '승인 요청을 찾을 수 없습니다.' };
    }
    if (entry.view.sessionId !== sessionId) return { ok: false, code: 'not_found', message: '승인 요청을 찾을 수 없습니다.' };
    if (!entry.remoteOpen || Date.now() >= entry.view.expiresAt) return { ok: false, code: 'expired', message: '승인 요청이 만료되었습니다.' };
    if (entry.view.nonce !== nonce) return { ok: false, code: 'forbidden', message: '승인 요청 확인 값이 일치하지 않습니다.' };
    entry.settle({ by, source: 'remote', decision, raw: decision === 'allow' ? 'y' : 'n', reason: 'answered' });
    return { ok: true };
  }

  list(sessionId?: string): ApprovalView[] {
    return [...this.pending.values()].filter(p => p.remoteOpen && (!sessionId || p.view.sessionId === sessionId)).map(p => p.view);
  }

  count(sessionId: string): number {
    return [...this.pending.values()].filter(p => p.view.sessionId === sessionId).length;
  }

  /** Denies every pending request (emergency stop, session close). */
  denyAll(reason: string, sessionId?: string): number {
    const targets = [...this.pending.values()].filter(p => !sessionId || p.view.sessionId === sessionId);
    for (const p of targets) p.settle({ by: 'system', source: 'system', decision: 'deny', raw: 'n', reason });
    return targets.length;
  }
}
