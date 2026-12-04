import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { cleanSource, type CleanOptions, type Leftover } from './clean.js';
import { MAX_BYTES, walk } from './scan.js';

export interface FileChange {
  file: string;
  replaced: number;
  leftovers: Leftover[];
  changed: boolean;
}

export interface FolderResult {
  filesRead: number;
  files: FileChange[];
}

/** Removes the flag from every code file under `root`. Nothing is written unless `write` is true. */
export function cleanFolder(root: string, options: CleanOptions, write: boolean): FolderResult {
  const files: FileChange[] = [];
  let filesRead = 0;
  for (const path of walk(root)) {
    if (statSync(path).size > MAX_BYTES) continue;
    const code = readFileSync(path, 'utf8');
    filesRead += 1;
    if (!code.includes(options.key)) continue;
    const file = relative(root, path) || path;
    const result = cleanSource(code, path, options);
    if (!result.changed && result.leftovers.length === 0) continue;
    if (write && result.changed) writeFileSync(path, result.code);
    files.push({ file, replaced: result.replaced, leftovers: result.leftovers, changed: result.changed });
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return { filesRead, files };
}
