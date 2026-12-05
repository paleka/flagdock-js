import {
  ErrorCode,
  OpenFeatureEventEmitter,
  ProviderEvents,
  type EvaluationContext,
  type JsonValue,
  type Logger,
  type Provider,
  type ResolutionDetails,
} from '@openfeature/web-sdk';
import { ActivityLog, murmur3, pickBreakdown, UsageCounter } from '@flagdock/core';

const SDK_NAME = 'web';
const SDK_VERSION = '0.4.0';

/** The small part of `localStorage` this provider uses. */
export interface AnswerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface FlagdockWebOptions {
  /** A browser SDK key (`hbf_web_…`). Safe to ship in a web page: it can only fetch answers. */
  key: string;
  /** Where to get answers from. Defaults to the Flagdock edge, `https://edge.flagdock.com`. */
  url?: string;
  /** Name shown under "Connected apps" in the console. */
  appName?: string;
  /** Where answers are kept between page loads. Defaults to `localStorage` when there is one; `null` turns it off. */
  storage?: AnswerStorage | null;
  /** Follow changes live. Default true. */
  stream?: boolean;
  /**
   * Attributes of the context to send with each person's first value, so the console can split
   * results by them: for example `['country', 'plan']`. At most 5. Pick coarse attributes that
   * group many people; never send names, emails or other personal data. Default: none.
   */
  breakdownBy?: string[];
  /** How often usage counts are sent. Default 60 seconds; 0 turns reporting off. */
  usageIntervalMs?: number;
  /**
   * Answers to start from, for the first person, before anything is fetched: usually the answers
   * your server computed while rendering the page (`provider.answersFor(context)` in `@flagdock/node`,
   * or the body of the edge's `POST /ofrep/v1/evaluate/flags`). With them the first render already shows
   * the right values, with no flicker and no network wait. Used only while the context is the one
   * they were made for, when they name it.
   */
  bootstrap?: FlagdockAnswers | null;
  /**
   * Wait for the server before starting, even when saved or bootstrap answers are at hand. Default false:
   * the page starts at once from those answers and they are replaced as soon as the server answers.
   */
  waitForServer?: boolean;
  /** How long one request for answers may take before it counts as failed. Default 5 seconds. */
  timeoutMs?: number;
  /** Saved answers older than this are not used. Default 30 days. */
  maxSavedAgeMs?: number;
  /** Replace `fetch`, mainly for tests. */
  fetch?: typeof fetch;
}

/** One flag's answer, as the edge sends it. */
export interface FlagAnswer {
  key: string;
  value?: JsonValue;
  variant?: string;
  reason?: string;
  errorCode?: string;
  errorDetails?: string;
  /** excluded: this person was kept out of a test (another test's people, or the holdout). */
  metadata?: { excluded?: boolean };
}

/** Answers for one person, in the shape of the edge's bulk OFREP response. */
export interface FlagdockAnswers {
  flags: FlagAnswer[];
  /** The context the answers were made for. When given, they are only used for that same context. */
  context?: Record<string, unknown>;
  metadata?: { rulesetVersion?: number };
}

/** Where the answers in memory came from. */
export type AnswersSource = 'server' | 'saved' | 'bootstrap';

interface Answer {
  key: string;
  value?: JsonValue;
  variant?: string;
  reason?: string;
  errorCode?: string;
  errorDetails?: string;
  metadata?: { excluded?: boolean };
}

interface Stored {
  /** A hash of the context, so storage holds no names or email addresses. */
  context: string;
  etag?: string;
  answers: Answer[];
  savedAt?: number;
}

/** Answers for this many people are kept, newest first (for example signed out and signed in). */
const SAVED_PEOPLE = 5;

