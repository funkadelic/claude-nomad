import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ALWAYS_NEVER_SYNC } from '../src/core/config.ts';
import { isRootSkillExcluded } from '../src/sync/skills-sync.ts';

const HOOK = resolve('.claude-plugin/nomad-plugin/hooks/unsynced-hint.mjs');

describe('unsynced-hint plugin hook', () => {
  let home: string;
  let repo: string;

  const env = (): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: home,
    USERPROFILE: home,
    NOMAD_REPO: '',
  });
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: env() });
  const put = (root: string, name: string, text = 'one\n'): void => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const skills = (): string => join(home, '.claude', 'skills');
  const commit = (): void => {
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'sync');
  };
  /** What the user sees after a reply, or null for nothing. */
  const run = (session = 's1'): string | null => {
    const input = JSON.stringify({ session_id: session });
    const out = execFileSync(process.execPath, [HOOK], { encoding: 'utf8', env: env(), input });
    return out === '' ? null : (JSON.parse(out) as { systemMessage: string }).systemMessage;
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'nomad-hint-'));
    repo = join(home, 'claude-nomad');
    mkdirSync(repo);
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    put(repo, 'shared/.gitignore', '__pycache__/\n');
    put(repo, 'shared/statusline.cjs');
    put(repo, 'shared/skills/mine/SKILL.md');
    put(repo, 'hosts/here.json', '{}');
    put(repo, 'path-map.json', '{}');
    put(skills(), 'mine/SKILL.md');
    commit();
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('says nothing when all is synced', () => {
    expect(run()).toBeNull();
  });

  it('names a changed shared file once, and again after a push and a new edit', () => {
    appendFileSync(join(repo, 'shared/statusline.cjs'), 'two\n');
    expect(run()).toBe(
      'nomad: statusline.cjs changed and is not synced yet. Run `nomad push` to send it.',
    );
    expect(run()).toBeNull();
    commit();
    expect(run()).toBeNull();
    appendFileSync(join(repo, 'shared/statusline.cjs'), 'three\n');
    expect(run()).toContain('statusline.cjs');
  });

  it('names only what is new since the last hint', () => {
    appendFileSync(join(repo, 'hosts/here.json'), '\n');
    expect(run()).toContain('hosts/here.json');
    appendFileSync(join(repo, 'path-map.json'), '\n');
    const second = run();
    expect(second).toContain('path-map.json');
    expect(second).not.toContain('here.json');
  });

  it('leaves out sessions and project files', () => {
    put(repo, 'shared/projects/app/a.jsonl');
    put(repo, 'shared/extras/app/.planning/STATE.md');
    expect(run()).toBeNull();
  });

  it.each([
    ['edited', () => put(skills(), 'mine/SKILL.md', 'two\n'), 'skills/mine/SKILL.md'],
    ['added', () => put(skills(), 'new/SKILL.md'), 'skills/new/SKILL.md'],
  ])('names a skill file that was %s', (_what, change, name) => {
    change();
    expect(run()).toContain(`nomad: ${name} changed`);
  });

  it('says nothing about skills that another machine changed, added or deleted', () => {
    put(repo, 'shared/skills/mine/SKILL.md', 'newer\n');
    put(repo, 'shared/skills/theirs/SKILL.md');
    commit();
    expect(run()).toBeNull();
    rmSync(join(repo, 'shared/skills/mine'), { recursive: true });
    commit();
    expect(run()).toBeNull();
  });

  it('names a file in a commit that was not sent', () => {
    execFileSync('git', ['init', '-q', '--bare', join(home, 'origin.git')], { env: env() });
    git('remote', 'add', 'origin', join(home, 'origin.git'));
    git('push', '-qu', 'origin', 'HEAD');
    appendFileSync(join(repo, 'shared/statusline.cjs'), 'two\n');
    commit();
    expect(run()).toContain('statusline.cjs');
    git('push', '-q');
    expect(run('s2')).toBeNull();
  });

  it('tells each session once', () => {
    appendFileSync(join(repo, 'shared/statusline.cjs'), 'two\n');
    expect(run('s1')).not.toBeNull();
    expect(run('s2')).not.toBeNull();
    expect(run('s1')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('leaves out links, and still names other files', () => {
    renameSync(join(repo, 'shared/skills/mine'), join(repo, 'shared/real'));
    symlinkSync('../real', join(repo, 'shared/skills/mine'));
    commit();
    put(skills(), 'mine/SKILL.md', 'two\n');
    symlinkSync('SKILL.md', join(skills(), 'mine/link.md'));
    put(skills(), 'new/SKILL.md');
    appendFileSync(join(repo, 'shared/statusline.cjs'), 'two\n');
    const said = run();
    expect(said).toMatch(/^nomad: statusline.cjs, /);
    expect(said).toContain('skills/new/SKILL.md');
    expect(said).not.toContain('link.md');
  });

  it('is what the plugin runs after a reply', () => {
    const file = '.claude-plugin/nomad-plugin/hooks/hooks.json';
    const { hooks } = JSON.parse(readFileSync(file, 'utf8')) as {
      hooks: { Stop: { hooks: object[] }[] };
    };
    expect(hooks.Stop[0].hooks[0]).toMatchObject({
      command: 'node',
      args: ['${CLAUDE_PLUGIN_ROOT}/hooks/unsynced-hint.mjs'],
    });
  });

  it('counts the files it does not name', () => {
    for (const n of [1, 2, 3, 4, 5]) put(skills(), `mine/${n}.md`);
    expect(run()).toMatch(/^nomad: (?:\S+, ){2}\S+ and 2 more changed and are not synced yet\./);
  });

  it('leaves out skill files that nomad never sends', () => {
    const inside = [...ALWAYS_NEVER_SYNC, '.env', '.env.local', 'a.pem', 'id_rsa', '.npmrc'];
    const atRoot = ['gsd-plan', 'synced', '.trash', '.staging'];
    for (const name of [...inside, ...atRoot]) expect(isRootSkillExcluded(name)).toBe(true);
    for (const name of inside) put(skills(), `mine/${name}`);
    for (const name of atRoot) put(skills(), `${name}/SKILL.md`);
    put(skills(), 'mine/__pycache__/a.pyc');
    expect(run()).toBeNull();
  });

  it('says nothing and does not fail without a sync repo', () => {
    rmSync(repo, { recursive: true, force: true });
    expect(run()).toBeNull();
  });
});
