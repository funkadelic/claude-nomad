import { execFileSync } from 'node:child_process';
import type * as nodeFs from 'node:fs';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MirrorPreviewEvent } from './links.mirror.ts';
import type { SyncedState } from './synced-state.ts';
import type { PathMap } from '../core/config.ts';
import { g, gitOut } from '../test-support/git.ts';
import { stubPlatform } from '../test-support/platform.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

// Native Windows copies shared names instead of linking them. `process.platform` is stubbed here,
// so this proves the rules, not the file system behavior of a real Windows machine.
const realPlatform = process.platform;
const MAP: PathMap = { projects: {} };
let tmp: string;
let w: SyncedWorld;
let out: string[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-mirror-stale-'));
  w = makeSyncedWorld(tmp);
  vi.stubEnv('USERPROFILE', w.home);
  w.upstream({ 'shared/CLAUDE.md': '1\n', 'shared/commands/a.md': '1\n' });
  w.upstream({ 'shared/commands/b.md': '1\n' });
  w.rebase();
  applyFiles(claude(), { 'CLAUDE.md': '1\n', 'commands/a.md': '1\n', 'commands/b.md': '1\n' });
  stubPlatform('win32');
  out = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void out.push(m));
  }
});

afterEach(() => {
  stubPlatform(realPlatform);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const claude = (): string => join(w.home, '.claude');
const inRepo = (name: string): string => join(w.repo, 'shared', name);
const record = async (): Promise<boolean> => (await import('./synced-record.ts')).recordSynced(MAP);
const state = async (): Promise<SyncedState> =>
  (await import('./synced-state.ts')).readSynced(w.repo);
const push = async (dryRun = false): Promise<SyncedState> => {
  const synced = await state();
  const { syncSharedLinksPush } = await import('./links.mirror.ts');
  syncSharedLinksPush(MAP, 'ts', { synced, dryRun, onPreview: () => undefined });
  return synced;
};
/** Run the pre-pull mirror; returns the names it captured. */
const mirror = async (dryRun = false): Promise<string[]> => {
  const events: MirrorPreviewEvent[] = [];
  const { stageLocalSharedEdits } = await import('./links.mirror.ts');
  stageLocalSharedEdits(MAP, 'ts', { dryRun, onPreview: (e) => events.push(e) });
  return events.map((e) => e.name);
};

// Only the platform is faked, so links work where the test runs on POSIX.
it.skipIf(realPlatform === 'win32')(
  'a pull takes over edits next to a link it leaves out',
  async () => {
    await record();
    applyFiles(claude(), { 'commands/a.md': null, 'commands/b.md': '2\n' });
    symlinkSync('b.md', join(claude(), 'commands/a.md'));
    await mirror();
    expect(lstatSync(inRepo('commands/a.md')).isFile()).toBe(true);
    expect(readFileSync(inRepo('commands/b.md'), 'utf8')).toBe('2\n');
    const said = out.join('\n');
    expect(said).toContain('This pull puts that version here, after a backup');
    expect(said).not.toContain('push does not send');
  },
);

describe('push of a native Windows shared name', () => {
  it.each(['CLAUDE.md', 'commands/a.md'])('%s: keeps what another machine changed', async (f) => {
    await record();
    w.upstream({ [`shared/${f}`]: 'theirs\n' });
    w.rebase();
    expect((await push()).left).toBe(1);
    expect(readFileSync(inRepo(f), 'utf8')).toBe('theirs\n');
  });

  it.each(['CLAUDE.md', 'commands/a.md'])(
    '%s: sends an edit, and names it if both changed',
    async (f) => {
      await record();
      applyFiles(claude(), { [f]: 'mine\n' });
      expect((await push()).replaced).toEqual([]);
      expect(readFileSync(inRepo(f), 'utf8')).toBe('mine\n');
      g(['checkout', '-q', '--', '.'], w.repo);
      w.upstream({ [`shared/${f}`]: 'theirs\n' });
      w.rebase();
      expect((await push()).replaced).toEqual([`shared/${f}`]);
      expect(readFileSync(inRepo(f), 'utf8')).toBe('mine\n');
    },
  );

  it('keeps a file another machine added, and sends a deletion made here', async () => {
    await record();
    w.upstream({ 'shared/commands/new.md': 'new\n' });
    w.rebase();
    applyFiles(claude(), { 'commands/a.md': null });
    await push();
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('D shared/commands/a.md');
  });

  it('puts back a file the deletion pass removed while another machine changed it', async () => {
    await record();
    applyFiles(claude(), { 'commands/a.md': null });
    w.upstream({ 'shared/commands/a.md': 'theirs\n' });
    w.rebase();
    rmSync(inRepo('commands/a.md'));
    await push();
    expect(readFileSync(inRepo('commands/a.md'), 'utf8')).toBe('theirs\n');
  });

  it('writes nothing in a dry run, with the same counts', async () => {
    await record();
    applyFiles(claude(), { 'commands/a.md': 'mine\n', 'commands/b.md': 'mine\n' });
    w.upstream({ 'shared/commands/a.md': 'theirs\n', 'shared/CLAUDE.md': 'theirs\n' });
    w.rebase();
    const dry = await push(true);
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
    expect([dry.left, dry.replaced]).toEqual([1, ['shared/commands/a.md']]);
    const real = await push();
    expect([real.left, real.replaced]).toEqual([dry.left, dry.replaced]);
    expect(out).toEqual([]);
  });

  it('stops when git cannot say what the other machines have', async () => {
    g(['branch', '--unset-upstream'], w.repo);
    const { syncSharedLinksPush } = await import('./links.mirror.ts');
    expect(() => syncSharedLinksPush(MAP, 'ts')).toThrow(
      'could not read what the other machines synced',
    );
  });
});

describe('a pull on native Windows', () => {
  const pull = async (dryRun = false): Promise<SyncedState> => {
    w.rebase();
    const synced = await state();
    const { applySharedLinks } = await import('./links.ts');
    applySharedLinks('pull', MAP, { synced, dryRun, onPreview: () => undefined });
    return synced;
  };

  beforeEach(async () => {
    const own = { 'commands/.gitignore': 'private.json\n', 'commands/private.json': '1\n' };
    applyFiles(claude(), own);
    w.upstream({ 'shared/commands/.gitignore': 'private.json\n' });
    w.rebase();
    await record();
  });

  it('records the shared names right away, as a later step may fail', async () => {
    w.upstream({ 'shared/CLAUDE.md': '2\n', 'shared/commands/a.md': '2\n' });
    await pull();
    w.upstream({ 'shared/CLAUDE.md': '3\n', 'shared/commands/a.md': '3\n' });
    w.rebase();
    expect((await push()).replaced).toEqual([]);
    expect(readFileSync(inRepo('CLAUDE.md'), 'utf8')).toBe('3\n');
    expect(readFileSync(inRepo('commands/a.md'), 'utf8')).toBe('3\n');
  });

  it.each([false, true])(
    'keeps what an old .gitignore hides, and says so (dry run %s)',
    async (dry) => {
      w.upstream({ 'shared/commands/.gitignore': null, 'shared/commands/a.md': '2\n' });
      const synced = await pull(dry);
      expect(readFileSync(join(claude(), 'commands', 'private.json'), 'utf8')).toBe('1\n');
      expect(existsSync(join(claude(), 'commands', '.gitignore'))).toBe(true);
      expect(readFileSync(join(claude(), 'commands', 'a.md'), 'utf8')).toBe(dry ? '1\n' : '2\n');
      expect([...synced.keptIgnores]).toEqual([[join(claude(), 'commands', '.gitignore'), 1]]);
    },
  );

  it.each([false, true])(
    'does not delete files it lost in a failed copy (record locked at first: %s)',
    async (isLocked) => {
      w.upstream({ 'shared/commands/a.md': '2\n' });
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal: <T>() => Promise<T>) => {
        const actual = await importOriginal<typeof nodeFs>();
        let locks = 0;
        const cpSync: typeof actual.cpSync = (src, dst, opts) => {
          if (dst !== join(claude(), 'commands')) return actual.cpSync(src, dst, opts);
          for (const f of ['b.md', '.gitignore']) actual.rmSync(join(dst, f));
          if (isLocked) locks = 1;
          throw new Error('locked');
        };
        const renameSync: typeof actual.renameSync = (from, to) => {
          if (String(to).includes('synced-files-') && locks-- > 0) throw new Error('record locked');
          actual.renameSync(from, to);
        };
        return { ...actual, cpSync, renameSync };
      });
      try {
        const synced = await pull();
        (await import('./synced-record.ts')).recordSynced(MAP, { ts: 'pull', synced });
      } finally {
        vi.doUnmock('node:fs');
        vi.resetModules();
      }
      expect(out.join('\n')).toContain('commands could not be updated (locked)');
      expect(out.join('\n').includes('record locked')).toBe(isLocked);
      await push();
      // Nothing is deleted, and the private file the lost .gitignore hid is not sent.
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
    },
  );

  it('does not send old files after a first pull that failed halfway', async () => {
    rmSync(join(w.home, '.cache'), { recursive: true });
    w.upstream({ 'shared/commands/a.md': '2\n', 'shared/commands/b.md': '2\n' });
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal: <T>() => Promise<T>) => {
      const actual = await importOriginal<typeof nodeFs>();
      const cpSync: typeof actual.cpSync = (src, dst, opts) => {
        if (dst !== join(claude(), 'commands')) return actual.cpSync(src, dst, opts);
        actual.writeFileSync(join(dst, 'a.md'), '2\n');
        throw new Error('locked');
      };
      return { ...actual, cpSync };
    });
    try {
      const synced = await pull();
      (await import('./synced-record.ts')).recordSynced(MAP, { ts: 'pull', synced });
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
    expect((await push()).undecided).toEqual(['shared/commands/b.md']);
    expect(readFileSync(inRepo('commands/b.md'), 'utf8')).toBe('2\n');
  });

  it.each([false, true])(
    'keeps a file of this machine that the sync repo does not have (first pull stopped: %s)',
    async (isStopped) => {
      rmSync(join(w.home, '.cache'), { recursive: true });
      const { startStep } = await import('./synced-unfinished.ts');
      const { sharedNameRoot } = await import('./links.mirror.ts');
      if (isStopped) startStep(sharedNameRoot('commands'), await state());
      w.upstream({ 'shared/commands/a.md': null });
      w.rebase();
      await mirror();
      const synced = await pull();
      (await import('./synced-record.ts')).recordSynced(MAP, { ts: 'pull', synced });
      expect(readFileSync(join(claude(), 'commands/a.md'), 'utf8')).toBe('1\n');
    },
  );

  it('reads the sync repo itself when no state is passed', async () => {
    w.upstream({ 'shared/commands/.gitignore': null });
    w.rebase();
    const { applySharedLinks } = await import('./links.ts');
    applySharedLinks('pull', MAP);
    expect(existsSync(join(claude(), 'commands', 'private.json'))).toBe(true);
  });
});

