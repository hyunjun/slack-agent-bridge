/**
 * A localhost fake of the Anthropic Messages API, for tests that run the real Claude Agent SDK and
 * its bundled CLI without a model.
 *
 * The technique (point the real CLI at a scripted Messages API server through ANTHROPIC_BASE_URL)
 * comes from the MIT-licensed sample slack-samples/bolt-js-coding-agent
 * (claude-agent-sdk/tests/fake-model.js).
 *
 * Replies are chosen by the CONTENT of each request, never by call order: the CLI sends extra
 * requests of its own (titles, summaries, token counts) at times a test does not control.
 *
 * The second half of this file holds what every real-binary test needs next to a fake model:
 * a temporary directory layout, a hermetic base environment, process-table checks and a bench
 * that opens sessions of any `AgentDriver`, collects their events and proves at teardown that no
 * process is left. It knows the ports only, never a concrete driver. At teardown the bench also
 * clears away what processes of the Claude CLI that ended early have left in the scratch
 * directory they share (`removeAbandonedProbes`). And it names what the sandbox of the Claude
 * CLI leaves in a working directory on Linux (`SANDBOX_LEFTOVERS`): the one list by which a test
 * tells what a session left behind there.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { BaseEnv } from '../../src/adapters/env.ts';
import type { AgentEvent, Fence, PermissionDecision, PermissionRequest } from '../../src/core/types.ts';
import type { AgentDriver, AgentSession, DriverHost, Logger } from '../../src/ports.ts';

// ----------------------------------------------------------------------------- scripted replies

/** A text block the fake model "says". */
export type FakeText = { type: 'text'; text: string };

/** A tool call the fake model "makes". */
export type FakeToolUse = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

/** One content block of a scripted reply. */
export type FakeBlock = FakeText | FakeToolUse;

/** An HTTP error answered instead of a model reply, shaped like the real API's error body. */
export type FakeFailure = { failure: { status: number; type: string; message: string } };

/**
 * The token counts one reply reports. The Messages API counts input in three parts that do not
 * overlap: read from a cache, written to a cache, and neither.
 */
export type FakeUsage = {
  /** Input that was neither read from a cache nor written to one: `input_tokens`. */
  inputTokens: number;
  outputTokens: number;
  /** Input read from a cache: `cache_read_input_tokens`. Not reported at all when absent. */
  cacheReadTokens?: number;
  /** Input written to a cache: `cache_creation_input_tokens`. Not reported at all when absent. */
  cacheCreationTokens?: number;
};

/** A reply that reports token counts of its own instead of {@link FAKE_USAGE}. */
export type FakeMetered = { blocks: FakeBlock[]; usage: FakeUsage };

/** What a router may return. `undefined` selects the harmless default reply. */
export type FakeReply = FakeBlock | FakeBlock[] | FakeMetered | FakeFailure | undefined;

let toolUseCounter = 0;

/** A text reply. */
export function say(text: string): FakeText {
  return { type: 'text', text };
}

/** A tool call with a fresh tool-use id. Keep the returned block to look up its result later. */
export function call(name: string, input: Record<string, unknown>): FakeToolUse {
  toolUseCounter += 1;
  return { type: 'tool_use', id: `toolu_fake_${String(toolUseCounter).padStart(4, '0')}`, name, input };
}

/** An API error reply, for example `fail(401, 'authentication_error', 'invalid x-api-key')`. */
export function fail(status: number, type: string, message: string): FakeFailure {
  return { failure: { status, type, message } };
}

/** `reply`, reporting `usage` as its token counts. */
export function withUsage(reply: FakeBlock | readonly FakeBlock[], usage: FakeUsage): FakeMetered {
  return { blocks: 'type' in reply ? [reply] : [...reply], usage: { ...usage } };
}

// ----------------------------------------------------------------------------- request view

/** A tool result as the model received it. */
export type SeenToolResult = { toolUseId: string; isError: boolean; text: string };

/** One Messages API request, reduced to what routers and assertions need. */
export type RequestView = {
  /** Tool names offered to the model, without the CLI's DeferredToolPlaceholder entry. */
  tools: string[];
  /** The system prompt: the top-level `system` field. */
  system: string;
  /**
   * Every text the conversation gives the model as input, in order: the text blocks of user
   * messages and of role "system" entries inside `messages`. The CLI uses such entries for its
   * own reminders and to deliver a message that was sent while a turn was running.
   */
  inputTexts: string[];
  /** Every text block of every assistant message, in order. */
  assistantTexts: string[];
  /** Every tool call of the conversation so far. */
  toolUses: FakeToolUse[];
  /** Every tool result of the conversation so far. */
  toolResults: SeenToolResult[];
  /** True when any input text contains `marker`. */
  has(marker: string): boolean;
  /** The result of one tool call, when the conversation already carries it. */
  resultOf(toolUse: FakeToolUse): SeenToolResult | undefined;
};

