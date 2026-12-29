import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitInit, gitOut } from '../test-support/git.ts';
import { tmpIgnoresCase } from '../test-support/ignores-case.ts';
import {
  applyFiles,
  asOneFolder,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const EXTRAS = 'shared/extras/p';
const PROJECT = 'shared/projects/p';
const RULES = '*.private\nmemory/\nCLAUDE.md\n';

let tmp: string;
let w: SyncedWorld;
let sessions: string;
let said: string[];
const skillsHere = (): string => join(w.home, '.claude', 'skills');

/** The list of private files after a rebase that brings `files` from another machine. */
const holdWhile = async (files: Record<string, string | null>): Promise<string[]> => {
  w.upstream(files);
  const { rebaseHolding } = await import('./held-rebase.ts');
  rebaseHolding(w.repo, [], w.rebase);
  return held();
};
const held = async (): Promise<string[]> => (await import('./held-files.ts')).readList(w.repo);
/** Write the map with the extras of project `p`, and `rules` in the root of the sync repo. */
const setUp = (rules: string, more: Record<string, string | null> = {}): void => {
  const projects = {
    p: { 'test-host': w.proj },
    later: { 'test-host': 'TBD' },
    empty: { 'test-host': join(tmp, 'empty') },
  };
  const map = { projects, extras: { p: ['.claude', '.planning', 'CLAUDE.md'] } };
  w.upstream({ 'path-map.json': JSON.stringify(map), '.gitignore': rules, ...more });
  w.rebase();
};

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-local-'));
  w = makeSyncedWorld(tmp);
  const { encodePath } = await import('../core/utils.json.ts');
  sessions = join(w.home, '.claude', 'projects', encodePath(w.proj));
  said = [];
  vi.spyOn(console, 'error').mockImplementation((text: unknown) => void said.push(String(text)));
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.doUnmock('../sync/remap.size.ts');
  vi.doUnmock('../sync/synced-clean.ts');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

/** Put a private and an open file in each folder push copies. */
const fill = (): void => {
  applyFiles(join(w.home, '.claude', 'skills', 'x'), { 'n.private': 'x\n', 'open.md': 'x\n' });
  applyFiles(w.proj, {
    '.claude/a/n.private': 'x\n',
    '.planning/n.private': 'x\n',
    '.planning/open.md': 'x\n',
    'CLAUDE.md': 'x\n',
  });
  applyFiles(sessions, { 'open.jsonl': '{}\n', 'memory/MEMORY.md': 'x\n', 'other.private': 'x\n' });
};
const PRIVATE = [
  `${EXTRAS}/.claude/a/n.private`,
  `${EXTRAS}/.planning/n.private`,
  `${EXTRAS}/CLAUDE.md`,
  'shared/projects/p/memory/',
  'shared/skills/x/n.private',
];

it.each([null, '*.other\n'])('holds new files of every kind when a rule goes (%j)', async (now) => {
  setUp(RULES);
  fill();
  expect((await holdWhile({ '.gitignore': now })).sort()).toEqual(PRIVATE);

  const { reportHeld, readPushStatus, stageAll } = await import('./held-files.ts');
  reportHeld(w.repo, readPushStatus(w.repo), true);
  expect(said.join()).toContain('would not send 5 private files or folders');
  for (const path of PRIVATE) expect(said.join()).toContain(path);

  // As push copies them later, with a file added to the hidden folder since.
  const files = [...PRIVATE.map((path) => path.replace(/\/$/, '/new.md')), 'shared/skills/x/o.md'];
  applyFiles(w.repo, Object.fromEntries(files.map((path) => [path, 'x\n'])));
  stageAll(w.repo);
  expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('shared/skills/x/o.md');
});

it('lists nothing while the rules still hide the files, or never did', async () => {
  setUp(RULES);
  fill();
  expect(await holdWhile({ '.gitignore': `${RULES}more\n` })).toEqual([]);
  setUp('');
  expect(await holdWhile({ '.gitignore': '*.log\n' })).toEqual([]);
});

it('lists nothing when the user removes the rule on this machine', async () => {
  setUp(RULES);
  fill();
  applyFiles(w.repo, { '.gitignore': null });
  expect(await holdWhile({ 'shared/other.md': 'x\n' })).toEqual([]);
});

it('does not hold a file that is in git', async () => {
  setUp(RULES);
  fill();
  applyFiles(w.repo, { [`${EXTRAS}/CLAUDE.md`]: 'x\n' });
  g(['add', '-f', `${EXTRAS}/CLAUDE.md`], w.repo);
  g(['commit', '-q', '-m', 'share'], w.repo);
  expect(await holdWhile({ '.gitignore': null })).not.toContain(`${EXTRAS}/CLAUDE.md`);
});

it('leaves a file to the .gitignore beside it here, unless a pull or an old copy needs the list', async () => {
  const rules = { '.gitignore': '*.mine\n', 'a.mine': 'x\n', 'b.mine': 'x\n' };
  const inRepo = ['.claude', '.planning'].map((name) => `${EXTRAS}/${name}/.gitignore`);
  setUp('', Object.fromEntries(inRepo.map((path) => [path, '*.mine\n'])));
  for (const name of ['.claude', '.planning']) applyFiles(join(w.proj, name), rules);
  applyFiles(w.repo, { [`${EXTRAS}/.claude/b.mine`]: 'x\n' });
  const list = await holdWhile(Object.fromEntries(inRepo.map((path) => [path, null])));
  // A pull removes the unchanged .planning/.gitignore here too.
  const wanted = ['.claude/b.mine', '.planning/a.mine', '.planning/b.mine'];
  expect(list.sort()).toEqual(wanted.map((path) => `${EXTRAS}/${path}`));
});

it('holds a hidden file of a shared folder on native Windows', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('USERPROFILE', w.home);
  vi.stubEnv('TEMP', tmp);
  setUp(RULES, { 'shared/commands/a.md': 'x\n' });
  applyFiles(join(w.home, '.claude', 'commands'), { 'n.private': 'x\n' });
  expect(await holdWhile({ '.gitignore': null })).toEqual(['shared/commands/n.private']);
});

it('uses the spelling git has where the disk ignores case', async () => {
  setUp(RULES, { 'shared/skills/Tool/a.md': 'x\n' });
  const skills = join(w.home, '.claude', 'skills');
  applyFiles(skills, { 'tool/n.private': 'x\n' });
  vi.resetModules();
  vi.doMock('node:fs', asOneFolder(join(skills, 'Tool'), join(skills, 'tool')));
  expect(await holdWhile({ '.gitignore': null })).toEqual(['shared/skills/Tool/n.private']);
});

it('looks in a linked memory folder like push, and past a broken link', async () => {
  setUp(RULES);
  applyFiles(tmp, { 'elsewhere/n.md': 'x\n' });
  mkdirSync(sessions, { recursive: true });
  symlinkSync(join(tmp, 'elsewhere'), join(sessions, 'memory'), 'junction');
  expect(await holdWhile({ '.gitignore': '*.private\n' })).toEqual(['shared/projects/p/memory/']);

  symlinkSync(join(tmp, 'gone'), join(sessions, 'broken'), 'junction');
  symlinkSync(sessions, join(sessions, 'loop'), 'junction');
  applyFiles(sessions, { 'sub/n.private': 'x\n', 'memory/n.private': 'x\n' });
  setUp('*.private\n');
  applyFiles(w.repo, { '.git/info/nomad-private': null });
  const list = await holdWhile({ '.gitignore': null });
  const names = ['memory/n.private', 'sub/n.private'];
  expect(list).toEqual(names.map((name) => `shared/projects/p/${name}`));
});

/** Change the map as another machine would. */
const mapOf = (name: string, extras: string[]): string =>
  JSON.stringify({ projects: { [name]: { 'test-host': w.proj } }, extras: { [name]: extras } });

it.each(['{', null])('checks the files again once the map is repaired (%j)', async (broken) => {
  setUp(RULES);
  fill();
  const { rebaseHolding } = await import('./held-rebase.ts');
  const map = readFileSync(join(w.repo, 'path-map.json'), 'utf8');
  w.upstream({ 'path-map.json': broken, '.gitignore': null });
  // A pull goes on, but no push may.
  rebaseHolding(w.repo, [], w.rebase);
  const stop = (): void => void rebaseHolding(w.repo, [], w.rebase, true);
  expect(stop).toThrow(/path-map\.json[^]*Nothing was sent\. Repair path-map\.json/);
  // The rule went two runs ago.
  expect((await holdWhile({ 'path-map.json': map })).sort()).toEqual(PRIVATE);
  expect(stop).not.toThrow();
});

it('holds files whose folder the same change starts to sync', async () => {
  setUp(RULES, { 'path-map.json': mapOf('p', []) });
  fill();
  const list = await holdWhile({
    '.gitignore': null,
    'path-map.json': mapOf('p', ['.planning', 'CLAUDE.md']),
  });
  expect(list).toEqual(expect.arrayContaining([`${EXTRAS}/.planning/n.private`]));
});

it('follows a project to its new name, and keeps the old one for its copies', async () => {
  setUp(RULES);
  fill();
  const old = await holdWhile({ '.gitignore': null });
  const list = await holdWhile({ 'path-map.json': mapOf('q', ['.planning', 'CLAUDE.md']) });
  const added = ['extras/q/.planning/n.private', 'extras/q/CLAUDE.md', 'projects/q/memory/'];
  expect(list.sort()).toEqual([...old, ...added.map((path) => `shared/${path}`)].sort());
});

/** Their file for every private one of `fill`. */
const theirs = (text: string): Record<string, string> =>
  Object.fromEntries(PRIVATE.map((path) => [path.replace(/\/$/, '/MEMORY.md'), text]));
const clashes = /shared something with the same name as 5 private files here[^]*changed neither/;

it('stops while another machine has a file of the same name, until its line is deleted', async () => {
  setUp(RULES);
  fill();
  const { stopAtClash } = await import('./held-clash.ts');
  const change = { '.gitignore': null, ...theirs('theirs\n') };
  await expect(holdWhile(change)).rejects.toThrow(clashes);
  const list = await held();
  expect(list).toEqual(expect.arrayContaining(Object.keys(theirs(''))));
  expect(() => stopAtClash(w.repo)).toThrow(
    /delete its line in [^]*nomad-private, then push again/,
  );

  // Moved away for a run, a file is still private when it is back.
  const claude = join(w.proj, 'CLAUDE.md');
  renameSync(claude, `${claude}.away`);
  await expect(holdWhile({ 'shared/a.md': 'x\n' })).rejects.toThrow('4 private files');
  renameSync(`${claude}.away`, claude);
  expect(() => stopAtClash(w.repo)).toThrow(clashes);

  // The line of the folder stays, and the rest of it is not private by that.
  const kept = list.filter((entry) => !(entry in theirs('')));
  expect(kept).toEqual(['shared/projects/p/memory/']);
  applyFiles(w.repo, { '.git/info/nomad-private': `${kept[0]}\n` });
  expect(await holdWhile({ 'shared/b.md': 'x\n' })).toEqual(kept);
});

