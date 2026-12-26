/** Says where hidden copies of a secret are, and what to do about them. */

import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { repoHome } from '../../core/config.ts';
import { quoteForWindows } from '../../sync/resume.ts';
import { listPlaces } from './copies.ts';
import type { Hidden } from './hidden.ts';
import { takeBackCommand } from './unsent.ts';

/** How many findings the command to allow a secret names. */
const MAX_ALLOWED = 10;

/** The lines with copies; for a commit that was not sent yet, it says so. */
export const listHidden = (hidden: readonly Hidden[]): string =>
  hidden
    .map(({ path, findings, isUnsent }) => {
      const rows = listPlaces(path, findings);
      return isUnsent ? rows.replace(/$/gm, ', in a commit that was not sent yet') : rows;
    })
    .join('\n');

/** How to take back commits that have a copy, `''` when none has. */
export const undoUnsent = (hidden: readonly Hidden[]): string =>
  hidden.some((e) => e.isUnsent)
    ? `Editing a file does not change a commit, so first take back what was not sent. This keeps your files as they are:${takeBackCommand(repoHome())}\n`
    : '';

/** The command that allows the secret where gitleaks sees it. It counts after a push that stopped. */
export function allowCommand(hidden: readonly Hidden[]): string {
  const names = [...new Set(hidden.flatMap((e) => e.seenAs))].slice(0, MAX_ALLOWED);
  const args = names.map((name) => quoteForWindows(escapeUnsafe(name)));
  return `allow it instead: nomad allow ${args.join(' ')}`;
}
