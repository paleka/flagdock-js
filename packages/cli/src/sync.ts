/** Flags kept in a file: what the file holds, how it is read from a server, and what applying it would change. */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface FileAudience { name: string; description?: string; conditions?: Json[]; members?: string[]; memberAttribute?: string }
export interface FilePrerequisite { flag: string; values: string[] }
export interface FileFlagEnvironment {
  enabled: boolean;
  rules: Json[];
  /** Other flags that must give one of these values first. Left out when there are none. */
  prerequisites?: FilePrerequisite[];
}
export interface FileFlag {
  name: string;
  kind: 'boolean' | 'string' | 'number' | 'json';
  description?: string;
  owner: string;
  /** What the flag is for: launch, test, migration, off-switch, access or setting. Sets the lifecycle when that is left out. */
  purpose?: 'launch' | 'test' | 'migration' | 'off-switch' | 'access' | 'setting';
  lifecycle?: 'temporary' | 'permanent';
  removeBy?: string | null;
  /** False keeps the flag away from browser SDK keys. Left out when true. */
  browser?: boolean;
  /** What every value must fit (a safe part of JSON Schema). Left out when there is none. */
  schema?: { [key: string]: Json };
  link?: string;
  values: Record<string, Json>;
  offValue: string;
  defaultValue: string;
  matchValue: string;
  environments?: Record<string, FileFlagEnvironment>;
}
export interface FlagsFile {
  project: string;
  audiences?: Record<string, FileAudience>;
  flags?: Record<string, FileFlag>;
}

/** What the server says is there now. */
export interface ServerState {
  environments: Array<{ key: string; name: string; live: boolean }>;
  flags: Array<Record<string, any>>;
  audiences: Array<Record<string, any>>;
}

export interface Change {
  /** One sentence a person can review. */
  text: string;
  /** Set when the change reaches real visitors, so it needs a reason. */
  live: boolean;
  method: 'POST' | 'PUT' | 'PATCH';
  /** Path under the project. */
  path: string;
  body: Record<string, Json>;
}
export interface Plan { changes: Change[]; notes: string[] }

const FLAG_FIELDS = ['name', 'description', 'owner', 'purpose', 'lifecycle', 'browser', 'schema', 'removeBy', 'link', 'values', 'offValue', 'defaultValue', 'matchValue'] as const;

/** The same data always gives the same text, whatever order the keys came in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => (value as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((value as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** The file that describes a project as it is now. Archived flags are left out. */
export function toFile(project: string, state: ServerState): FlagsFile {
  const audiences: Record<string, FileAudience> = {};
  for (const a of [...state.audiences].sort((x, y) => x.key.localeCompare(y.key))) {
    audiences[a.key] = {
      name: a.name, ...(a.description ? { description: a.description } : {}), ...(a.conditions?.length ? { conditions: a.conditions } : {}),
      ...(a.members?.length ? { members: a.members, ...(a.memberAttribute !== 'targetingKey' ? { memberAttribute: a.memberAttribute } : {}) } : {}),
    };
  }
  const flags: Record<string, FileFlag> = {};
  for (const f of [...state.flags].sort((x, y) => x.key.localeCompare(y.key))) {
    if (f.archivedAt) continue;
    const environments: Record<string, FileFlagEnvironment> = {};
    for (const env of state.environments) {
      const e = f.environments?.[env.key];
      if (e) environments[env.key] = { enabled: e.enabled, rules: e.rules, ...(e.prerequisites?.length ? { prerequisites: e.prerequisites } : {}) };
    }
    flags[f.key] = {
      name: f.name, kind: f.kind, ...(f.description ? { description: f.description } : {}), owner: f.owner,
      ...(f.purpose ? { purpose: f.purpose } : {}), lifecycle: f.lifecycle,
      ...(f.removeBy ? { removeBy: f.removeBy } : {}), ...(f.link ? { link: f.link } : {}),
      ...(f.browser === false ? { browser: false } : {}), ...(f.schema ? { schema: f.schema } : {}),
      values: f.values, offValue: f.offValue, defaultValue: f.defaultValue, matchValue: f.matchValue, environments,
    };
  }
  return { project, audiences, flags };
}

