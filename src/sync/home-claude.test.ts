import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as nodeFs from 'node:fs';
import { join, sep } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../core/config.ts';
import { g, gitOut } from '../test-support/git.ts';
import { stubPlatform } from '../test-support/platform.ts';
import {
  log,
  recordPath,
  said,
  setUpSynced,
  tearDownSynced,
  tmp,
  w,
} from '../test-support/synced-files.ts';
import { applyFiles, isThere } from '../test-support/synced.ts';
import type { SyncedState } from './synced-state.ts';

// Runs real git; the word execFileSync keeps this file in the subprocess project.
type Files = Record<string, string | null>;
const COPY = 'shared/extras/p/.claude';
const realPlatform = process.platform;
let runs = 0;
let map: PathMap;

const claude = (...parts: string[]): string => join(w.home, '.claude', ...parts);
const under = (dir: string, files: Files): Files =>
  Object.fromEntries(Object.entries(files).map(([f, c]) => [`${dir}/${f}`, c]));
const mine = (files: Files): void => applyFiles(claude(), files);
const copyInOrigin = (): Record<string, string> => w.inOrigin(COPY);

/** Map project `p` to `root`, with `tool` as an extra shared folder. */
const mapTo = (root: string): void => {
  map = {
    projects: { p: { 'test-host': root } },
    extras: { p: ['.claude'] },
    sharedDirs: ['tool'],
  };
  w.upstream({ 'path-map.json': JSON.stringify(map) });
  w.rebase();
};

const push = async (dryRun = false): Promise<SyncedState> => {
  w.rebase();
  const synced = (await import('./synced-state.ts')).readSynced(w.repo);
  const ts = `push-${runs++}`;
  (await import('./extras/extras.ts')).remapExtrasPush(ts, { synced, dryRun });
  (await import('./skills-sync.ts')).syncSkillsPush(ts, { synced, dryRun });
  if (dryRun) return synced;
  (await import('../commands/push/home-copy.ts')).updateHomeCopies(map, synced, ts);
  w.commit();
  g(['push', '-q'], w.repo);
  (await import('./synced-record.ts')).recordSynced(map, { synced });
  return synced;
};

const pull = async (): Promise<string> => {
  const pre = gitOut(['rev-parse', 'HEAD'], w.repo);
  w.rebase();
  const post = gitOut(['rev-parse', 'HEAD'], w.repo);
  const ts = `pull-${runs++}`;
  log.length = 0;
  const synced = (await import('./synced-state.ts')).readForPull(w.repo);
  (await import('./extras/extras.ts')).divergenceCheckExtras(ts, undefined, false, synced);
  const { buildWetPullSections } = await import('../commands/pull/wet-sections.ts');
  buildWetPullSections(ts, map, { pre, post }, false, [], synced);
  return said();
};

/** What the leak scan of a dry run looks at. */
const staged = async (): Promise<string[]> => {
  const { listFiles } = await import('./remap.size.ts');
  let files: string[] = [];
  vi.doMock('../commands/push/gitleaks.ts', () => ({
    scanStagedTree: (dir: string) => {
      const found = listFiles(dir).map((rel) => rel.replaceAll(sep, '/'));
      // The preview tree has a repo of its own, with what is synced already.
      files = found.filter((rel) => !rel.startsWith('.git/'));
      return [];
    },
  }));
  w.rebase();
  (await import('../commands/push/preview.ts')).previewPushLeaks(map);
  return files.sort();
};

const SHARED: Files = {
  'shared/commands/c.md': 'shared\n',
  'shared/tool/t.md': 'shared\n',
  'shared/settings.base.json': '{"model":"base"}\n',
};

beforeEach(() => {
  setUpSynced();
  w.upstream(SHARED);
  mapTo(w.home);
  mine({ 'agents/x.md': '1\n', 'skills/one/SKILL.md': '1\n', 'skills/two/SKILL.md': '1\n' });
});
afterEach(() => {
  stubPlatform(realPlatform);
  vi.doUnmock('../commands/push/gitleaks.ts');
  vi.doUnmock('node:fs');
  tearDownSynced();
});

// Only the platform value is faked, so where links need rights only the copies are tested.
const platforms =
  realPlatform === 'win32' ? ['win32' as const] : ['linux' as const, 'win32' as const];

/** What a push puts into the copy of shared folders: only native Windows has them as folders. */
const sharedCopy = (platform: string): Record<string, string> =>
  platform === 'win32' ? { 'commands/c.md': 'shared', 'tool/t.md': 'shared' } : {};

