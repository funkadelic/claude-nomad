import { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, setTestIdentity } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import type { Host } from '../test-support/world.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

const FOLDER = 'shared/projects/p/memory';
const RULE = 'x*.md\n';

const memoryOf = (h: Host): string =>
  join(h.claudeHome, 'projects', encodePath(projOf(h)), 'memory');
const here = (files: Record<string, string | null>): void => applyFiles(memoryOf(a), files);
/** Another machine changes the synced memory folder. */
const upstream = (edit: (folder: string) => void): void => {
  const clone = join(tmp, 'edit');
  g(['clone', '-q', origin, clone], tmp);
  setTestIdentity(clone);
  edit(join(clone, FOLDER));
  g(['add', '-A', '-f'], clone);
  g(['commit', '-q', '-m', 'edit'], clone);
  g(['push', '-q', 'origin', 'HEAD:main'], clone);
  rmSync(clone, { recursive: true });
};
/** The memory files another machine gets. */
const sent = (): string[] => {
  const list = gitOut(['ls-tree', '-r', '--name-only', 'main', '--', `${FOLDER}/`], origin);
  return list
    .split('\n')
    .filter(Boolean)
    .map((path) => path.slice(FOLDER.length + 1));
};
const everSent = (): string => gitOut(['log', '--all', '-p', '--text'], origin);
const session = (name: string): void =>
  applyFiles(dirname(memoryOf(a)), { [`${name}.jsonl`]: '{}\n' });

/** Put the link `z` to `target` there, in place of what is at `at`. */
const link =
  (target: string, files: Record<string, string> = {}, at = 'z') =>
  (folder: string): void => {
    applyFiles(folder, files);
    rmSync(join(folder, at), { recursive: true });
    symlinkSync(target, join(folder, at));
  };
const asFile = (folder: string): void => applyFiles(folder, { z: 'file\n' });
const comeBack =
  (files: Record<string, string> = {}) =>
  (folder: string): void =>
    applyFiles(folder, { z: null, 'z/n.md': 'back\n', ...files });

const FOLDERS = [
  [
    'a link to a folder with the same rule',
    link('y', { 'y/.gitignore': RULE, 'y/x1.md': 'x\n', 'y/s/x1.md': 'x\n' }),
  ],
  ['a link that leads nowhere', link('nowhere')],
  ['a file', asFile],
] as const;
const RULES = [
  ['a link as .gitignore', link('../n.md', {}, 'z/.gitignore')],
  [
    'a folder as .gitignore',
    (folder: string) => applyFiles(folder, { 'z/.gitignore': null, 'z/.gitignore/k': 'k\n' }),
  ],
] as const;
/** Git on native Windows checks links out as plain files. */
const isSkipped = (what: string): boolean => process.platform === 'win32' && what.includes('link');

/** Every command stops, names `files` and `place`, and changes nothing. */
const stops = (files: string[], place = `${FOLDER}/z`): string => {
  const before = gitOut(['rev-parse', 'main'], origin);
  let said = '';
  for (const args of [
    ['push', '--dry-run'],
    ['push'],
    ['push', '--full-scan'],
    ['pull', '--dry-run'],
    ['pull'],
    ['sync', '--dry-run'],
    ['sync'],
  ]) {
    said = nomad(a, args, 1);
    expect(said).toContain(`in place of ${place}. nomad`);
    const names = files.map((file) => join(memoryOf(a), file)).join(', ');
    expect(said).toContain(`these files are private here: ${names}. To keep`);
  }
  expect(gitOut(['rev-parse', 'main'], origin)).toBe(before);
  expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
  expect(everSent()).not.toContain('PRIVATE');
  return said;
};

