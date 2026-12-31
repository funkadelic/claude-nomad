import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applySelective } from './remap.selective.ts';

describe('applySelective with a deleted .gitignore', () => {
  let root: string;
  let local: string;
  let dst: string;
  let rule: string;

  /** Send the deletion of the `.gitignore` and of `n.md`, in that order. */
  const send = (): number => {
    const deleted = ['.gitignore', 'n.md'].map((name) => join(local, name));
    return applySelective({ changed: new Set(), deleted }, local, dst);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nomad-selective-'));
    local = join(root, 'local');
    dst = join(root, 'repo', 'shared', 'projects', 'p');
    mkdirSync(dst, { recursive: true });
    rule = join(dst, '.gitignore');
    writeFileSync(rule, 'n.md\n');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('removes it along with the other deleted files', () => {
    writeFileSync(join(dst, 'n.md'), 'private\n');
    expect(send()).toBe(2);
    expect(existsSync(rule)).toBe(false);
    expect(existsSync(join(dst, 'n.md'))).toBe(false);
  });

  it('keeps it when the push stops before a file it hides is gone', () => {
    // A folder in place of the file cannot be removed as one.
    mkdirSync(join(dst, 'n.md'));
    expect(send).toThrow();
    expect(existsSync(rule)).toBe(true);
  });
});
