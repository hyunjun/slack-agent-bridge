/**
 * Stand-ins for the two ports that reach into the operating system: the processes a crashed run
 * left behind, and the machine staying awake.
 *
 * What they promise: the ports as `ports.ts` words them. `FakeProcesses.killGroups` never
 * rejects, answers with the groups that survived and kills nothing real; `bootId` answers what
 * the test set. `FakeAwake.hold` returns a release that counts once however often it is called.
 * Both keep count, so a test can say what the bridge asked of the system and when.
 *
 * Where they are deliberately strict: the real process port skips a group that is no process
 * group and compares against a time that is no time without a word, and then kills less than the
 * bridge meant. `FakeProcesses` writes such a call down as a problem, and `assertClean()` fails
 * the test for it.
 */

import assert from 'node:assert/strict';

import type { AwakePort, ProcessPort } from '../../src/ports.ts';

/** One `killGroups` call. */
export type KillCall = {
  /** The groups the bridge asked to kill, as it named them. */
  groups: number[];
  /** Only groups with a process that started before this time are killed. */
  startedBefore: number;
  /** What the call answered: the groups among them that still have processes. */
  survived: number[];
};

/**
 * A `ProcessPort` that kills nothing and remembers what it was asked to kill.
 *
 * It does not model which processes exist or when they started: every group it is handed counts
 * as killed, except the ones the test put into `survivors`.
 */
export class FakeProcesses implements ProcessPort {
  /** Every `killGroups` call, oldest first. */
  readonly kills: KillCall[] = [];
  /**
   * The groups that still have processes after they were killed. `killGroups` answers with the
   * ones among the groups it is handed. Add every group of a call to play a system whose
   * processes cannot be read: nothing is killed then, and every group is returned.
   */
  readonly survivors = new Set<number>();
  /**
   * What `bootId()` answers: a value that stays the same until the test changes it, which plays a
   * restart of the machine. `undefined` plays a system that does not tell.
   */
  bootIdAnswer: string | undefined = 'boot-1';
  /** How many times `bootId()` was called. */
  bootIdCalls = 0;
  /**
   * Calls the real port would have carried out only in part, oldest first. A clean run leaves
   * this empty.
   */
  readonly problems: string[] = [];

  /**
   * Record the call and answer with the groups among `groups` that are in `survivors`, each
   * once, in the order given. Never rejects.
   *
   * A group that is not an integer of at least 2, and a `startedBefore` that is not a finite
   * number, are recorded as a problem: the real port would leave such a group alone, and with
   * such a time it would kill nothing at all.
   */
  async killGroups(groups: readonly number[], startedBefore: number): Promise<number[]> {
    const asked = Array.isArray(groups) ? [...groups] : [];
    const call = this.kills.length + 1;
    if (!Array.isArray(groups)) this.problems.push(`FakeProcesses killGroups #${call}: groups is not a list`);
    for (const group of asked) {
      if (Number.isInteger(group) && group >= 2) continue;
      this.problems.push(
        `FakeProcesses killGroups #${call}: ${String(group)} is not a process group: an integer of at least 2`,
      );
    }
    if (typeof startedBefore !== 'number' || !Number.isFinite(startedBefore)) {
      this.problems.push(
        `FakeProcesses killGroups #${call}: startedBefore is ${String(startedBefore)}, not a time in epoch milliseconds`,
      );
    }
    const survived = [...new Set(asked.filter((group) => this.survivors.has(group)))];
    this.kills.push({ groups: asked, startedBefore, survived: [...survived] });
    return survived;
  }

  /** Answers `bootIdAnswer`. Never rejects. */
  async bootId(): Promise<string | undefined> {
    this.bootIdCalls += 1;
    return this.bootIdAnswer;
  }

  /** Every group the bridge asked to kill and that did not survive, each once, in the order of the calls. */
  killed(): number[] {
    const gone = this.kills.flatMap((call) => call.groups.filter((group) => !call.survived.includes(group)));
    return [...new Set(gone)];
  }

  /** Fails when a call named something the real port would not act on. Call it at the end of a test. */
  assertClean(): void {
    if (this.problems.length === 0) return;
    assert.fail(
      `FakeProcesses recorded ${this.problems.length} problem(s):\n- ${this.problems.join('\n- ')}`,
    );
  }
}

/**
 * An `AwakePort` that keeps count instead of keeping a machine awake. Holds can overlap, and a
 * release counts once however often it is called.
 */
export class FakeAwake implements AwakePort {
  /** How many holds were taken so far. */
  holds = 0;
  /** How many of them were released. A release that is called again is not counted again. */
  releases = 0;

  /** How many holds are in force now. */
  get active(): number {
    return this.holds - this.releases;
  }

  /** Whether the machine is held awake now: at least one hold was taken and not released. */
  get awake(): boolean {
    return this.active > 0;
  }

  /** Take a hold. The function it returns ends this hold; calling it again does nothing. */
  hold(): () => void {
    this.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releases += 1;
    };
  }
}
