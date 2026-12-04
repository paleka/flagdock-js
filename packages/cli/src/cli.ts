#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { scan } from './scan.js';
import { cleanFolder } from './clean-files.js';
import type { JsonValue } from './clean.js';
import { DEFAULT_URL, serverUrl, VERSION } from './url.js';
import { checkFile, plan, toFile, type FlagsFile, type ServerState } from './sync.js';

const HELP = `flagdock: Flagdock from the command line

  flagdock export --project shop [--out flags.yaml]   Save the project's flags and audiences as a file
  flagdock plan   flags.yaml                          Show what applying the file would change. Changes nothing
  flagdock apply  flags.yaml [--reason "why"]         Make those changes. Live environments need --reason
  flagdock scan   [folder] --project shop             Find flags in your code: used, unused, and unknown
                  [--fail-on-unknown]                 Exit with 1 when the code asks for a flag that does not exist
  flagdock clean  <flag> [folder] --project shop      Take a finished flag out of the code: keep the value everyone
                  [--keep on] [--write]               gets, remove the code that can no longer run. Shows what it would
                                                      change; --write changes the files. JavaScript and TypeScript
  flagdock clean  <flag> [folder] --value true        The same without asking the server: you say the value to keep

Settings:
  FLAGDOCK_KEY                        An admin key (console, SDK keys page). It is read from the environment so it
                                      stays out of shell history. A Viewer key is enough for export, plan and scan.
  --url <address> or FLAGDOCK_URL     Only if you run Flagdock somewhere else. Default: https://app.flagdock.com

Nothing is ever deleted by apply: what is on the server and not in the file is listed and left alone.`;

const args = process.argv.slice(2);
const command = args[0];
const flagsWithValue = new Set(['--url', '--project', '--out', '--reason', '--keep', '--value']);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.slice(1).filter((a, i, all) => !a.startsWith('--') && !flagsWithValue.has(all[i - 1] ?? ''));

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!command || command === 'help' || args.includes('--help')) {
  console.log(HELP);
  process.exit(0);
}
if (command === 'version' || args.includes('--version')) {
  console.log(VERSION);
  process.exit(0);
}

const url = serverUrl(option('url') ?? process.env.FLAGDOCK_URL ?? DEFAULT_URL) ?? stop('The address must start with https:// (http:// is only allowed for localhost), so the key is never sent in the clear.');
const key = process.env.FLAGDOCK_KEY ?? '';
// `clean --value` never calls the server, so it needs no key.
const offline = command === 'clean' && option('value') !== undefined;
if (!key && !offline) stop('Set FLAGDOCK_KEY to an admin key. Create one on the SDK keys page in the console.');

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${url}/api/v1${path}`, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    stop(`Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try { message = JSON.parse(text).error?.message ?? text; } catch { /* not JSON */ }
    throw new Error(res.status === 401 ? 'The server did not accept FLAGDOCK_KEY. It must be an admin key that has not been revoked.' : message);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

async function load(project: string): Promise<ServerState> {
  const base = `/projects/${encodeURIComponent(project)}`;
  const [environments, live, archived, audiences] = await Promise.all([
    call<{ items: ServerState['environments'] }>('GET', `${base}/environments`),
    call<{ items: ServerState['flags'] }>('GET', `${base}/flags`),
    call<{ items: ServerState['flags'] }>('GET', `${base}/flags?archived=true`),
    call<{ items: ServerState['audiences'] }>('GET', `${base}/audiences`),
  ]);
  const flags = new Map([...live.items, ...archived.items].map((f) => [f.key, f]));
  return { environments: environments.items, flags: [...flags.values()], audiences: audiences.items };
}

