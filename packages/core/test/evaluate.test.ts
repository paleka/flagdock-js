import { describe, expect, it } from 'vitest';
import { evaluate, evaluateAll, matchesCondition, MAX_PREREQUISITE_DEPTH, type Condition, type FlagConfig, type PrerequisiteTrace, type Ruleset } from '../src/index.js';

const boolFlag = (over: Partial<FlagConfig>): FlagConfig => ({
  key: 'f', kind: 'boolean', enabled: true, values: { on: true, off: false },
  offValue: 'off', defaultValue: 'off', matchValue: 'on', rules: [], ...over,
});
const rs = (flag: FlagConfig, audiences: Ruleset['audiences'] = {}): Ruleset => ({ version: 1, flags: { [flag.key]: flag }, audiences });
const ids = Array.from({ length: 20_000 }, (_, i) => `u_${i}`);

describe('conditions', () => {
  const c = (over: Partial<Condition>): Condition => ({ attribute: 'x', op: 'is_one_of', values: ['a'], ...over });

  it.each<[string, Partial<Condition>, unknown, boolean]>([
    ['is_one_of hit', {}, 'a', true],
    ['is_one_of miss', {}, 'b', false],
    ['is_one_of is case sensitive by default', {}, 'A', false],
    ['is_one_of with ignoreCase', { ignoreCase: true }, 'A', true],
    ['is_one_of against a list attribute', {}, ['z', 'a'], true],
    ['is_one_of compares numbers as text', { values: [7] }, 7, true],
    ['is_not_one_of on a list attribute', { op: 'is_not_one_of' }, ['z', 'a'], false],
    ['contains', { op: 'contains', values: ['ell'] }, 'hello', true],
    ['starts_with', { op: 'starts_with', values: ['he'] }, 'hello', true],
    ['ends_with miss', { op: 'ends_with', values: ['he'] }, 'hello', false],
    ['greater_than', { op: 'greater_than', values: [10] }, 11, true],
    ['greater_than on equal', { op: 'greater_than', values: [10] }, 10, false],
    ['greater_or_equal on equal', { op: 'greater_or_equal', values: [10] }, 10, true],
    ['less_than with numeric text', { op: 'less_than', values: ['10'] }, '9.5', true],
    ['less_or_equal', { op: 'less_or_equal', values: [10] }, 10, true],
    ['numeric check on non-number', { op: 'greater_than', values: [10] }, 'abc', false],
    ['version_at_least compares numerically', { op: 'version_at_least', values: ['4.2.0'] }, '4.10', true],
    ['version_at_least accepts a v prefix', { op: 'version_at_least', values: ['4.2.0'] }, 'v4.2.0', true],
    ['version_below', { op: 'version_below', values: ['4.2.0'] }, '4.1.99', true],
    ['version check on garbage', { op: 'version_at_least', values: ['4.2.0'] }, 'latest', false],
    ['before', { op: 'before', values: ['2026-12-01T00:00:00Z'] }, '2026-11-30T12:00:00Z', true],
    ['after', { op: 'after', values: ['2026-12-01T00:00:00Z'] }, '2026-11-30T12:00:00Z', false],
    ['date check on garbage', { op: 'after', values: ['2026-12-01T00:00:00Z'] }, 'soon', false],
    ['a bare number in text is not a date', { op: 'after', values: ['2000-01-01'] }, '7', false],
    ['a date-time with no offset is UTC', { op: 'before', values: ['2026-12-01T10:00:00Z'] }, '2026-12-01T09:59:59', true],
    ['an offset is applied', { op: 'after', values: ['2026-12-01T10:00:00Z'] }, '2026-12-01T10:30:00+00:20', true],
    ['a date alone is midnight UTC', { op: 'before', values: ['2026-12-01T00:00:01Z'] }, '2026-12-01', true],
    ['epoch milliseconds are a time', { op: 'after', values: ['2026-12-01'] }, 1796083200001, true],
    ['negate flips a hit', { negate: true }, 'a', false],
    ['negate flips a miss', { negate: true }, 'b', true],
  ])('%s', (_name, over, actual, expected) => {
    expect(matchesCondition(c(over), { x: actual })).toBe(expected);
  });

  it('fails every check on a missing attribute except is_not_one_of', () => {
    expect(matchesCondition(c({}), {})).toBe(false);
    expect(matchesCondition(c({ op: 'contains' }), { x: null })).toBe(false);
    expect(matchesCondition(c({ op: 'is_not_one_of' }), {})).toBe(true);
  });

  it('fails closed on an unknown operator, even when negated', () => {
    expect(matchesCondition(c({ op: 'sounds_like' }), { x: 'a' })).toBe(false);
    expect(matchesCondition(c({ op: 'sounds_like', negate: true }), { x: 'a' })).toBe(false);
  });
});