it('records shared names on native Windows only', async () => {
  const path = join(w.home, '.cache', 'claude-nomad', 'synced-files-test-host.json');
  await record();
  expect(readFileSync(path, 'utf8')).toContain('shared/commands/a.md');
  stubPlatform('linux');
  await record();
  expect(readFileSync(path, 'utf8')).not.toContain('shared/commands/a.md');
});

it('a pull never removes a shared name, whatever another machine deleted', async () => {
  await record();
  w.upstream({ 'shared/commands/a.md': null });
  w.rebase();
  (await import('./synced-record.ts')).recordSynced(MAP, { ts: 'pull', synced: await state() });
  expect(existsSync(join(claude(), 'commands', 'a.md'))).toBe(true);
});

describe('a shared name with no real copy on this machine', () => {
  const put = {
    missing: (): void => undefined,
    'a link elsewhere': (): void => symlinkSync(tmp, join(claude(), 'commands')),
  };

  beforeEach(async () => {
    await record();
    applyFiles(w.repo, { 'shared/commands/draft.md': 'draft\n', 'shared/commands/a.md': 'x\n' });
    rmSync(join(claude(), 'commands'), { recursive: true });
  });

  it.each(Object.entries(put))(
    '%s: push does not send what a stopped one left',
    async (_n, place) => {
      place();
      await push(true);
      expect(gitOut(['status', '--porcelain'], w.repo)).toContain('draft.md');
      expect(out.join('\n')).toContain('would undo changes to 2 files in shared/commands');
      await push();
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
      expect(readFileSync(inRepo('commands/a.md'), 'utf8')).toBe('1\n');
      expect(readFileSync(inRepo('commands/b.md'), 'utf8')).toBe('1\n');
    },
  );

  it('a link to the synced copy keeps the edits made through it', async () => {
    symlinkSync(inRepo('commands'), join(claude(), 'commands'));
    await push();
    expect(readFileSync(inRepo('commands/a.md'), 'utf8')).toBe('x\n');
  });

  it('the pre-pull mirror leaves the synced copy to the deletion pass', async () => {
    await mirror();
    expect(readFileSync(inRepo('commands/draft.md'), 'utf8')).toBe('draft\n');
    expect(out).toEqual([]);
  });

  it('leaves a synced copy that leads nowhere alone, as with a real local copy', async () => {
    rmSync(inRepo('commands'), { recursive: true });
    symlinkSync('/nowhere', inRepo('commands'));
    await push();
    expect(lstatSync(inRepo('commands')).isSymbolicLink()).toBe(true);
  });

  it('sends a folder filled by hand that the other machines have nothing in', async () => {
    w.upstream({ 'shared/rules/.gitkeep': '' });
    w.rebase();
    applyFiles(w.repo, { 'shared/rules/mine.md': 'mine\n' });
    await push();
    expect(readFileSync(inRepo('rules/mine.md'), 'utf8')).toBe('mine\n');
  });
});

