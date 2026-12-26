import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cutOffs } from './synced-cut.ts';
import { gitInit, gitOut } from '../test-support/git.ts';

let repo: string;
let made = 0;

/** Store `content` in git. Returns its id. */
const store = (content: string | Buffer): string => {
  writeFileSync(join(repo, 'blob'), content);
  return `100644 ${gitOut(['hash-object', '-w', '--no-filters', 'blob'], repo)}`;
};
/** Whether a local file with `content` is cut off, compared with the versions `wanted`. */
const isCut = (
  content: string | Buffer,
  ...wanted: (string | undefined)[]
): boolean | undefined => {
  const abs = join(repo, `file${made++}`);
  writeFileSync(abs, content);
  return cutOffs(repo, [{ abs, repoPath: 'f', wanted }])[0];
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'nomad-cut-'));
  gitInit(repo);
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('cutOffs', () => {
  it('knows the start of a version, also in a file of more than 64 MiB', () => {
    const large = Buffer.alloc(65 * 1024 * 1024, 'abcdefg\n');
    const id = store(large);
    expect(isCut(large.subarray(0, -10), id)).toBe(true);
    expect(isCut(large, id)).toBe(false);
  });

  it('does not count the line endings that git converts', () => {
    const id = store('one\ntwo\n');
    expect(isCut('one\r\ntw', id)).toBe(true);
    expect(isCut('one\r\ntwo\r\n', id)).toBe(false);
    expect(isCut('one\ntw', store('one\r\ntwo\r\n'))).toBe(true);
  });

  it('knows a file that only lost a carriage return at its end', () => {
    expect(isCut('one', store('one\r'))).toBe(true);
    expect(isCut('one\r', store('one\r'))).toBe(false);
    // Another line ending, not a part.
    expect(isCut('one\r', store('one'))).toBe(false);
  });

  it('cannot tell without all versions, unless the file is the start of another', () => {
    const [id, gone] = [store('one two\n'), `100644 ${'1'.repeat(40)}`];
    expect(isCut('other\n', undefined, id)).toBe(false);
    expect(isCut('other\n', id, gone)).toBeUndefined();
    expect(isCut('one', gone, id)).toBe(true);
  });

  it('answers for each file, and not for a folder', () => {
    const id = store('one two\n');
    const paths = ['a', 'b', 'c'].map((name) => join(repo, name));
    writeFileSync(paths[0], 'one');
    mkdirSync(paths[1]);
    writeFileSync(paths[2], 'two');
    const files = paths.map((abs) => ({ abs, repoPath: 'f', wanted: [id] }));
    expect(cutOffs(repo, files)).toEqual([true, false, false]);
  });
});
