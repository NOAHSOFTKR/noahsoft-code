import type { SteerReceiptStatus } from './agent.js';

const MAX_TRANSCRIPT_LENGTH = 200_000;

export const STEER_LABELS: Record<SteerReceiptStatus, string> = {
  pending: '현재 턴 반영 대기',
  'same-turn': '읽음 · 같은 턴',
  'follow-up': '읽음 · 후속 턴',
  unconfirmed: '처리 미확인',
  failed: '전달 실패',
};

/** Only the local display buffer owns these rows. Request text is sent separately. */
export class Transcript {
  private content = '';
  private readonly rows = new Map<string, { start: number; end: number; text: string }>();

  get text() { return this.content; }

  append(text: string) {
    this.content += text;
    this.trim();
  }

  addRequest(id: string, text: string, label: string) {
    const start = this.content.length;
    this.content += this.format(text, label);
    this.rows.set(id, { start, end: this.content.length, text });
    this.trim();
  }

  updateRequest(id: string, label: string, final = true, text?: string) {
    const row = this.rows.get(id);
    if (!row) return;
    const request = text ?? row.text;
    const next = this.format(request, label);
    const delta = next.length - (row.end - row.start);
    this.content = this.content.slice(0, row.start) + next + this.content.slice(row.end);
    for (const other of this.rows.values()) {
      if (other.start > row.start) {
        other.start += delta;
        other.end += delta;
      }
    }
    if (final) this.rows.delete(id);
    else {
      row.text = request;
      row.end = row.start + next.length;
    }
    this.trim();
  }

  private format(text: string, label: string) {
    return `\n> ${label ? `[${label}] ` : ''}${text}\n`;
  }

  private trim() {
    let overflow = this.content.length - MAX_TRANSCRIPT_LENGTH;
    if (overflow <= 0) return;
    // Don't leave a partially trimmed request label on screen without its ID.
    for (const row of this.rows.values()) {
      if (row.start < overflow && overflow < row.end) overflow = row.end;
    }
    this.content = this.content.slice(overflow);
    for (const [id, row] of this.rows) {
      if (row.start < overflow) this.rows.delete(id);
      else {
        row.start -= overflow;
        row.end -= overflow;
      }
    }
  }
}
