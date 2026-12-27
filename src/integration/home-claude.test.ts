import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { asWindows, canPush, runAsWindows } from '../test-support/two-hosts.ts';
import { makeWorld, type Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let tmp: string;
let origin: string;
let a: Host;
let b: Host;

const inOrigin = (path: string): string[] =>
  ['shared', 'shared/extras/home/.claude'].map((folder) => {
    const isThere = gitOut(['ls-tree', 'main', '--', `${folder}/${path}`], origin) !== '';
    return isThere ? gitOut(['show', `main:${folder}/${path}`], origin) : 'gone';
  });

describe.skipIf(!canPush)('a home folder that is a project, on two machines', () => {
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-home-'));
    const world = makeWorld(tmp);
    origin = world.origin;
    [a, b] = ['host-a', 'host-b'].map((name) => {
      const host = world.makeHost(name);
      return { ...host, env: { ...host.env, TEMP: tmp, TMP: tmp } };
    });
    const projects = { home: { 'host-a': a.home, 'host-b': b.home } };
    const files = {
      'path-map.json': JSON.stringify({ projects, extras: { home: ['.claude'] } }),
      'shared/settings.base.json': '{}\n',
      'shared/commands/c.md': '1\n',
      'shared/commands/d.md': '1\n',
    };
    for (const [path, text] of Object.entries(files)) {
      pushUpstreamChange(origin, tmp, path, text, 'seed');
    }
    for (const h of [a, b]) {
      g(['pull', '-q', '--rebase'], h.repo);
      mkdirSync(h.claudeHome);
      asWindows(h, 'pull');
    }
    applyFiles(a.claudeHome, { 'skills/s/SKILL.md': '1\n' });
    asWindows(a, 'push');
    asWindows(b, 'pull');
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it('keeps the copy that older versions read equal to shared/', () => {
    expect(inOrigin('commands/d.md')).toEqual(['1', '1']);
    applyFiles(a.claudeHome, { 'commands/c.md': 'a\n', 'skills/s/SKILL.md': 'a\n' });
    asWindows(a, 'push');
    applyFiles(b.claudeHome, {
      'commands/c.md': 'b\n',
      'commands/d.md': null,
      'skills/s/SKILL.md': 'b\n',
    });
    // Not in the copy yet, as if from a machine that does not sync the home folder.
    pushUpstreamChange(origin, tmp, 'shared/commands/e.md', 'e\n', 'other');
    asWindows(b, 'push', '--dry-run');
    expect(gitOut(['status', '--porcelain'], b.repo)).toBe('');
    asWindows(b, 'push');
    expect(inOrigin('commands/e.md')).toEqual(['e', 'e']);
    for (const path of ['commands/c.md', 'skills/s/SKILL.md']) {
      expect(inOrigin(path)).toEqual(['b', 'b']);
    }
    expect(inOrigin('commands/d.md')).toEqual(['gone', 'gone']);
    expect(asWindows(a, 'pull')).not.toContain('differs');
    expect(asWindows(a, 'push')).not.toMatch(/kept|replaced/);
  });

  it('keeps an edit to a folder shared lately when a machine with the old files pushes', () => {
    applyFiles(a.claudeHome, { 'rules/r.md': '1\n' });
    asWindows(a, 'push');
    asWindows(b, 'pull');
    applyFiles(b.claudeHome, { 'rules/own.md': 'b\n' });
    asWindows(a, 'adopt', 'rules');
    applyFiles(a.claudeHome, { 'rules/r.md': '2\n' });
    asWindows(a, 'push');
    expect(inOrigin('rules/r.md')).toEqual(['2', '2']);
    expect(asWindows(b, 'push')).not.toContain('replaced');
    expect(inOrigin('rules/r.md')).toEqual(['2', '2']);
    expect(inOrigin('rules/own.md')).toEqual(['b', 'b']);
  });

  it('does not scan the copy of a staged file that is private now in a dry run', () => {
    const token = `token = "${['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_')}"\n`;
    applyFiles(a.claudeHome, { 'skills/s/x.md': token });
    expect(runAsWindows(a, ['push', '--dry-run'], 5)).toContain('gitleaks detected secrets');
    runAsWindows(a, ['push'], 5);
    rmSync(join(a.repo, 'shared', 'extras', 'home', '.claude', 'skills', 's', 'x.md'));
    // The rule hides itself, so it is not sent, and only the clean-up can leave the file out.
    applyFiles(a.claudeHome, { 'skills/s/.gitignore': '*\n' });
    expect(asWindows(a, 'push', '--dry-run')).not.toContain('x.md');
    asWindows(a, 'push');
    expect(inOrigin('skills/s/x.md')).toEqual(['gone', 'gone']);
  });
});
