/** Tells files that a stopped copy left cut off from files that are whole. */

import { lstatSync, readFileSync } from 'node:fs';

import { eachBlob } from '../core/git-blobs.ts';
import { contentOf } from './synced-decide.ts';
import type { Candidate } from './synced-state.ts';

/** File content without the line endings git may convert. As latin1, so that no byte is lost. */
const textOf = (bytes: Buffer): string => bytes.toString('latin1').replaceAll('\r', '');

/** Whether the file `abs` is only the first part of `whole`. A power failure can add zero bytes. */
function isStartOf(abs: string, whole: string): boolean {
  const here = textOf(readFileSync(abs));
  let end = here.length;
  while (here[end - 1] === '\0') end--;
  return whole !== here && whole.startsWith(here.slice(0, end));
}

/**
 * Whether each of `files` is only the first part of one of its `wanted` versions. `undefined` when
 * git cannot give all of them, so that nobody can tell.
 */
export function cutOffs(repo: string, files: Candidate[]): (boolean | undefined)[] {
  const waiting = new Map<string, number[]>();
  files.forEach(({ abs, wanted }, i) => {
    if (!lstatSync(abs).isFile()) return;
    for (const blob of new Set(wanted.map(contentOf))) {
      if (blob !== undefined) waiting.set(blob, [...(waiting.get(blob) ?? []), i]);
    }
  });
  const cut = new Set<number>();
  eachBlob([...waiting.keys()], { cwd: repo }, (blob, bytes) => {
    const whole = textOf(bytes);
    for (const i of waiting.get(blob)!) if (isStartOf(files[i].abs, whole)) cut.add(i);
    waiting.delete(blob);
  });
  const unknown = new Set([...waiting.values()].flat());
  return files.map((_, i) => cut.has(i) || (unknown.has(i) ? undefined : false));
}
