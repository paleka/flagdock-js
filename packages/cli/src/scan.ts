import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', 'vendor', '.next', '.venv', 'target', '__pycache__']);
const CODE = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte', '.py', '.rb', '.go', '.java', '.kt', '.swift', '.cs', '.php', '.rs', '.html', '.erb', '.twig']);
export const MAX_BYTES = 1_000_000;
// The usual ways an app asks for a flag: OpenFeature's getXValue/getXDetails, and the test helpers.
const CALL = /\b(?:get(?:Boolean|String|Number|Object)(?:Value|Details)|useFlag|use(?:Boolean|String|Number|Object)FlagValue|explain)\s*\(\s*(['"`])([a-z0-9][a-z0-9._-]*)\1/g;

export interface Use { file: string; line: number }
export interface ScanResult {
  filesRead: number;
  /** Flags on the server and where the code mentions them. */
  used: Record<string, Use[]>;
  /** Flags on the server that the code never mentions. */
  unused: string[];
  /** Keys the code asks for that the server does not have. */
  unknown: Record<string, Use[]>;
}

/** Every code file under `dir`, skipping dependencies, build output and hidden folders. */
export function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') { if (entry.isDirectory()) continue; }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(path);
    } else if (entry.isFile() && CODE.has(extname(entry.name))) {
      yield path;
    }
  }
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Reads the code under `root` and reports which of `keys` it mentions, as a quoted word. */
export function scan(root: string, keys: string[]): ScanResult {
  const used: Record<string, Use[]> = {};
  const unknown: Record<string, Use[]> = {};
  const known = new Set(keys);
  const quoted = keys.length > 0 ? new RegExp(`(['"\`])(${keys.map(escape).sort((a, b) => b.length - a.length).join('|')})\\1`, 'g') : null;
  let filesRead = 0;
  for (const path of walk(root)) {
    if (statSync(path).size > MAX_BYTES) continue;
    const text = readFileSync(path, 'utf8');
    filesRead += 1;
    const file = relative(root, path);
    text.split('\n').forEach((lineText, i) => {
      if (quoted) for (const m of lineText.matchAll(quoted)) (used[m[2]!] ??= []).push({ file, line: i + 1 });
      for (const m of lineText.matchAll(CALL)) if (!known.has(m[2]!)) (unknown[m[2]!] ??= []).push({ file, line: i + 1 });
    });
  }
  return { filesRead, used, unused: keys.filter((k) => !used[k]).sort(), unknown };
}