function readFile(path: string | undefined): FlagsFile {
  if (!path) stop('Name the file, for example: flagdock plan flags.yaml');
  if (!existsSync(path)) stop(`There is no file at ${path}.`);
  let file: unknown;
  try {
    file = parse(readFileSync(path, 'utf8'));
  } catch (err) {
    stop(`${path} is not valid YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  const problems = checkFile(file);
  if (problems.length > 0) stop(`${path} cannot be used:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  return file as FlagsFile;
}

try {
  if (command === 'export') {
    const project = option('project') ?? stop('Say which project with --project.');
    const text = `# Flagdock: the flags and audiences of the project "${project}".\n# Review changes with "flagdock plan" and make them with "flagdock apply".\n${stringify(toFile(project, await load(project)), { lineWidth: 0 })}`;
    const out = option('out');
    if (out) {
      writeFileSync(out, text);
      console.error(`Saved ${out}`);
    } else {
      process.stdout.write(text);
    }
  } else if (command === 'plan' || command === 'apply') {
    const file = readFile(positional[0]);
    const base = `/projects/${encodeURIComponent(file.project)}`;
    const { changes, notes } = plan(file, await load(file.project));
    for (const note of notes) console.log(`Note: ${note}`);
    if (changes.length === 0) {
      console.log(`Nothing to change. The project "${file.project}" already matches the file.`);
    } else if (command === 'plan') {
      console.log(`Applying the file would make ${changes.length} ${changes.length === 1 ? 'change' : 'changes'} to "${file.project}":`);
      for (const c of changes) console.log(`  ${c.text}`);
      if (changes.some((c) => c.live)) console.log('Some of these reach real visitors. "flagdock apply" will need --reason "why".');
    } else {
      const reason = (option('reason') ?? '').trim();
      if (changes.some((c) => c.live) && reason.length < 3) stop('Some changes reach a live environment. Say why with --reason "…". Nothing was changed.');
      let done = 0;
      let waiting = 0;
      for (const c of changes) {
        try {
          const result = await call<{ pending?: boolean } | undefined>(c.method, `${base}${c.path}`, reason && c.path.includes('/environments/') ? { ...c.body, reason } : c.body);
          done += 1;
          if (result?.pending) {
            waiting += 1;
            console.log(`Asked for approval: ${c.text}`);
          } else {
            console.log(`Done: ${c.text}`);
          }
        } catch (err) {
          stop(`Failed: ${c.text}\n  ${err instanceof Error ? err.message : String(err)}\n${done} of ${changes.length} changes were made before this. Run "flagdock plan" to see what is left.`);
        }
      }
      console.log(waiting > 0
        ? `Made ${done - waiting} of ${done} changes. ${waiting} ${waiting === 1 ? 'waits' : 'wait'} for a second person: a Publisher approves under Approvals in the console.`
        : `Made ${done} ${done === 1 ? 'change' : 'changes'}. Each one is in History.`);
    }
  } else if (command === 'scan') {
    const project = option('project') ?? stop('Say which project with --project.');
    const folder = positional[0] ?? '.';
    if (!existsSync(folder)) stop(`There is no folder at ${folder}.`);
    const state = await load(project);
    const active = state.flags.filter((f) => !f.archivedAt).map((f) => f.key as string);
    const archived = new Set(state.flags.filter((f) => f.archivedAt).map((f) => f.key as string));
    const result = scan(folder, [...active, ...archived]);
    const where = (uses: Array<{ file: string; line: number }>) => `${uses.slice(0, 3).map((u) => `${u.file}:${u.line}`).join(', ')}${uses.length > 3 ? ` and ${uses.length - 3} more` : ''}`;
    console.log(`Read ${result.filesRead} code files under ${folder}.`);
    const stale = Object.keys(result.used).filter((k) => archived.has(k));
    const inUse = Object.keys(result.used).filter((k) => !archived.has(k)).sort();
    console.log(`\nIn the code (${inUse.length}):`);
    for (const k of inUse) console.log(`  ${k}  ${where(result.used[k]!)}`);
    const unused = result.unused.filter((k) => !archived.has(k));
    if (unused.length > 0) {
      console.log(`\nNot in the code (${unused.length}). If no other codebase uses them, they can be archived:`);
      for (const k of unused) console.log(`  ${k}`);
    }
    if (stale.length > 0) {
      console.log(`\nArchived, and still in the code (${stale.length}). The app gets its own default for these; remove the checks:`);
      for (const k of stale) console.log(`  ${k}  ${where(result.used[k]!)}`);
    }
    const unknown = Object.keys(result.unknown).sort();
    if (unknown.length > 0) {
      console.log(`\nAsked for in the code, and not a flag in "${project}" (${unknown.length}). Check for a typing mistake or a flag that was never created:`);
      for (const k of unknown) console.log(`  ${k}  ${where(result.unknown[k]!)}`);
      if (args.includes('--fail-on-unknown')) process.exit(1);
    }
  } else if (command === 'clean') {
    const flagKey = positional[0] ?? stop('Name the flag, for example: flagdock clean new-checkout --project shop');
    const folder = positional[1] ?? '.';
    if (!existsSync(folder)) stop(`There is no folder at ${folder}.`);
    let value: JsonValue;
    const given = option('value');
    if (given !== undefined) {
      try {
        value = JSON.parse(given) as JsonValue;
      } catch {
        value = given;
      }
    } else {
      const project = option('project') ?? stop('Say which project with --project, or give the value to keep with --value.');
      const base = `/projects/${encodeURIComponent(project)}`;
      const flag = await call<{ key: string; values: Record<string, JsonValue> }>('GET', `${base}/flags/${encodeURIComponent(flagKey)}`);
      const ready = (await call<{ items: Array<{ key: string; keep: string | null }> }>('GET', `${base}/ready-to-remove`)).items.find((r) => r.key === flagKey);
      const choices = Object.keys(flag.values);
      const keep = option('keep') ?? ready?.keep ?? stop(`"${flagKey}" does not give everyone the same value yet. Say which value the code keeps with --keep (${choices.join(', ')}).`);
      if (!Object.hasOwn(flag.values, keep)) stop(`"${keep}" is not a value of "${flagKey}". Its values are: ${choices.join(', ')}.`);
      value = flag.values[keep]!;
      if (!ready) console.log(`Note: "${flagKey}" is not on the Ready to remove list. Check that no app still needs it.`);
    }
    const write = args.includes('--write');
    const result = cleanFolder(folder, { key: flagKey, value }, write);
    console.log(`Read ${result.filesRead} code files under ${folder}. Keeping ${JSON.stringify(value)} for "${flagKey}".`);
    const changed = result.files.filter((f) => f.changed);
    if (changed.length > 0) {
      console.log(`\n${write ? 'Changed' : 'Would change'} (${changed.length}):`);
      for (const f of changed) console.log(`  ${f.file}  ${f.replaced} ${f.replaced === 1 ? 'read' : 'reads'} of the flag`);
    }
    const left = result.files.flatMap((f) => f.leftovers.map((l) => ({ ...l, file: f.file })));
    if (left.length > 0) {
      console.log(`\nLeft for you (${left.length}):`);
      for (const l of left) console.log(`  ${l.file}:${l.line}  ${l.why}\n      ${l.text}`);
    }
    if (changed.length === 0 && left.length === 0) console.log(`\nThe code does not mention "${flagKey}". It can be archived.`);
    else if (!write && changed.length > 0) console.log('\nNothing was changed. Run again with --write to change the files, then run your tests.');
    else if (write && changed.length > 0) console.log('\nRun your tests, review the change, and archive the flag once it is merged.');
  } else {
    stop(`"${command}" is not a command.\n\n${HELP}`);
  }
} catch (err) {
  stop(err instanceof Error ? err.message : String(err));
}