describe('a pull when a project is the home folder', () => {
  it.each(platforms)('keeps what nomad put into ~/.claude by itself, on %s', async (platform) => {
    stubPlatform(platform);
    await push();
    w.upstream(under(COPY, { 'agents/y.md': '1\n', 'agents/x.md': '2\n' }));
    for (let i = 0; i < 2; i++) {
      await pull();
      for (const name of ['commands/c.md', 'tool/t.md']) {
        expect(readFileSync(claude(name), 'utf8')).toBe('shared\n');
      }
      expect(JSON.parse(readFileSync(claude('settings.json'), 'utf8'))).toEqual({ model: 'base' });
      // The rest of the folder is only in this copy, and still syncs.
      expect(readFileSync(claude('agents/x.md'), 'utf8')).toBe('2\n');
      expect(isThere(claude('agents/y.md'))).toBe(true);
    }
  });

  it('takes nothing nomad syncs by itself from the copy, and does not warn about it', async () => {
    await pull();
    await push();
    w.upstream(
      under(COPY, {
        'settings.json': '{"model":"other"}\n',
        'skills/one/SKILL.md': 'other\n',
        'skills/stray/SKILL.md': 'other\n',
        tool: null,
      }),
    );
    w.upstream(under(COPY, { 'tool/t.md': 'other\n' }));
    mine({ 'skills/new/SKILL.md': 'never sent\n', tool: null });
    mine({ 'tool/t.md': 'shared\n' });
    expect(await pull()).not.toMatch(/differs|removed|kept/);
    expect(readFileSync(claude('settings.json'), 'utf8')).toContain('base');
    expect(readFileSync(claude('skills/one/SKILL.md'), 'utf8')).toBe('1\n');
    expect(isThere(claude('skills/stray'))).toBe(false);
    expect(isThere(claude('skills/new/SKILL.md'))).toBe(true);
  });

  it.skipIf(realPlatform === 'win32')('names your versions of files a link replaces', async () => {
    w.upstream({ 'shared/tool/same.md': '1\n' });
    mine({ 'tool/t.md': 'mine\n', 'tool/new.md': 'new\n', 'tool/same.md': '1\n' });
    const files = [claude('tool/new.md'), claude('tool/t.md')].join(', ');
    const saved = join(w.home, '.cache/claude-nomad/backup', `pull-${runs}`, 'tool');
    const text = await pull();
    expect(text).toContain(`${claude('tool')} is shared now`);
    expect(text).toContain(`2 files that the synced version lacks or has differently: ${files}. `);
    expect(text).toContain(`Copies are in ${saved}. `);
    expect(readFileSync(join(saved, 't.md'), 'utf8')).toBe('mine\n');
    rmSync(claude('tool'));
    mine({ 'tool/same.md': '1\n' });
    expect(await pull()).not.toContain('is shared now');
  });

  it('keeps the shared names when an older version deletes them from the copy', async () => {
    await pull();
    await push();
    w.upstream(under(COPY, { commands: null, tool: null, 'settings.json': null }));
    await pull();
    for (const name of ['commands/c.md', 'tool/t.md', 'settings.json']) {
      expect(isThere(claude(name))).toBe(true);
    }
  });

  it('says nothing of a .gitignore the copy lacks', async () => {
    mine({ 'skills/one/.gitignore': 'private.md\n', 'skills/one/private.md': 'p\n' });
    await push();
    w.upstream(under(COPY, { 'skills/one/.gitignore': null }));
    expect(await pull()).not.toContain('.gitignore');
    expect(isThere(claude('skills/one/private.md'))).toBe(true);
  });

  it('removes a skill another machine deleted, also when a push took the deletion in', async () => {
    await push();
    w.upstream({ 'shared/skills/two/SKILL.md': null });
    await push();
    await pull();
    expect(isThere(claude('skills/two/SKILL.md'))).toBe(false);
    expect(isThere(claude('skills/one/SKILL.md'))).toBe(true);
  });

  it('still syncs a shared name the sync repo does not have', async () => {
    mine({ 'rules/r.md': '1\n' });
    await push();
    w.upstream(under(COPY, { 'rules/r.md': '2\n' }));
    await pull();
    expect(readFileSync(claude('rules/r.md'), 'utf8')).toBe('2\n');
  });

  it.skipIf(realPlatform === 'win32')('leaves a ~/.claude that is a link alone', async () => {
    await push();
    renameSync(claude(), join(tmp, 'dot'));
    symlinkSync(join(tmp, 'dot'), claude());
    applyFiles(join(tmp, 'dot'), { '.credentials.json': 'login\n' });
    expect(await pull()).toContain(`${claude()} is a link, so pull copies nothing from ${COPY}`);
    expect(lstatSync(claude()).isSymbolicLink()).toBe(true);
    expect(isThere(claude('.credentials.json'))).toBe(true);
    expect(isThere(claude('skills/one/SKILL.md'))).toBe(true);
  });
});

