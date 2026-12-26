import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, expect } from 'vitest';

import { g, gitOut, pushUpstreamChange } from './git.ts';
import { applyFiles, copyTree } from './synced.ts';
import { type Host, makeWorld, runNomad } from './world.ts';

/** Whether `bin` runs on this machine; push needs both git and gitleaks. */
const hasBinary = (bin: string, arg: string): boolean => {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

/** Push needs both git and gitleaks. */
export const canPush = hasBinary('git', '--version') && hasBinary('gitleaks', 'version');

export const SKILLS = 'shared/skills';
export const CLAUDE = 'shared/extras/p/.claude';
export let tmp: string;
export let origin: string;
export let a: Host;
export let b: Host;

export const projOf = (h: Host): string => join(tmp, `${h.hostname}-proj`);
export const skillsOf = (h: Host): string => join(h.claudeHome, 'skills');
export const recordOf = (h: Host): string =>
  join(h.home, '.cache', 'claude-nomad', `synced-files-${h.hostname}.json`);
export const writeMap = (logical: string): void => {
  const projects = { [logical]: { 'host-a': projOf(a), 'host-b': projOf(b) } };
  const map = JSON.stringify({ projects, extras: { [logical]: ['.claude'] } });
  pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
  // Push reads the map before it rebases.
  for (const h of [a, b]) g(['pull', '-q', '--rebase'], h.repo);
};

/** Change the same files in the skills folder and in the project's `.claude`. */
export const change = (h: Host, files: Record<string, string | null>): void => {
  const under = (dir: string): Record<string, string | null> =>
    Object.fromEntries(Object.entries(files).map(([f, c]) => [`${dir}/${f}`, c]));
  applyFiles(skillsOf(h), under('tool'));
  applyFiles(join(projOf(h), '.claude'), under('commands'));
};
/** The same two folders on `h`, as paths with content. */
export const read = (h: Host, file: string): (string | undefined)[] =>
  [join(skillsOf(h), 'tool', file), join(projOf(h), '.claude', 'commands', file)].map((p) =>
    existsSync(p) ? readFileSync(p, 'utf8') : undefined,
  );
/** The same two folders in origin. */
export const inOrigin = (file: string, claude = CLAUDE): (string | undefined)[] =>
  [`${SKILLS}/tool/${file}`, `${claude}/commands/${file}`].map((path) => {
    const isThere = gitOut(['ls-tree', 'main', '--', path], origin) !== '';
    return isThere ? gitOut(['show', `main:${path}`], origin) + '\n' : undefined;
  });
export const both = (content: string | undefined): (string | undefined)[] => [content, content];

/** Run nomad as on native Windows. Only the platform value is faked, not the file system. */
export const asWindows = (h: Host, ...args: string[]): string => runAsWindows(h, args);

/** `asWindows` that expects `status`. */
export const runAsWindows = (h: Host, args: string[], status = 0): string => {
  const script = "Object.defineProperty(process, 'platform', { value: 'win32' });";
  const preload = ['--import', `data:text/javascript,${encodeURIComponent(script)}`];
  // Without TEMP, `tmpdir()` finds no folder on another system.
  const env = { ...h.env, USERPROFILE: h.home, TEMP: tmpdir() };
  const r = runNomad({ ...h, env }, args, preload);
  expect(r.status, r.stdout + r.stderr).toBe(status);
  return r.stdout + r.stderr;
};

/** Run nomad and expect `status`; returns everything it printed. */
export const nomad = (h: Host, args: string[], status = 0): string => {
  const r = runNomad(h, args);
  expect(r.status, r.stdout + r.stderr).toBe(status);
  return r.stdout + r.stderr;
};
/** Make origin refuse the next pushes; returns how to undo that. */
export const refusePushes = (): (() => void) => {
  const hook = join(origin, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  chmodSync(hook, 0o755);
  return () => rmSync(hook);
};

/** Point `inOrigin` at another bare repo. */
export const useOrigin = (dir: string): void => {
  origin = dir;
};

/** Build two hosts with the same files in `tmp`, `a` pushed and `b` pulled. */
function buildHosts(): void {
  const world = makeWorld(tmp);
  origin = world.origin;
  a = world.makeHost('host-a');
  b = world.makeHost('host-b');
  pushUpstreamChange(origin, tmp, 'shared/settings.base.json', '{}\n', 'base');
  writeMap('p');
  change(a, { 'edit.md': '1\n', 'gone.md': '1\n', 'same.md': '1\n' });
  applyFiles(projOf(b), { 'README.md': 'x\n' });
  mkdirSync(b.claudeHome);
  nomad(a, ['push']);
  nomad(b, ['pull']);
}

/**
 * Register the setup, see `buildHosts`. It is built once per test file, as that takes many slow
 * processes, and every test gets a fresh copy at the same path: the files in it hold full paths.
 *
 * @param prepare - What every test of the file needs on top, also done once.
 */
export function useTwoHosts(prepare: () => void = () => undefined): void {
  let base: string | undefined;
  let built: { tmp: string; origin: string; a: Host; b: Host } | undefined;

  beforeEach(() => {
    if (built === undefined || base === undefined) {
      tmp = mkdtempSync(join(tmpdir(), 'nomad-other-files-'));
      buildHosts();
      prepare();
      base = mkdtempSync(join(tmpdir(), 'nomad-two-hosts-'));
      copyTree(tmp, base);
      built = { tmp, origin, a, b };
    } else copyTree(base, built.tmp);
    // A test can change these.
    ({ tmp, origin } = built);
    a = { ...built.a, env: { ...built.a.env } };
    b = { ...built.b, env: { ...built.b.env } };
  });

  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  afterAll(() => {
    if (base !== undefined) rmSync(base, { recursive: true, force: true });
  });
}
