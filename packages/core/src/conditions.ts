import type { Audience, Condition, EvaluationContext } from './types.js';

function asString(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

// ISO 8601: 2026, 2026-12, 2026-12-01, then optionally T10:00, T10:00:00 or T10:00:00.123, then Z or an offset.
const ISO = /^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?([Zz]|[+-]\d{2}:?\d{2})?$/;

/** Days since 1970-01-01 in the proleptic Gregorian calendar. Days past a month's end roll over, as Date.parse does. */
function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * ((m + 9) % 12) + 2) / 5);
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468 + (d - 1);
}

/**
 * Milliseconds since 1970 for an ISO 8601 date or date-time, or undefined for anything else. A date-time
 * without an offset is read as UTC, so the answer never depends on the time zone of the machine. Every SDK
 * parses dates this same way (Date.parse would also accept "7" or "Dec 1", differently per engine).
 */
export function parseIsoTime(text: string): number | undefined {
  const m = ISO.exec(text.trim());
  if (!m) return undefined;
  const [, ys, ms, ds, hh, mi, ss, frac, offset] = m;
  if (ys === '-000000') return undefined;
  if (hh !== undefined && ds === undefined) return undefined;
  if (offset !== undefined && hh === undefined) return undefined;
  const year = Number(ys);
  const month = ms ? Number(ms) : 1;
  const day = ds ? Number(ds) : 1;
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const hour = hh ? Number(hh) : 0;
  const minute = mi ? Number(mi) : 0;
  const second = ss ? Number(ss) : 0;
  const millis = Number((frac ?? '0').slice(0, 3).padEnd(3, '0'));
  if (minute > 59 || second > 59) return undefined;
  if (hour > 24 || (hour === 24 && (minute || second || millis))) return undefined;
  let t = (daysFromCivil(year, month, day) * 86400 + hour * 3600 + minute * 60 + second) * 1000 + millis;
  if (offset !== undefined && offset !== 'Z' && offset !== 'z') {
    const digits = offset.slice(1).replace(':', '');
    const oh = Number(digits.slice(0, 2));
    const om = Number(digits.slice(2));
    if (oh > 23 || om > 59) return undefined;
    t -= (offset[0] === '-' ? -1 : 1) * (oh * 60 + om) * 60_000;
  }
  return Math.abs(t) > 8.64e15 ? undefined : t;
}

function asTime(v: unknown): number | undefined {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? undefined : v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') return parseIsoTime(v);
  return undefined;
}

/** Parses "1.2.3", "v1.2" or "1.2.3-beta.1". Pre-release sorts before release. */
function parseVersion(v: unknown): { parts: number[]; pre: boolean } | undefined {
  const s = asString(v)?.trim().replace(/^v/i, '');
  if (!s) return undefined;
  const [main, ...rest] = s.split('+')[0]!.split('-');
  const parts = main!.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (parts.length === 0 || parts.length > 4 || parts.some(Number.isNaN)) return undefined;
  while (parts.length < 3) parts.push(0);
  return { parts, pre: rest.length > 0 };
}

