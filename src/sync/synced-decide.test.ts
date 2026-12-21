import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { decide, decideSkill, UNKNOWN, type SyncedRow } from './synced-decide.ts';

type Copy = Record<string, string>;
type Entries = Record<string, { base: string | undefined; mine: string } | undefined>;

const idOf = (content: string): string => `100644 ${content}`;
const entriesOf = (copy: Copy): Entries =>
  Object.fromEntries(Object.entries(copy).map(([f, c]) => [f, { base: idOf(c), mine: idOf(c) }]));

/** Plan a push of skill `t` and apply it: `here` and `there` are its two copies. */
function push(
  here: Copy,
  there: Copy,
  entries: Entries,
  opts: { hasRecord?: boolean; old?: ReadonlySet<string> } = {},
): { sent: Copy; rows: SyncedRow[]; notes: ReturnType<typeof decideSkill> } {
  const files = [...new Set([...Object.keys(here), ...Object.keys(there)])];
  const rows = files.map((f): SyncedRow => {
    const row = {
      rel: join('t', f),
      repoPath: f,
      abs: f,
      ids: f in here ? [idOf(here[f])] : [],
      theirs: f in there ? idOf(there[f]) : undefined,
      base: entries[f]?.base,
      mine: entries[f]?.mine,
    };
    return { ...row, verdict: decide(row) };
  });
  const wasSynced = (r: SyncedRow): boolean =>
    opts.old?.has(`${r.repoPath}:${here[r.repoPath]}`) === true;
  const notes = decideSkill('t', rows, opts.hasRecord !== false, wasSynced);
  const sent = { ...there };
  for (const { repoPath: f, verdict } of rows) {
    if (verdict === 'copy' || verdict === 'replace') sent[f] = here[f];
    if (verdict === 'delete') delete sent[f];
  }
  return { sent, rows, notes };
}