it.skipIf(process.platform === 'win32')('a rule behind a link there hides nothing', async () => {
  const { hiddenPaths } = await import('./local-copies.ts');
  applyFiles(w.repo, { [`${PROJECT}/memory/y/.gitignore`]: 'a.md\n' });
  symlinkSync('y', join(w.repo, PROJECT, 'memory', 'z'));
  const paths = ['y', 'z'].map((name) => `${PROJECT}/memory/${name}/a.md`);
  expect([...hiddenPaths(w.repo, paths).keys()]).toEqual([paths[0]]);
});

describe('private files in a memory folder that another machine replaced', () => {
  const M = `${PROJECT}/memory`;
  /** What stops a push, by its place in the memory folder, with its rules. */
  const found = async (): Promise<Record<string, string[]>> => {
    const { localFiles } = await import('./local-copies.ts');
    const { replacedPrivate } = await import('./replaced-private.ts');
    const { files } = localFiles(w.repo, new Set());
    const rel = (path: string): string =>
      path
        .replace(`${M}/`, '')
        .replace(`${join(sessions, 'memory')}${sep}`, '')
        .replaceAll(sep, '/');
    return Object.fromEntries(
      replacedPrivate(w.repo, files, 'HEAD').map(({ file, place, rules }) => [
        `${rel(place)}: ${rel(file.path)}`,
        rules.map(rel),
      ]),
    );
  };
  /** Another machine syncs these and then replaces them; the rebase brought both. */
  const replace = (
    before: Record<string, string>,
    after: Record<string, string | null>,
    more: Record<string, string | null> = {},
  ): void => {
    const at = (files: Record<string, string | null>): Record<string, string | null> =>
      Object.fromEntries(Object.entries(files).map(([rel, text]) => [`${M}/${rel}`, text]));
    setUp('', at(before));
    w.upstream({ ...at(after), ...more });
    w.rebase();
  };
  const here = (files: Record<string, string>): void => applyFiles(join(sessions, 'memory'), files);
  const files = { 'z/a.md': 'x\n', 'z/s/a.md': 'x\n', 'z/b.md': 'x\n', 'a.md': 'x\n' };

  it('goes by the rules here, and by one above that only the sync repo has', async () => {
    replace({}, { z: 'file\n', '.gitignore': 'b.md\n' }, { [`${PROJECT}/.gitignore`]: 'top.md\n' });
    here({ ...files, 'z/top.md': 'x\n', 'z/c.md': 'x\n', 'z/.gitignore': 'a.md\n' });
    // The user's own ignore file does not count: it is about files like `.DS_Store`.
    applyFiles(w.repo, { '.git/info/exclude': 'c.md\n' });
    applyFiles(w.proj, { '.planning/.gitignore': '*\n', '.planning/z/a.md': 'x\n' });
    w.upstream({ [`${EXTRAS}/.planning/z`]: 'file\n', [`${EXTRAS}/.planning/.gitignore`]: '*\n' });
    w.rebase();
    expect(await found()).toEqual({
      'z: z/a.md': ['z/.gitignore'],
      'z: z/s/a.md': ['z/.gitignore'],
      'z: z/b.md': ['.gitignore'],
    });
    const { stopAtReplaced } = await import('./replaced-private.ts');
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow(
      `move ${join(sessions, 'memory', 'z')} out of the synced folder, then run`,
    );
  });

  it('counts a rule that is missing here and was there once', async () => {
    replace(
      { 'z/s/.gitignore': 'x\n', 'z/s/b.md': 'x\n', 'y/.gitignore': 'x\n' },
      { z: null, y: null },
    );
    w.upstream({ [`${M}/z`]: 'file\n', [`${M}/y`]: 'file\n' });
    w.rebase();
    here({ ...files, 'z/s/b.md': 'shared once\n', 'z/s/n/a.md': 'x\n', 'y/a.md': 'x\n' });
    expect(await found()).toEqual({
      'z: z/s/a.md': ['z/s/.gitignore'],
      'z: z/s/n/a.md': ['z/s/.gitignore'],
      'y: y/a.md': ['y/.gitignore'],
    });
    // The way out differs, so a replaced folder comes first.
    w.upstream({ [`${M}/y`]: null, [`${M}/y/.gitignore/k`]: 'k\n' });
    w.rebase();
    expect(Object.keys(await found())).toContain('y/.gitignore: y/a.md');
    const { stopAtReplaced } = await import('./replaced-private.ts');
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow(`in place of ${M}/z. nomad`);
    // One that hides only itself has nothing private.
    here({ 'z/s/.gitignore': '.gitignore\n', 'y/.gitignore': '' });
    expect(await found()).toEqual({});
  });

  it('counts a rule that only the push record has', async () => {
    replace({}, { z: 'file\n' });
    here(files);
    const { manifestPath } = await import('../core/config.ts');
    const entry = { size: 1, mtime: 1, hash: '' };
    const recorded = Object.fromEntries(
      ['.gitignore', 'z/.gitignore', 'z/s/n.md'].map((rel) => [
        join(sessions, 'memory', ...rel.split('/')),
        entry,
      ]),
    );
    const manifest = { schema: 1, scannerVersion: 'v', configHash: 'c', files: recorded };
    applyFiles(join(manifestPath(), '..'), {
      [basename(manifestPath())]: JSON.stringify(manifest),
    });
    const rules = ['z/.gitignore'];
    expect(await found()).toEqual({
      'z: z/a.md': rules,
      'z: z/s/a.md': rules,
      'z: z/b.md': rules,
    });
  });

  it('counts a folder or a link as .gitignore only while there is none here', async () => {
    replace(
      { 'z/.gitignore': 'x\n', 'y/.gitignore': 'x\n', 'z/n.md': 'x\n' },
      { 'z/.gitignore': null, 'y/.gitignore': null },
      { [`${PROJECT}/.gitignore/k`]: 'k\n' },
    );
    w.upstreamEdit((clone) => {
      applyFiles(join(clone, M), { 'y/.gitignore/k': 'k\n' });
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: clone,
        input: 'n',
      });
      const link = `120000,${blob.toString().trim()},${M}/z/.gitignore`;
      g(['update-index', '--add', '--cacheinfo', link], clone);
      // Not checked out, as git on native Windows makes it a plain file.
      g(['commit', '-q', '-m', 'link'], clone);
      g(['checkout', '-q', '--', '.'], clone);
    });
    // As git on native Windows does it.
    g(['config', 'core.symlinks', 'false'], w.repo);
    w.rebase();
    // Git goes by no rule for `z/n.md`, which is in a commit.
    here({ ...files, '.gitignore': 'n.md\n', 'z/n.md': 'edit\n', 'y/a.md': 'x\n' });
    expect(await found()).toEqual({
      'z/.gitignore: z/a.md': ['z/.gitignore'],
      'z/.gitignore: z/s/a.md': ['z/.gitignore'],
      'z/.gitignore: z/b.md': ['z/.gitignore'],
      'y/.gitignore: y/a.md': ['y/.gitignore'],
    });
    const { stopAtReplaced } = await import('./replaced-private.ts');
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow('write it again with a rule for them');
    here({ 'z/.gitignore': 'a.md\n', 'y/.gitignore': 'a.md\n' });
    expect(await found()).toEqual({});
  });

  it('does not count a replaced .gitignore while another rule hides the files', async () => {
    const was = { 'z/.gitignore': 'x\n', 'y/.gitignore': 'x\n', 'y/s/.gitignore': 'a.md\n' };
    const both = ['y', 'y/t'].map((dir) => [`${dir}/.gitignore/k`, 'k\n']);
    const gone = { 'z/.gitignore': null, 'y/.gitignore': null, 'z/.gitignore/k': 'k\n' };
    replace(was, { ...gone, ...(Object.fromEntries(both) as Record<string, string>) });
    here({ '.gitignore': 'b.md\n', 'z/b.md': 'x\n', 'y/s/a.md': 'x\n' });
    here({ 'y/t/.gitignore': 'c.md\n', 'y/t/c.md': 'x\n' });
    expect(await found()).toEqual({});
  });

  it('counts what is on the list, and what a rule in a replaced project folder hides', async () => {
    replace({}, { z: 'file\n' }, { 'shared/projects/top': 'file\n' });
    here({ 'z/a.md': 'x\n', 'z/b.md': 'x\n' });
    applyFiles(w.repo, { '.git/info/nomad-private': `${M}/z/a.md\n` });
    expect(await found()).toEqual({ 'z: z/a.md': [] });
    const { stopAtReplaced } = await import('./replaced-private.ts');
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow('To share them, delete any lines');

    const map = { projects: { top: { 'test-host': w.proj } } };
    applyFiles(w.repo, { 'path-map.json': JSON.stringify(map), '.git/info/nomad-private': null });
    applyFiles(w.repo, { 'shared/projects/top': null, 'shared/projects/top/.gitignore': 'b.md\n' });
    const place = 'shared/projects/top';
    expect(await found()).toEqual({ [`${place}: ${place}/memory/z/b.md`]: [] });
  });

  it('does not stop where only this machine changed the place', async () => {
    replace({}, { y: 'file\n' });
    const { pushSubject } = await import('../sync/synced-history.ts');
    applyFiles(w.repo, { [`${M}/z`]: 'mine\n' });
    g(['add', '-A'], w.repo);
    g(['commit', '-q', '-m', pushSubject()], w.repo);
    g(['push', '-q'], w.repo);
    const { stopAtReplaced } = await import('./replaced-private.ts');
    here({ '.gitignore': 'a.md\n', 'z/a.md': 'x\n' });
    expect(Object.keys(await found())).toEqual(['z: z/a.md']);
    stopAtReplaced(w.repo, 'HEAD');
    here({ 'y/a.md': 'x\n' });
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow(`in place of ${M}/y. nomad`);
  });

  it('stops where this machine had a link of its own, or where no rule here hides the file', async () => {
    replace({}, { y: 'file\n', 'q/.gitignore/k': 'k\n' });
    const { pushSubject } = await import('../sync/synced-history.ts');
    applyFiles(w.repo, { [`${M}/z`]: 'mine\n', [`${M}/u`]: 'u' });
    g(['add', '-A'], w.repo);
    // As a link, which git on native Windows makes a plain file.
    const blob = gitOut(['rev-parse', `:${M}/u`], w.repo);
    g(['update-index', '--cacheinfo', `120000,${blob},${M}/u`], w.repo);
    g(['commit', '-q', '-m', pushSubject()], w.repo);
    g(['push', '-q'], w.repo);
    const { stopAtReplaced } = await import('./replaced-private.ts');
    here({ '.gitignore': 'a.md\n', 'u/a.md': 'x\n' });
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow(`in place of ${M}/u. nomad`);
    applyFiles(join(sessions, 'memory'), { u: null, 'z/b.md': 'x\n', 'q/b.md': 'x\n' });
    const lines = ['z', 'q'].map((dir) => `${M}/${dir}/b.md\n`).join('');
    applyFiles(w.repo, { '.git/info/nomad-private': lines });
    // Git has a real folder at `q`, so the list alone keeps that file back.
    expect(await found()).toEqual({ 'z: z/b.md': [] });
    expect(() => stopAtReplaced(w.repo, 'HEAD')).toThrow(`in place of ${M}/z. nomad`);
  });

  it.skipIf(process.platform === 'win32')('leaves out what is behind a link here', async () => {
    replace({}, { z: 'file\n' });
    here({ '.gitignore': 'a.md\n' });
    applyFiles(tmp, { 'out/a.md': 'x\n' });
    symlinkSync(join(tmp, 'out'), join(sessions, 'memory', 'z'));
    expect(await found()).toEqual({});
  });

  it('holds them when the folder comes back without the rule', async () => {
    replace({ 'z/.gitignore': 'x\n' }, { z: null });
    w.upstream({ [`${M}/z`]: 'file\n', [`${M}/y`]: 'file\n' });
    w.rebase();
    here({ 'z/lost.md': 'x\n', 'y/own.md': 'x\n', 'y/.gitignore': 'own.md\n', 'y/open.md': 'x\n' });
    const back = { [`${M}/z`]: null, [`${M}/z/n.md`]: 'x\n', [`${M}/y`]: null };
    const list = await holdWhile({ ...back, [`${M}/y/n.md`]: 'x\n' });
    expect(list.sort()).toEqual([`${M}/y/own.md`, `${M}/z/lost.md`]);
  });

  it('stops after a rebase that gives the project another name', async () => {
    replace({}, { z: 'file\n' }, { 'shared/projects/new/memory/z': 'file\n' });
    here({ '.gitignore': 'a.md\n', 'y/a.md': 'x\n' });
    const map = { projects: { new: { 'test-host': w.proj } } };
    const change = { 'path-map.json': JSON.stringify(map), 'shared/projects/new/memory/y': 'f\n' };
    await expect(holdWhile(change)).rejects.toThrow(
      'in place of shared/projects/new/memory/y. nomad',
    );
    // It stays on the list, also if its rule is lost now.
    expect(await held()).toContain('shared/projects/new/memory/y/a.md');
  });
});

