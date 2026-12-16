import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stubPlatform } from '../test-support/platform.ts';
import { isStarterContent, keepsOwnFiles } from './starter-content.ts';

const PLACEHOLDER =
  '<!-- claude-nomad shared CLAUDE.md; symlinked into ~/.claude/CLAUDE.md by nomad pull -->\n';

describe('isStarterContent', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nomad-starter-'));
    path = join(dir, 'entry');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['the placeholder', PLACEHOLDER, true],
    ['the placeholder with CRLF', PLACEHOLDER.replace('\n', '\r\n'), true],
    ['the placeholder plus a line of the user', `${PLACEHOLDER}# mine\n`, false],
    ['the placeholder and more on its line', `${PLACEHOLDER.trim()} Be brief. <!-- x -->\n`, false],
    ['a file of the user', '# mine\n', false],
    ['an empty file', '', false],
  ])('a file holding %s', (_l, text, expected) => {
    writeFileSync(path, text);
    expect(isStarterContent(path)).toBe(expected);
  });

  it.each([
    ['nothing', [], true],
    ['an empty .gitkeep', [['.gitkeep', '']], true],
    ['a .gitkeep with text in it', [['.gitkeep', 'note']], false],
    ['one other file', [['c.md', '']], false],
    [
      'a .gitkeep and another file',
      [
        ['.gitkeep', ''],
        ['c.md', 'x'],
      ],
      false,
    ],
  ])('a folder holding %s', (_l, files, expected) => {
    mkdirSync(path);
    for (const [name, text] of files) writeFileSync(join(path, name), text);
    expect(isStarterContent(path)).toBe(expected);
  });

  it('is false for a missing path', () => {
    expect(isStarterContent(path)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is false for a symlink to starter content', () => {
    const target = join(dir, 'target');
    writeFileSync(target, PLACEHOLDER);
    symlinkSync(target, path);
    expect(isStarterContent(path)).toBe(false);
  });
});

describe('keepsOwnFiles', () => {
  let dir: string;
  let local: string;
  let shared: string;
  let stderr: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nomad-starter-'));
    local = join(dir, 'local.md');
    shared = join(dir, 'shared.md');
    writeFileSync(shared, PLACEHOLDER);
    stderr = '';
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      stderr += a.join(' ');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['linux', 'run `nomad adopt CLAUDE.md`, then `nomad push`'],
    ['win32', 'To share yours, run `nomad push`'],
  ] as const)('keeps a real file and gives the %s advice', (platform, advice) => {
    writeFileSync(local, '# mine\n');
    const real = process.platform;
    stubPlatform(platform);
    try {
      expect(keepsOwnFiles('CLAUDE.md', local, shared)).toBe(true);
    } finally {
      stubPlatform(real);
    }
    expect(stderr).toContain(advice);
  });

  it('lets a pull go ahead when there is nothing of the user to lose', () => {
    expect(keepsOwnFiles('CLAUDE.md', local, shared)).toBe(false);
    writeFileSync(local, PLACEHOLDER);
    expect(keepsOwnFiles('CLAUDE.md', local, shared)).toBe(false);
    expect(stderr).toBe('');
  });

  it('lets a pull go ahead when the shared copy has real content', () => {
    writeFileSync(local, '# mine\n');
    writeFileSync(shared, '# theirs\n');
    expect(keepsOwnFiles('CLAUDE.md', local, shared)).toBe(false);
  });
});