/** Problems that make a file unusable, in words. Empty when it is fine. */
export function checkFile(file: unknown): string[] {
  const problems: string[] = [];
  if (!file || typeof file !== 'object' || Array.isArray(file)) return ['The file must hold a project, and optionally audiences and flags.'];
  const f = file as FlagsFile;
  if (typeof f.project !== 'string' || !f.project) problems.push('The file must name its project, for example "project: shop".');
  for (const [key, flag] of Object.entries(f.flags ?? {})) {
    if (!flag || typeof flag !== 'object') { problems.push(`Flag ${key} is empty.`); continue; }
    for (const field of ['name', 'kind', 'owner'] as const) if (!flag[field]) problems.push(`Flag ${key} has no ${field}.`);
    if (!flag.purpose && !flag.lifecycle) problems.push(`Flag ${key} needs a purpose (launch, test, migration, off-switch, access or setting).`);
    if (flag.browser !== undefined && typeof flag.browser !== 'boolean') problems.push(`Flag ${key}: browser must be true or false.`);
    if (flag.schema !== undefined && (!flag.schema || typeof flag.schema !== 'object' || Array.isArray(flag.schema))) problems.push(`Flag ${key}: schema must be an object.`);
    for (const [env, e] of Object.entries(flag.environments ?? {})) {
      if (!e || typeof e.enabled !== 'boolean' || !Array.isArray(e.rules)) problems.push(`Flag ${key} in ${env} needs "enabled" (true or false) and a list of "rules".`);
      else if (e.prerequisites !== undefined && (!Array.isArray(e.prerequisites) || e.prerequisites.some((p) => !p || typeof p.flag !== 'string' || !Array.isArray(p.values)))) {
        problems.push(`Flag ${key} in ${env}: each prerequisite needs a "flag" and a list of "values".`);
      }
    }
  }
  for (const [key, a] of Object.entries(f.audiences ?? {})) {
    if (!a?.name || !(a.conditions?.length || a.members?.length)) problems.push(`Audience ${key} needs a name, and conditions or members.`);
  }
  return problems;
}

/**
 * What applying the file would change, in the order it has to happen. Nothing is ever deleted:
 * flags and audiences that are on the server and not in the file are noted and left alone.
 */
