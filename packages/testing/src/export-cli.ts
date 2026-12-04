#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { DEFAULT_URL, serverUrl } from './url.js';

// Saves an environment's current rules as a JSON file to test against:
//   FLAGDOCK_KEY=hbf_srv_… flagdock-export --out test/flags.json
const args = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const USAGE = `Usage: FLAGDOCK_KEY=<server SDK key> flagdock-export [--out file.json] [--url <address>]
Saves the rules of the key's environment as JSON, for tests to load with new TestFlags({ ruleset: 'file.json' }).
The key is read from the environment so it does not end up in shell history.
--url (or FLAGDOCK_URL) is only for Flagdock running somewhere else. Default: ${DEFAULT_URL}`;

const key = process.env.FLAGDOCK_KEY ?? '';
const out = arg('out');
if (!key || args.includes('--help')) {
  console.error(USAGE);
  process.exit(args.includes('--help') ? 0 : 1);
}
const url = serverUrl(arg('url') ?? process.env.FLAGDOCK_URL ?? DEFAULT_URL);
if (!url) {
  console.error('The address must start with https:// (http:// is only allowed for localhost), so the key is never sent in the clear.');
  process.exit(1);
}

const res = await fetch(`${url}/api/v1/sdk/ruleset`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) }).catch((err: unknown) => {
  console.error(`Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
if (!res.ok) {
  console.error(`The server answered ${res.status}. Check that FLAGDOCK_KEY is a server key that has not been revoked.`);
  process.exit(1);
}
const text = `${JSON.stringify(await res.json(), null, 2)}\n`;
if (out) {
  writeFileSync(out, text);
  console.error(`Saved the rules to ${out}`);
} else {
  process.stdout.write(text);
}
