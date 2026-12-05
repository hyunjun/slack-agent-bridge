import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { loadDenyList, scanText } from '../../scripts/check-no-personal.ts';

// Samples are assembled from parts so this file does not trip the scanner it tests.
const join2 = (...parts: string[]) => parts.join('');

function rules(text: string, denyList: string[] = []): string[] {
  return scanText('sample.txt', text, denyList).map((finding) => finding.rule);
}

describe('check-no-personal: secrets', () => {
  it('flags Slack bot and app tokens', () => {
    assert.deepEqual(rules(join2('token=', 'xo', 'xb-', '1234567890-abcdefghij')), ['slack-token']);
    assert.deepEqual(rules(join2('xa', 'pp-', '1-A0000000001-1234567890-abcdef')), ['slack-app-token']);
  });

  it('flags AWS access key IDs and Bedrock API keys', () => {
    assert.deepEqual(rules(join2('AK', 'IA', 'ABCDEFGHIJKLMNOP')), ['aws-access-key-id']);
    assert.deepEqual(rules(join2('AB', 'SK', 'abcdefghijklmnopqrstuvwxyz0123')), ['bedrock-api-key']);
    assert.deepEqual(rules(join2('bedrock-api-', 'key-', 'abcdefghijklmnopqrstuvwxyz')), ['bedrock-api-key']);
  });

  it('flags OpenAI-style keys', () => {
    assert.deepEqual(rules(join2('s', 'k-', 'proj-abcdefghijklmnopqrstuvwxyz')), ['openai-api-key']);
  });

  it('masks the middle of what it reports', () => {
    const secret = join2('xo', 'xb-', '1234567890-abcdefghij');
    const [finding] = scanText('sample.txt', secret);
    assert.ok(finding);
    assert.ok(!finding.excerpt.includes('1234567890'));
    assert.equal(finding.line, 1);
  });
});

describe('check-no-personal: personal data', () => {
  it('flags real home-directory paths and accepts placeholders', () => {
    assert.deepEqual(rules(join2('/Us', 'ers/', 'somebody/projects')), ['home-directory-path']);
    assert.deepEqual(rules(join2('/ho', 'me/', 'somebody/projects')), ['home-directory-path']);
    assert.deepEqual(rules(join2('/Us', 'ers/', 'you/projects')), []);
    assert.deepEqual(rules(join2('/ho', 'me/', 'runner/work')), []);
  });

  it('flags e-mail addresses outside the allowed domains', () => {
    assert.deepEqual(rules(join2('someone', '@', 'gmail.com')), ['email-address']);
    assert.deepEqual(rules(join2('someone', '@', 'example.com')), []);
    assert.deepEqual(rules(join2('1+someone', '@', 'users.noreply.github.com')), []);
  });

  it('flags real-looking Slack IDs and accepts synthetic ones', () => {
    assert.deepEqual(rules(join2('U', '04AB12CD9Z')), ['slack-id']);
    assert.deepEqual(rules(join2('T', '9XK2LQ7PM')), ['slack-id']);
    assert.deepEqual(rules('U0000000001 C0000000002 T0000000003'), []);
    assert.deepEqual(rules('C0TESTCHANNEL1'), []);
  });

  it('does not flag ordinary upper-case words or lower-case hashes', () => {
    assert.deepEqual(rules('UNLICENSED DISABLE_AUTOUPDATER CLAUDE_CODE_USE_BEDROCK'), []);
    assert.deepEqual(rules('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'), []);
  });

  it('reports the line number of each finding', () => {
    const text = ['clean line', join2('mail someone', '@', 'gmail.com'), 'clean again'].join('\n');
    const [finding] = scanText('sample.txt', text);
    assert.equal(finding?.line, 2);
  });
});

describe('check-no-personal: deny list', () => {
  it('flags listed strings case-insensitively', () => {
    assert.deepEqual(rules('host is My-Laptop.local', ['my-laptop']), ['deny-list']);
    assert.deepEqual(rules('nothing here', ['my-laptop']), []);
  });

  it('loads entries from a file, skipping blanks and comments', () => {
    const dir = mkdtempSync(join(tmpdir(), 'denylist-'));
    try {
      const file = join(dir, 'denylist.txt');
      writeFileSync(file, '# names\n  first entry  \n\nsecond\n');
      assert.deepEqual(loadDenyList(file), ['first entry', 'second']);
      assert.deepEqual(loadDenyList(join(dir, 'missing.txt')), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