describe('rules', () => {
  it('uses the first matching rule in order', () => {
    const flag = boolFlag({ kind: 'string', values: { a: 'A', b: 'B', z: 'Z' }, offValue: 'z', defaultValue: 'z', matchValue: 'a',
      rules: [{ id: 'one', type: 'users', users: ['u1'], serve: { value: 'b' } }, { id: 'two', type: 'everyone' }] });
    expect(evaluate(rs(flag), 'f', { targetingKey: 'u1' }, '')).toMatchObject({ value: 'B', ruleId: 'one' });
    expect(evaluate(rs(flag), 'f', { targetingKey: 'u2' }, '')).toMatchObject({ value: 'A', ruleId: 'two' });
  });

  it('requires every listed audience and every extra condition', () => {
    const audiences = {
      staff: { key: 'staff', conditions: [{ attribute: 'email', op: 'ends_with', values: ['@sitehb.com'] }] },
      ca: { key: 'ca', conditions: [{ attribute: 'country', op: 'is_one_of', values: ['CA'] }] },
    };
    const flag = boolFlag({ rules: [{ id: 'r', type: 'audience', audiences: ['staff', 'ca'], conditions: [{ attribute: 'plan', op: 'is_one_of', values: ['pro'] }] }] });
    const who = { targetingKey: 'u', email: 'a@sitehb.com', country: 'CA', plan: 'pro' };
    expect(evaluate(rs(flag, audiences), 'f', who, false).value).toBe(true);
    expect(evaluate(rs(flag, audiences), 'f', { ...who, country: 'US' }, false).value).toBe(false);
    expect(evaluate(rs(flag, audiences), 'f', { ...who, plan: 'free' }, false).value).toBe(false);
  });

  it('puts people on an audience list in the audience, whatever the conditions say', () => {
    const flag = boolFlag({ rules: [{ id: 'r', type: 'audience', audiences: ['beta'] }] });
    const listOnly = { beta: { key: 'beta', conditions: [], members: ['u_1', 'u_2'] } };
    expect(evaluate(rs(flag, listOnly), 'f', { targetingKey: 'u_2' }, false).value).toBe(true);
    expect(evaluate(rs(flag, listOnly), 'f', { targetingKey: 'u_3' }, false).value).toBe(false);
    expect(evaluate(rs(flag, listOnly), 'f', {}, false).value).toBe(false);

    const both = { beta: { key: 'beta', conditions: [{ attribute: 'plan', op: 'is_one_of' as const, values: ['pro'] }], members: ['acme'], memberAttribute: 'accountId' } };
    expect(evaluate(rs(flag, both), 'f', { targetingKey: 'u_9', accountId: 'acme', plan: 'free' }, false).value).toBe(true);
    expect(evaluate(rs(flag, both), 'f', { targetingKey: 'u_9', accountId: 'other', plan: 'pro' }, false).value).toBe(true);
    expect(evaluate(rs(flag, both), 'f', { targetingKey: 'acme', plan: 'free' }, false).value).toBe(false);

    const trace: any[] = [];
    evaluate(rs(flag, listOnly), 'f', { targetingKey: 'u_1' }, false, undefined, trace);
    expect(trace[0].checks[0]).toMatchObject({ kind: 'audience', passed: true, listed: true });
  });

  it('matches nobody when an audience is missing from the ruleset, or the rule is empty', () => {
    const missing = boolFlag({ rules: [{ id: 'r', type: 'audience', audiences: ['gone'] }] });
    expect(evaluate(rs(missing), 'f', { targetingKey: 'u' }, true)).toMatchObject({ value: false, reason: 'DEFAULT' });
    const empty = boolFlag({ rules: [{ id: 'r', type: 'audience' }] });
    expect(evaluate(rs(empty), 'f', { targetingKey: 'u' }, true)).toMatchObject({ value: false, reason: 'DEFAULT' });
  });

  it('ignores a rule type it does not know', () => {
    const flag = boolFlag({ rules: [{ id: 'r', type: 'moon_phase' as never }] });
    expect(evaluate(rs(flag), 'f', { targetingKey: 'u' }, true)).toMatchObject({ value: false, reason: 'DEFAULT' });
  });

  it('does not treat inherited object keys as flags', () => {
    expect(evaluate(rs(boolFlag({})), 'constructor', {}, false)).toMatchObject({ reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND' });
  });

  it('reports a stored value of the wrong kind as a type mismatch', () => {
    const flag = boolFlag({ values: { on: 'yes', off: false }, rules: [{ id: 'r', type: 'everyone' }] });
    expect(evaluate(rs(flag), 'f', {}, false)).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' });
  });
});

describe('percentage rollout', () => {
  const at = (pct: number) => rs(boolFlag({ rules: [{ id: 'p', type: 'percentage', percentage: pct }] }));
  const inside = (pct: number) => new Set(ids.filter((id) => evaluate(at(pct), 'f', { targetingKey: id }, false).value));

  it('serves nobody at 0 and everybody at 100', () => {
    expect(inside(0).size).toBe(0);
    expect(inside(100).size).toBe(ids.length);
  });

  it('only ever adds people as the percentage grows', () => {
    const steps = [1, 5, 25, 50, 100].map(inside);
    for (let i = 1; i < steps.length; i++) {
      for (const id of steps[i - 1]!) expect(steps[i]!.has(id)).toBe(true);
    }
  });

  it('honours two decimals', () => {
    const share = inside(0.5).size / ids.length;
    expect(share).toBeGreaterThan(0.002);
    expect(share).toBeLessThan(0.009);
  });

  it('reports the bucket so the console can explain the outcome', () => {
    const r = evaluate(at(25), 'f', { targetingKey: 'u_1' }, false);
    expect(r.bucket).toBeGreaterThanOrEqual(0);
    expect(r.bucket).toBeLessThan(10_000);
    expect(r.value).toBe(r.bucket! < 2500);
  });

  it('buckets by another attribute when asked, and skips people without it', () => {
    const flag = rs(boolFlag({ rules: [{ id: 'p', type: 'percentage', percentage: 100, bucketBy: 'websiteId' }] }));
    expect(evaluate(flag, 'f', { targetingKey: 'u', websiteId: 'w1' }, false).value).toBe(true);
    expect(evaluate(flag, 'f', { targetingKey: 'u' }, false).value).toBe(false);
  });

  it('shares buckets between flags that use the same salt', () => {
    const a = rs({ ...boolFlag({ key: 'a', rules: [{ id: 'p', type: 'percentage', percentage: 30, salt: 'launch' }] }) });
    const b = rs({ ...boolFlag({ key: 'b', rules: [{ id: 'p', type: 'percentage', percentage: 30, salt: 'launch' }] }) });
    for (const id of ids.slice(0, 2000)) {
      expect(evaluate(a, 'a', { targetingKey: id }, false).value).toBe(evaluate(b, 'b', { targetingKey: id }, false).value);
    }
  });
});

describe('splits', () => {
  const split = (weights: number[], pct = 100) => rs(boolFlag({
    kind: 'string', values: { a: 'A', b: 'B', c: 'C' }, offValue: 'a', defaultValue: 'a', matchValue: 'a',
    rules: [{ id: 's', type: 'percentage', percentage: pct, serve: { split: [{ value: 'a', weight: weights[0]! }, { value: 'b', weight: weights[1]! }, { value: 'c', weight: weights[2]! }] } }],
  }));

  it('follows the weights within 1.5 points', () => {
    const counts: Record<string, number> = { A: 0, B: 0, C: 0 };
    for (const id of ids) counts[evaluate(split([50, 30, 20]), 'f', { targetingKey: id }, '').value]!++;
    expect(Math.abs(counts.A! / ids.length - 0.5)).toBeLessThan(0.015);
    expect(Math.abs(counts.B! / ids.length - 0.3)).toBeLessThan(0.015);
    expect(Math.abs(counts.C! / ids.length - 0.2)).toBeLessThan(0.015);
  });

  it('keeps each person on the same value while the rollout widens', () => {
    for (const id of ids.slice(0, 5000)) {
      const narrow = evaluate(split([34, 33, 33], 10), 'f', { targetingKey: id }, '');
      if (narrow.reason !== 'SPLIT') continue;
      expect(evaluate(split([34, 33, 33], 60), 'f', { targetingKey: id }, '').value).toBe(narrow.value);
    }
  });

  it('never serves a value with zero weight', () => {
    for (const id of ids.slice(0, 3000)) expect(evaluate(split([0, 1, 0]), 'f', { targetingKey: id }, '').value).toBe('B');
  });

  it('returns the fallback when every weight is zero', () => {
    expect(evaluate(split([0, 0, 0]), 'f', { targetingKey: 'u' }, 'fb')).toMatchObject({ value: 'fb', reason: 'ERROR' });
  });
});

describe('evaluateAll', () => {
  it('returns one resolution per flag', () => {
    const ruleset: Ruleset = { version: 1, audiences: {}, flags: {
      a: boolFlag({ key: 'a', rules: [{ id: 'r', type: 'everyone' }] }),
      b: boolFlag({ key: 'b', enabled: false }),
    } };
    expect(evaluateAll(ruleset, { targetingKey: 'u' })).toMatchObject({
      a: { value: true, reason: 'TARGETING_MATCH' }, b: { value: false, reason: 'DISABLED' },
    });
  });
});

describe('attributes every object has', () => {
  it('treats them as missing unless the app set them', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const cond: Condition = { attribute: name, op: 'is_not_one_of', values: ['x'] };
      expect(matchesCondition(cond, {}), name).toBe(true);
      expect(matchesCondition({ ...cond, op: 'contains', values: ['function'] }, {}), name).toBe(false);
    }
    expect(matchesCondition({ attribute: 'constructor', op: 'is_one_of', values: ['set'] }, { constructor: 'set' } as never)).toBe(true);
  });

  it('does not bucket on an inherited property', () => {
    const flag = boolFlag({ rules: [{ id: 'r', type: 'percentage', percentage: 100, bucketBy: 'toString' }] });
    expect(evaluate(rs(flag), 'f', {}, false, 'boolean').value).toBe(false);
  });

  it('does not find an audience named like an inherited property', () => {
    const flag = boolFlag({ rules: [{ id: 'r', type: 'audience', audiences: ['constructor'] }] });
    expect(evaluate(rs(flag), 'f', { targetingKey: 'u1' }, false, 'boolean').value).toBe(false);
  });
});

