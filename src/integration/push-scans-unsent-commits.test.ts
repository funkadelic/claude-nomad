import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  canPush,
  CLAUDE,
  nomad,
  origin,
  projOf,
  refusePushes,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

/** A made-up token, put together at run time. */
const TOKEN = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
const HAND = 'shared/projects/p/hand.jsonl';

describe.skipIf(!canPush)('a push with a commit made by hand in the sync repo', () => {
  useTwoHosts();

  const isSent = (path: string): boolean => gitOut(['ls-tree', 'main', '--', path], origin) !== '';
  const session = (id: string, text: string): void => {
    const dir = join(a.claudeHome, 'projects', encodePath(projOf(a)));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), text);
  };
  const commitByHand = (text: string): void => {
    applyFiles(a.repo, { [HAND]: text });
    g(['add', HAND], a.repo);
    g(['commit', '-q', '-m', 'by hand'], a.repo);
  };

  it('stops on a secret in it when there is nothing else to send, and does not say to send it', () => {
    commitByHand(`{"text":"${TOKEN}"}\n`);
    for (const args of [['push', '--dry-run'], ['push'], ['sync']]) {
      const out = nomad(a, args, 5);
      expect(out).toContain(`${HAND}:1  github-pat`);
      expect(out).not.toContain('then send them with');
    }
  });

  it('says to send one without a secret when there is nothing else to send', () => {
    commitByHand('{}\n');
    expect(nomad(a, ['push'])).toContain('then send them with');
  });

  it('stops on a secret in it, in every command, until the commit is undone', () => {
    session('clean', '{}\n');
    commitByHand(`{"text":"${TOKEN}"}\n`);
    for (const args of [['push', '--dry-run'], ['push'], ['push', '--allow-all'], ['sync']]) {
      const out = nomad(a, args, 5);
      expect(out).toContain(`${HAND}:1  github-pat`);
      expect(out).not.toContain('no leaks');
      expect(out).not.toContain(TOKEN);
    }
    expect(isSent(HAND)).toBe(false);
    expect(isSent('shared/projects/p/clean.jsonl')).toBe(false);
    // What the message says to do.
    g(['reset', '-q', '--soft', '@{u}'], a.repo);
    expect(nomad(a, ['push'], 5)).toContain('Session hand:');
    nomad(a, ['push', '--allow-all']);
    expect(isSent(HAND)).toBe(true);
  });

  it('sends one without a secret', () => {
    session('clean', '{}\n');
    commitByHand('{}\n');
    expect(nomad(a, ['push'])).toContain('no leaks');
    expect(isSent(HAND)).toBe(true);
  });

  it('asks again when git merged what was allowed in a refused commit onto another line', () => {
    const file = (text: string): void =>
      applyFiles(projOf(a), { '.claude/commands/edit.md': text });
    const lines = '1\n'.repeat(9);
    file(lines);
    nomad(a, ['push']);
    file(`${lines}${TOKEN}\n`);
    const accept = refusePushes();
    nomad(a, ['push', '--allow-all'], 1);
    accept();
    const path = `${CLAUDE}/commands/edit.md`;
    pushUpstreamChange(origin, tmp, path, `top\n${lines}`, 'other machine');
    // The other machine's line stays, so the allowed one is no longer where it was.
    expect(nomad(a, ['push'], EXIT.LEAK_BLOCKED)).toContain('edit.md:11');
    nomad(a, ['push', '--allow-all']);
    expect(gitOut(['show', `main:${path}`], origin)).toBe(`top\n${lines}${TOKEN}`);
  });

  it('sends a commit of an earlier push that was refused, with what was allowed there', () => {
    session('allowed', `{"text":"${TOKEN}"}\n`);
    const accept = refusePushes();
    nomad(a, ['push', '--allow-all'], 1);
    accept();
    session('next', '{}\n');
    nomad(a, ['push']);
    expect(isSent('shared/projects/p/allowed.jsonl')).toBe(true);
    expect(isSent('shared/projects/p/next.jsonl')).toBe(true);
  });
});