export function plan(file: FlagsFile, state: ServerState): Plan {
  const changes: Change[] = [];
  const notes: string[] = [];
  const envs = new Map(state.environments.map((e) => [e.key, e]));
  const liveNames = state.environments.filter((e) => e.live).map((e) => e.name);

  const currentAudiences = new Map(state.audiences.map((a) => [a.key, a]));
  for (const [key, want] of Object.entries(file.audiences ?? {})) {
    const have = currentAudiences.get(key);
    const body = { name: want.name, description: want.description ?? '', conditions: want.conditions ?? [], members: (want.members ?? []).map(String), memberAttribute: want.memberAttribute ?? 'targetingKey' };
    if (!have) {
      changes.push({ text: `Create the audience ${key}`, live: false, method: 'POST', path: '/audiences', body: { key, ...body } });
    } else if (!same(body, { name: have.name, description: have.description ?? '', conditions: have.conditions, members: have.members ?? [], memberAttribute: have.memberAttribute ?? 'targetingKey' })) {
      const usedLive = state.flags.some((f) => !f.archivedAt && state.environments.some((e) => e.live && f.environments?.[e.key]?.rules?.some((r: any) => r.audiences?.includes(key))));
      changes.push({ text: `Change the audience ${key}${usedLive ? `, which rules in ${liveNames.join(' and ')} use` : ''}`, live: false, method: 'PUT', path: `/audiences/${key}`, body });
    }
  }
  for (const key of currentAudiences.keys()) if (!file.audiences?.[key]) notes.push(`The audience ${key} is on the server and not in the file. It is left alone.`);

  const currentFlags = new Map(state.flags.map((f) => [f.key, f]));
  for (const [key, want] of Object.entries(file.flags ?? {})) {
    const have = currentFlags.get(key);
    const definition: Record<string, Json> = {};
    for (const field of FLAG_FIELDS) if (want[field] !== undefined) definition[field] = want[field] as Json;
    if (have?.archivedAt) {
      notes.push(`The flag ${key} is archived on the server. Restore it there before changing it from the file.`);
      continue;
    }
    if (!have) {
      changes.push({ text: `Create the flag ${key} (${want.name})`, live: false, method: 'POST', path: '/flags', body: { key, kind: want.kind, ...definition } });
    } else {
      if (have.kind !== want.kind) {
        notes.push(`The flag ${key} is a ${have.kind} flag on the server and a ${want.kind} flag in the file. The kind of a flag cannot change, so it is left alone.`);
        continue;
      }
      const differs = Object.keys(definition).filter((field) => !same(definition[field], have[field] ?? (field === 'removeBy' ? null : field === 'browser' ? true : '')));
      // A new purpose brings its own lifecycle on the server, so the file's lifecycle goes along to keep them as written.
      if (differs.includes('purpose') && definition.lifecycle !== undefined && !differs.includes('lifecycle')) differs.push('lifecycle');
      if (differs.length > 0) {
        changes.push({ text: `Change ${differs.join(', ')} of the flag ${key}`, live: false, method: 'PATCH', path: `/flags/${key}`, body: Object.fromEntries(differs.map((d) => [d, definition[d]!])) });
      }
    }
    for (const [envKey, wantEnv] of Object.entries(want.environments ?? {})) {
      const env = envs.get(envKey);
      if (!env) {
        notes.push(`The flag ${key} has rules for "${envKey}", which is not an environment of this project. They are skipped.`);
        continue;
      }
      const haveEnv = have?.environments?.[envKey] ?? { enabled: false, rules: [] };
      const body: Record<string, Json> = {};
      const parts: string[] = [];
      if (haveEnv.enabled !== wantEnv.enabled) {
        body.enabled = wantEnv.enabled;
        parts.push(`switch it ${wantEnv.enabled ? 'on' : 'off'}`);
      }
      // A rule written by hand may have no id. The server gives it one, which is not a difference.
      const haveRules = (haveEnv.rules as Array<Record<string, Json>>).map((rule, i) => {
        const wanted = wantEnv.rules[i];
        if (wanted && typeof wanted === 'object' && !Array.isArray(wanted) && wanted.id === undefined) return { ...rule, id: undefined };
        return rule;
      });
      if (!same(haveRules, wantEnv.rules)) {
        body.rules = wantEnv.rules;
        parts.push(`replace its ${haveEnv.rules.length} ${haveEnv.rules.length === 1 ? 'rule' : 'rules'} with ${wantEnv.rules.length}`);
      }
      const havePrerequisites = haveEnv.prerequisites ?? [];
      const wantPrerequisites = wantEnv.prerequisites ?? [];
      if (!same(havePrerequisites as unknown as Json, wantPrerequisites as unknown as Json)) {
        body.prerequisites = wantPrerequisites as unknown as Json;
        parts.push(wantPrerequisites.length === 0 ? 'drop its prerequisites' : `make it need ${wantPrerequisites.map((p) => `${p.flag} (${p.values.join(' or ')})`).join(' and ')}`);
      }
      if (parts.length > 0) {
        changes.push({ text: `${key} in ${env.name}${env.live ? ' (live)' : ''}: ${parts.join(' and ')}`, live: env.live, method: 'PUT', path: `/flags/${key}/environments/${envKey}`, body });
      }
    }
  }
  for (const f of state.flags) if (!f.archivedAt && !file.flags?.[f.key]) notes.push(`The flag ${f.key} is on the server and not in the file. It is left alone.`);

  // Every flag exists before any environment's rules or prerequisites name it.
  const inEnvironment = (c: Change) => c.path.includes('/environments/');
  return { changes: [...changes.filter((c) => !inEnvironment(c)), ...changes.filter(inEnvironment)], notes };
}