describe.skipIf(!canPush)('private files in a replaced memory folder', () => {
  useTwoHosts(() => {
    here({ 'n.md': 'note\n', 'z/.gitignore': RULE, 'z/n.md': 'note\n', 'z/s/n.md': 'note\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
  });

  it.each(FOLDERS)('stops every command, and the private files can stay: %s', (what, change) => {
    if (isSkipped(what)) return;
    // One that is not edited after its last push counts too.
    here({ 'z/x0.md': 'PRIVATE\n' });
    nomad(a, ['push']);
    upstream(change);
    here({ 'z/s/x1.md': 'PRIVATE\n' });
    session('waiting');
    const folder = join(memoryOf(a), 'z');
    expect(stops(['z/s/x1.md', 'z/x0.md'])).toContain(`move ${folder} out of the synced folder`);
    renameSync(folder, join(tmp, 'moved'));
    for (const args of [['pull'], ['push'], ['push']]) nomad(a, args);
    expect(gitOut(['show', 'main:shared/projects/p/waiting.jsonl'], origin)).toBe('{}');
    expect(everSent()).not.toContain('PRIVATE');
  });

  itOffWindows.each(FOLDERS)('stops at a private file made after it: %s', (what, change) => {
    if (isSkipped(what)) return;
    upstream(change);
    session('one');
    nomad(a, ['push']);
    here({ 'z/x1.md': 'PRIVATE\n' });
    stops(['z/x1.md']);
  });

  it.each(fewerOnWindows([...FOLDERS, ...RULES], 4))(
    'stops when the rule is lost here: %s',
    (what, change) => {
      if (isSkipped(what)) return;
      upstream(change);
      here({ 'z/.gitignore': null });
      // This pull makes nomad forget the rule.
      if (what === 'a file') nomad(a, ['pull']);
      else nomad(a, ['push']);
      here({ 'z/x1.md': 'PRIVATE\n' });
      stops(['z/x1.md'], `${FOLDER}/z${what.includes('as .gitignore') ? '/.gitignore' : ''}`);
    },
  );

  it.each(RULES)('goes on while the rule is here: %s', (what, change) => {
    if (isSkipped(what)) return;
    upstream(change);
    here({ 'z/.gitignore': null, 'z/x1.md': 'PRIVATE\n' });
    const rule = join(memoryOf(a), 'z', '.gitignore');
    expect(nomad(a, ['push'], 1)).toContain(`write it again with a rule for them: ${rule}. To`);
    here({ 'z/.gitignore': RULE });
    for (const args of [['push'], ['push', '--full-scan'], ['pull'], ['push']]) nomad(a, args);
    expect(everSent()).not.toContain('PRIVATE');
  });

  itOffWindows('stops when a lost rule had hidden itself', () => {
    here({ 'h/.gitignore': '*\n!n.md\n', 'h/n.md': 'note\n' });
    nomad(a, ['push']);
    upstream((folder) => applyFiles(folder, { h: 'file\n' }));
    // As in a new clone of the sync repo.
    applyFiles(join(a.repo, FOLDER), { 'h/.gitignore': null });
    here({ 'h/.gitignore': null, 'h/x.md': 'PRIVATE\n' });
    expect(nomad(a, ['push'], 1)).toContain(`private here: ${join(memoryOf(a), 'h', 'x.md')}.`);
  });

  it.each(
    fewerOnWindows(
      [
        [RULE, 'push'],
        [null, 'push'],
        [RULE, 'pull'],
      ],
      1,
    ),
  )('the files can be shared, as the message says (rule here: %j, after a %s)', (rule, first) => {
    here({ 'z/x0.md': 'old\n' });
    nomad(a, ['push']);
    here({ 'z/.gitignore': rule, 'z/x1.md': 'mine\n' });
    upstream(asFile);
    const list = join(a.repo, '.git', 'info', 'nomad-private');
    const before = gitOut(['rev-parse', 'HEAD'], a.repo);
    const said = nomad(a, [first], 1);
    // A pull applies some changes only in the run that brings them, so it must not take them in yet.
    if (first === 'pull') expect(gitOut(['rev-parse', 'HEAD'], a.repo)).toBe(before);
    expect(said).toContain(`it is missing: ${join(memoryOf(a), 'z', '.gitignore')}. Then delete`);
    expect(said).toContain(`delete any lines they have in ${list} and run`);
    here({ 'z/.gitignore': '' });
    rmSync(list, { force: true });
    if (first === 'pull') {
      // The rule was still in the sync repo folder.
      expect(nomad(a, ['push'], 1)).toContain('If it names them again, delete the lines once more');
      rmSync(list);
    }
    nomad(a, ['push']);
    expect(sent()).toContain('z/x1.md');
    nomad(a, ['push', '--full-scan']);
    expect(sent()).toEqual(expect.arrayContaining(['z/.gitignore', 'z/x0.md', 'z/x1.md']));
    nomad(b, ['pull']);
    // On the other machine, the folder is still there.
    expect(readFileSync(join(memoryOf(b), 'z', 'x1.md'), 'utf8')).toBe('mine\n');
  });

  itOffWindows.each(['push', 'sync', 'pull'])(
    'keeps a file whose new rule is lost after a %s',
    (command) => {
      here({ 'y/n.md': 'note\n' });
      nomad(a, ['push']);
      upstream((folder) => applyFiles(folder, { y: 'file\n' }));
      here({ 'y/.gitignore': RULE, 'y/x1.md': 'PRIVATE\n' });
      nomad(a, [command], 1);
      here({ 'y/.gitignore': null });
      session('waiting');
      stops(['y/x1.md'], `${FOLDER}/y`);
      // Also once the other machine takes its change back.
      upstream((folder) => applyFiles(folder, { y: null, 'y/n.md': 'back\n' }));
      expect(nomad(a, ['push'])).toContain('did not send 1 private file');
      nomad(a, ['push', '--full-scan']);
      expect(gitOut(['show', 'main:shared/projects/p/waiting.jsonl'], origin)).toBe('{}');
      expect(everSent()).not.toContain('PRIVATE');
    },
  );

  itOffWindows('keeps the files of a lost rule after a run that was stopped halfway', () => {
    upstream(asFile);
    session('one');
    nomad(a, ['push']);
    here({ 'z/.gitignore': null, 'z/x1.md': 'PRIVATE\n' });
    // Stopped after its rebase: it left the commit from before it.
    const mark = join(a.repo, '.git', 'info', 'nomad-private-from');
    writeFileSync(mark, gitOut(['rev-parse', 'HEAD'], a.repo));
    upstream(comeBack());
    g(['pull', '-q', '--rebase'], a.repo);
    expect(nomad(a, ['push'])).toContain(`${FOLDER}/z/x1.md. Another machine changed the rule`);
    expect(everSent()).not.toContain('PRIVATE');
  });

  itOffWindows('goes on without a private file, as before', () => {
    here({ 'open/n.md': 'note\n' });
    nomad(a, ['push']);
    upstream((folder) => applyFiles(folder, { open: 'file\n', z: 'file\n' }));
    for (const args of [['pull'], ['push'], ['sync']]) nomad(a, args);
    here({ 'z/n.md': 'edit\n', 'open/x1.md': 'open\n' });
    expect(nomad(a, ['push'])).toContain('copy replaced 2 session files');
    expect(sent()).toEqual(expect.arrayContaining(['open/x1.md', 'z/n.md']));
  });

  describe('when the folder comes back without its rule', () => {
    it.each(
      fewerOnWindows(
        [
          ['z/.gitignore', true],
          ['.gitignore', true],
          ['z/.gitignore', false],
        ],
        2,
      ),
    )('a file that %s hid stays here (rule here: %s)', (rule, isHere) => {
      here({ 'z/.gitignore': null, [rule]: RULE });
      nomad(a, ['push', '--full-scan']);
      upstream((folder) => applyFiles(folder, { '.gitignore': null, z: 'file\n' }));
      if (!isHere) here({ [rule]: null });
      session('one');
      nomad(a, ['push']);
      here({ 'z/x1.md': 'PRIVATE\n' });
      nomad(a, ['push'], 1);
      upstream(comeBack());
      for (const args of [['push'], ['push', '--full-scan'], ['push']]) {
        const said = nomad(a, args);
        if (!isHere) expect(said).toContain(`${FOLDER}/z/x1.md. Another machine changed the rule`);
        else expect(said).not.toMatch(/not send \d/);
        here({ 'z/x1.md': 'PRIVATE 2\n' });
      }
      expect(sent()).toContain('z/n.md');
      expect(everSent()).not.toContain('PRIVATE');
    });
  });

  it.each(fewerOnWindows([false, true], 0))(
    'goes on where only this machine changed the place (weaker: %s)',
    (weaker) => {
      here({ '.gitignore': RULE, y: 'file\n' });
      nomad(a, ['push']);
      here({ y: null, 'y/.gitignore': 'w.md\n', 'y/x1.md': 'PRIVATE\n', 'y/w.md': 'PRIVATE\n' });
      here({ 'y/n.md': 'open\n' });
      if (weaker) upstream((folder) => applyFiles(folder, { '.gitignore': 'other\n' }));
      for (const args of [['push', '--dry-run'], ['push'], ['push', '--full-scan'], ['push']]) {
        nomad(a, args);
      }
      expect(sent()).toEqual(expect.arrayContaining(['y/.gitignore', 'y/n.md']));
      here({ 'y/x1.md': 'PRIVATE 2\n' });
      nomad(a, ['push']);
      expect(everSent()).not.toContain('PRIVATE');
    },
  );

  itOffWindows.each(RULES)(
    'goes on where a rule above still hides the file: %s',
    (what, change) => {
      if (isSkipped(what)) return;
      here({ '.gitignore': RULE, y: null, 'y/n.md': 'note\n', 'y/x1.md': 'PRIVATE\n' });
      nomad(a, ['push']);
      upstream((folder) => {
        applyFiles(folder, { 'z/.gitignore': 'x\n' });
        change(folder);
        renameSync(join(folder, 'z', '.gitignore'), join(folder, 'y', '.gitignore'));
      });
      for (const args of [['push'], ['pull', '--dry-run'], ['push', '--full-scan']]) nomad(a, args);
      expect(everSent()).not.toContain('PRIVATE');
    },
  );

  it.each(
    fewerOnWindows(
      [
        ['link', 'push'],
        ['link', 'pull'],
        ['file', 'push'],
        ['file', 'pull'],
      ],
      2,
    ),
  )('a %s in place of the project folder stops, and can be undone after a %s', (kind, first) => {
    if (isSkipped(kind)) return;
    here({ '.gitignore': RULE });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    here({ 'x1.md': 'PRIVATE\n' });
    session('waiting');
    upstream((folder) => {
      const project = dirname(folder);
      rmSync(project, { recursive: true });
      if (kind === 'link') symlinkSync('q', project);
      else writeFileSync(project, 'file\n');
    });
    expect(nomad(a, [first], 1)).toContain(`undo that change with git in ${a.repo}: run`);
    expect(stops(['x1.md'], 'shared/projects/p')).not.toContain('move ');

    // As the message says.
    g(['pull', '-q'], a.repo);
    const commit = gitOut(['log', '-1', '--format=%H', '--', 'shared/projects/p'], a.repo);
    g(['revert', '--no-edit', commit], a.repo);
    g(['push', '-q'], a.repo);
    for (const args of [['pull'], ['push'], ['push', '--full-scan'], ['sync']]) nomad(a, args);
    for (const args of [['pull'], ['push']]) nomad(b, args);
    expect(existsSync(join(dirname(memoryOf(b)), 'waiting.jsonl'))).toBe(true);
    expect(readFileSync(join(memoryOf(a), 'x1.md'), 'utf8')).toBe('PRIVATE\n');
    expect(everSent()).not.toContain('PRIVATE');
  });

  itOffWindows(
    'a project folder whose replacement a pull took in stops at a new private file',
    () => {
      here({ '.gitignore': RULE });
      nomad(a, ['push']);
      upstream((folder) => {
        rmSync(dirname(folder), { recursive: true });
        writeFileSync(dirname(folder), 'file\n');
      });
      // This pull fails, but takes in the change.
      nomad(a, ['pull'], 1);
      here({ 'x1.md': 'PRIVATE\n' });
      stops(['x1.md'], 'shared/projects/p');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a memory folder that is a link here does not stop',
    () => {
      renameSync(memoryOf(a), join(tmp, 'memory'));
      symlinkSync(join(tmp, 'memory'), memoryOf(a));
      nomad(a, ['push', '--full-scan']);
      applyFiles(join(tmp, 'memory'), { 'z/x1.md': 'PRIVATE\n' });
      for (const args of [['push'], ['pull'], ['push', '--full-scan']]) nomad(a, args);
      expect(existsSync(join(memoryOf(a), 'z', 'x1.md'))).toBe(true);
      expect(everSent()).not.toContain('PRIVATE');
    },
  );
});
