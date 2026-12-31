/**
 * Argv parser for `nomad pull [--dry-run] [--force-remote] [--take-synced]`.
 *
 * `--dry-run` and `--force-remote` are mutually exclusive: a dry-run performs
 * no mutations so recovery (which mutates) cannot be combined with it.
 * `--take-synced` goes with either.
 *
 * Returns `null` on any parse error: unknown flag, duplicate, or the
 * `--dry-run` + `--force-remote` combination.
 */

/** Parsed result from {@link parsePullArgs}. */
export type PullArgs = {
  /** True when `--dry-run` was present. */
  dryRun: boolean;
  /** True when `--force-remote` was present. */
  forceRemote: boolean;
  /** True when `--take-synced` was present. */
  takeSynced: boolean;
};

/** Which argument each flag sets. */
const FLAGS = new Map<string, keyof PullArgs>([
  ['--dry-run', 'dryRun'],
  ['--force-remote', 'forceRemote'],
  ['--take-synced', 'takeSynced'],
]);

/**
 * Argv parser for `nomad pull [--dry-run] [--force-remote] [--take-synced]`.
 *
 * Loops from index 3, accepts `--dry-run`, `--force-remote` and `--take-synced` as boolean
 * flags, rejects duplicates and unknown tokens by returning `null`, then
 * rejects the `--dry-run` + `--force-remote` combination (a dry-run mutates
 * nothing; recovery mutates).
 *
 * @param argv The full process argv array (parsing starts at index 3).
 * @returns Parsed pull arguments, or `null` on any parse error.
 */
export function parsePullArgs(argv: string[]): PullArgs | null {
  const args: PullArgs = { dryRun: false, forceRemote: false, takeSynced: false };
  for (const token of argv.slice(3)) {
    const name = FLAGS.get(token);
    if (name === undefined || args[name]) return null;
    args[name] = true;
  }
  return args.dryRun && args.forceRemote ? null : args;
}
