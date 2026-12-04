import { parse, type ParserPlugin } from '@babel/parser';

/**
 * Removes a finished flag from JavaScript and TypeScript code.
 *
 * Every place the code asks for the flag (`getBooleanValue('key', …)` and the other OpenFeature
 * readers) becomes the value the flag settled on, and what that makes dead is removed:
 * `if (true) { a } else { b }` becomes `a`, `cond ? x : y` becomes one side, a `const` that only
 * held the flag is folded into its uses, and `{false && <Old />}` disappears from JSX.
 *
 * The code is changed as text, one small span at a time, so formatting and comments elsewhere stay
 * exactly as they were. Anything it is not sure about is left alone and reported as a leftover for
 * a person, and a file whose result would not parse is never changed.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface CleanOptions {
  /** The flag's key, as the code asks for it. */
  key: string;
  /** The value every user gets now, which the code keeps. */
  value: JsonValue;
}

export interface Leftover {
  line: number;
  text: string;
  why: string;
}

export interface CleanResult {
  code: string;
  changed: boolean;
  /** Places that asked for the flag and now use the value. */
  replaced: number;
  /** Mentions of the flag that are still in the file and need a person. */
  leftovers: Leftover[];
}

/** Files this can change. Other files are only searched for leftovers. */
export const CLEANABLE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const VALUE_READERS: Record<string, 'boolean' | 'string' | 'number' | 'object'> = {
  getBooleanValue: 'boolean', getStringValue: 'string', getNumberValue: 'number', getObjectValue: 'object',
  useBooleanFlagValue: 'boolean', useStringFlagValue: 'string', useNumberFlagValue: 'number', useObjectFlagValue: 'object',
};

const MAX_ROUNDS = 25;

/** Tests often check both values on purpose, so they are left to a person. */
export function isTestFile(path: string): boolean {
  return /(^|[\\/])(__tests__|__mocks__|tests?|spec|e2e|cypress)[\\/]/i.test(path) || /\.(test|spec|e2e|stories)\.[cm]?[jt]sx?$/i.test(path);
}

// A loosely typed Babel node. Only `type`, `start` and `end` are relied on everywhere.
interface N {
  type: string;
  start: number;
  end: number;
  extra?: { parenthesized?: boolean; parenStart?: number };
  [field: string]: unknown;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

const SKIP_FIELDS = new Set(['loc', 'start', 'end', 'extra', 'leadingComments', 'trailingComments', 'innerComments', 'comments', 'tokens', 'range']);

const isNode = (v: unknown): v is N => typeof v === 'object' && v !== null && typeof (v as N).type === 'string' && typeof (v as N).start === 'number';

function children(node: N): Array<{ field: string; child: N }> {
  const out: Array<{ field: string; child: N }> = [];
  for (const field of Object.keys(node)) {
    if (SKIP_FIELDS.has(field)) continue;
    const value = node[field];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) out.push({ field, child: item });
    } else if (isNode(value)) {
      out.push({ field, child: value });
    }
  }
  return out;
}

/** Visits every node with its ancestors. Returning false from `visit` skips the node's children. */
function walk(root: N, visit: (node: N, parents: N[], field: string) => boolean | void): void {
  const parents: N[] = [];
  const go = (node: N, field: string) => {
    if (visit(node, parents, field) === false) return;
    parents.push(node);
    for (const c of children(node)) go(c.child, c.field);
    parents.pop();
  };
  go(root, '');
}

function pluginsFor(filename: string): ParserPlugin[] {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.tsx')) return ['typescript', 'jsx', 'decorators-legacy'];
  if (/\.[mc]?ts$/.test(lower)) return ['typescript', 'decorators-legacy'];
  return ['jsx', 'decorators-legacy'];
}

function parseCode(code: string, filename: string): N {
  return parse(code, {
    sourceType: 'unambiguous',
    plugins: pluginsFor(filename),
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
    allowUndeclaredExports: true,
    errorRecovery: false,
    attachComment: false,
  }) as unknown as N;
}

