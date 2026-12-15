import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandEvidence } from './agent.js';
import { redactSecrets } from './auth.js';
import { cvpHome } from './config.js';
import type { compareTurnFiles } from './worktree-diff.js';

export interface TurnRecord {
  diff?: Awaited<ReturnType<typeof compareTurnFiles>>;
  commands: readonly CommandEvidence[];
}

export const TURN_HISTORY_LIMIT = 5;
const MAX_BYTES = 8 * 1024 * 1024;

export class TurnHistory {
  private readonly directory: string;

  constructor(sessionId: string) {
    const key = createHash('sha256').update(sessionId).digest('hex');
    this.directory = path.join(cvpHome(), 'turn-history', key);
  }

  private numbers(): number[] {
    try {
      return fs.readdirSync(this.directory)
        .filter(name => /^[1-9]\d*\.json$/.test(name))
        .map(name => Number(name.slice(0, -5)))
        .filter(Number.isSafeInteger)
        .sort((a, b) => b - a);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  load(): Map<number, TurnRecord> {
    const records = new Map<number, TurnRecord>();
    for (const number of this.numbers().slice(0, TURN_HISTORY_LIMIT).reverse()) {
      try {
        const file = path.join(this.directory, `${number}.json`);
        if (fs.statSync(file).size > MAX_BYTES) continue;
        const record: TurnRecord = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(record.commands) || !record.commands.every(command =>
          typeof command?.command === 'string' &&
          ['success', 'failure', 'unknown'].includes(command.status) &&
          (command.output === undefined || typeof command.output === 'string') &&
          (command.exitCode === undefined || Number.isInteger(command.exitCode))
        )) continue;
        if (record.diff !== undefined && (!Array.isArray(record.diff?.paths) ||
          !record.diff.paths.every(item => typeof item === 'string') ||
          typeof record.diff.patch !== 'string' || typeof record.diff.limited !== 'boolean')) continue;
        records.set(number, record);
      } catch { /* A damaged or concurrently pruned record does not prevent resume. */ }
    }
    return records;
  }

  append(record: TurnRecord, minimumNumber: number, apiKey: string): number {
    const clean = (value: string) => redactSecrets(value, apiKey);
    const text = JSON.stringify({
      commands: record.commands.map(command => ({
        ...command,
        command: clean(command.command),
        output: command.output === undefined ? undefined : clean(command.output),
      })),
      diff: record.diff && { ...record.diff, patch: clean(record.diff.patch), paths: record.diff.paths.map(clean) },
    });
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('Turn history record exceeds the size limit');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      let number = Math.max(minimumNumber, (this.numbers()[0] ?? 0) + 1);
      for (;;) {
        try {
          fs.linkSync(temporary, path.join(this.directory, `${number}.json`));
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          number = Math.max(number + 1, (this.numbers()[0] ?? 0) + 1);
        }
      }
      for (const old of this.numbers().slice(TURN_HISTORY_LIMIT)) {
        try { fs.unlinkSync(path.join(this.directory, `${old}.json`)); } catch { /* May already be pruned. */ }
      }
      return number;
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* The numbered record is already committed. */ }
    }
  }
}