describe('a push when a project is the home folder', () => {
  it.skipIf(realPlatform === 'win32').each([
    ['only of another folder', false],
    ['not of ~/.claude, which it leaves a link', true],
  ])('says that a pull makes a real folder, %s', async (_name, isHome) => {
    if (!isHome) mapTo(w.proj);
    await push();
    w.upstream(under(COPY, { 'agents/x.md': '1\n' }));
    w.rebase();
    const link = join(isHome ? w.home : w.proj, '.claude');
    rmSync(link, { recursive: true, force: true });
    symlinkSync(join(w.repo, COPY), link);
    log.length = 0;
    await push(true);
    const text = log.join('\n');
    expect(text).toContain(`${link} is a link to the sync repo's own copy`);
    expect(text.includes('turns it into a real folder')).toBe(!isHome);
  });

  it.each(['removed', 'emptied'])(
    'keeps both copies of the skills once they are %s here',
    async (how) => {
      await push();
      rmSync(claude('skills'), { recursive: true });
      if (how === 'emptied') mkdirSync(claude('skills'));
      const { emptied } = await push();
      expect(emptied.map((e) => e.repo)).toEqual(how === 'emptied' ? ['shared/skills'] : []);
      for (const folder of [`${COPY}/skills`, 'shared/skills']) {
        expect(Object.keys(w.inOrigin(folder))).toEqual(['one/SKILL.md', 'two/SKILL.md']);
      }
      expect(await pull()).not.toContain('removed');
      expect(isThere(claude('skills/one/SKILL.md'))).toBe(true);
    },
  );

  it.each(platforms)('makes the copy follow what is sent and deleted, on %s', async (platform) => {
    stubPlatform(platform);
    await push();
    mine({
      'agents/x.md': null,
      'agents/y.md': '1\n',
      'skills/one/SKILL.md': '2\n',
      'skills/one/__pycache__/x.pyc': 'cache\n',
      'skills/new/SKILL.md': '1\n',
      'skills/two': null,
    });
    await push();
    expect(copyInOrigin()).toEqual({
      ...sharedCopy(platform),
      'agents/y.md': '1',
      'skills/new/SKILL.md': '1',
      'skills/one/SKILL.md': '2',
      'skills/one/__pycache__/x.pyc': 'cache',
    });
    expect(Object.keys(w.inOrigin('shared/skills'))).not.toContain('two/SKILL.md');
  });

  it('puts back a changed skill that is gone from the copy only, without a word', async () => {
    await push();
    w.upstream(under(COPY, { 'skills/two/SKILL.md': null }));
    mine({ 'skills/two/SKILL.md': '2\n' });
    expect((await push()).resent).toEqual([]);
    expect(copyInOrigin()['skills/two/SKILL.md']).toBe('2');
  });

  it.each(platforms)(
    'leaves what another machine changed or has in the way, without a word, on %s',
    async (platform) => {
      stubPlatform(platform);
      await push();
      w.upstream(
        under(COPY, {
          'skills/one/SKILL.md': 'other\n',
          'skills/two': null,
          'commands/own.md': '1\n',
          'tool/t.md': 'other\n',
        }),
      );
      w.upstream(under(COPY, { 'skills/two': 'a file\n' }));
      mine({
        'skills/one/SKILL.md': '2\n',
        'skills/two/SKILL.md': '2\n',
        'tool/t.md': '2\n',
        commands: 'a file\n',
      });
      const isWindows = platform === 'win32';
      expect(await staged()).toEqual([
        // Windows made this copy with the first push, and sends its own shared files.
        ...(isWindows ? ['shared/commands'] : [`${COPY}/commands/c.md`]),
        'shared/skills/one/SKILL.md',
        'shared/skills/two/SKILL.md',
        ...(isWindows ? ['shared/tool/t.md'] : []),
      ]);
      const { replaced, left, kept, unsent } = await push();
      expect([replaced, left, kept, unsent]).toEqual([[], 0, 0, []]);
      expect(copyInOrigin()).toEqual({
        'agents/x.md': '1',
        'commands/c.md': 'shared',
        'commands/own.md': '1',
        'skills/one/SKILL.md': 'other',
        'skills/two': 'a file',
        'tool/t.md': 'other',
      });
      expect(w.inOrigin('shared/skills')).toEqual({ 'one/SKILL.md': '2', 'two/SKILL.md': '2' });
    },
  );

  it.each(platforms)(
    'keeps the copy when all files are gone here and in its folder, on %s',
    async (platform) => {
      stubPlatform(platform);
      await push();
      rmSync(claude(), { recursive: true });
      mkdirSync(claude());
      rmSync(join(w.repo, COPY), { recursive: true });
      const { emptied } = await push();
      expect(emptied).toEqual([]);
      expect(copyInOrigin()).toEqual({
        ...sharedCopy(platform),
        'skills/one/SKILL.md': '1',
        'skills/two/SKILL.md': '1',
      });
    },
  );

  it('counts only its own files when all of them are gone here', async () => {
    await push();
    rmSync(claude(), { recursive: true });
    mkdirSync(claude());
    const { emptied } = await push(true);
    expect(emptied).toEqual([{ local: claude(), repo: COPY, count: 1 }]);
  });

  it.each(platforms)(
    'makes the copy follow what changed only in shared, on %s',
    async (platform) => {
      stubPlatform(platform);
      await push();
      w.upstream(
        under(COPY, { 'tool/t.md': 'shared\n', 'tool/old.md': 'old\n', 'tool/b.md': 'b\n' }),
      );
      w.upstream({ 'shared/tool/old.md': 'old\n' });
      w.upstream({
        'shared/skills/one/SKILL.md': '2\n',
        'shared/skills/two/SKILL.md': null,
        'shared/tool/old.md': null,
        'shared/tool/t.md': '2\n',
        'shared/tool/deep/new.md': 'new\n',
        'shared/tool/plans/p.md': 'never synced in a .claude\n',
      });
      const ts = `push-${runs}`;
      await push();
      expect(copyInOrigin()).toEqual({
        ...sharedCopy(platform),
        'agents/x.md': '1',
        'skills/one/SKILL.md': '2',
        // Never in shared/tool: from a machine where the project is an ordinary folder.
        'tool/b.md': 'b',
        'tool/deep/new.md': 'new',
        'tool/t.md': '2',
      });
      const saved = join(w.home, '.cache/claude-nomad/backup', ts, 'repo', COPY);
      expect(readFileSync(join(saved, 'tool/t.md'), 'utf8')).toBe('shared\n');
      expect(readFileSync(join(saved, 'tool/old.md'), 'utf8')).toBe('old\n');
    },
  );

  it('makes a copy of what is only in shared, saving what it replaces', async () => {
    w.upstream(under(COPY, { 'tool/t.md': 'shared\n' }));
    w.upstream({ 'shared/tool/t.md': '2\n', 'shared/skills/x/SKILL.md': '1\n' });
    rmSync(claude(), { recursive: true });
    const saved = join(w.home, '.cache/claude-nomad/backup', `push-${runs}`, 'repo', COPY);
    stubPlatform('win32');
    await push();
    expect(copyInOrigin()).toEqual({
      'commands/c.md': 'shared',
      'skills/x/SKILL.md': '1',
      'tool/t.md': '2',
    });
    expect(readFileSync(join(saved, 'tool/t.md'), 'utf8')).toBe('shared\n');
  });

  it.skipIf(realPlatform === 'win32')(
    'makes a folder of skills, but none for a shared folder that is a link here',
    async () => {
      w.upstream({ 'shared/skills/x/SKILL.md': '1\n' });
      rmSync(claude(), { recursive: true });
      await push();
      expect(copyInOrigin()).toEqual({ 'skills/x/SKILL.md': '1' });
    },
  );

  describe('a folder adopted after the extra synced it', () => {
    beforeEach(async () => {
      mine({ 'rules/a.md': '1\n', 'rules/b.md': '1\n', 'rules/c.md': '1\n' });
      await push();
    });
    /** What `nomad adopt` does on every platform: the files move into `shared/`. */
    const adopt = (files: Files): void => {
      applyFiles(join(w.repo, 'shared/rules'), files);
      mine({ rules: null });
    };
    const rulesInCopy = (): Record<string, string> => w.inOrigin(`${COPY}/rules`);

    it('follows what changed before the first push, but not what another machine changed', async () => {
      w.upstream(under(COPY, { 'rules/c.md': 'other\n' }));
      adopt({ 'a.md': '2\n', 'c.md': '1\n' });
      await push();
      expect(rulesInCopy()).toEqual({ 'a.md': '2', 'c.md': 'other' });
    });

    it('does so in place of what nomad init put there', async () => {
      w.upstream({ 'shared/rules/.gitkeep': '' });
      w.rebase();
      adopt({ '.gitkeep': null, 'a.md': '2\n' });
      await push();
      expect(rulesInCopy()).toEqual({ 'a.md': '2' });
    });

    it('keeps the files in the copy without a record, or one that says they differed here', async () => {
      const files = { 'a.md': '1', 'b.md': '1', 'c.md': '1' };
      const saved = readFileSync(recordPath(), 'utf8');
      const mark = (_: string, value: unknown): unknown =>
        value !== null && typeof value === 'object' && 'hash' in value
          ? { ...value, mine: 'x' }
          : value;
      for (const text of ['{', JSON.stringify(JSON.parse(saved, mark))]) {
        writeFileSync(recordPath(), text);
        adopt({ 'a.md': '2\n' });
        const { readSynced } = await import('./synced-state.ts');
        const { updateHomeCopies } = await import('../commands/push/home-copy.ts');
        updateHomeCopies(map, readSynced(w.repo), `push-${runs++}`);
        for (const [file, content] of Object.entries(files)) {
          expect(readFileSync(join(w.repo, COPY, 'rules', file), 'utf8')).toBe(`${content}\n`);
        }
      }
    });

    it.each<Files>([{ '.gitkeep': '' }, { '.gitkeep': 'a note\n' }, { 'other.md': '1\n' }])(
      'keeps them when others share %j there and this machine never adopted',
      async (theirs) => {
        w.upstream(under('shared/rules', theirs));
        await push();
        expect(rulesInCopy()).toMatchObject({ 'a.md': '1', 'b.md': '1', 'c.md': '1' });
        rmSync(join(w.repo, 'shared/rules'), { recursive: true });
        await push();
        expect(rulesInCopy()).toMatchObject({ 'a.md': '1', 'b.md': '1', 'c.md': '1' });
      },
    );
  });

  it('sends your own CLAUDE.md and rules, not what nomad init put into shared', async () => {
    const starter = '<!-- claude-nomad shared CLAUDE.md; x -->\n';
    w.upstream({ 'shared/CLAUDE.md': starter, 'shared/rules/.gitkeep': '' });
    mine({ 'CLAUDE.md': '1\n', 'rules/a.md': '1\n' });
    await push();
    expect(copyInOrigin()).toMatchObject({ 'CLAUDE.md': '1', 'rules/a.md': '1' });
    expect(Object.keys(copyInOrigin())).not.toContain('rules/.gitkeep');
  });

  it.each([
    ['takes the place of', '<!-- claude-nomad shared CLAUDE.md; x -->\n', '2'],
    ['is not', '# Theirs\n', '1'],
  ])(
    'follows an adopted CLAUDE.md that %s the one from nomad init',
    async (_, theirs, expected) => {
      mine({ 'CLAUDE.md': '1\n' });
      await push();
      w.upstream({ 'shared/CLAUDE.md': theirs });
      w.rebase();
      mine({ 'CLAUDE.md': null });
      applyFiles(join(w.repo, 'shared'), { 'CLAUDE.md': '2\n' });
      await push();
      expect(copyInOrigin()['CLAUDE.md']).toBe(expected);
    },
  );

  it.skipIf(realPlatform === 'win32')('does not follow a link out of shared', async () => {
    await push();
    applyFiles(join(tmp, 'outside'), { 'SKILL.md': 'draft\n' });
    rmSync(claude('skills/one'), { recursive: true });
    symlinkSync(join(tmp, 'outside'), claude('skills/one'));
    await push();
    expect(copyInOrigin()).toEqual({
      'agents/x.md': '1',
      'skills/one': join(tmp, 'outside'),
      'skills/two/SKILL.md': '1',
    });
  });

  it.skipIf(realPlatform === 'win32')('works in a sync repo reached through a link', async () => {
    await push();
    renameSync(w.repo, join(tmp, 'real-repo'));
    symlinkSync(join(tmp, 'real-repo'), w.repo);
    mine({ 'skills/one/SKILL.md': '2\n' });
    await push();
    expect(copyInOrigin()['skills/one/SKILL.md']).toBe('2');
  });

  it('follows a shared file', async () => {
    w.upstream({ 'shared/CLAUDE.md': '1\n', ...under(COPY, { 'CLAUDE.md': '1\n' }) });
    w.upstream({ 'shared/CLAUDE.md': '2\n' });
    await push();
    expect(copyInOrigin()['CLAUDE.md']).toBe('2');
  });

  it('follows a folder that became a file', async () => {
    await push();
    w.upstream({ 'shared/skills/two/SKILL.md': null });
    w.upstream({ 'shared/skills/two': 'a file\n' });
    await push();
    expect(copyInOrigin()['skills/two']).toBe('a file');
  });

  it('empties the copy of a name whose shared folder is deleted', async () => {
    w.upstream(under(COPY, { 'tool/t.md': 'shared\n' }));
    await push();
    rmSync(join(w.repo, 'shared/tool'), { recursive: true });
    await push();
    expect(Object.keys(copyInOrigin())).not.toContain('tool/t.md');
  });

  it('puts no file into the copy that push keeps out of shared', async () => {
    w.upstream(under(COPY, { 'tool/t.md': 'shared\n' }));
    w.rebase();
    applyFiles(join(w.repo, 'shared/tool'), {
      '.gitignore': 'ignored.md\n',
      'ignored.md': 'i\n',
      'held.md': 'h\n',
      'sent.md': 's\n',
    });
    applyFiles(join(w.repo, '.git/info'), { 'nomad-private': 'shared/tool/held.md\n' });
    await push();
    const inCopy = Object.keys(copyInOrigin()).filter((path) => path.startsWith('tool/'));
    expect(inCopy).toEqual(['tool/.gitignore', 'tool/sent.md', 'tool/t.md']);
  });

  it('keeps a skill of gsd in the copy, which has no other', async () => {
    mine({ 'skills/gsd-x/SKILL.md': '1\n' });
    await push();
    await push();
    expect(copyInOrigin()['skills/gsd-x/SKILL.md']).toBe('1');
    expect(Object.keys(w.inOrigin('shared/skills'))).not.toContain('gsd-x/SKILL.md');
  });

  it.skipIf(realPlatform === 'win32')('leaves a link in the copy alone', async () => {
    await pull();
    await push();
    const link = gitOut(['rev-parse', `main:${COPY}/commands`], w.origin);
    w.upstream({ 'shared/commands/c.md': '2\n' });
    await push();
    expect(gitOut(['rev-parse', `main:${COPY}/commands`], w.origin)).toBe(link);
  });

  it('writes no copy for an ordinary project or without extras', async () => {
    mapTo(w.proj);
    await push();
    expect(copyInOrigin()).toEqual({});
    map = { projects: {} };
    w.upstream({ 'path-map.json': JSON.stringify(map) });
    await push();
    const { updateHomeCopies } = await import('../commands/push/home-copy.ts');
    const { readSynced } = await import('./synced-state.ts');
    updateHomeCopies(null, readSynced(w.repo), 'ts');
    expect(copyInOrigin()).toEqual({});
  });

  it('scans in a dry run what push would then commit, on native Windows', async () => {
    stubPlatform('win32');
    w.upstream({ 'shared/CLAUDE.md': '1\n', 'shared/rules/r.md': '1\n' });
    await pull();
    await push();
    w.upstream({
      ...under(COPY, { 'tool/t.md': '2\n', 'skills/one/SKILL.md': '2\n' }),
      'shared/tool/t.md': '2\n',
      'shared/skills/one/SKILL.md': '2\n',
      'shared/skills/new/SKILL.md': '1\n',
    });
    mine({
      'CLAUDE.md': '2\n',
      'commands/c.md': null,
      'rules/r.md': null,
      'skills/one/SKILL.md': '3\n',
      'tool/t.md': '3\n',
      'tool/new.md': '1\n',
    });
    const files = await staged();
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
    const before = gitOut(['rev-parse', 'HEAD'], w.repo);
    (await import('./links.mirror.ts')).syncSharedLinksPush(map, `shared-${runs}`);
    await push();
    const args = ['diff', '--name-only', '--no-renames', '--diff-filter=AM', before, 'HEAD'];
    expect(files).toEqual(gitOut(args, w.repo).split('\n').sort());
    expect(files).toContain('shared/tool/t.md');
    expect(files).toContain(`${COPY}/tool/t.md`);
    expect(files).toContain(`${COPY}/skills/new/SKILL.md`);
  });

  it.skipIf(realPlatform === 'win32')(
    'does not scan files of a shared folder that push leaves out',
    async () => {
      await push();
      mine({ 'commands/own.md': '1\n' });
      expect(await staged()).toEqual([`${COPY}/commands/c.md`]);
      await push();
      const inCopy = Object.keys(copyInOrigin()).filter((path) => path.startsWith('commands/'));
      expect(inCopy).toEqual(['commands/c.md']);
    },
  );

  it('sends nothing that a lost .gitignore hid', async () => {
    const files = { 'my-statusline.cjs': '1\n', 'agents/q.md': '1\n' };
    mine({ '.gitignore': 'my-statusline.cjs\nq.md\n' });
    await push();
    mine({ '.gitignore': null, ...files });
    w.upstream({ [`${COPY}/.gitignore`]: null });
    const synced = await push();
    expect(Object.keys(copyInOrigin()).filter((path) => path in files)).toEqual([]);
    expect(synced.freed.map(({ abs }) => abs).sort()).toEqual([
      claude('agents', 'q.md'),
      claude('my-statusline.cjs'),
    ]);
  });

  it('does not blame another machine for a name nomad syncs by itself', async () => {
    await push();
    w.upstream({ [`${COPY}/.gitignore`]: 'q.md\n' });
    mine({ 'skills/one/q.md': '1\n', 'agents/q.md': '1\n' });
    expect((await push()).hidden).toEqual([`${COPY}/agents/q.md`]);
  });

  it('sends nothing private in a skill', async () => {
    mine({ 'skills/one/.gitignore': 'private.md\n', 'skills/one/private.md': 'p\n' });
    await push();
    expect(Object.keys(copyInOrigin())).not.toContain('skills/one/private.md');
  });
});

