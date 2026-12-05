import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { loadDenyList, main, scanText } from '../../scripts/check-no-personal.ts';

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

describe('check-no-personal: files named on the command line', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'check-personal-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function file(name: string, content: string): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  }

  /** Run the check on the given paths without the owner's private deny list. */
  function run(paths: string[], denyList: string[] = []): { status: number; output: string } {
    const lines: string[] = [];
    const status = main(paths, { denyList, report: (line) => lines.push(line) });
    return { status, output: lines.join('\n') };
  }

  it('passes files that hold nothing personal', () => {
    assert.deepEqual(run([file('a.md', 'clean\n'), file('b.ts', 'const id = "U0000000001";\n')]), {
      status: 0,
      output: '',
    });
  });

  it('fails on a finding and reports where it is', () => {
    const path = file('a.md', ['clean', join2('mail someone', '@', 'gmail.com')].join('\n'));
    const { status, output } = run([path]);
    assert.equal(status, 1);
    assert.ok(output.includes(`${path}:2  email-address`), output);
  });

  it('fails when a named file does not exist, instead of looking clean', () => {
    const missing = join(dir, 'mistyped.ts');
    const { status, output } = run([file('a.md', 'clean\n'), missing]);
    assert.equal(status, 1);
    assert.ok(output.includes(`${missing}  not-scanned  no such file`), output);
    assert.match(output, /1 path\(s\) could not be scanned/);
  });

  it('fails when the only named file does not exist', () => {
    assert.equal(run([join(dir, 'missing.ts')]).status, 1);
  });

  it('fails when a named path is a directory: nothing inside it would be scanned', () => {
    mkdirSync(join(dir, 'src'));
    file('src/secret.md', join2('someone', '@', 'gmail.com'));
    const { status, output } = run([join(dir, 'src')]);
    assert.equal(status, 1);
    assert.ok(output.includes(`${join(dir, 'src')}  not-scanned  not a file`), output);
  });

  it('still scans the files that exist and reports both kinds of problem', () => {
    const dirty = file('dirty.md', join2('/Us', 'ers/', 'somebody/projects'));
    const missing = join(dir, 'gone.md');
    const { status, output } = run([missing, dirty]);
    assert.equal(status, 1);
    assert.ok(output.includes(`${dirty}:1  home-directory-path`), output);
    assert.ok(output.includes(`${missing}  not-scanned`), output);
  });

  it('applies the deny list it is given', () => {
    const path = file('a.md', 'host is My-Laptop.local\n');
    assert.equal(run([path]).status, 0);
    assert.equal(run([path], ['my-laptop']).status, 1);
  });

  it('skips binary files', () => {
    const path = join(dir, 'image.bin');
    writeFileSync(
      path,
      Buffer.from([0x89, 0x50, 0x00, 0x01, ...Buffer.from(join2('someone', '@', 'gmail.com'))]),
    );
    assert.equal(run([path]).status, 0);
  });
});
