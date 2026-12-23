import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { type Host, makeWorld, runNomad } from '../test-support/world.ts';

/** Whether `bin` runs on this machine; push needs both git and gitleaks. */
const hasBinary = (bin: string, arg: string): boolean => {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

// Each case chains several real nomad, git and gitleaks subprocesses.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const canRun =
  process.platform !== 'win32' && hasBinary('git', '--version') && hasBinary('gitleaks', 'version');

// On native Windows the sync repo holds copies, and those are removed instead.
describe.skipIf(!canRun)('a private file in a folder that is a link into the sync repo', () => {
  let tmp: string;
  let origin: string;
  let a: Host;
  let b: Host;
  let commands: string;

  /** Run nomad and expect success; returns everything it printed. */
  const nomad = (h: Host, ...args: string[]): string => {
    const r = runNomad(h, args);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return r.stdout + r.stderr;
  };
  const inOrigin = (): string[] =>
    gitOut(['ls-tree', '-r', '--name-only', 'main', '--', 'shared/'], origin).split('\n');
  const listOf = (h: Host): string => join(h.repo, '.git', 'info', 'nomad-private');

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-exposed-'));
    const world = makeWorld(tmp);
    origin = world.origin;
    pushUpstreamChange(origin, tmp, 'shared/settings.base.json', '{}\n', 'base');
    pushUpstreamChange(origin, tmp, 'path-map.json', '{"projects":{}}\n', 'map');
    pushUpstreamChange(origin, tmp, 'shared/commands/.gitignore', '*.local.*\n', 'rule');
    a = world.makeHost('host-a');
    b = world.makeHost('host-b');
    for (const h of [a, b]) mkdirSync(h.claudeHome);
    nomad(a, 'pull');
    nomad(b, 'pull');
    commands = join(a.claudeHome, 'commands');
    writeFileSync(join(commands, 'my.local.md'), 'private\n');
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it.each([
    ['deletes the .gitignore', null, [['push']]],
    ['excepts the file', '*.local.*\n!my.local.md\n', [['pull'], ['push']]],
    ['drops the rule', 'other\n', [['sync']]],
    ['drops the rule', 'other\n', [['push', '--dry-run'], ['push']]],
  ])('stays here when another machine %s (%#)', (_what, rules, runs) => {
    applyFiles(join(b.claudeHome, 'commands'), { '.gitignore': rules });
    nomad(b, 'push');
    writeFileSync(join(commands, 'new.md'), 'new\n');

    const said = runs.map((args) => nomad(a, ...args)).at(-1);

    expect(inOrigin()).toContain('shared/commands/new.md');
    expect(inOrigin()).not.toContain('shared/commands/my.local.md');
    expect(said).toContain(
      'did not send 1 private file or folder that a .gitignore no longer hides: shared/commands/my.local.md.',
    );
    expect(said).toContain(`delete its line in ${listOf(a)}, then push again`);
    // The list of what was sent has the one file, not the other.
    expect(said).not.toMatch(/add.*my\.local\.md/);
    expect(readFileSync(join(commands, 'my.local.md'), 'utf8')).toBe('private\n');
  });

  it.each([[['push']], [['pull']], [['pull', '--dry-run']]])(
    'is saved and named when %j brings another one with its name',
    (args) => {
      applyFiles(join(b.claudeHome, 'commands'), { '.gitignore': null, 'my.local.md': 'theirs\n' });
      nomad(b, 'push');

      const said = nomad(a, ...args);

      expect(said).toContain('replaced or removed 1 file');
      const copies = /Your version is in (\S+)\. /.exec(said)?.[1] ?? '';
      // Pull names its backup folder at the start.
      const ts = /backup=([\d-]+)/.exec(said)?.[1] ?? '[\\d-]+';
      expect(copies).toMatch(new RegExp(`/${ts}/repo$`));
      const saved = readFileSync(join(copies, 'shared', 'commands', 'my.local.md'), 'utf8');
      expect(saved).toBe('private\n');
      expect(readFileSync(join(commands, 'my.local.md'), 'utf8')).toBe('theirs\n');
      // It is a shared file from now on.
      writeFileSync(join(commands, 'my.local.md'), 'edited\n');
      nomad(a, 'push');
      expect(gitOut(['show', 'main:shared/commands/my.local.md'], origin)).toBe('edited');
    },
  );

  it('stays here on later pushes until its line is deleted', () => {
    // A name push refuses must not stop it either, as the file is not sent.
    const blocked = 'settings.local.json';
    writeFileSync(join(commands, blocked), '{}\n');
    applyFiles(join(b.claudeHome, 'commands'), { '.gitignore': null });
    nomad(b, 'push');
    expect(nomad(a, 'push', '--dry-run')).toContain('would not send 2 private files or folders');
    expect(nomad(a, 'push')).toContain('nothing to commit');
    writeFileSync(join(commands, 'new.md'), 'new\n');
    nomad(a, 'push');
    expect(inOrigin()).not.toContain('shared/commands/my.local.md');

    writeFileSync(listOf(a), `shared/commands/${blocked}\n`);
    expect(nomad(a, 'push')).toContain('did not send 1 private file or folder');

    expect(inOrigin()).toContain('shared/commands/my.local.md');
  });

  it('is sent when the rule is removed on this machine', () => {
    applyFiles(commands, { '.gitignore': null });
    expect(nomad(a, 'push')).not.toContain('private file');
    expect(inOrigin()).toContain('shared/commands/my.local.md');
  });

  it.each(['push', 'pull'])('%s holds no copy whose rule was removed on this machine', (cmd) => {
    const skill = 'shared/skills/tool';
    const files = { 'SKILL.md': 'x\n', key: 'mine\n' };
    pushUpstreamChange(origin, tmp, `${skill}/SKILL.md`, 'x\n', 'skill');
    pushUpstreamChange(origin, tmp, `${skill}/.gitignore`, 'key\n', 'rule');
    nomad(a, 'pull');
    // As an older nomad left it: a copy in the sync repo that the rule there hides.
    applyFiles(join(a.repo, skill), { key: 'mine\n' });
    applyFiles(join(a.claudeHome, 'skills', 'tool'), { ...files, '.gitignore': null });
    pushUpstreamChange(origin, tmp, `${skill}/.gitignore`, 'other\n', 'no rule');

    expect(nomad(a, cmd, '--dry-run')).not.toContain('private file or folder');

    expect(existsSync(join(a.repo, skill, 'key'))).toBe(true);
    expect(existsSync(listOf(a))).toBe(false);
  });

  it('stays here in a skill that is a link to its own synced copy', () => {
    const skill = 'shared/skills/tool';
    pushUpstreamChange(origin, tmp, `${skill}/SKILL.md`, 'x\n', 'skill');
    pushUpstreamChange(origin, tmp, `${skill}/.gitignore`, 'key\n', 'rule');
    nomad(a, 'pull');
    const local = join(a.claudeHome, 'skills', 'tool');
    rmSync(local, { recursive: true });
    symlinkSync(join(a.repo, skill), local);
    writeFileSync(join(local, 'key'), 'private\n');
    pushUpstreamChange(origin, tmp, `${skill}/.gitignore`, 'other\n', 'no rule');

    nomad(a, 'push');
    writeFileSync(join(commands, 'new.md'), 'new\n');
    nomad(a, 'push');

    expect(inOrigin()).toContain('shared/commands/new.md');
    expect(inOrigin()).not.toContain(`${skill}/key`);
    expect(existsSync(join(local, 'key'))).toBe(true);
  });
});
