import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { ErrorCode, type EvaluationContext, type JsonValue, type Provider, type ResolutionDetails } from '@openfeature/server-sdk';
import { evaluate, type FlagKind, type Ruleset } from '@flagdock/core';

export type FlagValues = Record<string, JsonValue>;

const kindOf = (value: JsonValue): FlagKind =>
  typeof value === 'boolean' ? 'boolean' : typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'json';

/**
 * Flags for tests: no server, no network, no shared state between tests that run side by side.
 *
 * Values come from three places, the first that knows the flag wins:
 * 1. what the running test set with `withFlags` or `eachValue`,
 * 2. values given to the constructor or `set`,
 * 3. a ruleset fixture exported from the real server, evaluated with the real rules.
 */
export class TestFlags {
  private readonly scoped = new AsyncLocalStorage<FlagValues>();
  private base: FlagValues;
  private ruleset: Ruleset | undefined;

  constructor(options: { values?: FlagValues; ruleset?: Ruleset | string } = {}) {
    this.base = { ...options.values };
    if (options.ruleset) this.loadRuleset(options.ruleset);
  }

  /** Uses a ruleset exported with `flagdock-export` (a file path or the parsed object). */
  loadRuleset(ruleset: Ruleset | string): this {
    this.ruleset = typeof ruleset === 'string' ? (JSON.parse(readFileSync(ruleset, 'utf8')) as Ruleset) : ruleset;
    return this;
  }

  /** Sets values for every test from here on. Prefer `withFlags` inside a test. */
  set(values: FlagValues): this {
    Object.assign(this.base, values);
    return this;
  }

  /** Forgets everything set with `set`. Call it in `afterEach` if tests use `set`. */
  reset(): this {
    this.base = {};
    return this;
  }

  /** Runs `fn` with these flag values, then puts things back, even when `fn` throws. Nests, and is safe in parallel tests. */
  withFlags<T>(values: FlagValues, fn: () => T): T {
    return this.scoped.run({ ...this.scoped.getStore(), ...values }, fn);
  }

  /**
   * Runs `fn` once for every value the flag can have, so no branch goes untested.
   * The values come from the ruleset fixture; an on/off flag without one runs with true and false.
   */
  async eachValue(flagKey: string, fn: (value: JsonValue, valueKey: string) => unknown, values?: JsonValue[]): Promise<void> {
    const known = this.ruleset?.flags[flagKey]?.values;
    const cases: Array<[string, JsonValue]> = values ? values.map((v) => [JSON.stringify(v), v])
      : known ? Object.entries(known)
      : [['on', true], ['off', false]];
    for (const [key, value] of cases) {
      try {
        await this.withFlags({ [flagKey]: value }, () => fn(value, key));
      } catch (err) {
        if (err instanceof Error) err.message = `With ${flagKey} = ${JSON.stringify(value)}: ${err.message}`;
        throw err;
      }
    }
  }

  /** The OpenFeature provider to register: `OpenFeature.setProvider(flags.provider)`. */
  readonly provider: Provider = {
    metadata: { name: 'flagdock-testing' },
    runsOn: 'server',
    resolveBooleanEvaluation: async (key, fallback, context) => this.resolve(key, fallback, context, 'boolean'),
    resolveStringEvaluation: async (key, fallback, context) => this.resolve(key, fallback, context, 'string'),
    resolveNumberEvaluation: async (key, fallback, context) => this.resolve(key, fallback, context, 'number'),
    resolveObjectEvaluation: async <T extends JsonValue>(key: string, fallback: T, context: EvaluationContext) => this.resolve(key, fallback, context, 'json'),
  };

  private resolve<T extends JsonValue>(flagKey: string, fallback: T, context: EvaluationContext, kind: FlagKind): ResolutionDetails<T> {
    const forced = { ...this.base, ...this.scoped.getStore() };
    if (Object.hasOwn(forced, flagKey)) {
      const value = forced[flagKey] as JsonValue;
      if (kind !== 'json' && kindOf(value) !== kind) {
        return { value: fallback, reason: 'ERROR', errorCode: ErrorCode.TYPE_MISMATCH, errorMessage: `The test set "${flagKey}" to a ${kindOf(value)}, but the code asked for a ${kind}` };
      }
      return { value: value as T, reason: 'STATIC' };
    }
    if (this.ruleset) {
      const r = evaluate<T>(this.ruleset, flagKey, context as Record<string, unknown>, fallback, kind);
      if (r.reason !== 'ERROR') return { value: r.value, reason: r.reason, ...(r.valueKey !== undefined ? { variant: r.valueKey } : {}) };
      if (r.errorCode !== 'FLAG_NOT_FOUND') {
        return { value: fallback, reason: 'ERROR', errorCode: ErrorCode[r.errorCode ?? 'GENERAL'], ...(r.errorMessage ? { errorMessage: r.errorMessage } : {}) };
      }
    }
    return { value: fallback, reason: 'ERROR', errorCode: ErrorCode.FLAG_NOT_FOUND, errorMessage: `No test value for "${flagKey}". Set one with withFlags, or load a ruleset that has it.` };
  }
}

/** A ready-made instance for the common case of one set of flags per test run. */
export const testFlags = new TestFlags();
export const withFlags: TestFlags['withFlags'] = (values, fn) => testFlags.withFlags(values, fn);
export const eachValue: TestFlags['eachValue'] = (flagKey, fn, values) => testFlags.eachValue(flagKey, fn, values);
