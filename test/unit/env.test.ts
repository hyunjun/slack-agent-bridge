import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { assertBedrockOnly, buildChildEnv } from '../../src/adapters/env.ts';

const base = { path: '/usr/bin:/bin', home: '/tmp/agent-home', tmpdir: '/tmp/agent-tmp' };

describe('buildChildEnv', () => {
  const poisoned = [
    'AWS_BEARER_TOKEN_BEDROCK',
    'SLACK_BOT_TOKEN',
    'DISCORD_BOT_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'BRIDGE_TEST_POISON',
  ];
  const saved = new Map<string, string | undefined>();

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
  });

  it('contains only the base variables when nothing is added', () => {
    assert.deepEqual(buildChildEnv(base), {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/agent-home',
      TMPDIR: '/tmp/agent-tmp',
      LANG: 'en_US.UTF-8',
    });
  });

  it('never copies the parent environment', () => {
    for (const key of poisoned) {
      saved.set(key, process.env[key]);
      process.env[key] = 'poison-from-parent';
    }
    const env = buildChildEnv(base, { AWS_REGION: 'us-east-1' });
    for (const key of poisoned) assert.equal(key in env, false, `${key} leaked from the parent`);
    assert.equal(Object.values(env).includes('poison-from-parent'), false);
    assert.deepEqual(Object.keys(env).sort(), ['AWS_REGION', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
  });

  it('adds the user under both conventional names', () => {
    const env = buildChildEnv({ ...base, user: 'agent', lang: 'ko_KR.UTF-8' });
    assert.equal(env.USER, 'agent');
    assert.equal(env.LOGNAME, 'agent');
    assert.equal(env.LANG, 'ko_KR.UTF-8');
  });

  it('passes variables the caller adds on purpose', () => {
    const env = buildChildEnv(base, { CLAUDE_CONFIG_DIR: '/state/claude-home', AWS_REGION: 'us-east-1' });
    assert.equal(env.CLAUDE_CONFIG_DIR, '/state/claude-home');
    assert.equal(env.AWS_REGION, 'us-east-1');
  });

  it('refuses variables that must never reach an agent', () => {
    for (const key of [
      'SLACK_BOT_TOKEN',
      'SLACK_APP_TOKEN',
      'DISCORD_BOT_TOKEN',
      'DISCORD_WEBHOOK_URL',
      'DISCORD_APPLICATION_ID',
      'DISCORD_TOKEN',
      'DISCORD_CLIENT_SECRET',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'NPM_TOKEN',
      'SSH_AUTH_SOCK',
    ]) {
      assert.throws(() => buildChildEnv(base, { [key]: 'value' }), new RegExp(key), key);
    }
  });
});

describe('assertBedrockOnly', () => {
  it('accepts a Bedrock environment', () => {
    assert.doesNotThrow(() =>
      assertBedrockOnly(buildChildEnv(base, { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1' })),
    );
  });

  it('rejects credentials for other providers and names them', () => {
    for (const key of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
    ]) {
      assert.throws(() => assertBedrockOnly(buildChildEnv(base, { [key]: 'value' })), new RegExp(key), key);
    }
  });
});
