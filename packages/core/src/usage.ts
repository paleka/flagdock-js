/**
 * Counts flag checks in memory until an SDK sends them to the server.
 * Keeps no personal data: only flag key, value key and a number.
 */
export class UsageCounter {
  private counts = new Map<string, { flag: string; value?: string; count: number }>();

  /** `valueKey` is undefined when the app fell back to its own default. */
  record(flag: string, valueKey: string | undefined): void {
    const id = `${flag}\u0000${valueKey ?? ''}`;
    const entry = this.counts.get(id);
    if (entry) entry.count++;
    // A cap, so a bug that checks endless made-up flag names cannot eat memory.
    else if (this.counts.size < 5000) this.counts.set(id, { flag, ...(valueKey !== undefined ? { value: valueKey } : {}), count: 1 });
  }

  get isEmpty(): boolean {
    return this.counts.size === 0;
  }

  /** Returns everything counted so far and starts again from zero. */
  drain(): Array<{ flag: string; value?: string; count: number }> {
    const out = [...this.counts.values()];
    this.counts = new Map();
    return out;
  }

  /** Puts counts back after a failed send, so they go out with the next one. */
  restore(counts: Array<{ flag: string; value?: string; count: number }>): void {
    for (const c of counts) {
      const id = `${c.flag}\u0000${c.value ?? ''}`;
      const entry = this.counts.get(id);
      if (entry) entry.count += c.count;
      else if (this.counts.size < 5000) this.counts.set(id, { ...c });
    }
  }
}

/** A few coarse attributes of a person, such as country or plan, sent with exposures so results can be split by them. */
export type BreakdownAttributes = Record<string, string | number | boolean>;
export interface ExposureReport { flag: string; value: string; user: string; attrs?: BreakdownAttributes }

/** Most attributes sent per exposure, and the longest value; the server keeps no more. */
export const MAX_BREAKDOWN_ATTRIBUTES = 5;
const MAX_ATTRIBUTE_LENGTH = 64;
const ATTRIBUTE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;

/**
 * Picks the attributes named in `names` out of an evaluation context, for a breakdown.
 * Only strings, numbers and booleans are taken, strings are cut to 64 characters, and
 * names the server would refuse are skipped. Returns undefined when nothing is left.
 */
export function pickBreakdown(names: readonly string[] | undefined, context: Record<string, unknown>): BreakdownAttributes | undefined {
  if (!names || names.length === 0) return undefined;
  const out: BreakdownAttributes = {};
  let n = 0;
  for (const name of names) {
    if (n >= MAX_BREAKDOWN_ATTRIBUTES) break;
    if (!ATTRIBUTE_NAME.test(name) || !Object.hasOwn(context, name)) continue;
    const value = context[name];
    if (typeof value === 'string') out[name] = value.slice(0, MAX_ATTRIBUTE_LENGTH);
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') out[name] = value;
    else continue;
    n++;
  }
  return n > 0 ? out : undefined;
}
export interface EventReport { event: string; user: string; amount?: number }

/**
 * Who got which value, and what they did afterwards, between two reports to the server.
 * This is what lets the server say which value leads to a goal more often.
 */
export class ActivityLog {
  // Each person is reported once per flag and value while the process lives.
  private seen = new Set<string>();
  private exposures: ExposureReport[] = [];
  private events: EventReport[] = [];

  expose(flag: string, value: string, user: string, attrs?: BreakdownAttributes): void {
    const id = `${flag}\u0000${value}\u0000${user}`;
    if (this.seen.has(id)) return;
    // A cap on memory. Starting over only means some people are reported twice, which the server ignores.
    if (this.seen.size >= 100_000) this.seen.clear();
    this.seen.add(id);
    if (this.exposures.length < 10_000) this.exposures.push({ flag, value, user, ...(attrs ? { attrs } : {}) });
  }

  track(event: string, user: string, amount?: number): void {
    if (this.events.length < 10_000) this.events.push({ event, user, ...(amount !== undefined && Number.isFinite(amount) ? { amount } : {}) });
  }

  get isEmpty(): boolean {
    return this.exposures.length === 0 && this.events.length === 0;
  }

  /** Returns everything logged so far and starts again. */
  drain(): { exposures: ExposureReport[]; events: EventReport[] } {
    const out = { exposures: this.exposures, events: this.events };
    this.exposures = [];
    this.events = [];
    return out;
  }

  /** Puts a report back after a failed send, so it goes out with the next one. */
  restore(report: { exposures: ExposureReport[]; events: EventReport[] }): void {
    this.exposures = [...report.exposures, ...this.exposures].slice(0, 10_000);
    this.events = [...report.events, ...this.events].slice(0, 10_000);
  }
}
