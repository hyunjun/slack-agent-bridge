# Agent instructions for this repository

A small daemon that bridges Slack threads to Claude Code and Codex CLI sessions running on the same
machine. One daemon and one Slack app per machine; there is no central server.

## Commands

- `npm run verify` runs lint, typecheck, the personal-data scan and every automated test. Run it before
  saying a change is done, and report failures with their output.
- `npm test` runs the fast tests only.

## Rules

1. **No change without tests.** A bug fix starts with a failing test under `test/scenarios/regressions/`.
2. **Tests are hermetic.** They never call real Slack or a real model. A child process gets an
   environment built from an allowlist, never a copy of the parent environment. Live tests live under
   `test/live/` and run only when a person asks for them.
3. **This repository is public.** Never commit tokens, real Slack IDs, real names, hostnames,
   home-directory paths or recorded payloads. Fixtures use synthetic IDs such as `U0000000001`.
   `npm run check:personal` catches some of this; it does not replace care.
4. **TypeScript runs through Node's type stripping.** No enums, namespaces or parameter properties.
   Import with explicit `.ts` extensions and use `import type` for types.
5. **Core code does no I/O.** `src/core/` imports no SDK; everything external sits behind an interface
   in `src/ports.ts` and is injected.
6. **Security-relevant behaviour changes together with a test** under `test/security/`: authorization,
   policy decisions, the child-process environment, protected paths and approvals.
