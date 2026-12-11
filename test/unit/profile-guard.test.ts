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
 *    time may hold such a number. And none names a direct message in a sentence for the owner:
 *    the place where a task is started is named by the chat profile, in sentences that stand in
 *    that chat profile and in no other module under `src/`.
 * C. The first link. The daemon names its chat profiles in one module, `src/chat.ts`: Slack's
 *    and Discord's, each once, as the chat profile of its chat service. `createRuntime` takes
 *    the chat services its configuration names from there, in one place, and with each its chat
 *    profile, unless its caller hands it another for the first; `startApp` hands it none. The
 *    two modules that put the daemon together, `src/app.ts` and `src/runtime.ts`, name no chat
 *    service, in code or in comment. That a runtime writes for the chat service of its
 *    configuration is shown by a runtime that runs (`test/unit/profile-wiring.test.ts`); who
 *    names what is held here as text.
 * D. Discord. Its chat profile (`src/core/profile-discord.ts`) is the one place of the core where
 *    a size, a sign or a sentence of Discord is written, beside the flavour of the neutraliser
 *    for it. No module imports that chat profile but `src/chat.ts`, where the daemon names it,
 *    and the Discord adapter, and its neutraliser is imported by its chat profile alone. The
 *    Discord adapter may import the judges of `cards.ts` as the Slack adapter does, and names
 *    the limits of Discord's chat profile in every call of one: a judge that is handed none
 *    judges by Slack's. No line of code of the core and its wiring writes a sign of Discord (a
 *    word that notifies everyone, the shape of an id, what tells a token) or one of the two
 *    sizes of a Discord message the core has no other use for, and no other module under `src/`
 *    holds a sentence of what an agent is told about Discord.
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
import { discordProfile } from '../../src/core/profile-discord.ts';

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

/** The Discord adapter and what belongs to it: the modules that may read a value of Discord's chat profile directly. */
function isDiscordAdapter(file: string): boolean {
  return /^src\/adapters\/discord[^/]*\.ts$/.test(file);
}

const RENDER = 'src/core/render.ts';
const DISCORD_PROFILE = 'src/core/profile-discord.ts';
const NEUTRALISER = 'src/core/markdown-safety.ts';

/** The judges of `src/core/cards.ts`: each judges by Slack's limits when its caller names none. */
const JUDGES = ['cardProblem', 'outgoingProblem', 'fileProblem'] as const;

/**
 * Who may import a name. `by` lists every module that does; `slack` says that the Slack adapter
 * may as well, and `discord` that the Discord adapter may. A module that is neither fails the
 * test, and so does a listed module that no longer imports the name: the list says what is, not
 * what was.
 */
type Rule = {
  name: string;
  from: string;
  by: readonly string[];
  slack?: true;
  discord?: true;
  why: string;
};

