/**
 * The core reads no size and no sign of a chat service except through the chat profile
 * (`src/core/profile.ts`), and the daemon names the chat profile in one place. This test reads
 * the modules under `src/` as text and holds three things:
 *
 * A. Who imports what. No module imports `src/core/render.ts`, the Slack renderer under its old
 *    names. Each name that stands for a Slack value, and each function that means Slack when a
 *    caller leaves its last argument out, is imported by the modules listed here and by no
 *    other, so no further module can take up Slack's without this list being changed.
 * B. What the code of the core and its wiring holds. No line of code there writes a sign of
 *    Slack: an entity, a mention, the shape of an id, bold between single asterisks. And none
 *    holds one of the numbers that say how much text fits into a message of Slack: a Markdown
 *    message and the code of a card, a card, a line, a piece of an answer. A line that names a
 *    time may hold such a number.
 * C. The first link. `startApp` hands Slack's chat profile to `createRuntime`. Nothing that runs
 *    can show this while Slack's is the only chat profile and the one a caller gets when it
 *    names none, so it is held as text.
 *
 * What it cannot see: a dependency that a wiring forgets to hand on, which then means Slack
 * without any import. `test/unit/profile-wiring.test.ts` holds that, link by link. A sign that
 * is put together from pieces, and bold around words that are not Korean, pass the scan of B.
 * The smaller sizes of Slack (300, 150, 40 and the like) are numbers the core has other uses
 * for, so they are not scanned. A builder that writes such a sign or reads such a size fails
 * `test/unit/profile-conformance.test.ts`.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { describe, it } from 'node:test';

import { slackProfile } from '../../src/core/profile.ts';

const ROOT = join(import.meta.dirname, '..', '..');

/** Every `.ts` file under `src/`, as a path from the root of the repository. */
function sourceFiles(directory: string = 'src'): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
    const path = posix.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) files.push(path);
  }
  return files.sort();
}

function read(file: string): string {
  return readFileSync(join(ROOT, file), 'utf8');
}

/** Whether a line is a comment and no code: its text begins one, or goes on inside one. */
function isComment(line: string): boolean {
  const text = line.trim();
  return text.startsWith('//') || text.startsWith('/*') || text.startsWith('*');
}

/** The lines of a file that count as code, each with its number. */
function codeLines(file: string): (readonly [number: number, line: string])[] {
  return read(file)
    .split('\n')
    .map((line, index) => [index + 1, line] as const)
    .filter(([, line]) => !isComment(line));
}

/** One module taking something from another: the names it takes, or all of the module. */
type Taken = { by: string; from: string; names: readonly string[]; whole: boolean };