function compareVersions(a: unknown, b: unknown): number | undefined {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return undefined;
  const n = Math.max(x.parts.length, y.parts.length);
  for (let i = 0; i < n; i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  if (x.pre !== y.pre) return x.pre ? -1 : 1;
  return 0;
}

function fold(s: string, ignoreCase: boolean | undefined): string {
  return ignoreCase ? s.toLowerCase() : s;
}

/**
 * Reads an attribute the app passed in. Only the context's own properties count, so an attribute named like
 * something every object has (`constructor`, `toString`, `__proto__`) is missing unless the app set it.
 */
export function attribute(context: EvaluationContext, name: string): unknown {
  return Object.hasOwn(context, name) ? context[name] : undefined;
}

/** Attribute values may be arrays (for example a list of roles); any element may match. */
function candidates(actual: unknown): unknown[] {
  return Array.isArray(actual) ? actual : [actual];
}

function check(cond: Condition, actual: unknown): boolean {
  const { op, values, ignoreCase } = cond;
  const missing = actual === undefined || actual === null;

  if (op === 'is_not_one_of') {
    if (missing) return true;
    const wanted = new Set(values.map((v) => fold(String(v), ignoreCase)));
    return !candidates(actual).some((a) => {
      const s = asString(a);
      return s !== undefined && wanted.has(fold(s, ignoreCase));
    });
  }
  if (missing) return false;

  const some = (fn: (a: unknown, v: string | number | boolean) => boolean): boolean =>
    candidates(actual).some((a) => values.some((v) => fn(a, v)));
  const str = (fn: (a: string, v: string) => boolean) =>
    some((a, v) => {
      const s = asString(a);
      return s !== undefined && fn(fold(s, ignoreCase), fold(String(v), ignoreCase));
    });
  const num = (fn: (a: number, v: number) => boolean) =>
    some((a, v) => {
      const x = asNumber(a);
      const y = asNumber(v);
      return x !== undefined && y !== undefined && fn(x, y);
    });
  const ver = (fn: (c: number) => boolean) =>
    some((a, v) => {
      const c = compareVersions(a, v);
      return c !== undefined && fn(c);
    });
  const time = (fn: (a: number, v: number) => boolean) =>
    some((a, v) => {
      const x = asTime(a);
      const y = asTime(v);
      return x !== undefined && y !== undefined && fn(x, y);
    });

  switch (op) {
    case 'is_one_of':
      return str((a, v) => a === v);
    case 'contains':
      return str((a, v) => a.includes(v));
    case 'starts_with':
      return str((a, v) => a.startsWith(v));
    case 'ends_with':
      return str((a, v) => a.endsWith(v));
    case 'greater_than':
      return num((a, v) => a > v);
    case 'greater_or_equal':
      return num((a, v) => a >= v);
    case 'less_than':
      return num((a, v) => a < v);
    case 'less_or_equal':
      return num((a, v) => a <= v);
    case 'version_at_least':
      return ver((c) => c >= 0);
    case 'version_below':
      return ver((c) => c < 0);
    case 'before':
      return time((a, v) => a < v);
    case 'after':
      return time((a, v) => a > v);
    default:
      return false;
  }
}

const KNOWN_OPS = new Set([
  'is_one_of', 'is_not_one_of', 'contains', 'starts_with', 'ends_with',
  'greater_than', 'greater_or_equal', 'less_than', 'less_or_equal',
  'version_at_least', 'version_below', 'before', 'after',
]);

/**
 * True when the condition holds for this context.
 * A missing attribute fails every check except `is_not_one_of`.
 * An operator this version does not know fails closed, even when negated,
 * so an old SDK never widens a rollout it cannot understand.
 */
export function matchesCondition(cond: Condition, context: EvaluationContext): boolean {
  if (!KNOWN_OPS.has(cond.op)) return false;
  const result = check(cond, attribute(context, cond.attribute));
  return cond.negate ? !result : result;
}

export function matchesAll(conditions: Condition[] | undefined, context: EvaluationContext): boolean {
  return (conditions ?? []).every((c) => matchesCondition(c, context));
}

// A list can hold thousands of IDs and is asked on every check, so each one is turned into a set once.
const memberSets = new WeakMap<string[], Set<string>>();

/** Whether the person is on the audience's list. Undefined when the audience has no list. */
export function onList(audience: Audience | undefined, context: EvaluationContext): boolean | undefined {
  if (!audience?.members?.length) return undefined;
  let set = memberSets.get(audience.members);
  if (!set) memberSets.set(audience.members, (set = new Set(audience.members)));
  const id = attribute(context, audience.memberAttribute ?? 'targetingKey');
  return (typeof id === 'string' || typeof id === 'number') && set.has(String(id));
}

export function inAudience(audience: Audience | undefined, context: EvaluationContext): boolean {
  // An audience the ruleset does not contain matches nobody.
  if (audience === undefined) return false;
  if (onList(audience, context)) return true;
  // With a list and no conditions, only the people on the list are in.
  if (audience.members?.length && audience.conditions.length === 0) return false;
  return matchesAll(audience.conditions, context);
}
