import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as configModule from '../../core/config.ts';
import { EXIT } from '../../core/exit-codes.ts';

// Spawns git and a stand-in for gitleaks: the word execFileSync keeps this file in the subprocess project.

/** Seconds the stand-in takes, far more than the limit below. */
const STUCK = 30;

// The stand-in is a shell script, which native Windows cannot run as `gitleaks`.
describe.skipIf(process.platform === 'win32')('a secret scan that runs out of time', () => {
  let home: string;
  let exitCode: typeof process.exitCode;

  beforeEach(() => {
    exitCode = process.exitCode;
    home = mkdtempSync(join(tmpdir(), 'nomad-scan-timeout-'));
    const bin = join(home, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gitleaks'), `#!/bin/sh\nexec sleep ${STUCK}\n`);
    chmodSync(join(bin, 'gitleaks'), 0o755);
    mkdirSync(join(home, 'claude-nomad'));
    mkdirSync(join(home, '.claude', 'projects', '-w-p'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', '-w-p', 's.jsonl'), '{}\n');
    vi.stubEnv('HOME', home);
    vi.stubEnv('NOMAD_HOST', 'h');
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
    vi.resetModules();
    vi.doMock('../../core/config.ts', async (importOriginal) => ({
      ...(await importOriginal<typeof configModule>()),
      GITLEAKS_SCAN_TIMEOUT_MS: 1000,
    }));
  });

  afterEach(() => {
    vi.doUnmock('../../core/config.ts');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = exitCode;
    rmSync(home, { recursive: true, force: true });
  });

  it('is named by the preview of a push, which exits as for a leak', async () => {
    const { previewPushLeaks } = await import('./preview.ts');
    const verdict = previewPushLeaks({ projects: { p: { h: '/w/p' } } });
    expect(verdict).toMatchObject({ leak: false, findings: [] });
    expect(verdict.verdictRow).toContain('scan stopped after');
    expect(verdict.recovery).toContain('Not everything was checked');
    expect(process.exitCode).toBe(EXIT.LEAK_BLOCKED);
  });

  it('stops a push', async () => {
    const { scanPushVerdict } = await import('./leak-verdict.ts');
    const verdict = scanPushVerdict(join(home, 'claude-nomad'));
    expect(verdict).toMatchObject({ leak: true, findings: [] });
    expect(verdict.recovery).toContain('Nothing was sent');
  });

  it('is named by doctor --check-shared', async () => {
    const { scanAndReport } = await import('../doctor/checks/shared.scan.ts');
    const section = { header: '', items: [] as string[] };
    scanAndReport(section, join(home, 'claude-nomad'), 1, new Map());
    expect(section.items.join('\n')).toContain('scan failed: the secret scan was not done after');
    expect(process.exitCode).toBe(EXIT.GENERIC_FAILURE);
  });

  it('is named with the file by the scan of one file, unless the caller set the limit', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { scanFile } = await import('./gitleaks.scan.ts');
    const file = join(home, '.claude', 'projects', '-w-p', 's.jsonl');
    expect(scanFile(file, { timeoutMs: 500 })).toBeNull();
    expect(err).not.toHaveBeenCalled();
    expect(scanFile(file)).toBeNull();
    expect(err.mock.calls.flat().join('\n')).toContain(`${file}: the secret scan was not done`);
  });
});