it('stops at a file where the other one needs a folder, and the other way round', async () => {
  setUp(RULES);
  applyFiles(w.proj, { '.planning/a.private': 'x\n', '.planning/b.private/c.private': 'x\n' });
  await holdWhile({ '.gitignore': null });
  const change = {
    [`${EXTRAS}/.planning/a.private/f`]: 'theirs\n',
    [`${EXTRAS}/.planning/b.private`]: 'theirs\n',
  };
  await expect(holdWhile(change)).rejects.toThrow('2 private files here');
});

it('does not stop at a linked folder that push sent as a link', async () => {
  setUp(RULES);
  applyFiles(tmp, { 'elsewhere/n.private': 'x\n' });
  mkdirSync(sessions, { recursive: true });
  symlinkSync(join(tmp, 'elsewhere'), join(sessions, 'notes'), 'junction');
  const list = await holdWhile({ '.gitignore': null, 'shared/projects/p/notes': 'the link\n' });
  expect(list).toEqual(['shared/projects/p/notes/n.private']);
});

it('takes a file off the list once it is the same on both machines', async () => {
  setUp(RULES);
  fill();
  const shared = { [`${EXTRAS}/CLAUDE.md`]: 'x\n' };
  expect(await holdWhile({ '.gitignore': null, ...shared })).not.toContain(`${EXTRAS}/CLAUDE.md`);
  applyFiles(w.proj, { 'CLAUDE.md': 'mine\n' });
  expect(await holdWhile({ 'shared/a.md': 'x\n' })).not.toContain(`${EXTRAS}/CLAUDE.md`);
});

it('after a pull, releases what it brought and names what it removed', async () => {
  setUp(RULES);
  fill();
  rmSync(join(w.proj, 'CLAUDE.md'));
  await holdWhile({ '.gitignore': null });
  const { heldFiles } = await import('./local-copies.ts');
  const { finishPull } = await import('./held-rebase.ts');
  const before = heldFiles(w.repo, await held());
  finishPull(w.repo, before, 'ts');
  expect(said).toEqual([]);
  const lines = [...(await held()), `${EXTRAS}/CLAUDE.md`, ''].join('\n');
  applyFiles(w.repo, { '.git/info/nomad-private': lines });
  w.upstream({ [`${EXTRAS}/CLAUDE.md`]: 'theirs\n' });
  w.rebase();
  // What a pull does with a `.claude` file the sync repo lacks, and with a missing CLAUDE.md.
  applyFiles(w.proj, { '.claude/a/n.private': null, 'CLAUDE.md': 'theirs\n' });
  finishPull(w.repo, before, 'ts');
  expect(await held()).not.toContain(`${EXTRAS}/CLAUDE.md`);
  expect(said.join()).toMatch(
    /removed 1 file that nomad keeps private[^]*n\.private\. Copies are in/,
  );

  applyFiles(w.repo, { '.git/info/nomad-private': null });
  finishPull(w.repo, before, 'ts');
  expect(said).toHaveLength(1);
});

/** Run the fetch of a pull, then what clears the way for its rebase. */
const clear = async (isPush: boolean): Promise<void> => {
  g(['fetch', '-q'], w.repo);
  (await import('./held-clash.ts')).clearTheWay(w.repo, isPush, 'ts');
};

it('removes its own copies where git needs the place, and lets a push go on to the rebase', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null });
  await clear(true);
  applyFiles(w.repo, theirs('x\n'));
  // One is the same as here, the others differ.
  w.upstream({ ...theirs('theirs\n'), [PRIVATE[0]]: 'x\n' });
  await clear(true);
  for (const path of Object.keys(theirs(''))) expect(existsSync(join(w.repo, path))).toBe(false);
  // A pull changes nothing in the sync repo.
  await expect(clear(false)).rejects.toThrow(/4 private files here[^]*copy yours back over it/);
  expect(readFileSync(join(w.proj, 'CLAUDE.md'), 'utf8')).toBe('x\n');
});

it('does not touch a file that is only in the sync repo, and stops', async () => {
  setUp(RULES);
  const dir = join(w.repo, 'shared', 'projects', 'p', 'memory');
  applyFiles(w.repo, { 'shared/rules/n.private': 'x\n', 'shared/rules/same.private': 'x\n' });
  applyFiles(dir, { 'n.md': 'x\n' });
  mkdirSync(sessions, { recursive: true });
  // The file here and the one in the sync repo are one.
  symlinkSync(dir, join(sessions, 'memory'), 'junction');
  await holdWhile({ '.gitignore': null });
  w.upstream({
    'shared/rules/n.private': 'theirs\n',
    'shared/rules/same.private': 'x\n',
    'shared/projects/p/memory/n.md': 'theirs\n',
  });
  await expect(clear(true)).rejects.toThrow('3 private files here');
  expect(readFileSync(join(dir, 'n.md'), 'utf8')).toBe('x\n');
  expect(existsSync(join(w.repo, 'shared/rules/same.private'))).toBe(true);
});

it('saves its own older copy before it removes it, also when the line is gone', async () => {
  setUp(RULES);
  fill();
  await holdWhile({ '.gitignore': null });
  applyFiles(w.repo, theirs('older\n'));
  applyFiles(w.repo, { 'shared/extras/p/.planning/open.md': 'older\n' });
  w.upstream(theirs('theirs\n'));
  applyFiles(w.repo, { '.git/info/nomad-private': null });
  await clear(true);
  const { backupBase } = await import('../core/config.ts');
  for (const path of Object.keys(theirs(''))) {
    expect(existsSync(join(w.repo, path))).toBe(false);
    expect(readFileSync(join(backupBase(), 'ts', 'repo', path), 'utf8')).toBe('older\n');
  }
  // Nothing needs the place of this one.
  expect(existsSync(join(w.repo, EXTRAS, '.planning', 'open.md'))).toBe(true);
});

it('leaves a new shared file on native Windows to the message pull has for it', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('USERPROFILE', w.home);
  vi.stubEnv('TEMP', tmp);
  setUp('', { 'shared/commands/a.md': 'x\n' });
  const file = 'shared/commands/new.md';
  applyFiles(join(w.home, '.claude', 'commands'), { 'new.md': 'x\n' });
  applyFiles(w.repo, { [file]: 'x\n' });
  w.upstream({ [file]: 'theirs\n' });
  await clear(false);
  expect(existsSync(join(w.repo, file))).toBe(true);
  await clear(true);
  expect(existsSync(join(w.repo, file))).toBe(false);
});

it('stops when a renamed project already has a file of that name', async () => {
  const theirFile = 'shared/projects/q/memory/n.md';
  setUp(RULES, { [theirFile]: 'theirs\n' });
  applyFiles(sessions, { 'memory/n.md': 'x\n' });
  await holdWhile({ '.gitignore': null });
  const change = { 'path-map.json': mapOf('q', []) };
  await expect(holdWhile(change)).rejects.toThrow('same name as a private file here');
  expect(await held()).toContain(theirFile);
});

it.skipIf(process.platform === 'win32')(
  'forgets a file in a linked shared folder once another machine shares it',
  async () => {
    setUp(RULES);
    const file = 'shared/rules/n.private';
    applyFiles(w.repo, { [file]: 'x\n' });
    expect(await holdWhile({ '.gitignore': null })).toEqual([file]);
    applyFiles(w.repo, { [file]: null });
    expect(await holdWhile({ [file]: 'theirs\n' })).toEqual([]);
  },
);

