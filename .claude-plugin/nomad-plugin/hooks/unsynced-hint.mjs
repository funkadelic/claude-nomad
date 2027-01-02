// Stop hook: one line to the user when shared config changed here and was not pushed yet.
// Read-only apart from its own note of what it already named. Any problem means no hint.
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const repo = process.env.NOMAD_REPO || join(homedir(), 'claude-nomad');
const seenFile = join(homedir(), '.cache', 'claude-nomad', 'unsynced-hint.json');
const MAX_NAMES = 3;
const MAX_SESSIONS = 20;

// What nomad never sends from skills/. The same rules as `isRootSkillExcluded` in the CLI.
const ROOT_SKIP = /^(synced|\.trash|\.staging)$/i;
const SKIP = [
  /^gsd-/,
  /^\.git$/,
  /^\.nomad-link\./,
  /^(\.claude\.json|\.credentials\.json|settings\.local\.json|history\.jsonl|stats-cache\.json)$/i,
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /^(id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.npmrc|\.pgpass|\.git-credentials|credentials)$/i,
];

/** Output of git in the sync repo, split at NUL. */
function git(args, input) {
  const out = execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 1 << 26,
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
  });
  return out.split('\0').filter(Boolean);
}

/** What `read` returns, or nothing when it fails, so that one check does not silence the others. */
function attempt(read) {
  try {
    return read();
  } catch {
    return [];
  }
}

const SKILLS = 'shared/skills/';
const PATHS = ['--', 'shared', 'hosts', 'path-map.json'].concat(
  ['projects', 'extras'].map((name) => `:(exclude)shared/${name}`),
);

/** Shared files with uncommitted changes, which is where edits through a link end up. */
function changedInRepo() {
  const flags = ['--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'];
  return git(['status', ...flags, ...PATHS]).map((record) => record.slice(3));
}

/** Shared files in commits that no push sent. */
const notSent = () => git(['diff', '-z', '--name-only', '--no-renames', '@{u}...HEAD', ...PATHS]);

/** Files below `root` that nomad would send, with `/` in the names. No links. */
function filesIn(root, below = '') {
  return readdirSync(join(root, below), { withFileTypes: true }).flatMap((entry) => {
    const skip = SKIP.some((re) => re.test(entry.name));
    if (skip || (below === '' && ROOT_SKIP.test(entry.name))) return [];
    const name = below + entry.name;
    if (entry.isDirectory()) return filesIn(root, `${name}/`);
    return entry.isFile() ? [name] : [];
  });
}

/** Whether both are there with the same content. */
function isSame(a, b) {
  const [x, y] = [a, b].map((path) => lstatSync(path, { throwIfNoEntry: false }));
  return x?.size === y?.size && readFileSync(a).equals(readFileSync(b));
}

/** Of `paths`, those that the sync repo ignores. */
function ignored(paths) {
  try {
    return git(['check-ignore', '-z', '--stdin'], paths.join('\0'));
  } catch (err) {
    if (err.status === 1) return []; // none
    throw err;
  }
}

/** Each text that the sync repo ever had for a skill file, as `<path>\0<blob id>`. */
function everSynced() {
  const flags = ['--format=', '--raw', '--no-abbrev', '--no-renames', '-z'];
  const fields = git(['log', ...flags, 'HEAD', '--', SKILLS]);
  // Pairs of `:<mode> <mode> <blob> <blob> <status>` and the path.
  return new Set(
    fields.flatMap((field, i) =>
      field.startsWith(':') ? [`${fields[i + 1]}\0${field.split(' ')[3]}`] : [],
    ),
  );
}

/**
 * Skill files changed or added here. Skills are copies, so git does not see these edits. A text that
 * the sync repo once had is no edit, as another machine can have changed the file since. Deleted
 * files are left out, as one that is missing here can also be new from another machine.
 */
function changedSkills() {
  const here = join(homedir(), '.claude', 'skills');
  if (lstatSync(here).isSymbolicLink()) return [];
  const differs = (path) => !isSame(join(here, path.slice(SKILLS.length)), join(repo, path));
  const changed = filesIn(here)
    .map((name) => SKILLS + name)
    .filter(differs);
  if (changed.length === 0) return [];
  const local = changed.map((path) => join(here, path.slice(SKILLS.length)));
  const ids = git(['hash-object', '--stdin-paths'], local.join('\n'))[0].trimEnd().split('\n');
  const known = everSynced();
  const edited = changed.filter((path, i) => !known.has(`${path}\0${ids[i]}`));
  if (edited.length === 0) return [];
  const skipped = new Set(attempt(() => ignored(edited)));
  return edited.filter((path) => !skipped.has(path));
}

/** The names each session was told about, newest session last. */
function readSeen() {
  try {
    return Object.entries(JSON.parse(readFileSync(seenFile, 'utf8')));
  } catch {
    return [];
  }
}

/** The line for the user, which names the first few of `files`. */
function hint(files) {
  const names = files
    .slice(0, MAX_NAMES)
    .map((name) => name.replace(/^shared\//, '').replaceAll(/\p{C}/gu, '?'));
  const more = files.length - names.length;
  const list = names.join(', ') + (more > 0 ? ` and ${more} more` : '');
  const [verb, them] = files.length === 1 ? ['is', 'it'] : ['are', 'them'];
  return `nomad: ${list} changed and ${verb} not synced yet. Run \`nomad push\` to send ${them}.`;
}

const files = [...new Set([changedInRepo, notSent, changedSkills].flatMap(attempt))];
attempt(() => {
  const session = String(JSON.parse(readFileSync(0, 'utf8')).session_id);
  const seen = readSeen();
  const told = seen.find(([id]) => id === session)?.[1] ?? [];
  const fresh = files.filter((name) => !told.includes(name));
  if (fresh.length > 0 || files.length !== told.length) {
    const others = seen.filter(([id]) => id !== session).slice(1 - MAX_SESSIONS);
    mkdirSync(dirname(seenFile), { recursive: true });
    writeFileSync(seenFile, JSON.stringify(Object.fromEntries([...others, [session, files]])));
  }
  if (fresh.length > 0) console.log(JSON.stringify({ systemMessage: hint(fresh) }));
});
