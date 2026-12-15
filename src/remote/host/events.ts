import { randomUUID } from 'node:crypto';
import type { SessionEvent, SessionEventEnvelope } from '../shared/protocol.js';

/**
 * Per-session ordered event stream. `epoch` changes whenever the stream restarts (new host
 * process), `seq` increases by one per event. Clients resume with (epoch, afterSeq); events
 * still in the buffer are replayed, otherwise the reply says `gap` and the client reloads state.
 */
export class EventLog {
  readonly epoch = randomUUID();
  private seqValue = 0;
  private readonly buffer: SessionEventEnvelope[] = [];
  private readonly listeners = new Set<(e: SessionEventEnvelope) => void>();
  private text = '';
  private textTimer?: NodeJS.Timeout;

  constructor(private readonly sessionId: string, private readonly max = 3000) {}

  get seq() { this.flushText(); return this.seqValue; }

  subscribe(listener: (e: SessionEventEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  push(event: SessionEvent): void {
    if (event.kind === 'text') {
      // Coalesce streaming deltas into fewer frames without delaying them noticeably.
      this.text += event.text;
      if (this.text.length >= 8000) this.flushText();
      else if (!this.textTimer) { this.textTimer = setTimeout(() => this.flushText(), 40); this.textTimer.unref?.(); }
      return;
    }
    this.flushText();
    this.append(event);
  }

  flushText(): void {
    if (this.textTimer) { clearTimeout(this.textTimer); this.textTimer = undefined; }
    if (!this.text) return;
    const text = this.text;
    this.text = '';
    this.append({ kind: 'text', text });
  }

  private append(event: SessionEvent): void {
    const envelope: SessionEventEnvelope = { type: 'event', scope: 'session', sessionId: this.sessionId, epoch: this.epoch, seq: ++this.seqValue, ts: Date.now(), event };
    this.buffer.push(envelope);
    if (this.buffer.length > this.max) this.buffer.splice(0, this.buffer.length - this.max);
    for (const listener of this.listeners) {
      try { listener(envelope); } catch { /* a failing subscriber must not stop the session */ }
    }
  }

  /** Events after `afterSeq` in `epoch`. */
  since(epoch?: string, afterSeq?: number, limit = 1000): { epoch: string; seq: number; gap: boolean; events: SessionEventEnvelope[] } {
    this.flushText();
    const first = this.buffer[0]?.seq ?? this.seqValue + 1;
    const resumable = epoch === this.epoch && afterSeq !== undefined && afterSeq <= this.seqValue && afterSeq >= first - 1;
    const events = resumable ? this.buffer.filter(e => e.seq > afterSeq!) : this.buffer.slice(-limit);
    // A gap means the client's position cannot be continued exactly (host restarted or buffer overflowed).
    const gap = (afterSeq !== undefined && !resumable) || (resumable && events.length > limit);
    return { epoch: this.epoch, seq: this.seqValue, gap, events: events.slice(-limit) };
  }
}
