# @flagdock/react

[Flagdock](https://flagdock.com) feature flags for React.

Hooks over [`@flagdock/web`](https://www.npmjs.com/package/@flagdock/web). Flagdock's edge
evaluates the rules and the page only receives answers for the current person, so your targeting
rules never reach the browser. Works with server rendering (Next.js, Remix, Vite SSR) and with
React 18 and 19.

## Quickstart

1. Install:

   ```sh
   npm install @flagdock/react @openfeature/web-sdk
   ```

2. Create a **browser** SDK key in the Flagdock console (SDK keys page). It is safe to ship in
   your page: it can only fetch answers, and only for flags whose "Visible to browser and mobile apps"
   setting is on. A flag hidden from browsers answers as if it did not exist, so your default is used.

3. Wrap your app and read flags:

   ```tsx
   import { FlagdockProvider, useFlag } from '@flagdock/react';

   export function App({ user }: { user: { id: string; plan: string } }) {
     return (
       <FlagdockProvider sdkKey="hbf_web_…" appName="shop-web" context={{ targetingKey: user.id, plan: user.plan }}>
         <Checkout />
       </FlagdockProvider>
     );
   }

   function Checkout() {
     const newCheckout = useFlag('new-checkout', false); // boolean
     const deposit = useFlag('booking-deposit-pct', 30); // number
     return newCheckout ? <NewCheckout deposit={deposit} /> : <OldCheckout />;
   }
   ```

The kind of flag comes from the default you pass: `false` reads a boolean flag, `''` a string,
`0` a number and `{}` a JSON flag. Until there is an answer, and for a flag that does not exist,
the hook returns your default.

## No flicker, even on a slow network

The first render can already show the right values:

- **Answers from your server.** If your server uses [`@flagdock/node`](https://www.npmjs.com/package/@flagdock/node),
  compute the answers while rendering and pass them in. They contain answers only, never rules.

  ```tsx
  // On the server, once at start (a Server key; see @flagdock/node)
  import { FlagdockProvider as FlagdockServer } from '@flagdock/node';
  const flagdock = new FlagdockServer({ key: process.env.FLAGDOCK_KEY! });
  await OpenFeature.setProviderAndWait(flagdock);

  // For each page, while rendering
  const bootstrap = flagdock.answersFor({ targetingKey: user.id, plan: user.plan });
  <FlagdockProvider sdkKey="hbf_web_…" context={{ targetingKey: user.id, plan: user.plan }} bootstrap={bootstrap}>
  ```

  Python (`answers_for`) and Go (`AnswersFor`) give the same answers to pass in.

- **Answers saved on the last visit.** The browser keeps the answers for the last five people
  (as a hash, with no names or emails), so a returning visitor starts at once.

Fresh answers replace them as soon as the edge replies. If the edge cannot be reached, the last
answers stay on screen and the provider tries again with growing pauses. Pass
`waitForServer` to wait for the edge first instead.

## Hooks

| Hook | Returns |
| --- | --- |
| `useFlag(key, default)` | The value. |
| `useFlagDetails(key, default)` | `{ value, variant, reason, errorCode, isDefault }`. `reason` is `CACHED` for saved or server-rendered answers and `STALE` while the edge cannot be reached. |
| `useFlagdock()` | `{ ready, stale, source, track, refresh, provider }`. `track('order-completed', order.total)` reports a goal event. |

When the `context` changes (someone signs in), new answers are fetched; the previous values stay
on screen until they arrive, so nothing flashes back to the defaults.

`FlagdockProvider` also registers with OpenFeature (pass `domain` to use a named domain), so
`OpenFeature.getClient()` and OpenFeature hooks work alongside these.

## Options

Everything [`@flagdock/web`](https://www.npmjs.com/package/@flagdock/web) takes, plus:

| Prop | What it does |
| --- | --- |
| `sdkKey` | A browser SDK key (`hbf_web_…`). |
| `context` | Who is using the page. A new object with the same content does not refetch. |
| `bootstrap` | Answers to start from, from `answersFor` in `@flagdock/node`. |
| `provider` | A `FlagdockWebProvider` you made yourself, instead of `sdkKey`. |
| `domain` | OpenFeature domain to register under. |

MIT licensed. Questions: info@flagdock.com
