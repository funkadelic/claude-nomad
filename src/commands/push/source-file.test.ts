import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PathMap } from '../../core/config.ts';
import { encodePath } from '../../core/utils.json.ts';
import type { Finding } from './gitleaks.scan.ts';

const at = (file: string): Finding => ({
  RuleID: 'r',
  File: file,
  StartLine: 1,
  StartColumn: 1,
  EndColumn: 2,
  Match: 'REDACTED',
  Fingerprint: file,
});

describe('the file a stopped push names', () => {
  let root: string;
  let repo: string;
  let proj: string;
  let map: PathMap;

  /** Make an empty file. */
  function put(path: string): string {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    return path;
  }

  /** Where each kind of file is on this machine. */
  const locals = (): Record<string, string> => ({
    'shared/projects/p/memory/n.md': join(
      root,
      '.claude/projects',
      encodePath(proj),
      'memory/n.md',
    ),
    'shared/skills/k/SKILL.md': join(root, '.claude/skills/k/SKILL.md'),
    'shared/extras/p/.planning/n.md': join(proj, '.planning/n.md'),
    'shared/projects/p/s1/tool-results/o.txt': join(
      root,
      '.claude/projects',
      encodePath(proj),
      's1/tool-results/o.txt',
    ),
    'shared/projects/p/s1/subagents/a.jsonl': join(
      root,
      '.claude/projects',
      encodePath(proj),
      's1/subagents/a.jsonl',
    ),
    'shared/rules/r.md': join(root, '.claude/rules/r.md'),
    'shared/mine/x.md': join(root, '.claude/mine/x.md'),
  });

  /** The text of a push that stopped on `file`. */
  async function said(file: string): Promise<string> {
    const { buildSessionAwareFatal } = await import('./gitleaks.ts');
    return buildSessionAwareFatal(new Map(), [at(file)]);
  }

  beforeEach(() => {
    vi.resetModules();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'nomad-source-file-')));
    repo = join(root, 'claude-nomad');
    proj = join(root, 'work', 'p');
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, root);
    vi.stubEnv('NOMAD_REPO', repo);
    vi.stubEnv('NOMAD_HOST', 'test-host');
    map = {
      projects: { p: { 'test-host': proj } },
      extras: { p: ['.planning'] },
      sharedDirs: ['mine'],
    };
    mkdirSync(repo);
    writeFileSync(join(repo, 'path-map.json'), JSON.stringify(map));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    'shared/projects/p/memory/n.md',
    'shared/skills/k/SKILL.md',
    'shared/extras/p/.planning/n.md',
  ])('is the local one for %s, which the menu can redact too', async (file) => {
    const local = put(locals()[file]);
    const text = await said(file);
    expect(text).toContain(`Remove the secret from ${local} yourself.`);
    expect(text).toContain('nomad push in a terminal, which can redact it');
    expect(text).not.toContain('git diff');
  });

  it.each(['shared/projects/p/s1/tool-results/o.txt', 'shared/projects/p/s1/subagents/a.jsonl'])(
    'is the local one for %s, next to the commands for the session',
    async (file) => {
      const local = put(locals()[file]);
      const text = await said(file);
      expect(text).toContain('nomad drop-session s1  (or: nomad redact s1)');
      expect(text).toContain(`Or remove the secret from ${local} yourself.`);
    },
  );

  it.each([
    ['linux', 'shared/rules/r.md', false],
    ['win32', 'shared/rules/r.md', true],
    ['win32', 'shared/mine/x.md', true],
  ])('on %s for %s is the local one: %3$s', async (platform, file, isLocal) => {
    const local = put(locals()[file]);
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform);
    const text = await said(file);
    expect(text).toContain(
      `Remove the secret from ${isLocal ? local : join(repo, file)} yourself.`,
    );
    expect(text).not.toContain('in a terminal');
  });

  it.each([
    'shared/projects/p/memory/n.md',
    'shared/projects/other/memory/n.md',
    'shared/extras/p/.claude/n.md',
    'shared/settings.base.json',
    'hosts/test-host.json',
  ])('is the one in the sync repo for %s when this machine has no copy', async (file) => {
    const text = await said(file);
    expect(text).toContain(`Remove the secret from ${join(repo, file)} yourself.`);
    expect(text).not.toContain('in a terminal');
  });

  it('is the one in the sync repo when path-map.json cannot be read', async () => {
    writeFileSync(join(repo, 'path-map.json'), '{');
    put(locals()['shared/projects/p/memory/n.md']);
    const file = 'shared/projects/p/memory/n.md';
    expect(await said(file)).toContain(`Remove the secret from ${join(repo, file)} yourself.`);
  });
});