it('leaves it to git to complain when the branch follows no remote', async () => {
  setUp(RULES);
  applyFiles(w.proj, { 'CLAUDE.md': 'x\n' });
  await holdWhile({ '.gitignore': null });
  w.upstream({ [`${EXTRAS}/CLAUDE.md`]: 'theirs\n' });
  await expect(clear(false)).rejects.toThrow('same name as a private file here');
  g(['branch', '--unset-upstream'], w.repo);
  await expect(clear(false)).resolves.toBeUndefined();
});

type Original = Parameters<ReturnType<typeof asOneFolder>>[0];
/** Make both spellings of each pair one file, as on a disk that ignores case. A listing has the second. */
const asOneFile = (...pairs: [there: string, here: string][]): void => {
  vi.resetModules();
  const git = ['.GIT', '.git'].map((name) => join(w.repo, name)) as [string, string];
  vi.doMock('node:fs', (original: Original) =>
    [git, ...pairs].reduce<Original>(
      (inner, pair) => asOneFolder(...pair).bind(undefined, inner) as Original,
      original,
    )(),
  );
};
/** The private file here, the folder it is in, and how another machine spells its repo path. */
const CASES: [string, () => string, string, string, string][] = [
  ['a memory file', () => sessions, 'memory/Cafe.private', 'memory/cafe.private', PROJECT],
  ['a file in a folder', () => sessions, 'memory/Cafe/a.private', 'memory/cafe/a.private', PROJECT],
  ['a .planning file', () => w.proj, '.planning/Cafe.private', '.planning/cafe.private', EXTRAS],
  ['a skill file', () => skillsHere(), 'x/Cafe.private', 'x/cafe.private', 'shared/skills'],
];

it.each(
  CASES.flatMap((one) => ['# none\n', '*.private\n'].map((rules) => [...one, rules] as const)),
)(
  'stops at %s that another machine spells in another case (%#)',
  async (_, dir, own, other, repoDir, rules) => {
    setUp('*.private\n');
    applyFiles(dir(), { [own]: 'mine\n' });
    const [here, there] = [own, other].map((rel) => join(dir(), rel.replace(/\/a\.private$/, '')));
    asOneFile([there, here]);
    w.upstream({ '.gitignore': null, [`${repoDir}/${other}`]: 'theirs\n' });
    const names = [
      join(dir(), own),
      `The other machine spells the name differently (${repoDir}/${other})`,
    ];
    const stops = async (more: Record<string, string | null>): Promise<void> => {
      const said = await holdWhile(more).catch((err: unknown) => String(err));
      for (const name of names) expect(said).toContain(name);
    };
    await stops({ '.gitignore': rules });
    // On every run, whether a rule still hides the file or not.
    await stops({ 'shared/a.md': 'x\n' });
    expect(await held()).toEqual([`${repoDir}/${other}`]);

    // Without the line the user shares it.
    applyFiles(w.repo, { '.git/info/nomad-private': null });
    expect(await holdWhile({ 'shared/b.md': 'x\n' })).toEqual([]);
  },
);

it('stops a pull before it changes the sync repo when the names differ in case', async () => {
  setUp(RULES);
  applyFiles(w.proj, { '.planning/Cafe.private': 'mine\n' });
  const [mine, theirs] = ['Cafe', 'cafe'].map((name) => join(w.proj, `.planning/${name}.private`));
  asOneFile([theirs, mine]);
  await holdWhile({ '.gitignore': null });
  w.upstream({ [`${EXTRAS}/.planning/cafe.private`]: 'theirs\n' });
  await expect(clear(false)).rejects.toThrow(
    /Cafe\.private\. The other machine spells[^]*cafe\.private[^]*copy yours back over it/,
  );
  await expect(clear(true)).resolves.toBeUndefined();
});

it('stops at a file that is only in the sync repo when the names differ in case', async () => {
  setUp(RULES);
  const [own, other] = ['Cafe', 'cafe'].map((name) => join(w.repo, 'shared', 'rules', name));
  applyFiles(w.repo, { 'shared/rules/Cafe/n.private': 'mine\n' });
  asOneFile([other, own]);
  await holdWhile({ '.gitignore': null });
  w.upstream({ 'shared/rules/cafe/n.private': 'theirs\n' });
  await expect(clear(true)).rejects.toThrow('(shared/rules/cafe/n.private)');
});

it('saves its own older copy when the names differ in case', async () => {
  setUp(RULES);
  const path = (name: string): string => `${EXTRAS}/.planning/${name}.private`;
  applyFiles(w.proj, { '.planning/Cafe.private': 'mine\n' });
  await holdWhile({ '.gitignore': null });
  applyFiles(w.repo, { [path('Cafe')]: 'older\n' });
  w.upstream({ [path('cafe')]: 'theirs\n' });
  asOneFile(
    [join(w.repo, path('cafe')), join(w.repo, path('Cafe'))],
    [join(w.proj, '.planning', 'cafe.private'), join(w.proj, '.planning', 'Cafe.private')],
  );
  await clear(true);
  expect(existsSync(join(w.repo, path('Cafe')))).toBe(false);
  expect(said.join()).toContain(path('Cafe'));
  expect(readFileSync(join(w.proj, '.planning', 'Cafe.private'), 'utf8')).toBe('mine\n');
});

it('has one line for a name that is a folder in another case there', async () => {
  setUp(RULES);
  const [own, other] = ['Cafe', 'cafe'].map((name) => `.planning/${name}.private`);
  applyFiles(w.proj, { [own]: 'mine\n' });
  asOneFile([join(w.proj, other), join(w.proj, own)]);
  const change = { '.gitignore': null, [`${EXTRAS}/${other}/f`]: 'theirs\n' };
  await expect(holdWhile(change)).rejects.toThrow('a private file here');
  expect(await held()).toEqual([other, `${other}/f`].map((path) => `${EXTRAS}/${path}`));
});

it('takes a file off the list once it is the same there in another case', async () => {
  setUp(RULES);
  const [own, other] = ['Cafe', 'cafe'].map((name) => `.planning/${name}.private`);
  applyFiles(w.proj, { [own]: 'x\n' });
  asOneFile([join(w.proj, other), join(w.proj, own)]);
  w.upstream({ '.gitignore': null, [`${EXTRAS}/${other}`]: 'x\n' });
  w.rebase();
  applyFiles(w.repo, { '.git/info/nomad-private': `${EXTRAS}/${own}\n` });
  (await import('./held-rebase.ts')).finishPull(w.repo, [], 'ts');
  expect(await held()).toEqual([]);
});

it.skipIf(tmpIgnoresCase)('keeps names apart that differ in case where the disk does', async () => {
  setUp(RULES);
  applyFiles(w.proj, { '.planning/Cafe.private': 'mine\n' });
  const list = await holdWhile({
    '.gitignore': null,
    [`${EXTRAS}/.planning/cafe.private`]: 'theirs\n',
  });
  expect(list).toEqual([`${EXTRAS}/.planning/Cafe.private`]);
});

it.skipIf(tmpIgnoresCase)(
  'keeps a file apart from one that a link or a hard link leads to',
  async () => {
    setUp(RULES);
    applyFiles(sessions, { 'sub/x.private': 'x\n', 'other/a.private': 'x\n' });
    symlinkSync(join(sessions, 'sub'), join(sessions, 'Sub'), 'junction');
    linkSync(join(sessions, 'other', 'a.private'), join(sessions, 'other', 'A.private'));
    const theirs = ['sub/x.private', 'other/a.private'].map((rel) => `${PROJECT}/${rel}`);
    const shared = Object.fromEntries(theirs.map((path) => [path, 'x\n']));
    const list = await holdWhile({ '.gitignore': null, ...shared });
    expect(list.sort()).toEqual([`${PROJECT}/Sub/x.private`, `${PROJECT}/other/A.private`]);
    const { asInGit, localFiles } = await import('./local-copies.ts');
    const { files } = localFiles(w.repo, new Set());
    expect(files).toHaveLength(4);
    expect(asInGit(files, theirs)).toEqual(files);
    const linked = files.filter(({ path }) => path.includes('/Sub/'));
    expect(asInGit(linked, theirs)).toEqual(linked);
  },
);

/** What can follow a clash, each with a run of nomad in between where there is one. */
const AFTER: [
  string,
  (
    gone: Record<string, null>,
    away: (step: () => Promise<unknown>) => Promise<void>,
  ) => Promise<unknown>,
][] = [
  ['the user moves theirs away and back', (gone, away) => away(() => holdWhile(gone))],
  [
    'someone runs git pull by hand',
    (gone) => {
      w.upstream(gone);
      w.rebase();
      return Promise.resolve();
    },
  ],
  [
    'the project does not sync the folder for a while',
    async (gone) => {
      await holdWhile({ ...gone, 'path-map.json': mapOf('p', []) });
      await holdWhile({ 'path-map.json': mapOf('p', ['.planning']) });
    },
  ],
];

it.each(['cafe', 'Cafe'].flatMap((name) => AFTER.map((after) => [name, ...after] as const)))(
  'still holds %s.private once another machine takes its cafe.private back and %s',
  async (name, _, after) => {
    setUp(RULES);
    const [own, other] = [name, 'cafe'].map((one) => `.planning/${one}.private`);
    const mine = join(w.proj, own);
    applyFiles(w.proj, { [own]: 'mine\n' });
    asOneFile([join(w.proj, other), mine]);
    const share = { '.gitignore': null, [`${EXTRAS}/${other}`]: 'theirs\n' };
    await expect(holdWhile(share)).rejects.toThrow('a private file here');
    await after({ [`${EXTRAS}/${other}`]: null }, async (step) => {
      renameSync(mine, join(tmp, 'away'));
      await step();
      renameSync(join(tmp, 'away'), mine);
    });
    await holdWhile({ 'shared/a.md': 'x\n' });
    applyFiles(w.repo, { [`${EXTRAS}/${own}`]: 'mine\n' });
    const { readPushStatus } = await import('./held-files.ts');
    expect(readPushStatus(w.repo)).toMatchObject({ status: '', paths: [`${EXTRAS}/${own}`] });
    expect(await held()).toEqual([`${EXTRAS}/${own}`]);
  },
);

