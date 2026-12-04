# @flagdock/node

[Flagdock](https://flagdock.com) feature flags for Node.js services.

It is a provider for the [OpenFeature](https://openfeature.dev) server SDK. It downloads your
environment's rules once, answers every flag check from memory with no network call, follows
changes over a live stream, and keeps serving the last rules it had if Flagdock can't be reached.

## Quickstart

1. Install:

   ```sh
   npm install @flagdock/node @openfeature/server-sdk
   ```

2. Create a **server** SDK key in the Flagdock console (SDK keys page) and put it in your
   app's environment as `FLAGDOCK_KEY`.

3. Check a flag:

   ```ts
   import { OpenFeature } from '@openfeature/server-sdk';
   import { FlagdockProvider } from '@flagdock/node';

   await OpenFeature.setProviderAndWait(
     new FlagdockProvider({ key: process.env.FLAGDOCK_KEY!, appName: 'checkout-api' }),
   );

   const flags = OpenFeature.getClient();
   if (await flags.getBooleanValue('new-checkout', false, { targetingKey: user.id, plan: user.plan })) {
     // the new code path
   }
   ```

Server keys can read your targeting rules, so keep them on the server. For web pages use
[`@flagdock/web`](https://www.npmjs.com/package/@flagdock/web) or
[`@flagdock/react`](https://www.npmjs.com/package/@flagdock/react) with a browser key.

Needs Node 18 or newer. Prerequisite flags need `@flagdock/node` 0.2.0 or newer: older versions
ignore prerequisites and answer as if they were met, so update before you add one. Scheduled changes
are made by Flagdock itself and work with every version.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `key` | (required) | A server SDK key (`hbf_srv_…`) for one environment. |
| `appName` | | Name shown under "Connected apps" in the console. |
| `snapshotFile` | | Keeps the last rules on disk, so a restart during an outage still has flags. |
| `bootstrapFile` | | A ruleset JSON file to start from when nothing else is available. |
| `pollIntervalMs` | `15000` | How often to ask for changes while the live stream is down. |
| `staleAfterMs` | `300000` | How long without a sync before the provider reports itself stale. |
| `startTimeoutMs` | `10000` | How long `initialize` waits for the first download. |
| `usageIntervalMs` | `60000` | How often usage counts are sent; `0` turns reporting off. |
| `breakdownBy` | | Context attributes, such as `['country', 'plan']`, sent with each person's first value so the console can split results by them (at most 5). Use coarse attributes only, never names or emails. |
| `url`, `fallbackUrls` | `https://edge.flagdock.com`, then `https://app.flagdock.com` | Where the rules come from. Leave them out unless you were given another address. |

## More

- Keep a reference to the provider (`const provider = new FlagdockProvider(…)`) to use these:
- `provider.rotateKey(newKey)` switches keys without a restart.
- `provider.answersFor(context)` returns every flag's answer for one person (answers only, no
  rules). Render it into the page and pass it as `bootstrap` to `@flagdock/web` or
  `@flagdock/react`, so the first render already shows the right values.
- `provider.explain(flagKey, context)` returns the answer plus what every rule looked at.
- `flags.track('order-completed', { targetingKey: user.id }, { value: order.total })` reports a
  goal event, which the console uses to compare the values of a flag.
- `await OpenFeature.close()` when the process stops sends the last usage counts. A short script
  that skips it may not show up in the console.
- Testing your app: [`@flagdock/testing`](https://www.npmjs.com/package/@flagdock/testing).

MIT licensed. Questions: info@flagdock.com
