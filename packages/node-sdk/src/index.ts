import { readFile, rename, writeFile } from 'node:fs/promises';
import {
  ErrorCode,
  OpenFeatureEventEmitter,
  ProviderEvents,
  type EvaluationContext,
  type JsonValue,
  type Logger,
  type Provider,
  type ResolutionDetails,
} from '@openfeature/server-sdk';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { ActivityLog, evaluate, isMigrationStage, MigrationTally, type MigrationStage, pickBreakdown, UsageCounter, type FlagKind, type Resolution, type Ruleset, type TraceStep } from '@flagdock/core';

const SDK_NAME = 'node';
const SDK_VERSION = '0.3.3';
const DEFAULT_URL = 'https://edge.flagdock.com';
const DEFAULT_FALLBACK_URL = 'https://app.flagdock.com';

export interface FlagdockOptions {
  /** A server SDK key (`hbf_srv_…`) for one environment. */
  key: string;
  /** Where to get the rules from. Defaults to the Flagdock edge, `https://edge.flagdock.com`. */
  url?: string;
  /**
   * More places to get the rules from, tried in order when `url` cannot be reached or answers
   * with a server error: for example the edge first in `url`, then the control plane here.
   * The provider stays with whichever answered last. When `url` is left out this defaults to
   * the Flagdock control plane, `https://app.flagdock.com`.
   */
  fallbackUrls?: string[];
  /**
   * Path of a ruleset JSON file to start from when the server cannot be
   * reached at startup, so a cold start with no network still has flags.
   */
  bootstrapFile?: string;
  /**
   * Path where the provider keeps the last rules it downloaded. After a restart with the
   * server unreachable it starts from this file, so a deploy during an outage still gets the
   * newest rules this machine ever saw. Tried before `bootstrapFile`. The file holds targeting
   * rules, so keep it out of public folders.
   */
  snapshotFile?: string;
  /** How often to ask for changes while the live stream is down. Default 15 seconds. */
  pollIntervalMs?: number;
  /** How long without a successful sync before the provider reports itself stale. Default 5 minutes. */
  staleAfterMs?: number;
  /** How long `initialize` waits for the first download. Default 10 seconds. */
  startTimeoutMs?: number;
  /** Name shown under "Connected apps" in the console, for example `checkout-api`. */
  appName?: string;
  /**
   * Attributes of the evaluation context to send with each person's first value, so the console can
   * split results by them: for example `['country', 'plan']`. At most 5. Pick coarse attributes that
   * group many people; never send names, emails or other personal data. Default: none.
   */
  breakdownBy?: string[];
  /** How often usage counts are sent. Default 60 seconds; 0 turns reporting off. */
  usageIntervalMs?: number;
  /**
   * Keeps each person on the value they first got from a split, even when its weights change later. Give it
   * any store you already have (Redis, a database table, a Map in tests). Only answers from a split are kept;
   * switching the flag off, a targeting rule or leaving the test still wins. Default: none, so the hash alone
   * decides, which keeps people in place as long as the split stays the same.
   */
  stickyStore?: StickyStore;
  /** Replace `fetch`, mainly for tests. */
  fetch?: typeof fetch;
}

/** Where sticky assignments live. Keys look like `flag-key:person-id`; values are value keys. */
export interface StickyStore {
  get(key: string): string | undefined | null | Promise<string | undefined | null>;
  set(key: string, valueKey: string): void | Promise<void>;
}

async function readRuleset(file: string): Promise<Ruleset | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<Ruleset>;
    if (typeof parsed.version !== 'number' || typeof parsed.flags !== 'object' || parsed.flags === null) return undefined;
    return { audiences: {}, ...parsed } as Ruleset;
  } catch {
    return undefined;
  }
}

/** One flag's answer, as `@flagdock/web` and the edge's OFREP endpoint use it. */
export interface FlagAnswer {
  key: string;
  value?: JsonValue;
  variant?: string;
  reason?: string;
  errorCode?: string;
  errorDetails?: string;
  /** excluded: this person was kept out of a test (another test's people, or the holdout). */
  metadata?: { excluded: true };
}

/** Answers for one person, for `bootstrap` in `@flagdock/web`. */
export interface FlagdockAnswers {
  context: Record<string, JsonValue>;
  flags: FlagAnswer[];
  metadata: { rulesetVersion: number };
}