const RULES: readonly Rule[] = [
  {
    name: 'slackProfile',
    from: 'src/core/profile.ts',
    by: [
      'src/chat.ts',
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
    by: ['src/core/bridge.ts', 'src/core/renderer.ts'],
    why: "a caller that names no chat profile gets Slack's in these two places",
  },
  {
    name: 'chatOf',
    from: 'src/chat.ts',
    by: ['src/live-check.ts'],
    why: 'the first chat service of a machine, and with it its chat profile, is asked for where one chat service stands for the machine',
  },
  {
    name: 'chatsOf',
    from: 'src/chat.ts',
    by: ['src/app.ts', 'src/runtime.ts'],
    why: 'the chat services of a machine, and with them their chat profiles, are asked for where the daemon is put together',
  },
  {
    name: 'ownerOfPlace',
    from: 'src/chat.ts',
    by: ['src/runtime.ts'],
    why: 'whose a place is on a machine of several chat services is asked for where their fronts are put together',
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
  ...JUDGES.map(
    (name): Rule => ({
      name,
      from: 'src/core/cards.ts',
      by: [],
      slack: true,
      // The Discord adapter names the limits it judges by in every call: see the tests of Discord below.
      discord: true,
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
  {
    name: 'discordProfile',
    from: DISCORD_PROFILE,
    by: ['src/chat.ts'],
    discord: true,
    why: 'the one place the daemon names its chat profile',
  },
  {
    name: 'neutralizeDiscordMarkdown',
    from: NEUTRALISER,
    by: [DISCORD_PROFILE],
    why: "Discord's rule for Markdown is a member of Discord's chat profile",
  },
];

/** Whether `file` may take the name of a rule. */
function allowed(rule: Rule, file: string): boolean {
  if (rule.slack === true && isSlackAdapter(file)) return true;
  if (rule.discord === true && isDiscordAdapter(file)) return true;
  return rule.by.includes(file);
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
    const adapters = [
      rule.slack === true ? 'Slack' : undefined,
      rule.discord === true ? 'Discord' : undefined,
    ]
      .filter((service) => service !== undefined)
      .map((service) => `the ${service} adapter`)
      .join(' and ');
    const adapter = adapters === '' ? '' : `${rule.by.length === 0 ? ' but' : ' and'} ${adapters}`;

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

/** The module in which the daemon names its chat services and their chat profiles. */
const CHAT = 'src/chat.ts';

/**
 * The modules whose code is scanned: the core, without the three that are a chat service's by
 * their purpose (Slack's chat profile, Discord's, and the neutraliser with its two flavours), and
 * its wiring. The module that names the chat services is wiring as well: it names them, and
 * writes no sign and no size of either.
 */
function scanned(): string[] {
  const core = sourceFiles('src/core').filter(
    (file) => file !== 'src/core/profile.ts' && file !== NEUTRALISER && file !== DISCORD_PROFILE,
  );
  return [...core, 'src/runtime.ts', 'src/app.ts', CHAT, 'src/ports.ts', 'src/adapters/launch.ts'];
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

  /** The word for a direct message as a sentence for the owner holds it: no part of a name of the code. */
  const DIRECT_MESSAGE = /(?<!\w)DM(?!\w)/;

  it('finds no line of code that names a direct message in a sentence for the owner', () => {
    const naming = (file: string): string[] =>
      codeLines(file).flatMap(([number, line]) => (DIRECT_MESSAGE.test(line) ? [`${file}:${number}`] : []));
    assert.deepEqual(
      scanned().flatMap(naming),
      [],
      'the place where a task is started is named by the chat profile',
    );
    // The scan finds the word where it is known to be, and takes no name of the code for it.
    assert.equal(naming('src/core/profile.ts').length, 4);
    assert.doesNotMatch("export const OWNER_DM_KEY = 'owner.dm';", DIRECT_MESSAGE);
    assert.match("'프로젝트를 고르지 않은 DM은 기본 프로젝트에서 실행합니다.'", DIRECT_MESSAGE);
  });

  for (const [service, profile, holder] of [
    ["Slack's", slackProfile, 'src/core/profile.ts'],
    ["Discord's", discordProfile, DISCORD_PROFILE],
  ] as const) {
    it(`finds each sentence in which ${service} chat profile names the place where a task is started in that chat profile, and in no other module under src/`, () => {
      const sentences = Object.values(profile.taskPlace);
      assert.equal(sentences.length, 4);
      for (const sentence of sentences) {
        const holders = sourceFiles().filter((file) => read(file).includes(sentence));
        assert.deepEqual(holders, [holder], sentence);
      }
    });
  }
});

/** The signs of Discord that no code of the core writes itself. */
const DISCORD_SIGNS: Readonly<Record<string, RegExp>> = {
  // `@everyone` and `@here`, as a text or as the pattern that looks for them.
  'a word that notifies everyone': /@(?:\(\?:)?(?:everyone|here)\b/,
  // A count of digits that starts at 17: an id of Discord is that long at the least.
  'the shape of a Discord id': /\\d\{17,/,
  // A bracket in front of what tells a channel, an emoji, a time, a place in the server or a
  // command, as a text or as the class of the pattern that looks for it. A mention needs no
  // entry here: both services write one with `<@`, which the scan for Slack's signs finds.
  'what tells a token of Discord': /<(?:[#:]|(?:a|t|id):|\/[\w -]*:)|\[@#:\]/,
};

/**
 * The sizes of Discord that say how much text fits and that the core has no other use for, read
 * from its chat profile: a card (1,900), and a piece of an answer and the code of a card
 * (1,800). A message (2,000) and a line (1,000) are numbers the core also counts other things
 * in, so they are not scanned.
 */
const DISCORD_SIZES: readonly number[] = [
  ...new Set([
    discordProfile.limits.card.totalLength,
    discordProfile.answer.chunkLength,
    discordProfile.limits.card.codeLength,
  ]),
];

/** The signs and sizes of Discord the code of a module holds, each with the number of its line. */
function discordIn(file: string): string[] {
  const found: string[] = [];
  for (const [number, line] of codeLines(file)) {
    for (const [sign, pattern] of Object.entries(DISCORD_SIGNS)) {
      if (pattern.test(line)) found.push(`${file}:${number} holds ${sign}`);
    }
    if (NAMES_A_TIME.test(line)) continue;
    for (const size of DISCORD_SIZES) {
      if (writtenAs(size).test(line)) found.push(`${file}:${number} holds ${size}`);
    }
  }
  return found;
}

/** The code of a module without what it takes from other modules: where a name stands there, it is used. */
function bodyOf(file: string): string {
  return codeLines(file)
    .map(([, line]) => line)
    .join('\n')
    .replace(DECLARATION, '');
}

/** The arguments between the bracket at `open` and its partner, parted where a comma stands inside no other bracket. */
function argumentsAt(code: string, open: number): string[] {
  const given: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let at = open; at < code.length; at += 1) {
    const char = code.charAt(at);
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    if (depth === 0 || (depth === 1 && char === ',')) {
      given.push(code.slice(from, at).trim());
      from = at + 1;
    }
    if (depth === 0) break;
  }
  // A comma behind the last argument adds none.
  return given.filter((argument, index) => argument !== '' || index < given.length - 1);
}

/**
 * Every place where `code` names `name`, in the order they stand: the arguments it is called
 * with there, or undefined where it is named without being called.
 */
function usesOf(code: string, name: string): (string[] | undefined)[] {
  return [...code.matchAll(new RegExp(`\\b${name}\\b`, 'g'))].map((use) => {
    const open = use.index + name.length;
    return code.charAt(open) === '(' ? argumentsAt(code, open) : undefined;
  });
}

describe('what the code of the core and its wiring writes of Discord', () => {
  it('reads the arguments of a call on one line and over several, and a name that is not called', () => {
    const code = [
      'const fits = (message) => outgoingProblem(message, discordProfile.limits);',
      'const problem = outgoingProblem(',
      '  readOnce(given, [first, second]),',
      '  limits,',
      ');',
      'const judge = outgoingProblem;',
      'fileProblem(file)',
    ].join('\n');
    assert.deepEqual(usesOf(code, 'outgoingProblem'), [
      ['message', 'discordProfile.limits'],
      ['readOnce(given, [first, second])', 'limits'],
      undefined,
    ]);
    assert.deepEqual(usesOf(code, 'fileProblem'), [['file']]);
    assert.deepEqual(usesOf(code, 'cardProblem'), []);
    assert.equal(bodyOf('src/adapters/slack.ts').includes("from '../core/cards.ts'"), false);
    assert.deepEqual(usesOf(bodyOf('src/adapters/slack.ts'), 'outgoingProblem'), [['message']]);
  });

  it("names the limits of Discord's chat profile in every call of a judge of cards.ts in the Discord adapter, which names a judge nowhere else: a judge that is handed none judges by Slack's", () => {
    const adapter = sourceFiles().filter(isDiscordAdapter);
    const calls: string[] = [];
    for (const file of adapter) {
      const code = bodyOf(file);
      for (const judge of JUDGES) {
        for (const given of usesOf(code, judge)) {
          assert.ok(given !== undefined, `${file} names ${judge} without calling it`);
          assert.deepEqual(
            given.slice(1),
            ['discordProfile.limits'],
            `${file} calls ${judge} without the limits of Discord's chat profile`,
          );
          calls.push(`${file}: ${judge}`);
        }
      }
    }
    assert.deepEqual(
      calls,
      ['src/adapters/discord-body.ts: outgoingProblem', 'src/adapters/discord-body.ts: fileProblem'],
      'the Discord adapter holds a message and a file to the limits before it builds a request',
    );
  });

  it("leaves out the module that is Discord's by its purpose, as it leaves out the two that hold Slack's", () => {
    const files = scanned();
    assert.ok(sourceFiles().includes(DISCORD_PROFILE), `${DISCORD_PROFILE} is no more: the guard is stale`);
    for (const file of [DISCORD_PROFILE, 'src/core/profile.ts', NEUTRALISER]) {
      assert.ok(!files.includes(file), file);
    }
    assert.ok(files.includes('src/core/renderer.ts') && files.includes('src/core/bridge.ts'));
  });

  it("finds every sign of Discord where it is known to be: in Discord's chat profile and in the neutraliser", () => {
    const found = [...discordIn(DISCORD_PROFILE), ...discordIn(NEUTRALISER)].join('\n');
    for (const sign of Object.keys(DISCORD_SIGNS)) {
      assert.ok(found.includes(`holds ${sign}`), `${sign} is not found`);
    }
  });

  it('takes the words and the pattern that looks for them for a word that notifies everyone, and a count of digits for the shape of an id', () => {
    const word = DISCORD_SIGNS['a word that notifies everyone'] as RegExp;
    for (const code of ["'ping @everyone'", "text.includes('@here')", '/@(?:everyone|here)/iy']) {
      assert.match(code, word, code);
    }
    for (const code of ['name@example.com', "'@heretic'", 'everyone and here', '@ everyone']) {
      assert.doesNotMatch(code, word, code);
    }
    const shape = DISCORD_SIGNS['the shape of a Discord id'] as RegExp;
    assert.match('/^\\d{17,20}$/', shape);
    assert.doesNotMatch('/^\\d{1,9}[.)]/', shape, 'the number of a list item is no id');
  });

  it('takes a bracket in front of the sign of a channel, an emoji, a time, a place or a command, and the class that looks for one, for what tells a token', () => {
    const token = DISCORD_SIGNS['what tells a token of Discord'] as RegExp;
    const written = [
      "'<t:' + seconds + ':R>'",
      "'<#' + channel + '>'",
      "'<:probe:' + id",
      "'<a:probe:'",
      "'<id:customize>'",
      "'</deploy now:' + command + '>'",
      'String.raw`<\\\\*(?:[@#:]|/[^<>\\n]*:)`',
    ];
    for (const code of written) assert.match(code, token, code);
    const ordinary = [
      'Map<string, number>',
      'Promise<{ ok: true }>',
      'if (a < b && c > d) return;',
      "'</div>'",
      "'<tag attr>'",
      'const total: number = held<T>(lines);',
      'for (let at = 0; at < text.length; at += 1) {',
      '/[@#!]/',
    ];
    for (const code of ordinary) assert.doesNotMatch(code, token, code);
  });

  it("finds the size of a Discord card, and of a piece of an answer and the code of a card, where they are known to be: in Discord's chat profile", () => {
    assert.deepEqual([...DISCORD_SIZES], [1900, 1800]);
    const found = discordIn(DISCORD_PROFILE).join('\n');
    for (const size of DISCORD_SIZES) assert.ok(found.includes(`holds ${size}`), `${size} is not found`);
  });

  it("finds no sign and no size of Discord in a line of code, nor in Slack's chat profile", () => {
    const found = [...scanned(), 'src/core/profile.ts'].flatMap(discordIn);
    assert.deepEqual(found, [], "a sign and a size of Discord are written by Discord's chat profile");
  });

  it("finds each sentence an agent is told about Discord in Discord's chat profile, and in no other module under src/", () => {
    const sentences = discordProfile.formattingRule.split(/(?<=\.) /);
    assert.equal(sentences.length, 3);
    for (const sentence of sentences) {
      const holders = sourceFiles().filter((file) => read(file).includes(sentence));
      assert.deepEqual(holders, [DISCORD_PROFILE], sentence);
    }
  });

  it("finds no size of a Slack message in Discord's chat profile, and no sign of Slack but the bracket of a mention, which both write", () => {
    assert.deepEqual(sizesIn(DISCORD_PROFILE), []);
    const signs = signsIn(DISCORD_PROFILE);
    assert.equal(signs.length, 1, signs.join('\n'));
    assert.match(signs[0] ?? '', /holds an angle bracket in front of an at sign$/);
  });
});

describe('the first link of the wiring', () => {
  /** The lines of code of a module that hold a name, without what the module takes from others. */
  function linesNaming(file: string, name: string): string[] {
    return bodyOf(file)
      .split('\n')
      .filter((line) => new RegExp(`\\b${name}\\b`).test(line))
      .map((line) => line.trim());
  }

  it('src/chat.ts names the chat profile of each chat service once, as the chat profile of that chat service', () => {
    assert.ok(sourceFiles().includes(CHAT), `${CHAT} is no more: the guard is stale`);
    assert.ok(scanned().includes(CHAT), 'its code is scanned for signs and sizes as the wiring it is');
    assert.deepEqual(linesNaming(CHAT, 'slackProfile'), ['profile: slackProfile,']);
    assert.deepEqual(linesNaming(CHAT, 'discordProfile'), ['profile: discordProfile,']);
  });

  it('createRuntime takes the chat services of its configuration in one place, and for the first of them the chat profile it is handed, where it is handed one', () => {
    const code = bodyOf('src/runtime.ts');
    assert.deepEqual(usesOf(code, 'chatsOf'), [['config']], 'the runtime asks for its chat services once');
    assert.deepEqual(linesNaming('src/runtime.ts', 'chatsOf'), ['const services = chatsOf(config);']);
    assert.deepEqual(
      usesOf(code, 'ownerOfPlace'),
      [['services']],
      'and once whose a place is, of those chat services',
    );
    assert.match(
      code,
      /^ {4}const profile = \(index === 0 \? parts\.profile : undefined\) \?\? service\.profile;$/m,
    );
    assert.deepEqual(
      linesNaming('src/runtime.ts', 'parts\\.profile'),
      ['const profile = (index === 0 ? parts.profile : undefined) ?? service.profile;'],
      'the chat profile a caller hands in is read in that one line, for the first chat service',
    );
  });

  it('startApp hands createRuntime no chat profile, in its one call of it: the runtime takes the one of the configuration', () => {
    const code = codeLines('src/app.ts')
      .map(([, line]) => line)
      .join('\n');
    const calls = [...code.matchAll(/\bcreateRuntime\(\{([\s\S]*?)\}\);/g)];
    assert.equal(calls.length, 1, 'startApp puts one runtime together');
    assert.match(calls[0]?.[1] ?? '', /^\s*config,$/m);
    assert.doesNotMatch(calls[0]?.[1] ?? '', /profile/i);
  });

  it('src/app.ts and src/runtime.ts name no chat service, in code or in comment', () => {
    for (const file of ['src/app.ts', 'src/runtime.ts']) {
      const naming = read(file)
        .split('\n')
        .flatMap((line, index) => (/slack|discord/i.test(line) ? [`${file}:${index + 1}`] : []));
      assert.deepEqual(naming, [], 'a chat service is named in src/chat.ts, and nowhere in the wiring');
    }
    // The scan finds a name where one stands: in the module that names both.
    assert.match(read(CHAT), /slack/i);
    assert.match(read(CHAT), /discord/i);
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
