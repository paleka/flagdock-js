#!/usr/bin/env node
// Checks the public npm packages the way a user gets them, before they are published:
//  1. packs each one and checks what is inside (only built code, types, README and LICENSE),
//  2. installs the packed files into an empty project, with nothing from this repository,
//  3. imports every package, runs a flag check, type checks a TypeScript user, and runs both commands,
//  4. audits what users install for known vulnerabilities (npm audit, production dependencies).
// Needs a build first (npm run build, or tsc -b on the packages). Exits with 1 on any problem.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const PUBLIC = ['core', 'node-sdk', 'web-sdk', 'react', 'testing', 'cli'];
const root = resolve(import.meta.dirname, '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const problems = [];
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const work = mkdtempSync(join(tmpdir(), 'flagdock-packages-'));
const tarballs = [];
const versions = new Map();
for (const dir of PUBLIC) {
  const pkg = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  versions.set(pkg.name, pkg.version);
  if (pkg.private) problems.push(`${pkg.name} is marked private`);
  if (pkg.license !== 'MIT') problems.push(`${pkg.name} has no MIT license field`);
  if (pkg.publishConfig?.access !== 'public') problems.push(`${pkg.name} is not published as public`);
  // npm publishes from the public repository, and trusted publishing needs repository.url to name it exactly.
  if (pkg.repository?.url !== 'git+https://github.com/paleka/flagdock-js.git') problems.push(`${pkg.name} does not name the public repository github.com/paleka/flagdock-js`);
  if (pkg.repository?.directory !== `packages/${dir}`) problems.push(`${pkg.name} has the wrong repository directory`);
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })) {
    if (dep.startsWith('@flagdock/') && !['@flagdock/core', '@flagdock/web'].includes(dep)) problems.push(`${pkg.name} names ${dep}, which is not public`);
  }
  // npm 10 and 11 answer with a list, npm 12 with an object keyed by package name.
  const answer = JSON.parse(sh(npm, ['pack', '--json', '--pack-destination', work], join(root, 'packages', dir)));
  const packed = Array.isArray(answer) ? answer[0] : answer[pkg.name];
  if (!packed?.filename || !Array.isArray(packed.files)) throw new Error(`npm pack gave an answer this script does not understand for ${pkg.name}`);
  tarballs.push(join(work, packed.filename));
  const files = packed.files.map((f) => f.path);
  for (const required of ['package.json', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts']) {
    if (!files.includes(required)) problems.push(`${pkg.name} is missing ${required}`);
  }
  for (const f of files) {
    if (!/^(package\.json|README\.md|LICENSE|dist\/[\w-]+\.(js|d\.ts))$/.test(f)) problems.push(`${pkg.name} would ship ${f}`);
  }
  for (const bin of Object.values(pkg.bin ?? {})) {
    const text = readFileSync(join(root, 'packages', dir, bin), 'utf8');
    if (!text.startsWith('#!/usr/bin/env node')) problems.push(`${pkg.name}: ${bin} has no #!/usr/bin/env node line`);
  }
  console.log(`packed ${pkg.name}@${pkg.version}: ${files.length} files, ${(packed.size / 1024).toFixed(1)} kB`);
}
for (const dir of PUBLIC) {
  const pkg = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    if (name.startsWith('@flagdock/') && range !== versions.get(name)) problems.push(`${pkg.name} depends on ${name}@${range}, not on the version being published (${versions.get(name)})`);
    if (/^(file|link|workspace):/.test(range)) problems.push(`${pkg.name} depends on ${name} through ${range}`);
  }
}

// A fresh project that only knows the packed files.
const app = join(work, 'app');
sh('mkdir', ['-p', app]);
writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'check-app', private: true, type: 'module' }));
sh(npm, ['install', '--no-fund', '--no-audit', ...tarballs, '@openfeature/server-sdk', '@openfeature/web-sdk', 'react', 'react-dom', 'typescript@5', '@types/node@22', '@types/react'], app);

