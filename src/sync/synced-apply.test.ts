import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { nameList, reportPush } from './synced-apply.ts';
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
const state = (replaced: string[], left: number): SyncedState => ({
  repo: '/r',
  firstCommit: 'c',
  theirs: new Map(),
  record: {},
  autocrlf: 'false',
  modes: true,
  replaced,
  left,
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

  it('says would in a dry run', () => {
    reportPush(state(['a'], 1), true);
    expect(lines[0]).toContain("this machine's copy would replace 1 file that");
    expect(lines[1]).toContain("would keep another machine's changes to 1 file;");
  });

  it('uses the plural', () => {
    reportPush(state(['a', 'b'], 2));
    expect(lines[0]).toContain('replaced 2 files that');
    expect(lines[1]).toContain('changes to 2 files;');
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
