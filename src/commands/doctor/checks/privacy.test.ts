import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpawnSyncFn } from '../../../core/spawn-sync.ts';
import { failGlyph, okGlyph, warnGlyph } from '../../../render/color.ts';
import { compactSections } from '../compact.ts';
import { section, type DoctorSection } from '../format.ts';
import { reportRepoPrivacy } from './privacy.ts';

describe('reportRepoPrivacy', () => {
  let repo: string;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'nomad-doctor-privacy-'));
    mkdirSync(join(repo, '.git'));
    vi.stubEnv('NOMAD_REPO', repo);
    savedExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
    rmSync(repo, { recursive: true, force: true });
  });

  /** Run the reporter; `isPrivate: null` makes the `gh` lookup fail. */
  function report(urls: string[], isPrivate: boolean | null): DoctorSection {
    const run: SpawnSyncFn = (bin, args) => {
      if (bin === 'git') {
        if (args[0] !== 'remote') throw new Error('not configured');
        return Buffer.from(`${urls.join('\n')}\n`);
      }
      if (isPrivate === null) throw new Error('gh failed');
      return Buffer.from(JSON.stringify({ isPrivate }));
    };
    const s = section('Repository');
    reportRepoPrivacy(s, run);
    return s;
  }

  const GITHUB = 'https://github.com/octo/config.git';

  it('FAILs and sets exit 1 on a public repo', () => {
    const s = report([GITHUB], false);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toContain(failGlyph);
    expect(s.items[0]).toContain('octo/config');
    expect(process.exitCode).toBe(1);
  });

  it('passes a private repo, hidden in the compact view', () => {
    const s = report([GITHUB], true);
    expect(s.items[0]).toContain(okGlyph);
    expect(compactSections([s])[0].items).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['the lookup fails', GITHUB],
    ['the host is not GitHub', 'https://me:hunter2@gitlab.com/a/b.git'],
  ])('says it was not checked, also in the compact view, when %s', (_name, url) => {
    const s = report([url], null);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toContain('not checked');
    expect(s.items[0]).not.toContain('hunter2');
    expect(s.items[0]).not.toContain(warnGlyph);
    expect(compactSections([s])[0].items).toEqual(s.items);
    expect(process.exitCode).toBeUndefined();
  });

  it('reports each repo once when origin has several push addresses', () => {
    const s = report([GITHUB, 'git@github.com:octo/config.git', 'git@github.com:a/b.git'], true);
    expect(s.items).toHaveLength(2);
  });

  it('adds no row without an origin', () => {
    expect(report([], true).items).toEqual([]);
  });
});
