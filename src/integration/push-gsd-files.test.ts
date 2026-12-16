import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { type Host, makeWorld, runNomad } from '../test-support/world.ts';

/** True when `bin` runs; gates the describe so a bare host skips cleanly. */
function hasBin(bin: string, arg: string): boolean {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!hasBin('git', '--version') || !hasBin('gitleaks', 'version'))(
  'gsd-owned files and the pushed tree (real git + real gitleaks)',
  () => {
    let tmp: string;
    let host: Host;
    let origin: string;

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'nomad-push-gsd-'));
      const world = makeWorld(tmp);
      origin = world.origin;
      host = world.makeHost('host-a');
      expect(runNomad(host, ['init', '--keep-actions']).status).toBe(0);
      expect(runNomad(host, ['push']).status).toBe(0);
    });

    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    /** Paths on the remote's main branch. */
    const pushed = (): string[] =>
      gitOut(['ls-tree', '-r', '--name-only', 'main'], origin).split('\n');

    /** Write `shared/<rel>` in the host's sync repo. */
    function put(rel: string, text: string): void {
      mkdirSync(join(host.repo, 'shared', rel, '..'), { recursive: true });
      writeFileSync(join(host.repo, 'shared', rel), text);
    }

    it('leaves gsd files out of a push that carries a real change', () => {
      put('hooks/gsd-foo.js', '// gsd\n');
      put('agents/gsd-bar.md', '# gsd\n');
      put('rules/mine.md', '# mine\n');
      const push = runNomad(host, ['push']);
      expect(push.status, push.stderr).toBe(0);
      expect(pushed()).toContain('shared/rules/mine.md');
      expect(pushed().filter((p) => p.includes('gsd-'))).toEqual([]);
    });

    it('leaves them out after leak recovery stages everything again', () => {
      put('hooks/gsd-foo.js', '// gsd\n');
      const token = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
      put('rules/mine.md', `token ${token}\n`);
      const push = runNomad(host, ['push', '--allow-all']);
      expect(push.status, push.stderr).toBe(0);
      expect(pushed()).toContain('shared/rules/mine.md');
      expect(pushed()).not.toContain('shared/hooks/gsd-foo.js');
    });

    it('leaves the removal of a tracked gsd file out of the push too', () => {
      put('hooks/gsd-old.js', '// gsd\n');
      g(['add', '-A'], host.repo);
      g(['commit', '-q', '-m', 'old'], host.repo);
      g(['push', '-q'], host.repo);

      rmSync(join(host.repo, 'shared', 'hooks', 'gsd-old.js'));
      put('rules/mine.md', '# mine\n');
      const push = runNomad(host, ['push']);
      expect(push.status, push.stderr).toBe(0);
      expect(pushed()).toContain('shared/rules/mine.md');
      expect(pushed()).toContain('shared/hooks/gsd-old.js');
    });
  },
);
