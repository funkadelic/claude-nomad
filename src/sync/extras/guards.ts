import { isAbsolute, join, normalize, sep } from 'node:path';

import { repoHome } from '../../core/config.ts';
import { die, NomadFatal } from '../../core/utils.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { leadsTo } from './root-file.ts';

export { assertSafeLogical } from '../../core/config.sharedDirs.guard.ts';

/**
 * Reject `localRoot` values that contain unnormalized segments (`..`,
 * redundant `/.`, trailing slashes that don't survive `normalize`). A
 * poisoned `path-map.json` with `host: '/tmp/x/../escape'` would silently
 * land writes at `/tmp/escape/.planning/` because `path.join` normalizes
 * `..` before `cpSync` sees the destination. The user thinks they declared
 * one path and got another. Requiring `localRoot === normalize(localRoot)`
 * (and an absolute path on top) catches the obvious traversal trick and
 * forces poisoned-map writes to surface as a FATAL before any filesystem
 * mutation. Same defense-in-depth shape as `assertSafeLogical`.
 *
 * On win32, `normalize()` also canonicalizes `/` to `\` as part of separator
 * normalization (orthogonal to traversal safety), which would otherwise
 * reject a forward-slash-form Windows path-map value (e.g. `C:/Users/name`,
 * written by hand to avoid backslash JSON-escaping) even though it is
 * already traversal-free. The comparison is made against a
 * separator-canonicalized copy of `localRoot` so either separator style is
 * accepted on win32 while traversal segments (`..`, redundant `.`) are still
 * rejected regardless of which separator carries them. Non-win32 behavior is
 * unchanged (`sep` is `/` there, so the canonicalization is a no-op).
 */
export function assertSafeLocalRoot(localRoot: string, logical: string): void {
  if (!isAbsolute(localRoot)) {
    throw new NomadFatal(
      `invalid localRoot for ${logical} in path-map.json: ${JSON.stringify(localRoot)} (must be absolute)`,
    );
  }
  const canonical = process.platform === 'win32' ? localRoot.split('/').join(sep) : localRoot;
  if (canonical !== normalize(canonical)) {
    throw new NomadFatal(
      `invalid localRoot for ${logical} in path-map.json: ${JSON.stringify(localRoot)} (must be already-normalized; no '..' or redundant segments)`,
    );
  }
}

/**
 * Stop when a project folder is a link to its synced folder and another project's folder leads there
 * too: nomad would copy the other project's files over it.
 */
export function assertOneProjectEach(roots: [logical: string, localRoot: string][]): void {
  for (const [logical, localRoot] of roots) {
    const own = join(repoHome(), 'shared', 'extras', logical);
    if (!leadsTo(localRoot, own)) continue;
    const other = roots.find(([name, root]) => name !== logical && leadsTo(root, own));
    if (other === undefined) continue;
    die(
      `the projects ${escapeUnsafe(logical)} and ${escapeUnsafe(other[0])} both lead to ${escapeUnsafe(own)} on this machine, so nomad would copy one over the other. Give each its own folder, or remove one of them from path-map.json, then try again.`,
    );
  }
}
