import type * as nodeFs from 'node:fs';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../core/config.ts';
import type { Manifest } from './manifest.ts';
import type { SyncedState } from './synced-state.ts';
import { g, gitOut } from '../test-support/git.ts';
import {
  applyFiles,
  asOneFolder,
  isThere,
  makeSyncedWorld,
  type SyncedWorld,
} from '../test-support/synced.ts';

const SKILLS = 'shared/skills';
let tmp: string;
let w: SyncedWorld;
let out: string[];
let pushes = 0;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-synced-record-'));
  w = makeSyncedWorld(tmp);
  out = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void out.push(m));
  }
});

afterEach(() => {
  vi.doUnmock('node:fs');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const skills = (): string => join(w.home, '.claude', 'skills');
const recordPath = (): string =>
  join(w.home, '.cache', 'claude-nomad', 'synced-files-test-host.json');
/** Repo paths in the record, with the blob recorded for each. */
const recorded = (): Record<string, string> => {
  const { files } = JSON.parse(readFileSync(recordPath(), 'utf8')) as {
    files: Record<string, { hash: string }>;
  };
  return Object.fromEntries(
    Object.entries(files)
      // Not the entry that says a folder was recorded.
      .filter(([, e]) => e.hash !== '-')
      .map(([key, e]) => [key.split('\0')[0], e.hash.split(' ')[1]]),
  );
};
const blobOf = (content: string): string =>
  execFileSync('git', ['hash-object', '--stdin'], { cwd: w.repo, input: content })
    .toString()
    .trim();

const record = async (ts?: string): Promise<void> => {
  const { readSynced } = await import('./synced-state.ts');
  const pull = ts === undefined ? undefined : { ts, synced: readSynced(w.repo) };
  (await import('./synced-record.ts')).recordSynced(null, pull);
};
/** Copy skills and extras into the sync repo, as push does. */
const copy = async (): Promise<SyncedState> => {
  w.rebase();
  const { readSynced } = await import('./synced-state.ts');
  const synced = readSynced(w.repo);
  (await import('./extras/extras.ts')).remapExtrasPush(`ts-${pushes++}`, { synced });
  (await import('./skills-sync.ts')).syncSkillsPush(`ts-${pushes++}`, { synced });
  return synced;
};
const send = async (): Promise<SyncedState> => {
  const synced = await copy();
  w.commit();
  g(['push', '-q'], w.repo);
  await record();
  return synced;
};

describe('recordSynced', () => {
  it('keeps the old entry where the two sides differ, and drops a file gone from both', async () => {
    const all = { 'x/a.md': '1\n', 'x/b.md': '1\n', 'x/c.md': '1\n', 'x/d.md': '1\n' };
    applyFiles(skills(), all);
    await send();
    const first = blobOf('1\n');
    applyFiles(skills(), { 'x/a.md': '2\n', 'x/b.md': null, 'x/c.md': null, 'x/new.md': 'n\n' });
    w.upstream({ [`${SKILLS}/x/c.md`]: null, [`${SKILLS}/x/d.md`]: null });
    w.upstream({ [`${SKILLS}/x/theirs.md`]: 't\n' });
    w.rebase();
    await record();
    expect(recorded()).toEqual({
      [`${SKILLS}/x/a.md`]: first,
      [`${SKILLS}/x/b.md`]: first,
      [`${SKILLS}/x/d.md`]: first,
    });
  });

  it('records what was sent, not what is on disk by then', async () => {
    applyFiles(skills(), { 'x/a.md': '1\n' });
    await send();
    applyFiles(skills(), { 'x/a.md': '2\n' });
    const synced = await copy();
    w.commit();
    g(['push', '-q'], w.repo);
    applyFiles(skills(), { 'x/a.md': '3\n' });
    (await import('./synced-record.ts')).recordSynced(null, { synced });
    expect(recorded()).toEqual({ [`${SKILLS}/x/a.md`]: blobOf('2\n') });
    expect((await send()).replaced).toEqual([]);
    expect(w.inOrigin(SKILLS)).toEqual({ 'x/a.md': '3' });
  });

  /** The record's entries as they are, in no order. */
  const entries = (): unknown =>
    (JSON.parse(readFileSync(recordPath(), 'utf8')) as { files: unknown }).files;

  it.each([undefined, 'pull'])('loses nothing while path-map.json is missing', async (ts) => {
    applyFiles(skills(), { 'x/a.md': '1\n' });
    applyFiles(join(w.proj, '.claude'), { 'a.md': '1\n' });
    await send();
    const before = entries();
    rmSync(join(w.repo, 'path-map.json'));
    await record(ts);
    expect(entries()).toEqual(before);
  });

  it('records the skills a pull copied while path-map.json was missing', async () => {
    applyFiles(join(w.proj, '.claude'), { 'a.md': '1\n' });
    await send();
    w.upstream({ [`${SKILLS}/z/a.md`]: '1\n' });
    w.rebase();
    applyFiles(skills(), { 'z/a.md': '1\n' });
    rmSync(join(w.repo, 'path-map.json'));
    await record('pull');
    expect(recorded()).toEqual({
      [`${SKILLS}/z/a.md`]: blobOf('1\n'),
      'shared/extras/p/.claude/a.md': blobOf('1\n'),
    });
    g(['checkout', '-q', '--', 'path-map.json'], w.repo);
    w.upstream({ [`${SKILLS}/z/a.md`]: null });
    await send();
    expect(w.inOrigin(SKILLS)).toEqual({});
  });

  it('records one folder only, and keeps the rest', async () => {
    applyFiles(skills(), { 'x/a.md': '1\n' });
    applyFiles(join(w.proj, '.claude'), { 'a.md': '1\n' });
    await send();
    w.upstream({ [`${SKILLS}/x/a.md`]: '2\n', 'shared/extras/p/.claude/a.md': '2\n' });
    w.rebase();
    applyFiles(skills(), { 'x/a.md': '2\n' });
    applyFiles(join(w.proj, '.claude'), { 'a.md': '2\n' });
    const { readSynced } = await import('./synced-state.ts');
    const { skillsRoot } = await import('./skills-sync.ts');
    const { recordSynced } = await import('./synced-record.ts');
    recordSynced(null, { synced: readSynced(w.repo), only: skillsRoot() });
    expect(recorded()).toEqual({
      [`${SKILLS}/x/a.md`]: blobOf('2\n'),
      'shared/extras/p/.claude/a.md': blobOf('1\n'),
    });
  });

  it.skipIf(process.platform === 'win32')(
    'takes no exec bit the disk adds for a change made here',
    async () => {
      const files = { 'x/SKILL.md': '1\n', 'x/b.md': '1\n', 'y/SKILL.md': 'y\n' };
      w.upstreamEdit((clone) => applyFiles(join(clone, SKILLS), files));
      w.rebase();
      applyFiles(skills(), files);
      for (const f of ['SKILL.md', 'b.md']) chmodSync(join(skills(), 'x', f), 0o755);
      await record('pull');
      w.upstream({ [`${SKILLS}/x/b.md`]: 'theirs\n' });
      const synced = await send();
      expect([synced.replaced, synced.left]).toEqual([[], 1]);
      expect(w.inOrigin(SKILLS)['x/b.md']).toBe('theirs');
      rmSync(join(skills(), 'x'), { recursive: true });
      w.upstream({ [`${SKILLS}/x/b.md`]: '1\n' });
      await send();
      expect(w.inOrigin(SKILLS)).toEqual({ 'y/SKILL.md': 'y' });
    },
  );

  it('keeps the entries of a folder that is away while another machine deletes it', async () => {
    applyFiles(join(w.proj, '.claude'), { 'a.md': '1\n' });
    await send();
    const aside = join(tmp, 'aside');
    renameSync(join(w.proj, '.claude'), aside);
    w.upstream({ 'shared/extras/p/.claude/a.md': null });
    await send();
    renameSync(aside, join(w.proj, '.claude'));
    await send();
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({});
  });

  it.skipIf(process.platform === 'win32')(
    'finds an entry again after the sync repo deleted a skill it spelled in another case',
    async () => {
      applyFiles(skills(), { 'x/SKILL.md': '1\n', 'x/b.md': '1\n' });
      w.upstream({ [`${SKILLS}/X/SKILL.md`]: '1\n', [`${SKILLS}/X/b.md`]: '1\n' });
      vi.resetModules();
      vi.doMock('node:fs', asOneFolder(join(skills(), 'X'), join(skills(), 'x')));
      await send();
      // A new file must not hide that another one was deleted here.
      applyFiles(skills(), { 'x/b.md': null, 'x/n.md': 'n\n' });
      await send();
      expect(Object.keys(w.inOrigin(SKILLS)).sort()).toEqual(['X/SKILL.md', 'X/n.md']);
      w.upstreamEdit((clone) => rmSync(join(clone, SKILLS, 'X'), { recursive: true }));
      expect((await send()).resent).toEqual([]);
      expect(w.inOrigin(SKILLS)).toEqual({});
      await record('pull');
      expect(readdirSync(skills())).toEqual([]);
    },
  );

  it('keeps the entries of the skills folder when it is away for a pull that then fails', async () => {
    applyFiles(skills(), { 'x/SKILL.md': '1\n' });
    await send();
    const aside = join(tmp, 'aside');
    renameSync(skills(), aside);
    w.upstream({ [`${SKILLS}/x/SKILL.md`]: null });
    w.rebase();
    const { readSynced } = await import('./synced-state.ts');
    const { skillsRoot } = await import('./skills-sync.ts');
    const { recordSynced } = await import('./synced-record.ts');
    recordSynced(null, { synced: readSynced(w.repo), only: skillsRoot() });
    expect(recorded()).toEqual({ [`${SKILLS}/x/SKILL.md`]: blobOf('1\n') });
    renameSync(aside, skills());
    await send();
    expect(w.inOrigin(SKILLS)).toEqual({});
  });

  it.skipIf(process.platform === 'win32')(
    'finds the entry of a file whose own name another machine spelled differently',
    async () => {
      applyFiles(skills(), { 'x/SKILL.md': '1\n', 'x/readme.md': '1\n' });
      w.upstream({ [`${SKILLS}/x/SKILL.md`]: '1\n', [`${SKILLS}/x/Readme.md`]: '1\n' });
      vi.resetModules();
      const [alias, real] = ['Readme.md', 'readme.md'].map((f) => join(skills(), 'x', f));
      vi.doMock('node:fs', asOneFolder(alias, real));
      await send();
      w.upstreamEdit((clone) => rmSync(join(clone, SKILLS, 'x'), { recursive: true }));
      expect((await send()).resent).toEqual([]);
      expect(w.inOrigin(SKILLS)).toEqual({});
    },
  );

  it('does not take a project renamed by case only for one another machine deleted', async () => {
    const files = { 'a.md': '1\n', 'skills/x/SKILL.md': '1\n' };
    applyFiles(join(w.proj, '.claude'), files);
    await send();
    const map = join(w.repo, 'path-map.json');
    const renamed = readFileSync(map, 'utf8').replaceAll('"p"', '"P"');
    w.upstream({ 'path-map.json': renamed });
    await send();
    // On a disk that ignores case both are one folder, and git keeps the old name.
    const name = isThere(join(w.repo, 'SHARED')) ? 'p' : 'P';
    expect(Object.keys(w.inOrigin(`shared/extras/${name}/.claude`)).sort()).toEqual(
      Object.keys(files),
    );
    await record('pull');
    expect(readFileSync(join(w.proj, '.claude', 'a.md'), 'utf8')).toBe('1\n');
  });

  it('records a .gitignore a pull kept, also without a record from before', async () => {
    const at = 'shared/extras/p/.claude/.gitignore';
    applyFiles(join(w.proj, '.claude'), { '.gitignore': 'a\nnotes.md\n', 'notes.md': 'n\n' });
    w.upstream({ [at]: 'a\nnotes.md\n' });
    w.upstream({ [at]: 'a\n' });
    w.rebase();
    const { readForPull } = await import('./synced-state.ts');
    const synced = readForPull(w.repo);
    (await import('./extras/extras.ts')).remapExtrasPull('pull', { synced });
    (await import('./synced-record.ts')).recordSynced(null, { ts: 'pull', synced });
    expect((await send()).replaced).toEqual([]);
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({ '.gitignore': 'a' });
  });

  it('records a .gitignore a pull kept in a project that is newer than the record', async () => {
    applyFiles(skills(), { 'x/SKILL.md': '1\n' });
    const map = join(w.repo, 'path-map.json');
    const full = readFileSync(map, 'utf8');
    writeFileSync(map, '{"projects":{}}\n');
    await send();
    const at = 'shared/extras/p/.claude/.gitignore';
    w.upstream({ [at]: 'keys\n', 'path-map.json': full });
    applyFiles(join(w.proj, '.claude'), { '.gitignore': 'priv\n', priv: 'p\n' });
    w.rebase();
    const { readForPull } = await import('./synced-state.ts');
    const synced = readForPull(w.repo);
    (await import('./extras/extras.ts')).remapExtrasPull('pull', { synced });
    (await import('./synced-record.ts')).recordSynced(null, { ts: 'pull', synced });
    expect((await send()).replaced).toEqual([]);
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({ '.gitignore': 'keys' });
  });

  it('records each project right after a pull copied it', async () => {
    const at = 'shared/extras/p/.claude/skills/x';
    applyFiles(join(w.proj, '.claude'), { 'skills/x/SKILL.md': '1\n' });
    applyFiles(skills(), { 'x/SKILL.md': '1\n' });
    await send();
    w.upstream({ [`${at}/n.md`]: 'n\n', [`${SKILLS}/x/SKILL.md`]: '2\n' });
    w.rebase();
    applyFiles(skills(), { 'x/SKILL.md': '2\n' });
    const { readSynced } = await import('./synced-state.ts');
    const { skillsRoot } = await import('./skills-sync.ts');
    const synced = readSynced(w.repo);
    (await import('./synced-record.ts')).recordSynced(null, { synced, only: skillsRoot() });
    // The pull fails after this step, so nothing else is recorded.
    (await import('./extras/extras.ts')).remapExtrasPull('pull', { synced });
    expect(recorded()).toMatchObject({
      [`${at}/n.md`]: blobOf('n\n'),
      [`${SKILLS}/x/SKILL.md`]: blobOf('2\n'),
    });
    w.upstream({ [`${at}/n.md`]: null, [`${at}/SKILL.md`]: null });
    expect((await send()).resent).toEqual([]);
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({});
  });

  it.skipIf(process.platform === 'win32')(
    'does not take a link in place of the skills folder for one deleted here',
    async () => {
      applyFiles(skills(), { 'x/SKILL.md': '1\n' });
      await send();
      w.upstreamEdit((clone) => {
        rmSync(join(clone, SKILLS), { recursive: true });
        symlinkSync('/nowhere', join(clone, SKILLS));
      });
      expect((await send()).spared).toEqual([]);
    },
  );

  it('counts a project folder as not recorded while only the skills folder is', async () => {
    const skill = 'shared/extras/p/.claude/skills/x/SKILL.md';
    w.upstream({ [skill]: '1\n' });
    w.upstream({ [skill]: null });
    applyFiles(join(w.proj, '.claude'), { 'skills/x/SKILL.md': '1\n' });
    applyFiles(skills(), { 'x/SKILL.md': '1\n' });
    w.rebase();
    const { readSynced } = await import('./synced-state.ts');
    const { skillsRoot } = await import('./skills-sync.ts');
    const { recordSynced } = await import('./synced-record.ts');
    recordSynced(null, { synced: readSynced(w.repo), only: skillsRoot() });
    await send();
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({});
    expect(w.inOrigin(SKILLS)).toEqual({ 'x/SKILL.md': '1' });
  });

  it('does not record a commit that was never sent', async () => {
    applyFiles(skills(), { 'x/a.md': '1\n' });
    await send();
    applyFiles(skills(), { 'x/a.md': '2\n', 'x/b.md': '2\n' });
    await copy();
    w.commit();
    await record();
    expect(recorded()).toEqual({ [`${SKILLS}/x/a.md`]: blobOf('1\n') });
  });

  it('writes nothing before the first push', async () => {
    const fresh = join(tmp, 'fresh');
    mkdirSync(fresh);
    g(['init', '-q', '-b', 'main'], fresh);
    vi.stubEnv('NOMAD_REPO', fresh);
    await record();
    expect(() => readFileSync(recordPath())).toThrow('ENOENT');
  });

  it('warns and goes on when it cannot write', async () => {
    mkdirSync(recordPath(), { recursive: true });
    await record();
    expect(out.join('\n')).toContain('could not update the record of synced files');
    expect(out.join('\n')).toContain('run `nomad pull` before you push again');
  });

  it('works without extras in path-map.json', async () => {
    w.upstream({ 'path-map.json': '{"projects":{}}' });
    applyFiles(skills(), { 'x/a.md': '1\n' });
    await send();
    expect(Object.keys(recorded())).toEqual([`${SKILLS}/x/a.md`]);
  });

  it('records root files too, for the versions push names', async () => {
    const map = {
      projects: { p: { 'test-host': w.proj } },
      extras: { p: ['.claude', 'CLAUDE.md'] },
    };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    applyFiles(w.proj, { '.claude/a.md': '1\n', 'CLAUDE.md': '1\n' });
    await send();
    expect(Object.keys(recorded()).sort()).toEqual([
      'shared/extras/p/.claude/a.md',
      'shared/extras/p/CLAUDE.md',
    ]);
  });
});

describe('a pull that fails halfway through a folder', () => {
  const CLAUDE = 'shared/extras/p/.claude';
  const claude = (): string => join(w.proj, '.claude');

  /** Make a copy into the folder `to` fail once its files are there. */
  const failAfterCopy = (to: string): void => {
    vi.doMock('node:fs', async (importOriginal: <T>() => Promise<T>) => {
      const actual = await importOriginal<typeof nodeFs>();
      const cpSync: typeof actual.cpSync = (src, dst, opts) => {
        actual.cpSync(src, dst, opts);
        if (dst === to) throw new Error('disk full');
      };
      return { ...actual, cpSync };
    });
  };

  /** Take in the other machine's commits, then run `apply` as the pull step for `.claude`. */
  const failIn = async (apply: () => void): Promise<void> => {
    w.rebase();
    const { readSynced } = await import('./synced-state.ts');
    const { recordApplied } = await import('./synced-record.ts');
    const { claudeExtraRoot } = await import('./extras/core.ts');
    const root = claudeExtraRoot('p', w.proj, { projects: {} });
    const step = (): void => {
      apply();
      throw new Error('disk full');
    };
    expect(() => recordApplied(root, readSynced(w.repo), step)).toThrow('disk full');
  };

  it.each([
    { repo: CLAUDE, local: claude },
    { repo: `${SKILLS}/x`, local: (): string => join(skills(), 'x') },
  ])('does not take the files it applied in $repo for changed here', async ({ repo, local }) => {
    applyFiles(local(), { 'SKILL.md': '1\n', 'a.md': '1\n' });
    mkdirSync(join(w.home, '.claude'), { recursive: true });
    await send();
    w.upstream({ [`${repo}/a.md`]: '2\n' });
    w.rebase();
    const map = JSON.parse(readFileSync(join(w.repo, 'path-map.json'), 'utf8')) as PathMap;
    failAfterCopy(repo === CLAUDE ? local() : skills());
    vi.resetModules();
    const { buildWetPullSections } = await import('../commands/pull/wet-sections.ts');
    expect(() => buildWetPullSections('pull', map)).toThrow('disk full');
    vi.doUnmock('node:fs');
    vi.resetModules();
    expect(readFileSync(join(local(), 'a.md'), 'utf8')).toBe('2\n');
    w.upstream({ [`${repo}/a.md`]: '3\n' });
    const { replaced, unsent } = await send();
    expect([replaced, unsent]).toEqual([[], []]);
    expect(w.inOrigin(repo)).toEqual({ 'SKILL.md': '1', 'a.md': '3' });
  });

  it('does not take a file it removed and could not write again for one deleted here', async () => {
    applyFiles(claude(), { 'a.md': '1\n', 'b.md': '1\n' });
    await send();
    await failIn(() => rmSync(join(claude(), 'a.md')));
    await send();
    expect(w.inOrigin(CLAUDE)).toEqual({ 'a.md': '1', 'b.md': '1' });
  });

  it('records a .gitignore it kept, also when a later step fails', async () => {
    applyFiles(claude(), { '.gitignore': 'a\nnotes.md\n', 'notes.md': 'n\n' });
    await send();
    w.upstream({ [`${CLAUDE}/.gitignore`]: 'a\n' });
    w.rebase();
    const { readForPull } = await import('./synced-state.ts');
    const { remapExtrasPull } = await import('./extras/extras.ts');
    remapExtrasPull('pull', { synced: readForPull(w.repo) });
    const recorded = JSON.parse(readFileSync(recordPath(), 'utf8')) as {
      files: Record<string, { hash: string; mine?: string }>;
    };
    const [, kept] = Object.entries(recorded.files).find(([key]) => key.includes('.gitignore\0'))!;
    expect(kept.hash).toContain(blobOf('a\n'));
    expect(kept.mine).toContain(blobOf('a\nnotes.md\n'));
  });

  it('still removes a file another machine deleted once a pull succeeds', async () => {
    applyFiles(claude(), { 'a.md': '1\n', 'b.md': '1\n' });
    await send();
    w.upstream({ [`${CLAUDE}/a.md`]: null });
    await failIn(() => undefined);
    await send();
    expect(w.inOrigin(CLAUDE)).toEqual({ 'b.md': '1' });
    await record('pull');
    expect(readdirSync(claude())).toEqual(['b.md']);
  });

  it.skipIf(process.platform === 'win32')(
    'takes a new exec bit for one the disk adds when the pull did not fail',
    async () => {
      applyFiles(claude(), { 'a.md': '1\n' });
      await send();
      const { readSynced } = await import('./synced-state.ts');
      const { recordApplied } = await import('./synced-record.ts');
      const { claudeExtraRoot } = await import('./extras/core.ts');
      const root = claudeExtraRoot('p', w.proj, { projects: {} });
      recordApplied(root, readSynced(w.repo), () => chmodSync(join(claude(), 'a.md'), 0o755));
      w.upstream({ [`${CLAUDE}/a.md`]: '2\n' });
      expect((await send()).replaced).toEqual([]);
      expect(w.inOrigin(CLAUDE)).toEqual({ 'a.md': '2' });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'tells an exec bit set here from one the disk adds to an applied file',
    async () => {
      applyFiles(claude(), { 'mine.sh': '1\n', 'a.md': '1\n' });
      await send();
      chmodSync(join(claude(), 'mine.sh'), 0o755);
      w.upstream({ [`${CLAUDE}/a.md`]: '2\n' });
      await failIn(() => {
        applyFiles(claude(), { 'a.md': '2\n' });
        chmodSync(join(claude(), 'a.md'), 0o755);
      });
      w.upstream({ [`${CLAUDE}/a.md`]: '3\n' });
      expect((await send()).replaced).toEqual([]);
      expect(w.inOrigin(CLAUDE)['a.md']).toBe('3');
      expect(gitOut(['ls-tree', 'main', `${CLAUDE}/mine.sh`], w.origin)).toMatch(/^100755 /);
    },
  );
});

describe('a record that is not about these files', () => {
  const CLAUDE = 'shared/extras/p/.claude';

  beforeEach(async () => {
    applyFiles(join(w.proj, '.claude'), { 'a.md': 'a\n', 'b.md': 'b\n' });
    applyFiles(skills(), { 'x/a.md': 'a\n' });
    await send();
  });

  /** Nothing is taken for another machine's change. */
  const expectPlainSend = (synced: SyncedState): void =>
    expect([synced.left, synced.replaced]).toEqual([0, []]);

  it('deletes nothing when the project is mapped to another folder', async () => {
    const moved = join(tmp, 'moved');
    applyFiles(moved, { '.claude/a.md': 'a\n' });
    const map = { projects: { p: { 'test-host': moved } }, extras: { p: ['.claude'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    expectPlainSend(await send());
    expect(w.inOrigin(CLAUDE)).toEqual({ 'a.md': 'a', 'b.md': 'b' });
  });

  it('sends everything under the new name when the project is renamed', async () => {
    const map = { projects: { q: { 'test-host': w.proj } }, extras: { q: ['.claude'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    w.upstreamEdit((clone) => rmSync(join(clone, 'shared/extras/p'), { recursive: true }));
    expectPlainSend(await send());
    expect(w.inOrigin('shared/extras/q/.claude')).toEqual({ 'a.md': 'a', 'b.md': 'b' });
  });

  it('keeps the skills folder and a project over the home folder apart', async () => {
    const map = { projects: { h: { 'test-host': w.home } }, extras: { h: ['.claude'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    await send();
    expect(w.inOrigin('shared/extras/h/.claude')).toEqual({ 'skills/x/a.md': 'a' });
    w.upstream({ 'shared/extras/h/.claude/skills/x/a.md': 'theirs\n' });
    expect((await send()).left).toBe(0);
    expect(w.inOrigin(SKILLS)).toEqual({ 'x/a.md': 'a' });
    expect(w.inOrigin('shared/extras/h/.claude')).toEqual({ 'skills/x/a.md': 'theirs' });
  });

  it('never follows a key out of the synced folders, and skips entries of the wrong type', async () => {
    const victim = join(w.home, 'victim.md');
    writeFileSync(victim, 'v\n');
    const saved = JSON.parse(readFileSync(recordPath(), 'utf8')) as {
      files: Record<string, unknown>;
    };
    const ours = `${SKILLS}/x/a.md\0${join(skills(), 'x', 'a.md')}`;
    const hash = `100644 ${blobOf('v\n')}`;
    saved.files = {
      [`${SKILLS}/../../../victim.md\0${victim}`]: { size: 2, mtime: 1, hash },
      [ours]: { size: 2, mtime: 1, hash: 7 },
      [`${CLAUDE}/a.md\0${join(w.proj, '.claude', 'a.md')}`]: null,
    };
    writeFileSync(recordPath(), JSON.stringify(saved));
    applyFiles(join(w.proj, '.claude'), { 'a.md': null });
    applyFiles(skills(), { 'x/a.md': null, 'x/b.md': 'b\n' });
    expectPlainSend(await send());
    expect(readFileSync(victim, 'utf8')).toBe('v\n');
    expect(w.inOrigin(SKILLS)).toEqual({ 'x/a.md': 'a', 'x/b.md': 'b' });
    expect(w.inOrigin(CLAUDE)).toEqual({ 'a.md': 'a', 'b.md': 'b' });
  });

  it('a damaged record deletes nothing', async () => {
    writeFileSync(recordPath(), '{');
    applyFiles(skills(), { 'x/a.md': null, 'x/b.md': 'b\n' });
    expectPlainSend(await send());
    expect(w.inOrigin(SKILLS)).toEqual({ 'x/a.md': 'a', 'x/b.md': 'b' });
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  });
});

describe('what a pull removes', () => {
  const CLAUDE = 'shared/extras/p/.claude';
  const claude = (): string => join(w.proj, '.claude');
  const backup = (rel: string): string =>
    join(w.home, '.cache', 'claude-nomad', 'backup', 'pull', rel);

  beforeEach(async () => {
    applyFiles(skills(), { 'x/S.md': 's\n', 'x/ref/r.md': 'r\n', 'y/S.md': 'y\n' });
    applyFiles(claude(), { 'commands/a.md': 'a\n', 'commands/b.md': 'b\n' });
    await send();
  });

  /** The other machine deletes `paths`, and this one pushes before it pulls. */
  const deletedThere = async (...paths: string[]): Promise<void> => {
    w.upstreamEdit((clone) => {
      for (const p of paths) rmSync(join(clone, p), { recursive: true });
    });
    expect((await send()).left).toBeGreaterThan(0);
  };

  it('removes an unchanged skill with a backup, names it, and leaves the others', async () => {
    await deletedThere(`${SKILLS}/x`);
    out.length = 0;
    await record('pull');
    expect(readdirSync(skills())).toEqual(['y']);
    expect(readFileSync(backup('skills/x/ref/r.md'), 'utf8')).toBe('r\n');
    expect(out.join('\n')).toContain('removed 2 files another machine deleted: ');
    expect(out.join('\n')).toContain(join(skills(), 'x', 'S.md'));
    expect(out.join('\n')).toContain(`Copies are in ${backup('')}`.slice(0, -1));
    expect(Object.keys(recorded())).not.toContain(`${SKILLS}/x/S.md`);
    expect((await send()).left).toBe(0);
  });

  it('removes a skill whose only new file is one git ignores, and leaves that file', async () => {
    w.upstream({ '.gitignore': '.DS_Store\n' });
    applyFiles(skills(), { 'x/.DS_Store': 'd\n' });
    await deletedThere(`${SKILLS}/x`);
    await record('pull');
    expect(readdirSync(join(skills(), 'x'))).toEqual(['.DS_Store']);
    expect((await send()).left).toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'removes a skill that is a link to a folder, also when the pull saved it before',
    async () => {
      symlinkSync(tmp, join(skills(), 'l'));
      await send();
      await deletedThere(`${SKILLS}/l`);
      w.upstream({ [`${SKILLS}/y/S.md`]: 'y\n', [`${SKILLS}/z/S.md`]: 'z\n' });
      const { backupBeforeWrite } = await import('../core/utils.fs.ts');
      backupBeforeWrite(skills(), 'pull');
      out.length = 0;
      await record('pull');
      expect(readdirSync(skills())).toEqual(['x', 'y']);
      expect(readlinkSync(backup('skills/l'))).toBe(tmp);
      expect(out.join('\n')).not.toContain('could not update the record');
      expect(Object.keys(recorded())).not.toContain(`${SKILLS}/l`);
    },
  );

  it.each(['one file', 'the whole folder'])(
    'does not send an old copy back over a change when %s was gone for one push',
    async (what) => {
      w.upstream({ [`${SKILLS}/x/S.md`]: 'theirs\n' });
      const [here, aside] = [
        what === 'one file' ? join(skills(), 'x/S.md') : skills(),
        join(tmp, 'aside'),
      ];
      renameSync(here, aside);
      await send();
      renameSync(aside, here);
      expect((await send()).replaced).toEqual([]);
      expect(w.inOrigin(SKILLS)['x/S.md']).toBe('theirs');
      // An edit to the copy that came back is one to send again.
      applyFiles(skills(), { 'x/S.md': 'mine\n' });
      expect((await send()).replaced).toEqual([`${SKILLS}/x/S.md`]);
      expect(w.inOrigin(SKILLS)['x/S.md']).toBe('mine');
    },
  );

  it('sends a deletion after all once the other machine took its change back', async () => {
    w.upstream({ [`${SKILLS}/x/S.md`]: 'theirs\n' });
    applyFiles(skills(), { 'x/S.md': null });
    await send();
    w.upstream({ [`${SKILLS}/x/S.md`]: 's\n' });
    await send();
    expect(w.inOrigin(SKILLS)['x/S.md']).toBeUndefined();
  });

  it('removes nothing outside a pull', async () => {
    await deletedThere(`${SKILLS}/x`);
    await record();
    expect(readdirSync(skills())).toEqual(['x', 'y']);
  });

  it('works when the whole folder is gone from the sync repo', async () => {
    await deletedThere(SKILLS, CLAUDE);
    await record('pull');
    expect(readdirSync(skills())).toEqual([]);
    expect(readdirSync(claude())).toEqual([]);
    const encoded = readdirSync(backup('extras'))[0];
    const saved = join(backup('extras'), encoded, '.claude', 'commands', 'a.md');
    expect(readFileSync(saved, 'utf8')).toBe('a\n');
  });

  it.each([
    ['edited', { 'x/S.md': 'mine\n' }],
    ['new', { 'x/new.md': 'mine\n' }],
  ])('keeps the whole skill when one of its files is %s', async (_name, files) => {
    w.upstreamEdit((clone) => rmSync(join(clone, SKILLS, 'x'), { recursive: true }));
    w.rebase();
    applyFiles(skills(), files);
    await record('pull');
    expect(readFileSync(join(skills(), 'x', 'ref', 'r.md'), 'utf8')).toBe('r\n');
  });

  it('removes `.claude` files one by one', async () => {
    applyFiles(claude(), { 'top.md': 'top\n' });
    await send();
    w.upstream({ [`${CLAUDE}/commands/a.md`]: null, [`${CLAUDE}/top.md`]: null });
    w.rebase();
    applyFiles(claude(), { 'commands/b.md': 'mine\n' });
    await record('pull');
    expect(readdirSync(claude())).toEqual(['commands']);
    expect(readdirSync(join(claude(), 'commands'))).toEqual(['b.md']);
  });

  it('leaves a never-sync file in a removed skill, and push says nothing about it', async () => {
    applyFiles(skills(), { 'x/.env': 'TOKEN=1\n' });
    await deletedThere(`${SKILLS}/x`);
    await record('pull');
    expect(readdirSync(join(skills(), 'x'))).toEqual(['.env']);
    const synced = await send();
    expect([synced.left, synced.replaced]).toEqual([0, []]);
  });

  it('removes nothing without a record, or after the project was renamed', async () => {
    const map = { projects: { q: { 'test-host': w.proj } }, extras: { q: ['.claude'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map), [`${SKILLS}/x/S.md`]: null });
    w.upstreamEdit((clone) => rmSync(join(clone, CLAUDE), { recursive: true }));
    w.rebase();
    rmSync(recordPath());
    await record('pull');
    expect(readdirSync(join(claude(), 'commands'))).toEqual(['a.md', 'b.md']);
    expect(readdirSync(join(skills(), 'x')).sort()).toEqual(['S.md', 'ref']);
  });

  it('removes a deleted skill that the copy of a project over the home folder still has', async () => {
    const map = { projects: { h: { 'test-host': w.home } }, extras: { h: ['.claude'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    await send();
    await deletedThere(`${SKILLS}/x`);
    await record('pull');
    expect(readdirSync(skills())).toEqual(['y']);
    expect(readFileSync(backup('skills/x/S.md'), 'utf8')).toBe('s\n');
  });

  it('keeps a file that another project over the same folder still has in the sync repo', async () => {
    const here = { 'test-host': w.proj };
    const map = { projects: { p: here, q: here }, extras: { p: ['.claude'], q: ['.claude'] } };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    await send();
    const before = readdirSync(claude());
    await deletedThere(CLAUDE);
    await record('pull');
    expect(readdirSync(claude())).toEqual(before);
  });

  describe('with files a .gitignore keeps private', () => {
    beforeEach(async () => {
      const ignored = { '.gitignore': 'private.json\n', 'private.json': '1\n' };
      for (const [f, c] of Object.entries(ignored)) {
        applyFiles(skills(), { [`x/${f}`]: c });
        applyFiles(claude(), { [`commands/${f}`]: c });
      }
      await send();
    });

    it('keeps the .gitignore, so the next push does not publish them', async () => {
      await deletedThere(`${SKILLS}/x`, CLAUDE);
      await record('pull');
      expect(readdirSync(join(claude(), 'commands')).sort()).toEqual([
        '.gitignore',
        'private.json',
      ]);
      expect(readdirSync(join(skills(), 'x')).sort()).toEqual(['.gitignore', 'private.json']);
      await send();
      expect(w.inOrigin(CLAUDE)).toEqual({});
      expect(w.inOrigin(SKILLS)).toEqual({ 'y/S.md': 'y' });
    });

    it.skipIf(process.platform === 'win32')(
      'keeps the .gitignore when the sync repo spells the skill in another case',
      async () => {
        w.upstreamEdit((clone) => {
          // In two steps, as macOS takes X for the folder that is there.
          g(['mv', `${SKILLS}/x`, `${SKILLS}/between`], clone);
          g(['mv', `${SKILLS}/between`, `${SKILLS}/X`], clone);
        });
        vi.resetModules();
        vi.doMock('node:fs', asOneFolder(join(skills(), 'X'), join(skills(), 'x')));
        await send();
        expect(Object.keys(recorded())).toContain(`${SKILLS}/X/.gitignore`);
        w.upstream({ [`${SKILLS}/X/.gitignore`]: null });
        w.rebase();
        await record('pull');
        await send();
        expect(readFileSync(join(skills(), 'x', '.gitignore'), 'utf8')).toBe('private.json\n');
        expect(Object.keys(w.inOrigin(SKILLS))).not.toContain('X/private.json');
        expect(Object.keys(w.inOrigin(SKILLS))).not.toContain('X/.gitignore');
      },
    );

    it('removes the .gitignore with the last file it covers', async () => {
      applyFiles(claude(), { 'commands/private.json': null });
      await deletedThere(CLAUDE);
      await record('pull');
      expect(readdirSync(claude())).toEqual([]);
    });
  });

  describe('skills another machine deleted', () => {
    /** Pull the way `nomad pull` does, with the commits before and after its rebase. */
    const pull = async (): Promise<void> => {
      const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
      w.rebase();
      const post = gitOut(['rev-parse', 'HEAD'], w.repo);
      (await import('./skills-sync.ts')).syncSkillsPull('pull', { pre, post });
    };
    const deleteThere = (name: string): void =>
      w.upstreamEdit((clone) => rmSync(join(clone, SKILLS, name), { recursive: true }));

    it('keeps a local skill of the same name that was never in sync here', async () => {
      w.upstream({ [`${SKILLS}/other/S.md`]: 'theirs\n' });
      await send();
      applyFiles(skills(), { 'other/S.md': 'mine\n' });
      deleteThere('other');
      await pull();
      expect(readFileSync(join(skills(), 'other', 'S.md'), 'utf8')).toBe('mine\n');
    });

    it.each([
      ['with a record', (): void => undefined],
      ['without one', (): void => rmSync(recordPath())],
    ])('removes a skill this machine had in sync, %s', async (_name, before) => {
      deleteThere('x');
      const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
      w.rebase();
      before();
      const post = gitOut(['rev-parse', 'HEAD'], w.repo);
      (await import('./skills-sync.ts')).syncSkillsPull('pull', { pre, post });
      expect(readdirSync(skills())).toEqual(['y']);
    });

    it('waits with the removal until git can read the sync state again', async () => {
      deleteThere('x');
      const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
      w.rebase();
      const post = gitOut(['rev-parse', 'HEAD'], w.repo);
      g(['branch', '--unset-upstream'], w.repo);
      const { readForPull } = await import('./synced-state.ts');
      const { recordSynced } = await import('./synced-record.ts');
      const synced = readForPull(w.repo);
      (await import('./skills-sync.ts')).syncSkillsPull('pull', { pre, post }, synced);
      recordSynced(null, { ts: 'pull', synced });
      expect(readdirSync(skills())).toEqual(['x', 'y']);
      g(['branch', '-q', '--set-upstream-to=origin/main'], w.repo);
      await pull();
      await record('pull-2');
      expect(readdirSync(skills())).toEqual(['y']);
    });

    it('names a removed skill with changes that were never sent when no pull ever finished', async () => {
      applyFiles(skills(), { 'x/S.md': 'mine\n' });
      deleteThere('x');
      const old = JSON.parse(readFileSync(recordPath(), 'utf8')) as Manifest;
      const key = `${SKILLS}/\0${skills()}`;
      const unfinished = { [key]: { commits: [''], isFirst: true } };
      writeFileSync(recordPath(), JSON.stringify({ ...old, unfinished }));
      await pull();
      expect(readdirSync(skills())).toEqual(['y']);
      expect(readFileSync(backup('skills/x/S.md'), 'utf8')).toBe('mine\n');
      expect(out.join('\n')).toContain('removed 1 skill the sync repo does not have, with changes');
      expect(out.join('\n')).toContain(join(skills(), 'x', 'S.md'));
    });

    it('removes a skill that is a single file', async () => {
      applyFiles(skills(), { 'one.md': '1\n' });
      await send();
      deleteThere('one.md');
      await pull();
      expect(readdirSync(skills())).toEqual(['x', 'y']);
    });
  });
});