it('knows files of a folder another machine shared as old ones the extra brought', async () => {
  mine({ 'rules/a.md': '1\n', 'rules/b.md': '1\n' });
  await push();
  w.upstream({
    'shared/rules/a.md': '2\n',
    [`${COPY}/rules/a.md`]: '2\n',
    ...under('shared/extras/q/.claude', { 'agents/x.md': '2\n' }),
  });
  w.rebase();
  const { planFiles } = await import('./synced-files.ts');
  const { sharedNameRoot } = await import('./links.mirror.ts');
  const { claudeExtraRoot } = await import('./extras/core.ts');
  const synced = (await import('./synced-state.ts')).readSynced(w.repo);
  // Another machine may never have had b.md, so it is sent.
  expect(planFiles(sharedNameRoot('rules'), synced)).toMatchObject({
    left: ['a.md'],
    copy: ['b.md'],
    replaced: [],
  });
  // Another project over the same folder has a record of its own.
  const other = planFiles(claudeExtraRoot('q', w.home, { projects: {} }), synced);
  expect(other.replaced).toEqual([join('agents', 'x.md')]);
});

it.each([
  ['still has the version sent from here', false],
  ['is gone', true],
])('sends a file here over an older shared one when the extra %s', async (_name, isGone) => {
  mine({ 'rules/a.md': 'newer\n' });
  await push();
  w.upstream({ 'shared/rules/a.md': 'older\n' });
  if (isGone) w.upstream({ [`${COPY}/rules/a.md`]: null });
  w.rebase();
  const { planFiles } = await import('./synced-files.ts');
  const { sharedNameRoot } = await import('./links.mirror.ts');
  const synced = (await import('./synced-state.ts')).readSynced(w.repo);
  expect(planFiles(sharedNameRoot('rules'), synced)).toMatchObject({
    left: [],
    replaced: ['a.md'],
  });
});

