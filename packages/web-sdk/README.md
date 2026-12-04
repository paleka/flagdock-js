# @flagdock/web

[Flagdock](https://flagdock.com) feature flags for web pages.

It is a provider for the [OpenFeature](https://openfeature.dev) web SDK. Flagdock's edge
evaluates the rules, and the page only receives the answers for the current person, so your
targeting rules never reach the browser. Answers are cached between page loads and refreshed
when the context changes, when the rules change and when the tab comes back into view.

## Quickstart

1. Install:

   ```sh
   npm install @flagdock/web @openfeature/web-sdk
   ```

2. Create a **browser** SDK key in the Flagdock console (SDK keys page). A browser key is safe
   to ship in your page: it can only fetch answers, and only for flags whose "Visible to browser
   and mobile apps" setting is on. Flags that only your servers use can be hidden from browsers.

3. Check a flag:

   ```ts
   import { OpenFeature } from '@openfeature/web-sdk';
   import { FlagdockWebProvider } from '@flagdock/web';

   await OpenFeature.setContext({ targetingKey: user.id, plan: user.plan });
   await OpenFeature.setProviderAndWait(
     new FlagdockWebProvider({ key: 'hbf_web_…', appName: 'shop-web' }),
   );

   const showNewCheckout = OpenFeature.getClient().getBooleanValue('new-checkout', false);
   ```

   `setContext` says who is using the page; call it again when someone signs in, and the
   answers are fetched again.

For React use [`@flagdock/react`](https://www.npmjs.com/package/@flagdock/react). For services use
[`@flagdock/node`](https://www.npmjs.com/package/@flagdock/node),
[Python](https://pypi.org/project/flagdock/) or [Go](https://pkg.go.dev/flagdock.com/go/flagdock), which
evaluate in memory.

## When the network is slow or down

The provider is ready at once, with no network wait, when it has answers to start from:

- `bootstrap`: answers your server computed while rendering the page, from
  `provider.answersFor(context)` in [`@flagdock/node`](https://www.npmjs.com/package/@flagdock/node)
  (answers only, never rules). They are used only for the context they were made for.
- Answers this browser saved on an earlier visit. The last five people are kept, under a hash of
  their context, so storage holds no names or email addresses.

Fresh answers replace them when the edge replies, with a `ConfigurationChanged` event. Until
then flags read with reason `CACHED`. If the edge cannot be reached, the last answers keep being
served with reason `STALE`, the provider emits `Stale`, tries again after 2, 4, 8 … up to 60
seconds, and emits `Ready` when it is back. If it starts with no answers at all, it reports an
error and becomes ready by itself once the edge answers.

| Option | Default | What it does |
| --- | --- | --- |
| `bootstrap` | | Answers to start from (see above). |
| `waitForServer` | `false` | Wait for the edge before starting, even with answers at hand. |
| `timeoutMs` | `5000` | How long one request for answers may take. |
| `maxSavedAgeMs` | 30 days | Saved answers older than this are not used. |
| `storage` | `localStorage` | Where answers are saved; `null` turns saving off. |
| `stream` | `true` | Follow changes live. |
| `appName` | | Name shown under "Connected apps" in the console. |
| `breakdownBy` | | Context attributes to split results by (see Goals). |
| `usageIntervalMs` | `60000` | How often usage counts are sent; `0` turns reporting off. |
| `url` | `https://edge.flagdock.com` | Where answers come from. Leave it out unless you were given another address. |

`provider.answersSource` says where the answers came from (`server`, `saved` or `bootstrap`) and
`provider.isStale` whether the edge is unreachable.

## Goals

```ts
OpenFeature.getClient().track('order-completed', { value: order.total });
```

The console compares how often people reach a goal under each value of a flag.

To see results split by country, plan or another attribute, name the attributes to send
(at most 5; coarse ones only, never names or emails):

```ts
new FlagdockWebProvider({ key: 'hbf_web_…', breakdownBy: ['country', 'plan'] });
```

MIT licensed. Questions: info@flagdock.com
