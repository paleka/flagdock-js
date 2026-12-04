import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { evaluate, type TraceStep, type EvaluationContext, type FlagKind, type JsonValue, type Ruleset } from '../src/index.js';

const load = (name: string) => JSON.parse(readFileSync(new URL(`../vectors/${name}`, import.meta.url), 'utf8'));
const ruleset = load('ruleset.json') as Ruleset;
const cases = load('cases.json') as Array<{
  name: string; flag: string; context: EvaluationContext; fallback: JsonValue; expectedKind?: FlagKind; expect: Record<string, unknown>;
}>;

// The same files will be run by the server's remote evaluation endpoint and by every future SDK.
describe('shared test vectors', () => {
  it.each(cases)('$name', (c) => {
    expect(evaluate(ruleset, c.flag, c.context, c.fallback, c.expectedKind)).toMatchObject(c.expect);
  });
});

describe('explaining a decision', () => {
  it.each(cases)('gives the same answer when asked why: $name', (c) => {
    const trace: TraceStep[] = [];
    expect(evaluate(ruleset, c.flag, c.context, c.fallback, c.expectedKind, trace)).toEqual(evaluate(ruleset, c.flag, c.context, c.fallback, c.expectedKind));
    // The last rule listed is the one that decided, or none matched.
    expect(trace.slice(0, -1).every((step) => !step.matched)).toBe(true);
  });

  it('lists what each rule looked at', () => {
    const rules: Ruleset = {
      version: 1,
      audiences: { staff: { key: 'staff', conditions: [{ attribute: 'email', op: 'ends_with', values: ['@example.com'] }] } },
      flags: {
        f: {
          key: 'f', kind: 'boolean', enabled: true, values: { on: true, off: false }, offValue: 'off', defaultValue: 'off', matchValue: 'on',
          rules: [
            { id: 'vip', type: 'users', users: ['u_9'] },
            { id: 'staff', type: 'audience', audiences: ['staff'], conditions: [{ attribute: 'plan', op: 'is_one_of', values: ['pro'] }] },
            { id: 'some', type: 'percentage', percentage: 100 },
            { id: 'never', type: 'everyone' },
          ],
        },
      },
    } as Ruleset;
    const trace: TraceStep[] = [];
    const result = evaluate(rules, 'f', { targetingKey: 'u_1', email: 'ana@example.com', plan: 'free' }, false, undefined, trace);
    expect(result).toMatchObject({ value: true, ruleId: 'some' });
    expect(trace.map((s) => [s.ruleId, s.matched])).toEqual([['vip', false], ['staff', false], ['some', true]]);
    expect(trace[0]!.checks).toEqual([{ kind: 'users', targetingKey: 'u_1', passed: false }]);
    expect(trace[1]!.checks).toMatchObject([
      { kind: 'condition', actual: 'free', passed: false },
      { kind: 'audience', audience: 'staff', known: true, passed: true, conditions: [{ actual: 'ana@example.com', passed: true }] },
    ]);
    expect(trace[2]!.checks[0]).toMatchObject({ kind: 'percentage', bucketBy: 'targetingKey', bucketValue: 'u_1', threshold: 10000, passed: true });
  });
});