it('push saves and names what was changed by hand in the synced copy', async () => {
  await record();
  applyFiles(w.repo, { 'shared/commands/draft.md': 'draft\n', 'shared/CLAUDE.md': 'draft\n' });
  await push();
  expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  expect(out.join('\n')).toContain('never sent: shared/CLAUDE.md. ');
  expect(out.join('\n')).toContain('never sent: shared/commands/draft.md. ');
  const backups = join(w.home, '.cache', 'claude-nomad', 'backup');
  const copies = readdirSync(backups).map((ts) => join(backups, ts, 'repo', 'shared'));
  for (const file of ['commands/draft.md', 'CLAUDE.md']) {
    expect(copies.map((dir) => readFileSync(join(dir, file), 'utf8'))).toEqual(['draft\n']);
  }
});

it.each([
  ['drops the placeholder nomad init made without a word', '', false],
  ['saves text of the user below that placeholder', '# mine\n', true],
])('push %s', async (_n, text, isSaved) => {
  const init = '<!-- claude-nomad shared CLAUDE.md; edit me -->\n';
  applyFiles(w.repo, { 'shared/CLAUDE.md': init + text, 'shared/commands/.gitkeep': '' });
  for (const dry of [true, false]) {
    out.length = 0;
    await push(dry);
    expect(out.join('\n').includes('never sent: shared/CLAUDE.md. ')).toBe(isSaved);
    expect(out.join('\n')).not.toContain('.gitkeep');
  }
  const backups = join(w.home, '.cache', 'claude-nomad', 'backup');
  expect(existsSync(backups)).toBe(isSaved);
  expect(readFileSync(inRepo('CLAUDE.md'), 'utf8')).toBe(
    readFileSync(join(claude(), 'CLAUDE.md'), 'utf8'),
  );
});

