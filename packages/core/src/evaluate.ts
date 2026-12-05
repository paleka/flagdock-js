import { attribute, inAudience, matchesAll, matchesCondition, onList } from './conditions.js';
import { BUCKETS, rolloutBucket, splitBucket } from './hash.js';
import type { EvaluationContext, FlagConfig, FlagKind, JsonValue, PrerequisiteTrace, Resolution, Rule, Ruleset, TraceCheck, TraceStep } from './types.js';

/** How many flags deep prerequisites may go. Deeper chains, and loops, are treated as broken. */
export const MAX_PREREQUISITE_DEPTH = 10;

/** Results that come from a prerequisite chain that is too deep or loops, so every flag above them breaks too. */
const brokenChains = new WeakSet<object>();

function bucketValueFor(rule: Rule, context: EvaluationContext): string | undefined {
  const raw = attribute(context, rule.bucketBy ?? 'targetingKey');
  if (typeof raw === 'string') return raw === '' ? undefined : raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return undefined;
}

/**
 * The same decision as ruleMatches, but it looks at everything instead of stopping at the
 * first miss, and writes down what it saw. Used only when someone asks "why".
 */
function ruleMatchesTraced(
  rule: Rule,
  flag: FlagConfig,
  ruleset: Ruleset,
  context: EvaluationContext,
  checks: TraceCheck[],
): { matched: boolean; bucket?: number } {
  const look = (condition: NonNullable<Rule['conditions']>[number]) => ({
    condition, actual: attribute(context, condition.attribute), passed: matchesCondition(condition, context),
  });
  for (const condition of rule.conditions ?? []) checks.push({ kind: 'condition', ...look(condition) });
  for (const key of rule.audiences ?? []) {
    const audience = Object.hasOwn(ruleset.audiences, key) ? ruleset.audiences[key] : undefined;
    checks.push({ kind: 'audience', audience: key, known: audience !== undefined, passed: inAudience(audience, context), ...(onList(audience, context) !== undefined ? { listed: onList(audience, context) } : {}), conditions: (audience?.conditions ?? []).map(look) });
  }
  // The plain path stops at the first miss, so it only reports a bucket when everything before it passed.
  const reachedOwnCheck = checks.every((c) => c.passed);
  let bucket: number | undefined;
  let own = true;
  if (rule.type === 'audience') own = checks.length > 0;
  if (rule.type === 'users') {
    const key = context.targetingKey;
    own = typeof key === 'string' && (rule.users ?? []).includes(key);
    checks.push({ kind: 'users', targetingKey: key, passed: own });
  }
  if (rule.type === 'percentage') {
    const value = bucketValueFor(rule, context);
    const percentage = Math.min(100, Math.max(0, rule.percentage ?? 0));
    const threshold = Math.round(percentage * (BUCKETS / 100));
    bucket = value === undefined ? undefined : rolloutBucket(rule.salt ?? flag.key, value);
    own = bucket !== undefined && bucket < threshold;
    checks.push({ kind: 'percentage', bucketBy: rule.bucketBy ?? 'targetingKey', bucketValue: value, bucket, threshold, percentage, passed: own });
  }
  if (!['everyone', 'audience', 'users', 'percentage'].includes(rule.type)) own = false;
  return { matched: own && checks.every((c) => c.passed), ...(bucket !== undefined && reachedOwnCheck ? { bucket } : {}) };
}

function ruleMatches(
  rule: Rule,
  flag: FlagConfig,
  ruleset: Ruleset,
  context: EvaluationContext,
): { matched: boolean; bucket?: number } {
  if (!matchesAll(rule.conditions, context)) return { matched: false };
  for (const key of rule.audiences ?? []) {
    if (!inAudience(Object.hasOwn(ruleset.audiences, key) ? ruleset.audiences[key] : undefined, context)) return { matched: false };
  }
  switch (rule.type) {
    case 'everyone':
      return { matched: true };
    case 'audience':
      // An audience rule that names no audience and no condition is a mistake; match nobody.
      return { matched: (rule.audiences?.length ?? 0) + (rule.conditions?.length ?? 0) > 0 };
    case 'users': {
      const key = context.targetingKey;
      return { matched: typeof key === 'string' && (rule.users ?? []).includes(key) };
    }
    case 'percentage': {
      const value = bucketValueFor(rule, context);
      if (value === undefined) return { matched: false };
      const bucket = rolloutBucket(rule.salt ?? flag.key, value);
      const threshold = Math.round(Math.min(100, Math.max(0, rule.percentage ?? 0)) * (BUCKETS / 100));
      return { matched: bucket < threshold, bucket };
    }
    default:
      return { matched: false };
  }
}