it('holds a file that the user renamed only in case, and names it as it is now', async () => {
  setUp(RULES);
  const names = ['Cafe', 'CAFE', 'cafe'].map((name) => `.planning/${name}.private`);
  const [before, now, theirs] = names;
  applyFiles(w.proj, { [before]: 'mine\n' });
  await holdWhile({ '.gitignore': null });
  renameSync(join(w.proj, before), join(w.proj, now));
  asOneFile([join(w.proj, before), join(w.proj, now)], [join(w.proj, theirs), join(w.proj, now)]);
  w.upstream({ [`${EXTRAS}/${theirs}`]: 'theirs\n' });
  const stop = await clear(false).catch((err: unknown) => String(err));
  expect(stop).toContain(join(w.proj, now));
  expect(stop).toContain(`(${EXTRAS}/${theirs})`);

  w.upstream({ [`${EXTRAS}/${theirs}`]: null });
  expect(await holdWhile({ 'shared/a.md': 'x\n' })).toEqual([`${EXTRAS}/${now}`]);
  // Also a copy with the old spelling, and a dry run, which has none.
  applyFiles(w.repo, { [`${EXTRAS}/${before}`]: 'mine\n' });
  const { readPushStatus, wouldHold } = await import('./held-files.ts');
  expect(readPushStatus(w.repo).status).toBe('');
  expect(wouldHold(w.repo, [`${EXTRAS}/${before}`])).toHaveLength(1);
});

it.skipIf(tmpIgnoresCase)(
  'holds a private file when the disk has another file for a name that differs in case',
  async () => {
    // Not every disk that ignores case does so for every letter.
    setUp(RULES);
    const [own, other] = ['CAF\u00c9', 'caf\u00e9'].map(
      (name) => `${EXTRAS}/.planning/${name}.private`,
    );
    applyFiles(w.proj, { '.planning/CAF\u00c9.private': 'mine\n' });
    asOneFile();
    await holdWhile({ '.gitignore': null, [other]: 'x\n' });
    // As a pull does.
    applyFiles(w.proj, { '.planning/caf\u00e9.private': 'x\n' });
    (await import('./held-rebase.ts')).finishPull(w.repo, [], 'ts');
    applyFiles(w.repo, { [own]: 'mine\n' });
    const { readPushStatus } = await import('./held-files.ts');
    expect(readPushStatus(w.repo)).toMatchObject({ status: '', paths: [own] });
  },
);

it('does not hold a shared file in a private folder that is spelled in another case', async () => {
  setUp('', { [`${PROJECT}/memory/cafe.md`]: 'x\n' });
  asOneFile();
  applyFiles(w.repo, { '.git/info/nomad-private': `${PROJECT}/memory/\n` });
  const { wouldHold } = await import('./held-files.ts');
  const [shared, own] = ['Cafe.md', 'own.md'].map((name) => `${PROJECT}/memory/${name}`);
  expect(wouldHold(w.repo, [shared, own])).toEqual([own]);
});

it.skipIf(tmpIgnoresCase)(
  'ends the stop where git has two names for the one file here',
  async () => {
    setUp(RULES);
    const [own, other] = ['cafe', 'Cafe'].map((name) => `.planning/${name}.private`);
    const lines = [own, other].map((rel) => `${EXTRAS}/${rel}`);
    applyFiles(w.proj, { [own]: 'mine\n' });
    asOneFile([join(w.proj, other), join(w.proj, own)]);
    const share = { [lines[0]]: 'one\n', [lines[1]]: 'two\n' };
    await expect(holdWhile({ '.gitignore': null, ...share })).rejects.toThrow(
      '2 private files here',
    );
    expect((await held()).sort()).toEqual([...lines].sort());

    // The user moves it away and pulls, which leaves one of the two versions here.
    applyFiles(w.proj, { [own]: 'two\n' });
    (await import('./held-rebase.ts')).finishPull(w.repo, [], 'ts');
    expect(await held()).toEqual([]);
    expect(await holdWhile({ 'shared/a.md': 'x\n' })).toEqual([]);
  },
);

it.skipIf(tmpIgnoresCase)('keeps the line of a private file beside a shared one', async () => {
  const [shared, own, linked] = ['cafe', 'Cafe', 'linked'].map((n) => `.planning/${n}.private`);
  const lines = [shared, own, linked].map((rel) => `${EXTRAS}/${rel}`);
  setUp('', { [lines[0]]: 'one\n', [lines[1]]: 'two\n' });
  // Only the disk of the sync repo ignores case.
  asOneFile([join(w.repo, lines[1]), join(w.repo, lines[0])]);
  applyFiles(w.proj, { [shared]: 'one\n', [own]: 'mine\n' });
  linkSync(join(w.proj, shared), join(w.proj, linked));
  applyFiles(w.repo, { '.git/info/nomad-private': `${lines.join('\n')}\n` });
  (await import('./held-rebase.ts')).finishPull(w.repo, [], 'ts');
  expect((await held()).sort()).toEqual([lines[1], lines[2]].sort());
});

it.skipIf(tmpIgnoresCase)(
  'keeps the line of a private file where only the sync repo has one file for it and a shared one',
  async () => {
    const [shared, own] = ['cafe', 'Cafe'].map((name) => `.planning/${name}.private`);
    const [there, line] = [shared, own].map((rel) => `${EXTRAS}/${rel}`);
    setUp('', { [there]: 'one\n' });
    asOneFile([join(w.repo, line), join(w.repo, there)]);
    applyFiles(w.proj, { [shared]: 'one\n', [own]: 'mine\n' });
    applyFiles(w.repo, { '.git/info/nomad-private': `${line}\n` });
    expect(await holdWhile({ 'shared/a.md': 'x\n' })).toEqual([line]);
    // Still held once the shared one is gone everywhere.
    applyFiles(w.proj, { [shared]: null });
    expect(await holdWhile({ [there]: null })).toEqual([line]);
  },
);

it('drops the line of a file only in the sync repo that is shared in another case', async () => {
  setUp(RULES);
  const [own, other] = ['Cafe', 'cafe'].map((name) => `shared/rules/${name}.private`);
  applyFiles(w.repo, { '.git/info/nomad-private': `${own}\n` });
  asOneFile([join(w.repo, own), join(w.repo, other)]);
  // Native Windows copies these folders, so the disk to ask is that of the file here, and there is none.
  const left = process.platform === 'win32' ? [own, other] : [];
  expect(await holdWhile({ '.gitignore': null, [other]: 'x\n' })).toEqual(left);
});

it('does not take a session file for deleted that is here in another spelling', async () => {
  setUp('', { [`${PROJECT}/memory/cafe.md`]: 'x\n' });
  applyFiles(sessions, { 'memory/Cafe.md': 'x\n', 'memory/keep.md': 'x\n' });
  const [own, other, keep, gone] = ['Cafe', 'cafe', 'keep', 'gone'].map((name) =>
    join(sessions, 'memory', `${name}.md`),
  );
  asOneFile([other, own]);
  const { loadSelectionForPush } = await import('./push/selection.ts');
  const { buildManifest } = await import('../sync/manifest.ts');
  const entry = { size: 1, mtime: 0, hash: '' };
  const old = buildManifest({ [other]: entry, [keep]: entry, [gone]: entry }, 'v', 'c');
  const { deleted } = loadSelectionForPush(join(w.repo, 'path-map.json'), old, 'v', 'c', false);
  expect(deleted).toEqual([gone]);
});

it.skipIf(tmpIgnoresCase)('does not mind two spellings in another project', async () => {
  // A name of the same length, so that the rest of the paths would match.
  const elsewhere = PROJECT.replace(/.$/, '0');
  const names = ['cafe', 'Cafe'].map((name) => `${elsewhere}/memory/${name}.md`);
  setUp('', { [`${PROJECT}/memory/cafe.md`]: 'x\n', [names[0]]: 'x\n', [names[1]]: 'x\n' });
  applyFiles(sessions, { 'memory/Cafe.md': 'x\n', 'memory/keep.md': 'x\n' });
  const [own, other, keep] = ['Cafe', 'cafe', 'keep'].map((name) =>
    join(sessions, 'memory', `${name}.md`),
  );
  asOneFile([other, own]);
  const { loadSelectionForPush } = await import('./push/selection.ts');
  const { buildManifest } = await import('../sync/manifest.ts');
  const entry = { size: 1, mtime: 0, hash: '' };
  const old = buildManifest({ [other]: entry, [keep]: entry }, 'v', 'c');
  const { deleted } = loadSelectionForPush(join(w.repo, 'path-map.json'), old, 'v', 'c', false);
  expect(deleted).toEqual([]);
});

it.skipIf(tmpIgnoresCase)(
  'takes a session file for deleted where git also has the other spelling',
  async () => {
    const names = ['cafe', 'Cafe'].map((name) => `memory/${name}.md`);
    setUp('', Object.fromEntries(names.map((name) => [`${PROJECT}/${name}`, `${name}\n`])));
    applyFiles(sessions, { [names[1]]: 'x\n', 'memory/keep.md': 'x\n' });
    const [other, own, keep] = [...names, 'memory/keep.md'].map((rel) => join(sessions, rel));
    asOneFile([other, own]);
    const { loadSelectionForPush } = await import('./push/selection.ts');
    const { buildManifest } = await import('../sync/manifest.ts');
    const entry = { size: 1, mtime: 0, hash: '' };
    const old = buildManifest({ [other]: entry, [keep]: entry }, 'v', 'c');
    const { deleted } = loadSelectionForPush(join(w.repo, 'path-map.json'), old, 'v', 'c', false);
    expect(deleted).toEqual([other]);
  },
);

it.skipIf(tmpIgnoresCase)(
  'takes a renamed session file for deleted where names differ in case',
  async () => {
    setUp('');
    applyFiles(sessions, { 'memory/Cafe.md': 'x\n', 'memory/keep.md': 'x\n' });
    const [other, keep] = ['cafe', 'keep'].map((name) => join(sessions, 'memory', `${name}.md`));
    const { loadSelectionForPush } = await import('./push/selection.ts');
    const { buildManifest } = await import('../sync/manifest.ts');
    const entry = { size: 1, mtime: 0, hash: '' };
    const old = buildManifest({ [other]: entry, [keep]: entry }, 'v', 'c');
    const { deleted } = loadSelectionForPush(join(w.repo, 'path-map.json'), old, 'v', 'c', false);
    expect(deleted).toEqual([other]);
  },
);

it('does not name two spellings that only differ in the form of an accent', async () => {
  setUp(RULES);
  const [own, other] = ['NFD', 'NFC'].map((form) => '.planning/\u00e9.private'.normalize(form));
  applyFiles(w.proj, { [own]: 'mine\n' });
  asOneFile([join(w.proj, other), join(w.proj, own)]);
  const change = { '.gitignore': null, [`${EXTRAS}/${other}`]: 'theirs\n' };
  const stop = await holdWhile(change).catch((err: unknown) => String(err));
  expect(stop).toContain('a private file here');
  expect(stop).not.toContain('spells the name');
});