describe('the pre-pull mirror', () => {
  it('copies an edit, but not an unedited file that another machine changed or deleted', async () => {
    applyFiles(claude(), { 'commands/c.md': '1\n' });
    w.upstream({ 'shared/commands/c.md': '1\n' });
    w.rebase();
    await record();
    w.upstream({ 'shared/commands/a.md': 'theirs\n', 'shared/commands/c.md': null });
    w.rebase();
    applyFiles(claude(), { 'commands/b.md': 'mine\n' });
    expect(await mirror()).toEqual(['CLAUDE.md', 'commands']);
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('M shared/commands/b.md');
  });

  it('does not copy a file its old .gitignore keeps private', async () => {
    const files = { 'commands/.gitignore': 'private.json\n', 'commands/private.json': '1\n' };
    applyFiles(claude(), files);
    w.upstream({ 'shared/commands/.gitignore': 'private.json\n' });
    w.rebase();
    await record();
    w.upstream({ 'shared/commands/.gitignore': null });
    w.rebase();
    await mirror();
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  });

  it.skipIf(process.platform === 'win32')(
    'does not take away a link that replaced an unedited file',
    async () => {
      await record();
      w.upstreamEdit((clone) => {
        rmSync(join(clone, 'shared', 'commands', 'a.md'));
        symlinkSync('b.md', join(clone, 'shared', 'commands', 'a.md'));
      });
      w.rebase();
      await mirror();
      expect(lstatSync(inRepo('commands/a.md')).isSymbolicLink()).toBe(true);
    },
  );

  it.each([false, true])(
    'gives no row for a single unedited old file (dry run %s)',
    async (dry) => {
      await record();
      w.upstream({ 'shared/CLAUDE.md': 'theirs\n' });
      w.rebase();
      expect(await mirror(dry)).toEqual(['commands']);
      expect(readFileSync(inRepo('CLAUDE.md'), 'utf8')).toBe('theirs\n');
    },
  );

  it.skipIf(process.platform === 'win32').each([
    [false, 'commands was not captured into shared/ this run: EACCES'],
    [true, 'commands would not be captured into shared/: EACCES'],
  ])('skips a name it cannot read, and goes on (dry run %s)', async (dry, message) => {
    applyFiles(claude(), { 'CLAUDE.md': 'mine\n', 'commands/b.md': 'mine\n' });
    chmodSync(join(claude(), 'commands', 'a.md'), 0o000);
    expect(await mirror(dry)).toEqual(['CLAUDE.md']);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(message);
    expect(readFileSync(inRepo('commands/b.md'), 'utf8')).toBe('1\n');
  });

  it.each([
    [false, 'shared config was not captured into shared/ this run: could not read what'],
    [true, 'shared config would not be captured into shared/: could not read what'],
  ])('skips the whole step when git fails (dry run %s)', async (dry, message) => {
    applyFiles(claude(), { 'CLAUDE.md': 'mine\n' });
    execFileSync('git', ['branch', '--unset-upstream'], { cwd: w.repo });
    expect(await mirror(dry)).toEqual([]);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(message);
    expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
  });
});
