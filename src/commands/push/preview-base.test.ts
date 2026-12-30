// Runs real git through the fixtures (execFileSync), so it belongs in the bounded project.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../../test-support/synced.ts';
import { addBase } from './preview-base.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const S = 'shared/projects/p';

describe('addBase', () => {
  let tmp: string;
  let tree: string;
  let w: SyncedWorld;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-preview-base-'));
    tree = join(tmp, 'tree');
    mkdirSync(tree);
    w = makeSyncedWorld(tmp);
    w.upstream({
      [`${S}/same.jsonl`]: 'a\n',
      [`${S}/more.jsonl`]: 'a\n',
      [`${S}/cr.jsonl`]: 'a\n',
    });
    w.rebase();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Files with something new in them, once `files` are staged on top of the base. */
  function changed(files: Record<string, string>): string[] {
    applyFiles(tree, files);
    addBase(w.repo, tree);
    if (!existsSync(join(tree, '.git'))) return ['no base'];
    g(['add', '-A'], tree);
    const out = gitOut(['diff', '--cached', '--name-only', 'HEAD'], tree);
    return out === '' ? [] : out.split('\n');
  }

  it('leaves out synced files, but for those git could store differently', () => {
    const files = { same: 'a\n', more: 'a\nb\n', cr: 'a\r\n', new: 'a\n' };
    const paths = Object.entries(files).map(([name, text]) => [`${S}/${name}.jsonl`, text]);
    expect(changed(Object.fromEntries(paths) as Record<string, string>)).toEqual(
      ['cr', 'more', 'new'].map((name) => `${S}/${name}.jsonl`),
    );
  });

  it('lets git convert line endings, as the rules of a scan can depend on them', () => {
    const config = join(tmp, 'gitconfig');
    writeFileSync(config, '[core]\n\tautocrlf = true\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    applyFiles(tree, { [`${S}/cr.jsonl`]: 'b\r\n' });
    addBase(w.repo, tree);
    const env = { ...process.env };
    execFileSync('git', ['add', '-A'], { cwd: tree, env, stdio: 'ignore' });
    const stored = execFileSync('git', ['show', `:${S}/cr.jsonl`], { cwd: tree, env });
    expect(stored.toString()).toBe('b\n');
  });

  it.skipIf(process.platform === 'win32')('compares a link by its target', () => {
    mkdirSync(join(tree, 'shared'));
    symlinkSync('to', join(tree, 'shared', 'l'));
    w.upstreamEdit((clone) => symlinkSync('to', join(clone, 'shared', 'l')));
    w.rebase();
    expect(changed({})).toEqual([]);
  });

  it.each(['staged', 'synced', 'left in the sync repo'])(
    'gives no base with a .gitattributes in a synced folder: %s',
    (where) => {
      const rules = { 'shared/skills/x/.gitattributes': '* text\n' };
      if (where === 'staged') applyFiles(tree, rules);
      if (where === 'left in the sync repo') applyFiles(w.repo, rules);
      if (where === 'synced') {
        w.upstream(rules);
        w.rebase();
        rmSync(join(w.repo, 'shared', 'skills'), { recursive: true });
      }
      expect(changed({ [`${S}/same.jsonl`]: 'a\n' })).toEqual(['no base']);
    },
  );

  it('gives no base when git converts a file, but one for other rules', () => {
    const rules = (text: string): void => applyFiles(w.repo, { '.gitattributes': text });
    rules('*.jsonl working-tree-encoding=UTF-16\n');
    expect(changed({ [`${S}/same.jsonl`]: 'a\n' })).toEqual(['no base']);
    rules('* text eol=lf\n');
    expect(changed({})).toEqual([]);
  });

  it('gives no base without a sync repo of git, or before the first commit', () => {
    rmSync(join(w.repo, '.git'), { recursive: true });
    expect(changed({ [`${S}/same.jsonl`]: 'a\n' })).toEqual(['no base']);
    g(['init', '-q'], w.repo);
    expect(changed({})).toEqual(['no base']);
  });

  it('leaves a submodule in the sync repo out of the comparison', () => {
    const commit = gitOut(['rev-parse', 'HEAD'], w.repo);
    g(['update-index', '--add', '--cacheinfo', `160000,${commit},shared/sub`], w.other);
    g(['commit', '-q', '-m', 'sub'], w.other);
    g(['push', '-q'], w.other);
    w.rebase();
    expect(changed({ [`${S}/same.jsonl`]: 'a\n' })).toEqual([]);
  });
});
