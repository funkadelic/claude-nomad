import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const MODULE = pathToFileURL(resolve('src/sync/synced-ignore.ts')).href;

let root = '';
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

// A subprocess with a timeout, so a blocking open fails the test instead of hanging the suite.
it.skipIf(process.platform === 'win32').each(['pipe', 'link'])(
  'reads no rules from a pipe with no writer (%s)',
  (name) => {
    root = mkdtempSync(join(tmpdir(), 'nomad-fifo-'));
    execFileSync('mkfifo', [join(root, 'pipe')]);
    symlinkSync('pipe', join(root, 'link'));
    const path = JSON.stringify(join(root, name));
    const script = `import(${JSON.stringify(MODULE)}).then((m) => { process.stdout.write(String(m.rulesOnDisk(${path}))); })`;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10_000 });
    expect(r.signal).toBeNull();
    expect(r.stdout).toBe('undefined');
  },
);
