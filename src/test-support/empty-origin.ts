import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { makeBareOrigin } from './git.ts';
import type { Host } from './world.ts';

/**
 * Build a hermetic nomad host whose `NOMAD_REPO` points at `<tmp>/<name>-repo`
 * without creating it, next to a bare origin that has no commits. Mirrors the
 * env `makeWorld` gives its hosts (isolated HOME, no global gitconfig, no
 * prompts) but skips the seed commit, so the first push meets a truly empty
 * remote.
 *
 * @param tmp - Root temp directory; everything created stays under it.
 * @param name - Host label, also used as `NOMAD_HOST` (lowercased).
 * @param origin - Existing bare origin to share; one is created when omitted.
 * @returns The host and the bare origin it was built around.
 */
export function makeEmptyOriginHost(
  tmp: string,
  name: string,
  origin: string = makeBareOrigin(tmp),
): { host: Host; origin: string } {
  const home = join(tmp, name);
  const repo = join(tmp, `${name}-repo`);
  mkdirSync(home, { recursive: true });
  const hostname = name.toLowerCase();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    NOMAD_REPO: repo,
    NOMAD_HOST: hostname,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  return { host: { home, claudeHome: join(home, '.claude'), repo, hostname, env }, origin };
}
