// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, isThere, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';

const SKILLS = 'shared/skills';
const CLAUDE = 'shared/extras/p/.claude';
const HIDES = { 'x/.gitignore': 'a.json\n', 'x/k.md': 'k\n' };

let tmp: string;
let w: SyncedWorld;
let out: string[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'nomad-clean-'));
  w = makeSyncedWorld(tmp);
  out = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void out.push(m));
  }
});

afterEach(() => {
  vi.doUnmock('./synced-ignore.ts');
  vi.doUnmock('node:fs');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const drop = async (): Promise<void> => {
  (await import('./synced-clean.ts')).dropHiddenCopies(w.repo, 'ts');
};
const skills = (rel = '.'): string => join(w.home, '.claude', 'skills', rel);
const inRepo = (rel = '.', folder = SKILLS): string => join(w.repo, folder, rel);
/** What was saved of a file in the sync repo. */
const saved = (rel: string, folder = SKILLS): string | undefined => {
  const path = join(w.home, '.cache', 'claude-nomad', 'backup', 'ts', 'repo', folder, rel);
  return isThere(path) ? readFileSync(path, 'utf8') : undefined;
};

it('removes a copy without a word when this machine has the same file', async () => {
  applyFiles(skills(), { ...HIDES, 'x/a.json': '1\n' });
  applyFiles(inRepo(), { ...HIDES, 'x/a.json': '1\n' });
  await drop();
  expect(isThere(inRepo('x/a.json'))).toBe(false);
  expect(readFileSync(inRepo('x/k.md'), 'utf8')).toBe('k\n');
  expect(readFileSync(skills('x/a.json'), 'utf8')).toBe('1\n');
  expect([saved('x/a.json'), out]).toEqual([undefined, []]);
});

it.each<[string, Record<string, string>]>([
  ['no such file', {}],
  ['another version', { 'x/sub/a.json': 'new\n' }],
  ['another version of the same size', { 'x/sub/a.json': 'OLD\n' }],
  ['a file where the folder was', { 'x/sub': 'a file\n' }],
  ['a folder where the file was', { 'x/sub/a.json/b': 'b\n' }],
])('saves and names a copy when this machine has %s', async (_name, here) => {
  applyFiles(skills(), { ...HIDES, ...here });
  applyFiles(inRepo(), { ...HIDES, 'x/sub/a.json': 'old\n' });
  await drop();
  expect(isThere(inRepo('x/sub'))).toBe(false);
  expect(saved('x/sub/a.json')).toBe('old\n');
  expect(out).toHaveLength(1);
  expect(out[0]).toContain(
    `removed 1 file that a .gitignore hides from the sync repo folder: ${SKILLS}/x/sub/a.json`,
  );
  for (const [rel, text] of Object.entries(here)) {
    expect(readFileSync(skills(rel), 'utf8')).toBe(text);
  }
});

// Windows makes links to files only with extra rights.
const LINKS = process.platform === 'win32' ? [] : ['one linked file'];

it.each(['the skills folder', 'one skill', 'the file', ...LINKS])(
  'never removes the file itself, where %s here leads to it',
  async (what) => {
    applyFiles(inRepo(), { ...HIDES, 'x/a.json': 'only one\n' });
    const [target, link] = {
      'the skills folder': [inRepo(), join(w.home, '.claude', 'skills')],
      'one skill': [inRepo('x'), skills('x')],
      'the file': [inRepo('x/a.json'), skills('x/a.json')],
      'one linked file': [inRepo('x/a.json'), skills('x/a.json')],
    }[what]!;
    mkdirSync(dirname(link), { recursive: true });
    if (what.endsWith('file')) writeFileSync(skills('x/.gitignore'), 'a.json\n');
    // One file under two real paths, as with a mount or a disk that ignores case.
    if (what === 'the file') linkSync(target, link);
    else symlinkSync(target, link, 'junction');
    await drop();
    expect(readFileSync(inRepo('x/a.json'), 'utf8')).toBe('only one\n');
    expect(out).toEqual([]);
  },
);

it.skipIf(process.platform === 'win32')('removes the copy of a private link', async () => {
  for (const dir of [skills('x'), inRepo('x')]) {
    applyFiles(dir, { '.gitignore': 'a.json\nb.json\n' });
    symlinkSync(join(tmp, 'origin.git', 'HEAD'), join(dir, 'a.json'));
  }
  symlinkSync('/nowhere', inRepo('x/b.json'));
  await drop();
  expect([isThere(inRepo('x/a.json')), isThere(inRepo('x/b.json'))]).toEqual([false, false]);
  expect(isThere(skills('x/a.json'))).toBe(true);
  // Only the link this machine does not have is named.
  expect(out).toHaveLength(1);
  expect(out[0]).toContain(`sync repo folder: ${SKILLS}/x/b.json. This machine`);
  const backup = join(
    w.home,
    '.cache',
    'claude-nomad',
    'backup',
    'ts',
    'repo',
    SKILLS,
    'x',
    'b.json',
  );
  expect(readlinkSync(backup)).toBe('/nowhere');
  // As when the native Windows mirror already saved the folder in the same pull.
  symlinkSync('/nowhere', inRepo('x/b.json'));
  await drop();
  expect([isThere(inRepo('x/b.json')), readlinkSync(backup)]).toEqual([false, '/nowhere']);
});

it.skipIf(process.platform === 'win32')(
  'saves a copy when the file here is a link whose target is gone',
  async () => {
    applyFiles(skills(), HIDES);
    applyFiles(inRepo(), { ...HIDES, 'x/a.json': 'old\n' });
    symlinkSync('/nowhere', skills('x/a.json'));
    await drop();
    expect([isThere(inRepo('x/a.json')), saved('x/a.json')]).toEqual([false, 'old\n']);
    expect(isThere(skills('x/a.json'))).toBe(true);
  },
);

it('removes and saves a copy that is a git repo of its own', async () => {
  applyFiles(inRepo(), { 'x/.gitignore': 'vendor/\n', 'x/vendor/v.md': 'v\n' });
  g(['init', '-q'], inRepo('x/vendor'));
  await drop();
  expect([isThere(inRepo('x/vendor')), isThere(inRepo('x/.gitignore'))]).toEqual([false, true]);
  expect(saved('x/vendor/v.md')).toBe('v\n');
  expect(out[0]).toContain(`sync repo folder: ${SKILLS}/x/vendor. This machine`);
});

it('leaves what only a .gitignore above the folder hides, or one this machine removed', async () => {
  applyFiles(w.repo, { '.gitignore': '*.log\n' });
  applyFiles(inRepo(), { ...HIDES, 'x/n.log': 'n\n', 'x/gone.log': 'g\n', 'x/a.json': '1\n' });
  applyFiles(skills(), { 'x/k.md': 'k\n', 'x/n.log': 'n\n', 'x/a.json': '1\n' });
  await drop();
  for (const rel of ['x/n.log', 'x/gone.log', 'x/a.json']) expect(isThere(inRepo(rel))).toBe(true);
});

it('removes the copy of a private .gitignore that hides itself in .claude', async () => {
  for (const dir of [join(w.proj, '.claude'), inRepo('.', CLAUDE)])
    applyFiles(dir, { '.gitignore': '*\n' });
  await drop();
  expect([isThere(inRepo('.gitignore', CLAUDE)), out]).toEqual([false, []]);
});

it.each<[string, string | null]>([
  [
    'a project listed twice',
    JSON.stringify({
      projects: { p: { 'test-host': 'PROJ' } },
      extras: { p: ['.claude', '.claude'] },
    }),
  ],
  [
    'a project not mapped here',
    JSON.stringify({ projects: { p: { other: '/p' } }, extras: { p: ['.claude'] } }),
  ],
  ['no path-map.json', null],
])('cleans every folder with %s', async (name, map) => {
  applyFiles(w.repo, {
    'path-map.json': map?.replace('PROJ', w.proj.replaceAll('\\', '\\\\')) ?? null,
  });
  for (const folder of [SKILLS, CLAUDE]) {
    applyFiles(inRepo('.', folder), { '.gitignore': '*\n', 'a.json': `${folder}\n` });
  }
  if (name === 'a project listed twice')
    applyFiles(join(w.proj, '.claude'), { '.gitignore': '*\n' });
  await drop();
  for (const folder of [SKILLS, CLAUDE]) {
    expect(isThere(inRepo('a.json', folder))).toBe(false);
    expect(saved('a.json', folder)).toBe(`${folder}\n`);
  }
});

it.each([
  ['cannot be read', '{', 'could not parse path-map.json'],
  [
    'has an unsafe path',
    JSON.stringify({ projects: { '../p': {} }, extras: { '../p': [] } }),
    '../p',
  ],
])('stops before touching a copy when path-map.json %s', async (_name, map, why) => {
  applyFiles(w.repo, { 'path-map.json': map });
  applyFiles(inRepo(), HIDES);
  // With no copy to decide on, the rebase may repair the map. A rule above the folder makes none.
  applyFiles(w.repo, { 'shared/.gitignore': '*.log\n', 'shared/skills/x/run.log': 'l\n' });
  await expect(drop()).resolves.toBeUndefined();
  applyFiles(inRepo(), { 'x/a.json': '1\n' });
  await expect(drop()).rejects.toThrow(why);
  await expect(drop()).rejects.toThrow(/path-map\.json by hand\. Then try again/);
  expect([isThere(inRepo('x/a.json')), saved('x/a.json')]).toEqual([true, undefined]);
});

it('on native Windows, keeps a shared folder linked here with no path-map.json', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('USERPROFILE', w.home);
  applyFiles(w.repo, { 'path-map.json': null });
  applyFiles(inRepo('.', 'shared/commands'), { '.gitignore': 'a.json\n', 'a.json': 'only one\n' });
  mkdirSync(join(w.home, '.claude'), { recursive: true });
  symlinkSync(inRepo('.', 'shared/commands'), join(w.home, '.claude', 'commands'), 'junction');
  await drop();
  expect(readFileSync(inRepo('a.json', 'shared/commands'), 'utf8')).toBe('only one\n');
  expect(out).toEqual([]);
});

// Names that differ only in case are two folders only where the disk tells them apart.
it.runIf(process.platform === 'linux')(
  'never takes another project for one whose name differs only in case',
  async () => {
    const roots = Object.fromEntries(['ab', 'AB', 'cd'].map((name) => [name, join(tmp, name)]));
    applyFiles(w.repo, {
      'path-map.json': JSON.stringify({
        projects: Object.fromEntries(
          Object.entries(roots).map(([n, p]) => [n, { 'test-host': p }]),
        ),
        extras: { ab: ['.claude'], AB: ['.claude'], cd: ['.claude'] },
      }),
    });
    const files = { '.gitignore': '*\n', 'a.json': '1\n' };
    for (const name of ['AB', 'cd']) applyFiles(join(roots[name], '.claude'), files);
    for (const name of ['ab', 'Ab', 'CD'])
      applyFiles(inRepo('.', `shared/extras/${name}/.claude`), files);
    await drop();
    // ab has no such file, Ab could be ab or AB, and CD can only be cd, which has the same file.
    expect(saved('a.json', 'shared/extras/ab/.claude')).toBe('1\n');
    expect(saved('a.json', 'shared/extras/Ab/.claude')).toBe('1\n');
    expect(isThere(inRepo('a.json', 'shared/extras/CD/.claude'))).toBe(false);
    expect(saved('a.json', 'shared/extras/CD/.claude')).toBeUndefined();
  },
);

it('looks in shared names on native Windows only', async () => {
  const platform = vi.spyOn(process, 'platform', 'get');
  vi.stubEnv('USERPROFILE', w.home);
  const files = { '.gitignore': 'a.json\n', 'a.json': '1\n' };
  applyFiles(inRepo('.', 'shared/commands'), files);
  applyFiles(inRepo('.', 'shared/projects/p'), files);
  platform.mockReturnValue('linux');
  await drop();
  expect(isThere(inRepo('a.json', 'shared/commands'))).toBe(true);
  platform.mockReturnValue('win32');
  await drop();
  expect(isThere(inRepo('a.json', 'shared/commands'))).toBe(false);
  expect(isThere(inRepo('a.json', 'shared/projects/p'))).toBe(true);
});

it('stops with a clear message when git cannot say what is hidden', async () => {
  applyFiles(inRepo(), HIDES);
  writeFileSync(join(w.repo, '.git', 'index'), 'damaged');
  await expect(drop()).rejects.toThrow('could not remove old copies of private files');
  rmSync(join(w.repo, '.git'), { recursive: true });
  await expect(drop()).resolves.toBeUndefined();
});

it('stops when git can list the files but not check them', async () => {
  applyFiles(inRepo(), { ...HIDES, 'x/a.json': '1\n' });
  vi.resetModules();
  vi.doMock('./synced-ignore.ts', () => ({ ignoredIn: () => undefined }));
  await expect(drop()).rejects.toThrow('git could not check');
  expect(isThere(inRepo('x/a.json'))).toBe(true);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'stops with a clear message when a copy cannot be removed',
  async () => {
    applyFiles(inRepo(), { ...HIDES, 'x/a.json': '1\n' });
    chmodSync(inRepo('x'), 0o500);
    await expect(drop()).rejects.toThrow(/could not remove old copies .*EACCES/);
    chmodSync(inRepo('x'), 0o700);
  },
);

describe('a copy of a file that only the .gitignore of another machine hides', () => {
  const secret = `${CLAUDE}/.secret`;
  /** Leave such a copy, then rebase onto `there`, as push and pull do. */
  const rebaseOnto = async (there: Record<string, string | null>): Promise<void> => {
    w.upstream({ [`${CLAUDE}/.gitignore`]: '.secret\n' });
    w.rebase();
    applyFiles(join(w.proj, '.claude'), { '.secret': 'private\n' });
    applyFiles(inRepo('.', CLAUDE), { '.secret': 'private\n' });
    const { dropHiddenCopies, dropLeftCopies } = await import('./synced-clean.ts');
    const left = dropHiddenCopies(w.repo, 'ts');
    expect(left).toEqual([secret]);
    w.upstream(there);
    w.rebase();
    dropLeftCopies(w.repo, left, 'ts');
  };
  const NO_MAP = { 'path-map.json': '{"projects":{}}\n' };

  it('is removed and saved once the project is no longer synced here', async () => {
    await rebaseOnto({ ...NO_MAP, [`${CLAUDE}/.gitignore`]: null });
    expect(isThere(join(w.repo, secret))).toBe(false);
    expect(saved('.secret', CLAUDE)).toBe('private\n');
    expect(out.join('\n')).toContain(`that this machine no longer syncs: ${secret}. Copies are in`);
    expect(readFileSync(join(w.proj, '.claude', '.secret'), 'utf8')).toBe('private\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'says where the saved copy is, also when an empty folder cannot be removed',
    async () => {
      const locked = inRepo('locked', CLAUDE);
      mkdirSync(join(locked, 'empty'), { recursive: true });
      chmodSync(locked, 0o500);
      const gone = rebaseOnto({ ...NO_MAP, [`${CLAUDE}/.gitignore`]: null });
      await expect(gone).rejects.toThrow(
        /could not remove old copies .* Nothing was copied to this machine or sent\./,
      );
      chmodSync(locked, 0o700);
      expect(isThere(join(w.repo, secret))).toBe(false);
      expect(out.join('\n')).toContain(`no longer syncs: ${secret}. Copies are in`);
    },
  );

  it('stays while the project is synced here, as the next pull needs it', async () => {
    await rebaseOnto({ [`${CLAUDE}/.gitignore`]: null });
    expect(isThere(join(w.repo, secret))).toBe(true);
    expect(out).toEqual([]);
  });

  it('loses its own .gitignore, although it stays', async () => {
    applyFiles(w.repo, { [`${CLAUDE}/c/.gitignore`]: '*\n', [`${CLAUDE}/c/k.md`]: 'x\n' });
    applyFiles(join(w.proj, '.claude'), { 'c/k.md': 'x\n' });
    await drop();
    const there = ['c/.gitignore', 'c/k.md'].map((rel) => isThere(inRepo(rel, CLAUDE)));
    expect(there).toEqual([false, true]);
  });

  it('is removed without touching what a link in the sync repo leads to', async () => {
    const outside = join(tmp, 'outside');
    mkdirSync(join(outside, '.claude', 'empty'), { recursive: true });
    mkdirSync(inRepo('.', 'shared/extras'), { recursive: true });
    symlinkSync(outside, inRepo('z', 'shared/extras'), 'junction');
    await rebaseOnto({ ...NO_MAP, [`${CLAUDE}/.gitignore`]: null });
    expect(isThere(join(w.repo, secret))).toBe(false);
    expect(isThere(join(outside, '.claude', 'empty'))).toBe(true);
  });

  it('is left alone once another machine synced a file of that name', async () => {
    await rebaseOnto({ ...NO_MAP, [`${CLAUDE}/.gitignore`]: null, [secret]: 'theirs\n' });
    expect(readFileSync(join(w.repo, secret), 'utf8')).toBe('theirs\n');
    expect(out).toEqual([]);
  });
});

describe('a copy of a private .planning file', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const files = { '.gitignore': '*.private\n', 'a.private': 'x\n', 'b.private': 'old\n' };
  const map = (extras: string[], host = 'test-host'): string =>
    JSON.stringify({ projects: { p: { [host]: w.proj } }, extras: { p: extras } });
  const here = (changes: Record<string, string | null>): void =>
    applyFiles(join(w.proj, '.planning'), changes);
  const copies = (): boolean[] =>
    ['a.private', 'b.private'].map((rel) => isThere(inRepo(rel, PLANNING)));

  beforeEach(() => {
    applyFiles(w.repo, { 'path-map.json': map(['.planning']) });
    applyFiles(inRepo('.', PLANNING), files);
    here({ ...files, 'b.private': 'new\n' });
  });

  it('is removed, saved only if this machine has another version, and stays here', async () => {
    await drop();
    expect(copies()).toEqual([false, false]);
    expect([saved('a.private', PLANNING), saved('b.private', PLANNING)]).toEqual([
      undefined,
      'old\n',
    ]);
    expect(readFileSync(join(w.proj, '.planning', 'a.private'), 'utf8')).toBe('x\n');
    expect(readFileSync(join(w.proj, '.planning', 'b.private'), 'utf8')).toBe('new\n');
  });

  it('is removed too when the rule is gone here, as the push copies the file again', async () => {
    here({ '.gitignore': null });
    const { dropHiddenCopies } = await import('./synced-clean.ts');
    expect(dropHiddenCopies(w.repo, 'ts')).toEqual([]);
    expect(copies()).toEqual([false, false]);
    expect([saved('a.private', PLANNING), saved('b.private', PLANNING)]).toEqual([
      undefined,
      'old\n',
    ]);
  });

  it('is removed and saved when .planning is not synced any more', async () => {
    applyFiles(w.repo, { 'path-map.json': map(['.claude']) });
    await drop();
    expect(copies()).toEqual([false, false]);
    expect(saved('a.private', PLANNING)).toBe('x\n');
  });

  it.each(['other', 'test-host'])('stays when the project has no path here (%s)', async (host) => {
    // The files can be the originals, with a link to them anywhere on this machine.
    const text = map(['.planning'], host).replace(JSON.stringify(w.proj), '"TBD"');
    applyFiles(w.repo, { 'path-map.json': text });
    await drop();
    const { dropLeftCopies } = await import('./synced-clean.ts');
    dropLeftCopies(w.repo, [`${PLANNING}/a.private`], 'ts');
    expect([copies(), out]).toEqual([[true, true], []]);
  });

  it('is removed after a rebase that brings a path for the project', async () => {
    applyFiles(w.repo, { 'path-map.json': map(['.planning'], 'other') });
    const { dropHiddenCopies, dropLeftCopies } = await import('./synced-clean.ts');
    expect(dropHiddenCopies(w.repo, 'ts', { dryRun: true })).toEqual([]);
    const left = dropHiddenCopies(w.repo, 'ts');
    applyFiles(w.repo, { 'path-map.json': map(['.planning']) });
    dropLeftCopies(w.repo, left, 'ts');
    expect([copies(), saved('b.private', PLANNING)]).toEqual([[false, false], 'old\n']);
  });

  it.each([['.planning'], ['.claude']])(
    'is not touched where it is the file here, with %s in extras',
    async (extra) => {
      applyFiles(w.repo, { 'path-map.json': map([extra]) });
      rmSync(join(w.proj, '.planning'), { recursive: true });
      symlinkSync(inRepo('.', PLANNING), join(w.proj, '.planning'), 'junction');
      await drop();
      const { dropLeftCopies } = await import('./synced-clean.ts');
      dropLeftCopies(w.repo, [`${PLANNING}/a.private`], 'ts');
      expect([copies(), out]).toEqual([[true, true], []]);
    },
  );

  it.skipIf(process.platform === 'win32')('is removed when a link took its place', async () => {
    here({ '.gitignore': null, 'a.private': null });
    symlinkSync('/nowhere', join(w.proj, '.planning', 'a.private'));
    await drop();
    expect([copies(), saved('a.private', PLANNING)]).toEqual([[false, false], 'x\n']);
    expect(isThere(join(w.proj, '.planning', 'a.private'))).toBe(true);
  });

  /** Remove the copies, but stop at the `nth` file or folder, as a program that has it open does. */
  const stopAt = async (nth: number): Promise<void> => {
    let n = 0;
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof nodeFs>();
      const rm: typeof rmSync = (path, options) => {
        if (String(path).startsWith(inRepo('.', PLANNING)) && ++n === nth) throw new Error('EBUSY');
        actual.rmSync(path, options);
      };
      return { ...actual, rmSync: rm };
    });
    await expect(drop()).rejects.toThrow(/that you may change the files and folders in it/);
    vi.doUnmock('node:fs');
    vi.resetModules();
  };

  it.each([1, 2, 3, 4, 5, 6, 7])(
    'never stays without its rule, stopped at removal %i',
    async (nth) => {
      const nested = { 'n/.gitignore': '*\n', 'n/c.md': 'x\n', 'n/d/.gitignore': '# none\n' };
      applyFiles(inRepo('.', PLANNING), {
        ...files,
        '.gitignore': '*\n',
        ...nested,
        'n/d/e': 'x\n',
      });
      here({ '.gitignore': null, 'a.private': null, 'b.private': null });
      await stopAt(nth);
      // What git would send.
      expect(gitOut(['status', '--porcelain', '-uall', '--', PLANNING], w.repo)).toBe('');
      await drop();
      expect(isThere(inRepo('.', PLANNING))).toBe(false);
    },
  );

  it('keeps a rule that hides the only copy of a file here, but no other', async () => {
    applyFiles(inRepo('.', PLANNING), {
      '.gitignore': '*\n',
      'd/own.md': 'x\n',
      'n/c.md': 'x\n',
      'n/.gitignore': 'c.md\n',
    });
    here({ '.gitignore': null });
    symlinkSync(inRepo('d', PLANNING), join(w.proj, '.planning', 'd'), 'junction');
    await drop();
    const there = ['.gitignore', 'd/own.md', 'n/c.md', 'n/.gitignore'].map((rel) =>
      isThere(inRepo(rel, PLANNING)),
    );
    expect(there).toEqual([true, true, false, false]);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain(`${PLANNING}/.gitignore`);
  });

  it('goes with its rule although another one in it stays', async () => {
    const rules = { '.gitignore': '*\n', 'n/.gitignore': '# none\n' };
    applyFiles(inRepo('.', PLANNING), { ...files, ...rules });
    here({ '.gitignore': null, 'n/.gitignore': '# none\n' });
    await drop();
    const there = Object.keys(rules).map((rel) => isThere(inRepo(rel, PLANNING)));
    expect([copies(), there]).toEqual([
      [false, false],
      [false, true],
    ]);
  });

  it('keeps a rule after a rebase while it hides a copy that was not named', async () => {
    applyFiles(inRepo('.', PLANNING), { '.gitignore': '*\n', 'n/.gitignore': 'x\n' });
    here({ '.gitignore': null });
    const { dropLeftCopies } = await import('./synced-clean.ts');
    const left = ['.gitignore', 'a.private', 'b.private'].map((rel) => `${PLANNING}/${rel}`);
    dropLeftCopies(w.repo, left, 'ts');
    expect([copies(), isThere(inRepo('.gitignore', PLANNING))]).toEqual([[false, false], true]);
  });

  describe('that a stopped push left staged', () => {
    const NEW = ['late.md', 'n/late.md', 'open.md'];
    const inIndex = (): string =>
      gitOut(['diff', '--cached', '--name-only', '--', PLANNING], w.repo);
    beforeEach(() => {
      applyFiles(inRepo('.', PLANNING), {
        ...Object.fromEntries([...Object.keys(files), 'n'].map((rel) => [rel, null])),
        ...Object.fromEntries(NEW.map((rel) => [rel, 'x\n'])),
      });
      g(['add', '-A'], w.repo);
    });

    it('goes once a rule here hides it, whether the file is still here or not', async () => {
      here({ '.gitignore': 'late.md\n', 'late.md': 'x\n' });
      const { dropHiddenCopies } = await import('./synced-clean.ts');
      dropHiddenCopies(w.repo, 'ts', { dryRun: true });
      expect(out[0]).toContain(`copies first: ${PLANNING}/n/late.md. This`);
      expect(inIndex().split('\n')).toEqual(NEW.map((rel) => `${PLANNING}/${rel}`));
      await drop();
      expect(NEW.map((rel) => isThere(inRepo(rel, PLANNING)))).toEqual([false, false, true]);
      expect([inIndex(), saved('n/late.md', PLANNING)]).toEqual([`${PLANNING}/open.md`, 'x\n']);
      expect(readFileSync(join(w.proj, '.planning', 'late.md'), 'utf8')).toBe('x\n');
    });

    it('goes from the index when an earlier run stopped after it removed the file', async () => {
      here({ '.gitignore': 'late.md\n' });
      applyFiles(inRepo('.', PLANNING), { 'late.md': null, 'n/late.md': null });
      await drop();
      expect(inIndex()).toBe(`${PLANNING}/open.md`);
    });

    it('stays if git has it in a commit, or if it is a rule this machine has too', async () => {
      w.commit();
      applyFiles(inRepo('.', PLANNING), { 'n/late.md': 'y\n', 'n/.gitignore': '# none\n' });
      g(['add', '-A'], w.repo);
      here({ '.gitignore': 'late.md\n', 'n/.gitignore': '*\n' });
      await drop();
      expect(inIndex().split('\n')).toEqual(
        ['n/.gitignore', 'n/late.md'].map((rel) => `${PLANNING}/${rel}`),
      );
      expect(readFileSync(inRepo('n/late.md', PLANNING), 'utf8')).toBe('y\n');
    });

    it('goes when git would take it for a renamed file, and stays below a link here', async () => {
      w.commit();
      g(['mv', `${PLANNING}/open.md`, `${PLANNING}/moved.md`], w.repo);
      applyFiles(inRepo('.', PLANNING), { 'l/moved.md': 'z\n' });
      g(['add', '-A'], w.repo);
      here({ '.gitignore': 'moved.md\n' });
      mkdirSync(join(tmp, 'elsewhere'));
      symlinkSync(join(tmp, 'elsewhere'), join(w.proj, '.planning', 'l'), 'junction');
      await drop();
      const there = ['moved.md', 'l/moved.md'].map((rel) => isThere(inRepo(rel, PLANNING)));
      expect(there).toEqual([false, true]);
    });

    it('stays when nothing here hides it, or another extra has it', async () => {
      await drop();
      applyFiles(w.repo, { 'path-map.json': map(['.claude']) });
      here({ '.gitignore': 'late.md\n' });
      await drop();
      rmSync(join(w.proj, '.planning'), { recursive: true });
      applyFiles(w.repo, { 'path-map.json': map(['.planning']) });
      await drop();
      applyFiles(w.repo, { 'path-map.json': '{' });
      await drop();
      expect(inIndex().split('\n')).toHaveLength(3);
      expect(out).toEqual([]);
    });
  });

  it('stays if it is a .gitignore that hides itself, until this machine has none', async () => {
    const rules = { '.gitignore': '*\n', 'c.md': 'x\n' };
    applyFiles(inRepo('n', PLANNING), rules);
    here({ 'n/.gitignore': '*\n# more\n', 'n/c.md': 'x\n' });
    await drop();
    const there = (): boolean[] =>
      ['n/.gitignore', 'n/c.md'].map((rel) => isThere(inRepo(rel, PLANNING)));
    expect([there(), saved('n/.gitignore', PLANNING)]).toEqual([[true, false], undefined]);
    here({ n: null });
    await drop();
    expect([there(), saved('n/.gitignore', PLANNING)]).toEqual([[false, false], '*\n']);
  });

  it('waits for the rebase when path-map.json is damaged, unlike a copy elsewhere', async () => {
    applyFiles(w.repo, { 'path-map.json': '{' });
    const { dropHiddenCopies, dropLeftCopies } = await import('./synced-clean.ts');
    const left = dropHiddenCopies(w.repo, 'ts');
    expect(left).toEqual(['a.private', 'b.private'].map((rel) => `${PLANNING}/${rel}`));
    expect(dropHiddenCopies(w.repo, 'ts', { dryRun: true })).toEqual([]);
    expect(() => dropLeftCopies(w.repo, left, 'ts')).toThrow(
      /could not parse path-map.json.* Nothing was copied to this machine or sent\./,
    );
    expect([copies(), out]).toEqual([[true, true], []]);
    applyFiles(w.repo, { 'path-map.json': map(['.planning']) });
    dropLeftCopies(w.repo, left, 'ts');
    expect([copies(), saved('b.private', PLANNING)]).toEqual([[false, false], 'old\n']);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(`keeps private from the sync repo folder: ${PLANNING}/b.private. `);
    applyFiles(inRepo('.', PLANNING), files);
    applyFiles(w.repo, { 'path-map.json': '{' });
    applyFiles(inRepo(), { ...HIDES, 'x/a.json': '1\n' });
    await expect(drop()).rejects.toThrow('could not parse path-map.json');
    expect(copies()).toEqual([true, true]);
  });

  it('is named without a slash if it is a git repo of its own and had to wait', async () => {
    applyFiles(w.repo, { 'path-map.json': '{' });
    applyFiles(inRepo('.', PLANNING), { '.gitignore': 'v/\n', 'v/a.md': 'x\n' });
    g(['init', '-q'], inRepo('v', PLANNING));
    const { dropHiddenCopies, dropLeftCopies } = await import('./synced-clean.ts');
    const left = dropHiddenCopies(w.repo, 'ts');
    applyFiles(w.repo, { 'path-map.json': map(['.planning']) });
    dropLeftCopies(w.repo, left, 'ts');
    expect([isThere(inRepo('v', PLANNING)), saved('v/a.md', PLANNING)]).toEqual([false, 'x\n']);
    expect(out[0]).toContain(`sync repo folder: ${PLANNING}/v. This machine`);
  });

  it('is only named on a dry run, and the copies in other folders still go', async () => {
    applyFiles(inRepo(), { ...HIDES, 'x/a.json': '1\n' });
    const { dropHiddenCopies } = await import('./synced-clean.ts');
    dropHiddenCopies(w.repo, 'ts', { dryRun: true });
    expect([copies(), saved('b.private', PLANNING)]).toEqual([[true, true], undefined]);
    expect(isThere(inRepo('x/a.json'))).toBe(false);
    expect(out).toHaveLength(2);
    expect(out[0]).toContain(
      `removed 1 file that a .gitignore hides from the sync repo folder: ${SKILLS}/x/a.json. `,
    );
    expect(out[1]).toContain(
      `would remove 1 file that a .gitignore hides from the sync repo folder, and save copies first: ${PLANNING}/b.private. `,
    );
    out.length = 0;
    dropHiddenCopies(w.repo, 'ts', { dryRun: true, isPulledFirst: true });
    expect(out).toEqual([]);
  });
});