/** `import … from '…'` and `export … from '…'`, over as many lines as the declaration has. */
const DECLARATION = /^(?:import|export)\s+(?:type\s+)?([^;'"]*?)\s*from\s*['"]([^'"]+)['"]/gm;

/** A module loaded for its effects, or while the program runs: `import '…'`, `import('…')`. */
const WHOLE_MODULE = /\bimport\s*\(?\s*['"]([^'"]+)['"]/g;

/** The path of the module a specifier names, from the root of the repository; undefined for a package. */
function resolved(by: string, specifier: string): string | undefined {
  return specifier.startsWith('.') ? posix.normalize(posix.join(dirname(by), specifier)) : undefined;
}

/** The names between the braces of a declaration, as the module they come from exports them. */
function namesOf(clause: string): string[] {
  const braces = /\{([^}]*)\}/.exec(clause);
  if (braces === null) return [];
  return (braces[1] ?? '')
    .split(',')
    .map(
      (name) =>
        name
          .trim()
          .replace(/^type\s+/, '')
          .split(/\s+as\s+/)[0] ?? '',
    )
    .filter((name) => name !== '');
}

/** Everything the modules under `src/` take from one another. */
function everythingTaken(): Taken[] {
  const taken: Taken[] = [];
  for (const by of sourceFiles()) {
    const code = codeLines(by)
      .map(([, line]) => line)
      .join('\n');
    for (const [, clause = '', specifier = ''] of code.matchAll(DECLARATION)) {
      const from = resolved(by, specifier);
      if (from === undefined) continue;
      const names = namesOf(clause);
      // A default import takes no name of the list below; a `*` takes every one.
      taken.push({ by, from, names, whole: clause.includes('*') });
    }
    for (const [, specifier = ''] of code.matchAll(WHOLE_MODULE)) {
      const from = resolved(by, specifier);
      if (from !== undefined) taken.push({ by, from, names: [], whole: true });
    }
  }
  return taken;
}

/** The Slack adapter and what belongs to it: the modules that may read a Slack value directly. */
function isSlackAdapter(file: string): boolean {
  return /^src\/adapters\/slack[^/]*\.ts$/.test(file);
}

const RENDER = 'src/core/render.ts';

/**
 * Who may import a name. `by` lists every module that does; `slack` says that the Slack adapter
 * may as well. A module that is neither fails the test, and so does a listed module that no
 * longer imports the name: the list says what is, not what was.
 */
type Rule = { name: string; from: string; by: readonly string[]; slack?: true; why: string };

const RULES: readonly Rule[] = [
  {
    name: 'slackProfile',
    from: 'src/core/profile.ts',
    by: [
      'src/app.ts',
      'src/core/answer.ts',
      'src/core/cards.ts',
      'src/core/chunk.ts',
      'src/core/instructions.ts',
      'src/core/outbox.ts',
      RENDER,
      'src/core/types.ts',
    ],
    slack: true,
    why: "the modules that keep the names Slack's values had, and the one place the daemon names its chat profile",
  },
  {
    name: 'profileOr',
    from: 'src/core/profile.ts',
    by: ['src/core/renderer.ts', 'src/runtime.ts'],
    why: "a caller that names no chat profile gets Slack's in these two places",
  },
  {
    name: 'rendererOr',
    from: 'src/core/renderer.ts',
    by: ['src/core/bridge.ts', 'src/core/present.ts', 'src/core/sessions.ts'],
    why: "a caller that names no renderer gets the renderer of Slack's chat profile in these three places",
  },
  {
    name: 'createRenderer',
    from: 'src/core/renderer.ts',
    by: [RENDER, 'src/runtime.ts'],
    why: 'a renderer is made where a chat profile is named',
  },
  ...(
    [
      ['MARKDOWN_LIMIT', 'src/core/types.ts'],
      ['CARD_LIMITS', 'src/core/types.ts'],
      ['DEFAULT_CHUNK_LIMIT', 'src/core/chunk.ts'],
      ['DEFAULT_MAX_CHUNKS', 'src/core/chunk.ts'],
      ['MENTION_ROOM', 'src/core/answer.ts'],
      ['FILE_NAME_LIMIT', 'src/core/cards.ts'],
      ['DEFAULT_OUTBOX_OPTIONS', 'src/core/outbox.ts'],
    ] as const
  ).map(
    ([name, from]): Rule => ({
      name,
      from,
      by: [],
      slack: true,
      why: "a value of Slack's chat profile under the name it had before",
    }),
  ),
  {
    name: 'neutralizeMarkdown',
    from: 'src/core/markdown-safety.ts',
    by: ['src/core/profile.ts'],
    why: "Slack's rule for Markdown is a member of Slack's chat profile",
  },
  ...(['cardProblem', 'outgoingProblem', 'fileProblem'] as const).map(
    (name): Rule => ({
      name,
      from: 'src/core/cards.ts',
      by: [],
      slack: true,
      why: "a judge that is handed no limits judges by Slack's",
    }),
  ),
  {
    name: 'safeAnswer',
    from: 'src/core/answer.ts',
    by: ['src/core/present.ts'],
    why: 'an answer that is made safe without a chat profile is made safe for Slack',
  },
  {
    name: 'agentInstructions',
    from: 'src/core/instructions.ts',
    by: ['src/adapters/launch.ts'],
    why: "instructions that are handed no rule about formatting tell Slack's",
  },
  {
    name: 'planAnswer',
    from: 'src/core/chunk.ts',
    by: ['src/core/answer.ts'],
    why: "an answer that is planned without sizes is planned with Slack's",
  },
  ...(['chunkMarkdown', 'chunkSpans'] as const).map(
    (name): Rule => ({
      name,
      from: 'src/core/chunk.ts',
      by: [],
      why: "a text that is split without a size is split at Slack's",
    }),
  ),
  {
    name: 'createOutbox',
    from: 'src/core/outbox.ts',
    by: ['src/runtime.ts'],
    why: "an outbox that is handed no pace keeps Slack's",
  },
];

/** Whether `file` may take the name of a rule. */
function allowed(rule: Rule, file: string): boolean {
  return rule.by.includes(file) || (rule.slack === true && isSlackAdapter(file));
}

describe('who imports what of the chat profile', () => {
  const taken = everythingTaken();
  const files = sourceFiles();

  it('reads the imports of every module under src/, also those that run over several lines', () => {
    assert.ok(files.length > 40, `${files.length} modules`);
    const of = (by: string, from: string): readonly string[] =>
      taken.filter((each) => each.by === by && each.from === from).flatMap((each) => each.names);
    // One declaration on one line, one over many lines, one that exports what it takes, one of types.
    assert.deepEqual([...of('src/core/cards.ts', 'src/core/profile.ts')].sort(), [
      'CardLimits',
      'ChatLimits',
      'slackProfile',
    ]);
    assert.ok(of('src/core/bridge.ts', 'src/core/types.ts').includes('SessionRecord'));
    assert.ok(of(RENDER, 'src/core/renderer.ts').includes('agentFailures'));
    assert.ok(of(RENDER, 'src/core/renderer.ts').includes('SessionView'));
    assert.ok(taken.some((each) => each.by === 'src/daemon.ts' && each.from === 'src/app.ts' && each.whole));
  });

  it('finds no module under src/ that imports the Slack renderer under its old names', () => {
    const importers = taken.filter((each) => each.from === RENDER).map((each) => each.by);
    assert.deepEqual(
      importers,
      [],
      `${RENDER} is for the tests; the bridge takes its renderer from its wiring`,
    );
  });

  for (const rule of RULES) {
    const where = rule.by.length === 0 ? 'no module' : rule.by.join(', ');
    const adapter =
      rule.slack === true ? (rule.by.length === 0 ? ' but the Slack adapter' : ' and the Slack adapter') : '';

    it(`${rule.name} is imported by ${where}${adapter}: ${rule.why}`, () => {
      const exported = new RegExp(`^export (?:const|function|type|class) ${rule.name}\\b`, 'm');
      assert.match(read(rule.from), exported, `${rule.from} exports no ${rule.name}: the rule is stale`);
      for (const file of rule.by)
        assert.ok(files.includes(file), `${file} does not exist: the rule is stale`);

      const importers = taken
        .filter((each) => each.from === rule.from && (each.whole || each.names.includes(rule.name)))
        .map((each) => each.by);
      const strangers = importers.filter((file) => !allowed(rule, file));
      assert.deepEqual(strangers, [], `${rule.name} of ${rule.from} is imported where it must not be`);
      const missing = rule.by.filter((file) => !importers.includes(file));
      assert.deepEqual(missing, [], `${rule.name} is no longer imported there: the rule is stale`);
    });
  }
});

/** The modules whose code is scanned: the core, without the two that are Slack's by their purpose, and its wiring. */
function scanned(): string[] {
  const core = sourceFiles('src/core').filter(
    (file) => file !== 'src/core/profile.ts' && file !== 'src/core/markdown-safety.ts',
  );
  return [...core, 'src/runtime.ts', 'src/app.ts', 'src/ports.ts', 'src/adapters/launch.ts'];
}

/** The signs of Slack that no code of the core writes itself. */
const SIGNS: Readonly<Record<string, RegExp>> = {
  'an entity': /&(?:amp|lt|gt);/,
  'an angle bracket in front of an at sign': /<@/,
  // The class of characters every id of Slack is written in: of a user, a channel, a workspace.
  'the shape of a Slack id': /\[A-Z0-9\]/,
  // An asterisk that is not one of two, next to what a line of a card is put together from.
  'bold between single asterisks': /(?<!\*)\*(?!\*)(?=\$\{|[가-힣])|(?<=\}|[가-힣])\*(?!\*)/,
};

/**
 * The sizes of Slack that say how much text fits, read from its chat profile: a Markdown message
 * and the code of a card (12,000), a card (16,000), a line (3,000) and a piece of an answer
 * (11,500). The one other use the core has for such a number is a time, and a line that names a
 * time is not scanned (`NAMES_A_TIME`).
 */
const SIZES: readonly number[] = [
  ...new Set([
    slackProfile.limits.markdownLength,
    slackProfile.limits.card.codeLength,
    slackProfile.limits.card.totalLength,
    slackProfile.limits.card.lineLength,
    slackProfile.answer.chunkLength,
  ]),
];

/** A number as code writes it: its digits, with or without underscores between them, and nothing of a longer number or a name around it. */
function writtenAs(size: number): RegExp {
  return new RegExp(`(?<![\\w.])${[...String(size)].join('_?')}(?!\\w)`);
}

/** The one line of the scanned modules that may hold a sign: how a mention is read, never how one is written. */
function isReadOnly(file: string, line: string): boolean {
  return file === 'src/core/router.ts' && line.startsWith('const LEADING_MENTION =');
}

/** The signs the code of a module holds, each with the number of its line. */
function signsIn(file: string): string[] {
  const found: string[] = [];
  for (const [number, line] of codeLines(file)) {
    if (isReadOnly(file, line)) continue;
    for (const [sign, pattern] of Object.entries(SIGNS)) {
      if (pattern.test(line)) found.push(`${file}:${number} holds ${sign}`);
    }
  }
  return found;
}

/** A line that names a time the way the core names one: `SETTLE_MS`, `retryMinMs`, `idleCloseSec`. */
const NAMES_A_TIME = /\w(?:_MS|Ms|_SEC|Sec)\b/;

/** The sizes of a Slack message a line of code holds as numbers; none where the line names a time. */
function sizesOn(line: string): number[] {
  return NAMES_A_TIME.test(line) ? [] : SIZES.filter((size) => writtenAs(size).test(line));
}

/** The sizes of a Slack message the code of a module holds as numbers, each with the number of its line. */
function sizesIn(file: string): string[] {
  return codeLines(file).flatMap(([number, line]) =>
    sizesOn(line).map((size) => `${file}:${number} holds ${size}`),
  );
}

describe('what the code of the core and its wiring writes', () => {
  it('scans the core, the runtime, the app, the ports and the launch', () => {
    const files = scanned();
    for (const file of ['src/core/renderer.ts', RENDER, 'src/core/present.ts', 'src/core/bridge.ts']) {
      assert.ok(files.includes(file), file);
    }
    assert.ok(!files.includes('src/core/profile.ts'));
    assert.ok(files.length > 20, `${files.length} modules`);
  });

  it("finds every sign where it is known to be: in Slack's chat profile", () => {
    const found = signsIn('src/core/profile.ts').join('\n');
    for (const sign of Object.keys(SIGNS)) assert.ok(found.includes(`holds ${sign}`), `${sign} is not found`);
  });

  it('finds the one line that reads a mention, and takes it for no writing of one', () => {
    const line = codeLines('src/core/router.ts').find(([, text]) => isReadOnly('src/core/router.ts', text));
    assert.ok(line !== undefined, 'router.ts defines LEADING_MENTION no more: the exception is stale');
    assert.match(line[1], SIGNS['an angle bracket in front of an at sign'] as RegExp);
  });

  it('finds no sign of Slack in a line of code', () => {
    const found = scanned().flatMap(signsIn);
    assert.deepEqual(found, [], 'a sign of a chat service is written by the chat profile, not by the core');
  });

  it('takes a pattern of a user, a channel and a workspace of Slack for the shape of a Slack id', () => {
    const shape = SIGNS['the shape of a Slack id'] as RegExp;
    for (const pattern of ['/^[UW][A-Z0-9]{1,39}$/', '/^[CDG][A-Z0-9]{8,}$/', '/^T[A-Z0-9]{8,}$/']) {
      assert.match(pattern, shape);
    }
    assert.doesNotMatch('/^[A-Z_][A-Z0-9_]*$/', shape, 'the name of a variable is no Slack id');
  });

  it("finds every size of a Slack message where it is known to be: in Slack's chat profile", () => {
    assert.deepEqual(
      [...SIZES].sort((one, other) => one - other),
      [3000, 11_500, 12_000, 16_000],
    );
    const found = sizesIn('src/core/profile.ts').join('\n');
    for (const size of SIZES) assert.ok(found.includes(`holds ${size}`), `${size} is not found`);
  });

  it('reads a size with or without the underscore that groups its digits, and no part of a longer number', () => {
    const [size = 0] = SIZES.filter((each) => each === slackProfile.limits.markdownLength);
    const grouped = `${String(size).slice(0, -3)}_${String(size).slice(-3)}`;
    for (const line of [`const LIMIT = ${size};`, `text.slice(0, ${grouped})`, `(${grouped} - 64)`]) {
      assert.match(line, writtenAs(size), line);
    }
    for (const line of [`retryMaxMs: 1${size},`, `wait(${grouped}_000)`, `0.${size}`, `LIMIT_${size}`]) {
      assert.doesNotMatch(line, writtenAs(size), line);
    }
  });

  it('takes a number on a line that names a time for no size of a message', () => {
    const [line = 0] = SIZES.filter((each) => each === slackProfile.limits.card.lineLength);
    const times = [
      `export const SETTLE_MS = ${line};`,
      `  retryMinMs: ${line},`,
      `const idleCloseSec = ${line};`,
    ];
    for (const code of times) assert.deepEqual(sizesOn(code), [], code);
    const sizes = [`const LINE = ${line};`, `cutLine(text, ${line})`, `const ITEMS = ${line};`];
    for (const code of sizes) assert.deepEqual(sizesOn(code), [line], code);
  });

  it('finds no size of a Slack message in a line of code', () => {
    const found = scanned().flatMap(sizesIn);
    assert.deepEqual(found, [], 'how much fits into a message is read from the chat profile');
  });
});

describe('the first link of the wiring', () => {
  it("startApp hands Slack's chat profile to createRuntime, in its one call of it", () => {
    const code = codeLines('src/app.ts')
      .map(([, line]) => line)
      .join('\n');
    const calls = [...code.matchAll(/\bcreateRuntime\(\{([\s\S]*?)\}\);/g)];
    assert.equal(calls.length, 1, 'startApp puts one runtime together');
    assert.match(calls[0]?.[1] ?? '', /^\s*profile: slackProfile,$/m);
  });

  it('no other module under src/ puts a runtime together', () => {
    const callers = sourceFiles().filter((file) =>
      codeLines(file).some(
        ([, line]) => /\bcreateRuntime\(/.test(line) && !line.startsWith('export function '),
      ),
    );
    assert.deepEqual(callers, ['src/app.ts']);
  });
});
