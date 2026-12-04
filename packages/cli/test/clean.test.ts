import { describe, expect, it } from 'vitest';
import { cleanSource, mentions, type JsonValue } from '../src/clean.js';

const clean = (code: string, value: JsonValue = true, file = 'app.ts', key = 'new-checkout') => cleanSource(code, file, { key, value });
const out = (code: string, value: JsonValue = true, file = 'app.ts', key = 'new-checkout') => clean(code, value, file, key).code;

describe('cleanSource: if statements', () => {
  const code = `async function pay(user) {
  if (await flags.getBooleanValue('new-checkout', false, { targetingKey: user.id })) {
    // the new way
    await newCheckout(user);
  } else {
    await oldCheckout(user);
  }
  done();
}
`;

  it('keeps the branch for the value and moves it out of the block', () => {
    expect(out(code, true)).toBe(`async function pay(user) {
  // the new way
  await newCheckout(user);
  done();
}
`);
  });

  it('keeps the else branch when the value is false', () => {
    expect(out(code, false)).toBe(`async function pay(user) {
  await oldCheckout(user);
  done();
}
`);
  });

  it('removes the whole if when nothing is left', () => {
    expect(out(`if (!client.getBooleanValue('new-checkout', false)) {\n  legacy();\n}\nnext();\n`)).toBe('next();\n');
  });

  it('removes an else-if arm that can no longer run', () => {
    expect(out(`if (a) {\n  one();\n} else if (flags.getBooleanValue('new-checkout', false)) {\n  two();\n}\n`, false)).toBe('if (a) {\n  one();\n}\n');
  });

  it('turns an else-if arm that always runs into a plain else', () => {
    expect(out(`if (a) {\n  one();\n} else if (flags.getBooleanValue('new-checkout', false)) {\n  two();\n} else {\n  three();\n}\n`)).toBe('if (a) {\n  one();\n} else {\n  two();\n}\n');
  });

  it('keeps an if without braces', () => {
    expect(out(`if (flags.getBooleanValue('new-checkout', false)) run();\nelse skip();\n`)).toBe('run();\n');
  });

  it('drops the code after a return that now always happens', () => {
    expect(out(`function pick() {
  if (flags.getBooleanValue('new-checkout', false)) {
    return 'new';
  }
  // old path
  log('old');
  return 'old';
}
`)).toBe(`function pick() {
  return 'new';
}
`);
  });

  it('keeps hoisted functions that follow a return', () => {
    const result = out(`function pick() {\n  if (flags.getBooleanValue('new-checkout', false)) {\n    return helper();\n  }\n  return 'old';\n  function helper() { return 'new'; }\n}\n`);
    expect(result).toContain('function helper()');
    expect(result).toContain("return 'old'");
  });

  it('keeps braces when a declaration inside would clash with one outside', () => {
    const result = out(`const total = 1;\nif (flags.getBooleanValue('new-checkout', false)) {\n  const total = 2;\n  use(total);\n}\n`);
    expect(result).toBe(`const total = 1;\n{\n  const total = 2;\n  use(total);\n}\n`);
  });

  it('moves declarations out when nothing else uses the name', () => {
    expect(out(`if (flags.getBooleanValue('new-checkout', false)) {\n  const fee = 2;\n  use(fee);\n}\n`)).toBe('const fee = 2;\nuse(fee);\n');
  });

  it('works with tabs', () => {
    expect(out(`function f() {\n\tif (flags.getBooleanValue('new-checkout', false)) {\n\t\ta();\n\t\tb();\n\t}\n}\n`)).toBe('function f() {\n\ta();\n\tb();\n}\n');
  });
});