const COPIES = ['a.private', 'b.private', 'priv/mine', 'priv/open'].map(
  (rel) => `${EXTRAS}/.claude/${rel}`,
);
const [A, B] = COPIES;
/** The folder stays private as a whole, because of the other file in it. */
const PRIV = `${EXTRAS}/.claude/priv/`;
const OPENED = 'a.private\npriv/open\n';

/** Write this machine's record of synced files. */
const writeRecord = async (
  files: Record<string, { mine?: string; hash: string; linked?: true }>,
): Promise<void> => {
  const { buildManifest, writeManifest } = await import('../sync/manifest.ts');
  const { readSynced, SYNCED_RECORD_KIND } = await import('../sync/synced-state.ts');
  const { syncedRecordPath } = await import('../core/config.ts');
  const entries = Object.fromEntries(
    Object.entries(files).map(([key, entry]) => [key, { size: 0, mtime: 0, ...entry }]),
  );
  const { firstCommit } = readSynced(w.repo);
  const record = buildManifest(entries, SYNCED_RECORD_KIND, firstCommit);
  writeManifest(syncedRecordPath(), record);
};

/** The list after another machine removes a rule that hid `COPIES`, with `entry` as its record here. */
const holdCopies = async (
  entry?: { mine?: string; hash: string; linked?: true },
  map?: null,
): Promise<string[]> => {
  const rules = `${EXTRAS}/.claude/.gitignore`;
  setUp('', { [rules]: 'priv/\n*.private\n' });
  const files = Object.fromEntries(COPIES.map((path) => [path, 'x\n']));
  applyFiles(w.repo, { ...files, ...(map === null && { 'path-map.json': null }) });
  const local = join(w.proj, '.claude');
  const rels = COPIES.map((path) => path.slice(`${EXTRAS}/.claude/`.length));
  applyFiles(local, Object.fromEntries(rels.map((rel) => [rel, 'x\n'])));
  const key = `${rules}\0${join(local, '.gitignore')}`;
  await writeRecord(entry === undefined ? {} : { [key]: entry });
  w.upstream({ [rules]: null });
  const { rebaseHolding } = await import('./held-rebase.ts');
  rebaseHolding(w.repo, COPIES, w.rebase);
  return (await held()).sort();
};
/** The record's id for a `.gitignore` with this text, which the sync repo has had. */
const idOf = (text: string): string => {
  applyFiles(tmp, { rules: text });
  return `100644 ${gitOut(['hash-object', '-w', join(tmp, 'rules')], w.repo)}`;
};

it.each<[string, () => { mine?: string; hash: string }]>([
  ['had', () => ({ hash: idOf(OPENED) })],
  ['had in a version of its own', () => ({ hash: idOf('# none\n'), mine: idOf(OPENED) })],
])('does not hold copies whose rule this machine %s, as the user removed it', async (_, entry) => {
  expect(await holdCopies(entry())).toEqual([B, PRIV]);
});

it.each<[string, () => { mine?: string; hash: string; linked?: true } | undefined]>([
  ['nothing on the rules', () => undefined],
  ['other rules here', () => ({ hash: idOf('*.log\n') })],
  ['other rules here than in the sync repo', () => ({ hash: idOf(OPENED), mine: idOf('# x\n') })],
  ['rules seen only through a link', () => ({ hash: idOf(OPENED), linked: true })],
  ['a version git does not have', () => ({ hash: `100644 ${'1'.repeat(40)}` })],
  ['no version in the sync repo', () => ({ hash: '-' })],
  [
    'a link, which git reads no rules from',
    () => ({ hash: idOf(OPENED).replace(/^\d+/, '120000') }),
  ],
])('holds copies when the record has %s', async (_, entry) => {
  expect(await holdCopies(entry())).toEqual([A, B, PRIV]);
});

it('holds copies when no map says where their folder is', async () => {
  expect(await holdCopies({ hash: idOf(OPENED) }, null)).toEqual([A, B, PRIV]);
});

/** The list after another machine removes the rule in `Tool`, which this machine has as `folders`. */
const holdInTool = async (folders: string[], recorded: string): Promise<string[]> => {
  const [local, dir] = [join(w.proj, '.claude'), `${EXTRAS}/.claude`];
  setUp('', { [`${dir}/Tool/.gitignore`]: '*.private\n' });
  applyFiles(w.repo, { [`${dir}/Tool/n.private`]: 'x\n' });
  for (const name of folders) applyFiles(join(local, name), { 'n.private': 'x\n' });
  if (folders.length === 1) {
    vi.resetModules();
    vi.doMock('node:fs', asOneFolder(join(local, 'Tool'), join(local, 'tool')));
  } else {
    applyFiles(local, { 'tool/.gitignore': '# none\n' });
    linkSync(join(local, 'tool', '.gitignore'), join(local, 'Tool', '.gitignore'));
  }
  const key = `${dir}/${recorded}/.gitignore\0${join(local, 'tool', '.gitignore')}`;
  await writeRecord({ [key]: { hash: idOf('*.private\n') } });
  w.upstream({ [`${dir}/Tool/.gitignore`]: null });
  const { rebaseHolding } = await import('./held-rebase.ts');
  rebaseHolding(w.repo, [`${dir}/Tool/n.private`], w.rebase);
  return held();
};

it('finds the rule the user removed in a folder that the sync repo spells differently', async () => {
  expect(await holdInTool(['tool'], 'Tool')).toEqual([]);
});

it.runIf(process.platform === 'linux')(
  'never takes the rule of another folder for it, also when both files are one hard link',
  async () => {
    const path = `${EXTRAS}/.claude/Tool/n.private`;
    expect(await holdInTool(['Tool', 'tool'], 'tool')).toEqual([path]);
  },
);

it('holds copies when the record cannot be read before the fetch', async () => {
  setUp('');
  g(['update-ref', 'refs/remotes/origin/other', 'HEAD'], w.repo);
  g(['update-ref', '-d', 'refs/remotes/origin/main'], w.repo);
  const { wereHiddenHere } = await import('./local-copies.ts');
  expect(wereHiddenHere(w.repo, [A])).toEqual([]);
});

it('does not count what only a global ignore file hides as hidden by a rule here', async () => {
  setUp('');
  applyFiles(tmp, { global: '*.private\n' });
  g(['config', 'core.excludesFile', join(tmp, 'global')], w.repo);
  const { wereHiddenHere } = await import('./local-copies.ts');
  expect(wereHiddenHere(w.repo, [A])).toEqual([]);
});

it('checks what an unfinished run brought against the state before it', async () => {
  setUp(RULES);
  const { noteHidden } = await import('./held-rebase.ts');
  noteHidden(w.repo);
  // The rebase finished, but nomad did not.
  w.upstream({ '.gitignore': null, ...theirs('theirs\n') });
  w.rebase();
  fill();
  await expect(holdWhile({ 'shared/a.md': 'x\n' })).rejects.toThrow(clashes);
});

/** Two files that only a `.gitignore` in `.planning` on this machine hides. */
const OWN = ['m', 'n'].map((name) => `${EXTRAS}/.planning/${name}.own`);
const hideHere = (): void => {
  const files = { '.gitignore': '*.own\n', 'm.own': 'x\n', 'n.own': 'x\n' };
  applyFiles(join(w.proj, '.planning'), files);
};

it('finds a clash with a file only a rule here hides after a run that stopped early', async () => {
  setUp('');
  hideHere();
  const { checkAtStart, noteHidden } = await import('./held-rebase.ts');
  noteHidden(w.repo);
  w.upstream({ [OWN[1]]: 'theirs\n' });
  w.rebase();
  expect(() => checkAtStart(w.repo, true)).toThrow('same name as a private file here');
  expect(await held()).toEqual([OWN[1]]);
});

it('leaves only the line of the clash when a push stops', async () => {
  setUp('');
  hideHere();
  await expect(holdWhile({ [OWN[1]]: 'theirs\n' })).rejects.toThrow('a private file here');
  expect(await held()).toEqual([OWN[1]]);
});

it('holds by a rule here only what nobody has shared, and frees an older line for it', async () => {
  const planning = `${EXTRAS}/.planning`;
  setUp('', { [`${planning}/m.own/f`]: 'theirs\n', [`${planning}/d`]: 'theirs\n' });
  hideHere();
  applyFiles(w.proj, {
    '.planning/.gitignore': '*.own\n.gitignore\n',
    '.planning/d/x.own': 'x\n',
    '.planning/old.own': 'x\n',
    // Push does not copy this one.
    '.claude/.gitignore': '*.own\n',
    '.claude/c.own': 'x\n',
  });
  applyFiles(w.repo, { '.git/info/nomad-private': `${planning}/old.own\n` });
  const { rebaseHolding } = await import('./held-rebase.ts');
  const { releaseOwn } = await import('./held-own.ts');
  const own = rebaseHolding(w.repo, [], w.rebase);
  expect(own.map(({ path }) => path)).toEqual([OWN[1], `${planning}/old.own`]);
  releaseOwn(w.repo, own);
  expect(await held()).toEqual([]);
});

it('holds what a .gitignore in a clash hides, and nothing else, until the clash is over', async () => {
  setUp('');
  hideHere();
  const planning = `${EXTRAS}/.planning`;
  applyFiles(w.proj, { '.planning/n/.gitignore': '*\n', '.planning/n/x.md': 'x\n' });
  // Push keeps this copy.
  applyFiles(w.repo, { [`${planning}/n/.gitignore`]: '*\n' });
  const clash = holdWhile({ [`${planning}/n/.gitignore`]: '*.log\n' });
  await expect(clash).rejects.toThrow('a private file here');
  const lines = ['x.md', '.gitignore'].map((name) => `${planning}/n/${name}`);
  expect(await held()).toEqual(lines);
  const { heldPlanning } = await import('./held-files.ts');
  applyFiles(w.repo, { '.git/info/nomad-private': [...lines, 'shared/skills/x/'].join('\n') });
  expect([heldPlanning(w.repo, false), heldPlanning(w.repo, true)]).toEqual([lines, []]);
});

