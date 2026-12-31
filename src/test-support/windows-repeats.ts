import { it } from 'vitest';

const isWindows = process.platform === 'win32';

/**
 * `it`, but not on native Windows. For a slow test that runs the whole CLI, does not depend on the
 * system, and repeats much of what another test in its file does.
 */
export const itOffWindows = it.skipIf(isWindows);

/** The rows for `it.each`: all, but on native Windows only those at the indexes `kept`. */
export const fewerOnWindows = <const T>(rows: readonly T[], ...kept: number[]): T[] =>
  isWindows ? kept.map((index) => rows[index]) : [...rows];
