import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { nameList, reportPull, reportPush, reportRemovals } from './synced-report.ts';
import type { SyncedState } from './synced-state.ts';

let lines: string[];

beforeEach(() => {
  lines = [];
  for (const stream of ['log', 'error'] as const) {
    vi.spyOn(console, stream).mockImplementation((m: string) => void lines.push(m));
  }
});

afterEach(() => vi.restoreAllMocks());

/** A state with only what the messages read. */
const state = (replaced: string[], left: number, more: Partial<SyncedState> = {}): SyncedState => ({
  repo: '/r',
  firstCommit: 'c',
  theirs: new Map(),
  links: new Set(),
  sessions: new Map(),
  record: {},
  autocrlf: 'false',
  modes: true,
  replaced,
  left,
  older: new Set(),
  kept: 0,
  unchecked: [],
  resent: [],
  spared: [],
  unsent: [],
  hidden: [],
  freed: [],
  lostRules: new Set(),
  emptied: [],
  lostSessions: 0,
  sent: new Set(),
  spare: new Set(),
  keptIgnores: new Map(),
  keptFolders: new Map(),
  keptEdits: new Map(),
  keptSkills: new Map(),
  goneSkills: new Set(),
  putBack: new Set(),
  announced: new Set(),
  unsure: new Set(),
  steps: new Map(),
  commit: '',
  unfinished: new Map(),
  undecided: [],
  isUnsaved: false,
  isFailed: false,
  ...more,
});

describe('reportPush', () => {
  it('says nothing when nothing was replaced or left', () => {
    reportPush(state([], 0));
    expect(lines).toEqual([]);
  });

  it('names the replaced file, how to see its earlier versions, and the next command', () => {
    reportPush(state(["shared/skills/it's.md"], 1));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(
      "this machine's copy replaced 1 file that another machine may have changed: shared/skills/it's.md. ",
    );
    expect(lines[0]).toContain(`\`git -C '/r' log -p -- 'shared/skills/it'\\''s.md'\``);
    expect(lines[1]).toContain(
      "kept another machine's changes to 1 file; run `nomad pull` to get them",
    );
  });

  it('says how to restore or delete what stays of an emptied folder', () => {
    const emptied = [{ local: '/h/skills\u001b', repo: 'shared/skills', count: 1 }];
    reportPush(state([], 0, { emptied, lostSessions: 1 }));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('nothing you sync is left in /h/skills');
    expect(lines[0]).not.toContain('\u001b');
    expect(lines[0]).toContain('so push kept 1 file in the sync repo. To get them back, run');
    expect(lines[1]).toContain('so push kept 1 session file in the sync repo. To get them back');
  });

  it('says would in a dry run', () => {
    reportPush(state(['a'], 1), true);
    expect(lines[0]).toContain("this machine's copy would replace 1 file that");
    expect(lines[1]).toContain(
      "would keep another machine's changes to 1 file; push first, then run `nomad pull` to get them",
    );
  });

  it.each([
    [false, 'kept 2 files found in the sync repo but not on this machine. '],
    [true, 'would keep 2 files found'],
  ])('says what it kept without a record (dry run %s)', (dryRun, text) => {
    reportPush(state([], 0, { kept: 2, record: undefined }), dryRun);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(text);
    expect(lines[0]).toContain('nomad has no record yet of what this machine had');
    expect(lines[0]).toContain('comes back on the next pull; delete it again then.');
  });

  it('says nothing about kept files with a record, before the first push, or when there are none', () => {
    reportPush(state([], 0, { kept: 2 }));
    reportPush(state([], 0, { kept: 2, record: undefined, firstCommit: '' }));
    reportPush(state([], 0, { record: undefined }));
    expect(lines).toEqual([]);
  });

  it.each([
    [false, 'did not send 1 file: '],
    [true, 'would not send 1 file: '],
  ])('names a file git could not check, and what to do (dry run %s)', (dryRun, text) => {
    reportPush(state([], 0, { unchecked: ['shared/skills/x/a'] }), dryRun);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      `${text}shared/skills/x/a. There is a .gitignore above, and git could not`,
    );
    expect(lines[0]).toContain('Check that git works in /r, then push again');
  });

  it.each([
    [false, 'sent 1 skill again', 'kept 2 skills in the sync repo that you deleted here'],
    [
      true,
      'would send 1 skill again',
      'would keep 2 skills in the sync repo that you deleted here',
    ],
  ])('names skills that stay, with the changed file (dry run %s)', (dryRun, resent, spared) => {
    reportPush(state([], 0, { resent: ['x/a'], spared: ['y/b', 'z/c'] }), dryRun);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(resent);
    expect(lines[0]).toContain('a change on this machine: x/a. ');
    expect(lines[1]).toContain(spared);
    expect(lines[1]).toContain('a change on another machine: y/b, z/c. ');
  });

  it.each([
    [false, 'did not send'],
    [true, 'would not send'],
  ])('names what did not go out, and why (dry run %s)', (dryRun, text) => {
    reportPush(state([], 0, { unsent: ['x/a'], hidden: ['y/b', 'z/c'] }), dryRun);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(
      `${text} 2 files: y/b, z/c. Another machine's .gitignore hides them`,
    );
    expect(lines[1]).toContain(`${text} your version of 1 file, because another machine changed`);
    expect(lines[1]).toContain(': x/a. ');
  });

  it('uses the plural', () => {
    reportPush(state(['a', 'b'], 2));
    expect(lines[0]).toContain('replaced 2 files that');
    expect(lines[1]).toContain('changes to 2 files;');
  });
});