/** Whether the person is inside every slice of the rule. Fills `checks` when tracing. */
function inSlices(rule: Rule, context: EvaluationContext, checks?: TraceCheck[]): boolean {
  const value = bucketValueFor(rule, context);
  for (const slice of rule.slices ?? []) {
    const bucket = value === undefined ? undefined : rolloutBucket(slice.salt, value);
    const passed = bucket !== undefined && bucket >= slice.from && bucket < slice.to;
    checks?.push({ kind: 'slice', salt: slice.salt, bucket, from: slice.from, to: slice.to, passed });
    if (!passed) return false;
  }
  return true;
}

function pickFromSplit(
  split: Array<{ value: string; weight: number }>,
  rule: Rule,
  flag: FlagConfig,
  context: EvaluationContext,
): string | undefined {
  const usable = split.filter((s) => s.weight > 0);
  const total = usable.reduce((sum, s) => sum + s.weight, 0);
  if (total <= 0) return undefined;
  const value = bucketValueFor(rule, context);
  // Without something stable to hash, everyone gets the first value rather than a random one.
  if (value === undefined) return usable[0]!.value;
  const point = (splitBucket(rule.salt ?? flag.key, value) / BUCKETS) * total;
  let upto = 0;
  for (const s of usable) {
    upto += s.weight;
    if (point < upto) return s.value;
  }
  return usable[usable.length - 1]!.value;
}

function kindOf(value: JsonValue): FlagKind {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  return 'json';
}

/**
 * Decides what one flag returns for one context. Pure and synchronous: no I/O,
 * no clock, no randomness, so the server and every SDK agree exactly.
 *
 * @param fallback returned when the flag is unknown or its configuration is broken.
 * @param expectedKind when given, a flag of another kind returns the fallback with TYPE_MISMATCH.
 * @param trace when given, filled with what each rule looked at, for "why this value" explanations.
 * @param prerequisiteTrace when given, filled with what each prerequisite gave, in order, up to the first that failed.
 */
export function evaluate<T extends JsonValue = JsonValue>(
  ruleset: Ruleset,
  flagKey: string,
  context: EvaluationContext,
  fallback: T,
  expectedKind?: FlagKind,
  trace?: TraceStep[],
  prerequisiteTrace?: PrerequisiteTrace[],
): Resolution<T> {
  return evaluateAt(ruleset, flagKey, context, fallback, expectedKind, trace, prerequisiteTrace, 0);
}

