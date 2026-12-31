import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { applyFiles } from '../test-support/synced.ts';
import { a, b, canPush, nomad, origin, skillsOf, useTwoHosts } from '../test-support/two-hosts.ts';
import { gitOut } from '../test-support/git.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)(
  'a skill folder with a private file where the other machine has a file',
  () => {
    useTwoHosts();

    const here = (rel: string): string => join(skillsOf(b), rel);
    const sent = (): string => gitOut(['show', 'main:shared/skills/z'], origin);
    /** `b` has its own skill `z`, and `a` sends a file of that name and one more change. */
    const start = (): void => {
      applyFiles(skillsOf(b), { 'z/SKILL.md': 'mine\n', 'z/.env': 'K=1\n' });
      applyFiles(skillsOf(a), { z: 'theirs\n', 'tool/new.md': 'new\n' });
      nomad(a, ['push']);
    };

    it('stops sync before its push, each time, until the private file is gone', () => {
      start();
      const preview = nomad(b, ['sync', '--dry-run']);
      expect(preview).toContain('sync could stop before its push');
      expect(preview).toContain('dry-run complete');
      expect(preview).not.toContain('push preview below');
      for (let run = 0; run < 2; run++) {
        const said = nomad(b, ['sync'], 1);
        expect(said).toContain(`kept the folder ${here('z')}.`);
        for (const name of ['.env', 'SKILL.md']) expect(said).toContain(here(join('z', name)));
        expect(said).toMatch(
          /sync stopped before its push.* in place of .*z with what is here\. To take/,
        );
        expect(sent()).toBe('theirs');
        expect(readFileSync(here(join('z', '.env')), 'utf8')).toBe('K=1\n');
        expect(existsSync(here(join('tool', 'new.md')))).toBe(true);
      }
      // What the message says to do.
      rmSync(here(join('z', '.env')));
      rmSync(here(join('z', 'SKILL.md')));
      nomad(b, ['sync']);
      expect(readFileSync(here('z'), 'utf8')).toBe('theirs\n');
      expect(sent()).toBe('theirs');
    });

    it('goes on to push when nothing in the folder would be sent', () => {
      start();
      rmSync(here(join('z', 'SKILL.md')));
      applyFiles(skillsOf(b), { 'own/SKILL.md': 'own\n' });
      expect(nomad(b, ['sync', '--dry-run'])).toContain('push preview below');
      const said = nomad(b, ['sync']);
      expect(said).toContain(`kept the folder ${here('z')}.`);
      expect(said).not.toContain('sync stopped');
      expect(sent()).toBe('theirs');
      expect(gitOut(['show', 'main:shared/skills/own/SKILL.md'], origin)).toBe('own');
      expect(readFileSync(here(join('z', '.env')), 'utf8')).toBe('K=1\n');
    });

    it('still lets push send the other files, and names what they replace', () => {
      start();
      nomad(b, ['pull']);
      const said = nomad(b, ['push']);
      expect(said).toContain(
        'replaced 1 file that another machine may have changed: shared/skills/z',
      );
      expect(gitOut(['ls-tree', '-r', '--name-only', 'main', 'shared/skills/z'], origin)).toBe(
        'shared/skills/z/SKILL.md',
      );
      nomad(b, ['sync']);
      expect(readFileSync(here(join('z', '.env')), 'utf8')).toBe('K=1\n');
    });

    it('says in a preview after a push what the next pull does with a synced skill', () => {
      applyFiles(skillsOf(b), { 'tool/.env': 'K=1\n' });
      applyFiles(skillsOf(a), { tool: 'theirs\n' });
      nomad(a, ['push']);
      nomad(b, ['push']);
      expect(nomad(b, ['diff'])).toContain(`would keep the folder ${here('tool')}.`);
      expect(nomad(b, ['pull'])).toContain(`kept the folder ${here('tool')}.`);
      expect(readFileSync(here(join('tool', '.env')), 'utf8')).toBe('K=1\n');
    });
  },
);
