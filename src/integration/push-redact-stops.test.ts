import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { encodePath } from '../core/utils.json.ts';
import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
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

  it.each(['before', 'after'])(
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

  it.each([true, false])(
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

  it('still sends the redacted copy when no other machine changed the session', () => {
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