describe('prerequisites', () => {
  const many = (...flags: FlagConfig[]): Ruleset => ({ version: 1, audiences: {}, flags: Object.fromEntries(flags.map((f) => [f.key, f])) });
  const everyone = [{ id: 'r', type: 'everyone' as const }];

  it('runs the rules only for people the prerequisite lets through', () => {
    const parent = boolFlag({ key: 'parent', rules: [{ id: 'half', type: 'percentage', percentage: 50 }] });
    const child = boolFlag({ key: 'child', rules: everyone, prerequisites: [{ flag: 'parent', values: ['on'] }] });
    const rules = many(parent, child);
    for (const id of ids.slice(0, 2000)) {
      const p = evaluate(rules, 'parent', { targetingKey: id }, false);
      const c = evaluate(rules, 'child', { targetingKey: id }, false);
      expect(c.value).toBe(p.value);
      expect(c.reason).toBe(p.value ? 'TARGETING_MATCH' : 'PREREQUISITE_FAILED');
    }
  });

  it('serves the off value even when the rules would match', () => {
    const parent = boolFlag({ key: 'parent', enabled: false });
    const child: FlagConfig = { key: 'child', kind: 'string', enabled: true, values: { a: 'A', b: 'B', z: 'Z' }, offValue: 'z', defaultValue: 'a', matchValue: 'b', rules: everyone, prerequisites: [{ flag: 'parent', values: ['on', 'off'] }] };
    expect(evaluate(many(parent, child), 'child', { targetingKey: 'u1' }, 'fallback')).toEqual({ value: 'Z', valueKey: 'z', reason: 'PREREQUISITE_FAILED', prerequisite: 'parent' });
  });

  it('accepts any of the listed values of a multi-value prerequisite', () => {
    const parent: FlagConfig = { key: 'parent', kind: 'string', enabled: true, values: { a: 'A', b: 'B', c: 'C' }, offValue: 'a', defaultValue: 'c', matchValue: 'b', rules: [] };
    const child = boolFlag({ key: 'child', rules: everyone, prerequisites: [{ flag: 'parent', values: ['b', 'c'] }] });
    expect(evaluate(many(parent, child), 'child', {}, false).value).toBe(true);
    expect(evaluate(many({ ...parent, defaultValue: 'a' }, child), 'child', {}, false).value).toBe(false);
  });

  it('writes down what each prerequisite gave, up to the first that failed', () => {
    const a = boolFlag({ key: 'a', rules: everyone });
    const b = boolFlag({ key: 'b' });
    const c = boolFlag({ key: 'c', rules: everyone });
    const child = boolFlag({ key: 'child', rules: everyone, prerequisites: [{ flag: 'a', values: ['on'] }, { flag: 'b', values: ['on'] }, { flag: 'c', values: ['on'] }] });
    const seen: PrerequisiteTrace[] = [];
    expect(evaluate(many(a, b, c, child), 'child', {}, false, undefined, [], seen).reason).toBe('PREREQUISITE_FAILED');
    expect(seen).toEqual([
      { flag: 'a', values: ['on'], got: 'on', reason: 'TARGETING_MATCH', passed: true },
      { flag: 'b', values: ['on'], got: 'off', reason: 'DEFAULT', passed: false },
    ]);
  });

  it('checks a prerequisite before the kind of the asked flag only once the kind is right', () => {
    const child = boolFlag({ key: 'child', rules: everyone, prerequisites: [{ flag: 'missing', values: ['on'] }] });
    expect(evaluate(many(child), 'child', {}, 'x' as never, 'string').errorCode).toBe('TYPE_MISMATCH');
  });

  it('allows a chain as deep as the limit, and breaks every flag on a longer one', () => {
    const chain = (length: number) => many(...Array.from({ length }, (_, i) => boolFlag({
      key: `f${i}`, rules: everyone, ...(i + 1 < length ? { prerequisites: [{ flag: `f${i + 1}`, values: ['on'] }] } : {}),
    })));
    expect(evaluate(chain(MAX_PREREQUISITE_DEPTH + 1), 'f0', {}, false)).toMatchObject({ value: true, reason: 'TARGETING_MATCH' });
    expect(evaluate(chain(MAX_PREREQUISITE_DEPTH + 2), 'f0', {}, false)).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'GENERAL' });
    // A flag lower down the chain is still fine on its own.
    expect(evaluate(chain(MAX_PREREQUISITE_DEPTH + 2), 'f5', {}, false)).toMatchObject({ value: true });
  });

  it('breaks a flag that depends on itself, without running away', () => {
    const self = boolFlag({ key: 'self', rules: everyone, prerequisites: [{ flag: 'self', values: ['on'] }] });
    expect(evaluate(many(self), 'self', {}, false)).toMatchObject({ value: false, reason: 'ERROR', errorCode: 'GENERAL' });
  });

  it('does not find a prerequisite named like an inherited property', () => {
    const child = boolFlag({ key: 'child', rules: everyone, prerequisites: [{ flag: 'constructor', values: ['on'] }] });
    expect(evaluate(many(child), 'child', {}, true)).toMatchObject({ value: false, reason: 'PREREQUISITE_FAILED' });
  });
});

describe('pickBreakdown', () => {
  it('takes only the named, simple attributes, cut to size', async () => {
    const { pickBreakdown } = await import('../src/index.js');
    expect(pickBreakdown(undefined, { country: 'DE' })).toBeUndefined();
    expect(pickBreakdown([], { country: 'DE' })).toBeUndefined();
    expect(pickBreakdown(['country', 'plan', 'age', 'beta'], { country: 'DE', plan: 'pro', age: 41, beta: false, email: 'a@b.c' }))
      .toEqual({ country: 'DE', plan: 'pro', age: 41, beta: false });
    expect(pickBreakdown(['nested', 'nan', 'bad name', 'missing'], { nested: { a: 1 }, nan: Number.NaN, 'bad name': 'x' })).toBeUndefined();
    expect(pickBreakdown(['long'], { long: 'x'.repeat(100) })).toEqual({ long: 'x'.repeat(64) });
    expect(Object.keys(pickBreakdown(['a', 'b', 'c', 'd', 'e', 'f'], { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 })!)).toHaveLength(5);
  });
});
