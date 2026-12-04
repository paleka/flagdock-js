import { ProviderEvents } from '@openfeature/web-sdk';
import { describe, expect, it } from 'vitest';
import { FlagdockWebProvider, type AnswerStorage, type FlagAnswer } from '../src/index.js';

function memoryStorage(): AnswerStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

/** A stand-in for the edge that can be slowed down or switched off. */
function fakeEdge(initial: FlagAnswer[]) {
  const edge = {
    flags: initial,
    down: false,
    calls: 0,
    /** When set, requests wait for this before answering. */
    gate: undefined as Promise<void> | undefined,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      edge.calls++;
      if (edge.gate) await edge.gate;
      if (edge.down) throw new TypeError('Failed to fetch');
      if (!String(input).endsWith('/ofrep/v1/evaluate/flags')) return new Response('{}', { status: 404 });
      const context = JSON.parse(String(init?.body ?? '{}')).context;
      // Answers depend on who asks, like the real edge.
      const flags = edge.flags.map((f) => (f.key === 'vip' ? { ...f, value: context?.targetingKey === 'u_vip' } : f));
      return new Response(JSON.stringify({ flags }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  };
  return edge;
}

const on = (key: string, value: unknown): FlagAnswer => ({ key, value: value as never, variant: String(value), reason: 'TARGETING_MATCH' });
const base = { key: 'hbf_web_test1234', url: 'https://edge.example', stream: false, usageIntervalMs: 0 } as const;
const tick = () => new Promise((r) => setTimeout(r, 10));

describe('starting from answers the server put in the page', () => {
  it('is ready at once, then swaps in the fresh answers', async () => {
    const edge = fakeEdge([on('checkout', true), on('headline', 'New')]);
    let open!: () => void;
    edge.gate = new Promise((r) => (open = r));
    const provider = new FlagdockWebProvider({
      ...base, fetch: edge.fetch, storage: null,
      bootstrap: { context: { targetingKey: 'u1', plan: 'pro' }, flags: [on('checkout', false), on('headline', 'Old')] },
    });
    // Same context, keys in another order.
    await provider.initialize({ plan: 'pro', targetingKey: 'u1' });
    expect(provider.answersSource).toBe('bootstrap');
    expect(provider.resolveBooleanEvaluation('checkout', true)).toMatchObject({ value: false, reason: 'CACHED' });

    const changed = new Promise<string[] | undefined>((r) => provider.events.addHandler(ProviderEvents.ConfigurationChanged, (e) => r(e?.flagsChanged)));
    open();
    expect((await changed)?.sort()).toEqual(['checkout', 'headline']);
    expect(provider.answersSource).toBe('server');
    expect(provider.resolveBooleanEvaluation('checkout', false)).toMatchObject({ value: true, reason: 'TARGETING_MATCH' });
    await provider.onClose();
  });

  it('ignores answers made for another person', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    const provider = new FlagdockWebProvider({
      ...base, fetch: edge.fetch, storage: null,
      bootstrap: { context: { targetingKey: 'someone-else' }, flags: [on('checkout', false)] },
    });
    await provider.initialize({ targetingKey: 'u1' });
    expect(provider.answersSource).toBe('server');
    expect(provider.resolveBooleanEvaluation('checkout', false).value).toBe(true);
    await provider.onClose();
  });

  it('only uses them for the first person', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    edge.down = true;
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage: null, bootstrap: { flags: [on('checkout', false)] } });
    await provider.initialize({ targetingKey: 'u1' });
    expect(provider.resolveBooleanEvaluation('checkout', true).value).toBe(false);
    await expect(provider.onContextChange({ targetingKey: 'u1' }, { targetingKey: 'u2' })).rejects.toThrow();
    expect(provider.resolveBooleanEvaluation('checkout', true)).toMatchObject({ value: true, errorCode: 'FLAG_NOT_FOUND' });
    await provider.onClose();
  });

  it('waits for the server first when asked to', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage: null, waitForServer: true, bootstrap: { flags: [on('checkout', false)] } });
    await provider.initialize({});
    expect(provider.resolveBooleanEvaluation('checkout', false)).toMatchObject({ value: true, reason: 'TARGETING_MATCH' });
    await provider.onClose();
  });
});