/** One read or write that a migration flag decides between the old and the new system. */
export interface MigrationOptions<T> {
  /** Does the work the old way. */
  old: () => T | Promise<T>;
  /** Does the work the new way. */
  new: () => T | Promise<T>;
  /**
   * True for a write. Writes are never compared, and while both systems run the other one only runs after
   * the one in charge has succeeded, so a failed write never lands in just the second system. Default false.
   */
  write?: boolean;
  /** Whether two answers count as the same. Default: deep equality. Return false for a mismatch. */
  compare?: (oldResult: T, newResult: T) => boolean;
  /**
   * Share of reads, 0 to 1, that run both systems in the stages that run both. The rest only run the one in
   * charge, to keep the extra load down. Writes always run both. Default 1.
   */
  checkShare?: number;
}

/** What a migration run did, for logging. The result is the answer from the system in charge. */
export interface MigrationResult<T> {
  result: T;
  stage: MigrationStage;
  /** True when both answered and differed. */
  mismatch: boolean;
}

const ERROR_CODES: Record<string, ErrorCode> = {
  FLAG_NOT_FOUND: ErrorCode.FLAG_NOT_FOUND,
  TYPE_MISMATCH: ErrorCode.TYPE_MISMATCH,
  GENERAL: ErrorCode.GENERAL,
};

/**
 * OpenFeature provider for Flagdock.
 *
 * It downloads the environment's rules once, keeps them in memory and answers
 * every flag check from there with no network call. A live stream tells it
 * when to download again; if the stream drops it polls until it is back. If
 * the server becomes unreachable it keeps serving the last rules it had.
 */
export class FlagdockProvider implements Provider {
  readonly metadata = { name: 'flagdock' } as const;
  readonly runsOn = 'server' as const;
  readonly events = new OpenFeatureEventEmitter();

  private ruleset: Ruleset | undefined;
  private key: string;
  private rulesFrom: 'server' | 'snapshot' | 'bootstrap' | undefined;
  private snapshotWrite: Promise<void> = Promise.resolve();
  private etag: string | undefined;
  private lastSync = 0;
  private stale = false;
  private closed = false;
  private streamUp = false;
  private streamAbort: AbortController | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private staleTimer: NodeJS.Timeout | undefined;
  private syncing: Promise<void> | undefined;
  private syncAgain = false;
  private readonly usage = new UsageCounter();
  private readonly activity = new ActivityLog();
  private readonly migrations = new MigrationTally();
  private readonly instanceId = randomUUID();
  private usageTimer: NodeJS.Timeout | undefined;
  private readonly usageIntervalMs: number;

  private readonly bases: string[];
  /** Index in `bases` of the place that answered last. */
  private current = 0;
  /** The newest version the stream announced, asked for by number so every cache serves that one. */
  private announced: number | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly startTimeoutMs: number;

  constructor(private readonly options: FlagdockOptions) {
    if (!options.key) throw new Error('FlagdockProvider needs a server SDK key');
    this.key = options.key;
    const fallbacks = options.fallbackUrls ?? (options.url ? [] : [DEFAULT_FALLBACK_URL]);
    this.bases = [options.url ?? DEFAULT_URL, ...fallbacks].map((u) => u.replace(/\/+$/, ''));
    this.fetchFn = options.fetch ?? fetch;
    this.pollIntervalMs = options.pollIntervalMs ?? 15_000;
    this.staleAfterMs = options.staleAfterMs ?? 5 * 60_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 10_000;
    this.usageIntervalMs = options.usageIntervalMs ?? 60_000;
  }

  /** Where the rules in memory came from: the server, the snapshot file or the bootstrap file. */
  get rulesSource(): 'server' | 'snapshot' | 'bootstrap' | undefined {
    return this.rulesFrom;
  }

  /** When the provider last heard from the server, or undefined if it never has. */
  get lastSyncedAt(): Date | undefined {
    return this.lastSync ? new Date(this.lastSync) : undefined;
  }

  /**
   * Switches to another SDK key without a restart: create the new key in the console, call this,
   * then revoke the old one. The rules in memory stay in use the whole time.
   */
  async rotateKey(key: string): Promise<void> {
    if (!key) throw new Error('rotateKey needs the new SDK key');
    this.key = key;
    this.etag = undefined;
    // The stream reconnects on its own with the new key.
    this.streamAbort?.abort();
    await this.sync();
  }

  /** Version of the rules currently in memory, or undefined before the first load. */
  get rulesetVersion(): number | undefined {
    return this.ruleset?.version;
  }

