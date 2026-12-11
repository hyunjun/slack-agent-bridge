/**
 * The name of a chat service in the answer to `!status` (`StatusSession.service` of
 * `src/core/renderer.ts`). On a machine of several chat services the status lists the tasks of
 * the chat service it is asked on and behind them those of the others, each of those with the
 * name of its chat service. The name stands behind the mode of the entry, as inert code. An
 * entry that names no chat service is written as it is on a machine of one, which
 * `test/unit/render.test.ts` holds sign for sign.
 *
 * Every test runs under the chat profile of Slack, of Discord and of the toy
 * (`test/fakes/toy-profile.ts`): no sign of the name is the renderer's own.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChatProfile } from '../../src/core/profile.ts';
import { slackProfile } from '../../src/core/profile.ts';
import { discordProfile } from '../../src/core/profile-discord.ts';
import type { StatusSession } from '../../src/core/renderer.ts';
import { createRenderer } from '../../src/core/renderer.ts';
import type { SessionPhase } from '../../src/core/types.ts';
import { DISCORD_OWNER, discordSafety } from '../fakes/discord-safety.ts';
import type { SafetyJudge } from '../fakes/fake-chat.ts';
import { slackSafety } from '../fakes/fake-chat.ts';
import { TOY_OWNER, toyProfile, toySafety } from '../fakes/toy-profile.ts';

const HOME = '/home/you';
const SLACK_OWNER = 'U0000000001';

/** The chat profiles a status is written under, each with the judge of what its chat service would act on. */
const PROFILES: readonly (readonly [
  name: string,
  profile: ChatProfile,
  judge: SafetyJudge,
  owner: string,
])[] = [
  ['Slack', slackProfile, slackSafety, SLACK_OWNER],
  ['Discord', discordProfile, discordSafety, DISCORD_OWNER],
  ['the toy', toyProfile, toySafety, TOY_OWNER],
];

const running: StatusSession = {
  agent: 'claude',
  cwd: `${HOME}/work/scratch`,
  project: 'scratch',
  mode: 'ask',
  phase: 'running',
  title: 'please bring the notes up to date',
  inputTokens: 1200,
  outputTokens: 340,
  costUsd: 0,
};

/** The lines of a status that begin an entry: its number, its phase, its agent, its place, its mode. */
function heads(text: string): string[] {
  return text.split('\n').filter((line) => /^\d+\. /.test(line));
}

/** Numbers from 0 up to 1 that are the same for the same seed, so a run that fails can be run again. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Names a chat service could not have, and that a chat service would act on if they were written as they are. */
const HOSTILE: readonly string[] = [
  '<@U0000000009>',
  '<!channel> <!here>',
  '@everyone @here',
  '<@100000000000000002> <@&100000000000000003>',
  '@{100000000000000002}',
  'a `name` in ``backticks``',
  '**bold** __under__ ~~struck~~ ||hidden||',
  '[a label](https://example.invalid/hidden)',
  '<https://example.invalid/hidden|a label>',
  'a name\nover two lines\r\nand a third',
  '- a list item',
  '1. a numbered item',
  '# a heading',
  '> a quote',
  '&amp; &lt;b&gt;',
  `a zero width${String.fromCharCode(0x200b)}space and a${String.fromCharCode(0x202e)}override`,
  ']( )[ ]: \\',
];

