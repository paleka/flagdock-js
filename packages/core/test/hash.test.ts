import { describe, expect, it } from 'vitest';
import { BUCKETS, murmur3, rolloutBucket, splitBucket } from '../src/index.js';

describe('murmur3', () => {
  // Published reference values for MurmurHash3 x86 32-bit.
  it.each([
    ['', 0, 0x00000000],
    ['', 1, 0x514e28b7],
    ['hello', 0, 0x248bfa47],
    ['Hello, world!', 0x9747b28c, 0x24884cba],
    ['The quick brown fox jumps over the lazy dog', 0x9747b28c, 0x2fa826cd],
    ['aaaa', 0x9747b28c, 0x5a97808a],
    ['aaa', 0x9747b28c, 0x283e0130],
    ['aa', 0x9747b28c, 0x5d211726],
    ['a', 0x9747b28c, 0x7fa09ea6],
    ['ππππππππ', 0x9747b28c, 0xd58063c1],
  ])('hashes %j with seed %i', (input, seed, expected) => {
    expect(murmur3(input, seed)).toBe(expected);
  });
});

describe('bucketing', () => {
  const ids = Array.from({ length: 100_000 }, (_, i) => `user-${i}`);

  it('is stable for the same input', () => {
    expect(rolloutBucket('flag-a', 'user-1')).toBe(rolloutBucket('flag-a', 'user-1'));
  });

  it.each([1, 5, 25, 50, 90])('puts %i%% of 100,000 ids inside the rollout, within 1 point', (pct) => {
    const inside = ids.filter((id) => rolloutBucket('checkout-stripe-v2', id) < pct * (BUCKETS / 100)).length;
    expect(Math.abs(inside / ids.length - pct / 100)).toBeLessThan(0.01);
  });

  it('gives different flags independent buckets', () => {
    const both = ids.filter((id) => rolloutBucket('flag-a', id) < 5000 && rolloutBucket('flag-b', id) < 5000).length;
    expect(Math.abs(both / ids.length - 0.25)).toBeLessThan(0.01);
  });

  it('keeps rollout and split buckets independent', () => {
    const both = ids.filter((id) => rolloutBucket('f', id) < 5000 && splitBucket('f', id) < 5000).length;
    expect(Math.abs(both / ids.length - 0.25)).toBeLessThan(0.01);
  });
});