/** Chooses the reply for one model request. May wait, for example until a test releases it. */
export type FakeRouter = (view: RequestView) => FakeReply | Promise<FakeReply>;

type RawBlock = { type?: string; [key: string]: unknown };
type RawMessage = { role?: string; content?: unknown };
type RawBody = {
  model?: string;
  stream?: boolean;
  system?: unknown;
  tools?: { name?: string }[];
  messages?: RawMessage[];
  [field: string]: unknown;
};

const PLACEHOLDER_TOOL = 'DeferredToolPlaceholder';

function blocksOf(content: unknown): RawBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? (content as RawBlock[]) : [];
}

function textOf(content: unknown): string {
  return blocksOf(content)
    .map((block) => (block.type === 'text' ? String(block.text ?? '') : `<${String(block.type)}>`))
    .join('');
}

/** Reduce a raw request body to a {@link RequestView}. Unknown roles and block types are skipped. */
export function viewRequest(body: RawBody): RequestView {
  const inputTexts: string[] = [];
  const assistantTexts: string[] = [];
  const toolUses: FakeToolUse[] = [];
  const toolResults: SeenToolResult[] = [];
  for (const message of body.messages ?? []) {
    for (const block of blocksOf(message.content)) {
      if ((message.role === 'user' || message.role === 'system') && block.type === 'text') {
        inputTexts.push(String(block.text ?? ''));
      } else if (message.role === 'user' && block.type === 'tool_result') {
        toolResults.push({
          toolUseId: String(block.tool_use_id),
          isError: block.is_error === true,
          text: textOf(block.content),
        });
      } else if (message.role === 'assistant' && block.type === 'text') {
        assistantTexts.push(String(block.text ?? ''));
      } else if (message.role === 'assistant' && block.type === 'tool_use') {
        toolUses.push({
          type: 'tool_use',
          id: String(block.id),
          name: String(block.name),
          input: (block.input ?? {}) as Record<string, unknown>,
        });
      }
    }
  }
  return {
    tools: (body.tools ?? []).map((tool) => String(tool.name)).filter((name) => name !== PLACEHOLDER_TOOL),
    system: textOf(body.system),
    inputTexts,
    assistantTexts,
    toolUses,
    toolResults,
    has: (marker) => inputTexts.some((text) => text.includes(marker)),
    resultOf: (toolUse) => toolResults.find((result) => result.toolUseId === toolUse.id),
  };
}

/**
 * A router that plays `calls` in order, one per model request, keyed by how many tool results the
 * conversation already carries (content, not call order), and then answers `finalText`.
 */
export function inSequence(calls: readonly FakeToolUse[], finalText = 'done'): FakeRouter {
  return (view) => calls[view.toolResults.length] ?? say(finalText);
}

// ----------------------------------------------------------------------------- the server

/** One request the fake received. Header values are never stored, only whether the fake key was used. */
export type RecordedRequest = {
  method: string;
  path: string;
  /**
   * `model`: a Messages request that offers tools (the agent loop). `auxiliary`: a Messages request
   * without tools (titles, summaries). `count_tokens` and `other`: everything else.
   */
  kind: 'model' | 'auxiliary' | 'count_tokens' | 'other';
  /** True when the request carried the fake API key and no bearer token. */
  usedFakeKey: boolean;
  model?: string;
  tools: string[];
  /** The raw `messages` array, to assert exactly what the model saw. */
  messages: unknown[];
  /** The whole parsed request body, for assertions beyond tools and messages. */
  body: Readonly<Record<string, unknown>>;
  view?: RequestView;
  /** What the fake answered. */
  reply?: FakeBlock[] | FakeFailure;
  /** The token counts the fake reported with a reply that was not a failure. */
  usage?: FakeUsage;
};

/**
 * Token counts a scripted reply reports unless it sets its own ({@link withUsage}), so tests can
 * assert the usage mapping exactly. Nothing is read from a cache and nothing written to one.
 */
export const FAKE_USAGE: Readonly<FakeUsage> = { inputTokens: 11, outputTokens: 7 };

const FAKE_API_KEY = 'test';

/**
 * `usage` as the Messages API reports it. A part that is absent is left out, as a service does
 * that knows no cache.
 * @param outputTokens The output counted so far, when the reply is still being streamed.
 */
function apiUsage(usage: FakeUsage, outputTokens = usage.outputTokens): Record<string, number> {
  return {
    input_tokens: usage.inputTokens,
    ...(usage.cacheCreationTokens === undefined
      ? {}
      : { cache_creation_input_tokens: usage.cacheCreationTokens }),
    ...(usage.cacheReadTokens === undefined ? {} : { cache_read_input_tokens: usage.cacheReadTokens }),
    output_tokens: outputTokens,
  };
}

