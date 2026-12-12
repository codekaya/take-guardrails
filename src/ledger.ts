/**
 * Execution ledger: the durable record of every run, leg and state change.
 *
 * The executor writes a leg's SUBMITTED state *before* calling the broker
 * (write-ahead). After a crash, every leg that might have reached the broker
 * is therefore visible and gets reconciled instead of silently re-sent.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { RunRecord } from './types.js';

export interface ExecutionLedger {
  getRun(runId: string): RunRecord | null;
  saveRun(run: RunRecord): void;
  listRunIds(): string[];
}

/** Records are deep-copied in and out so callers can never mutate stored state by accident. */
export class InMemoryLedger implements ExecutionLedger {
  private readonly runs = new Map<string, RunRecord>();

  getRun(runId: string): RunRecord | null {
    const r = this.runs.get(runId);
    return r ? structuredClone(r) : null;
  }

  saveRun(run: RunRecord): void {
    this.runs.set(run.runId, structuredClone(run));
  }

  listRunIds(): string[] {
    return [...this.runs.keys()].sort();
  }
}

/**
 * Single JSON file, rewritten atomically (write temp file, then rename) on
 * every save, so a crash leaves either the old or the new file, never half.
 * Intended for one process; it does not lock across processes.
 */
export class FileLedger implements ExecutionLedger {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  private load(): Record<string, RunRecord> {
    if (!existsSync(this.path)) return {};
    return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, RunRecord>;
  }

  getRun(runId: string): RunRecord | null {
    return this.load()[runId] ?? null;
  }

  saveRun(run: RunRecord): void {
    const all = this.load();
    all[run.runId] = run;
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(tmp, this.path);
  }

  listRunIds(): string[] {
    return Object.keys(this.load()).sort();
  }
}
