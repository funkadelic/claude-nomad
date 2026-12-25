import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const EXTRAS = 'shared/extras/p';
const RULES = '*.private\nmemory/\nCLAUDE.md\n';

let tmp: string;
let w: SyncedWorld;
let sessions: string;
let said: string[];

/** The list of private files after a rebase that brings `files` from another machine. */
const holdWhile = async (files: Record<string, string | null>): Promise<string[]> => {
  w.upstream(files);
  const { rebaseHolding } = await import('./held-files.ts');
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
  applyFiles(sessions, { 'sub/n.private': 'x\n' });
  expect(await holdWhile({ '.gitignore': null })).toContain('shared/projects/p/sub/n.private');
});

it('goes on with a damaged path-map.json, which the rebase may repair, and says so', async () => {
  setUp(RULES);
  fill();
  const map = readFileSync(join(w.repo, 'path-map.json'), 'utf8');
  w.upstream({ 'path-map.json': '{' });
  w.rebase();
  const list = await holdWhile({ 'path-map.json': map, '.gitignore': null });
  expect(list).toEqual(['shared/skills/x/n.private']);
  expect(said.join()).toContain('could not parse path-map.json');
  expect(said.join()).toContain('check those files before the next push');
});

it('works without a path-map.json', async () => {
  setUp(RULES, { 'path-map.json': null, 'shared/skills/x/.gitignore': 'a.mine\n' });
  fill();
  applyFiles(join(w.home, '.claude', 'skills', 'x'), { '.gitignore': 'a.mine\n', 'a.mine': 'x\n' });
  const list = await holdWhile({ '.gitignore': null, 'shared/skills/x/.gitignore': null });
  expect(list).toEqual(['shared/skills/x/n.private']);
});

it('stops before the rebase at a folder it cannot list', async () => {
  setUp(RULES);
  fill();
  vi.resetModules();
  vi.doMock('../sync/remap.size.ts', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    listFiles: () => {
      throw new Error('no access');
    },
  }));
  await expect(holdWhile({ '.gitignore': null })).rejects.toThrow(
    /could not read a folder that nomad syncs \(no access\)[^]*Nothing was pulled or sent/,
  );
  expect(readFileSync(join(w.repo, '.gitignore'), 'utf8')).toBe(RULES);
});