for (const [name, profile, judge, owner] of PROFILES) {
  const renderer = createRenderer(profile);
  const { statusText } = renderer;
  const code = (text: string): string => profile.markdown.code(text);

  describe(`statusText under the chat profile of ${name}: the chat service of a session`, () => {
    it('writes the name of the chat service a session runs on behind its mode, as inert code, and nothing else of the text differs', () => {
      const view = { machine: 'mbp', home: HOME, version: '0.1.0', maxRunningTurns: 2 };
      const without = statusText({ ...view, sessions: [running, running] });
      const named = statusText({ ...view, sessions: [running, { ...running, service: 'Discord' }] });
      const lines = without.split('\n');
      const second = heads(without)[1] ?? '';
      assert.ok(second.startsWith('2. '), without);
      const at = lines.indexOf(second);
      lines[at] = `${second} · ${code('Discord')}`;
      assert.equal(named, lines.join('\n'));
      assert.equal(heads(named)[0], heads(without)[0], 'an entry that names none is as it was');
    });

    it('writes a session that names no chat service as on a machine of one: a name that is absent, empty, shows nothing or is no text adds nothing', () => {
      const without = statusText({ machine: 'mbp', home: HOME, sessions: [running] });
      const nothings: unknown[] = [
        undefined,
        '',
        '   ',
        '\n\t',
        String.fromCharCode(0x200b),
        7,
        null,
        true,
        {},
        ['Discord'],
        () => 'Discord',
      ];
      for (const service of nothings) {
        const session = { ...running, service } as unknown as StatusSession;
        assert.equal(
          statusText({ machine: 'mbp', home: HOME, sessions: [session] }),
          without,
          String(service),
        );
      }
      const absent: StatusSession = { ...running };
      assert.equal('service' in absent, false);
      assert.equal(statusText({ machine: 'mbp', home: HOME, sessions: [absent] }), without);
    });

    it('writes the name on the one line of its entry, cut visibly at 40 characters', () => {
      const long = `a chat service ${'x'.repeat(100)}`;
      const text = statusText({ machine: 'mbp', home: HOME, sessions: [{ ...running, service: long }] });
      const [head] = heads(text);
      assert.ok(head?.endsWith(` · ${code(`${long.slice(0, 39)}…`)}`), head);
      assert.equal(text.split('\n').length, 5, 'the head, a blank line and the three lines of the entry');

      const broken = statusText({
        machine: 'mbp',
        home: HOME,
        sessions: [{ ...running, service: 'a name\nover\r\nthree lines' }],
      });
      assert.ok(heads(broken)[0]?.endsWith(` · ${code('a name over three lines')}`), heads(broken)[0]);
      assert.equal(broken.split('\n').length, 5);
    });

    it('writes a name so that nothing in it acts, whatever it holds: the text is one the chat service takes as it is', () => {
      for (const service of HOSTILE) {
        const text = statusText({
          machine: 'mbp',
          home: HOME,
          sessions: [running, { ...running, service }],
        });
        assert.equal(profile.neutralize(text), text, `a fixed point of the neutraliser: ${service}`);
        assert.deepEqual(judge({ kind: 'markdown', text }, owner), [], service);
        assert.equal(heads(text).length, 2, service);
        assert.equal(text.split('\n').length, 8, `no line was added: ${service}`);
      }
    });

    it('counts a session by its phase whatever chat service it runs on', () => {
      const phases: readonly SessionPhase[] = ['running', 'running', 'queued', 'waiting_approval', 'idle'];
      const sessions = phases.map((phase, index) =>
        index % 2 === 0 ? { ...running, phase } : { ...running, phase, service: 'Discord' },
      );
      const [head] = statusText({ machine: 'mbp', sessions }).split('\n');
      assert.ok(head?.endsWith('실행 중 2 · 승인 대기 1 · 대기 중 1 · 유휴 1'), head);
    });

    it('fits one message with thirty sessions of two chat services: those listed are the first, in their order, the rest are counted, and the head counts all thirty', () => {
      const limit = profile.limits.markdownLength;
      for (const [titles, title] of [
        ['short titles', 'sort the receipts'],
        ['titles of 80 characters', 't'.repeat(80)],
      ] as const) {
        const sessions: StatusSession[] = Array.from({ length: 30 }, (_, index) => ({
          ...running,
          phase: index % 3 === 0 ? 'running' : 'queued',
          title: `${title} ${index + 1}`.slice(0, 80),
          ...(index < 12 ? {} : { service: 'Slack' }),
        }));
        const text = statusText({
          machine: 'mbp',
          home: HOME,
          version: '0.1.0',
          maxRunningTurns: 2,
          sessions,
        });
        const listed = heads(text);
        assert.ok(text.length <= limit, `${titles}: ${text.length} characters`);
        assert.ok(listed.length >= 1 && listed.length <= 20, `${titles}: ${listed.length} are listed`);
        // The entries are those of the first sessions, in their order: what is left out is left out from the end.
        const whole = sessions
          .slice(0, listed.length)
          .map((session, index) =>
            heads(statusText({ machine: 'mbp', home: HOME, sessions: [session] }))[0]?.replace(
              /^1\. /,
              `${index + 1}. `,
            ),
          );
        assert.deepEqual(listed, whole, titles);
        assert.match(text.split('\n')[0] ?? '', /실행 중 10 · 대기 중 20$/, 'the head counts every session');
        if (listed.length < 30) {
          assert.ok(text.includes(`\n… 외 ${30 - listed.length}개 세션`), `${titles}: the rest are counted`);
        }
        if (listed.length < 20) {
          // As many as fit are listed: one more would not.
          const more = statusText({
            machine: 'mbp',
            home: HOME,
            version: '0.1.0',
            maxRunningTurns: 2,
            sessions: sessions.slice(0, listed.length + 1),
          });
          assert.equal(heads(more).length, listed.length, `${titles}: one more entry does not fit`);
        }
      }
    });

    it('fits one message and stays inert through 300 generated lists of sessions with and without a chat service', () => {
      const random = seeded(20_261_213);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)] as T;
      const phases: readonly SessionPhase[] = ['queued', 'starting', 'running', 'waiting_approval', 'idle'];
      const names = ['Slack', 'Discord', ...HOSTILE, 'x'.repeat(200), ''];
      for (let round = 0; round < 300; round += 1) {
        const count = Math.floor(random() * 34);
        const sessions = Array.from({ length: count }, (): StatusSession => {
          const session: StatusSession = {
            ...running,
            phase: pick(phases),
            title: pick(HOSTILE).repeat(1 + Math.floor(random() * 4)),
            project: random() < 0.5 ? pick(HOSTILE) : undefined,
          };
          return random() < 0.6 ? { ...session, service: pick(names) } : session;
        });
        const text = statusText({
          machine: pick(HOSTILE),
          home: HOME,
          sessions,
          waitingForProject: count % 3,
        });
        assert.ok(text.length <= profile.limits.markdownLength, `round ${round}: ${text.length} characters`);
        assert.equal(profile.neutralize(text), text, `round ${round}`);
        assert.deepEqual(judge({ kind: 'markdown', text }, owner), [], `round ${round}`);
      }
    });
  });
}