describe('cleanSource: expressions', () => {
  it('folds a ternary', () => {
    expect(out(`const fee = client.getBooleanValue('new-checkout', false) ? 0 : 5;\n`)).toBe('const fee = 0;\n');
    expect(out(`const fee = client.getBooleanValue('new-checkout', false) ? 0 : 5;\n`, false)).toBe('const fee = 5;\n');
  });

  it('simplifies && and || with the value', () => {
    expect(out(`if (user.beta && client.getBooleanValue('new-checkout', false)) go();\n`)).toBe('if (user.beta) go();\n');
    expect(out(`if (user.beta && client.getBooleanValue('new-checkout', false)) go();\n`, false)).toBe('');
    expect(out(`if (client.getBooleanValue('new-checkout', false) || user.beta) go();\n`)).toBe('go();\n');
    expect(out(`const x = client.getBooleanValue('new-checkout', false) && load();\n`)).toBe('const x = load();\n');
  });

  it('does not drop a call with side effects to simplify', () => {
    expect(out(`if (check() && client.getBooleanValue('new-checkout', false)) go();\n`, false)).toBe('if (check() && false) go();\n');
  });

  it('keeps parentheses that matter', () => {
    expect(out(`const ok = !(client.getBooleanValue('new-checkout', false) && (a || b));\n`)).toBe('const ok = !((a || b));\n');
  });

  it('uses the value outside conditions too', () => {
    expect(out(`render({ newCheckout: await client.getBooleanValue('new-checkout', false) });\n`)).toBe('render({ newCheckout: true });\n');
    expect(out(`return flags.getBooleanValue('new-checkout', false);\n`, false)).toBe('return false;\n');
  });

  it('accepts optional calls and backtick keys', () => {
    expect(out('const on = flags?.getBooleanValue(`new-checkout`, false);\nexport { on };\n')).toBe('const on = true;\nexport { on };\n');
  });
});

describe('cleanSource: string, number and object flags', () => {
  it('compares a string flag', () => {
    const code = `const theme = await client.getStringValue('new-checkout', 'blue');\nif (theme === 'green') paintGreen();\nelse paintBlue();\n`;
    expect(out(code, 'green')).toBe('paintGreen();\n');
    expect(out(code, 'blue')).toBe('paintBlue();\n');
  });

  it('keeps the quote style of the file', () => {
    expect(out(`label(client.getStringValue('new-checkout', 'a'));\n`, "it's")).toBe(`label('it\\'s');\n`);
    expect(out(`label(client.getStringValue("new-checkout", "a"));\n`, 'say "hi"')).toBe(`label("say \\"hi\\"");\n`);
  });

  it('writes numbers and negative numbers', () => {
    expect(out(`const limit = client.getNumberValue('new-checkout', 1) * 2;\n`, 10)).toBe('const limit = 10 * 2;\n');
    expect(out(`const x = -client.getNumberValue('new-checkout', 1);\n`, -3)).toBe('const x = -(-3);\n');
    expect(out(`const n = client.getNumberValue('new-checkout', 1);\nif (n > 5) big();\n`, 10)).toBe('big();\n');
  });

  it('writes an object value in parentheses and does not fold it into a const', () => {
    expect(out(`const cfg = client.getObjectValue('new-checkout', {});\nuse(cfg);\n`, { steps: 2 })).toBe('const cfg = ({"steps":2});\nuse(cfg);\n');
  });

  it('leaves a read whose type does not match the value', () => {
    const result = clean(`if (client.getBooleanValue('new-checkout', false)) go();\n`, 'green');
    expect(result.changed).toBe(false);
    expect(result.leftovers).toEqual([{ line: 1, text: "if (client.getBooleanValue('new-checkout', false)) go();", why: 'getBooleanValue() expects a boolean, and the value kept is "green"' }]);
  });
});

describe('cleanSource: constants', () => {
  it('folds a const that held the flag into its uses', () => {
    expect(out(`async function f() {
  const enabled = await client.getBooleanValue('new-checkout', false);
  if (enabled) {
    a();
  }
  return { enabled, other: enabled ? 1 : 2 };
}
`)).toBe(`async function f() {
  a();
  return { enabled: true, other: 1 };
}
`);
  });

  it('does not fold a name that is declared again somewhere', () => {
    const result = out(`const enabled = client.getBooleanValue('new-checkout', false);\nfunction g(enabled) { return enabled; }\nif (enabled) a();\n`);
    expect(result).toBe(`const enabled = true;\nfunction g(enabled) { return enabled; }\nif (enabled) a();\n`);
  });

  it('does not fold let or exported constants', () => {
    expect(out(`let on = client.getBooleanValue('new-checkout', false);\nif (on) a();\n`)).toBe(`let on = true;\nif (on) a();\n`);
    expect(out(`export const on = client.getBooleanValue('new-checkout', false);\n`)).toBe(`export const on = true;\n`);
  });

  it('ignores property names that match', () => {
    expect(out(`const on = client.getBooleanValue('new-checkout', false);\nsend({ on: on, x: obj.on });\n`)).toBe(`send({ on: true, x: obj.on });\n`);
  });
});