writeFileSync(join(app, 'check.mjs'), `
import { evaluate } from '@flagdock/core';
import { FlagdockProvider } from '@flagdock/node';
import { FlagdockWebProvider } from '@flagdock/web';
import { FlagdockProvider as FlagdockReact, useFlag } from '@flagdock/react';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { TestFlags, withFlags } from '@flagdock/testing';
import { checkFile, scan } from '@flagdock/cli';
import { OpenFeature } from '@openfeature/server-sdk';
const ruleset = { version: 1, audiences: {}, flags: { f: { key: 'f', kind: 'boolean', enabled: true, values: { on: true, off: false }, offValue: 'off', defaultValue: 'on', rules: [] } } };
if (evaluate(ruleset, 'f', {}, false, 'boolean').value !== true) throw new Error('core did not evaluate');
if (typeof FlagdockProvider !== 'function' || typeof FlagdockWebProvider !== 'function') throw new Error('SDK classes missing');
const Flag = () => String(useFlag('f', false));
const html = renderToString(createElement(FlagdockReact, { sdkKey: 'hbf_web_x', stream: false, usageIntervalMs: 0, bootstrap: { flags: [{ key: 'f', value: true }] } }, createElement(Flag)));
if (html !== 'true') throw new Error('react did not render the bootstrap answer: ' + html);
if (typeof checkFile !== 'function' || typeof scan !== 'function') throw new Error('cli exports missing');
const flags = new TestFlags({ ruleset });
await OpenFeature.setProviderAndWait(flags.provider);
const client = OpenFeature.getClient();
if ((await client.getBooleanValue('f', false)) !== true) throw new Error('testing did not follow the ruleset');
await flags.withFlags({ f: false }, async () => { if ((await client.getBooleanValue('f', true)) !== false) throw new Error('withFlags did not apply'); });
await OpenFeature.close();
console.log('imports and flag checks work');
`);
writeFileSync(join(app, 'check.ts'), `
import { OpenFeature } from '@openfeature/server-sdk';
import { FlagdockProvider } from '@flagdock/node';
import { FlagdockWebProvider } from '@flagdock/web';
import { FlagdockProvider as FlagdockReact, useFlag, useFlagdock } from '@flagdock/react';
import { TestFlags, eachValue } from '@flagdock/testing';
import type { Ruleset } from '@flagdock/core';
const provider: FlagdockProvider = new FlagdockProvider({ key: 'hbf_srv_x', appName: 'check' });
const web = new FlagdockWebProvider({ key: 'hbf_web_x' });
const rules: Ruleset | undefined = undefined;
const t = new TestFlags({ values: { a: true } });
function Check(): string { const on: boolean = useFlag('a', false); const n: number = useFlag('b', 0); useFlagdock().track('x', 1); return String(on) + n; }
void OpenFeature; void provider; void web; void rules; void t; void eachValue; void FlagdockReact; void Check;
`);
writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', strict: true, noEmit: true, lib: ['ES2022', 'DOM'] }, files: ['check.ts'] }));

const step = (name, fn) => { try { const out = fn(); console.log(`ok   ${name}${out ? `: ${out.trim().split('\n').at(-1)}` : ''}`); } catch (err) { problems.push(`${name}: ${(err.stderr || err.stdout || err.message || '').toString().trim()}`); } };
step('import and use every package', () => sh(process.execPath, ['check.mjs'], app));
step('type check a TypeScript user', () => sh(join(app, 'node_modules/.bin/tsc'), ['-p', '.'], app));
step('flagdock --help', () => { const out = sh(join(app, 'node_modules/.bin/flagdock'), ['--help'], app); if (!out.includes('flagdock export')) throw new Error(out); return 'prints help'; });
step('flagdock-export --help', () => { execFileSync(join(app, 'node_modules/.bin/flagdock-export'), ['--help'], { cwd: app, stdio: 'ignore' }); return 'prints help'; });
step('npm audit of what users install', () => sh(npm, ['audit', '--omit=dev', '--audit-level=low'], app));

rmSync(work, { recursive: true, force: true });
if (problems.length > 0) {
  console.error(`\n${problems.length} problem${problems.length === 1 ? '' : 's'}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('\nAll public packages look right.');