  async initialize(): Promise<void> {
    let firstError: unknown;
    try {
      await this.download(AbortSignal.timeout(this.startTimeoutMs));
    } catch (err) {
      firstError = err;
      // Newest first: what this machine last downloaded, then what shipped with the app.
      for (const [from, file] of [['snapshot', this.options.snapshotFile], ['bootstrap', this.options.bootstrapFile]] as const) {
        if (!file || this.ruleset) continue;
        const loaded = await readRuleset(file);
        if (loaded) {
          this.ruleset = loaded;
          this.rulesFrom = from;
        } else if (from === 'bootstrap') {
          throw new Error(`Flagdock could not read its bootstrap file ${file}`);
        }
      }
    }
    // Keep trying in the background either way; a later success fixes a bad start.
    this.staleTimer = setInterval(() => this.checkStale(), Math.min(30_000, this.staleAfterMs));
    this.staleTimer.unref();
    void this.runStream();
    if (this.usageIntervalMs > 0) {
      this.usageTimer = setInterval(() => void this.flushUsage(), this.usageIntervalMs);
      this.usageTimer.unref();
    }
    if (!this.ruleset) {
      this.startPolling();
      throw new Error(`Flagdock could not load its rules: ${firstError instanceof Error ? firstError.message : String(firstError)}`);
    }
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.streamAbort?.abort();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.staleTimer) clearInterval(this.staleTimer);
    if (this.usageTimer) clearInterval(this.usageTimer);
    if (this.usageIntervalMs > 0) await this.flushUsage();
    await this.snapshotWrite;
  }

  /**
   * Sends the usage counted so far. Runs on a timer and on close; call it
   * yourself before a short-lived process exits. Never throws.
   */
  async flushUsage(): Promise<void> {
    const counts = this.usage.drain();
    const activity = this.activity.drain();
    const migrations = this.migrations.drain();
    try {
      const res = await this.request('/api/v1/sdk/usage', {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          app: {
            name: this.options.appName ?? 'node-app',
            instanceId: this.instanceId,
            sdk: SDK_NAME,
            sdkVersion: SDK_VERSION,
            ...(this.ruleset ? { rulesetVersion: this.ruleset.version } : {}),
            ...(this.rulesFrom ? { rulesSource: this.rulesFrom } : {}),
            ...(this.lastSync ? { syncedAt: new Date(this.lastSync).toISOString() } : {}),
          },
          counts,
          ...(activity.exposures.length > 0 ? { exposures: activity.exposures } : {}),
          ...(activity.events.length > 0 ? { events: activity.events } : {}),
          ...(migrations.length > 0 ? { migrations } : {}),
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      this.usage.restore(counts);
      this.activity.restore(activity);
      this.migrations.restore(migrations);
    }
  }

  /**
   * Reports that a person did something, such as placing an order. Flagdock compares how often people
   * reach a flag's goal depending on the value they got. Called by OpenFeature's `client.track(name, context, { value })`.
   * Needs the person's ID (targetingKey) in the context; without one the event is dropped.
   */
  track(trackingEventName: string, context?: EvaluationContext, trackingEventDetails?: { value?: number }): void {
    const user = context?.targetingKey;
    if (this.usageIntervalMs <= 0 || typeof user !== 'string' || user === '') return;
    this.activity.track(trackingEventName, user, trackingEventDetails?.value);
  }

  // --- Keeping the rules up to date -------------------------------------------------------------

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.key}`, ...extra };
  }

  /**
   * Calls the place that answered last, then the others in order. A network error or a server
   * error (5xx) moves on to the next; any other answer is final.
   */
  private async request(path: string, init: RequestInit): Promise<Response> {
    let lastError: unknown;
    for (let i = 0; i < this.bases.length; i++) {
      const index = (this.current + i) % this.bases.length;
      try {
        const res = await this.fetchFn(`${this.bases[index]}${path}`, init);
        if (res.status >= 500 && i < this.bases.length - 1) {
          lastError = new Error(`${this.bases[index]} answered ${res.status}`);
          continue;
        }
        this.current = index;
        return res;
      } catch (err) {
        if ((init.signal as AbortSignal | undefined)?.aborted) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  private async download(signal?: AbortSignal): Promise<void> {
    const wanted = this.announced !== undefined && this.announced !== this.ruleset?.version ? `?version=${this.announced}` : '';
    const res = await this.request(`/api/v1/sdk/ruleset${wanted}`, {
      headers: this.headers(this.etag ? { 'if-none-match': this.etag } : {}),
      signal: signal ?? AbortSignal.timeout(10_000),
    });
    if (res.status === 304) {
      this.synced();
      return;
    }
    if (!res.ok) throw new Error(`the server answered ${res.status} to the rules download`);
    const next = (await res.json()) as Ruleset;
    const changed = this.ruleset !== undefined && this.ruleset.version !== next.version;
    const previous = this.ruleset;
    this.ruleset = next;
    this.rulesFrom = 'server';
    this.saveSnapshot(next);
    this.etag = res.headers.get('etag') ?? undefined;
    this.synced();
    if (changed) {
      const flagsChanged = [...new Set([...Object.keys(previous!.flags), ...Object.keys(next.flags)])].filter(
        (k) => JSON.stringify(previous!.flags[k]) !== JSON.stringify(next.flags[k]),
      );
      // A changed audience can alter any flag, so then we name none rather than guess.
      const audiencesChanged = JSON.stringify(previous!.audiences) !== JSON.stringify(next.audiences);
      this.events.emit(ProviderEvents.ConfigurationChanged, audiencesChanged ? {} : { flagsChanged });
    }
  }

  /** Written to a temporary file first, so a crash never leaves half a snapshot. Failing to write is not fatal. */
  private saveSnapshot(ruleset: Ruleset): void {
    const file = this.options.snapshotFile;
    if (!file) return;
    this.snapshotWrite = this.snapshotWrite.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(ruleset), { mode: 0o600 });
        await rename(tmp, file);
      } catch {
        // A read-only disk must not take flag checks down with it.
      }
    });
  }

  private synced(): void {
    this.lastSync = Date.now();
    if (this.stale) {
      this.stale = false;
      this.events.emit(ProviderEvents.Ready, { message: 'Flagdock is back in sync' });
    }
  }

  private checkStale(): void {
    if (this.stale || this.closed || Date.now() - this.lastSync < this.staleAfterMs) return;
    this.stale = true;
    this.events.emit(ProviderEvents.Stale, { message: 'Flagdock has not reached its server for a while; serving the last known rules' });
  }

  /** At most one download runs at a time; a request that arrives meanwhile triggers one more afterwards. */
  private sync(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      try {
        do {
          this.syncAgain = false;
          await this.download().catch(() => undefined);
        } while (this.syncAgain && !this.closed);
      } finally {
        this.syncing = undefined;
      }
    })();
    return this.syncing;
  }

  private startPolling(): void {
    if (this.pollTimer || this.closed) return;
    this.pollTimer = setInterval(() => void this.sync(), this.pollIntervalMs);
    this.pollTimer.unref();
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async runStream(): Promise<void> {
    let wait = 500;
    while (!this.closed) {
      this.streamAbort = new AbortController();
      try {
        const res = await this.fetchFn(`${this.bases[this.current]}/api/v1/sdk/stream`, {
          headers: this.headers({ accept: 'text/event-stream' }),
          signal: this.streamAbort.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
        this.streamUp = true;
        this.stopPolling();
        wait = 500;
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(chunk, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            this.onStreamEvent(buffer.slice(0, end));
            buffer = buffer.slice(end + 2);
          }
        }
      } catch {
        // Fall through to polling and a later reconnect, at the next place in the list.
        if (!this.streamUp && this.bases.length > 1) this.current = (this.current + 1) % this.bases.length;
      }
      this.streamUp = false;
      if (this.closed) return;
      this.startPolling();
      await new Promise((r) => setTimeout(r, wait).unref());
      wait = Math.min(wait * 2, 30_000);
    }
  }

  private onStreamEvent(block: string): void {
    const lines = block.split('\n');
    const event = lines.find((l) => l.startsWith('event:'))?.slice(6).trim();
    if (event !== 'ruleset-changed') {
      // A heartbeat still proves the server is reachable and nothing has changed.
      if (this.ruleset) this.synced();
      return;
    }
    const data = lines.find((l) => l.startsWith('data:'))?.slice(5).trim();
    let version: number | undefined;
    try {
      version = (JSON.parse(data ?? '{}') as { version?: number }).version;
    } catch {
      version = undefined;
    }
    if (version !== undefined && version === this.ruleset?.version) this.synced();
    else {
      if (version !== undefined && version > (this.announced ?? 0)) this.announced = version;
      void this.sync();
    }
  }

  // --- Answering flag checks: memory only, no I/O ------------------------------------------------

  /**
   * With a sticky store: a person in a split keeps the value they were first given, as long as the flag still
   * has it. Everything else (off, targeting, excluded, errors) is answered as usual.
   */
  private async resolveSticky<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, kind: FlagKind): Promise<ResolutionDetails<T>> {
    const store = this.options.stickyStore;
    const user = context.targetingKey;
    if (!store || !this.ruleset || typeof user !== 'string' || user === '') return this.resolve(flagKey, defaultValue, context, kind);
    const ruleset = this.ruleset;
    const r = evaluate<T>(ruleset, flagKey, context as Record<string, unknown>, defaultValue, kind);
    if (r.reason !== 'SPLIT' || r.valueKey === undefined) return this.resolve(flagKey, defaultValue, context, kind);
    const id = `${flagKey}:${user}`;
    let kept: string | undefined;
    try {
      const stored = await store.get(id);
      const flag = ruleset.flags[flagKey]!;
      if (typeof stored === 'string' && Object.hasOwn(flag.values, stored)) kept = stored;
      else await store.set(id, r.valueKey);
    } catch {
      // A store that fails never breaks a flag check: the hash decides, as without a store.
    }
    if (kept === undefined || kept === r.valueKey) return this.resolve(flagKey, defaultValue, context, kind);
    return this.resolve(flagKey, defaultValue, context, kind, kept);
  }

  private resolve<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, kind: FlagKind, keep?: string): ResolutionDetails<T> {
    if (!this.ruleset) {
      return { value: defaultValue, reason: 'ERROR', errorCode: ErrorCode.PROVIDER_NOT_READY, errorMessage: 'Flagdock has no rules yet' };
    }
    let r = evaluate<T>(this.ruleset, flagKey, context as Record<string, unknown>, defaultValue, kind);
    let sticky = false;
    // A sticky value replaces what the split gave, as long as it fits the flag's kind.
    if (keep !== undefined && r.reason === 'SPLIT') {
      const value = this.ruleset.flags[flagKey]!.values[keep] as T;
      if (kind === 'json' || typeof value === (kind === 'boolean' ? 'boolean' : kind === 'number' ? 'number' : 'string')) {
        r = { ...r, value, valueKey: keep };
        sticky = true;
      }
    }
    if (this.usageIntervalMs > 0) {
      this.usage.record(flagKey, r.valueKey);
      // Who got which value, so goals can be compared. Only for people the app identifies.
      if (r.valueKey !== undefined && !r.excluded && typeof context.targetingKey === 'string' && context.targetingKey !== '') {
        this.activity.expose(flagKey, r.valueKey, context.targetingKey, pickBreakdown(this.options.breakdownBy, context as Record<string, unknown>));
      }
    }
    if (r.reason === 'ERROR') {
      return {
        value: defaultValue,
        reason: 'ERROR',
        errorCode: ERROR_CODES[r.errorCode ?? 'GENERAL'] ?? ErrorCode.GENERAL,
        ...(r.errorMessage ? { errorMessage: r.errorMessage } : {}),
      };
    }
    return {
      value: r.value,
      reason: this.stale ? 'STALE' : r.reason,
      ...(r.valueKey !== undefined ? { variant: r.valueKey } : {}),
      flagMetadata: { rulesetVersion: this.ruleset.version, ...(r.ruleId ? { ruleId: r.ruleId } : {}), ...(sticky ? { sticky: true } : {}) },
    };
  }

  /**
   * Runs one read or write through a migration flag. The flag's stage for this context decides:
   *
   * - `old`: only the old system runs.
   * - `both-old`: both run; the old one's answer is returned and the new one's errors are only counted.
   * - `both-new`: both run; the new one's answer is returned and the old one's errors are only counted.
   * - `new`: only the new system runs.
   *
   * Reads that run both are compared, and both are timed. The totals (never the answers) go to Flagdock
   * with the usage report, where the flag's Migration tab says whether the next stage looks safe.
   * If the flag is missing or broken, the old system is used. An error from the system in charge is thrown.
   */
  async migrate<T>(flagKey: string, context: EvaluationContext, options: MigrationOptions<T>): Promise<MigrationResult<T>> {
    const answer = this.resolve<string>(flagKey, 'old', context, 'string').value;
    const stage: MigrationStage = isMigrationStage(answer) ? answer : 'old';
    const share = options.checkShare ?? 1;
    const both = (stage === 'both-old' || stage === 'both-new') && (options.write || share >= 1 || Math.random() < share);
    const leadIsNew = stage === 'new' || stage === 'both-new';
    const lead = leadIsNew ? options.new : options.old;
    const other = leadIsNew ? options.old : options.new;
    const report = this.usageIntervalMs > 0;

    const timed = async (fn: () => T | Promise<T>): Promise<{ ok: true; value: T; ms: number } | { ok: false; error: unknown; ms: number }> => {
      const start = performance.now();
      try {
        const value = await fn();
        return { ok: true, value, ms: performance.now() - start };
      } catch (error) {
        return { ok: false, error, ms: performance.now() - start };
      }
    };

    let leadRun: Awaited<ReturnType<typeof timed>>;
    let otherRun: Awaited<ReturnType<typeof timed>> | undefined;
    if (!both) {
      leadRun = await timed(lead);
    } else if (options.write) {
      // The second system only gets the write once the one in charge has it.
      leadRun = await timed(lead);
      if (leadRun.ok) otherRun = await timed(other);
    } else {
      [leadRun, otherRun] = await Promise.all([timed(lead), timed(other)]);
    }

    let compared = false;
    let mismatch = false;
    if (!options.write && leadRun.ok && otherRun?.ok) {
      compared = true;
      const [o, n] = leadIsNew ? [otherRun.value, leadRun.value] : [leadRun.value, otherRun.value];
      try {
        mismatch = !(options.compare ? options.compare(o, n) : isDeepStrictEqual(o, n));
      } catch {
        mismatch = true;
      }
    }
    if (report) {
      const oldRun = leadIsNew ? otherRun : leadRun;
      const newRun = leadIsNew ? leadRun : otherRun;
      this.migrations.record(flagKey, stage, {
        compared, mismatch,
        oldError: oldRun ? !oldRun.ok : false, newError: newRun ? !newRun.ok : false,
        ...(oldRun ? { oldMs: oldRun.ms } : {}), ...(newRun ? { newMs: newRun.ms } : {}),
      });
    }
    if (!leadRun.ok) throw leadRun.error;
    return { result: leadRun.value, stage, mismatch };
  }

  /**
   * Explains what a flag returns for one context and why: the answer plus what each rule looked at.
   * For debugging; it is not counted as usage. Returns null before the first rules arrive.
   */
  explain(flagKey: string, context: EvaluationContext): { resolution: Resolution; trace: TraceStep[]; rulesetVersion: number } | null {
    if (!this.ruleset) return null;
    const trace: TraceStep[] = [];
    const resolution = evaluate(this.ruleset, flagKey, context as Record<string, unknown>, null, undefined, trace);
    return { resolution, trace, rulesetVersion: this.ruleset.version };
  }

  /**
   * Every flag's answer for one person, in the shape `@flagdock/web` takes as `bootstrap`. Render it into
   * the page so the browser starts with the right values and no flicker. Holds answers only, never rules.
   * Not counted as usage. Returns null before the first rules arrive.
   */
  answersFor(context: EvaluationContext): FlagdockAnswers | null {
    if (!this.ruleset) return null;
    const flags = Object.keys(this.ruleset.flags).map((key): FlagAnswer => {
      const r = evaluate(this.ruleset!, key, context as Record<string, unknown>, null);
      if (r.reason === 'ERROR') return { key, errorCode: r.errorCode ?? 'GENERAL', errorDetails: r.errorMessage ?? 'Evaluation failed' };
      return { key, value: r.value, reason: r.reason, ...(r.valueKey !== undefined ? { variant: r.valueKey } : {}), ...(r.excluded ? { metadata: { excluded: true as const } } : {}) };
    });
    return { context: { ...context } as Record<string, JsonValue>, flags, metadata: { rulesetVersion: this.ruleset.version } };
  }

  async resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, context: EvaluationContext, _logger?: Logger) {
    return this.resolveSticky(flagKey, defaultValue, context, 'boolean');
  }

  async resolveStringEvaluation(flagKey: string, defaultValue: string, context: EvaluationContext, _logger?: Logger) {
    return this.resolveSticky(flagKey, defaultValue, context, 'string');
  }

  async resolveNumberEvaluation(flagKey: string, defaultValue: number, context: EvaluationContext, _logger?: Logger) {
    return this.resolveSticky(flagKey, defaultValue, context, 'number');
  }

  async resolveObjectEvaluation<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, _logger?: Logger) {
    return this.resolveSticky(flagKey, defaultValue, context, 'json');
  }
}