function streamEvents(blocks: readonly FakeBlock[], model: string, id: string, usage: FakeUsage): object[] {
  const usesTool = blocks.some((block) => block.type === 'tool_use');
  const events: object[] = [
    {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        // The input is counted when the reply starts; the output is still to come.
        usage: apiUsage(usage, 1),
      },
    },
  ];
  blocks.forEach((block, index) => {
    const start = block.type === 'tool_use' ? { ...block, input: {} } : { type: 'text', text: '' };
    const delta =
      block.type === 'tool_use'
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text };
    events.push({ type: 'content_block_start', index, content_block: start });
    events.push({ type: 'content_block_delta', index, delta });
    events.push({ type: 'content_block_stop', index });
  });
  events.push({
    type: 'message_delta',
    delta: { stop_reason: usesTool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: usage.outputTokens },
  });
  events.push({ type: 'message_stop' });
  return events;
}

function isFailure(reply: FakeReply): reply is FakeFailure {
  return reply !== undefined && !Array.isArray(reply) && 'failure' in reply;
}

function isMetered(reply: FakeReply): reply is FakeMetered {
  return reply !== undefined && !Array.isArray(reply) && 'usage' in reply;
}

/** The fake server. Binds 127.0.0.1 on an ephemeral port. */
export class FakeAnthropic {
  /** Every request received, in arrival order. */
  readonly requests: RecordedRequest[] = [];
  private readonly routerErrors: unknown[] = [];
  private readonly router: FakeRouter;
  private readonly server: http.Server;
  private port = 0;
  private messageCounter = 0;