/** JSON with object keys sorted, so the same context always gives the same text. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

/** 64 bits of hash: two seeds of MurmurHash3, plus the length. */
function contextHash(text: string): string {
  return `${murmur3(text, 0).toString(36)}.${murmur3(text, 0x9747b28c).toString(36)}.${text.length.toString(36)}`;
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  if (typeof AbortController === 'undefined') return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

type Kind = 'boolean' | 'string' | 'number' | 'object';

function kindOf(value: JsonValue | undefined): Kind | undefined {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  return value === undefined ? undefined : 'object';
}

/**
 * OpenFeature web provider for Flagdock.
 *
 * The browser never sees rules, audiences or user lists. It sends the current
 * context to the server, gets back one answer per flag, and reads flags from
 * that list with no further network calls. Answers are fetched again when the
 * context changes, when the server says the rules changed, and when the tab
 * comes back into view.
 *
 * Built to survive a slow or broken network: answers are kept in storage for
 * the last few people, and a page can also hand over answers its server
 * computed. With either, the provider is ready at once and swaps in fresh
 * answers when the server replies. While the server cannot be reached it keeps
 * serving the last answers (reason STALE), retries with growing pauses, and
 * says so with the Stale and Ready events.
 */
export class FlagdockWebProvider implements Provider {
  readonly metadata = { name: 'flagdock-web' } as const;
  readonly runsOn = 'client' as const;
  readonly events = new OpenFeatureEventEmitter();

  private answers = new Map<string, Answer>();
  private etag: string | undefined;
  private context: EvaluationContext = {};
  private contextId = contextHash('{}');
  private source: AnswersSource | undefined;
  private stale = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryWait = 0;
  private bootstrap: FlagdockAnswers | null | undefined;
  private readonly listeners = new Set<() => void>();
  private closed = false;
  private streamAbort: AbortController | undefined;
  private usageTimer: ReturnType<typeof setInterval> | undefined;
  private fetching: Promise<void> | undefined;
  private fetchAgain = false;
  private readonly usage = new UsageCounter();
  private readonly activity = new ActivityLog();
  private readonly instanceId = Math.random().toString(36).slice(2) + Date.now().toString(36);

  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly storage: AnswerStorage | null;
  private readonly storageKey: string;
  private readonly usageIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxSavedAgeMs: number;
  /** When the answers last came from Flagdock, reported for the SDK health page. */
  private lastSync = 0;
  private readonly onVisible = () => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') void this.refresh();
  };
  private readonly onHide = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') void this.flushUsage(true);
  };

  constructor(private readonly options: FlagdockWebOptions) {
    if (!options.key) throw new Error('FlagdockWebProvider needs a browser SDK key');
    this.base = (options.url ?? 'https://edge.flagdock.com').replace(/\/+$/, '');
    this.fetchFn = options.fetch ?? ((...args) => fetch(...args));
    this.usageIntervalMs = options.usageIntervalMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.maxSavedAgeMs = options.maxSavedAgeMs ?? 30 * 24 * 60 * 60_000;
    this.bootstrap = options.bootstrap;
    // Different keys must not read each other's answers, so the tail of the key is part of the name.
    this.storageKey = `hbflags:${options.key.slice(-8)}`;
    let storage = options.storage;
    if (storage === undefined) {
      try {
        storage = typeof localStorage === 'undefined' ? null : localStorage;
      } catch {
        storage = null; // Storage can be blocked, for example in private browsing.
      }
    }
    this.storage = storage;
  }

  /** Where the answers in memory came from, or undefined when there are none. */
  get answersSource(): AnswersSource | undefined {
    return this.source;
  }

  /** True while the server cannot be reached and the last known answers are being served. */
  get isStale(): boolean {
    return this.stale;
  }

  /**
   * Calls `listener` whenever the answers or the provider's state change, for UI bindings such as
   * `@flagdock/react`. Returns a function that stops the calls.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // One broken listener must not stop the others.
      }
    }
  }

  /**
   * Loads bootstrap or saved answers for `context` at once, with no network call, so the very first
   * render can read flags before `initialize` runs. `initialize` with the same context then only refreshes.
   * Returns whether there were answers to load.
   */
  prime(context: EvaluationContext = {}): boolean {
    this.setContext(context);
    const ready = this.source !== undefined || this.fromBootstrap() || this.restore();
    if (ready) this.notify();
    return ready;
  }

  async initialize(context: EvaluationContext = {}): Promise<void> {
    if (contextHash(stableJson(context)) !== this.contextId) this.forget();
    this.setContext(context);
    try {
      await this.load();
    } finally {
      // Even when the first answers could not be had: retries, the stream and a tab coming back into
      // view can still fetch them, and the provider then reports itself ready.
      if (this.options.stream !== false) void this.runStream();
      if (this.usageIntervalMs > 0) this.usageTimer = setInterval(() => void this.flushUsage(), this.usageIntervalMs);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.onVisible);
        document.addEventListener('visibilitychange', this.onHide);
      }
    }
  }

  async onContextChange(_old: EvaluationContext, next: EvaluationContext): Promise<void> {
    this.setContext(next);
    // Another person's answers must never be shown, so forget them before asking again.
    this.forget();
    this.notify();
    await this.load();
  }

  private forget(): void {
    this.answers = new Map();
    this.etag = undefined;
    this.source = undefined;
  }

  /**
   * Gets answers for the current context: from the bootstrap or storage at once when there are some
   * (fresh ones follow in the background), otherwise from the server. Throws only when there is nothing at all.
   */
  private async load(): Promise<void> {
    const contextId = this.contextId;
    const ready = this.source !== undefined || this.fromBootstrap() || this.restore();
    if (ready) this.notify();
    if (ready && !this.options.waitForServer) {
      void this.refresh();
      return;
    }
    try {
      await this.fetchAnswers();
    } catch (err) {
      if (contextId !== this.contextId) throw err instanceof Error ? err : new Error(String(err));
      this.failed();
      // Answers saved for this same person are better than none; otherwise say we could not start.
      if (!ready) throw err instanceof Error ? err : new Error(String(err));
    }
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.streamAbort?.abort();
    if (this.usageTimer) clearInterval(this.usageTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisible);
      document.removeEventListener('visibilitychange', this.onHide);
    }
    if (this.usageIntervalMs > 0) await this.flushUsage();
  }

  /** Asks the server again now. Resolves when the answers are up to date; never throws. */
  refresh(): Promise<void> {
    if (this.fetching) {
      this.fetchAgain = true;
      return this.fetching;
    }
    this.fetching = (async () => {
      try {
        do {
          this.fetchAgain = false;
          await this.fetchAnswers().catch(() => this.failed());
        } while (this.fetchAgain && !this.closed);
      } finally {
        this.fetching = undefined;
      }
    })();
    return this.fetching;
  }

  // --- Talking to the server ---------------------------------------------------------------------

  private setContext(context: EvaluationContext): void {
    this.context = context;
    this.contextId = contextHash(stableJson(context));
  }

  // --- Keeping going when the network does not ----------------------------------------------------

  /** A request failed: serve what we have, say so once, and try again later. */
  private failed(): void {
    if (this.closed) return;
    if (!this.stale) {
      this.stale = true;
      // With no answers at all OpenFeature already reports an error; Ready follows once answers arrive.
      if (this.answers.size > 0) this.events.emit(ProviderEvents.Stale, { message: 'Flagdock cannot be reached; showing the last known answers' });
      this.notify();
    }
    if (this.retryTimer) return;
    this.retryWait = Math.min(Math.max(this.retryWait * 2, 2000), 60_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.closed) void this.refresh();
    }, this.retryWait);
  }

  /** A request worked. */
  private succeeded(): void {
    this.retryWait = 0;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (this.stale) {
      this.stale = false;
      this.events.emit(ProviderEvents.Ready, { message: 'Flagdock is reachable again' });
      this.notify();
    }
  }

  /** Takes the bootstrap answers, once, if they were made for the current context. */
  private fromBootstrap(): boolean {
    const bootstrap = this.bootstrap;
    this.bootstrap = undefined;
    if (!bootstrap || !Array.isArray(bootstrap.flags)) return false;
    if (bootstrap.context !== undefined && contextHash(stableJson(bootstrap.context)) !== this.contextId) return false;
    this.answers = new Map(bootstrap.flags.filter((a) => a && typeof a.key === 'string').map((a) => [a.key, a]));
    this.source = 'bootstrap';
    return true;
  }

  private readSaved(): Stored[] {
    try {
      const raw = this.storage?.getItem(this.storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as { v?: number; entries?: Stored[] } | Stored;
      const entries = 'entries' in parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
      return entries.filter((e) => e && typeof e.context === 'string' && Array.isArray(e.answers));
    } catch {
      return [];
    }
  }

  private save(entry: Stored): void {
    try {
      const entries = [entry, ...this.readSaved().filter((e) => e.context !== entry.context)].slice(0, SAVED_PEOPLE);
      this.storage?.setItem(this.storageKey, JSON.stringify({ v: 2, entries }));
    } catch {
      // A full or blocked storage only costs the head start on the next page load.
    }
  }

  /** The newest rules version the stream announced. */
  private announced: number | undefined;

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.options.key}`, ...(this.announced ? { 'x-hbflags-version': String(this.announced) } : {}), ...extra };
  }

  private restore(): boolean {
    const saved = this.readSaved().find((e) => e.context === this.contextId);
    if (!saved) return false;
    if (saved.savedAt !== undefined && Date.now() - saved.savedAt > this.maxSavedAgeMs) return false;
    this.answers = new Map(saved.answers.map((a) => [a.key, a]));
    this.etag = saved.etag;
    this.source = 'saved';
    return true;
  }

  private async fetchAnswers(): Promise<void> {
    const contextId = this.contextId;
    const signal = timeoutSignal(this.timeoutMs);
    const res = await this.fetchFn(`${this.base}/ofrep/v1/evaluate/flags`, {
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json', ...(this.etag ? { 'if-none-match': this.etag } : {}) }),
      body: JSON.stringify({ context: this.context }),
      ...(signal ? { signal } : {}),
    });
    // The context changed while we waited: these answers are for someone else.
    if (contextId !== this.contextId) return;
    if (res.status === 304) {
      const wasServer = this.source === 'server';
      this.source = 'server';
      this.lastSync = Date.now();
      this.succeeded();
      if (!wasServer) this.notify();
      return;
    }
    if (!res.ok) throw new Error(`Flagdock answered ${res.status}`);
    const body = (await res.json()) as { flags?: Answer[] };
    if (contextId !== this.contextId) return;

    const next = new Map((body.flags ?? []).map((a) => [a.key, a]));
    const flagsChanged = [...new Set([...this.answers.keys(), ...next.keys()])].filter(
      (k) => JSON.stringify(this.answers.get(k)) !== JSON.stringify(next.get(k)),
    );
    const hadAnswers = this.answers.size > 0;
    this.answers = next;
    this.source = 'server';
    this.lastSync = Date.now();
    this.etag = res.headers.get('etag') ?? undefined;
    this.save({ context: contextId, answers: [...next.values()], savedAt: Date.now(), ...(this.etag ? { etag: this.etag } : {}) });
    this.succeeded();
    if (hadAnswers && flagsChanged.length > 0) this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged });
    this.notify();
  }

  private async runStream(): Promise<void> {
    let wait = 1000;
    let everConnected = false;
    while (!this.closed) {
      this.streamAbort = new AbortController();
      try {
        const res = await this.fetchFn(`${this.base}/api/v1/sdk/stream`, {
          headers: this.headers({ accept: 'text/event-stream' }),
          signal: this.streamAbort.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
        wait = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let first = true;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!block.startsWith('event: ruleset-changed')) continue;
            // Sent along with the next request, so an edge that has not heard of this version yet still answers with it.
            const announced = /"version"\s*:\s*(\d+)/.exec(block)?.[1];
            if (announced && Number(announced) > (this.announced ?? 0)) this.announced = Number(announced);
            // The first event of the first connection only repeats what we just fetched, unless the
            // answers came from storage or the page. Every later one means a change, or a reconnect
            // that may have missed one. Asking again is cheap: the server answers 304 when nothing differs.
            if (!(first && !everConnected && this.source === 'server' && !this.stale)) void this.refresh();
            first = false;
            everConnected = true;
          }
        }
      } catch {
        // Reconnect below.
      }
      if (this.closed) return;
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 30_000);
    }
  }

  /**
   * Sends the usage counted so far. `leaving` asks the browser to finish the
   * request even if the page is going away. Never throws.
   */
  async flushUsage(leaving = false): Promise<void> {
    const counts = this.usage.drain();
    const activity = this.activity.drain();
    try {
      const res = await this.fetchFn(`${this.base}/api/v1/sdk/usage`, {
        method: 'POST',
        headers: this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          app: {
            name: this.options.appName ?? 'web-app', instanceId: this.instanceId, sdk: SDK_NAME, sdkVersion: SDK_VERSION,
            ...(this.source ? { rulesSource: this.source === 'saved' ? 'cache' : this.source } : {}),
            ...(this.lastSync ? { syncedAt: new Date(this.lastSync).toISOString() } : {}),
          },
          counts,
          ...(activity.exposures.length > 0 ? { exposures: activity.exposures } : {}),
          ...(activity.events.length > 0 ? { events: activity.events } : {}),
        }),
        ...(leaving ? { keepalive: true } : {}),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      this.usage.restore(counts);
      this.activity.restore(activity);
    }
  }

  /**
   * Reports that a person did something, such as placing an order. Flagdock compares how often people
   * reach a flag's goal depending on the value they got. Called by OpenFeature's `client.track(name, context, { value })`.
   * Needs the person's ID (targetingKey) in the context; without one the event is dropped.
   */
  track(trackingEventName: string, context?: EvaluationContext, trackingEventDetails?: { value?: number }): void {
    const user = context?.targetingKey ?? this.context.targetingKey;
    if (this.usageIntervalMs <= 0 || typeof user !== 'string' || user === '') return;
    this.activity.track(trackingEventName, user, trackingEventDetails?.value);
  }

  // --- Reading flags: from memory, synchronously -------------------------------------------------

  private resolve<T extends JsonValue>(flagKey: string, defaultValue: T, kind: Kind): ResolutionDetails<T> {
    const answer = this.answers.get(flagKey);
    const fail = (errorCode: ErrorCode, errorMessage: string): ResolutionDetails<T> => {
      if (this.usageIntervalMs > 0) this.usage.record(flagKey, undefined);
      return { value: defaultValue, reason: 'ERROR', errorCode, errorMessage };
    };
    if (!answer) return fail(ErrorCode.FLAG_NOT_FOUND, `Flag "${flagKey}" does not exist`);
    if (answer.errorCode) {
      const code = (Object.values(ErrorCode) as string[]).includes(answer.errorCode) ? (answer.errorCode as ErrorCode) : ErrorCode.GENERAL;
      return fail(code, answer.errorDetails ?? 'Evaluation failed');
    }
    if (kindOf(answer.value) !== kind) return fail(ErrorCode.TYPE_MISMATCH, `Flag "${flagKey}" is not a ${kind} flag`);
    if (this.usageIntervalMs > 0) {
      this.usage.record(flagKey, answer.variant);
      const user = this.context.targetingKey;
      // Not for people a slice kept out of a test: they are not part of its results.
      if (answer.variant !== undefined && answer.metadata?.excluded !== true && typeof user === 'string' && user !== '') {
        this.activity.expose(flagKey, answer.variant, user, pickBreakdown(this.options.breakdownBy, this.context as Record<string, unknown>));
      }
    }
    // STALE: the server cannot be reached. CACHED: saved or bootstrap answers, before the server has replied.
    const reason = this.stale ? 'STALE' : this.source !== 'server' ? 'CACHED' : answer.reason;
    return {
      value: answer.value as T,
      ...(reason ? { reason } : {}),
      ...(answer.variant !== undefined ? { variant: answer.variant } : {}),
    };
  }

  resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, _context?: EvaluationContext, _logger?: Logger) {
    return this.resolve(flagKey, defaultValue, 'boolean');
  }

  resolveStringEvaluation(flagKey: string, defaultValue: string, _context?: EvaluationContext, _logger?: Logger) {
    return this.resolve(flagKey, defaultValue, 'string');
  }

  resolveNumberEvaluation(flagKey: string, defaultValue: number, _context?: EvaluationContext, _logger?: Logger) {
    return this.resolve(flagKey, defaultValue, 'number');
  }

  resolveObjectEvaluation<T extends JsonValue>(flagKey: string, defaultValue: T, _context?: EvaluationContext, _logger?: Logger) {
    return this.resolve(flagKey, defaultValue, 'object');
  }
}
