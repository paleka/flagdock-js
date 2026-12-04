// @vitest-environment jsdom
import { act, createElement, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { OpenFeature } from '@openfeature/web-sdk';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FlagdockProvider, FlagdockWebProvider, useFlag, useFlagDetails, useFlagdock, type FlagdockProviderProps } from '../src/index.js';

type Answer = { key: string; value: unknown; variant?: string; reason?: string };

/** A stand-in for the edge: answers depend on who asks, and it can be held back or switched off. */
function fakeEdge(answer: (context: Record<string, unknown>) => Answer[]) {
  const edge = {
    down: false,
    calls: 0,
    gate: undefined as Promise<void> | undefined,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      edge.calls++;
      const gate = edge.gate;
      if (gate) await gate;
      if (edge.down) throw new TypeError('Failed to fetch');
      if (!String(input).endsWith('/ofrep/v1/evaluate/flags')) return new Response('{}', { status: 404 });
      const context = JSON.parse(String(init?.body ?? '{}')).context ?? {};
      return new Response(JSON.stringify({ flags: answer(context) }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  };
  return edge;
}

const byPlan = (context: Record<string, unknown>): Answer[] => [
  { key: 'new-checkout', value: context.plan === 'pro', variant: context.plan === 'pro' ? 'on' : 'off', reason: 'TARGETING_MATCH' },
  { key: 'headline', value: 'From the server', variant: 'b', reason: 'DEFAULT' },
];

function Page() {
  const checkout = useFlag('new-checkout', false);
  const headline = useFlagDetails('headline', 'Default headline');
  const { ready, stale, source } = useFlagdock();
  return createElement('p', null, `checkout=${checkout} headline=${headline.value} reason=${headline.reason} ready=${ready} stale=${stale} source=${source}`);
}

let container: HTMLElement;
let root: Root | undefined;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await new Promise((r) => setTimeout(r, 5));
  await OpenFeature.clearProviders();
  localStorage.clear();
});

async function mount(props: FlagdockProviderProps, child: ReactNode = createElement(Page)) {
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root!.render(createElement(FlagdockProvider, props, child)));
  return () => container.textContent;
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 20)));
const base = { sdkKey: 'hbf_web_react1234', url: 'https://edge.example', stream: false, usageIntervalMs: 0 } as const;

describe('rendering on the server', () => {
  it('renders the answers the page was given, with no network call', () => {
    const edge = fakeEdge(byPlan);
    const html = renderToString(
      createElement(
        FlagdockProvider,
        { ...base, fetch: edge.fetch, context: { targetingKey: 'u1', plan: 'pro' }, bootstrap: { flags: byPlan({ plan: 'pro' }) } },
        createElement(Page),
      ),
    );
    expect(html).toContain('checkout=true headline=From the server reason=CACHED ready=true');
    expect(edge.calls).toBe(0);
  });

  it('renders the defaults when there are no answers', () => {
    const html = renderToString(createElement(FlagdockProvider, { ...base, fetch: fakeEdge(byPlan).fetch, storage: null }, createElement(Page)));
    expect(html).toContain('checkout=false headline=Default headline reason=ERROR ready=false');
  });
});

describe('in the browser', () => {
  it('shows bootstrap answers in the first render, then the fresh ones', async () => {
    const edge = fakeEdge(() => [{ key: 'new-checkout', value: true, variant: 'on', reason: 'TARGETING_MATCH' }]);
    let open!: () => void;
    edge.gate = new Promise((r) => (open = r));
    const text = await mount({ ...base, fetch: edge.fetch, bootstrap: { flags: [{ key: 'new-checkout', value: false, variant: 'off' }] } });
    expect(text()).toContain('checkout=false');
    expect(text()).toContain('source=bootstrap');
    open();
    await settle();
    expect(text()).toContain('checkout=true');
    expect(text()).toContain('source=server');
  });

  it('starts from what this browser saved on the last visit', async () => {
    const edge = fakeEdge(byPlan);
    const provider = new FlagdockWebProvider({ key: base.sdkKey, url: base.url, stream: false, usageIntervalMs: 0, fetch: edge.fetch });
    await provider.initialize({ targetingKey: 'u1', plan: 'pro' });
    await provider.onClose();

    edge.down = true;
    const text = await mount({ ...base, fetch: edge.fetch, context: { plan: 'pro', targetingKey: 'u1' } });
    expect(text()).toContain('checkout=true headline=From the server');
    await settle();
    expect(text()).toContain('stale=true');
  });

  it('follows a change of person, keeping the old value on screen until the new answers arrive', async () => {
    const edge = fakeEdge(byPlan);
    const text = await mount({ ...base, fetch: edge.fetch, storage: null, context: { targetingKey: 'u1', plan: 'free' } });
    await settle();
    expect(text()).toContain('checkout=false');

    let open!: () => void;
    edge.gate = new Promise((r) => (open = r));
    await act(async () => root!.render(createElement(FlagdockProvider, { ...base, fetch: edge.fetch, storage: null, context: { targetingKey: 'u1', plan: 'pro' } }, createElement(Page))));
    expect(text()).toContain('headline=From the server');
    open();
    await settle();
    expect(text()).toContain('checkout=true');
  });

  it('registers with OpenFeature, so its clients work too', async () => {
    const edge = fakeEdge(byPlan);
    await mount({ ...base, fetch: edge.fetch, storage: null, context: { targetingKey: 'u1', plan: 'pro' } });
    await settle();
    expect(OpenFeature.getClient().getBooleanValue('new-checkout', false)).toBe(true);
  });

  it('survives Strict Mode mounting twice', async () => {
    const edge = fakeEdge(byPlan);
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root!.render(createElement(StrictMode, null, createElement(FlagdockProvider, { ...base, fetch: edge.fetch, storage: null, context: { plan: 'pro' } }, createElement(Page)))),
    );
    await settle();
    expect(container.textContent).toContain('checkout=true');
    expect(container.textContent).toContain('ready=true');
  });

  it('sends goal events for the current person', async () => {
    const edge = fakeEdge(byPlan);
    let sent: unknown;
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/usage')) {
        sent = JSON.parse(String(init?.body));
        return new Response('{}', { status: 202 });
      }
      return edge.fetch(input, init);
    }) as typeof fetch;
    let track!: (name: string, value?: number) => void;
    function Buy() {
      track = useFlagdock().track;
      return null;
    }
    const provider = new FlagdockWebProvider({ key: base.sdkKey, url: base.url, stream: false, usageIntervalMs: 60_000, fetch: fetchFn, storage: null });
    await mount({ provider, context: { targetingKey: 'u7' } }, createElement(Buy));
    await settle();
    track('order-completed', 42);
    await provider.flushUsage();
    expect(sent).toMatchObject({ events: [{ event: 'order-completed', user: 'u7', amount: 42 }] });
  });

  it('says clearly when a hook is used outside the provider', () => {
    expect(() => renderToString(createElement(Page))).toThrow(/inside <FlagdockProvider>/);
  });
});
