/**
 * MurmurHash3 (x86, 32-bit) over the UTF-8 bytes of a string.
 * A public-domain algorithm; every SDK must produce identical output so a
 * person lands in the same bucket everywhere.
 */
const encoder = new TextEncoder();

export function murmur3(input: string, seed = 0): number {
  const data = encoder.encode(input);
  const len = data.length;
  const blocks = len >>> 2;
  let h = seed >>> 0;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  for (let i = 0; i < blocks; i++) {
    const o = i * 4;
    let k = (data[o]! | (data[o + 1]! << 8) | (data[o + 2]! << 16) | (data[o + 3]! << 24)) >>> 0;
    k = Math.imul(k, c1);
    k = (k << 15) | (k >>> 17);
    k = Math.imul(k, c2);
    h ^= k;
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }

  let k = 0;
  const tail = blocks * 4;
  switch (len & 3) {
    case 3:
      k ^= data[tail + 2]! << 16;
    // falls through
    case 2:
      k ^= data[tail + 1]! << 8;
    // falls through
    case 1:
      k ^= data[tail]!;
      k = Math.imul(k, c1);
      k = (k << 15) | (k >>> 17);
      k = Math.imul(k, c2);
      h ^= k;
  }

  h ^= len;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Buckets run 0..9999, so percentages are exact to two decimals. */
export const BUCKETS = 10_000;

const ROLLOUT_SEED = 0x4842; // "HB"
const SPLIT_SEED = 0x464c4147; // "FLAG"

/** Bucket used to decide whether someone is inside a percentage rollout. */
export function rolloutBucket(salt: string, bucketValue: string): number {
  return murmur3(`${salt}:${bucketValue}`, ROLLOUT_SEED) % BUCKETS;
}

/**
 * Bucket used to pick a value in a split. It uses a different seed from the
 * rollout bucket, so widening a rollout never reshuffles who gets which value.
 */
export function splitBucket(salt: string, bucketValue: string): number {
  return murmur3(`${salt}:${bucketValue}`, SPLIT_SEED) % BUCKETS;
}
