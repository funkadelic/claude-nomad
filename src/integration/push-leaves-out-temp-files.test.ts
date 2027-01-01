import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  canPush,
  nomad,
  origin,
  projOf,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { runNomad } from '../test-support/world.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const FOLDER = 'shared/projects/p/memory';
const memory = (): string => join(a.claudeHome, 'projects', encodePath(projOf(a)), 'memory');
const here = (files: Record<string, string | null>): void => applyFiles(memory(), files);
const sent = (): string[] =>
  gitOut(['ls-tree', '-r', '--name-only', 'main'], origin)
    .split('\n')
    .filter((path) => path.startsWith(`${FOLDER}/`))
    .map((path) => path.slice(FOLDER.length + 1));

/** Give the projects other paths. */
const setMap = (projects: Record<string, Record<string, string>>): void => {
  const map = JSON.stringify({ projects, extras: {} });
  pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
};

/** A push that stops as if the disk were full when a copied file gets its name. */
const pushStoppedAt = (name: string): void => {
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(to).endsWith(${JSON.stringify(name)})) {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();`;
  const preload = ['--import', `data:text/javascript,${encodeURIComponent(script)}`];
  const r = runNomad(a, ['push'], preload);
  expect(r.status, r.stdout + r.stderr).toBe(1);
  expect(r.stdout + r.stderr).toContain('disk full');
};

describe.skipIf(!canPush)('temporary files of a command that was stopped', () => {
  useTwoHosts(() => {
    applyFiles(dirname(memory()), { 's.jsonl': '{}\n' });
    here({ 'n.md': 'note\n', 'notes.tmp.123': 'real\n' });
    nomad(a, ['push']);
  });

  it.each<[string, string[][]]>(
    fewerOnWindows(
      [
        ['push', [['push']]],
        ['pull, then push', [['pull'], ['push']]],
        ['sync', [['sync']]],
        ['dry run, then push', [['push', '--dry-run'], ['push']]],
      ],
      0,
    ),
  )('a private memory file is not sent: %s', (_name, next) => {
    here({ 'x.md': 'private\n', '.gitignore': 'x.md\n', 'new.md': 'new\n' });
    pushStoppedAt('x.md');
    // Whatever a stopped push leaves in the project folder, a later one can take for a file to send.
    const left = gitOut(['ls-files', '--others', '--', 'shared'], a.repo).split('\n');
    expect(left).toContain('shared/.nomad-tmp-session');
    expect(left.filter((path) => path.includes('x.md'))).toEqual([]);
    for (const args of next) nomad(a, args);
    expect(sent()).toEqual(['.gitignore', 'n.md', 'new.md', 'notes.tmp.123']);
    expect(gitOut(['log', '-p', '--format=', 'main'], origin)).not.toContain('+private');
    expect(readFileSync(join(memory(), 'x.md'), 'utf8')).toBe('private\n');
    expect(readdirSync(join(a.repo, 'shared', 'projects'))).toEqual(['p']);
    expect(existsSync(join(a.repo, 'shared', '.nomad-tmp-session'))).toBe(false);
  });

  itOffWindows(
    'do not block a push after a full copy, or once the project has no path here',
    () => {
      here({ 'x.md': 'private\n', '.gitignore': 'x.md\n' });
      pushStoppedAt('x.md');
      // What a stopped full copy leaves is a folder.
      applyFiles(join(a.repo, 'shared', 'projects', 'p.nomad-tmp'), { 'x.md': 'private\n' });
      here({ 'n.md': 'newer\n' });
      nomad(a, ['push']);
      expect(readdirSync(join(a.repo, 'shared', 'projects'))).toEqual(['p']);

      here({ 'x.md': 'private 2\n' });
      pushStoppedAt('x.md');
      applyFiles(join(a.repo, FOLDER), { 'x.md.tmp.4711': 'private\n' });
      setMap({ p: { 'host-b': '/x' }, q: { 'host-a': join(tmp, 'elsewhere') } });
      nomad(a, ['push', '--dry-run']);
      nomad(a, ['push']);
      expect(gitOut(['log', '-p', '--format=', 'main'], origin)).not.toContain('+private');
    },
  );

  it('do not collide with a project named like the temp folder of another', () => {
    setMap({ p: { 'host-a': projOf(a) }, 'p.nomad-tmp': { 'host-b': '/x' } });
    const kept = 'shared/projects/p.nomad-tmp/memory/k.md';
    pushUpstreamChange(origin, tmp, kept, 'theirs\n', 'other project');
    here({ 'n.md': 'newer\n' });
    nomad(a, ['push']);
    expect(gitOut(['show', `main:${FOLDER}/n.md`], origin)).toBe('newer');
    expect(gitOut(['show', `main:${kept}`], origin)).toBe('theirs');

    // A full copy needs that folder, and stops before it changes anything.
    here({ 'n.md': 'newest\n' });
    const manifest = join(a.home, '.cache', 'claude-nomad', 'push-manifest-host-a.json');
    const state = (): string[] => [
      gitOut(['rev-parse', 'main'], origin),
      gitOut(['rev-parse', 'HEAD'], a.repo),
      gitOut(['status', '--porcelain'], a.repo),
      readFileSync(manifest, 'utf8'),
    ];
    const before = state();
    expect(nomad(a, ['push', '--full-scan'], 1)).toContain('has a project named p.nomad-tmp');
    expect(state()).toEqual(before);
  });

  itOffWindows('do not go out with a commit that an earlier push could not send', () => {
    const text = 'private\n';
    applyFiles(join(a.repo, FOLDER), { 'x.md.tmp.4711': text });
    g(['add', '-A'], a.repo);
    g(['commit', '-q', '-m', 'chore: sync from host-a'], a.repo);
    nomad(a, ['pull']);
    expect(existsSync(join(memory(), 'x.md.tmp.4711'))).toBe(false);
    here({ 'n.md': 'newer\n' });
    expect(nomad(a, ['push', '--dry-run'])).not.toContain('that you deleted here');
    nomad(a, ['push']);
    expect(gitOut(['log', '-p', '--format=', 'main'], origin)).not.toContain('+private');
    expect(gitOut(['show', `main:${FOLDER}/n.md`], origin)).toBe('newer');
  });

  it.each(fewerOnWindows<[string[]]>([[['push']], [['pull']], [['sync']]], 1))(
    'one of an older nomad goes on %j',
    (args) => {
      here({ 'x.md': 'private\n', '.gitignore': 'x.md\n' });
      applyFiles(join(a.repo, FOLDER), { 'x.md.tmp.4711': 'private\n' });
      g(['add', '-A'], a.repo);
      pushUpstreamChange(origin, tmp, `${FOLDER}/theirs.tmp.7`, 'theirs\n', 'change');
      const preview = nomad(a, [...args, '--dry-run']);
      expect(preview.split('would remove 1 file that an earlier push left')).toHaveLength(2);
      expect(existsSync(join(a.repo, FOLDER, 'x.md.tmp.4711'))).toBe(true);
      expect(nomad(a, args)).toContain(`left in the sync repo folder: ${FOLDER}/x.md.tmp.4711.`);
      nomad(a, ['push']);
      expect(sent()).toEqual(['.gitignore', 'n.md', 'notes.tmp.123', 'theirs.tmp.7']);
      expect(existsSync(join(memory(), 'x.md.tmp.4711'))).toBe(false);
    },
  );

  it('a link that a stopped pull left in a skill or `.claude` is not sent', () => {
    const name = '.nomad-link.01234567-89ab-4cde-8f01-23456789abcd';
    applyFiles(join(skillsOf(a), 'tool'), {
      [name]: 'x\n',
      [`d/${name}`]: 'x\n',
      'open.md': 'x\n',
    });
    applyFiles(join(projOf(a), '.claude'), {
      [name]: 'x\n',
      [`d/${name}`]: 'x\n',
      'open.md': 'x\n',
    });
    nomad(a, ['push']);
    const paths = gitOut(['ls-tree', '-r', '--name-only', 'main'], origin);
    expect(paths).toContain('shared/skills/tool/open.md');
    expect(paths).toContain('shared/extras/p/.claude/open.md');
    expect(paths).not.toContain(name);
  });
});
