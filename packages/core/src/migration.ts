/**
 * Migration flags move work from an old system to a new one in four stages. While both run, an SDK
 * compares their answers and times them, and reports the totals here so the console can say whether
 * the new system is ready for the next stage. Only counts and times are kept: never the answers.
 */

/** The four stages of a migration flag, in order. */
export const MIGRATION_STAGES = ['old', 'both-old', 'both-new', 'new'] as const;
export type MigrationStage = (typeof MIGRATION_STAGES)[number];

export const isMigrationStage = (v: unknown): v is MigrationStage => typeof v === 'string' && (MIGRATION_STAGES as readonly string[]).includes(v);

/** Totals for one flag and stage between two reports. Times are sums in milliseconds; divide by the counts for averages. */
export interface MigrationReport {
  flag: string;
  stage: MigrationStage;
  /** Reads and writes that went through the helper. */
  runs: number;
  /** Reads where both systems answered and their answers were compared. */
  compared: number;
  /** Compared reads where the answers differed. */
  mismatches: number;
  oldErrors: number;
  newErrors: number;
  oldMs: number;
  oldTimed: number;
  newMs: number;
  newTimed: number;
}

/** What one run of the helper saw. */
export interface MigrationRun {
  compared?: boolean;
  mismatch?: boolean;
  oldError?: boolean;
  newError?: boolean;
  oldMs?: number;
  newMs?: number;
}

const MAX_ENTRIES = 1000;

/** Adds up migration runs in memory until the SDK sends them, like UsageCounter does for flag checks. */
export class MigrationTally {
  private entries = new Map<string, MigrationReport>();

  record(flag: string, stage: MigrationStage, run: MigrationRun): void {
    const id = `${flag}\u0000${stage}`;
    let entry = this.entries.get(id);
    if (!entry) {
      // A cap, so endless made-up flag names cannot eat memory.
      if (this.entries.size >= MAX_ENTRIES) return;
      entry = { flag, stage, runs: 0, compared: 0, mismatches: 0, oldErrors: 0, newErrors: 0, oldMs: 0, oldTimed: 0, newMs: 0, newTimed: 0 };
      this.entries.set(id, entry);
    }
    entry.runs++;
    if (run.compared) entry.compared++;
    if (run.mismatch) entry.mismatches++;
    if (run.oldError) entry.oldErrors++;
    if (run.newError) entry.newErrors++;
    if (run.oldMs !== undefined && Number.isFinite(run.oldMs) && run.oldMs >= 0) { entry.oldMs += run.oldMs; entry.oldTimed++; }
    if (run.newMs !== undefined && Number.isFinite(run.newMs) && run.newMs >= 0) { entry.newMs += run.newMs; entry.newTimed++; }
  }

  get isEmpty(): boolean {
    return this.entries.size === 0;
  }

  /** Returns the totals so far, times rounded to 0.1 ms, and starts again from zero. */
  drain(): MigrationReport[] {
    const out = [...this.entries.values()].map((e) => ({ ...e, oldMs: Math.round(e.oldMs * 10) / 10, newMs: Math.round(e.newMs * 10) / 10 }));
    this.entries = new Map();
    return out;
  }

  /** Puts totals back after a failed send, so they go out with the next one. */
  restore(reports: MigrationReport[]): void {
    for (const r of reports) {
      const id = `${r.flag}\u0000${r.stage}`;
      const entry = this.entries.get(id);
      if (!entry) {
        if (this.entries.size < MAX_ENTRIES) this.entries.set(id, { ...r });
        continue;
      }
      for (const k of ['runs', 'compared', 'mismatches', 'oldErrors', 'newErrors', 'oldMs', 'oldTimed', 'newMs', 'newTimed'] as const) entry[k] += r[k];
    }
  }
}
