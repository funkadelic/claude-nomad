import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  diffCached,
  type Env,
  errOutput,
  makeDropSessionEnv,
  stageSession,
  stageSessionDir,
  teardownDropSessionEnv,
} from './test-helpers.ts';

// Subagent-directory cascade cases for cmdDropSession (Issue #110): dropping a
// session must also unstage the sibling `shared/projects/<logical>/<id>/...`
// tree keyed by the same id. The flat-jsonl match/unstage cases live in
// unstage.test.ts; validation/idempotency/lock in drop-session.test.ts.

describe('cmdDropSession, with a commit that was not sent', () => {
  let env: Env;
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: env.repoUnderHome, encoding: 'utf8' }).trim();
  const [FLAT, AGENT] = ['s1.jsonl', 's1/subagents/agent-1.jsonl'].map(
    (name) => `shared/projects/foo/${name}`,
  );
  const inIndex = (): string[] => git('ls-files').split('\n').filter(Boolean);

  /** Commit an old transcript that was sent, then a new one and a subagent file under `subject`. */
  const commitBoth = (subject: string): void => {
    stageSession(env, 'foo', 's1', '1\n');
    git('commit', '-q', '-m', 'sent');
    const origin = join(env.testHome, 'origin.git');
    git('clone', '-q', '--bare', env.repoUnderHome, origin);
    git('remote', 'add', 'origin', origin);
    git('fetch', '-q', 'origin');
    git('branch', '-q', '--set-upstream-to=origin/main');
    stageSession(env, 'foo', 's1', '2\n');
    stageSessionDir(env, 'foo', 's1', 'subagents/agent-1.jsonl', '2\n');
    git('commit', '-q', '-m', subject);
  };
  const drop = async (): Promise<string> => {
    env.logSpy.mockClear();
    (await import('./drop-session.ts')).cmdDropSession('s1');
    expect(errOutput(env)).toBe('');
    return env.logSpy.mock.calls.flat().join('\n').replaceAll('\\', '/');
  };
  const onDisk = (): (string | undefined)[] =>
    [FLAT, AGENT].map((path) => {
      const file = join(env.repoUnderHome, path);
      return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    });

  beforeEach(() => {
    env = makeDropSessionEnv();
  });

  afterEach(() => {
    teardownDropSessionEnv(env);
  });

  it('goes back to what was sent, and says the same when run again', async () => {
    commitBoth('chore: sync from test-host');
    for (const suffix of ['', ' (already absent from index)']) {
      const said = await drop();
      expect(said.split(`dropped ${FLAT}`)).toHaveLength(2);
      expect(said).toContain(`dropped ${AGENT}${suffix}`);
      expect(onDisk()).toEqual(['1\n', undefined]);
      expect(inIndex()).toEqual([FLAT]);
    }
    rmSync(env.sharedProjects, { recursive: true });
    expect(await drop()).toContain(`dropped ${FLAT}`);
  });

  it('puts back a commit that a stopped push took back, but not during a rebase', async () => {
    commitBoth('chore: sync from test-host');
    const waiting = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/nomad/taken-back', 'HEAD');
    git('reset', '-q', '--soft', '@{u}');
    const rebase = join(env.repoUnderHome, '.git', 'rebase-merge');
    mkdirSync(rebase);
    await drop();
    expect(git('rev-parse', 'HEAD')).toBe(git('rev-parse', '@{u}'));
    rmSync(rebase, { recursive: true });
    await drop();
    expect(git('rev-parse', 'HEAD')).toBe(waiting);
    expect(onDisk()[0]).toBe('1\n');
  });

  it('leaves a commit alone that was made by hand', async () => {
    commitBoth('by hand');
    await drop();
    expect(onDisk()).toEqual(['2\n', '2\n']);
    expect(inIndex()).toEqual([FLAT, AGENT]);
  });
});