it.skipIf(realPlatform === 'win32')(
  'knows such files when the project path spells the home folder differently',
  async () => {
    const link = join(tmp, 'home-link');
    symlinkSync(w.home, link);
    mapTo(link);
    mine({ 'rules/a.md': '1\n' });
    await push();
    w.upstream({ 'shared/rules/a.md': '2\n', [`${COPY}/rules/a.md`]: '2\n' });
    w.rebase();
    const { planFiles } = await import('./synced-files.ts');
    const { sharedNameRoot } = await import('./links.mirror.ts');
    const synced = (await import('./synced-state.ts')).readSynced(w.repo);
    expect(planFiles(sharedNameRoot('rules'), synced)).toMatchObject({
      left: ['a.md'],
      replaced: [],
    });
  },
);

it('does not send the temporary settings.json that a stopped pull left', async () => {
  mine({
    'settings.json.tmp.123': '{}\n',
    'settings.json.tmp.x': 'x\n',
    'a/settings.json.tmp.1': 'x\n',
  });
  const { planFiles } = await import('./synced-files.ts');
  const { claudeExtraRoot } = await import('./extras/core.ts');
  const synced = (await import('./synced-state.ts')).readSynced(w.repo);
  const sent = (root: string): string[] =>
    planFiles(claudeExtraRoot('p', root, map), synced)
      .copy.filter((rel) => rel.includes('.tmp.'))
      .sort();
  expect(sent(w.home)).toEqual([join('a', 'settings.json.tmp.1'), 'settings.json.tmp.x']);
  applyFiles(join(tmp, 'other'), { '.claude/settings.json.tmp.123': '{}\n' });
  expect(sent(join(tmp, 'other'))).toEqual(['settings.json.tmp.123']);
});

