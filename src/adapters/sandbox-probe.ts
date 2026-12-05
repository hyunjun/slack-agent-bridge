/**
 * Asks the operating system whether the sandbox the agents rely on can work on this machine.
 *
 * Automatic mode is only as safe as the sandbox that confines the commands an agent runs without
 * asking, so the bridge refuses that mode where this check fails, and `doctor` shows the reason.
 * The check runs what the sandbox itself has to be able to do, not merely whether its tools are
 * installed:
 *
 * - macOS: a no-op under `sandbox-exec`.
 * - Linux: a user and PID namespace INSIDE bubblewrap, because that is what the agent's sandbox
 *   creates for every command, and a machine can allow bubblewrap itself while forbidding that
 *   (Ubuntu's stock AppArmor profile does; see docs/linux.md); and `socat`, which carries the
 *   sandbox's network traffic.
 *
 * Nothing of the bridge's own environment reaches the commands it runs.
 */

import { execFile } from 'node:child_process';

/** What the machine can do, with the reason when it cannot. */
export type SandboxCheck = { ok: true } | { ok: false; reason: string };

type Probe = { what: string; command: string; args: readonly string[] };

const PROBES: Readonly<Record<string, readonly Probe[]>> = {
  darwin: [
    {
      what: 'a command under sandbox-exec',
      command: '/usr/bin/sandbox-exec',
      args: ['-p', '(version 1)(allow default)', '/usr/bin/true'],
    },
  ],
  linux: [
    {
      what: 'a user and PID namespace inside bubblewrap',
      command: 'bwrap',
      args: [
        ...['--ro-bind', '/', '/', '--unshare-net', '--unshare-pid', '--proc', '/proc', '--dev', '/dev'],
        ...[
          '--cap-drop',
          'ALL',
          'unshare',
          '--user',
          '--map-root-user',
          '--pid',
          '--mount',
          '--fork',
          'true',
        ],
      ],
    },
    { what: 'socat', command: 'socat', args: ['-V'] },
  ],
};

export type SandboxProbeOptions = {
  /** The PATH the agents get, so that the same programs are found. */
  path: string;
  platform?: NodeJS.Platform;
  /** Runs a command and rejects when it fails; tests replace it. */
  run?: (command: string, args: readonly string[], path: string) => Promise<void>;
  /** How long one command may take, in milliseconds. */
  timeoutMs?: number;
};

function runCommand(
  timeoutMs: number,
): (command: string, args: readonly string[], path: string) => Promise<void> {
  return (command, args, path) =>
    new Promise((resolveRun, reject) => {
      // A command that is over its time is ended with the signal it cannot ignore. Asked to end,
      // one that does not listen would run on for as long as it likes, and count as working
      // when it ends well afterwards.
      const options = { env: { PATH: path, LANG: 'C' }, timeout: timeoutMs, killSignal: 'SIGKILL' } as const;
      execFile(command, [...args], options, (error) => {
        if (error === null) resolveRun();
        else reject(error);
      });
    });
}

/** One short line about why a command failed: its error code, signal or exit status, never its output. */
function why(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'failed';
  const { code, signal, killed } = error as { code?: unknown; signal?: unknown; killed?: unknown };
  if (killed === true) return 'timed out';
  if (typeof code === 'string') return code === 'ENOENT' ? 'is not installed' : `failed (${code})`;
  if (typeof code === 'number') return `exited with status ${code}`;
  if (typeof signal === 'string') return `was ended by ${signal}`;
  return 'failed';
}

/**
 * Whether the sandbox can work here.
 *
 * Guarantees: never rejects; `ok` only when every command the platform's sandbox needs ran and
 * succeeded, each within its time (a command that takes longer is killed and has failed); on a
 * platform the bridge knows no sandbox for, the answer is no; the reason names what failed and
 * how, in one line, without any output of the command.
 */
export async function probeSandbox(options: SandboxProbeOptions): Promise<SandboxCheck> {
  const platform = options.platform ?? process.platform;
  const probes = Object.hasOwn(PROBES, platform) ? PROBES[platform] : undefined;
  if (probes === undefined) return { ok: false, reason: `no sandbox is known for ${platform}` };
  const run = options.run ?? runCommand(options.timeoutMs ?? 10_000);
  for (const probe of probes) {
    try {
      await run(probe.command, probe.args, options.path);
    } catch (error) {
      return { ok: false, reason: `${probe.what}: ${probe.command} ${why(error)}` };
    }
  }
  return { ok: true };
}
