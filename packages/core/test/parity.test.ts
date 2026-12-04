import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { evaluate, murmur3, rolloutBucket, splitBucket, type EvaluationContext, type FlagKind, type JsonValue, type Ruleset } from '../src/index.js';

// The file the Python and Go SDKs test against. If this fails after a change to the engine, the change also
// changes answers in those SDKs: run `npm run build && node scripts/parity-vectors.mjs` and port the change.
const parity = JSON.parse(readFileSync(new URL('../vectors/parity.json', import.meta.url), 'utf8')) as {
  murmur: Array<{ input: string; seed: number; hash: number }>;
  buckets: Array<{ salt: string; value: string; rollout: number; split: number }>;
  ruleset: Ruleset;
  contexts: EvaluationContext[];
  cases: Array<{ flag: string; context: number; fallback: JsonValue; expectedKind?: FlagKind; expect: Record<string, unknown> }>;
};

describe('the cross-SDK parity file is up to date', () => {
  it('hashes', () => {
    for (const m of parity.murmur) expect(murmur3(m.input, m.seed)).toBe(m.hash);
    for (const b of parity.buckets) {
      expect(rolloutBucket(b.salt, b.value)).toBe(b.rollout);
      expect(splitBucket(b.salt, b.value)).toBe(b.split);
    }
  });

  it(`answers all ${parity.cases.length} flag checks the same way`, () => {
    const prev = process.env.TZ;
    process.env.TZ = 'UTC';
    try {
      for (const c of parity.cases) {
        const r = evaluate(parity.ruleset, c.flag, parity.contexts[c.context]!, c.fallback, c.expectedKind);
        expect(JSON.parse(JSON.stringify(r)), `${c.flag} for context ${c.context}`).toEqual(c.expect);
      }
    } finally {
      if (prev === undefined) delete process.env.TZ;
      else process.env.TZ = prev;
    }
  });
});