it('takes a file a rule here still hides off the list, also in a renamed project', async () => {
  setUp('');
  hideHere();
  const { rebaseHolding } = await import('./held-rebase.ts');
  const { releaseOwn } = await import('./held-own.ts');
  w.upstream({ 'path-map.json': mapOf('q', ['.planning']) });
  const own = rebaseHolding(w.repo, [], w.rebase);
  expect(await held()).toContain('shared/extras/q/.planning/n.own');
  const { readPushStatus, reportHeld } = await import('./held-files.ts');
  reportHeld(w.repo, readPushStatus(w.repo), true, own);
  expect(said).toEqual([]);
  releaseOwn(w.repo, own);
  expect(await held()).toEqual([]);
});

it('holds by a rule here in a project or a .planning folder that the same change adds', async () => {
  const unknown = JSON.stringify({
    projects: { p: { other: '/x' } },
    extras: { p: ['.planning'] },
  });
  for (const before of [unknown, mapOf('p', [])]) {
    setUp('', { 'path-map.json': before });
    hideHere();
    const list = await holdWhile({ 'path-map.json': mapOf('p', ['.planning']) });
    expect(list).toEqual(OWN);
    applyFiles(w.repo, { '.git/info/nomad-private': null });
  }
  setUp('', { 'path-map.json': unknown });
  const clash = { 'path-map.json': mapOf('p', ['.planning']), [OWN[1]]: 'theirs\n' };
  await expect(holdWhile(clash)).rejects.toThrow('a private file here');
});

it('takes the files off the list in the run after a damaged path-map.json was repaired', async () => {
  setUp('');
  hideHere();
  const { rebaseHolding } = await import('./held-rebase.ts');
  const { releaseOwn } = await import('./held-own.ts');
  const run = (map: string): void => {
    w.upstream({ 'path-map.json': map });
    releaseOwn(w.repo, rebaseHolding(w.repo, [], w.rebase));
  };
  run('{');
  expect(await held()).toEqual(OWN);
  run(mapOf('p', ['.planning']));
  expect(await held()).toEqual([]);
});

it('keeps the line of a copy in the sync repo until a committed rule there hides it', async () => {
  setUp('');
  hideHere();
  const { rebaseHolding } = await import('./held-rebase.ts');
  const { releaseOwn } = await import('./held-own.ts');
  const own = rebaseHolding(w.repo, [], w.rebase);
  // As a push leaves it that fails before it copies the rule.
  applyFiles(w.repo, { [OWN[1]]: 'x\n' });
  releaseOwn(w.repo, own);
  expect(await held()).toEqual([OWN[1]]);
  applyFiles(w.repo, { [`${EXTRAS}/.planning/.gitignore`]: '*.own\n' });
  releaseOwn(w.repo, own);
  expect(await held()).toEqual([OWN[1]]);
  g(['add', '-A'], w.repo);
  releaseOwn(w.repo, own);
  expect(await held()).toEqual([OWN[1]]);
  g(['commit', '-q', '-m', 'sync'], w.repo);
  releaseOwn(w.repo, own);
  expect(await held()).toEqual([]);
});

it.each([undefined, '*.log\n'])(
  'holds a copy a failed push left, also once the file and its rule are gone here (%j)',
  async (shared) => {
    const [planning, rules] = [join(w.proj, '.planning'), `${EXTRAS}/.planning/.gitignore`];
    setUp('', shared === undefined ? {} : { [rules]: shared });
    hideHere();
    const { rebaseHolding } = await import('./held-rebase.ts');
    const { releaseOwn } = await import('./held-own.ts');
    const { readPushStatus } = await import('./held-files.ts');
    const own = rebaseHolding(w.repo, [], w.rebase);
    applyFiles(w.repo, { [OWN[1]]: 'x\n', [rules]: '*.own\n' });
    releaseOwn(w.repo, own);
    applyFiles(planning, { '.gitignore': shared ?? null, 'm.own': null, 'n.own': null });
    expect(await holdWhile({ 'shared/a.md': 'x\n' })).toEqual([OWN[1]]);
    // As the next push does, or the user who tidies up the sync repo folder.
    applyFiles(w.repo, { [rules]: shared ?? null });
    expect(readPushStatus(w.repo)).toMatchObject({ status: '', paths: [OWN[1]] });
  },
);

it.each(['-A', '-N'])(
  'counts a rule only as committed, or in a linked shared folder (git add %s)',
  async (how) => {
    const folders = [`${PROJECT}/memory`, 'shared/commands', `${EXTRAS}/.planning`];
    const [memory, commands, planning] = folders.map((folder) => `${folder}/n.own`);
    setUp('', { [`${PROJECT}/memory/.gitignore`]: '*.own\n' });
    const rules = folders.map((folder): [string, string] => [`${folder}/.gitignore`, '*.own\n']);
    applyFiles(w.repo, Object.fromEntries(rules));
    applyFiles(w.repo, { [`${PROJECT}/memory/.gitignore`]: 'edited\n*.own\n' });
    g(['add', how, '.'], w.repo);
    const { hiddenForGood } = await import('./held-own.ts');
    expect([...hiddenForGood(w.repo, [memory, commands, planning])]).toEqual([memory, commands]);
  },
);

it('names a folder on the list only if it holds a file that no rule here hides', async () => {
  const folder = `${PROJECT}/memory/priv/`;
  const memory = join(sessions, 'memory');
  setUp('');
  applyFiles(memory, { '.gitignore': 'priv/\n', 'priv/a.md': 'x\n', 'priv/b.md': 'x\n' });
  applyFiles(w.repo, { '.git/info/nomad-private': `${folder}\n` });
  const { rebaseHolding } = await import('./held-rebase.ts');
  const { readPushStatus, reportHeld } = await import('./held-files.ts');
  const report = (dryRun: boolean): string => {
    const own = rebaseHolding(w.repo, [], w.rebase);
    said = [];
    reportHeld(w.repo, readPushStatus(w.repo), dryRun, own);
    return said.join();
  };
  expect(report(true)).toBe('');
  applyFiles(w.repo, { [`${folder}a.md`]: 'x\n' });
  expect(report(false)).toBe('');
  applyFiles(memory, { '.gitignore': 'a.md\n' });
  expect(report(true)).toContain(folder);
  // The sync repo folder can spell the name of a file differently.
  const [path, abs] = [`${PROJECT}/memory/n.own`, join(memory, 'n.own')];
  said = [];
  reportHeld(w.repo, { status: '', paths: [path.toUpperCase()], entries: [path] }, false, [
    { path, abs },
  ]);
  expect(said).toEqual([]);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'stops before the rebase when a .gitignore here cannot be read',
  async () => {
    setUp('');
    hideHere();
    const rules = join(w.proj, '.planning', '.gitignore');
    chmodSync(rules, 0);
    const head = gitOut(['rev-parse', 'HEAD'], w.repo);
    await expect(holdWhile({ [OWN[1]]: 'theirs\n' })).rejects.toThrow(`could not read ${rules}`);
    expect(gitOut(['rev-parse', 'HEAD'], w.repo)).toBe(head);
  },
);

it('reads no rules from a .gitignore here that is a link, as git does', async () => {
  setUp('');
  hideHere();
  const rules = join(w.proj, '.planning', '.gitignore');
  renameSync(rules, join(w.proj, '.planning', 'rules'));
  symlinkSync('rules', rules);
  expect(await holdWhile({ 'shared/a.md': 'x\n' })).toEqual([]);
});

it('leaves the list as it is when it cannot tell what a rule here hides', async () => {
  setUp('');
  hideHere();
  const { rebaseHolding } = await import('./held-rebase.ts');
  const { releaseOwn } = await import('./held-own.ts');
  const own = rebaseHolding(w.repo, [], w.rebase);
  expect(await held()).toEqual(OWN);
  writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
  releaseOwn(w.repo, own);
  expect(await held()).toEqual(OWN);
});

it('stops when git fails, and does not take that for an empty sync repo', async () => {
  setUp(RULES);
  const { treeOf } = await import('./local-copies.ts');
  writeFileSync(join(w.repo, '.git', 'HEAD'), 'broken\n');
  expect(() => treeOf(w.repo)).toThrow();
});

it('leaves out lines of the list that lead out of the sync repo', async () => {
  setUp(RULES);
  applyFiles(tmp, { 'outside/.gitignore': '*\n' });
  const lines = ['../outside/x', 'shared/../../../x', '/', 'shared/a.md'];
  applyFiles(w.repo, { '.git/info/nomad-private': `${lines.join('\n')}\n` });
  expect(await held()).toEqual(['shared/a.md']);
  expect(await holdWhile({ 'shared/other.md': 'x\n' })).toEqual(['shared/a.md']);
});

/** macOS takes both forms of an accent for one name; elsewhere they are two. */
const onMac = (): unknown => vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');

it('knows a name by either form of an accent on macOS', async () => {
  onMac();
  setUp(RULES);
  // As macOS can store it, while git there has the other form.
  applyFiles(w.proj, { '.planning/e\u0301.private': 'x\n', '.planning/a\u0301.private': 'x\n' });
  await holdWhile({ '.gitignore': null, [`${EXTRAS}/.planning/\u00e1.private`]: 'x\n' });
  // This one another machine shares, in the form git has.
  const paths = [...(await import('./local-copies.ts')).trackedFiles(w.repo)];
  expect((await import('./held-files.ts')).wouldHold(w.repo, paths)).toEqual([]);
  applyFiles(w.repo, { [`${EXTRAS}/.planning/\u00e9.private`]: 'x\n' });
  const { stageAll } = await import('./held-files.ts');
  stageAll(w.repo);
  expect(gitOut(['diff', '--cached', '--name-only'], w.repo)).toBe('');
});

it('keeps the commit from before a check that never finished', async () => {
  setUp(RULES);
  fill();
  rmSync(join(w.repo, '.git', 'info'), { recursive: true });
  const { noteHidden } = await import('./held-rebase.ts');
  noteHidden(w.repo);
  const mark = join(w.repo, '.git', 'info', 'nomad-private-from');
  expect(readFileSync(mark, 'utf8')).toBe(gitOut(['rev-parse', 'HEAD'], w.repo));
  w.upstream({ '.gitignore': null });
  w.rebase();
  expect((await holdWhile({ 'shared/a.md': 'x\n' })).sort()).toEqual(PRIVATE);
  expect(existsSync(mark)).toBe(false);

  writeFileSync(mark, 'gone');
  await expect(holdWhile({ 'shared/b.md': 'x\n' })).rejects.toThrow(/names no commit/);
});

it('works in a sync repo without a commit', async () => {
  const repo = join(tmp, 'fresh');
  mkdirSync(repo);
  gitInit(repo);
  const { trackedFiles } = await import('./local-copies.ts');
  expect(trackedFiles(repo)).toEqual(new Set());
  const { rebaseHolding } = await import('./held-rebase.ts');
  rebaseHolding(repo, [], () => undefined);
  expect(existsSync(join(repo, '.git', 'info', 'nomad-private-from'))).toBe(false);
});

it('works without a path-map.json', async () => {
  setUp(RULES, { 'path-map.json': null, 'shared/skills/x/.gitignore': 'a.mine\n' });
  fill();
  applyFiles(join(w.home, '.claude', 'skills', 'x'), { '.gitignore': 'a.mine\n', 'a.mine': 'x\n' });
  const list = await holdWhile({ '.gitignore': null, 'shared/skills/x/.gitignore': null });
  expect(list).toEqual(['shared/skills/x/n.private']);
});

it.each([
  ['/x', /\(no access\)[^]*Make the folder readable/],
  ['/x\ufffd', /not valid UTF-8 \(no access\)[^]*Rename the folder/],
])('stops before the rebase at a folder it cannot list (%j)', async (path, says) => {
  setUp(RULES);
  fill();
  vi.resetModules();
  vi.doMock('../sync/remap.size.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    listFiles: () => {
      throw Object.assign(new Error('no access'), { path });
    },
  }));
  await expect(holdWhile({ '.gitignore': null })).rejects.toThrow(says);
  expect(readFileSync(join(w.repo, '.gitignore'), 'utf8')).toBe(RULES);
});

