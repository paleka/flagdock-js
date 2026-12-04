# Flagdock SDKs for JavaScript and TypeScript

The source of the [Flagdock](https://flagdock.com) feature flag SDKs on npm:

| Package | For |
| --- | --- |
| [`@flagdock/node`](https://www.npmjs.com/package/@flagdock/node) | Node services (OpenFeature server provider) |
| [`@flagdock/web`](https://www.npmjs.com/package/@flagdock/web) | Web pages (OpenFeature web provider) |
| [`@flagdock/react`](https://www.npmjs.com/package/@flagdock/react) | React hooks, with server-rendered answers |
| [`@flagdock/testing`](https://www.npmjs.com/package/@flagdock/testing) | Fixed flag answers in tests |
| [`@flagdock/cli`](https://www.npmjs.com/package/@flagdock/cli) | The `flagdock` command |
| [`@flagdock/core`](https://www.npmjs.com/package/@flagdock/core) | The evaluation engine the others share |

Each package's README explains how to use it. Questions and bug reports: info@flagdock.com.

This repository is a published copy: changes are made in Flagdock's own repository and copied here with each
release. Every version on npm is built, tested and published from here by GitHub Actions, with npm trusted
publishing and a provenance statement that ties the package to the commit it was built from.

```sh
npm ci
npm run build
npm test
npm run check:packages   # packs, installs, imports and audits the packages as a user gets them
```

MIT licensed.
