import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { redactSecrets } from '../auth.js';
import { appendPrivateLine } from './fsutil.js';

export interface AuditEntry { at: string; event: string; [key: string]: unknown }

function clean(value: unknown): unknown {
  if (typeof value === 'string') return redactSecrets(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 500);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(clean);
  return clean(JSON.stringify(value));
}

/**
 * Append-only, hash-chained audit log. Each line carries the hash of the previous one,
 * so deleting or editing a line breaks verification. Only identifiers and decisions are
 * recorded, never prompts, tool output or credentials.
 */
export class AuditLog {
  private prev = '';
  private recent: AuditEntry[] = [];

  constructor(private readonly file: string | undefined, private readonly mirror?: (entry: AuditEntry) => void) {
    if (!file) return;
    try {
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      const last = lines.at(-1);
      if (last) this.prev = String(JSON.parse(last).hash ?? '');
      for (const line of lines.slice(-200)) { try { this.recent.push(JSON.parse(line)); } catch { /* damaged line */ } }
    } catch { /* new log */ }
  }

  record(event: string, fields: Record<string, unknown> = {}): AuditEntry {
    const body: AuditEntry = { at: new Date().toISOString(), event };
    for (const [key, value] of Object.entries(fields)) if (value !== undefined) body[key] = clean(value);
    const hash = createHash('sha256').update(this.prev).update(JSON.stringify(body)).digest('hex');
    const entry = { ...body, prev: this.prev, hash };
    this.prev = hash;
    this.recent.push(entry);
    if (this.recent.length > 500) this.recent.splice(0, this.recent.length - 500);
    if (this.file) {
      try { appendPrivateLine(this.file, JSON.stringify(entry)); } catch { /* audit failure must not stop the host */ }
    }
    this.mirror?.(entry);
    return entry;
  }

  tail(limit = 100): AuditEntry[] {
    return this.recent.slice(-limit);
  }

  /** Recomputes the chain of a log file. Returns the first broken line number, or 0 when intact. */
  static verify(file: string): number {
    let prev = '';
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const { prev: p, hash, ...body } = JSON.parse(lines[i]);
      if (p !== prev || createHash('sha256').update(prev).update(JSON.stringify(body)).digest('hex') !== hash) return i + 1;
      prev = hash;
    }
    return 0;
  }
}
