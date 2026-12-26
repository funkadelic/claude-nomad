import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Whether the disk of the temp folder ignores case, as on native Windows and macOS. */
export const tmpIgnoresCase = ((): boolean => {
  const dir = mkdtempSync(join(tmpdir(), 'nomad-case-'));
  try {
    writeFileSync(join(dir, 'a'), '');
    return existsSync(join(dir, 'A'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();