const stringLiteral = (node: N | undefined): string | undefined => {
  if (!node) return undefined;
  if (node.type === 'StringLiteral') return node.value as string;
  if (node.type === 'TemplateLiteral' && (node.expressions as N[]).length === 0) return ((node.quasis as N[])[0]!.value as { cooked: string }).cooked;
  return undefined;
};

const calleeName = (call: N): string | undefined => {
  const callee = call.callee as N;
  if (callee.type === 'Identifier') return callee.name as string;
  if ((callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') && !callee.computed && (callee.property as N).type === 'Identifier') {
    return (callee.property as N).name as string;
  }
  return undefined;
};

/** The flag's value written as code, or undefined when it does not suit the reader. */
function literal(value: JsonValue, reader: 'boolean' | 'string' | 'number' | 'object', quote: string): string | undefined {
  if (reader === 'boolean') return typeof value === 'boolean' ? String(value) : undefined;
  if (reader === 'number') return typeof value === 'number' && Number.isFinite(value) ? (value < 0 ? `(${value})` : String(value)) : undefined;
  if (reader === 'string') return typeof value === 'string' ? quoteString(value, quote) : undefined;
  if (value !== null && typeof value === 'object') return `(${JSON.stringify(value)})`;
  return typeof value === 'number' && value < 0 ? `(${value})` : JSON.stringify(value);
}

function quoteString(value: string, quote: string): string {
  if (quote !== "'") return JSON.stringify(value);
  return `'${JSON.stringify(value).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
}

/** Where a line starts, and the whitespace that indents it. */
function lineOf(code: string, pos: number): { start: number; indent: string; firstOnLine: boolean } {
  const start = code.lastIndexOf('\n', pos - 1) + 1;
  const before = code.slice(start, pos);
  const indent = /^[ \t]*/.exec(before)![0];
  return { start, indent, firstOnLine: indent.length === before.length };
}

/** The span to delete for a whole statement: its line too when nothing else is on it. */
function removal(code: string, node: N): Edit {
  const { start: lineStart, firstOnLine } = lineOf(code, node.start);
  let end = node.end;
  while (end < code.length && (code[end] === ' ' || code[end] === '\t')) end += 1;
  const lineEnds = end >= code.length || code[end] === '\n' || (code[end] === '\r' && code[end + 1] === '\n');
  if (firstOnLine && lineEnds) {
    if (code[end] === '\r') end += 1;
    if (code[end] === '\n') end += 1;
    return { start: lineStart, end, text: '' };
  }
  return { start: node.start, end, text: '' };
}

/** The text of an expression, with the parentheses it had in the source. */
function exprText(code: string, node: N): string {
  const text = code.slice(node.start, node.end);
  return node.extra?.parenthesized ? `(${text})` : text;
}

const STATEMENT_LISTS: Record<string, string> = { Program: 'body', BlockStatement: 'body', StaticBlock: 'body', SwitchCase: 'consequent', TSModuleBlock: 'body' };
const inStatementList = (parent: N | undefined, field: string) => parent !== undefined && STATEMENT_LISTS[parent.type] === field;

/** Names declared directly in a block (not in nested functions or blocks). */
function blockDeclarations(block: N): string[] {
  const names: string[] = [];
  for (const stmt of block.body as N[]) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations as N[]) collectPatternNames(d.id as N, names);
    } else if ((stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id) {
      names.push((stmt.id as N).name as string);
    } else if (stmt.type === 'TSEnumDeclaration' || stmt.type === 'TSInterfaceDeclaration' || stmt.type === 'TSTypeAliasDeclaration') {
      names.push((stmt.id as N).name as string);
    }
  }
  return names;
}

function collectPatternNames(pattern: N, into: string[]): void {
  switch (pattern.type) {
    case 'Identifier': into.push(pattern.name as string); break;
    case 'ObjectPattern': for (const p of pattern.properties as N[]) collectPatternNames(p.type === 'RestElement' ? (p.argument as N) : (p.value as N), into); break;
    case 'ArrayPattern': for (const e of pattern.elements as Array<N | null>) if (e) collectPatternNames(e, into); break;
    case 'AssignmentPattern': collectPatternNames(pattern.left as N, into); break;
    case 'RestElement': collectPatternNames(pattern.argument as N, into); break;
    default: break;
  }
}

/** True when `name` is used anywhere in the file outside [from, to). */
function usedOutside(ast: N, name: string, from: number, to: number): boolean {
  let found = false;
  walk(ast, (node) => {
    if (found) return false;
    if ((node.type === 'Identifier' || node.type === 'JSXIdentifier') && node.name === name && (node.start < from || node.start >= to)) found = true;
    return undefined;
  });
  return found;
}

/** The statements inside a block, moved out one level to `indent`. Undefined when that is not safe. */
function unwrapBlock(code: string, ast: N, block: N, indent: string): string | undefined {
  const body = block.body as N[];
  if (body.length === 0) return '';
  const declared = blockDeclarations(block);
  if (declared.some((name) => usedOutside(ast, name, block.start, block.end))) return undefined;
  if ((block.directives as N[] | undefined)?.length) return undefined;
  let inner = code.slice(block.start + 1, block.end - 1);
  inner = inner.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
  const lines = inner.split('\n');
  const common = lines.filter((l) => l.trim() !== '').map((l) => /^[ \t]*/.exec(l)![0]).reduce<string | undefined>((a, b) => {
    if (a === undefined) return b;
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    return a.slice(0, i);
  }, undefined) ?? '';
  const moved = lines.map((l) => (l.trim() === '' ? l.trimEnd() : indent + l.slice(common.length)));
  return moved.join('\n').slice(indent.length);
}

/** Is this expression's value only ever used as true or false? */
function inTestPosition(node: N, parents: N[]): boolean {
  const parent = parents[parents.length - 1];
  if (!parent) return false;
  if ((parent.type === 'IfStatement' || parent.type === 'WhileStatement' || parent.type === 'DoWhileStatement' || parent.type === 'ConditionalExpression' || parent.type === 'ForStatement') && parent.test === node) return true;
  if (parent.type === 'UnaryExpression' && parent.operator === '!') return true;
  if (parent.type === 'LogicalExpression' && (parent.operator === '&&' || parent.operator === '||')) return inTestPosition(parent, parents.slice(0, -1));
  return false;
}

/** An expression with no side effects, safe to drop: a name, a property path or a literal. */
function pure(node: N): boolean {
  if (['Identifier', 'StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NullLiteral', 'ThisExpression'].includes(node.type)) return true;
  if ((node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') && !node.computed) return pure(node.object as N);
  return false;
}

const LITERALS = new Set(['StringLiteral', 'NumericLiteral', 'BooleanLiteral', 'NullLiteral']);
const literalValue = (node: N): unknown => (node.type === 'NullLiteral' ? null : node.value);

/** Does this statement always leave the surrounding block (its last statement returns or throws)? */
function exits(stmt: N): boolean {
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') return true;
  if (stmt.type === 'BlockStatement') {
    const body = stmt.body as N[];
    return body.length > 0 && exits(body[body.length - 1]!);
  }
  return false;
}

/** Hoisted or type-only statements stay even after a return. */
const keepsAfterExit = (stmt: N) => stmt.type === 'FunctionDeclaration' || stmt.type.startsWith('TS') || stmt.type === 'EmptyStatement'
  || (stmt.type === 'VariableDeclaration' && stmt.kind === 'var') || stmt.type === 'ClassDeclaration' || stmt.type.startsWith('Export') || stmt.type.startsWith('Import');

/** The end of the statements after `node` that can never run, or undefined when there are none or one must stay. */
function deadAfter(list: N, field: string, node: N): number | undefined {
  const siblings = list[field] as N[];
  const after = siblings.slice(siblings.indexOf(node) + 1);
  if (after.length === 0 || after.some(keepsAfterExit)) return undefined;
  return after[after.length - 1]!.end;
}

/** One pass of folding what the flag's value made constant. */
function simplify(code: string, ast: N): Edit[] {
  const edits: Edit[] = [];
  walk(ast, (node, parents, field) => {
    const parent = parents[parents.length - 1];
    const replace = (text: string) => { edits.push({ start: node.start, end: node.end, text }); return false; };

    if (node.type === 'UnaryExpression' && node.operator === '!' && (node.argument as N).type === 'BooleanLiteral') {
      return replace(String(!(node.argument as N).value));
    }

    if (node.type === 'BinaryExpression' && LITERALS.has((node.left as N).type) && LITERALS.has((node.right as N).type)) {
      const a = literalValue(node.left as N);
      const b = literalValue(node.right as N);
      const op = node.operator as string;
      let result: boolean | undefined;
      if (op === '===' || op === '==') result = a === b;
      else if (op === '!==' || op === '!=') result = a !== b;
      else if (typeof a === 'number' && typeof b === 'number') {
        result = op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : op === '>=' ? a >= b : undefined;
      }
      if (result !== undefined) return replace(String(result));
    }

    if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||')) {
      const left = node.left as N;
      const right = node.right as N;
      const and = node.operator === '&&';
      if (left.type === 'BooleanLiteral') {
        // true && x → x, false && x → false, true || x → true, false || x → x
        return replace(left.value === and ? exprText(code, right) : String(left.value));
      }
      if (right.type === 'BooleanLiteral' && inTestPosition(node, parents)) {
        // In a condition: x && true → x, x || false → x; x && false → false and x || true → true when x does nothing.
        if (right.value === and) return replace(exprText(code, left));
        if (pure(left)) return replace(String(right.value));
      }
    }

    if (node.type === 'ConditionalExpression' && (node.test as N).type === 'BooleanLiteral') {
      return replace(exprText(code, ((node.test as N).value ? node.consequent : node.alternate) as N));
    }

    if (node.type === 'IfStatement' && (node.test as N).type === 'BooleanLiteral') {
      const kept = ((node.test as N).value ? node.consequent : node.alternate) as N | null;
      const elseIf = parent?.type === 'IfStatement' && field === 'alternate';
      if (!kept) {
        if (elseIf) { edits.push({ start: (parent.consequent as N).end, end: node.end, text: '' }); return false; }
        if (inStatementList(parent, field)) { edits.push(removal(code, node)); return false; }
        return replace('{}');
      }
      let text = code.slice(kept.start, kept.end);
      if (kept.type === 'BlockStatement' && inStatementList(parent, field)) {
        const { indent, firstOnLine } = lineOf(code, node.start);
        const unwrapped = firstOnLine ? unwrapBlock(code, ast, kept, indent) : undefined;
        if (unwrapped === '') { edits.push(removal(code, node)); return false; }
        if (unwrapped !== undefined) text = unwrapped;
      }
      // What came after `if (flag) { return a; }` can no longer run: `return a;` is all that is left.
      const end = inStatementList(parent, field) && exits(kept) ? deadAfter(parent!, field, node) : undefined;
      edits.push({ start: node.start, end: end ?? node.end, text });
      return false;
    }

    if (node.type === 'JSXExpressionContainer' && (parent?.type === 'JSXElement' || parent?.type === 'JSXFragment') && field === 'children') {
      const expr = node.expression as N;
      if (expr.type === 'BooleanLiteral' || expr.type === 'NullLiteral') {
        const { start, end } = removal(code, node);
        edits.push({ start, end, text: '' });
        return false;
      }
      if ((expr.type === 'JSXElement' || expr.type === 'JSXFragment') && !expr.extra?.parenthesized) return replace(code.slice(expr.start, expr.end));
    }
    return undefined;
  });
  return edits;
}

function applyEdits(code: string, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const kept: Edit[] = [];
  for (const e of sorted) {
    const last = kept[kept.length - 1];
    if (last && e.start < last.end) continue; // overlapping: the outer change already covers it
    kept.push(e);
  }
  let out = '';
  let at = 0;
  for (const e of kept) {
    out += code.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + code.slice(at);
}

/** Is an identifier at this place a binding (or a type-level name), not a read of a variable? */
function bindingPosition(parent: N, field: string, grandparent: N | undefined): boolean {
  switch (parent.type) {
    case 'VariableDeclarator': return field === 'id';
    case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': case 'ObjectMethod': case 'ClassMethod': case 'ClassPrivateMethod':
      return field === 'id' || field === 'params';
    case 'ClassDeclaration': case 'ClassExpression': return field === 'id';
    case 'CatchClause': return field === 'param';
    case 'LabeledStatement': case 'BreakStatement': case 'ContinueStatement': return field === 'label';
    case 'AssignmentExpression': return field === 'left';
    case 'UpdateExpression': return true;
    case 'ArrayPattern': case 'RestElement': return true;
    case 'AssignmentPattern': return field === 'left';
    case 'ObjectProperty': return grandparent?.type === 'ObjectPattern' && field === 'value';
    case 'ImportSpecifier': case 'ImportDefaultSpecifier': case 'ImportNamespaceSpecifier': case 'ExportSpecifier': case 'ExportNamespaceSpecifier': case 'ExportDefaultSpecifier':
      return true;
    case 'TSTypeQuery': case 'TSQualifiedName': case 'TSEnumDeclaration': case 'TSModuleDeclaration': case 'TSParameterProperty':
    case 'TSImportEqualsDeclaration': case 'TSTypeReference': case 'TSExpressionWithTypeArguments': case 'TSInterfaceDeclaration': case 'TSTypeAliasDeclaration':
    case 'TSEnumMember': case 'TSDeclareFunction':
      return true;
    default: return false;
  }
}

/**
 * Where a `const` that only held the flag's value is used, as edits that put the value there.
 * Undefined when the name is bound or used in any way this cannot follow.
 */
function inlineConst(ast: N, declaration: N, declarator: N, valueText: string, scope: N): Edit[] | undefined {
  const name = (declarator.id as N).name as string;
  const edits: Edit[] = [];
  let unsafe = false;
  walk(ast, (node, parents, field) => {
    if (unsafe) return false;
    if (node === declaration) return false;
    if (node.type !== 'Identifier' || node.name !== name) return undefined;
    const parent = parents[parents.length - 1]!;
    // Property names and member names are not uses of the variable.
    if ((parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') && field === 'property' && !parent.computed) return undefined;
    if ((parent.type === 'ObjectProperty' || parent.type === 'ClassProperty' || parent.type === 'ObjectMethod' || parent.type === 'ClassMethod' || parent.type === 'TSPropertySignature') && field === 'key' && !parent.computed && !parent.shorthand) return undefined;
    if (node.start < scope.start || node.end > scope.end) { unsafe = true; return false; }
    if (parent.type === 'ObjectProperty' && parent.shorthand) {
      if (parents[parents.length - 2]?.type === 'ObjectPattern') { unsafe = true; return false; }
      if (field === 'key') edits.push({ start: parent.start, end: parent.end, text: `${name}: ${valueText}` });
      return undefined;
    }
    if (bindingPosition(parent, field, parents[parents.length - 2])) { unsafe = true; return false; }
    edits.push({ start: node.start, end: node.end, text: valueText });
    return undefined;
  });
  return unsafe ? undefined : edits;
}

interface Skipped { name: string; why: string }

const NOT_A_READ = 'The key is mentioned here, but not read as a flag; check it by hand';

/** Why a line that still mentions the flag was left alone. */
function leftoverReason(text: string, skipped: Skipped[]): string {
  return skipped.find((s) => s.name && text.includes(`${s.name}(`))?.why ?? skipped.find((s) => !s.name)?.why ?? NOT_A_READ;
}

/** Replaces each read of the flag with its value. */
function replaceReads(code: string, ast: N, options: CleanOptions): { edits: Edit[]; replaced: number; skipped: Skipped[] } {
  const edits: Edit[] = [];
  const skipped: Skipped[] = [];
  let replaced = 0;
  walk(ast, (node, parents) => {
    if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return undefined;
    const first = (node.arguments as N[])[0];
    if (stringLiteral(first) !== options.key) return undefined;
    const name = calleeName(node);
    const reader = name ? VALUE_READERS[name] : undefined;
    if (!reader) {
      skipped.push({ name: name ?? '', why: name ? `${name}() is not a plain value read; change it by hand` : 'not a plain value read; change it by hand' });
      return false;
    }
    const quote = first!.type === 'StringLiteral' ? code[first!.start]! : "'";
    const text = literal(options.value, reader, quote);
    if (text === undefined) {
      skipped.push({ name: name!, why: `${name}() expects a ${reader}, and the value kept is ${JSON.stringify(options.value)}` });
      return false;
    }
    let target = node;
    let up = parents.length - 1;
    while (parents[up]?.type === 'AwaitExpression' && (parents[up]!.argument as N) === target) { target = parents[up]!; up -= 1; }
    replaced += 1;

    // `const x = await flags.getBooleanValue(…)`: fold x into its uses and drop the line.
    const declarator = parents[up];
    const declaration = parents[up - 1];
    const holder = parents[up - 2];
    if (declarator?.type === 'VariableDeclarator' && declarator.init === target && (declarator.id as N).type === 'Identifier' && !(declarator.id as N).typeAnnotation
      && declaration?.type === 'VariableDeclaration' && declaration.kind === 'const' && (declaration.declarations as N[]).length === 1
      && holder && STATEMENT_LISTS[holder.type] && typeof options.value !== 'object') {
      const inlined = inlineConst(ast, declaration, declarator, text, holder);
      if (inlined) {
        edits.push(removal(code, declaration), ...inlined);
        return false;
      }
    }
    edits.push({ start: target.start, end: target.end, text });
    return false;
  });
  return { edits, replaced, skipped };
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Lines that still mention the flag's key in quotes. */
export function mentions(code: string, key: string): Array<{ line: number; text: string }> {
  const quoted = new RegExp(`(['"\`])${escapeRegExp(key)}\\1`);
  const out: Array<{ line: number; text: string }> = [];
  code.split('\n').forEach((text, i) => { if (quoted.test(text)) out.push({ line: i + 1, text: text.trim().slice(0, 200) }); });
  return out;
}

/** Removes the flag from one file's code. The file name decides the language. */
export function cleanSource(code: string, filename: string, options: CleanOptions): CleanResult {
  const unchanged = (why: string): CleanResult => ({
    code, changed: false, replaced: 0, leftovers: mentions(code, options.key).map((m) => ({ ...m, why })),
  });
  if (!code.includes(options.key)) return { code, changed: false, replaced: 0, leftovers: [] };
  if (!CLEANABLE_EXTENSIONS.some((ext) => filename.toLowerCase().endsWith(ext))) return unchanged('Flagdock only changes JavaScript and TypeScript files; change this by hand');
  if (isTestFile(filename)) return unchanged('A test that names the flag: remove or update the test for the value that is gone');

  let ast: N;
  try {
    ast = parseCode(code, filename);
  } catch {
    return unchanged('This file could not be read as JavaScript or TypeScript; change it by hand');
  }
  const first = replaceReads(code, ast, options);
  if (first.edits.length === 0) {
    return { code, changed: false, replaced: 0, leftovers: mentions(code, options.key).map((m) => ({ ...m, why: leftoverReason(m.text, first.skipped) })) };
  }

  let next = applyEdits(code, first.edits);
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const tree = parseCode(next, filename);
      const edits = simplify(next, tree);
      if (edits.length === 0) break;
      next = applyEdits(next, edits);
    }
    parseCode(next, filename);
  } catch {
    // Never hand back code that does not parse.
    return unchanged('Flagdock could not change this file safely; change it by hand');
  }

  const leftovers = mentions(next, options.key).map((m) => ({ ...m, why: leftoverReason(m.text, first.skipped) }));
  return { code: next, changed: next !== code, replaced: first.replaced, leftovers };
}