  /** @param router Chooses replies for model requests. Without one, every request gets the default. */
  constructor(router: FakeRouter = () => undefined) {
    this.router = router;
    this.server = http.createServer((request, response) => {
      this.handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
  }

  /** Start a fake and wait until it listens. */
  static async start(router?: FakeRouter): Promise<FakeAnthropic> {
    const fake = new FakeAnthropic(router);
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
    fake.port = (fake.server.address() as AddressInfo).port;
    return fake;
  }

  /** Base URL of the fake. */
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** The environment additions that point an agent process at this fake. */
  env(): Record<string, string> {
    return { ANTHROPIC_BASE_URL: this.url, ANTHROPIC_API_KEY: FAKE_API_KEY };
  }

  /** Requests of the agent loop (Messages requests that offer tools). */
  modelRequests(): RecordedRequest[] {
    return this.requests.filter((request) => request.kind === 'model');
  }

  /** The newest agent-loop request. Fails when there is none. */
  lastModelRequest(): RecordedRequest & { view: RequestView } {
    const last = this.modelRequests().at(-1);
    assert.ok(last?.view, 'the fake received no model request');
    return last as RecordedRequest & { view: RequestView };
  }

  /**
   * Every test that runs an agent calls this: the model traffic reached this fake, with the fake
   * key, so it cannot have gone to a real provider.
   */
  assertReceivedModelRequest(): void {
    assert.deepEqual(this.routerErrors, [], 'the router of the fake threw');
    assert.ok(this.modelRequests().length > 0, 'the fake received no model request');
    const foreign = this.requests.filter((request) => request.kind !== 'other' && !request.usedFakeKey);
    assert.equal(foreign.length, 0, 'a request reached the fake without the fake API key');
  }

  /** Stop listening and drop open connections. */
  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    // Decoded as a whole: a multi-byte character may be split between two chunks.
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const path = (request.url ?? '').split('?')[0] ?? '';
    const record: RecordedRequest = {
      method: request.method ?? '',
      path: request.url ?? '',
      kind: 'other',
      usedFakeKey:
        request.headers['x-api-key'] === FAKE_API_KEY && request.headers.authorization === undefined,
      tools: [],
      messages: [],
      body: {},
    };
    this.requests.push(record);

    if (request.method === 'POST' && path === '/v1/messages') {
      await this.answerMessages(record, parseBody(raw), response);
    } else if (request.method === 'POST' && path === '/v1/messages/count_tokens') {
      record.kind = 'count_tokens';
      sendJson(response, 200, { input_tokens: FAKE_USAGE.inputTokens });
    } else if (request.method === 'HEAD') {
      // The CLI probes HEAD /api/hello before its first request.
      response.writeHead(200);
      response.end();
    } else {
      sendJson(response, 200, {});
    }
  }

  /** Ask the router. A router that throws must fail the test at once, not start the CLI's retries. */
  private async route(view: RequestView): Promise<FakeReply> {
    try {
      return await this.router(view);
    } catch (error) {
      this.routerErrors.push(error);
      return say(`the fake router failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async answerMessages(
    record: RecordedRequest,
    body: RawBody,
    response: http.ServerResponse,
  ): Promise<void> {
    const view = viewRequest(body);
    record.view = view;
    record.model = body.model;
    record.tools = view.tools;
    record.messages = body.messages ?? [];
    record.body = body;
    // Requests without tools are the CLI's own side requests; a router never sees them.
    record.kind = view.tools.length > 0 ? 'model' : 'auxiliary';
    const chosen = record.kind === 'model' ? await this.route(view) : undefined;

    if (isFailure(chosen)) {
      record.reply = chosen;
      const { status, type, message } = chosen.failure;
      sendJson(response, status, { type: 'error', error: { type, message } });
      return;
    }
    const fallback = say(record.kind === 'model' ? 'default reply' : 'ok');
    const said = isMetered(chosen) ? chosen.blocks : chosen;
    const blocks = said === undefined ? [fallback] : Array.isArray(said) ? said : [said];
    const usage = isMetered(chosen) ? chosen.usage : FAKE_USAGE;
    record.reply = blocks;
    record.usage = usage;
    this.messageCounter += 1;
    const id = `msg_fake_${String(this.messageCounter).padStart(4, '0')}`;
    const model = body.model ?? '';
    if (body.stream === true) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (const event of streamEvents(blocks, model, id, usage)) {
        response.write(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      response.end();
      return;
    }
    sendJson(response, 200, {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: blocks,
      stop_reason: blocks.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: apiUsage(usage),
    });
  }
}

function parseBody(raw: string): RawBody {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as RawBody) : {};
  } catch {
    return {};
  }
}

function sendJson(response: http.ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

// ----------------------------------------------------------------------------- test directories

/** Directories of one real-binary test, all under one temporary root. */
export type TestDirs = {
  root: string;
  /** HOME of the agent process. */
  home: string;
  /** A fresh agent configuration directory, so no real settings file can load. */
  config: string;
  /** The session's working directory. */
  project: string;
  /** A directory outside the working directory. */
  outside: string;
  /** A directory tests declare protected. */
  secret: string;
};

/**
 * Create the directory layout under a fresh temporary root. Paths are canonical (no symlinks),
 * because the CLI compares canonical paths.
 */
export function makeTestDirs(prefix = 'bridge-agent-'): TestDirs {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const dirs: TestDirs = {
    root,
    home: join(root, 'home'),
    config: join(root, 'config'),
    project: join(root, 'project'),
    outside: join(root, 'outside'),
    secret: join(root, 'secret'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return dirs;
}

/** How long the name of a scratch directory of the Claude CLI gets before it is cut. */
const SCRATCH_NAME_LIMIT = 200;

/**
 * The name of the scratch directory the Claude CLI keeps for a working directory (measured for
 * Claude Code 2.1.336, whose code says the same): the path with a dash in place of every UTF-16
 * code unit that is not an ASCII letter or digit. A name of more than 200 characters is cut
 * there and followed by a dash and a hash of the whole path: the 32-bit sum that takes each code
 * unit in turn as `31 * sum + unit`, without its sign, in base 36.
 *
 * @param realPath The working directory with symbolic links resolved, as the CLI takes it.
 */
export function claudeScratchName(realPath: string): string {
  const name = realPath.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= SCRATCH_NAME_LIMIT) return name;
  let sum = 0;
  for (let index = 0; index < realPath.length; index += 1) {
    sum = ((sum << 5) - sum + realPath.charCodeAt(index)) | 0;
  }
  return `${name.slice(0, SCRATCH_NAME_LIMIT)}-${Math.abs(sum).toString(36)}`;
}

/**
 * Where the Claude CLI keeps its scratch directories, one per working directory: a place outside
 * every directory a test controls, shared by all Claude sessions of the user. Undefined where a
 * process has no user id.
 */
export function claudeScratchRoot(): string | undefined {
  const uid = process.getuid?.();
  return uid === undefined ? undefined : `/tmp/claude-${uid}`;
}

/**
 * Remove a test's directories, and with them the scratch directory the Claude CLI keeps for the
 * working directory of the test (`claudeScratchName`), which it makes when it first runs a
 * command there (measured). Nothing else below the scratch root is touched: other sessions keep
 * their directories there.
 *
 * One thing of a test therefore stays there on macOS (measured): a process that ends within a
 * second of its start leaves the directory in which it was trying whether file watching works,
 * `fswatch-probe-` and twelve hexadecimal digits drawn at random, holding one file of one byte.
 * A process that lives three seconds longer has removed it itself. The name tells nothing of
 * the process, so no test can know its own: `removeAbandonedProbes` removes such a directory
 * once it is certain that nobody uses it.
 *
 * @param scratchRoot Where the CLI keeps its scratch directories. Only a test hands in another
 *   place than `claudeScratchRoot()`.
 */
export function removeTestDirs(dirs: TestDirs, scratchRoot: string | undefined = claudeScratchRoot()): void {
  // Looked up while the working directory is still there: the CLI names its scratch directory
  // after the real path. A path that is not absolute names none, and must not name the root.
  const project = isAbsolute(dirs.project) ? realPathOrAsWritten(dirs.project) : undefined;
  rmSync(dirs.root, { recursive: true, force: true });
  if (scratchRoot === undefined || project === undefined) return;
  rmSync(join(scratchRoot, claudeScratchName(project)), { recursive: true, force: true });
}

function realPathOrAsWritten(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * How long a probe directory must have been left alone before it counts as abandoned. A process
 * of the Claude CLI that tries whether file watching works writes the file of its directory
 * again every 100 ms, gives up after five seconds at the latest and then removes the directory
 * itself (measured; the code of Claude Code 2.1.336 says the same, and a probe that works is
 * over in less than a second). A minute is twelve times the longest a probe lasts: a file that
 * was not written for that long belongs to a process that ended before it could remove its
 * directory, not to one that is slow or was held up for a moment.
 */
export const PROBE_ABANDONED_MS = 60_000;

/** The name of a probe directory of the Claude CLI: `fswatch-probe-` and twelve hexadecimal digits. */
const PROBE_NAME = /^fswatch-probe-[0-9a-f]{12}$/;

/**
 * Remove the probe directories below the scratch root of the Claude CLI that nobody uses any
 * more. A process that ends while it tries whether file watching works leaves its directory
 * there (see `removeTestDirs`), and real-binary tests end many processes that early.
 *
 * A probe directory is a directory of that name which holds its one file, `probe`, and nothing
 * else, or nothing at all (left by a process that ended before it had made the file). It is
 * removed when the file, or the directory that holds nothing, was last written
 * `PROBE_ABANDONED_MS` ago or longer. A younger one is never touched: a process of any Claude
 * session of the user may be using it. Neither is one whose age cannot be told, nor anything
 * else below the scratch root, whatever its name. What cannot be read or removed stays as it
 * is, and nothing is thrown.
 *
 * @param scratchRoot Where the CLI keeps its scratch directories. Only a test hands in another
 *   place than `claudeScratchRoot()`.
 * @param now The time ages are counted from, in epoch milliseconds. With a value that is no
 *   number, no age can be told.
 * @returns The names of the directories that were removed.
 */
export function removeAbandonedProbes(
  scratchRoot: string | undefined = claudeScratchRoot(),
  now: number = Date.now(),
): string[] {
  if (scratchRoot === undefined) return [];
  let names: string[];
  try {
    names = readdirSync(scratchRoot);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names.filter((entry) => PROBE_NAME.test(entry))) {
    const directory = join(scratchRoot, name);
    const file = join(directory, 'probe');
    try {
      // Looked at by its own name, never through a link that stands under it.
      if (!lstatSync(directory).isDirectory()) continue;
      const held = readdirSync(directory);
      if (held.length > 1 || (held.length === 1 && held[0] !== 'probe')) continue;
      const written = lstatSync(held.length === 0 ? directory : file);
      if (held.length === 1 && !written.isFile()) continue;
      // Only an age that is known to be long enough counts: one that is no number does not.
      const abandoned = now - written.mtimeMs >= PROBE_ABANDONED_MS;
      if (!abandoned) continue;
      // One name at a time, and the directory only once it is empty: nothing that was not
      // looked at goes with it.
      if (held.length === 1) unlinkSync(file);
      rmdirSync(directory);
      removed.push(name);
    } catch {
      // Gone in the meantime, or not to be read or removed: it stays as it is.
    }
  }
  return removed;
}

/**
 * What the command sandbox of the Claude CLI leaves in a working directory on Linux when its
 * process ends, by path (measured for Claude Code 2.1.336, docs/probes.md): in the git directory
 * of a repository, from the start of the process, five empty directories and a file of no
 * bytes; and once a command has run, `.claude` with an empty `.cc-writes` in it. Nothing else
 * counts as left behind by the sandbox: no other name, and no file of no bytes elsewhere. A
 * driver removes what its session found missing when the session has ended, so what a test
 * finds of these afterwards is what was there before.
 */
export const SANDBOX_LEFTOVERS: readonly string[] = [
  '.claude',
  '.claude/.cc-writes',
  '.git/NOTES_MERGE_WORKTREE',
  '.git/branches',
  '.git/config.worktree',
  '.git/glab-cli',
  '.git/remotes',
  '.git/worktrees',
];

/** The one of `SANDBOX_LEFTOVERS` that is a file; the others are directories. */
const LEFTOVER_FILE = '.git/config.worktree';

/**
 * Which of `SANDBOX_LEFTOVERS` stand in a directory at this moment, each with what it is: `/`
 * behind a directory, `@` behind a link, and behind a file the bytes it holds.
 */
export function sandboxLeftoversIn(directory: string): string[] {
  return SANDBOX_LEFTOVERS.flatMap((path) => {
    try {
      const stat = lstatSync(join(directory, path));
      if (stat.isDirectory()) return [`${path}/`];
      return [stat.isSymbolicLink() ? `${path}@` : `${path} (${stat.size})`];
    } catch {
      return [];
    }
  });
}

/**
 * Do in a directory what the sandbox does there on Linux, for a test that plays the process
 * itself: make each of `SANDBOX_LEFTOVERS` that is missing, the ones of the git directory only
 * where a git directory is there.
 */
export function makeSandboxLeftovers(directory: string): void {
  const isDirectory = (path: string): boolean => existsSync(path) && lstatSync(path).isDirectory();
  for (const path of SANDBOX_LEFTOVERS) {
    const place = join(directory, path);
    if (existsSync(place)) continue;
    if (path.startsWith('.git/') && !isDirectory(join(directory, '.git'))) continue;
    if (path === LEFTOVER_FILE) writeFileSync(place, '');
    else mkdirSync(place, { recursive: true });
  }
}

/** Fixed search path for agent processes in tests: system directories only. */
export const TEST_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/** The allowlisted base environment of a test's agent process. Nothing comes from `process.env`. */
export function testBaseEnv(dirs: TestDirs): BaseEnv {
  return { path: TEST_PATH, home: dirs.home, tmpdir: realpathSync(tmpdir()) };
}

/**
 * Run `git` for a test, in a directory of the test, and return what it printed. Nothing of the
 * machine goes into what it makes: the search path is `TEST_PATH`, the home directory is the
 * test's, no configuration of the system or of a user is read, and every commit carries the
 * same synthetic author and date.
 * @throws when `git` fails or does not run at all.
 */
export function testGit(dirs: TestDirs, cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: TEST_PATH,
      HOME: dirs.home,
      LANG: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.com',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
  });
}

// ----------------------------------------------------------------------------- process hygiene

/** One live row of the process table. */
export type ProcessRow = { pid: number; ppid: number; pgid: number; command: string };

const PS_ENV = { PATH: '/usr/bin:/bin', LANG: 'C' } as const;

/**
 * Read the process table, without processes that have exited and only wait to be reaped.
 * Independent of any driver's own sampling on purpose.
 */
export function processTable(): ProcessRow[] {
  const columns = ['pid=', 'ppid=', 'pgid=', 'stat=', 'command='].flatMap((column) => ['-o', column]);
  const output = execFileSync('ps', ['-A', ...columns], { encoding: 'utf8', env: PS_ENV, timeout: 10_000 });
  const rows: ProcessRow[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null || match[4]?.startsWith('Z')) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      command: match[5] ?? '',
    });
  }
  return rows;
}

/** Every process below `rootPid`, found by following parent links. */
export function descendantsOf(rootPid: number, table: readonly ProcessRow[] = processTable()): ProcessRow[] {
  const found: ProcessRow[] = [];
  const queue = [rootPid];
  for (let parent = queue.shift(); parent !== undefined; parent = queue.shift()) {
    for (const row of table) {
      if (row.ppid !== parent || found.includes(row)) continue;
      found.push(row);
      queue.push(row.pid);
    }
  }
  return found;
}

/** Processes started below this test process that are still running, without the `ps` that looked. */
export function strayProcesses(table: readonly ProcessRow[] = processTable()): ProcessRow[] {
  return descendantsOf(process.pid, table).filter((row) => !/^(\S*\/)?ps\b/.test(row.command));
}

/**
 * Kill processes and the process groups they belong to. Used in teardown only, after the checks
 * ran. The group of this test process is never signalled: a stray process that still shares it is
 * killed by pid alone.
 */
export function killProcesses(
  rows: readonly ProcessRow[],
  table: readonly ProcessRow[] = processTable(),
): void {
  const ownGroup = table.find((row) => row.pid === process.pid)?.pgid;
  const targets = new Set<number>();
  for (const row of rows) {
    targets.add(row.pid);
    if (ownGroup !== undefined && row.pgid !== ownGroup && row.pgid > 1) targets.add(-row.pgid);
  }
  for (const target of targets) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

/**
 * A `sleep` that no other process on the machine runs: digits drawn for this call follow
 * `seconds`. A test that looks for it in the whole process table finds its own command alone,
 * also while the same tests run a second time on the machine.
 * @param seconds How long to sleep at least, as a decimal with a fraction such as `5.1`. The
 *   digits make it longer by less than one unit of its last digit.
 */
export function uniqueSleep(seconds: string): { command: string; ms: number } {
  const duration = `${seconds}${randomInt(1_000, 10_000)}`;
  return { command: `sleep ${duration}`, ms: Number(duration) * 1_000 };
}

/**
 * Wait for a condition that no event announces (a file appearing, a process starting), with a
 * hard deadline. Awaitable events must be awaited instead of polled.
 */
export async function eventually<T>(
  probe: () => T | undefined | false,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// ----------------------------------------------------------------------------- recorders

/** One line a driver logged. */
export type LogEntry = {
  level: 'info' | 'warn' | 'error';
  message: string;
  fields?: Record<string, unknown>;
};

/** A logger that keeps what it is told, for assertions. */
export function recordingLogger(): Logger & { readonly entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const at =
    (level: LogEntry['level']) =>
    (message: string, fields?: Record<string, unknown>): void => {
      entries.push({ level, message, ...(fields === undefined ? {} : { fields }) });
    };
  return { entries, info: at('info'), warn: at('warn'), error: at('error') };
}

/** Decides a permission request in a test. The default approves everything. */
export type TestDecide = (
  request: PermissionRequest,
  signal: AbortSignal,
) => PermissionDecision | Promise<PermissionDecision>;

/** A session opened by a {@link Bench}, with everything it reported so far. */
export type RunningSession = {
  session: AgentSession;
  /** Every event so far, in order. */
  readonly events: AgentEvent[];
  /** Every permission request the host received, in order. */
  readonly requests: PermissionRequest[];
  /**
   * The events of the next turn: everything not yet taken, up to and including the next
   * `turn_end` or `fatal`. Rejects when the events end first or the deadline passes.
   */
  turn(timeoutMs?: number): Promise<AgentEvent[]>;
  /** Resolves when the events iterable has ended. */
  readonly ended: Promise<void>;
};

/** What a test chooses when it opens a session. Everything else is a fixed, synthetic default. */
export type OpenOptions = {
  dirs: TestDirs;
  /** The complete environment of the agent process, built from an allowlist. */
  env: Record<string, string>;
  fence?: Partial<Omit<Fence, 'cwd'>>;
  model?: string;
  effort?: string;
  instructions?: string;
  resume?: string;
  decide?: TestDecide;
};

/** Model name tests pass; the fake accepts any. */
export const TEST_MODEL = 'claude-test-model';
/** Text tests append to the system prompt, to find it again in the model request. */
export const TEST_INSTRUCTIONS = 'BRIDGE-TEST-INSTRUCTIONS: answer briefly.';

/** A session that outlives this is stopped, so a stuck test fails instead of hanging. */
const SESSION_HARD_TIMEOUT_MS = 50_000;
const TURN_TIMEOUT_MS = 30_000;

function collectEvents(session: AgentSession): Pick<RunningSession, 'events' | 'turn' | 'ended'> {
  const events: AgentEvent[] = [];
  let cursor = 0;
  let over = false;
  let wake: (() => void) | undefined;
  const ended = (async () => {
    try {
      for await (const event of session.events) {
        events.push(event);
        wake?.();
      }
    } finally {
      over = true;
      wake?.();
    }
  })();
  const turn = async (timeoutMs = TURN_TIMEOUT_MS): Promise<AgentEvent[]> => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      wake?.();
    }, timeoutMs);
    try {
      for (;;) {
        const end = events.findIndex(
          (event, index) => index >= cursor && (event.type === 'turn_end' || event.type === 'fatal'),
        );
        if (end !== -1) {
          const taken = events.slice(cursor, end + 1);
          cursor = end + 1;
          return taken;
        }
        const seen = JSON.stringify(events.slice(cursor));
        if (over) throw new Error(`the events ended before the turn did; seen: ${seen}`);
        if (timedOut) throw new Error(`no turn end within ${timeoutMs} ms; seen: ${seen}`);
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      clearTimeout(timer);
    }
  };
  return { events, turn, ended };
}

// ----------------------------------------------------------------------------- the bench

/**
 * Everything one real-binary test starts. `teardown` closes it all and then fails the test when a
 * process it started is still running (after killing it), so no test can leak a process. It also
 * removes the directories of the test, and from the scratch directory of the Claude CLI the
 * probe directories that nobody uses any more, whichever test or run left them
 * (`removeAbandonedProbes`).
 */
export class Bench {
  private readonly allDirs: TestDirs[] = [];
  private readonly fakes: FakeAnthropic[] = [];
  private readonly sessions: AgentSession[] = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly watchedGroups = new Set<number>();
  private readonly scratchRoot: string | undefined;

  /**
   * @param scratchRoot Where the Claude CLI keeps its scratch directories. Only a test of the
   *   bench itself hands in another place than `claudeScratchRoot()`.
   */
  constructor(scratchRoot: string | undefined = claudeScratchRoot()) {
    this.scratchRoot = scratchRoot;
  }

  /** A fresh directory layout, removed at teardown. */
  dirs(): TestDirs {
    const dirs = makeTestDirs();
    this.allDirs.push(dirs);
    return dirs;
  }

  /** A fake model server, closed at teardown. */
  async fake(router?: FakeRouter): Promise<FakeAnthropic> {
    const fake = await FakeAnthropic.start(router);
    this.fakes.push(fake);
    return fake;
  }

  /** Open a session of `driver` with synthetic defaults and start collecting its events. */
  async open(driver: AgentDriver, options: OpenOptions): Promise<RunningSession> {
    const requests: PermissionRequest[] = [];
    const decide = options.decide ?? (() => ({ allow: true }));
    const host: DriverHost = {
      decide: async (request, signal) => {
        requests.push(request);
        return decide(request, signal);
      },
    };
    const session = await driver.open(
      {
        sessionId: 'session-0001',
        agent: driver.agent,
        mode: 'ask',
        fence: {
          cwd: options.dirs.project,
          allowWrite: [],
          allowedDomains: [],
          protectedPaths: [],
          secretNames: [],
          ...options.fence,
        },
        model: options.model ?? TEST_MODEL,
        ...(options.effort === undefined ? {} : { effort: options.effort }),
        instructions: options.instructions ?? TEST_INSTRUCTIONS,
        ...(options.resume === undefined ? {} : { resume: options.resume }),
        env: options.env,
      },
      host,
    );
    this.sessions.push(session);
    const timer = setTimeout(() => void session.close(), SESSION_HARD_TIMEOUT_MS);
    timer.unref();
    this.timers.push(timer);
    return { session, requests, ...collectEvents(session) };
  }

  /**
   * Remember the process groups running below this test right now. Teardown proves they are gone,
   * also the ones whose parent died first and that no parent link leads to any more.
   */
  observeProcesses(): ProcessRow[] {
    const table = processTable();
    const own = table.find((row) => row.pid === process.pid)?.pgid;
    const rows = strayProcesses(table);
    for (const row of rows) if (row.pgid !== own) this.watchedGroups.add(row.pgid);
    return rows;
  }

  private leftovers(): ProcessRow[] {
    const table = processTable();
    const stray = new Set(strayProcesses(table));
    return table.filter((row) => stray.has(row) || this.watchedGroups.has(row.pgid));
  }

  /** Close everything this test opened, then fail if a process it started is still running. */
  async teardown(): Promise<void> {
    for (const timer of this.timers.splice(0)) clearTimeout(timer);
    this.observeProcesses();
    await Promise.all(this.sessions.splice(0).map((session) => session.close()));
    const left = this.leftovers();
    killProcesses(left);
    this.watchedGroups.clear();
    await Promise.all(this.fakes.splice(0).map((fake) => fake.close()));
    for (const dirs of this.allDirs.splice(0)) removeTestDirs(dirs, this.scratchRoot);
    removeAbandonedProbes(this.scratchRoot);
    assert.deepEqual(
      left.map((row) => `${row.pid} ${row.command.slice(0, 80)}`),
      [],
      'processes were still running after every session was closed',
    );
  }
}

/** A command that must succeed on a machine that can do what a test needs. */
type Probe = readonly [string, readonly string[]];

/** What a machine can or cannot do, with the reason when it cannot. */
export type MachineCheck = { ok: true } | { ok: false; reason: string };

/**
 * What the agent needs before it can run any command. On Linux it starts every command inside
 * bubblewrap, also with the file sandbox off: keeping its credentials away from commands puts
 * them in a PID namespace of their own, and it refuses to run one without that.
 */
const COMMAND_PROBES: Readonly<Record<string, readonly Probe[]>> = {
  darwin: [],
  linux: [
    ['bwrap', ['--ro-bind', '/', '/', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', 'true']],
    ['socat', ['-V']],
  ],
};

/**
 * What the OS sandbox needs on top of that. On Linux the sandbox makes a user namespace of its own
 * inside bubblewrap, which a machine can forbid while bubblewrap itself still works.
 */
const SANDBOX_PROBES: Readonly<Record<string, readonly Probe[]>> = {
  darwin: [['/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']]],
  linux: [
    [
      'bwrap',
      [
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
    ],
  ],
};

function runProbes(probes: readonly Probe[] | undefined): MachineCheck {
  if (probes === undefined) return { ok: false, reason: `nothing is known about ${process.platform}` };
  for (const [command, args] of probes) {
    try {
      execFileSync(command, [...args], { env: PS_ENV, timeout: 10_000, stdio: 'ignore' });
    } catch (error) {
      const why = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
      return { ok: false, reason: `${command} does not run (${why})` };
    }
  }
  return { ok: true };
}

/**
 * Whether the agent can run a shell command on this machine at all, asked of the OS directly and
 * not through an agent.
 */
export function commandsRun(): MachineCheck {
  return runProbes(COMMAND_PROBES[process.platform]);
}

/**
 * Whether a sandboxed no-op runs on this machine, asked of the OS directly and not through an
 * agent: a driver that breaks its own sandbox must fail the sandbox tests, not skip them.
 */
export function sandboxedNoOpRuns(): MachineCheck {
  const commands = commandsRun();
  return commands.ok ? runProbes(SANDBOX_PROBES[process.platform]) : commands;
}

/**
 * Whether `git` runs on this machine, found in the system directories that the commands of a
 * test's agent search first. Where it does not, a test leaves out what needs it.
 */
export function gitRuns(): MachineCheck {
  return runProbes([['git', ['--version']]]);
}

/** Whether a program of that name is on the search path that agent processes of a test get. */
export function hasProgram(name: string): boolean {
  return TEST_PATH.split(':').some((directory) => existsSync(join(directory, name)));
}

/** Whether the environment says this machine must be able to run every test (CI sets it). */
export function sandboxRequired(): boolean {
  return process.env.BRIDGE_REQUIRE_SANDBOX === '1';
}

/**
 * The `skip` option of a test that needs `check`. Where the sandbox is required nothing is
 * skipped: the test runs and fails, so a machine that lost its sandbox cannot turn the security
 * tests into silent skips.
 */
export function skipUnless(check: MachineCheck, what: string): string | false {
  if (check.ok || sandboxRequired()) return false;
  return `${what} does not work on this machine: ${check.reason}`;
}