describe('which folder is ~/.claude', () => {
  /** Whether `skills` in the `.claude` of a project at `root` is left to nomad's own sync. */
  const isOwned = async (root: string, name = 'skills'): Promise<boolean> =>
    (await import('./extras/core.ts')).claudeExtraRoot('p', root, map).isOwned(join(name, 'x'));

  it('is found through another spelling of the home folder, also before it is there', async () => {
    expect(await isOwned(`${w.home}/`)).toBe(true);
    rmSync(claude(), { recursive: true });
    expect(await isOwned(w.home)).toBe(true);
  });

  it('is found by its real path on a drive that numbers no files', async () => {
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const fs = await importOriginal<typeof nodeFs>();
      const statSync = (path: string, opts: nodeFs.StatSyncOptions): unknown => {
        const st = fs.statSync(path, opts);
        return st && Object.assign(st, { ino: 0n });
      };
      return { ...fs, statSync };
    });
    applyFiles(w.proj, { '.claude/a.md': '1\n' });
    expect(await isOwned(w.home)).toBe(true);
    expect(await isOwned(w.proj)).toBe(false);
  });

  it('has the names nomad syncs there, in any case', async () => {
    for (const name of ['SKILLS', 'settings.json', 'Commands', 'tool']) {
      expect(await isOwned(w.home, name)).toBe(true);
    }
    for (const name of ['agents', 'rules']) expect(await isOwned(w.home, name)).toBe(false);
  });

  it('is not the .claude of another project, which syncs as before', async () => {
    expect(await isOwned(join(tmp, 'nowhere'))).toBe(false);
    mapTo(w.proj);
    applyFiles(w.proj, { '.claude/skills/s/SKILL.md': '1\n', '.claude/commands/c.md': '1\n' });
    await push();
    w.upstream(under(COPY, { 'commands/c.md': null, 'skills/s/SKILL.md': '2\n' }));
    await pull();
    expect(existsSync(join(w.proj, '.claude/commands'))).toBe(false);
    expect(readFileSync(join(w.proj, '.claude/skills/s/SKILL.md'), 'utf8')).toBe('2\n');
    rmSync(join(w.proj, '.claude/skills'), { recursive: true });
    applyFiles(w.proj, { '.claude/agents/a.md': '1\n' });
    await push();
    expect(copyInOrigin()).toEqual({ 'agents/a.md': '1' });
  });

  it.skipIf(realPlatform === 'win32')('is the real folder behind links', async () => {
    symlinkSync(w.home, join(tmp, 'alias'));
    expect(await isOwned(join(tmp, 'alias'))).toBe(true);
    // A project's link to it is only a link.
    symlinkSync(claude(), join(w.proj, '.claude'));
    expect(await isOwned(w.proj)).toBe(false);
    mapTo(w.proj);
    w.upstream(under(COPY, { 'agents/a.md': '1\n' }));
    await pull();
    expect(lstatSync(join(w.proj, '.claude')).isDirectory()).toBe(true);
    expect(isThere(claude('skills/one/SKILL.md'))).toBe(true);
    rmSync(join(w.proj, '.claude'), { recursive: true });
    renameSync(claude(), join(w.proj, '.claude'));
    symlinkSync(join(w.proj, '.claude'), claude());
    expect(await isOwned(w.proj)).toBe(true);
  });
});