describe('decideSkill, when both machines changed the skill', () => {
  const BASE = { 'SKILL.md': '1', 'ref.md': '1', 'run.py': '1' };
  const was = entriesOf(BASE);
  const old = new Set(['SKILL.md:1', 'ref.md:1', 'run.py:1']);

  it.each<[string, Copy, Copy, Copy]>([
    [
      'keeps both changes when neither removed a file',
      { ...BASE, 'state.json': 'x' },
      { ...BASE, 'SKILL.md': '2', 'new.md': '2' },
      { ...BASE, 'SKILL.md': '2', 'new.md': '2', 'state.json': 'x' },
    ],
    [
      'takes the later one of a file both changed',
      { ...BASE, 'ref.md': 'mine' },
      { ...BASE, 'ref.md': '2', 'run.py': '2' },
      { ...BASE, 'ref.md': 'mine', 'run.py': '2' },
    ],
    [
      'keeps theirs when only their SKILL.md is new and a file is gone there',
      { ...BASE, 'state.json': 'x' },
      { 'SKILL.md': '2', 'run.py': '1' },
      { 'SKILL.md': '2', 'run.py': '1' },
    ],
    [
      'takes the later copy when both have a new SKILL.md and a file is gone there',
      { ...BASE, 'SKILL.md': 'mine' },
      { 'SKILL.md': '2', 'run.py': '1' },
      { ...BASE, 'SKILL.md': 'mine' },
    ],
    [
      'never replaces one with a SKILL.md by one without',
      { 'ref.md': 'mine' },
      { ...BASE, 'run.py': '2' },
      { ...BASE, 'run.py': '2' },
    ],
    [
      'leaves out a cache file when only that is new here',
      { ...BASE, [join('__pycache__', 'run.pyc')]: 'x' },
      {},
      {},
    ],
  ])('%s', (_name, here, there, after) => {
    expect(push(here, there, was, { old }).sent).toEqual(after);
  });

  it('removes a deleted skill together with its cache files', () => {
    const cache = join('__pycache__', 'run.pyc');
    expect(push({}, { ...BASE, [cache]: 'x' }, was, { old }).sent).toEqual({});
    expect(push({ [cache]: 'y' }, BASE, was, { old }).sent).toEqual({});
  });

  it('replaces a skill by a link that took its place here, and names what changed there', () => {
    const { rows, notes } = push({}, { ...BASE, 'ref.md': '2' }, was, { old });
    expect(notes.spared).toBe(join('t', 'ref.md'));
    const link = { rel: 't', repoPath: '', abs: '', ids: ['120000 x'], theirs: undefined };
    const all = rows.map((r) => ({ ...r, verdict: decide(r) }));
    const own: SyncedRow = { ...link, base: undefined, mine: undefined, verdict: 'copy' };
    const pipe: SyncedRow = { ...own, rel: join('t', 'pipe'), ids: [], verdict: 'keep' };
    decideSkill('t', [...all, own, pipe], true, () => false);
    expect(own.verdict).toBe('copy');
    expect(pipe.verdict).toBe('keep');
    expect(new Set(all.map((r) => r.verdict))).toEqual(new Set(['delete']));
  });

  it('keeps a file left different on purpose, and does not take its removal for a change', () => {
    const kept = { ...was, 'ref.md': { base: idOf('2'), mine: idOf('1') } };
    const there = { ...BASE, 'ref.md': '2' };
    expect(push({ ...BASE, 'run.py': 'mine' }, there, kept).sent).toEqual({
      ...there,
      'run.py': 'mine',
    });
    const rest = { 'SKILL.md': '1', 'run.py': '1' };
    expect(push(rest, there, kept).sent).toEqual(there);
  });

  it('leaves such a file alone even when this copy replaces the other whole', () => {
    const kept = { ...was, 'ref.md': { base: idOf('2'), mine: idOf('1') } };
    const { sent } = push(
      { 'SKILL.md': 'mine', 'ref.md': '1' },
      { ...BASE, 'ref.md': '2', 'new.md': '2' },
      kept,
      { old },
    );
    expect(sent).toEqual({ 'SKILL.md': 'mine', 'ref.md': '2' });
  });

  it('names new files that are not sent, with or without a record', () => {
    const there = { 'SKILL.md': '2', 'run.py': '1' };
    const here = { ...BASE, 'notes.md': 'mine' };
    expect(push(here, there, was, { old }).notes.unsent).toEqual([join('t', 'notes.md')]);
    const edited = { ...BASE, 'ref.md': 'mine' };
    const none = { hasRecord: false, old };
    const theirs = { 'SKILL.md': '2', 'ref.md': '1' };
    expect(push(edited, theirs, {}, none).notes.unsent).toEqual([join('t', 'ref.md')]);
  });

  it('sends a change here, and names a file only set back to an older version', () => {
    const here = { ...BASE, 'run.py': 'mine', 'ref.md': '0' };
    const { sent, notes } = push(here, { ...BASE, 'SKILL.md': '2' }, was, {
      old: new Set([...old, 'ref.md:0']),
    });
    expect(sent).toEqual({ ...BASE, 'SKILL.md': '2', 'run.py': 'mine' });
    expect(notes.unsent).toEqual([join('t', 'ref.md')]);
  });

  it('does not take a file put back here for one another machine removed', () => {
    const { sent } = push(
      { ...BASE, 'notes.md': '1', 'SKILL.md': 'mine' },
      { ...BASE, 'new.md': '2' },
      was,
      { old: new Set([...old, 'notes.md:1']) },
    );
    expect(sent).toEqual({ ...BASE, 'SKILL.md': 'mine', 'notes.md': '1', 'new.md': '2' });
  });

  it('sends a kept .gitignore along with a new skill in its folder', () => {
    const kept = { '.gitignore': { base: undefined, mine: idOf('p') } };
    const { sent, notes } = push({ '.gitignore': 'p', 'SKILL.md': 'n' }, {}, kept);
    expect(sent).toEqual({ '.gitignore': 'p', 'SKILL.md': 'n' });
    expect(notes.added).toBeUndefined();
  });

  it('sends a skill put back here on purpose after it was deleted everywhere', () => {
    expect(push(BASE, {}, {}, { old }).sent).toEqual(BASE);
  });

  it('without a record, leaves an old copy and does not bring back a deleted skill', () => {
    const none = { hasRecord: false, old };
    expect(push(BASE, { ...BASE, 'ref.md': '2' }, {}, none).sent['ref.md']).toBe('2');
    expect(push(BASE, {}, {}, none).sent).toEqual({});
    expect(push({ 'SKILL.md': 'own' }, {}, {}, none).sent).toEqual({ 'SKILL.md': 'own' });
  });
});

type Machine = { here: Copy; entries: Entries; hasRecord: boolean; edited: Set<string> };
type Pushed = ReturnType<typeof push>;

/** What a push of `m` did wrong to `before`, which only the other machines may have changed. */
function faultsOf(m: Machine, before: Copy, { sent, rows, notes }: Pushed): string[] {
  const wrong: string[] = [];
  const isReplaced = (r: SyncedRow): boolean => ['replace', 'delete'].includes(r.verdict);
  for (const f of ['SKILL.md', 'ref.md']) {
    const isTheirs = before[f] !== undefined && m.entries[f]?.base !== idOf(before[f]);
    if (sent[f] === before[f] || !isTheirs) continue;
    if (!rows.some((r) => r.repoPath === f && isReplaced(r))) wrong.push(`${f} not named`);
    if (m.edited.size === 0) wrong.push(`${f} replaced by an old copy`);
  }
  const [was, is] = [before, sent].map((copy) => Object.keys(copy).length > 0);
  if (is && sent['SKILL.md'] === undefined) wrong.push('part of a skill left');
  const isBack = !was && is && m.edited.size === 0;
  if (isBack && notes.resent === undefined) wrong.push('deleted skill came back');
  return wrong;
}

