import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  recordOf,
  refusePushes,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import type { Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const PLAN = 'shared/extras/p/.planning/x.md';
const DOC = 'shared/extras/p/CLAUDE.md';

/** Change `.planning/x.md` and `CLAUDE.md` of the project on `h`. */
const edit = (h: Host, text: string): void =>
  applyFiles(projOf(h), { '.planning/x.md': text, 'CLAUDE.md': text });
const inOrigin = (): string[] => [PLAN, DOC].map((p) => gitOut(['show', `main:${p}`], origin));

/** What push says about versions it replaces. */
const named = (verb: string): string =>
  `this machine's copy ${verb} 2 files that another machine may have changed: ${PLAN}, ${DOC}. `;
/** Whether push speaks of any version it replaces. */
const isNaming = (said: string): boolean => said.includes("this machine's copy");

describe.skipIf(!canPush)('another version of .planning files and CLAUDE.md', () => {
  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a), 'host-b': projOf(b) } };
    const map = JSON.stringify({ projects, extras: { p: ['.planning', 'CLAUDE.md'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    for (const h of [a, b]) g(['pull', '-q', '--rebase'], h.repo);
    edit(a, '1\n');
    expect(isNaming(nomad(a, ['push']))).toBe(false);
    nomad(b, ['pull']);
    // Another length: on native Windows, git can miss an edit in the same second that keeps the size.
    edit(b, 'theirs\n');
    expect(isNaming(nomad(b, ['push']))).toBe(false);
    expect(inOrigin()).toEqual(['theirs', 'theirs']);
  });

  it('is named once by a push without a pull, and first by a dry run', () => {
    edit(a, 'a\n');
    expect(nomad(a, ['push', '--dry-run'])).toContain(named('would replace'));
    expect(nomad(a, ['push'])).toContain(named('replaced'));
    expect(inOrigin()).toEqual(['a', 'a']);
    edit(a, 'a2\n');
    expect(isNaming(nomad(a, ['push']))).toBe(false);
  });

  it('is named by a sync, whose pull keeps an edited copy here', () => {
    edit(a, 'a\n');
    nomad(a, ['pull']);
    expect(nomad(a, ['sync', '--dry-run'])).toContain(named('would replace'));
    expect(nomad(a, ['sync'])).toContain(named('replaced'));
    expect(inOrigin()).toEqual(['a', 'a']);
    expect(isNaming(nomad(a, ['sync']))).toBe(false);
  });

  it('is not named by a push that the remote refused, but by the next one, which sends it', () => {
    edit(a, 'a\n');
    const allow = refusePushes();
    expect(isNaming(nomad(a, ['push'], 1))).toBe(false);
    allow();
    expect(inOrigin()).toEqual(['theirs', 'theirs']);
    expect(nomad(a, ['push'])).toContain(named('replaced'));
    expect(inOrigin()).toEqual(['a', 'a']);
  });

  it('is not named for own edits with the record of an older nomad, nor for private files', () => {
    const path = recordOf(b);
    const record = JSON.parse(readFileSync(path, 'utf8')) as { files: Record<string, unknown> };
    const others = Object.entries(record.files).filter(
      ([key]) => !key.startsWith(`${PLAN}\0`) && !key.startsWith(`${DOC}\0`),
    );
    expect(others).toHaveLength(Object.keys(record.files).length - 2);
    writeFileSync(path, JSON.stringify({ ...record, files: Object.fromEntries(others) }));
    edit(b, 'b2\n');
    applyFiles(projOf(b), { '.planning/.gitignore': 'secret.md\n', '.planning/secret.md': 's\n' });
    expect(isNaming(nomad(b, ['push']))).toBe(false);
    // Another machine drops the rule, so nomad holds the file.
    pushUpstreamChange(origin, tmp, 'shared/extras/p/.planning/.gitignore', '\n', 'rule');
    rmSync(join(projOf(b), '.planning', '.gitignore'));
    applyFiles(projOf(b), { '.planning/secret.md': 's2\n' });
    const said = nomad(b, ['push']);
    expect(said).toContain('did not send 1 private file');
    expect(isNaming(said)).toBe(false);
    expect(existsSync(join(projOf(b), '.planning', 'secret.md'))).toBe(true);
  });
});
