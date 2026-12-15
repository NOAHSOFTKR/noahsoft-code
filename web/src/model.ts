// Client-side session state built from the host's ordered event stream.
import type { ApprovalView, QueueEntryView, SessionEventEnvelope, SessionView } from '../../src/remote/shared/protocol.js';

export type Item =
  | { key: number; type: 'user'; text: string; source: string; by?: string }
  | { key: number; type: 'assistant'; text: string }
  | { key: number; type: 'tool'; toolId: string; name: string; summary: string; result?: { isError: boolean; preview: string } }
  | { key: number; type: 'notice'; text: string; tone: 'info' | 'warn' | 'error' | 'ok' }
  | { key: number; type: 'turn_end'; ok: boolean; text: string };

export interface SessionState {
  view?: SessionView;
  items: Item[];
  approvals: Record<string, ApprovalView>;
  queue: QueueEntryView[];
  queuePaused: boolean;
  lastPermission?: { tool: string; decision: string; engine: string; reasons: string[] };
}

export const emptySession = (): SessionState => ({ items: [], approvals: {}, queue: [], queuePaused: false });

let counter = 0;
const MAX_ITEMS = 1500;

type NewItem = Item extends infer T ? T extends Item ? Omit<T, 'key'> : never : never;

function push(state: SessionState, item: NewItem): SessionState {
  const items = [...state.items, { ...item, key: ++counter } as Item];
  return { ...state, items: items.length > MAX_ITEMS ? items.slice(-MAX_ITEMS) : items };
}

export function usd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '-';
  return `$${n.toFixed(n < 0.01 ? 5 : 4)}`;
}

export function applyEvent(state: SessionState, e: SessionEventEnvelope): SessionState {
  const ev = e.event;
  switch (ev.kind) {
    case 'turn_start': return push(state, { type: 'user', text: ev.text, source: ev.source, by: ev.by });
    case 'text': {
      const last = state.items.at(-1);
      if (last?.type === 'assistant') {
        const items = state.items.slice(0, -1);
        items.push({ ...last, text: last.text + ev.text });
        return { ...state, items };
      }
      return push(state, { type: 'assistant', text: ev.text });
    }
    case 'tool_use': return push(state, { type: 'tool', toolId: ev.toolId, name: ev.name, summary: ev.summary });
    case 'tool_result': {
      const items = state.items.map(i => i.type === 'tool' && i.toolId === ev.toolId ? { ...i, result: { isError: ev.isError, preview: ev.preview } } : i);
      return { ...state, items };
    }
    case 'turn_end': return push(state, { type: 'turn_end', ok: ev.ok, text: `${ev.ok ? '완료' : `실패: ${ev.error ?? ''}`} · ${usd(ev.turnCostUsd)}${ev.durationMs ? ` · ${(ev.durationMs / 1000).toFixed(1)}s` : ''}${ev.commands ? ` · 명령 ${ev.commands}개(실패 ${ev.failedCommands ?? 0})` : ''}${ev.changedFiles ? ` · 변경 파일 ${ev.changedFiles}개` : ''}` });
    case 'notice': return push(state, { type: 'notice', text: ev.text, tone: 'info' });
    case 'error': return push(state, { type: 'notice', text: ev.message, tone: 'error' });
    case 'budget_exceeded': return push(state, { type: 'notice', text: `세션 예산 한도 도달: ${usd(ev.spentUsd)} / ${usd(ev.limitUsd)}. 대기열이 일시 정지되었습니다. 예산 변경은 호스트에서만 할 수 있어요.`, tone: 'warn' });
    case 'permission': return { ...state, lastPermission: { tool: ev.tool, decision: ev.decision.decision, engine: ev.decision.engine, reasons: ev.decision.reasons } };
    case 'approval_requested': return push({ ...state, approvals: { ...state.approvals, [ev.approval.approvalId]: ev.approval } }, { type: 'notice', text: `승인 요청: ${ev.approval.title}`, tone: 'warn' });
    case 'approval_resolved': {
      const approvals = { ...state.approvals };
      delete approvals[ev.approvalId];
      const label = ev.reason === 'remote_expired' ? '원격 승인 시간이 지났어요(터미널에서는 계속 응답 가능)' : `${ev.decision === 'allow' ? '허용' : '거부'} · ${ev.by}${ev.reason !== 'answered' ? ` (${ev.reason})` : ''}`;
      return push({ ...state, approvals }, { type: 'notice', text: `승인 처리: ${label}`, tone: ev.decision === 'allow' ? 'ok' : 'info' });
    }
    case 'queue': return { ...state, queue: ev.queue, queuePaused: ev.paused };
    case 'state': return { ...state, view: ev.session, queuePaused: ev.session.queuePaused };
    case 'steer': return ev.status === 'pending' ? state : push(state, { type: 'notice', text: `Steer ${({ 'same-turn': '현재 턴에 반영', 'follow-up': '후속 턴에 반영', unconfirmed: '반영 미확인', failed: '실패' } as Record<string, string>)[ev.status] ?? ev.status}`, tone: 'info' });
  }
  return state;
}

export const STATUS_LABEL: Record<string, string> = {
  idle: '대기', running: '실행 중', waiting_approval: '승인 대기', interrupted: '중단됨(복구)', stopped: '종료', dead: '세션 오류', budget_exceeded: '예산 초과',
};