function evaluateAt<T extends JsonValue>(
  ruleset: Ruleset,
  flagKey: string,
  context: EvaluationContext,
  fallback: T,
  expectedKind: FlagKind | undefined,
  trace: TraceStep[] | undefined,
  prerequisiteTrace: PrerequisiteTrace[] | undefined,
  depth: number,
): Resolution<T> {
  const flag = Object.hasOwn(ruleset.flags, flagKey) ? ruleset.flags[flagKey] : undefined;
  if (!flag) {
    return { value: fallback, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND', errorMessage: `Flag "${flagKey}" does not exist` };
  }
  if (expectedKind && flag.kind !== expectedKind) {
    return {
      value: fallback,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH',
      errorMessage: `Flag "${flagKey}" is a ${flag.kind} flag, not ${expectedKind}`,
    };
  }

  const serve = (valueKey: string, rest: Omit<Resolution<T>, 'value' | 'valueKey'>): Resolution<T> => {
    if (!Object.hasOwn(flag.values, valueKey)) {
      return {
        value: fallback,
        reason: 'ERROR',
        errorCode: 'GENERAL',
        errorMessage: `Flag "${flagKey}" refers to a value "${valueKey}" it does not have`,
      };
    }
    const value = flag.values[valueKey] as JsonValue;
    if (flag.kind !== 'json' && kindOf(value) !== flag.kind) {
      return {
        value: fallback,
        reason: 'ERROR',
        errorCode: 'TYPE_MISMATCH',
        errorMessage: `Value "${valueKey}" of flag "${flagKey}" is not a ${flag.kind}`,
      };
    }
    return { value: value as T, valueKey, ...rest };
  };

  if (!flag.enabled) return serve(flag.offValue, { reason: 'DISABLED' });

  // Each prerequisite is evaluated for the same person. Only a switched-on flag that gives a listed value lets this one go on.
  const prerequisites = flag.prerequisites;
  if (prerequisites !== undefined && prerequisites.length > 0) {
    if (depth >= MAX_PREREQUISITE_DEPTH) {
      const broken: Resolution<T> = { value: fallback, reason: 'ERROR', errorCode: 'GENERAL', errorMessage: `Prerequisites of flag "${flagKey}" go more than ${MAX_PREREQUISITE_DEPTH} flags deep, or loop` };
      brokenChains.add(broken);
      return broken;
    }
    for (const prerequisite of prerequisites) {
      const got = evaluateAt(ruleset, prerequisite.flag, context, null, undefined, undefined, undefined, depth + 1);
      // A broken chain (too deep, or a loop) breaks every flag that depends on it, rather than quietly serving off.
      if (brokenChains.has(got)) {
        const broken: Resolution<T> = { ...got, value: fallback };
        brokenChains.add(broken);
        return broken;
      }
      const passed = got.reason !== 'DISABLED' && got.reason !== 'ERROR' && got.valueKey !== undefined && prerequisite.values.includes(got.valueKey);
      prerequisiteTrace?.push({ flag: prerequisite.flag, values: prerequisite.values, ...(got.valueKey !== undefined ? { got: got.valueKey } : {}), reason: got.reason, passed });
      if (!passed) return serve(flag.offValue, { reason: 'PREREQUISITE_FAILED', prerequisite: prerequisite.flag });
    }
  }

  let lastBucket: number | undefined;
  let excluded = false;
  for (let i = 0; i < flag.rules.length; i++) {
    const rule = flag.rules[i]!;
    const checks: TraceCheck[] = [];
    const tried = trace ? ruleMatchesTraced(rule, flag, ruleset, context, checks) : ruleMatches(rule, flag, ruleset, context);
    const bucket = tried.bucket;
    let matched = tried.matched;
    // Slices only matter to someone the rule would otherwise take.
    if (matched && rule.slices !== undefined && rule.slices.length > 0 && !inSlices(rule, context, trace ? checks : undefined)) {
      matched = false;
      excluded = true;
    }
    trace?.push({ ruleIndex: i, ...(rule.id !== undefined ? { ruleId: rule.id } : {}), type: rule.type, matched, checks });
    if (bucket !== undefined) lastBucket = bucket;
    if (!matched) continue;

    const where = { ruleId: rule.id, ruleIndex: i, ...(bucket !== undefined ? { bucket } : {}) };
    if (rule.serve && 'split' in rule.serve) {
      const picked = pickFromSplit(rule.serve.split, rule, flag, context);
      if (picked === undefined) {
        return { value: fallback, reason: 'ERROR', errorCode: 'GENERAL', errorMessage: `Rule "${rule.id}" has an empty split` };
      }
      return serve(picked, { reason: 'SPLIT', ...where });
    }
    return serve(rule.serve?.value ?? flag.matchValue, { reason: 'TARGETING_MATCH', ...where });
  }

  return serve(flag.defaultValue, { reason: 'DEFAULT', ...(lastBucket !== undefined ? { bucket: lastBucket } : {}), ...(excluded ? { excluded: true } : {}) });
}

/** Evaluates every flag in the ruleset, as the bulk endpoint for browsers does. */
export function evaluateAll(ruleset: Ruleset, context: EvaluationContext): Record<string, Resolution> {
  const out: Record<string, Resolution> = {};
  for (const key of Object.keys(ruleset.flags)) out[key] = evaluate(ruleset, key, context, null);
  return out;
}
