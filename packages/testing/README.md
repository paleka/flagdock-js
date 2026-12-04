# @flagdock/testing

Test your app's [Flagdock](https://flagdock.com) feature flags without a server or network.

It is an in-memory [OpenFeature](https://openfeature.dev) provider. Set flag values for one piece of
code with `withFlags`, run a test once for every value of a flag with `eachValue`, or evaluate your
real rules from a file exported with `flagdock-export`.

## Quickstart

1. Install:

   ```sh
   npm install --save-dev @flagdock/testing @openfeature/server-sdk
   ```

2. Register the provider once in your test setup:

   ```ts
   import { OpenFeature } from '@openfeature/server-sdk';
   import { testFlags } from '@flagdock/testing';

   await OpenFeature.setProviderAndWait(testFlags.provider);
   ```

3. Use it in tests:

   ```ts
   import { withFlags, eachValue } from '@flagdock/testing';

   test('new checkout', () =>
     withFlags({ 'new-checkout': true }, async () => {
       expect(await checkout(cart)).toBeOk();
     }));

   test('checkout works with every value', () =>
     eachValue('new-checkout', async () => {
       expect(await checkout(cart)).toBeOk();
     }, [true, false]));
   ```

`withFlags` puts things back when the code finishes, even if it throws, and is safe in tests that
run side by side. A flag the test did not set answers with your code's default and reports
`FLAG_NOT_FOUND`.

## Test against your real rules

Save an environment's rules as JSON with a **server** SDK key:

```sh
FLAGDOCK_KEY=hbf_srv_… npx flagdock-export --out test/flags.json
```

```ts
import { TestFlags } from '@flagdock/testing';

const flags = new TestFlags({ ruleset: 'test/flags.json' });
await OpenFeature.setProviderAndWait(flags.provider);
```

Checks then follow the same rules as production, evaluated by the same engine as the SDKs, and
`eachValue` runs once for every value the flag has. Values set with `withFlags` still win.

The file holds your targeting rules: keep it in your repository, not in anything you ship.

MIT licensed. Questions: info@flagdock.com
