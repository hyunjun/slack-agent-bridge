# Agent instructions for this repository

A small daemon that bridges chat threads (Slack, Discord, or both on one machine) to Claude Code and
Codex CLI sessions running on the same machine. One daemon per machine and one bot per chat service
of that machine; there is no central server.

## Commands

- `npm run verify` runs lint, typecheck, the personal-data scan and every automated test. Run it before
  saying a change is done, and report failures with their output.
- `npm test` runs the fast tests only.
- `npm run test:contract` runs the tests that start the real agent binaries and the real daemon
  (`test/contract/`, `test/security/`, `test/e2e/`), one file at a time, against stand-ins for Slack
  and the model.

## Rules

1. **No change without tests.** A bug fix starts with a failing test, placed with the module's own
   tests, or under `test/scenarios/regressions/` when the behaviour spans modules.
2. **Tests are hermetic.** They never call real Slack, real Discord or a real model. A child process gets an
   environment built from an allowlist, never a copy of the parent environment. The one call of a
   real model is `doctor --live`, and it runs only when a person asks for it.
3. **This repository is public.** Never commit tokens, webhook addresses, real Slack or Discord IDs,
   real names, hostnames, home-directory paths or recorded payloads. Fixtures use synthetic IDs such
   as `U0000000001` (Slack) and `100000000000000001` (Discord: eight zeros in a row). A token-shaped
   text is never written out: a test assembles it from parts, a document writes `<token>`. The scan
   takes every stand-alone number of 17 to 20 digits for a Discord ID, so such a number is written as
   an expression. `npm run check:personal` catches some of this; it does not replace care.
4. **TypeScript runs through Node's type stripping.** No enums, namespaces or parameter properties.
   Import with explicit `.ts` extensions and use `import type` for types.
5. **Core code does no I/O.** `src/core/` imports no SDK; everything external sits behind an interface
   in `src/ports.ts` and is injected.
6. **Security-relevant behaviour changes only together with a test**: authorization, policy decisions,
   the child-process environment, protected paths, approvals and text sent to chat. Decision tables
   live with the module in `test/unit/`; invariants that need the real agent binaries live in
   `test/security/`.
7. **The core knows no chat service.** Sizes, markup, the rule that makes an agent's text harmless, the
   shape of a mention, the sentences that name where a task is started, how a click that needs confirmation is confirmed
   (the service's dialog or a second tap) and what the bridge is told of
   the service (whether a message id is a time, whether a deletion names its author, whether a mention
   added by an edit notifies) come from the chat profile (`src/core/profile.ts`; Slack's there, Discord's
   in `src/core/profile-discord.ts`), which the daemon names once, in `src/chat.ts`: the one module
   that turns the configured chat service into its adapter, chat profile and owner. A new consumer of
   the renderer gets a link in `test/unit/profile-wiring.test.ts` and a name in
   `test/unit/profile-guard.test.ts`; a change to a builder passes
   `test/unit/profile-conformance.test.ts` under every chat profile. An adapter that asks a judge of
   `src/core/cards.ts` names the limits of its own chat profile in the call.