describe('statusText: how many of thirty sessions one message of each chat service lists', () => {
  /** Thirty sessions as a machine of both holds them: twelve of the chat service that asks, then eighteen of the other. */
  const thirty = (title: string): StatusSession[] =>
    Array.from({ length: 30 }, (_, index) => ({
      ...running,
      phase: index % 3 === 0 ? 'running' : 'queued',
      title: `${title} ${index + 1}`.slice(0, 80),
      ...(index < 12 ? {} : { service: 'Slack' }),
    }));
  const listedUnder = (profile: ChatProfile, title: string): number =>
    heads(
      createRenderer(profile).statusText({
        machine: 'mbp',
        home: HOME,
        version: '0.1.0',
        maxRunningTurns: 2,
        sessions: thirty(title),
      }),
    ).length;

  it('lists twenty under Slack, where a message is long, and fewer under Discord, where one holds 2,000 characters', () => {
    assert.equal(slackProfile.limits.markdownLength > 10_000, true);
    assert.equal(discordProfile.limits.markdownLength, 2000);
    assert.equal(listedUnder(slackProfile, 'sort the receipts'), 20);
    assert.equal(listedUnder(slackProfile, 't'.repeat(80)), 20);
    // Twelve entries of the chat service that asks and five of the other with short titles, and
    // eleven of its own with titles of 80 characters: what is left out is of the other first.
    assert.equal(listedUnder(discordProfile, 'sort the receipts'), 17);
    assert.equal(listedUnder(discordProfile, 't'.repeat(80)), 11);
  });
});
