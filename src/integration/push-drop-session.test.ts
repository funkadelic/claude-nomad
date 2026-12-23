import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { encodePath } from '../core/utils.json.ts';
import { gitOut } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, b, canPush, nomad, origin, projOf, useTwoHosts } from '../test-support/two-hosts.ts';
import { type Host, runNomad } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

// Built here, so that no scanner takes it for a real token.
const TOKEN = ['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_');
const P = 'shared/projects/p';

const sessionsOf = (h: Host): string => join(h.claudeHome, 'projects', encodePath(projOf(h)));

/** Push as in a terminal, answering the one question about a secret with `answer`. */
const pushAnswering = (h: Host, answer: string): { status: number; said: string } => {
  const script = `
    import { Readable } from 'node:stream';
    const stdin = Object.assign(Readable.from(['${answer}\\n']), { isTTY: true });
    Object.defineProperty(process, 'stdin', { value: stdin });
    Object.defineProperty(process.stdout, 'isTTY', { value: true });`;
  const preload = ['--import', `data:text/javascript,${encodeURIComponent(script)}`];
  const r = runNomad(h, ['push'], preload);
  return { status: r.status, said: r.stdout + r.stderr };
};

describe.skipIf(!canPush)('Drop session in the push menu', () => {
  useTwoHosts();

  it.each([
    ['only this machine changed the session', '1\n'],
    ['another machine added lines to it', '1\nb\n'],
  ])('keeps the synced copy when %s', (_name, synced) => {
    mkdirSync(sessionsOf(a), { recursive: true });
    applyFiles(sessionsOf(a), { 's.jsonl': '1\n', 's/sub.txt': '1\n', 'other.jsonl': '1\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    applyFiles(sessionsOf(b), { 's.jsonl': synced, 's/b.txt': 'b\n' });
    nomad(b, ['push']);
    const mine = `1\n${TOKEN}\n`;
    applyFiles(sessionsOf(a), { 's.jsonl': mine, 's/new.txt': 'a\n', 'other.jsonl': '1\n2\n' });

    const { status, said } = pushAnswering(a, 'd');

    expect(status, said).toBe(EXIT.SUCCESS);
    expect(said).toContain('dropped session s from this push');
    expect(said).not.toContain('replaced');
    const show = (path: string): string => gitOut(['show', `main:${P}/${path}`], origin);
    expect(gitOut(['ls-tree', '-r', '--name-only', `main:${P}`], origin).split('\n')).toEqual([
      'other.jsonl',
      's.jsonl',
      's/b.txt',
      's/sub.txt',
    ]);
    expect(show('s.jsonl')).toBe(synced.trim());
    expect(show('other.jsonl')).toBe('1\n2');
    expect(readFileSync(join(sessionsOf(a), 's.jsonl'), 'utf8')).toBe(mine);

    // Not recorded as sent, so the next push stops on it again.
    const again = pushAnswering(a, '');
    expect(again.status, again.said).toBe(EXIT.LEAK_BLOCKED);
    expect(again.said).toContain(`${P}/s.jsonl:2`);
  });

  it('a pull after it keeps the lines added here', () => {
    applyFiles(sessionsOf(a), { 's.jsonl': '1\n', 'other.jsonl': '1\n' });
    nomad(a, ['push']);
    const mine = `1\n${TOKEN}\n`;
    applyFiles(sessionsOf(a), { 's.jsonl': mine, 'other.jsonl': '1\n2\n' });
    expect(pushAnswering(a, 'd').status).toBe(EXIT.SUCCESS);
    nomad(a, ['pull']);
    expect(readFileSync(join(sessionsOf(a), 's.jsonl'), 'utf8')).toBe(mine);
    expect(pushAnswering(a, '').status).toBe(EXIT.LEAK_BLOCKED);
  });
});
