/** Reads the content of many git blobs with a few git processes. */

import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';

/** How much file content one git process returns, unless a single file is larger. */
const BATCH_BYTES = 64 * 1024 * 1024;

/**
 * Call `use` with each blob, one after the other. What is missing, is no blob or cannot be read is
 * left out, and git failing leaves out the rest.
 *
 * @param names - Blob ids, or any other name git has for them, without line breaks.
 * @param options - Where and how to run git.
 */
export function eachBlob(
  names: string[],
  options: ExecFileSyncOptions,
  use: (name: string, bytes: Buffer) => void,
): void {
  const catFile = (mode: string, lines: string[]): Buffer =>
    execFileSync('git', ['cat-file', mode], {
      ...options,
      maxBuffer: Infinity,
      stdio: ['pipe', 'pipe', 'pipe'],
      input: lines.map((line) => `${line}\n`).join(''),
    }) as Buffer;
  if (names.length === 0) return;
  try {
    const found = catFile('--batch-check', names).toString().split('\n');
    const blobs = names.flatMap((name, i) => {
      const [, sha, size] = /^([0-9a-f]+) blob (\d+)$/.exec(found[i]) ?? [];
      return sha === undefined ? [] : [{ name, sha, size: Number(size) }];
    });
    while (blobs.length > 0) {
      let bytes = blobs[0].size;
      let count = 1;
      while (count < blobs.length && (bytes += blobs[count].size) <= BATCH_BYTES) count++;
      const batch = blobs.splice(0, count);
      const out = catFile(
        '--batch',
        batch.map((blob) => blob.sha),
      );
      // Each blob is a header line, its content and a line break.
      let at = 0;
      for (const { name, sha, size } of batch) {
        const header = `${sha} blob ${size}\n`;
        const start = at + header.length;
        at = start + size + 1;
        // Without this check, output that is cut short would give one file the text of another.
        if (out.toString('latin1', start - header.length, start) !== header) return;
        if (out.length < at) return;
        use(name, out.subarray(start, start + size));
      }
    }
  } catch {
    // git failed: the blobs not read yet are left out.
  }
}
