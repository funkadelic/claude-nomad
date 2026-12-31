import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import {
  b,
  canPush,
  nomad,
  origin,
  projOf,
  refusePushes,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const S1 = 'shared/projects/p/s1.jsonl';
/** Assembled here, so that the scan of this repo does not report it. */
const token = ['gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('');
/** Long enough that a line added at its end does not conflict with a change to its start. */
const session = `{"t":"${token}"}\n${'{"x":1}\n'.repeat(9)}`;
const encoded = Buffer.from(`token ${token}`).toString('base64');
const inOriginNow = (): string => gitOut(['show', `main:${S1}`], origin);

describe.skipIf(!canPush)('a push that stops after Redact', () => {
  useTwoHosts();

  /** Write a file of host b's sessions that is no longer in use. */
  function put(rel: string, text: string): string {
    const path = join(b.claudeHome, 'projects', encodePath(projOf(b)), rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    age(path);
    return path;
  }

  const age = (path: string): void => {
    const then = new Date(Date.now() - 3_600_000);
    utimesSync(path, then, then);
  };

  /** Give both hosts session s1, which has the token. */
  function shareSession(): string {
    pushUpstreamChange(origin, tmp, S1, session, 'one');
    nomad(b, ['pull']);
    const s1 = join(b.claudeHome, 'projects', encodePath(projOf(b)), 's1.jsonl');
    age(s1);
    return s1;
  }

  const continueElsewhere = (): void =>
    pushUpstreamChange(origin, tmp, S1, `${session}{"from":"other"}\n`, 'two');

  itOffWindows.each(['before', 'after'])(
    'does not send the redacted old copy over a session continued elsewhere %s it',
    (when) => {
      const s1 = shareSession();
      if (when === 'before') continueElsewhere();
      const output = put('s1/tool-results/o.txt', `${token}\n${encoded}\n`);
      expect(nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED)).not.toContain(token);
      expect(readFileSync(s1, 'utf8')).toContain('[REDACTED:github-pat]');
      if (when === 'after') continueElsewhere();
      writeFileSync(output, 'clean\n');
      nomad(b, ['push']);
      expect(inOriginNow()).toContain('"from":"other"');
    },
  );

  it('can push again after git refused the push, and keeps the newer session', () => {
    shareSession();
    continueElsewhere();
    put('s1/tool-results/o.txt', `${token}\n`);
    const allow = refusePushes();
    nomad(b, ['push', '--redact-all'], EXIT.GENERIC_FAILURE);
    allow();
    nomad(b, ['push']);
    expect(inOriginNow()).toContain('"from":"other"');
    const output = gitOut(['show', 'main:shared/projects/p/s1/tool-results/o.txt'], origin);
    expect(output).toBe('[REDACTED:github-pat]');
  });

  describe.each(fewerOnWindows(['git refuses it', 'a secret is left'], 0))('when %s', (reason) => {
    const OUTPUT = 'shared/projects/p/s1/tool-results/o.txt';
    const RULE = 'shared/rules/r.md';

    /** Write a file in b's sync repo, and stage it if `isStaged`. */
    function inRepo(path: string, text: string, isStaged = false): void {
      mkdirSync(dirname(join(b.repo, path)), { recursive: true });
      writeFileSync(join(b.repo, path), text);
      if (isStaged) g(['add', '--', path], b.repo);
    }

    /** Give b a secret to redact, next to an older copy of a session. */
    function prepare(): void {
      shareSession();
      continueElsewhere();
      put('s1/tool-results/o.txt', reason === 'git refuses it' ? token : `${token}\n${encoded}`);
    }
    /** Push with Redact, which stops with nomad's files staged. */
    function pushAndStop(): void {
      if (reason !== 'git refuses it') {
        nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
        return;
      }
      const allow = refusePushes();
      nomad(b, ['push', '--redact-all'], EXIT.GENERIC_FAILURE);
      allow();
    }
    /** Pull a new commit, which makes git drop what is only staged. */
    function pullNews(): string {
      pushUpstreamChange(origin, tmp, 'shared/rules/news.md', 'news\n', 'news');
      return nomad(b, ['pull']);
    }

    itOffWindows('nomad does not take its own staged files for those of the user', () => {
      prepare();
      pushAndStop();
      inRepo(OUTPUT, 'other\n');
      expect(pullNews()).not.toContain('staged for');
      put('s1/tool-results/o.txt', 'clean\n');
      expect(nomad(b, ['push'])).not.toContain('staged for');
    });

    it.each(fewerOnWindows(['before', 'after'], 0))(
      'nomad saves and names what the user staged %s it',
      (when) => {
        prepare();
        if (when === 'before') inRepo(RULE, 'mine\n', true);
        pushAndStop();
        if (when === 'after') inRepo(RULE, 'mine\n', true);
        inRepo(RULE, 'on disk\n');
        const said = pullNews();
        expect(said).toContain(`staged for 1 file: ${RULE}.`);
        expect(said).not.toContain(OUTPUT);
      },
    );
  });

  itOffWindows.each([true, false])(
    'names no replaced session when only its secret went (sent from here: %s)',
    (isOwn) => {
      const s1 = shareSession();
      if (isOwn) {
        // Without the token, so that this push goes out.
        writeFileSync(s1, '{"x":0}\n');
        nomad(b, ['push']);
        pushUpstreamChange(origin, tmp, S1, session, 'back');
        nomad(b, ['pull']);
        age(s1);
      }
      continueElsewhere();
      const output = put('s1/tool-results/o.txt', `${token}\n${encoded}\n`);
      nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      writeFileSync(output, 'clean\n');
      nomad(b, ['pull']);
      // The pull brought back the output with the encoded secret.
      writeFileSync(output, 'clean\n');
      expect(nomad(b, ['push'])).not.toContain('replaced');
      expect(inOriginNow()).toMatch(/^\{"t":"\[REDACTED:github-pat\]"\}[^]*"from":"other"/);
    },
  );

  describe('with a copy of the secret that gitleaks cannot decode', () => {
    const base64 = Buffer.from(token).toString('base64');
    // The `n` of the line break is read as part of the base64 text.
    const hidden = `{"s":"out\\n${base64}"}\n`;
    const plain = `{"t":"${token}"}\n`;
    const apiKey = `{"t":"api_key = ${base64} end"}\n`;

    /** Write session s1, and s2 with the hidden copy. */
    function putTwo(text: string): string {
      put('s2.jsonl', hidden);
      return put('s1.jsonl', text);
    }

    /** Run nomad twice; it must refuse, change nothing and send nothing, and not show the secret. */
    function expectRefused(args: string[], status: number, s1: string, names: string): void {
      const before = readFileSync(s1, 'utf8');
      for (let run = 1; run <= 2; run++) {
        const said = nomad(b, args, status);
        expect(said).toContain(names);
        expect(said).not.toContain(token);
        expect(said).not.toContain(base64.slice(4, 20));
        expect(readFileSync(s1, 'utf8')).toBe(before);
      }
      expect(gitOut(['log', '-p', 'main'], origin)).not.toContain(base64.slice(4, 40));
    }

    const url = Buffer.from(`~~~${token}`).toString('base64url');
    it.each(
      fewerOnWindows(
        [
          ['on the same line', `{"t":"${token}","s":"out\\n${base64}"}\n`, 'line 1'],
          ['on another line', plain + hidden, 'line 2'],
          ['in base64url', `${plain}{"s":"x${url}"}\n`, 'line 2'],
          ['in hex', `${plain}{"s":"a${Buffer.from(token).toString('hex')}"}\n`, 'line 2'],
          [
            'next to one gitleaks decodes',
            `${apiKey.slice(0, -2)},"s":"\\n${base64}"}\n`,
            'line 1',
          ],
        ],
        0,
      ),
    )('push sends nothing, however often it is tried: %s', (_name, text, line) => {
      const s1 = put('s1.jsonl', text);
      expectRefused(['push', '--redact-all'], EXIT.LEAK_BLOCKED, s1, `${s1}  ${line} [github-pat]`);
    });

    itOffWindows.each(['_', '-', '.', ''])(
      'finds one joined to the name of the key by "%s"',
      (joint) => {
        const value = ['x8Kq2Lm9Zr4', 'Tn7Vb1Wc6Yd3Ef5Gh0Jp'].join('');
        const hex = Buffer.from(value).toString('hex');
        const s1 = put('s1.jsonl', `{"t":"id ${hex}${joint}api_key=${value}\\n"}\n`);
        const names = `${s1}  line 1 [generic-api-key] in hex`;
        expectRefused(['push', '--redact-all'], EXIT.LEAK_BLOCKED, s1, names);
        expectRefused(['redact', 's1'], EXIT.GENERIC_FAILURE, s1, names);
        expect(gitOut(['log', '-p', 'main'], origin)).not.toContain(hex);
      },
    );

    itOffWindows.each([
      ['a plain secret', plain],
      ['an encoded one that is also an API key', apiKey],
    ])('push looks in the other sessions for %s', (_name, text) => {
      const s1 = putTwo(text);
      expectRefused(['push', '--redact-all'], EXIT.LEAK_BLOCKED, s1, 's2.jsonl  line 1');
    });

    itOffWindows.each([
      ['a plain secret', plain, []],
      ['an encoded one that is also an API key', apiKey, []],
      ['one rule of two that report the same text', apiKey, ['--rule', 'generic-api-key']],
    ])('nomad redact leaves %s for push to find', (_name, text, rule) => {
      const s1 = putTwo(text);
      const args = ['redact', 's1', ...rule];
      expect(nomad(b, [...args, '--dry-run'])).toContain('would not redact session s1');
      expectRefused(args, EXIT.GENERIC_FAILURE, s1, 's2.jsonl  line 1');
      nomad(b, ['push'], EXIT.LEAK_BLOCKED);
    });

    itOffWindows('goes on once the copy is gone', () => {
      const s1 = putTwo(plain);
      nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      put('s2.jsonl', '{"s":"out"}\n');
      nomad(b, ['redact', 's1']);
      expect(readFileSync(s1, 'utf8')).toBe('{"t":"[REDACTED:github-pat]"}\n');
      nomad(b, ['push', '--full-scan']);
      expect(inOriginNow()).toBe('{"t":"[REDACTED:github-pat]"}');
      expect(gitOut(['show', 'main:shared/projects/p/s2.jsonl'], origin)).toBe('{"s":"out"}');
    });

    it('nomad redact finds the one a stopped push left in the sync repo', () => {
      put('s0.jsonl', '{}\n');
      nomad(b, ['push']);
      const s1 = putTwo(plain);
      nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      rmSync(join(dirname(s1), 's2.jsonl'));
      const left = join(b.repo, 'shared', 'projects', 'p', 's2.jsonl');
      expectRefused(['redact', 's1'], EXIT.GENERIC_FAILURE, s1, `${left}  line 1`);
      rmSync(left);
      nomad(b, ['redact', 's1']);
      nomad(b, ['push']);
      expect(inOriginNow()).toBe('{"t":"[REDACTED:github-pat]"}');
    });

    itOffWindows('stops on one in a commit that was not sent, until that is taken back', () => {
      put('s2.jsonl', hidden);
      const allow = refusePushes();
      nomad(b, ['push'], EXIT.GENERIC_FAILURE);
      allow();
      // With one made by hand, push does not take them back itself.
      g(['commit', '-q', '--allow-empty', '-m', 'by hand'], b.repo);
      const s2 = put('s2.jsonl', `${hidden}{"x":1}\n`);
      const s1 = put('s1.jsonl', plain);
      const both = nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      expect(both.split(`${s2}  line 1 [github-pat] in base64`)).toHaveLength(3);
      put('s2.jsonl', '{"s":"out"}\n');
      const where = 's2.jsonl  line 1 [github-pat] in base64, in a commit that was not sent yet';
      expectRefused(['redact', 's1'], EXIT.GENERIC_FAILURE, s1, where);
      expectRefused(['push', '--redact-all'], EXIT.LEAK_BLOCKED, s1, `${s2}  line 1`);
      const said = nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      const [, sent] = /\n {2}git -C .* reset --soft (\w+)\n/.exec(said)!;
      g(['reset', '--soft', sent], b.repo);
      nomad(b, ['push', '--redact-all']);
      expect(inOriginNow()).toBe('{"t":"[REDACTED:github-pat]"}');
      expect(gitOut(['log', '-p', 'main'], origin)).not.toContain(base64.slice(4, 40));
    });

    itOffWindows('sends none of it from a commit that push takes back itself', () => {
      put('s2.jsonl', hidden);
      const allow = refusePushes();
      nomad(b, ['push'], EXIT.GENERIC_FAILURE);
      allow();
      put('s1.jsonl', plain);
      const said = nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      expect(said).toContain('s2.jsonl  line 1 [github-pat] in base64');
      put('s2.jsonl', '{"s":"out"}\n');
      nomad(b, ['push', '--redact-all']);
      expect(inOriginNow()).toBe('{"t":"[REDACTED:github-pat]"}');
      expect(gitOut(['log', '-p', 'main'], origin)).not.toContain(base64.slice(4, 40));
    });

    itOffWindows('goes on when the secret is allowed', () => {
      putTwo(plain);
      const said = nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
      const [, seen] = /allow it instead: nomad allow "(.*)"/.exec(said)!;
      nomad(b, ['allow', seen]);
      nomad(b, ['push']);
      expect(inOriginNow()).toBe(plain.trim());
    });

    itOffWindows(
      'redacts next to a copy that gitleaks does decode, which still stops the push',
      () => {
        put('s2.jsonl', `{"s":"${base64}"}\n`);
        const s1 = put('s1.jsonl', plain);
        for (let run = 1; run <= 2; run++) {
          const said = nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
          expect(said).not.toContain('does not see');
          age(join(dirname(s1), 's2.jsonl'));
        }
        expect(readFileSync(s1, 'utf8')).toContain('[REDACTED:github-pat]');
        expect(gitOut(['ls-tree', '-r', '--name-only', 'main'], origin)).not.toContain('s2.jsonl');
      },
    );
  });

  itOffWindows('still sends the redacted copy when no other machine changed the session', () => {
    shareSession();
    const output = put('s1/tool-results/o.txt', `${token}\n${encoded}\n`);
    nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
    writeFileSync(output, 'clean\n');
    nomad(b, ['push']);
    expect(inOriginNow()).toMatch(/^\{"t":"\[REDACTED:github-pat\]"\}/);
  });

  it('still sends a session that was also changed here', () => {
    const s1 = shareSession();
    writeFileSync(s1, `${session}{"from":"here"}\n`);
    age(s1);
    const output = put('s1/tool-results/o.txt', `${token}\n${encoded}\n`);
    continueElsewhere();
    nomad(b, ['push', '--redact-all'], EXIT.LEAK_BLOCKED);
    writeFileSync(output, 'clean\n');
    expect(nomad(b, ['push'])).toContain('another machine may have changed');
    expect(inOriginNow()).toContain('"from":"here"');
  });
});
