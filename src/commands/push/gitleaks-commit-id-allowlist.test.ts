import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { scanFile, scanStagedTree } from './gitleaks.scan.ts';

/** Whether the real gitleaks can run. */
const hasGitleaks = ((): boolean => {
  try {
    execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** 40 hex digits, as a Git commit id has. Made at run time, so no token-shaped text is committed. */
// eslint-disable-next-line sonarjs/hashing -- the shape of a commit id, not used for security
const commitId = createHash('sha1').update('commit').digest('hex');
const RULE = 'sourcegraph-access-token';

describe.skipIf(!hasGitleaks)('commit ids next to the word sourcegraph (real gitleaks)', () => {
  let home: string;
  let root: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'nomad-commit-id-home-'));
    root = mkdtempSync(join(tmpdir(), 'nomad-commit-id-scan-'));
    mkdirSync(join(home, 'claude-nomad'));
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of [home, root]) rmSync(dir, { recursive: true, force: true });
  });

  /** Rules of the findings a push has for `text` at a repo path. */
  function rulesFor(text: string, rel = 'shared/projects/p/s.jsonl'): string[] | undefined {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return scanStagedTree(root)?.map((f) => f.RuleID);
  }

  it.each([
    'shared/projects/p/s.jsonl',
    'shared/extras/p/.planning/STATE.md',
    'shared/skills/s/a.md',
  ])('are no findings in %s', (rel) => {
    expect(rulesFor(`sourcegraph\ncommit ${commitId} done\n`, rel)).toEqual([]);
  });

  // gitleaks drops a global block with `targetRules` here, so this pins the form of the shipped one.
  it('are no findings with a user overlay, and in the scan of Redact', () => {
    writeFileSync(
      join(home, 'claude-nomad', '.gitleaks.overlay.toml'),
      "[[allowlists]]\nregexes = ['''zzunrelated''']\npaths = ['''^nothing/''']\ncondition = \"AND\"\n",
    );
    const text = `sourcegraph\ncommit ${commitId} done\n`;
    expect(rulesFor(text)).toEqual([]);
    expect(scanFile(join(root, 'shared/projects/p/s.jsonl'))).toEqual([]);
  });

  it.each([
    ['sgp_', commitId],
    ['sgp_', `${commitId.slice(0, 16)}_${commitId}`],
  ])('do not hide a token with the prefix %s', (prefix, rest) => {
    expect(rulesFor(`sourcegraph ${prefix}${rest}\n`)).toEqual([RULE]);
  });

  it.each([
    `Authorization: token ${commitId}\n`,
    `authorization: Bearer ${commitId}\n`,
    `{"text":"-H \\"Authorization: token ${commitId}\\""}\n`,
    `{"Authorization": "token ${commitId}"}\n`,
  ])('do not hide the same digits in an Authorization header (%#)', (text) => {
    expect(rulesFor(`sourcegraph\n${text}`)).toEqual(['nomad-authorization-hex-token']);
  });

  it('do not hide the same digits after the name of a key', () => {
    expect(rulesFor(`sourcegraph\napi_key = "${commitId}"\n`)).toEqual(['generic-api-key']);
  });
});
