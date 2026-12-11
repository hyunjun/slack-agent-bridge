/**
 * The world of a machine of both chat services (`createWorldOfBoth` of `harness.ts`), held to
 * what the harness says of it: "A machine of both chat services" at the top of that file. The
 * scenarios of such a machine stand in `machine-of-both.test.ts`, and the security table across
 * its chat services in `machine-of-both-security.test.ts`; this file is about the world they are
 * played in.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { CHAT_SERVICES } from '../../src/config.ts';
import { RECEIPT_EMOJI } from '../../src/core/bridge.ts';
import { ChatError } from '../../src/ports.ts';
import { plainAnswer, runsUntilInterrupted } from '../fakes/fake-driver.ts';
import { createWorld, createWorldOfBoth, endScenario, IDS, SEND_INTERVAL_MS } from './harness.ts';

const SUITE = { timeout: 30_000 };

const NOTES = 'scratch: please bring the notes of this project up to date';
const PAGES = 'site: please check the pages of this site for dead links';
const ANSWER = 'Everything that was asked for is done now.';

afterEach(endScenario);

describe('The world of a machine of both chat services', SUITE, () => {
  it('Is a machine whose configuration names both chat services, with one side for each, the people of each, and the bridge of each up.', async () => {
    const world = await createWorldOfBoth({ projects: ['scratch', 'site'] });
    const { slack, discord } = world;

    assert.deepEqual(world.configured, [...CHAT_SERVICES]);
    assert.ok('slack' in world.config && 'discord' in world.config);
    assert.deepEqual([slack.name, discord.name], ['slack', 'discord']);
    assert.deepEqual([slack.connected, discord.connected], [true, true]);
    assert.notEqual(slack.bridge, discord.bridge);
    assert.notEqual(slack.outbox, discord.outbox);
    assert.notEqual(slack.chat, discord.chat);
    assert.equal(discord.discord?.model !== undefined, true, 'the side of Discord has the stand-in’s server');
    assert.equal(slack.discord, undefined);

    // Each side has the people of its own chat service, and the chat profile of its own.
    assert.equal(slack.owner.userId, IDS.owner);
    assert.match(discord.owner.userId, /^\d{17,20}$/);
    assert.equal(slack.owner.dmChannel, IDS.dm);
    assert.equal(discord.owner.dmChannel, world.config.discord.channelId);
    assert.notEqual(slack.renderer.profile, discord.renderer.profile);
    assert.equal(slack.botMention, `<@${IDS.botUser}>`);
    assert.notEqual(discord.botMention, slack.botMention);
  });

  it('Hands what somebody does on a chat service to the bridge of that chat service alone, and reads a thread in the chat of the chat service it stands on.', async () => {
    const world = await createWorldOfBoth({ projects: ['scratch', 'site'] });
    const { slack, discord } = world;
    world.driver.script(plainAnswer(ANSWER));

    const here = await slack.owner.dm(NOTES);
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();

    const typed = (side: typeof slack): string[] =>
      side.handed.flatMap(({ event, echo }) => (echo || event.kind !== 'message' ? [] : [event.text]));
    assert.deepEqual(typed(slack), [NOTES]);
    assert.deepEqual(typed(discord), [PAGES]);
    assert.ok(
      slack.handed.some((each) => each.echo),
      'what the bridge posts on Slack comes back to its bridge',
    );
    assert.ok(discord.handed.some((each) => each.echo));

    // A place says which chat service it stands on.
    assert.equal(world.thread(here).at(-1)?.text, ANSWER, world.transcript(here));
    assert.equal(world.thread(there).at(-1)?.text, ANSWER, world.transcript(there));
    assert.deepEqual(world.thread(here)[0]?.reactions, [RECEIPT_EMOJI]);
    assert.equal(world.session(here).thread.channel, slack.owner.dmChannel);
    assert.equal(world.session(there).thread.channel, discord.owner.dmChannel);
    assert.equal(world.sending(here) || world.sending(there) || world.sending(), false);
    assert.equal(
      slack.topLevel().some((seen) => seen.by === 'owner' && seen.text === NOTES),
      true,
    );
    assert.equal(
      discord.topLevel().some((seen) => seen.by === 'owner' && seen.text === PAGES),
      true,
    );
    assert.equal(
      slack.topLevel().some((seen) => seen.text === PAGES),
      false,
    );
  });

  it('Plays a chat service that cannot be reached: its requests fail before they reach its chat, nobody can act there, catchUp does not wait for it, and after it is mended everything leaves.', async () => {
    const world = await createWorldOfBoth({ projects: ['scratch', 'site'] });
    const { slack, discord } = world;
    world.driver.script(plainAnswer(ANSWER));

    discord.cut();
    assert.deepEqual([slack.connected, discord.connected], [true, false]);
    await assert.rejects(discord.owner.dm(PAGES), /the bridge takes no events of discord now/);
    const calls = discord.chat.calls().length;

    // A task of Slack is answered meanwhile, and what Discord is owed waits for the scenario.
    const here = await slack.owner.dm(NOTES);
    void discord.outbox.post(
      { channel: discord.owner.dmChannel },
      { kind: 'markdown', text: 'A line that waits.' },
    );
    await world.catchUp();
    assert.equal(world.thread(here).at(-1)?.text, ANSWER);
    assert.equal(world.sending(), true, 'something waits for the chat service that is cut off');
    await world.advance(10 * SEND_INTERVAL_MS);
    assert.equal(discord.chat.calls().length, calls, 'nothing reached its chat');

    discord.mend();
    assert.equal(discord.connected, true);
    await world.catchUp();
    assert.equal(world.sending(), false);
    assert.equal(discord.topLevel().at(-1)?.text, 'A line that waits.');
  });

  it('Plays a connection that ends for good as `startApp` takes it: the line of the log, the front set aside, and a chat service that takes nothing until the bridge is started again.', async () => {
    const world = await createWorldOfBoth({ projects: ['scratch', 'site'], limits: { maxRunningTurns: 2 } });
    const { slack, discord } = world;
    world.driver.script(runsUntilInterrupted());
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();

    world.expectLogError('discord connection ended for good');
    world.expectLogError('outbox: the chat service does not accept this app; a person has to repair it');
    discord.endForGood();
    await world.catchUp();

    assert.deepEqual(
      world.log.filter((line) => line.level === 'error').map((line) => [line.message, line.fields?.reason]),
      [
        ['discord connection ended for good', 'token_refused'],
        ['outbox: the chat service does not accept this app; a person has to repair it', undefined],
      ],
    );
    assert.deepEqual([slack.connected, discord.connected], [true, false]);
    assert.equal(world.session(there).phase, 'dormant');
    assert.equal(await discord.deliver(there.event), false, 'its bridge takes no more events');
    assert.throws(() => discord.cut(), /the connection of this chat service is over/);
    assert.throws(() => discord.endForGood(), /does not take the events of this chat service/);
    // The last chat service of a machine does not end this way: the daemon would end with it.
    assert.throws(() => slack.endForGood(), /no chat service would be left/);

    await world.stop();
    await world.start();
    assert.deepEqual([slack.connected, discord.connected], [true, true], 'a new process connects anew');
    await world.catchUp();
  });

  it('Plays a chat service that cannot start, once: the bridge goes on without it, its front is never opened, and settle comes to rest although something waits behind its gate.', async () => {
    const world = await createWorldOfBoth({ projects: ['scratch', 'site'], start: false });
    const { slack, discord } = world;
    slack.failNextStart();
    world.expectLogError('slack could not start; the bridge goes on without it');
    await world.start();

    assert.deepEqual([slack.connected, discord.connected], [false, true]);
    assert.throws(() => slack.bridge, /the start did not get as far as the bridge/);
    // What is handed to the outbox of a front that was not opened waits, and the world is at rest all the same.
    void slack.outbox.post(
      { channel: slack.owner.dmChannel },
      { kind: 'markdown', text: 'A line that waits.' },
    );
    await world.settle();
    await world.catchUp();
    assert.equal(world.sending(), true);
    assert.deepEqual(slack.chat.calls(), []);

    // A bridge whose chat services all fail to start has not started at all.
    await world.stop();
    slack.failNextStart();
    discord.failNextStart();
    world.expectLogError('the bridge could not start');
    await assert.rejects(world.start(), /a chat service that cannot start/);
    assert.equal(
      world.log.filter((line) => line.message === 'slack could not start; the bridge goes on without it')
        .length,
      2,
    );
    await world.crash();

    // The fault counts once: the next start has both.
    await world.start();
    assert.deepEqual([slack.connected, discord.connected], [true, true]);
  });

  it('Changes the chat services of the configuration only while the bridge is down, to one or both, and runs a machine of one as a world of one chat service is run.', async () => {
    const world = await createWorldOfBoth({ projects: ['scratch', 'site'] });
    const { slack, discord } = world;
    assert.throws(() => world.configure(['slack']), /the bridge is up/);
    await world.stop();
    assert.throws(() => world.configure([]), /a configuration names one or both/);
    assert.throws(
      () => world.configure(['slack', 'teams' as 'discord']),
      /a configuration names one or both of slack and discord/,
    );
    assert.deepEqual(world.configured, [...CHAT_SERVICES], 'a change that is refused changes nothing');

    world.configure(['discord']);
    assert.deepEqual(world.configured, ['discord']);
    assert.equal('slack' in world.config, false);
    await world.start();
    assert.deepEqual([slack.connected, discord.connected], [false, true]);
    assert.throws(() => slack.bridge, /the configuration of the bridge that is up does not name slack/);
    await assert.rejects(slack.owner.dm(NOTES), /the bridge takes no events of slack now/);
    world.driver.script(plainAnswer(ANSWER));
    const there = await discord.owner.dm(PAGES);
    await world.catchUp();
    assert.equal(world.thread(there).at(-1)?.text, ANSWER);
    // The store keys of a machine of one: the place of its owner stands under the plain key.
    assert.equal(world.store.getValue('owner.dm'), discord.owner.dmChannel);
    assert.equal(world.store.getValue('owner.dm.discord'), undefined);
  });

  it('Ends unclean for what went wrong on either chat service, and is the one world of its scenario.', async () => {
    const world = await createWorldOfBoth();
    await assert.rejects(createWorldOfBoth(), /the world of an earlier scenario is still open/);
    await assert.rejects(createWorld(), /the world of an earlier scenario is still open/);

    world.discord.chat.failNext('post', new ChatError('unavailable', 'a fault that never meets a call'));
    assert.throws(() => world.assertClean(), /never met a call/);
    await world.dispose();

    const next = await createWorldOfBoth();
    next.slack.chat.loseNextAnswer('upload');
    assert.throws(() => next.assertClean(), /never met a call/);
    await next.dispose();
  });
});