it('reportRemovals names each removed skill with unsent changes', () => {
  reportRemovals([], 'ts');
  // One the pull left in place after all.
  reportRemovals([[import.meta.filename]], 'ts');
  expect(lines).toEqual([]);
  reportRemovals(
    [
      [import.meta.filename, '/s/x/a'],
      ['/s/y/b', '/s/y/c'],
    ],
    'ts',
  );
  expect(lines[0]).toContain('removed 2 skills the sync repo does not have, with changes here');
  expect(lines[0]).toContain('/s/x/a, /s/y/b. Copies are in ');
});

it('names a file of two folders once when its .gitignore is missing', () => {
  const file = (path: string) => ({ path, abs: '/h/.claude/skills/x/p.md' });
  const freed = [file('shared/skills/x/p.md'), file('shared/extras/p/.claude/skills/x/p.md')];
  reportPush(state([], 0, { freed }));
  expect(lines[0]).toContain('did not send 1 file because');
});

describe('reportPull', () => {
  it('says nothing when nothing was kept', () => {
    reportPull(state([], 0));
    expect(lines).toEqual([]);
  });

  it('names the kept .gitignore, what it hides, and how to take the synced version', () => {
    const path = '/h/x/.gitignore';
    const more = { keptIgnores: new Map([[path, 2]]), putBack: new Set([path]) };
    reportPull(state([], 0, more));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('did not change this .gitignore: /h/x/.gitignore (hides 2 files). ');
    // It may be a new .gitignore of this machine, so no other machine is blamed.
    expect(lines[0]).toContain('The sync repo has a different version or none.');
    expect(lines[0]).not.toContain('nother machine');
    expect(lines[0]).toContain('move or delete those files, then run `nomad pull` again');
  });

  it('says would in a dry run, and counts several', () => {
    const keptIgnores = new Map([
      ['/a/.gitignore', 1],
      ['/b/.gitignore', 3],
    ]);
    reportPull(state([], 0, { keptIgnores, putBack: new Set(['/a/.gitignore']) }), true);
    expect(lines[0]).toContain(
      'would not change these 2 .gitignore files: /a/.gitignore (hides 1 file), /b/.gitignore (missing here, would show 3 files). ',
    );
  });

  it('names a folder that stays for private files, and how to take the synced version', () => {
    const keptFolders = new Map([
      [
        '/h/z\n',
        { files: ['/h/z/a\nb', '/h/z/.env'], isAtRisk: () => true, mayBeAtRisk: () => true },
      ],
    ]);
    reportPull(state([], 0, { keptFolders }));
    reportPull(state([], 0, { keptFolders }), true);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(
      String.raw`kept the folder /h/z\u000a. The sync repo has a link or a file in its place`,
    );
    expect(lines[0]).toContain(String.raw`or may be private: /h/z/a\u000ab, /h/z/.env. `);
    expect(lines[0]).toContain(
      'move or delete those files, then run `nomad pull`. If the folder has other files, do',
    );
    expect(lines[1]).toContain('would keep the folder /h/z');
  });

  it('says where git could not answer, and what to check', () => {
    reportPull(state([], 0, { unsure: new Set(['/h/skills']) }));
    expect(lines[0]).toContain('in /h/skills: git could not say which of them are private');
    expect(lines[0]).toContain('Check that git works in /r, then run `nomad pull` again');
  });
});

describe('nameList', () => {
  const names = (n: number): string[] => Array.from({ length: n }, (_, i) => `f${i}`);

  it('lists ten names and counts the rest', () => {
    expect(nameList(names(10))).toBe(names(10).join(', '));
    expect(nameList(names(12))).toBe(`${names(10).join(', ')} and 2 more`);
  });

  it('escapes a name that could forge output', () => {
    expect(nameList(['a\nb'])).toBe(String.raw`a\u000ab`);
  });
});

it('suggests no pull for newer files when one follows anyway', () => {
  reportPush(state([], 2));
  expect(lines).toEqual([expect.stringContaining("kept another machine's changes to 2 files")]);
  reportPush(state([], 2, { isBeforePull: true }));
  expect(lines).toHaveLength(1);
});