describe('cleanSource: React', () => {
  it('removes JSX that is never shown and unwraps what always is', () => {
    const code = `export function Cart() {
  const showNew = useBooleanFlagValue('new-checkout', false);
  return (
    <div>
      {showNew && <NewCart />}
      {!showNew && <OldCart />}
      {showNew ? <Fast /> : <Slow />}
      <Footer />
    </div>
  );
}
`;
    expect(out(code, true, 'Cart.tsx')).toBe(`export function Cart() {
  return (
    <div>
      <NewCart />
      <Fast />
      <Footer />
    </div>
  );
}
`);
    expect(out(code, false, 'Cart.jsx')).toBe(`export function Cart() {
  return (
    <div>
      <OldCart />
      <Slow />
      <Footer />
    </div>
  );
}
`);
  });
});

describe('cleanSource: what it leaves for a person', () => {
  it('reports detail reads and other mentions', () => {
    const code = `const d = client.getBooleanDetails('new-checkout', false);\nconst KEYS = ['new-checkout'];\nif (client.getBooleanValue('new-checkout', false)) go();\n`;
    const result = clean(code);
    expect(result.code).toBe(`const d = client.getBooleanDetails('new-checkout', false);\nconst KEYS = ['new-checkout'];\ngo();\n`);
    expect(result.replaced).toBe(1);
    expect(result.leftovers.map((l) => [l.line, l.why])).toEqual([
      [1, 'getBooleanDetails() is not a plain value read; change it by hand'],
      [2, 'The key is mentioned here, but not read as a flag; check it by hand'],
    ]);
  });

  it('only changes JavaScript and TypeScript', () => {
    const result = clean(`if client.get_boolean_value("new-checkout", False):\n    go()\n`, true, 'app.py');
    expect(result.changed).toBe(false);
    expect(result.leftovers[0]!.why).toMatch(/only changes JavaScript and TypeScript/);
  });

  it('leaves a file it cannot parse', () => {
    const result = clean(`if (client.getBooleanValue('new-checkout', false) {{{\n`);
    expect(result.changed).toBe(false);
    expect(result.leftovers).toHaveLength(1);
  });

  it('does nothing to files without the key', () => {
    expect(clean('const a = 1;\n')).toEqual({ code: 'const a = 1;\n', changed: false, replaced: 0, leftovers: [] });
  });

  it('does not touch other flags', () => {
    const code = `if (client.getBooleanValue('new-checkout-v2', false)) a();\nif (client.getBooleanValue('other', false)) b();\n`;
    expect(clean(code).changed).toBe(false);
  });

  it('handles TypeScript syntax', () => {
    const code = `class Shop {\n  @Inject() private flags!: Client;\n  async pay(): Promise<void> {\n    if (await this.flags.getBooleanValue<boolean>('new-checkout', false)) {\n      return this.newPay();\n    }\n    return this.oldPay() as void;\n  }\n}\n`;
    expect(out(code)).toBe(`class Shop {\n  @Inject() private flags!: Client;\n  async pay(): Promise<void> {\n    return this.newPay();\n  }\n}\n`);
  });

  it('handles CRLF line endings', () => {
    expect(out(`if (flags.getBooleanValue('new-checkout', false)) {\r\n  a();\r\n}\r\nb();\r\n`, false)).toBe('b();\r\n');
  });
});

describe('test files', () => {
  it('leaves tests to a person', () => {
    for (const file of ['src/app.test.ts', 'test/flags.ts', 'src/__tests__/a.tsx', 'Button.stories.tsx', 'e2e/run.js']) {
      const result = clean(`expect(client.getBooleanValue('new-checkout', false)).toBe(true);\n`, true, file);
      expect(result.changed, file).toBe(false);
      expect(result.leftovers[0]!.why, file).toMatch(/A test/);
    }
    expect(clean(`client.getBooleanValue('new-checkout', false);\n`, true, 'src/contest/app.ts').changed).toBe(true);
  });
});

describe('mentions', () => {
  it('finds quoted keys only', () => {
    expect(mentions(`a('x-1')\nb("x-1")\nc(\`x-1\`)\nd('x-12')\nx-1\n`, 'x-1').map((m) => m.line)).toEqual([1, 2, 3]);
  });
});