describe('when the network goes away', () => {
  it('keeps the last answers, says it is stale, and says when it is back', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage: null });
    await provider.initialize({ targetingKey: 'u1' });
    const events: string[] = [];
    provider.events.addHandler(ProviderEvents.Stale, () => events.push('stale'));
    provider.events.addHandler(ProviderEvents.Ready, () => events.push('ready'));

    edge.down = true;
    await provider.refresh();
    await provider.refresh();
    expect(provider.isStale).toBe(true);
    expect(provider.resolveBooleanEvaluation('checkout', false)).toMatchObject({ value: true, reason: 'STALE' });

    edge.down = false;
    await provider.refresh();
    expect(provider.isStale).toBe(false);
    expect(provider.resolveBooleanEvaluation('checkout', false)).toMatchObject({ value: true, reason: 'TARGETING_MATCH' });
    await tick();
    expect(events).toEqual(['stale', 'ready']);
    await provider.onClose();
  });

  it('tries again by itself after a failure', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    const storage = memoryStorage();
    const first = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage });
    await first.initialize({ targetingKey: 'u1' });
    await first.onClose();

    edge.down = true;
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage });
    await provider.initialize({ targetingKey: 'u1' });
    await tick();
    expect(provider.isStale).toBe(true);
    const callsWhileDown = edge.calls;
    edge.down = false;
    const back = new Promise<void>((r) => provider.events.addHandler(ProviderEvents.Ready, () => r()));
    await back; // The first retry comes about 2 seconds later.
    expect(edge.calls).toBeGreaterThan(callsWhileDown);
    expect(provider.answersSource).toBe('server');
    await provider.onClose();
  });

  it('gives up on a request that hangs, after timeoutMs', async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timed out'))))) as typeof fetch;
    const provider = new FlagdockWebProvider({ ...base, fetch: hanging, storage: null, timeoutMs: 50 });
    const started = Date.now();
    await expect(provider.initialize({})).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(2000);
    await provider.onClose();
  });
});

describe('starting with no network and nothing saved', () => {
  it('fails to start, then becomes ready by itself once the server answers', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    edge.down = true;
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage: null });
    await expect(provider.initialize({})).rejects.toThrow();
    const ready = new Promise<void>((r) => provider.events.addHandler(ProviderEvents.Ready, () => r()));
    edge.down = false;
    await ready;
    expect(provider.resolveBooleanEvaluation('checkout', false).value).toBe(true);
    await provider.onClose();
  });
});

describe('saved answers', () => {
  it('keeps no names or email addresses, only a hash of who they are for', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    const storage = memoryStorage();
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage });
    await provider.initialize({ targetingKey: 'u_4471', email: 'ana@example.com' });
    await provider.onClose();
    const saved = [...storage.data.values()].join('');
    expect(saved).toContain('"checkout"');
    expect(saved).not.toContain('ana@example.com');
    expect(saved).not.toContain('u_4471');
  });

  it('remembers the last five people, so switching back starts at once', async () => {
    const edge = fakeEdge([on('vip', false)]);
    const storage = memoryStorage();
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage });
    await provider.initialize({ targetingKey: 'u_vip' });
    for (const id of ['a', 'b', 'c', 'd']) await provider.onContextChange({}, { targetingKey: id });
    await provider.onClose();

    edge.down = true;
    const offline = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage });
    await offline.initialize({ targetingKey: 'u_vip' });
    expect(offline.resolveBooleanEvaluation('vip', false).value).toBe(true);
    await offline.onContextChange({}, { targetingKey: 'c' });
    expect(offline.resolveBooleanEvaluation('vip', true).value).toBe(false);
    await offline.onContextChange({}, { targetingKey: 'e' }).catch(() => undefined);
    expect(offline.resolveBooleanEvaluation('vip', true).errorCode).toBe('FLAG_NOT_FOUND');
    await offline.onClose();

    const entries = JSON.parse([...storage.data.values()][0]!).entries;
    expect(entries).toHaveLength(5);
  });

  it('does not use answers older than maxSavedAgeMs', async () => {
    const edge = fakeEdge([on('checkout', true)]);
    const storage = memoryStorage();
    const first = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage });
    await first.initialize({});
    await first.onClose();
    await tick();

    edge.down = true;
    const provider = new FlagdockWebProvider({ ...base, fetch: edge.fetch, storage, maxSavedAgeMs: 1 });
    await expect(provider.initialize({})).rejects.toThrow();
    await provider.onClose();
  });
});
