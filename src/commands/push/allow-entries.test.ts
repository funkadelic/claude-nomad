import type * as childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitInit } from '../../test-support/git.ts';
import { appendGitleaksIgnore } from '../redact/core.ts';
import { textsFrom, type TextsOf, textsInGit, withoutAllowed } from './allow-entries.ts';
import type { Finding } from './gitleaks.scan.ts';

const FILE = 'shared/skills/s/SKILL.md';

/** A finding on lines `StartLine` to `EndLine` of the skill file. */
function finding(
  StartLine: number,
  EndLine: number | undefined = StartLine,
  EndColumn = 9,
): Finding {
  const RuleID = 'fake-rule';
  const Fingerprint = `${FILE}:${RuleID}:${StartLine}`;
  const place = { StartLine, EndLine, StartColumn: 1, EndColumn };
  return { RuleID, File: FILE, Match: 'REDACTED', Fingerprint, ...place };
}

/** A tree in which every file has `text`, or none can be read. */
const holding = (text: string | null): TextsOf =>
  textsFrom(() => {
    if (text === null) throw new Error('unreadable');
    return Buffer.from(text);
  });

describe('allow entries', () => {
  let repo: string;
  let ignore: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'allow-entries-'));
    ignore = join(repo, '.gitleaksignore');
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  /** The findings with their text hash, as a scan with no entries gives them. */
  const stamped = (found: Finding[], scanned: TextsOf): Finding[] =>
    withoutAllowed(found, join(repo, 'none'), scanned, holding(null));

  /** Allow `found` as a push that scanned `text` does. */
  function allow(text: string | null, ...found: Finding[]): void {
    appendGitleaksIgnore(stamped(found, holding(text)), repo);
  }

  /** How many of `found` a scan of `text` asks about, with `head` in the last commit. */
  const asked = (text: string | null, found: Finding[], head: string | null = null): number =>
    withoutAllowed(found, repo, holding(text), holding(head)).length;

  it('covers only the text that was allowed', () => {
    allow('a\nkey one\n', finding(2));
    expect(asked('a\nkey one\n', [finding(2)])).toBe(0);
    expect(asked('b\nkey one\r\nmore', [finding(2)])).toBe(0);
    expect(asked('a\nkey two\n', [finding(2)])).toBe(1);
    expect(asked('a\nkey one\n', [{ ...finding(2), RuleID: 'other' }])).toBe(1);
    expect(asked('a\nkey one\n', [{ ...finding(2), File: 'other' }])).toBe(1);
  });

  it('asks about the same text on another line', () => {
    allow('key one\n', finding(1));
    expect(asked('new\nkey one\n', [finding(2)])).toBe(1);
  });

  it('covers every line of a match, and each match of a line', () => {
    allow('k =\none\n', finding(1, 2));
    expect(asked('k =\none\n', [finding(1, 2)])).toBe(0);
    expect(asked('k =\ntwo\n', [finding(1, 2)])).toBe(1);
    expect(asked('k =\none\n', [finding(1, 2), finding(1)])).toBe(1);
  });

  it.each([
    ['gitleaks did not find the last line', finding(1, 1, 0)],
    ['the report has no last line', { ...finding(1), EndLine: undefined }],
  ])('covers the rest of the file when %s', (_name, f) => {
    allow('BEGIN\none', f);
    expect(asked('BEGIN\none', [f])).toBe(0);
    expect(asked('BEGIN\ntwo', [f])).toBe(1);
  });

  it('tells bytes apart that are not valid UTF-8', () => {
    const tree = (byte: number): TextsOf => textsFrom(() => Buffer.from([byte, 10]));
    appendGitleaksIgnore(stamped([finding(1)], tree(0xfe)), repo);
    expect(withoutAllowed([finding(1)], repo, tree(0xff), holding(null))).toHaveLength(1);
  });

  it.each([
    ['the text cannot be read', null, 1],
    ['the line is not there', 'key one', 5],
  ])('asks when %s, also after an Allow', (_name, text, line) => {
    allow(text, finding(line));
    expect(asked(text, [finding(line)], text)).toBe(1);
  });

  it('asks about a finding that has no fingerprint', () => {
    writeFileSync(ignore, '\n');
    expect(asked('key one', [{ ...finding(1), Fingerprint: '' }], 'key one')).toBe(1);
  });

  describe('without a hash', () => {
    it.each([
      ['the text is what HEAD has', 'key one\n', 'key one\nmore\n', 0],
      ['the text changed since HEAD', 'key two\n', 'key one\n', 1],
      ['HEAD does not have the file', 'key one\n', null, 1],
    ])('counts by HEAD: %s', (_name, text, head, expected) => {
      writeFileSync(ignore, `${FILE}:fake-rule:1\r\n`);
      expect(asked(text, [finding(1)], head)).toBe(expected);
    });

    it('covers a value on the line after its key only while that is unchanged', () => {
      writeFileSync(ignore, `${FILE}:fake-rule:1\n`);
      expect(asked('key =\ntwo\n', [finding(1, 2)], 'key =\none\n')).toBe(1);
    });
  });

  describe('after a git merge or an edit by hand', () => {
    const entry = `${FILE}:fake-rule:1`;
    const commentFor = (text: string): string => {
      const [f] = stamped([finding(1)], holding(text));
      return `# nomad-allow ${f.TextHash} ${entry}`;
    };

    it.each<[string, (one: string, two: string) => string[], number, number]>([
      ['a comment without its entry', (one) => [one], 1, 1],
      ['a comment far from its entry', (one) => [entry, '', '# mine', one], 0, 1],
      ['two comments for one place', (one, two) => [one, entry, two, entry], 0, 0],
      ['a hash that was cut off', (one) => [one.replace(/\w{9} /, ' '), entry], 1, 1],
      ['conflict markers', (one) => ['<<<<<<< a', one, entry, '=======', '>>>>>>> b'], 0, 1],
    ])('%s', (_name, rows, one, two) => {
      writeFileSync(ignore, rows(commentFor('key one'), commentFor('key two')).join('\n'));
      // HEAD has the scanned text, so only the hash decides.
      expect(asked('key one', [finding(1)], 'key one')).toBe(one);
      expect(asked('key two', [finding(1)], 'key two')).toBe(two);
    });
  });

  describe('a finding in .gitleaksignore itself', () => {
    const hash = 'ab'.repeat(32);
    const entry = 'shared/skills/s/SKILL.md:fake-rule:1';
    const own = (line: number, end = line, column = 9): Finding => ({
      ...finding(line, end, column),
      File: '.gitleaksignore',
    });

    it.each<[string, string, Finding, number]>([
      ['a comment with its entry', `# nomad-allow ${hash} ${entry}\n${entry}\n`, own(1), 0],
      ['one with CRLF', `# nomad-allow ${hash} ${entry}\r\n${entry}\r\n`, own(1), 0],
      ['the entry itself', `# nomad-allow ${hash} ${entry}\n${entry}\n`, own(2), 1],
      ['a match that goes on', `# nomad-allow ${hash} ${entry}\n${entry}\n`, own(1, 2), 1],
      ['a match with no known end', `# nomad-allow ${hash} ${entry}\n${entry}`, own(1, 1, 0), 1],
      ['a comment without its entry', `# nomad-allow ${hash} ${entry}\n`, own(1), 1],
      ['more text after it', `# nomad-allow ${hash} ${entry} ${hash}\n${entry}\n`, own(1), 1],
      ['text before it', `x # nomad-allow ${hash} ${entry}\n${entry}\n`, own(1), 1],
      ['a longer hash', `# nomad-allow ${hash}ab ${entry}\n${entry}\n`, own(1), 1],
      ['another comment', `# nomad-other ${hash} ${entry}\n${entry}\n`, own(1), 1],
      ['a line that is not there', `${entry}\n`, own(9), 1],
    ])('%s', (_name, text, f, expected) => {
      writeFileSync(ignore, text);
      expect(asked(text, [f])).toBe(expected);
    });

    it('is not left out in another file', () => {
      const text = `# nomad-allow ${hash} ${entry}\n${entry}\n`;
      writeFileSync(ignore, text);
      expect(asked(text, [{ ...own(1), File: FILE }])).toBe(1);
    });
  });

  describe('files in git', () => {
    /** The files that `textsInGit` gives, with their text. */
    const read = (tree: string, files: string[]): Record<string, string> => {
      const got: Record<string, string> = {};
      textsInGit(repo, tree)(files, (file, text) => (got[file] = text.toString()));
      return got;
    };
    const names = ['a b/c d.md', '-dash.md', 'two  spaces.md', 'empty.md', 'ü.md'];
    // Windows cannot make these.
    const posixNames = [':0:x.md', 'end:1', 'back\\slash.md', 'q"uote.md', 'tab\t.md'];
    const all = process.platform === 'win32' ? names : [...names, ...posixNames];

    beforeEach(() => {
      gitInit(repo);
      mkdirSync(join(repo, 'a b'));
      for (const name of all) writeFileSync(join(repo, name), name === 'empty.md' ? '' : name);
      g(['add', '.'], repo);
      g(['commit', '-q', '-m', 'x'], repo);
      writeFileSync(join(repo, 'a b/c d.md'), 'staged\nblob 3\n');
      g(['add', '.'], repo);
    });

    it('reads each one from the index and from HEAD, and leaves out what is not there', () => {
      const texts = Object.fromEntries(all.map((n) => [n, n === 'empty.md' ? '' : n]));
      expect(read('HEAD', ['none.md', ...all, 'a b'])).toEqual(texts);
      expect(read(':0', [...all, 'none.md'])).toEqual({
        ...texts,
        'a b/c d.md': 'staged\nblob 3\n',
      });
    });

    it('reads more than one batch', () => {
      const big = 'x'.repeat(40 * 1024 * 1024);
      for (const name of ['1.md', '2.md']) writeFileSync(join(repo, name), big + name);
      g(['add', '.'], repo);
      const got = read(':0', ['1.md', '2.md', '-dash.md']);
      expect(Object.values(got).map((t) => t.slice(-5))).toEqual(['x1.md', 'x2.md', 'sh.md']);
    });

    it('leaves out a name with a line break, which git would take for another file', () => {
      expect(read('HEAD', ['-dash.md\r', '-dash.md\n'])).toEqual({});
    });

    it.each<[string, (out: Buffer) => Buffer]>([
      ['is cut short', (out) => out.subarray(0, -3)],
      ['names another file', (out) => Buffer.from(out.toString('latin1').replace(/^./, 'z'))],
    ])('gives no file the text of another when the output of git %s', async (_name, damage) => {
      vi.resetModules();
      vi.doMock('node:child_process', async (importOriginal) => {
        const real = await importOriginal<typeof childProcess>();
        const execFileSync = (cmd: string, args: string[], opts: object): Buffer => {
          const out = real.execFileSync(cmd, args, opts) as Buffer;
          return args.includes('--batch') ? damage(out) : out;
        };
        return { ...real, execFileSync };
      });
      try {
        const { textsInGit: damaged } = await import('./allow-entries.ts');
        const got: string[] = [];
        damaged(repo, 'HEAD')(['-dash.md'], (_file, text) => got.push(text.toString()));
        expect(got).toEqual([]);
      } finally {
        vi.doUnmock('node:child_process');
        vi.resetModules();
      }
    });

    it('leaves out every file when git fails', () => {
      expect(read('no-such-tree', all)).toEqual({});
      rmSync(join(repo, '.git'), { recursive: true });
      expect(read('HEAD', all)).toEqual({});
    });
  });
});
