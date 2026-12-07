import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { loadDenyList, main, scanText } from '../../scripts/check-no-personal.ts';

// Samples are assembled from parts so this file does not trip the scanner it tests.
const join2 = (...parts: string[]) => parts.join('');

/** `count` digits that look real: they count up from `from` over and over, so no two zeros are in a row. */
const digits = (count: number, from = 1) =>
  Array.from({ length: count }, (_, place) => (from + place) % 10).join('');

/** `length` URL-safe base64 characters, as the second and the third run of a Discord bot token hold. */
const urlSafe = (length: number) => 'aB3-_xY9'.repeat(Math.ceil(length / 8)).slice(0, length);

/** A text shaped like a Discord bot token: the base64 of `id`, then two runs of the given lengths. */
const botToken = (id: string, second = 6, third = 27) =>
  [Buffer.from(id).toString('base64url'), urlSafe(second), urlSafe(third)].join('.');

/** The address of a Discord webhook with the given id and token. */
const webhook = (id: string, token: string, api = 'https://discord.com/api') =>
  `${api}/webhooks/${id}/${token}`;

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

describe('check-no-personal: Discord bot tokens', () => {
  it('flags a token, whose first run is the base64 of an id of 17 to 20 digits', () => {
    for (const length of [17, 18, 19, 20]) {
      assert.deepEqual(rules(botToken(digits(length))), ['discord-bot-token'], `${length} digits`);
    }
    assert.deepEqual(rules(`Authorization: Bot ${botToken(digits(19), 6, 38)}`), ['discord-bot-token']);
    assert.deepEqual(rules(`token = "${botToken(digits(18))}";`), ['discord-bot-token']);
  });

  it('flags a token that holds a synthetic id too: no form of a token is allowed', () => {
    assert.deepEqual(rules(botToken('100000000000000001')), ['discord-bot-token']);
  });

  it('reads every digit at every place of the id', () => {
    for (const length of [17, 18, 19, 20]) {
      const id = digits(length);
      for (let place = 0; place < length; place += 1) {
        for (const digit of '0123456789') {
          const other = join2(id.slice(0, place), digit, id.slice(place + 1));
          assert.deepEqual(rules(botToken(other)), ['discord-bot-token'], other);
        }
      }
    }
  });

  it('reads the first run as a base64 decoder does', () => {
    const alphabets = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_';
    const decodesToAnId = (first: string): boolean => {
      const decimal = Buffer.from(first, 'base64').toString('latin1');
      return /^\d{17,20}$/.test(decimal) && Buffer.from(decimal, 'latin1').toString('base64url') === first;
    };
    // Each character of either alphabet is put at each place of the run: the text is a token exactly
    // when the run still decodes to an id. An id of 20 digits is left out, because its last 17 digits
    // are an id as well once a character in front of them is changed, and what stands before an id
    // does not hide it. The ids start at 1, 3 and 8, so that a group and what is left over after
    // the groups each begin with M, with N and with O.
    for (const length of [17, 18, 19]) {
      for (const from of [1, 3, 8]) {
        const first = Buffer.from(digits(length, from)).toString('base64url');
        for (let place = 0; place < first.length; place += 1) {
          for (const character of alphabets) {
            const other = join2(first.slice(0, place), character, first.slice(place + 1));
            const flagged = rules([other, urlSafe(6), urlSafe(27)].join('.')).includes('discord-bot-token');
            assert.equal(flagged, decodesToAnId(other), other);
          }
        }
      }
    }
  });

  it('reads the id with its padding and without, as either alphabet of base64 writes it', () => {
    for (const length of [17, 18, 19, 20]) {
      for (const encoding of ['base64', 'base64url'] as const) {
        const first = Buffer.from(digits(length)).toString(encoding);
        const text = [first, urlSafe(6), urlSafe(27)].join('.');
        assert.deepEqual(rules(text), ['discord-bot-token'], `${length} digits as ${encoding}`);
      }
    }
    assert.ok(Buffer.from(digits(17)).toString('base64').endsWith('='), 'the sample holds padding');
    assert.ok(Buffer.from(digits(19)).toString('base64').endsWith('=='), 'the sample holds padding');
  });

  it('reads a token that is padded in every run, and takes three signs for no padding', () => {
    const padded = [Buffer.from(digits(19)).toString('base64'), `${urlSafe(6)}==`, `${urlSafe(27)}=`];
    assert.deepEqual(rules(padded.join('.')), ['discord-bot-token']);
    const first = Buffer.from(digits(18)).toString('base64url');
    assert.deepEqual(rules([`${first}===`, urlSafe(6), urlSafe(27)].join('.')), []);
    assert.deepEqual(rules([first, `${urlSafe(6)}===`, urlSafe(27)].join('.')), []);
  });

  it('asks of the second run only at least 4 characters and of the third only at least 20', () => {
    const id = digits(18);
    assert.deepEqual(rules(botToken(id, 4, 20)), ['discord-bot-token']);
    assert.deepEqual(rules(botToken(id, 40, 200)), ['discord-bot-token']);
    assert.deepEqual(rules(botToken(id, 3, 27)), []);
    assert.deepEqual(rules(botToken(id, 6, 19)), []);
    // A character that is not URL-safe ends a run: these two are 3 and 19 characters long.
    const first = Buffer.from(id).toString('base64url');
    assert.deepEqual(rules([first, `${urlSafe(3)}+${urlSafe(6)}`, urlSafe(27)].join('.')), []);
    assert.deepEqual(rules([first, urlSafe(6), `${urlSafe(19)}/${urlSafe(27)}`].join('.')), []);
  });

  it('sees a token directly behind other characters, such as the n of an escaped line break', () => {
    const token = botToken(digits(19));
    assert.deepEqual(rules(JSON.stringify({ stdout: `the token:\n${token}\n` })), ['discord-bot-token']);
    assert.deepEqual(rules(`example.token.${token}`), ['discord-bot-token']);
    assert.deepEqual(rules(`x${botToken(digits(20))}`), ['discord-bot-token']);
    assert.deepEqual(rules(`${token} ${token}`), ['discord-bot-token', 'discord-bot-token']);
  });

  it('takes the base64 of fewer than 17 or more than 20 digits for no id', () => {
    for (const length of [1, 15, 16, 21, 22, 23, 24, 30]) {
      assert.deepEqual(rules(botToken(digits(length))), [], `${length} digits`);
    }
  });

  it('does not take other dotted texts for a token', () => {
    const jwt = [
      { alg: 'HS256', typ: 'JWT' },
      { sub: 'someone', iat: 1700000000 },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
      .concat(urlSafe(43))
      .join('.');
    assert.deepEqual(rules(jwt), []);
    assert.deepEqual(rules(botToken(`${digits(18)}\n`)), []);
    assert.deepEqual(rules(botToken(`${digits(17)}x`)), []);
    assert.deepEqual(rules('www.example.com docs.example.org/a.long.path-of-twenty-characters'), []);
  });

  it('finds the whole token at the start and at the end of a line, in an address and in a line of a secrets file', () => {
    const token = botToken(digits(19));
    for (const text of [
      `${token} is the token`,
      `the token is ${token}`,
      `https://example.com/callback?token=${token}&state=1`,
      `https://${token}@example.com/`,
      `DISCORD_BOT_TOKEN='${token}'`,
    ]) {
      // The report starts with the first characters of the token and ends with its last two.
      assert.deepEqual(
        scanText('sample.txt', text).map((finding) => [finding.rule, finding.excerpt]),
        [['discord-bot-token', `${token.slice(0, 4)}…${token.slice(-2)}`]],
        text,
      );
    }
  });

  it('takes three dotted runs for no token when the first holds no id, however long the other two are', () => {
    for (const text of [
      // A version number, a file name, a dotted path in code and a host name.
      '10.2026.1207-nightly-build-of-the-bridge',
      'notes.2026-12-07.a-file-name-of-thirty-characters.md',
      'this.sessions.byThreadKeyOfTheConversation.get(key)',
      'registry.example.a-host-name-of-thirty-characters.example.org',
      // The base64 of letters, and of digits with something else among them.
      botToken('abcdefghijklmnopqr'),
      botToken(`${digits(9)} ${digits(8)}`),
      botToken(`0x${digits(16)}`),
    ]) {
      assert.deepEqual(rules(text), [], text);
    }
  });

  it('asks for a dot after the first run and after the second, and for the third run right behind it', () => {
    const [first, second, third] = [Buffer.from(digits(18)).toString('base64url'), urlSafe(6), urlSafe(27)];
    for (const sign of ['_', '-', '/', ':', ' ', '..']) {
      assert.deepEqual(rules(`${first}${sign}${second}.${third}`), [], `${sign} after the first run`);
      assert.deepEqual(rules(`${first}.${second}${sign}${third}`), [], `${sign} after the second run`);
    }
    // A third run that is too short is not made longer by what follows the next dot.
    assert.deepEqual(rules([first, second, urlSafe(10), third].join('.')), []);
  });

  it('masks the middle of a token it reports', () => {
    const token = botToken(digits(18));
    assert.deepEqual(scanText('sample.txt', `clean\nBot ${token}`), [
      {
        file: 'sample.txt',
        line: 2,
        rule: 'discord-bot-token',
        excerpt: `${token.slice(0, 4)}…${token.slice(-2)}`,
      },
    ]);
  });
});

describe('check-no-personal: Discord webhook addresses', () => {
  const id = '100000000000000001';

  it('flags the address of a webhook on discord.com, on discordapp.com and on their subdomains', () => {
    for (const api of [
      'https://discord.com/api',
      'https://discordapp.com/api',
      'https://canary.discord.com/api',
      'https://ptb.discordapp.com/api',
      'discord.com/api',
    ]) {
      assert.deepEqual(rules(webhook(id, urlSafe(68), api)), ['discord-webhook-url'], api);
    }
  });

  it('flags the address with a version in its path, with a port and in upper case', () => {
    for (const api of [
      'https://discord.com/api/v10',
      'https://discord.com/api/v9',
      'https://discord.com:443/api',
      'https://DISCORD.COM/API',
    ]) {
      assert.deepEqual(rules(webhook(id, urlSafe(68), api)), ['discord-webhook-url'], api);
    }
  });

  it('flags an address by its token: a synthetic id does not excuse it', () => {
    assert.deepEqual(rules(webhook(id, urlSafe(68))), ['discord-webhook-url']);
    assert.deepEqual(rules(webhook(digits(19), urlSafe(68))), ['discord-webhook-url', 'discord-id']);
  });

  it('does not ask what stands in the place of the id, as long as it holds no slash or white space', () => {
    for (const place of ['1', 'WEBHOOK_ID', '$WEBHOOK_ID', '{webhook.id}', '"+id+"']) {
      assert.deepEqual(rules(webhook(place, urlSafe(68))), ['discord-webhook-url'], place);
    }
    assert.deepEqual(rules(webhook('a/b', urlSafe(68))), []);
    assert.deepEqual(rules(`see discord.com/api/webhooks/ and docs/${urlSafe(30)}.md`), []);
  });

  it('asks 20 URL-safe characters of the token', () => {
    assert.deepEqual(rules(webhook(id, urlSafe(20))), ['discord-webhook-url']);
    assert.deepEqual(rules(webhook(id, urlSafe(19))), []);
    assert.deepEqual(rules(webhook(id, '<token>')), []);
    assert.deepEqual(rules(`https://discord.com/api/webhooks/${id}`), []);
  });

  it('does not ask what stands before the host name', () => {
    const escaped = JSON.stringify({ text: `post to\n${webhook(id, urlSafe(68), 'discord.com/api')}` });
    assert.deepEqual(rules(escaped), ['discord-webhook-url']);
    assert.deepEqual(rules(webhook(id, urlSafe(68), 'https://notdiscord.com/api')), ['discord-webhook-url']);
  });

  it('does not flag a webhook address on another host, or another address of Discord', () => {
    for (const api of [
      'http://127.0.0.1:8080/api',
      'https://example.com/api',
      'https://discord.com.example.org/api',
      'https://discord.example.com/api',
      'https://discord-com/api',
    ]) {
      assert.deepEqual(rules(webhook(id, urlSafe(68), api)), [], api);
    }
    assert.deepEqual(rules(`https://discord.com/api/v10/channels/${id}/messages/${urlSafe(68)}`), []);
    assert.deepEqual(rules(`https://discord.com/webhooks/${id}/${urlSafe(68)}`), []);
  });

  it('asks for the path of a webhook: a version or nothing after /api, then webhooks and something for the id', () => {
    for (const path of [
      `api/beta/webhooks/${id}`,
      `api/v/webhooks/${id}`,
      `api/10/webhooks/${id}`,
      `api/v10/v10/webhooks/${id}`,
      `api/channels/${id}`,
      `api/webhook/${id}`,
      `apis/webhooks/${id}`,
      'api/webhooks/',
      'api/webhooks',
    ]) {
      assert.deepEqual(rules(`https://discord.com/${path}/${urlSafe(68)}`), [], path);
    }
  });

  it('masks the middle of an address it reports, from the host name on to the end of the token', () => {
    // The token ends in two characters that stand nowhere else in it, so the end of the report is its end.
    const address = webhook(id, `${urlSafe(66)}Zz`);
    assert.deepEqual(scanText('sample.txt', `clean\ncurl ${address}/slack?wait=true`), [
      { file: 'sample.txt', line: 2, rule: 'discord-webhook-url', excerpt: 'disc…Zz' },
    ]);
  });
});

describe('check-no-personal: Discord IDs', () => {
  it('flags a run of 17 to 20 digits that stands alone', () => {
    for (const length of [17, 18, 19, 20]) {
      assert.deepEqual(rules(digits(length)), ['discord-id'], `${length} digits`);
    }
    for (const text of [
      `<@${digits(18)}> wrote in <#${digits(19)}>`,
      `https://discord.com/channels/${digits(18)}/${digits(19)}`,
      JSON.stringify({ id: digits(19), author: { id: digits(18) } }),
      `guild=${digits(17)}, channel=${digits(20)}.`,
      `-${digits(18)}- (${digits(18)})`,
    ]) {
      assert.deepEqual(rules(text), ['discord-id', 'discord-id'], text);
    }
  });

  it('sees an id that a letter of another script touches, as a Korean particle does', () => {
    assert.deepEqual(rules(`채널 ID는 ${digits(18)}입니다.`), ['discord-id']);
    assert.deepEqual(rules(`${digits(19)}번 채널`), ['discord-id']);
  });

  it('accepts an id that holds eight zeros in a row as synthetic, wherever they stand', () => {
    assert.deepEqual(rules('100000000000000001 10000000000000000 10000000000000000002'), []);
    assert.deepEqual(rules(join2('00000000', '123456789')), []);
    assert.deepEqual(rules(join2('12345', '00000000', '6789')), []);
    assert.deepEqual(rules(join2('123456789', '00000000')), []);
    assert.deepEqual(rules(join2('1234567', '0000000', '891')), ['discord-id']);
    assert.deepEqual(rules(join2('1000', '0000', '1000', '0000', '11')), ['discord-id']);
  });

  it('takes a shorter or a longer run of digits for no id', () => {
    for (const length of [1, 10, 16, 21, 22, 31, 400]) {
      assert.deepEqual(rules(digits(length)), [], `${length} digits`);
      assert.deepEqual(rules(`id: ${digits(length)}.`), [], `${length} digits`);
    }
  });

  it('does not flag digits inside a hash or a base64 text', () => {
    assert.deepEqual(rules(`actions/checkout@${join2('3d3c42e5', digits(18), 'ba90b1')}`), []);
    assert.deepEqual(rules(`commit ${digits(17)}f and commit e${digits(20)}`), []);
    assert.deepEqual(rules(`"integrity": "sha512-${join2('Zq', digits(19), 'Xw==')}"`), []);
  });

  it('does not flag digits at the start or the end of a base64 text, where a letter touches them on one side', () => {
    assert.deepEqual(rules(`"integrity": "sha512-${join2(digits(19), 'Xw==')}"`), []);
    assert.deepEqual(rules(`"integrity": "sha512-${join2('Zq', digits(19), '==')}"`), []);
    // Only signs touch this run. Base64 writes "+", "/" and "=" as well, and they hide nothing.
    assert.deepEqual(rules(`"integrity": "sha512-${join2('Zq+', digits(19), '/Xw==')}"`), ['discord-id']);
  });

  it('takes every sign next to a run for its end: nothing but a digit, a letter or an underscore hides an id', () => {
    const id = digits(18);
    // Every character of ASCII, the tab and the line break among them.
    for (let code = 0; code <= 0x7f; code += 1) {
      const sign = String.fromCharCode(code);
      if (/[A-Za-z0-9_]/.test(sign)) continue;
      assert.deepEqual(rules(`${sign}${id}`), ['discord-id'], `${sign} before`);
      assert.deepEqual(rules(`${id}${sign}`), ['discord-id'], `${sign} after`);
    }
    // So a number of that length that is no id is flagged as well, such as the digits after a decimal point.
    assert.deepEqual(rules(`0.${digits(17)}`), ['discord-id']);
  });

  it('cannot see an id that any letter from A to Z, in either case, or an underscore touches on one side', () => {
    const id = digits(18);
    for (const sign of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_') {
      assert.deepEqual(rules(`${sign}${id}`), [], `${sign} before`);
      assert.deepEqual(rules(`${id}${sign}`), [], `${sign} after`);
    }
  });

  it('knows no other synthetic form: eight equal digits that are no zeros, or a zero in front', () => {
    assert.deepEqual(rules(join2('1234', '11111111', '567890')), ['discord-id']);
    assert.deepEqual(rules(join2('12345', '99999999', '6789')), ['discord-id']);
    assert.deepEqual(rules(digits(18, 0)), ['discord-id']);
  });

  it('sees a real-looking id on a line that also holds synthetic ones', () => {
    const id = digits(18);
    assert.deepEqual(rules(`<@100000000000000001> <@${id}> <@100000000000000002>`), ['discord-id']);
    assert.deepEqual(rules(JSON.stringify({ id: '100000000000000001', author: { id } })), ['discord-id']);
  });

  it('flags an id at the start and at the end of a line, each on its own line', () => {
    const text = [`${digits(18)} opened the thread`, 'clean', `the thread is ${digits(19)}`].join('\n');
    assert.deepEqual(
      scanText('sample.txt', text).map((finding) => [finding.line, finding.rule]),
      [
        [1, 'discord-id'],
        [3, 'discord-id'],
      ],
    );
    assert.deepEqual(rules(`${digits(18)}\r\n${digits(19)}\r\n`), ['discord-id', 'discord-id']);
  });

  it('cannot see an id that is glued to a letter or an underscore, or split over two lines', () => {
    const id = digits(18);
    for (const text of [
      `user_${id}`,
      `${id}_avatar`,
      `id${id}`,
      `ID${id}`,
      `${id}n`,
      `${id}N`,
      JSON.stringify(`ids:\n${id}`),
      `${id.slice(0, 9)}\n${id.slice(9)}`,
    ]) {
      assert.deepEqual(rules(text), [], text);
    }
  });

  it('masks the middle of an id it reports', () => {
    const id = digits(18);
    assert.deepEqual(scanText('sample.txt', `clean\n<@${id}>`), [
      { file: 'sample.txt', line: 2, rule: 'discord-id', excerpt: `${id.slice(0, 4)}…${id.slice(-2)}` },
    ]);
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

  it('passes a synthetic Discord id and fails on a real-looking one, reported like any other finding', () => {
    assert.equal(run([file('synthetic.json', '{"id":"100000000000000001"}\n')]).status, 0);
    const id = digits(18);
    const path = file('recorded.json', `{"type":0,\n"id":"${id}"}\n`);
    const { status, output } = run([path]);
    assert.equal(status, 1);
    assert.ok(output.includes(`${path}:2  discord-id  ${id.slice(0, 4)}…${id.slice(-2)}`), output);
    assert.match(output, /1 finding\(s\)/);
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