it('records held files as never sent, but not shared ones beside them', async () => {
  setUp('');
  applyFiles(sessions, { 'memory/n.private': 'x\n', 'memory/open.md': 'x\n' });
  w.upstream({ 'shared/projects/p/memory/open.md': 'x\n' });
  w.rebase();
  const { buildManifest } = await import('../sync/manifest.ts');
  const [own, open] = ['n.private', 'open.md'].map((name) => join(sessions, 'memory', name));
  const entry = { size: 2, mtime: 0, hash: 'x' };
  const manifest = buildManifest({ [own]: entry, [open]: entry }, 'v', 'c');
  const { forgetHeld } = await import('./local-copies.ts');
  forgetHeld(w.repo, [], manifest);
  expect(manifest.files[own]).toBe(entry);
  forgetHeld(w.repo, ['shared/projects/p/memory/'], manifest);
  expect(manifest.files).toEqual({ [own]: { size: -1, mtime: 0, hash: '' }, [open]: entry });
});

it('removes copies of held files that a pull does not need, unless they are the only ones', async () => {
  setUp('');
  const memory = 'shared/projects/p/memory';
  applyFiles(sessions, { 'memory/n.private': 'x\n', 'memory/edited.private': 'new\n' });
  applyFiles(join(w.home, '.claude', 'skills', 'x'), { 'n.private': 'x\n' });
  mkdirSync(join(w.repo, EXTRAS, '.planning'), { recursive: true });
  mkdirSync(w.proj, { recursive: true });
  symlinkSync(join(w.repo, EXTRAS, '.planning'), join(w.proj, '.planning'), 'junction');
  const paths = [
    `${memory}/n.private`,
    `${memory}/edited.private`,
    'shared/skills/x/n.private',
    `${EXTRAS}/.planning/n.private`,
  ];
  applyFiles(w.repo, Object.fromEntries(paths.map((path) => [path, 'x\n'])));
  const { dropHeldCopies } = await import('./held-clash.ts');
  dropHeldCopies(w.repo, { status: '', paths, entries: paths });
  expect(paths.filter((path) => existsSync(join(w.repo, path)))).toEqual(paths.slice(1));
  // macOS can store an accent as a character of its own, and git then has the other form.
  onMac();
  const [here, inGit] = (['NFD', 'NFC'] as const).map((form) => 'é.private'.normalize(form));
  applyFiles(sessions, { [`memory/${here}`]: 'x\n' });
  applyFiles(w.repo, { [`${memory}/${inGit}`]: 'x\n' });
  dropHeldCopies(w.repo, { status: '', paths: [`${memory}/${inGit}`], entries: [`${memory}/`] });
  expect(existsSync(join(w.repo, memory, inGit))).toBe(false);
});

it.each([
  // A Mac has one file for both forms, whatever platform the test names.
  ...(process.platform === 'darwin'
    ? []
    : ([
        ['linux', ['NFC', 'NFD']],
        ['linux', ['NFC']],
      ] as const)),
  ['darwin', ['NFC']],
] as const)('removes copies of files that differ only in the accent (%s, %j)', async (os, has) => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(os);
  setUp('');
  const memory = 'shared/projects/p/memory';
  const nameIn = (form: string): string => 'é.private'.normalize(form);
  for (const form of ['NFC', 'NFD']) applyFiles(sessions, { [`memory/${nameIn(form)}`]: 'x\n' });
  const paths = has.map((form) => `${memory}/${nameIn(form)}`);
  for (const path of paths) applyFiles(w.repo, { [path]: 'x\n' });
  const { dropHeldCopies } = await import('./held-clash.ts');
  dropHeldCopies(w.repo, { status: '', paths, entries: [`${memory}/`] });
  expect(paths.filter((path) => existsSync(join(w.repo, path)))).toEqual([]);
});

it('stops with advice when git or the disk fails', async () => {
  setUp('');
  const file = 'shared/projects/p/memory/n.private';
  applyFiles(sessions, { 'memory/n.private': 'x\n' });
  applyFiles(w.repo, { [file]: 'x\n' });
  vi.resetModules();
  vi.doMock('../sync/synced-clean.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    isSameContent: () => {
      throw new Error('disk error');
    },
  }));
  const { dropHeldCopies } = await import('./held-clash.ts');
  const held = { status: '', paths: [file], entries: [file] };
  const says = /private \(.+\)\. Nothing was sent/;
  expect(() => dropHeldCopies(w.repo, held)).toThrow(says);

  // In a linked work tree, git has to say where the list is.
  const repo = join(tmp, 'linked');
  applyFiles(repo, { '.git': 'gitdir: gone\n' });
  const { checkAtStart } = await import('./held-rebase.ts');
  expect(() => checkAtStart(repo, true)).toThrow(says);
});

it('does not take a broken link in place of the mark for a finished check', async () => {
  setUp('');
  mkdirSync(join(w.repo, '.git', 'info'), { recursive: true });
  symlinkSync(join(tmp, 'gone'), join(w.repo, '.git', 'info', 'nomad-private-from'), 'junction');
  const { checkAtStart } = await import('./held-rebase.ts');
  expect(() => checkAtStart(w.repo, true)).toThrow(/Nothing was sent/);
});

it.each(['yes', 'TRUE', 'input'])('ignores line endings with autocrlf %s', async (autocrlf) => {
  g(['config', 'core.autocrlf', autocrlf], w.repo);
  const [path, abs] = ['a.md', join(w.repo, 'a.md')];
  writeFileSync(abs, 'x\n');
  const file = { path, abs, blob: gitOut(['hash-object', 'a.md'], w.repo).trim() };
  writeFileSync(abs, 'x\r\n');
  const { withBlob } = await import('../sync/synced-state.ts');
  expect(withBlob(w.repo, [file])).toEqual([file]);
});

it('keeps a line for each of two files whose names differ only in the accent', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
  setUp('');
  const names = ['NFC', 'NFD'].map((form) => 'shared/commands/\u00e9.private'.normalize(form));
  const { stageAll, writeList } = await import('./held-files.ts');
  mkdirSync(join(w.repo, '.git', 'info'), { recursive: true });
  writeList(w.repo, names);
  expect(await held()).toEqual(names);
  // The user shares only the first one.
  writeList(w.repo, names.slice(1));
  applyFiles(w.repo, Object.fromEntries(names.map((path) => [path, 'x\n'])));
  stageAll(w.repo);
  const staged = gitOut(['diff', '--cached', '--name-only', '-z'], w.repo);
  expect(staged.split('\0').filter(Boolean)).toEqual(names.slice(0, 1));
});

it('holds a file of a renamed project whose line stands for a folder', async () => {
  setUp('');
  applyFiles(sessions, { 'sub/n': 'x\n' });
  applyFiles(w.repo, { '.git/info/nomad-private': 'shared/projects/p/sub/n/\n' });
  const map = JSON.stringify({ projects: { q: { 'test-host': w.proj } } });
  expect(await holdWhile({ 'path-map.json': map })).toContain('shared/projects/q/sub/n/');
});

it('holds a folder of a renamed project when its line has the other form of an accent', async () => {
  onMac();
  const memory = (project: string, form: string): string =>
    `shared/projects/${project}/memory/${'r\u00e9sum\u00e9'.normalize(form)}/`;
  setUp('');
  applyFiles(sessions, { [`memory/${'r\u00e9sum\u00e9'.normalize('NFD')}/n.md`]: 'x\n' });
  applyFiles(w.repo, { '.git/info/nomad-private': `${memory('p', 'NFC')}\n` });
  const map = JSON.stringify({ projects: { q: { 'test-host': w.proj } } });
  expect(await holdWhile({ 'path-map.json': map })).toContain(memory('q', 'NFD'));
});

it('does not look into a link to a folder above, which push does not follow', async () => {
  setUp('');
  applyFiles(sessions, { 'memory/n.md': 'x\n' });
  symlinkSync(join(w.home, '.claude'), join(sessions, 'memory', 'up'), 'junction');
  applyFiles(join(w.home, '.claude'), { 'other/n.md': 'x\n' });
  const { heldFiles } = await import('./local-copies.ts');
  const found = heldFiles(w.repo, ['shared/projects/p/memory/']);
  expect(found.map(({ path }) => path)).toEqual(['shared/projects/p/memory/n.md']);
});

it('lists what push sends through links that lead back to the session folder', async () => {
  setUp('');
  applyFiles(sessions, { 'a.jsonl': '{}\n', 'sub/n.md': 'x\n' });
  const elsewhere = join(tmp, 'elsewhere');
  applyFiles(elsewhere, { 'n.md': 'x\n' });
  symlinkSync(elsewhere, join(sessions, 'memory'), 'junction');
  symlinkSync(sessions, join(elsewhere, 'back'), 'junction');
  const { heldFiles } = await import('./local-copies.ts');
  const { enumerateSourceFiles } = await import('../sync/manifest.ts');
  const sent = enumerateSourceFiles(sessions);
  expect(sent).toContain(join(sessions, 'memory', 'back', 'sub', 'n.md'));
  const found = heldFiles(w.repo, ['shared/projects/p/']);
  expect(found.map(({ abs }) => abs).sort()).toEqual(sent.sort());
});