/** The entries `recordSynced` writes after a push. */
function entriesAfter(m: Machine, there: Copy, rows: SyncedRow[]): Entries {
  const entries: Entries = {};
  for (const { repoPath: f, verdict, isOld } of rows) {
    const isSame = there[f] !== undefined && there[f] === m.here[f];
    if (isSame) entries[f] = { base: idOf(there[f]), mine: idOf(there[f]) };
    else if (m.entries[f] !== undefined) entries[f] = m.entries[f];
    else if (verdict === 'leave' && isOld === true) {
      entries[f] = { base: UNKNOWN, mine: idOf(m.here[f]) };
    }
  }
  return entries;
}

/** One skill on three machines and in the sync repo. */
class World {
  there: Copy = { 'SKILL.md': '0', 'ref.md': '0' };
  readonly wrong: string[] = [];
  private readonly old = new Set(['SKILL.md:0', 'ref.md:0']);
  private count = 0;
  readonly machines = [0, 1, 2].map((): Machine => ({
    here: { ...this.there },
    entries: entriesOf(this.there),
    hasRecord: true,
    edited: new Set(),
  }));

  push(m: Machine): void {
    const pushed = push(m.here, this.there, m.entries, { old: this.old, hasRecord: m.hasRecord });
    this.wrong.push(...faultsOf(m, this.there, pushed));
    this.there = pushed.sent;
    for (const [f, c] of Object.entries(this.there)) this.old.add(`${f}:${c}`);
    m.entries = entriesAfter(m, this.there, pushed.rows);
    m.hasRecord = true;
    if (Object.entries(m.here).every(([f, c]) => this.there[f] === c)) m.edited.clear();
  }

  pull(m: Machine): void {
    const isGone = Object.keys(this.there).length === 0;
    if (isGone && m.hasRecord && Object.keys(m.entries).length === 0) return;
    m.here = { ...this.there };
    m.entries = entriesOf(this.there);
    m.hasRecord = true;
    m.edited.clear();
  }

  /** Change the skill on one machine, if it has it. */
  change(m: Machine, step: string): void {
    if (m.here['SKILL.md'] === undefined) return;
    const write = (f: string): void => {
      m.here[f] = String(++this.count);
    };
    // Neither running a skill nor losing the record is an edit.
    if (step === 'use') return write('state.json');
    if (step === 'cache') return write(join('__pycache__', 'x.pyc'));
    if (step === 'lose the record') {
      m.entries = {};
      m.hasRecord = false;
      return;
    }
    m.edited.add(step);
    if (step === 'delete') m.here = {};
    else if (step === 'remove ref.md') delete m.here['ref.md'];
    else write(step);
  }
}

const real = (copy: Copy): Copy =>
  Object.fromEntries(Object.entries(copy).filter(([f]) => !f.includes('__pycache__')));

/** Let every machine push and pull until nothing should change any more, then delete the skill. */
function settle(w: World): void {
  for (let round = 0; round < 2; round++) {
    for (const m of w.machines) {
      m.edited.add('settle');
      w.push(m);
    }
    for (const m of w.machines) w.pull(m);
  }
  const settled = JSON.stringify(w.there);
  for (const m of w.machines) w.push(m);
  if (JSON.stringify(w.there) !== settled) w.wrong.push('never settles');
  for (const m of w.machines) expect(real(m.here)).toEqual(real(w.there));
  w.machines[1].here = {};
  w.push(w.machines[1]);
  for (const m of w.machines) w.pull(m);
  for (const m of w.machines) w.push(m);
  if (Object.keys(w.there).length > 0) w.wrong.push('cannot be deleted');
}

it('random pushes and pulls by three machines leave no part of a skill and lose nothing silently', () => {
  const changes = [
    'SKILL.md',
    'ref.md',
    'remove ref.md',
    'delete',
    'use',
    'cache',
    'lose the record',
  ];
  const steps = [...changes, 'push', 'push', 'push', 'pull', 'pull', 'pull'];
  // A fixed seed, so a failure can be repeated.
  let seed = 1;
  const random = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const wrong = new Set<string>();
  for (let game = 0; game < 4000; game++) {
    const w = new World();
    for (let i = 3 + random(12); i > 0; i--) {
      const m = w.machines[random(3)];
      const step = steps[random(steps.length)];
      if (step === 'push') w.push(m);
      else if (step === 'pull') w.pull(m);
      else w.change(m, step);
    }
    settle(w);
    for (const fault of w.wrong) wrong.add(fault);
  }
  expect([...wrong]).toEqual([]);
});