describe('cmdDropSession (subagent directory cascade)', () => {
  let env: Env;

  beforeEach(() => {
    env = makeDropSessionEnv();
  });

  afterEach(() => {
    teardownDropSessionEnv(env);
  });

  it('cascades into the newly-staged subagent directory (Test A)', async () => {
    // Issue #110: dropping a session must also unstage the sibling subagent
    // directory `shared/projects/<logical>/<id>/...` keyed by the same id.
    stageSession(env, 'foo', 'sid-A', '{"role":"user","content":"hi"}\n');
    stageSessionDir(env, 'foo', 'sid-A', 'subagents/agent-1.jsonl', '{"agent":"1"}\n');
    expect(diffCached(env)).toContain('shared/projects/foo/sid-A.jsonl');
    expect(diffCached(env)).toContain('shared/projects/foo/sid-A/subagents/agent-1.jsonl');

    const { cmdDropSession } = await import('./drop-session.ts');
    cmdDropSession('sid-A');

    const cached = diffCached(env);
    expect(cached).not.toContain('shared/projects/foo/sid-A.jsonl');
    expect(cached).not.toContain('shared/projects/foo/sid-A/subagents/agent-1.jsonl');
    expect(process.exitCode).not.toBe(1);
  });

  it('cascades a tracked-in-HEAD subagent file and resets the working tree (Test B)', async () => {
    // The cascade must classify a committed-then-restaged subagent entry as
    // tracked-in-HEAD and use `git restore --staged --worktree`.
    const path = stageSessionDir(
      env,
      'foo',
      'sid-A',
      'subagents/agent-1.jsonl',
      '{"v":"committed"}\n',
    );
    execFileSync('git', ['commit', '-q', '-m', 'add subagent'], { cwd: env.repoUnderHome });
    writeFileSync(path, '{"v":"new-staged"}\n');
    execFileSync('git', ['add', 'shared/projects/foo/sid-A/subagents/agent-1.jsonl'], {
      cwd: env.repoUnderHome,
    });
    expect(diffCached(env)).toContain('shared/projects/foo/sid-A/subagents/agent-1.jsonl');

    const { cmdDropSession } = await import('./drop-session.ts');
    cmdDropSession('sid-A');

    expect(diffCached(env)).toBe('');
    expect(readFileSync(path, 'utf8')).toBe('{"v":"committed"}\n');
  });

  it('drops a dir-only session with no flat <id>.jsonl (Test C)', async () => {
    // A session that has only a subagent directory (no top-level <id>.jsonl)
    // must still be droppable, not a no-match exit 1.
    stageSessionDir(env, 'foo', 'sid-A', 'subagents/agent-1.jsonl', '{"agent":"1"}\n');
    expect(diffCached(env)).toContain('shared/projects/foo/sid-A/subagents/agent-1.jsonl');

    const { cmdDropSession } = await import('./drop-session.ts');
    expect(() => cmdDropSession('sid-A')).not.toThrow();

    expect(diffCached(env)).not.toContain('shared/projects/foo/sid-A/subagents/agent-1.jsonl');
    expect(process.exitCode).not.toBe(1);
    expect(errOutput(env)).not.toMatch(/✗/);
  });

  it('does NOT touch the local subagent directory tree (Test E)', async () => {
    // The cascade operates only on REPO_HOME's git index; the local
    // ~/.claude/projects/<encoded>/<id>/subagents/... must be untouched.
    stageSessionDir(env, 'foo', 'sid-A', 'subagents/agent-1.jsonl', '{"agent":"1"}\n');
    const localDir = join(env.claudeProjects, '-tmp-foo', 'sid-A', 'subagents');
    mkdirSync(localDir, { recursive: true });
    const localPath = join(localDir, 'agent-1.jsonl');
    const localMarker = '{"local":"subagent marker"}\n';
    writeFileSync(localPath, localMarker);

    const { cmdDropSession } = await import('./drop-session.ts');
    cmdDropSession('sid-A');

    expect(existsSync(localPath)).toBe(true);
    expect(readFileSync(localPath, 'utf8')).toBe(localMarker);
  });
});
