import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Finding, ScanFn } from '../push/gitleaks.scan.ts';
import { allowCommand, listHidden, undoUnsent } from './hidden-note.ts';
import { hiddenCopies, type Place, scanOnce } from './hidden.ts';

const VALUE = 'SECRET-value-one';
const b64 = (text: string): string => Buffer.from(text).toString('base64');

/** A finding on `line`, encoded when it has `tags`. */
const found = (line: number, over: Partial<Finding> = {}): Finding => ({
  RuleID: 'r',
  File: 'f',
  StartLine: line,
  StartColumn: 1,
  EndColumn: 1,
  Match: VALUE,
  Secret: VALUE,
  Fingerprint: '',
  ...over,
});
const inBase64 = { Tags: ['decoded:base64', 'decode-depth:1'] };

describe('hiddenCopies', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nomad-hidden-')));
    execFileSync('git', ['init', '-q', root]);
    vi.stubEnv('NOMAD_REPO', root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const put = (name: string, text: string | Buffer, over: Partial<Place> = {}): Place => {
    writeFileSync(join(root, name), text);
    return { path: join(root, name), stagedRel: name, isRedacted: name === 'own', ...over };
  };
  /** The hidden copies as `file:line`, when a scan reports `reports` for each file. */
  const look = (
    places: Place[],
    reports: Record<string, Finding[]>,
    opts?: Parameters<typeof hiddenCopies>[2],
  ): string[] =>
    hiddenCopies(places, (_path, o) => reports[String(o?.stagedRel)] ?? null, opts).flatMap((p) =>
      p.findings.map((f) => `${p.stagedRel}:${f.StartLine}`),
    );

  it('is empty when gitleaks reports every copy, plain or encoded', () => {
    const own = put('own', `${VALUE}\n${b64(VALUE)}\n`);
    const other = put('other', `${VALUE} ${VALUE}\n${b64(VALUE)}`);
    const reports = {
      own: [found(1), found(2, inBase64)],
      other: [found(1), found(1), found(2, inBase64)],
    };
    expect(look([own, other], reports)).toEqual([]);
  });

  it('counts a value that two rules report only once', () => {
    const own = put('own', `${b64(VALUE)} x${b64(VALUE)}`);
    const twice = [found(1, inBase64), found(1, { ...inBase64, RuleID: 'other' })];
    expect(look([own], { own: twice })).toEqual(['own:1']);
  });

  it('knows a copy of an encoded text that gitleaks only reports decoded', () => {
    const encoded = b64(VALUE);
    const own = put('own', `key=${encoded}`);
    const other = put('other', `${encoded}\n${encoded} x${encoded}`);
    const key = found(1, { Match: `key=${encoded}`, Secret: encoded, RuleID: 'key' });
    const reports = {
      own: [key, found(1, inBase64)],
      other: [found(1, inBase64), found(2, inBase64)],
    };
    expect(look([own, other], reports)).toEqual(['other:2', 'other:2']);
  });

  it('knows it too when the same rule reports the encoded text and the secret in it', () => {
    const encoded = b64(VALUE);
    const key = found(1, { Match: `key=${encoded}`, Secret: encoded });
    const reports = { own: [found(1)], other: [key, found(1, inBase64)] };
    expect(look([put('own', VALUE), put('other', `key=${encoded}`)], reports)).toEqual([]);
  });

  it('does not take a plain secret that is reported twice for the copy right after it', () => {
    const inHex = { Tags: ['decoded:hex', 'decode-depth:1'] };
    const own = put('own', `key=${VALUE} ${Buffer.from(VALUE).toString('hex')}`);
    expect(look([own], { own: [found(1), found(1, inHex)] })).toEqual(['own:1']);
    // One in another place of the line, or of another rule, is the copy itself.
    for (const over of [{ StartColumn: 22 }, { RuleID: 'other' }]) {
      expect(look([own], { own: [found(1), found(1, { ...inHex, ...over })] })).toEqual([]);
    }
    const below = put('own', `${VALUE}\n${Buffer.from(VALUE).toString('hex')}`);
    expect(look([below], { own: [found(1), found(2, inHex)] })).toEqual([]);
  });

  it('counts what gitleaks reports once the secret is gone, not what it reports now', () => {
    const inHex = { Tags: ['decoded:hex', 'decode-depth:1'] };
    const hex = Buffer.from(VALUE).toString('hex');
    const own = put('own', `${hex}_key=${VALUE}`);
    // Now the plain secret is reported as decoded too, from the start of the text before the key.
    const now = [found(1, { StartColumn: hex.length + 1 }), found(1, inHex)];
    const texts: (string | undefined)[] = [];
    const lookAt = (after: Finding[]): number =>
      hiddenCopies([own], (_path, opts) => {
        texts.push(opts?.content);
        return opts?.content === undefined ? now : after;
      }).length;
    expect(lookAt([])).toBe(1);
    expect(lookAt([found(1, inHex)])).toBe(0);
    expect(texts[1]).toBe(`${hex}_key=[REDACTED:r]`);
    expect(readFileSync(own.path, 'utf8')).toBe(`${hex}_key=${VALUE}`);
  });

  describe('with a secret on the line after its key', () => {
    const key = { Match: `key =\n${VALUE}`, EndLine: 2 };

    it('knows the copy that is reported there', () => {
      const own = put('own', VALUE);
      const other = put('other', `key =\n${VALUE}\n`);
      const reports = { own: [found(1)], other: [found(1, key)] };
      expect(look([own, other], reports)).toEqual([]);
      put('other', `key ${VALUE} =\n${VALUE}\n${VALUE}\n`);
      expect(look([own, other], reports)).toEqual(['other:1', 'other:3']);
    });

    it('knows an encoded one', () => {
      const own = put('own', VALUE);
      const other = put('other', `key =\n${b64(VALUE)}\n${b64(VALUE)}`);
      const reports = { own: [found(1)], other: [found(1, { ...key, ...inBase64 })] };
      expect(look([own, other], reports)).toEqual(['other:3']);
      put('other', `${b64(VALUE)}\n${b64(VALUE)}`);
      expect(look([own, other], { ...reports, other: [found(2, inBase64)] })).toEqual(['other:1']);
    });

    it.each([
      ['the value ends', 2, true, []],
      ['the line after it ends', 3, true, []],
      ['some other text ends', 4, true, ['other:2']],
      ['the value ends, without a hash', 2, false, ['other:2']],
    ])('knows an allow entry for the lines up to where %s', (_name, end, hasHash, expected) => {
      const lines = ['key =', VALUE, 'more', 'text'];
      const entry = 'other:r:1';
      const text = `other\0r\0${lines.slice(0, end).join('\n')}\n`;
      const hash = createHash('sha256').update(text).digest('hex');
      const rows = [...(hasHash ? [`# nomad-allow ${hash} ${entry}`] : []), entry, 'other:r:3'];
      writeFileSync(join(root, '.gitleaksignore'), rows.join('\n'));
      const places = [put('own', VALUE), put('other', lines.join('\n'))];
      expect(look(places, { own: [found(1)], other: [] })).toEqual(expected);
    });
  });

  it('knows an allow entry only for its own lines', () => {
    const lines = ['key =', VALUE, '', '', VALUE];
    const hash = createHash('sha256').update(`other\0r\0key =\n${VALUE}\n`).digest('hex');
    writeFileSync(join(root, '.gitleaksignore'), `# nomad-allow ${hash} other:r:1\nother:r:1\n`);
    const places = [put('own', VALUE), put('other', lines.join('\n'))];
    expect(look(places, { own: [found(1)], other: [] })).toEqual(['other:5']);
  });

  it('gives the findings that have a hidden copy, for the command to allow them', () => {
    const second = { Match: 'SECRET-value-two', Secret: 'SECRET-value-two' };
    const own = put('own', `${VALUE}\n${second.Match}\n`.repeat(12));
    const reports = Array.from({ length: 12 }, (_, i) => [
      found(2 * i + 1, { Fingerprint: `one ${i}` }),
      found(2 * i + 2, { ...second, Fingerprint: `two ${i}` }),
    ]).flat();
    const other = put('other', VALUE);
    const hidden = hiddenCopies([own, other], (path) => (path === own.path ? reports : []));
    expect(hidden.map((e) => e.seenAs.length)).toEqual([12]);
    const command = allowCommand(hidden);
    expect(command).toContain('nomad allow "one 0" "one 1"');
    expect(command).toMatch(/"one 9"$/);
  });

  it('names a finding in the command by the bytes of its name, also those that do not show', () => {
    const name = 'a\u200db.md:r:1';
    const own = put('own', `${VALUE} x${b64(VALUE)}`);
    const command = allowCommand(hiddenCopies([own], () => [found(1, { Fingerprint: name })]));
    expect(command).toMatch(/nomad allow \$'a\\342\\200\\215b\.md:r:1'$/);
  });

  it('does not take a scan that failed for a file without secrets', () => {
    const own = put('own', `${VALUE}\n`);
    const second = 'SECRET-value-two';
    const both = put('both', `${VALUE} ${second}\n`, { isRedacted: true });
    const mine = [found(1), found(1, { Match: second, Secret: second })];
    let isFirst = true;
    const { look: check, scan } = scanOnce((path) => {
      if (path === own.path) return [found(1)];
      const answer = isFirst ? null : mine;
      isFirst = false;
      return answer;
    });
    hiddenCopies([own, both], check);
    // So Redact does not change it without the check either.
    expect(scan(both.path, { stagedRel: both.stagedRel })).toBeNull();
  });

  describe('in a file that git stores in another encoding', () => {
    beforeEach(() => {
      put('.gitattributes', '*.txt working-tree-encoding=UTF-16LE');
    });
    const utf16 = (text: string): Buffer => Buffer.from(text, 'utf16le');
    const lookBeside = (name: string, text: Buffer): string[] =>
      look([put('own', VALUE), put(name, text)], { own: [found(1)], [name]: [] });

    it.each([
      ['a plain copy', VALUE],
      ['a copy in base64', `x${b64(VALUE)}`],
    ])('finds %s as git stores it, and leaves nothing in the repo', (_name, copy) => {
      expect(lookBeside('a.txt', utf16(`é\n${copy}`))).toEqual(['a.txt:2']);
      const count = execFileSync('git', ['count-objects'], { cwd: root }).toString();
      expect(count).toMatch(/^0 objects/);
    });

    it('is empty without a copy, or when gitleaks sees it there', () => {
      expect(lookBeside('a.txt', utf16('clean'))).toEqual([]);
      const other = put('a.txt', utf16(VALUE));
      const scan: ScanFn = (path, o) =>
        path === other.path && o?.content !== VALUE ? [] : [found(1)];
      expect(hiddenCopies([put('own', VALUE), other], scan)).toEqual([]);
    });

    it('stops when git cannot tell how it stores a file', () => {
      const odd = Buffer.concat([utf16('text'), Buffer.from('x')]);
      expect(() => lookBeside('a.txt', odd)).toThrow('how it stores a.txt, so nothing was changed');
      rmSync(join(root, '.git'), { recursive: true });
      expect(() => lookBeside('b.md', utf16('x'))).toThrow('how it stores the files');
    });
  });

  describe('in commits that were not sent yet', () => {
    const git = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', ...args], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString();
    /** Commit `text` as the file `name`. */
    const commit = (name: string, text: string): void => {
      put(name, text);
      git('add', '--', name);
      git('commit', '-qm', name);
    };
    const follow = (): void => {
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('config', 'remote.origin.url', 'x');
      git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
      const branch = git('symbolic-ref', '--short', 'HEAD').trim();
      git('config', `branch.${branch}.remote`, 'origin');
      git('config', `branch.${branch}.merge`, 'refs/heads/main');
    };
    const lookHere = (): string[] => look([put('own', VALUE)], { own: [found(1)] });

    it('finds one in each of them, also when the file was changed or deleted later', () => {
      commit('first', VALUE);
      commit('first', 'clean');
      expect(lookHere()).toEqual(['first:1']);
      follow();
      expect(lookHere()).toEqual([]);
      commit('second', `a\n${b64(VALUE)}`);
      git('rm', '-q', 'second');
      git('commit', '-qm', 'gone');
      expect(lookHere()).toEqual(['second:2']);
    });

    it('names every file with the same content', () => {
      commit('first', VALUE);
      commit('second', VALUE);
      expect(lookHere().sort()).toEqual(['first:1', 'second:1']);
    });

    it('says which ones they are, and how to take back the commits', () => {
      const hiddenHere = () => hiddenCopies([put('own', VALUE)], () => [found(1)]);
      commit('first', VALUE);
      expect(listHidden(hiddenHere())).toMatch(/line 1 \[r\], in a commit that was not sent yet$/);
      expect(undoUnsent(hiddenHere())).toMatch(/\n {2}git -C ".*" update-ref -d HEAD\n$/);
      follow();
      const sent = git('rev-parse', 'HEAD').trim();
      commit('second', `${VALUE} again`);
      const [, base] = / reset --soft (\w+)\n$/.exec(undoUnsent(hiddenHere()))!;
      expect(sent.startsWith(base)).toBe(true);
      expect(undoUnsent([])).toBe('');
    });

    describe('says what to do first', () => {
      const note = (): string =>
        undoUnsent(hiddenCopies([put('own', VALUE)], () => [found(1)])).trimEnd();
      /** Run the git commands of `said`, as a user would. */
      const obey = (said: string): void => {
        const commands = said.split('\n').filter((line) => line.startsWith('  git -C '));
        expect(commands).not.toEqual([]);
        for (const line of commands) {
          const args = [...line.slice('  git '.length).matchAll(/"([^"]*)"|(\S+)/g)];
          execFileSync(
            'git',
            args.map((m) => m[1] ?? m[2]),
            { stdio: 'ignore' },
          );
        }
      };
      const branch = (): string => git('symbolic-ref', '--short', 'HEAD').trim();
      const unfollow = (): string => git('config', '--remove-section', `branch.${branch()}`);
      const isClean = (): boolean => git('status', '--porcelain', '--', 'first', 'second') === '';

      beforeEach(() => {
        commit('first', 'x');
        git('branch', '-M', 'main');
      });

      it('goes back to the last commit both sides have, not to the newest one there', () => {
        const both = git('rev-parse', 'HEAD').trim();
        commit('theirs', 'y');
        follow();
        git('reset', '-q', '--hard', both);
        commit('second', VALUE);
        obey(note());
        expect(git('rev-parse', 'HEAD').trim()).toBe(both);
        expect(git('status', '--porcelain', '-uno')).toBe('A  second\n');
      });

      it('undoes the first commits when there is no remote, or it is empty', () => {
        commit('second', VALUE);
        expect(note()).toContain('update-ref -d HEAD');
        const origin = join(root, 'o.git');
        git('init', '-q', '--bare', origin);
        git('remote', 'add', 'origin', origin);
        git('update-ref', 'refs/remotes/old/main', 'HEAD~1');
        expect(note()).not.toContain('update-ref');
        git('update-ref', '-d', 'refs/remotes/old/main');
        obey(note());
        expect(lookHere()).toEqual([]);
        expect(git('ls-files')).toBe('first\nsecond\n');
      });

      it('gives no command when the remote has branches, or cannot be asked', () => {
        const origin = join(root, 'o.git');
        git('init', '-q', '--bare', origin);
        git('push', '-q', origin, 'main');
        commit('second', VALUE);
        for (const url of [origin, join(root, 'gone')]) {
          git('config', 'remote.origin.url', url);
          expect(note()).toMatch(/Run nomad pull, fix what it stops on, then try again\.$/);
        }
      });

      it.each(['none', '.'])('makes the branch follow its remote branch (now: %s)', (now) => {
        follow();
        commit('second', VALUE);
        unfollow();
        if (now === '.') {
          git('config', 'branch.main.remote', '.');
          git('config', 'branch.main.merge', 'refs/heads/main');
        }
        const said = note();
        expect(said).not.toMatch(/update-ref|reset/);
        obey(said);
        expect(note()).toMatch(/ reset --soft \w+$/);
        obey(note());
        expect(lookHere()).toEqual([]);
        expect(git('ls-files')).toBe('first\nsecond\n');
      });

      it('does not choose between two remotes', () => {
        follow();
        commit('second', VALUE);
        unfollow();
        git('config', 'remote.other.url', 'x');
        git('update-ref', 'refs/remotes/other/main', 'refs/remotes/origin/main');
        expect(note()).toMatch(/Run nomad pull, fix what it stops on, then try again\.$/);
      });

      it('does not choose the only remote with the branch when there is another one', () => {
        follow();
        commit('second', VALUE);
        unfollow();
        git('config', 'remote.other.url', 'x');
        expect(note()).toMatch(/Run nomad pull, fix what it stops on, then try again\.$/);
      });

      it('leaves out what a remote has when the branch follows none', () => {
        commit('second', VALUE);
        follow();
        unfollow();
        expect(lookHere()).toEqual([]);
        git('checkout', '-q', '--detach');
        expect(lookHere()).toEqual([]);
      });

      it('asks for a branch when there is none, and finds what is on the other branches', () => {
        follow();
        commit('second', VALUE);
        git('checkout', '-q', '--detach', 'HEAD~1');
        expect(lookHere()).toEqual(['second:1']);
        expect(note()).toContain('is not on a branch. Switch back to your branch first');
        expect(note()).not.toContain('git -C');
      });

      it.each([
        ['rebase', 'in the middle of a rebase. Finish or abort it first'],
        ['merge', 'in the middle of a merge. Finish or abort it first'],
        ['stash', 'left with files in conflict. Resolve them first'],
      ])('gives no command while a %s stopped on a conflict', (how, expected) => {
        commit('first', 'theirs');
        follow();
        git('reset', '-q', '--hard', 'HEAD~1');
        commit('second', VALUE);
        if (how === 'stash') {
          put('first', 'mine');
          git('stash', 'push', '-q');
          git('reset', '-q', '--hard', 'HEAD~1');
          git('merge', '-q', 'origin/main');
          commit('second', VALUE);
        } else {
          commit('first', 'mine');
        }
        const args = how === 'stash' ? ['stash', 'pop', '-q'] : [how, 'origin/main'];
        const user = ['-c', 'user.name=x', '-c', 'user.email=x@x'];
        expect(spawnSync('git', [...user, ...args], { cwd: root }).status).not.toBe(0);
        expect(isClean()).toBe(false);
        expect(note()).toContain(expected);
        expect(note()).not.toContain('git -C');
      });
    });

    it('does not trust an entry without a hash for more than one line', () => {
      commit('other', `key =\n${VALUE}`);
      follow();
      writeFileSync(join(root, '.gitleaksignore'), 'other:r:1\n');
      const other = { path: join(root, 'other'), stagedRel: 'other', isRedacted: false };
      expect(look([put('own', VALUE), other], { own: [found(1)], other: [] })).toEqual(['other:2']);
    });

    it('leaves out what a merge brought from the other machines', () => {
      commit('first', 'x');
      const branch = git('symbolic-ref', '--short', 'HEAD').trim();
      git('checkout', '-qb', 'theirs');
      commit('theirs', VALUE);
      git('update-ref', 'refs/heads/sent', 'HEAD');
      git('checkout', '-q', branch);
      commit('ours', 'y');
      git('merge', '-q', '-m', 'm', 'theirs');
      expect(lookHere()).toEqual(['theirs:1']);
      const head = git('rev-parse', 'HEAD').trim();
      git('reset', '-q', '--hard', 'sent');
      follow();
      git('reset', '-q', '--hard', head);
      expect(lookHere()).toEqual([]);
    });

    it('fails when git cannot read one', () => {
      commit('first', VALUE);
      const id = git('rev-parse', 'HEAD:first').trim();
      const object = join(root, '.git', 'objects', id.slice(0, 2), id.slice(2));
      rmSync(object, { force: true });
      writeFileSync(object, 'damaged');
      expect(lookHere).toThrow('could not read the commits that were not sent yet');
    });
  });

  it('does not take a finding in one encoding for a copy in another', () => {
    const own = put('own', `${VALUE} x${b64(VALUE)}`);
    const percent = { Tags: ['decoded:percent', 'decode-depth:1'] };
    const deep = { Tags: ['decoded:percent', 'decoded:base64', 'decode-depth:2'] };
    const mixed = { Tags: ['decoded:base64', 'decoded:percent', 'decode-depth:1'] };
    const twice = { Tags: ['decoded:base64', 'decode-depth:2'] };
    for (const tags of [percent, deep, mixed, twice]) {
      expect(look([own], { own: [found(1), found(1, tags)] })).toEqual(['own:1']);
    }
  });

  it('counts each value and each encoding on a line by itself', () => {
    const second = { Match: 'SECRET-value-two', Secret: 'SECRET-value-two' };
    const own = put('own', `${second.Match} ${VALUE}`);
    const pair = `${b64(VALUE)} x${b64(VALUE)}`;
    const other = put('other', `${VALUE} ${pair}\n${b64(second.Match)} ${pair}`);
    const reports = {
      own: [found(1, second), found(1)],
      other: [
        found(1),
        found(1, inBase64),
        found(2, { ...second, ...inBase64 }),
        found(2, inBase64),
      ],
    };
    expect(look([own, other], reports)).toEqual(['other:1', 'other:2']);
  });

  it('does not count what push does not ask about', () => {
    const own = put('own', VALUE);
    const other = put('other', `${VALUE}\n${VALUE}`, { isAsked: (f) => f.StartLine === 2 });
    expect(look([own, other], { own: [found(1)], other: [found(1), found(2)] })).toEqual([
      'other:1',
    ]);
  });

  it('knows a value that is reported with JSON escapes in one place', () => {
    const own = put('own', 'a"b-SECRET');
    const other = put('other', String.raw`a\"b-SECRET`);
    const plain = { Match: 'a"b-SECRET', Secret: 'a"b-SECRET' };
    const escaped = { Match: String.raw`a\"b-SECRET`, Secret: String.raw`a\"b-SECRET` };
    expect(look([own, other], { own: [found(1, plain)], other: [found(1, escaped)] })).toEqual([]);
    expect(look([own, other], { own: [found(1, plain)], other: [] })).toEqual(['other:1']);
  });

  it('stops when the scan of a file with a copy fails, and finds nothing without a secret', () => {
    const other = put('other', VALUE);
    expect(() => look([put('own', VALUE), other], { own: [found(1)] })).toThrow(
      /^gitleaks could not scan .*other for copies of the secrets\. Nothing was changed\. Try again, or remove the copy/,
    );
    expect(look([put('own', VALUE), other], {})).toEqual([]);
  });

  it('finds a copy that moves to another line when the text above it goes', () => {
    const key = `BEGIN\n${VALUE}\nEND`;
    const own = put('own.jsonl', `{"k":"${key} x${b64(key)}"}\n`, { isRedacted: true });
    const whole = { Match: key, Secret: key };
    expect(look([own], { 'own.jsonl': [found(1, whole)] })).toEqual(['own.jsonl:1']);
  });

  describe('with one rule', () => {
    const other = { RuleID: 'other', Match: 'OTHER-value-two', Secret: 'OTHER-value-two' };
    const rest = b64(`~${other.Match}`);

    it('leaves the secrets of other rules out, as they stay', () => {
      const own = put('own', `${VALUE} ${other.Match}\n${rest}`);
      const reports = { own: [found(1), found(1, other)] };
      expect(look([own], reports, { rule: 'r' })).toEqual([]);
      expect(look([own], reports)).toEqual(['own:2']);
    });

    it('looks for one that goes with it, but not for one on a line that stays', () => {
      const encoded = { ...other, ...inBase64 };
      const line = found(1, { Match: b64(other.Match), Secret: b64(other.Match) });
      const own = put('own', `key=${b64(other.Match)}\n${rest}`);
      expect(look([own], { own: [line, found(1, encoded)] }, { rule: 'r' })).toContain('own:2');
      const apart = put('own', `${VALUE}\n${b64(other.Match)}\n${rest}`);
      const reports = { own: [found(1), found(2, encoded)] };
      expect(look([apart], reports, { rule: 'r' })).toEqual([]);
    });
  });

  it('lists the other files only when there is something to redact', () => {
    const others = vi.fn(() => [put('other', VALUE)]);
    expect(look([put('own', 'x')], { own: [] }, { others })).toEqual([]);
    expect(others).not.toHaveBeenCalled();
    expect(look([put('own', VALUE)], { own: [found(1)], other: [] }, { others })).toEqual([
      'other:1',
    ]);
  });

  it('fails when a file cannot be read', () => {
    const gone = { path: join(root, 'gone'), stagedRel: 'gone', isRedacted: false };
    expect(() => look([put('own', VALUE), gone], { own: [found(1)] })).toThrow('ENOENT');
  });

  it('is fast for many values in a large file', () => {
    const values = Array.from({ length: 30 }, (_, i) => `SECRET-${i}-${'v'.repeat(30)}`);
    const own = put('own', values.join('\n'));
    const other = put('other', `${b64('some text. '.repeat(9))}\n`.repeat(200_000) + values[0]);
    const reports = values.map((v, i) => found(i + 1, { Match: v, Secret: v }));
    const start = Date.now();
    expect(look([own, other], { own: reports, other: [] })).toEqual(['other:200001']);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it('uses up what the check found, but scans changed text again', () => {
    const { path } = put('own', VALUE);
    const real = vi.fn<ScanFn>(() => [found(1)]);
    const { look: check, scan } = scanOnce(real);
    check(path, { stagedRel: 'own' });
    expect(scan(path, { stagedRel: 'own' })).toEqual([found(1)]);
    expect(real).toHaveBeenCalledTimes(1);
    scan(path, { stagedRel: 'own' });
    expect(real).toHaveBeenCalledTimes(2);
    check(path);
    writeFileSync(path, 'changed');
    scan(path);
    expect(real).toHaveBeenCalledTimes(4);
    rmSync(path);
    check(path);
    scan(path);
    expect(real).toHaveBeenCalledTimes(6);
    // A text that was not in the file yet is scanned again once it is.
    check(path, { content: 'new' });
    writeFileSync(path, 'new');
    scan(path);
    expect(real).toHaveBeenCalledTimes(8);
  });
});
