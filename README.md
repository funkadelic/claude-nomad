# claude-nomad

[![tests](https://img.shields.io/github/actions/workflow/status/funkadelic/claude-nomad/tests.yml?branch=main&label=tests)](https://github.com/funkadelic/claude-nomad/actions/workflows/tests.yml)
[![test count](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Ffunkadelic%2Fe814bc9b80ce48781f29b860011051d9%2Fraw%2Fclaude-nomad-tests.json&color=brightgreen)](https://app.codecov.io/gh/funkadelic/claude-nomad/tests/main)
[![codeql](https://img.shields.io/github/actions/workflow/status/funkadelic/claude-nomad/codeql.yml?branch=main&label=codeql)](https://github.com/funkadelic/claude-nomad/actions/workflows/codeql.yml)
[![codecov](https://codecov.io/gh/funkadelic/claude-nomad/graph/badge.svg?token=5NML626POS)](https://codecov.io/gh/funkadelic/claude-nomad)
[![NPM Version](https://img.shields.io/npm/v/claude-nomad?logo=npm&color=brightgreen)](https://www.npmjs.com/package/claude-nomad)
[![npm downloads](https://img.shields.io/npm/dm/claude-nomad?logo=npm)](https://www.npmjs.com/package/claude-nomad)
[![node](https://img.shields.io/node/v/claude-nomad?logo=nodedotjs)](https://www.npmjs.com/package/claude-nomad)

![claude-nomad - Sync your Claude Code setup. Same environment. Any machine.](docs/hero.svg)

**Your entire Claude Code setup, on every machine. History included, every push secret-scanned.**

Open Claude Code on a second machine and it is a blank slate: none of your custom skills, slash
commands, tuned settings, or past conversations. **claude-nomad** keeps all of it in sync through a
private Git repo you control. Run `nomad sync` on any machine and everything is there, conversations
included; it pulls in your latest config first, then publishes your local changes, so you never have
to remember which one to run first.

Dotfiles managers and rsync copy files. **claude-nomad** understands Claude Code's state, so your
session history survives different file paths and your secrets never ride along.

**Full documentation: <https://funkadelic.github.io/claude-nomad/>**

## Features

- **Sessions follow you across machines.** Start a conversation on your desktop, run
  `claude --resume` on your laptop, and it is there. claude-nomad puts each session where Claude
  Code looks for it on that machine, even if the project is in a different folder there.
- **One shared setup, per-machine exceptions.** Your own skills, slash commands, rules, and your
  `CLAUDE.md` live in one place and follow you everywhere. `hooks/` and `agents/` are installed
  per-host by `@opengsd/gsd-core` via npm and are not synced (syncing them caused version-skew
  churn). Skills sync as a filtered copy: your own skills travel, while `gsd-*` skills and Claude
  Code's own account-skills folders (`skills/synced/`, `skills/.trash/`, `skills/.staging/`) stay
  behind (see `SHARED_LINKS` in `src/core/config.ts` and `src/sync/skills-sync.ts`). Claude Code
  keeps its copy of the skills enabled on your claude.ai account there. Settings merge a shared base
  with a per-host override, so one machine can run a different model or MCP URL without forking the
  rest. GSD-owned hook entries (scripts whose basename starts with `gsd-`) are filtered out of the
  generated `~/.claude/settings.json` during pull and stripped from `shared/settings.base.json` on
  the next push; GSD reinstalls the correct per-host hook set itself. A pull never overwrites a
  non-gsd hook you add to your live settings; run `nomad capture-settings` to save it so it syncs to
  your other machines.
- **Every push is secret-scanned.** Only an explicit allow-list of paths ever leaves the machine,
  credentials never sync, and gitleaks scans the exact files about to be published. The push aborts
  on any hit, with an interactive menu to redact, allow, or drop the finding. Always publish through
  `nomad push`: the sync repo is an ordinary Git repo, so a manual `git push` from it skips the scan
  entirely and can leak a secret that `nomad push` would have caught. Steady-state pushes scan only
  the transcripts that changed since the last successful push (incremental); a cold start, a
  gitleaks version change, a config file change, or `--full-scan` forces a full rescan.
  `nomad doctor --check-shared` also runs a read-only advisory over memory notes and skill files
  already synced to the repo, flagging (but never blocking on) a secret that already made it through
  in a past push; the fix is the same interactive Redact step `nomad push` offers.
- **Preview before you trust it.** `nomad diff` shows offline what a pull would change (gsd-owned
  hook churn is filtered the same as on pull, so the preview matches what a real pull writes), and
  `--dry-run` on pull and push prints the plan. It still fetches and rebases the sync repo, and
  removes untracked copies of private files from it, saving any that this machine has no identical
  file for. If another machine shared a file with the same name as a private one here, but with
  other content, pull and push stop and change neither, unless a `.gitignore` in the same skill or
  `.claude` folder here still hides yours. On a disk that ignores upper and lower case, names that
  differ only in case count as the same name.
- **One command tells you what is wrong.** `nomad doctor` is a read-only health check: wedged sync
  repo, broken hook references, hooks that would crash on session start because of a missing
  `--preserve-symlinks-main` flag, version drift, oversized backup cache, missing git committer
  identity in the sync repo (a push fails at commit time without one), a never-synced file such as a
  credential or a per-host settings file that Git already tracks inside the repo's `shared/` folder
  (once it is committed the pull-side guard can no longer see it, so doctor names the file and the
  folder name that blocks it), path-map entries whose local project folder no longer exists on this
  machine, a multi-host repo where this machine's hostname-derived key matches no
  `hosts/<HOST>.json` or path-map entry (a sign `NOMAD_HOST` is unset here, so per-host settings and
  session sync will not line up with the other hosts), synced skills with local edits that differ
  from the shared copy, a native Windows shared-config copy that has drifted from the repo's copy (a
  warning, not a failure), and settings drift in both directions: keys present in the repo merge but
  absent from your live `settings.json` (behind; the next `nomad pull` will restore them, fix:
  `nomad pull`) and keys present locally but not yet in the repo (ahead; local-only additions, fix:
  `nomad capture-settings`), plus a warning for a local setting the next pull will remove because
  the repo dropped it. Each issue includes a fix hint. By default the report is compact: it shows
  only checks that need action plus a one-line verdict. Add `--verbose` (or `--all` / `-v`) to see
  the full per-check tree, including everything that passed.
- **Self-healing sync.** Every overwrite is backed up first, and `nomad pull --force-remote`
  recovers two kinds of stuck sync repo: a repo stuck mid-rebase or mid-merge (aborts the operation,
  parks stranded work on a branch, refuses if shared config is at risk), and a repo where the rebase
  was interrupted but the git index was left with unmerged entries and no active operation (clears
  the index via `git reset --mixed HEAD`, surfaces any orphaned stash entry left by the interrupted
  autostash, never discards working-tree edits). On a repo that is not stuck, the flag reports there
  is nothing to recover and pulls normally instead of doing nothing silently.
- **Easy off.** `nomad eject` replaces every managed `~/.claude/` symlink with a real copy in one
  step, so your setup keeps working after you delete the sync checkout and uninstall the CLI.

See the [full feature tour](https://funkadelic.github.io/claude-nomad/features/) for the rest:
opt-in per-project sync, transcript redaction, backup pruning, and more.

## Quickstart

nomad works with two directories:

- **`~/claude-nomad/`** is your private sync repo. This is the one you edit.
- **`~/.claude/`** is Claude Code's live config. nomad regenerates it on every `pull`.

Edit the repo, never the live config. In particular, never hand-edit `~/.claude/settings.json`: it
is rebuilt from the repo on every pull and your changes are lost. Change `shared/settings.base.json`
(or `hosts/<HOST>.json`) in the repo instead, or run `nomad capture-settings` to pull local changes
back into the repo (see [Changing settings](#changing-settings)).

**First host** (once, ever):

```bash
# 1. Install the CLI.
$ npm i -g claude-nomad

# 2. Add a stable host label to ~/.zshrc or ~/.bashrc, then reload.
export NOMAD_HOST=<your-host-label>

# 3. Create your private sync repo and scaffold it. If you already have a
#    ~/.claude/ worth keeping, init offers to seed the repo from it. Run ONE of these:
$ nomad init                   # creates a private repo named claude-nomad-config
$ nomad init --repo my-config  # use a different repo name
$ nomad init --snapshot        # seed from existing ~/.claude/ without being asked
$ nomad init --remote <url>    # use your own empty, private repo on any Git host (no gh needed)

# 4. Publish the scaffold to your private repo.
$ nomad push
```

Not on GitHub? See
[Using a Git host other than GitHub](https://funkadelic.github.io/claude-nomad/quickstart/#using-a-git-host-other-than-github).

**Each additional host:**

```bash
$ npm i -g claude-nomad
$ gh repo clone <your-username>/claude-nomad-config ~/claude-nomad
export NOMAD_HOST=<your-host-label>   # add to ~/.zshrc or ~/.bashrc
$ nomad pull
```

Everyday loop on any host:

```bash
$ nomad doctor   # confirm setup
$ nomad sync     # pull config, then publish local changes, in one step
```

`nomad sync` is the command to reach for day to day: it pulls first (so changes from your other
machines land before anything is pushed, and work that exists only on this machine is kept, not
deleted) and then pushes, under one lock. Only a push that could not go out earlier is sent before
that, so there is no ordering to remember. Output is compact by default: a run prints only a short
Sync summary, not the full status tree; pass `nomad sync --verbose` (or `--all` / `-v`) to see the
full tree. `nomad pull` and `nomad push` are still available as lower-level commands for cases
`sync` does not cover: recovering a wedged repo with `nomad pull --force-remote`, getting the synced
`.planning/` files and project `CLAUDE.md` on a machine you have not used for a long time with
`nomad pull --take-synced`, or resolving a detected secret without the interactive menu via
`nomad push --redact-all` / `--allow` / `--allow-all` (see [Changing settings](#changing-settings)
and [Recovery flows](https://funkadelic.github.io/claude-nomad/recovery/)). The
[FAQ](https://funkadelic.github.io/claude-nomad/faq/) covers what `sync` does and the push/pull
order it enforces.

### Windows

claude-nomad runs natively on Windows (PowerShell or cmd), and WSL2 works too. The everyday loop is
the same either way.

Native Windows cannot use symlinks, so claude-nomad keeps a real copy of your shared config in
`~/.claude/` instead of a symlink. `nomad pull` and `nomad sync` both mirror your local copies into
the repo before they fetch, so an edit you have not published yet is captured rather than
overwritten. If a file cannot be read, because another program is holding it open or its permissions
changed, the pull warns naming the file and the reason, skips that file (or the whole shared folder
it is in), and finishes everything else normally. Close whatever is holding it, or fix its
permissions, and run again to pick it up. A shared name whose copy in the sync repo is there but
points at content that is not, usually because the machine that shared it no longer has the
original, is skipped the same way, with a warning naming it. Remove it from the sync repo, or
restore what it points at, by hand. A copy in the sync repo that cannot be read at all is skipped
and named too, with its own wording: nothing checked where it leads, so the warning asks you to look
at its permissions in the sync repo rather than to restore anything.

```powershell
# 1. Install prerequisites and the CLI. (Using Scoop instead? scoop install gh gitleaks.)
> winget install GitHub.cli
> winget install gitleaks.gitleaks
> npm i -g claude-nomad

# 2. Add a stable host label. PowerShell has no ~/.bashrc equivalent, so set it
#    as a persistent user environment variable instead, then restart your
#    terminal so the new value is picked up.
> [System.Environment]::SetEnvironmentVariable('NOMAD_HOST', '<your-host-label>', 'User')
#    Using cmd instead of PowerShell? The equivalent one-liner is:
#    setx NOMAD_HOST <your-host-label>

# 3. Create your private sync repo and scaffold it.
> nomad init

# 4. Publish the scaffold to your private repo.
> nomad push
```

See the full explainer at <https://funkadelic.github.io/claude-nomad/quickstart/#windows> for how
the copy-sync behaves on pull and push, the 260-character path limit, and the line-endings setting.

### Make your sessions follow you

Session history only syncs for projects you list in `path-map.json`, and a fresh `init` starts with
none, so no sessions sync until you add a mapping. Each entry maps a logical project name to the
absolute path it lives at on each host:

```json
{
  "projects": {
    "my-app": {
      "laptop": "/Users/you/code/my-app",
      "desktop": "/home/you/projects/my-app"
    }
  }
}
```

The host keys (`laptop`, `desktop`) are the same labels you set in `NOMAD_HOST` on each machine, in
lowercase (nomad lowercases the label, so a key with capitals never matches). After editing
`path-map.json`, `nomad push` publishes the matching sessions and `nomad pull` on another host
copies them into place, rewriting the embedded file paths so `claude --resume` finds them at that
host's path.

### Changing settings

There are two ways a settings change reaches the repo, and the right one depends on where you made
it:

- **You are deciding the change:** edit `shared/settings.base.json` (shared by every host) or
  `hosts/<HOST>.json` (one machine only) in the repo, then `nomad push`.
- **Something else already wrote it** (Claude Code or a tool added keys to your live
  `~/.claude/settings.json`): run `nomad capture-settings` to promote those keys into the repo;
  until you do, `nomad pull` leaves `settings.json` unchanged. Add `--host` to land machine-specific
  values (such as absolute paths) in `hosts/<HOST>.json` instead of the shared base.

If `nomad pull` finds settings on this machine that your sync repo does not track, it leaves
`~/.claude/settings.json` as it is, so those settings are not lost. It lists the settings by name
and suggests two fixes: run `nomad capture-settings` to save them to the repo (add `--host` for
values that belong to this machine only), or delete them from `~/.claude/settings.json` if you no
longer want them. Your shared files, skills, sessions, and project extras still update, and the
command exits with a non-zero status so a scripted or cron-driven pull does not report success. Once
you have saved or deleted the settings, the next pull proceeds normally.

When your repo already has hooks and you add another one on this machine, `nomad pull` stops the
same way. It names the new hook by its event, and by its command too when the command is short
enough to show, for example `PreToolUse hook 'python3 ~/x.py'`. Save it with
`nomad capture-settings`, which adds it to the shared hooks for that event. A hook another machine
removed from the repo is removed here too and named by the pull, the same as any other setting, and
`nomad capture-settings` does not save it back.

With `--host`, capture writes that event's whole hook list, shared entries included, into this
machine's host file. Later changes to that event's hooks in the shared file then stop reaching this
machine, and capture warns you before it writes. If your host file already sets its own hooks for
that event, or sets `hooks` to `null`, a plain `nomad capture-settings` does not save the hook and
tells you to add `--host`. A `--host` capture over `hooks: null` replaces the `null`, so the shared
hooks for every other event reach this machine again, and capture warns about that too.

When the repo already has a setting that holds named entries, such as `extraKnownMarketplaces`, and
this machine adds another entry inside it, `nomad pull` stops the same way and names it as
`extraKnownMarketplaces.<name>`. A new field counts at any depth, as long as every level above it is
an object (for example `extraKnownMarketplaces.<name>.source.ref`). A new item in a list the repo
also has counts too, such as a rule added to `permissions.allow`, and pull names it like
`permissions.allow["Bash(ls:*)"]`. An item longer than 200 characters, or one holding control or
invisible characters (such as text-direction marks or line separators), is named by its position and
a short hash instead, such as `permissions.allow[item 4, a48bcc82]`. A key name holding such
characters is shown as a hash too, such as `(key 1f3a9c2e)`. An item is new when the repo's list has
no identical one, so pull treats an edited item as a new one. Reordering a list or removing an item
does not stop the pull. `nomad capture-settings` adds it to the repo's copy of that setting (with
`--host`, to this machine's host file) and never changes an entry the repo already has. When only
this machine's host file has that setting, capture saves the entry only with `--host`. An entry
another machine removed from the repo is removed here too and named by the pull, or by capture when
it updates `settings.json`.

Credential settings are the one exception. Keys that can hold a secret (`env`, `apiKeyHelper`,
`awsAuthRefresh`, `awsCredentialExport`, `otelHeadersHelper`) are never printed, so pull cannot list
them and will not stop for them. When it finds some your repo does not track, it writes
`settings.json` as usual and tells you how many it replaced. Keep values like these in
`~/.claude/settings.local.json`, which nomad never touches.

A setting that another machine removed from the repo is removed here too. Each time nomad writes
your settings, on a pull or a `nomad capture-settings`, it records which settings it wrote on this
machine, with a fingerprint of each value and of each hook. A setting in that record that the repo
no longer carries, and that still has the value nomad wrote, is one nomad put there, so the next
pull removes it. The pull names each setting it removes (so does `nomad pull --dry-run`), and the
file from before the pull stays in `~/.cache/claude-nomad/backup/`. A setting missing from the
record is one you added, and one you changed since is yours now, so either is kept and listed as
above. A removal is handled the same whether it arrives with this pull or reached your repo earlier
through an edit you made, a `nomad push`, or a `nomad pull --dry-run`.

A machine that has not finished a pull yet, or whose cache folder was cleared, has nothing recorded.
There a removal that reached the repo earlier is still listed as a setting you added. Save it or
delete it as above and pull again.

During `nomad push` and `nomad pull`, long-running steps (rebase, secret scan, redacting secrets,
git push, session sync) show an animated progress indicator on an interactive terminal so the CLI
does not look hung, and redacting secrets also shows a file count. In CI and when output is piped,
only plain text lines are printed, with no ANSI control codes, so log output remains grep-stable.

When `nomad push` detects a potential secret, it drops into an interactive menu (TTY) or aborts with
a recovery hint (non-TTY/CI). These non-interactive recovery paths are available without the menu:

- `nomad push --full-scan`: ignore the per-host push manifest and rescan all transcripts, then
  rewrite the manifest on success. Use this after upgrading gitleaks, after editing a gitleaks
  config file, whenever you want to be certain nothing slipped through an incremental scan, or after
  a push that stopped partway, since it copies the sessions on this machine into the sync repo again
  (a file that only another machine changed keeps its newer version) and drops what the stopped push
  left there uncommitted for sessions that are gone here, as long as the project is still mapped on
  this machine and its folder under `~/.claude/projects/` is still there and is not a link. Sessions
  that were never on this machine stay in the sync repo. Composes freely with `--dry-run` and all
  resolution modes.
- `nomad push --redact-all`: scrub every finding from the local file in place (a transcript, memory
  note, skill or synced project file), then push. If nomad sees up front that it cannot redact one
  of them (for example an active session, or a settings file), or finds a copy of a secret that
  gitleaks does not see, nothing is changed and the push stops so you can handle those yourself. If
  redacting fails later on, some files can already be redacted; their backups have the originals.
- `nomad push --allow <rule>`: record findings matching one gitleaks rule id as false positives
  (appends their fingerprints to `.gitleaksignore`), then re-scan and push.
- `nomad push --allow-all`: record every current finding as a false positive, then re-scan and push.
- `nomad allow <fingerprint>...`: after a push that stopped, record specific findings in
  `.gitleaksignore`. Then push again.

An allow entry covers only the text that was scanned. If the line changes, nomad asks again. Older
versions still go by the line number alone, so update nomad on every machine.

All allow paths always re-scan after writing the allowlist; a surviving finding still aborts the
push. See [Recovery flows](https://funkadelic.github.io/claude-nomad/recovery/) for the full
decision tree.

If a previous `nomad pull` left the sync repo in a stuck state, run `nomad pull --force-remote` to
auto-recover. It handles two cases: a repo stuck mid-rebase or mid-merge (saves files with
uncommitted changes to the backup folder, aborts the in-progress operation, parks stranded commits
on a `nomad/stranded-<ts>` branch, resets to `origin/main`, then re-pulls; on native Windows this
also replaces your shared config with the repo's version, and the pull says where your previous
copies are; refuses if stranded or dirty tracked changes touch synced config), and a repo where the
rebase was torn down but the git index still has unmerged entries with no active rebase or merge in
progress (saves staged versions that differ from the file on disk and from your last commit to the
backup folder, clears the stuck index via `git reset --mixed HEAD`, preserving working-tree edits,
surfaces any orphaned autostash entry, then re-pulls; stops after the index repair if a file from
the conflict still differs from your last commit, so conflict markers are never copied into your
live config). Run `nomad doctor` first if you are unsure which state you are in; the Repository
section names the specific problem and points at the right fix.

If an external tool (such as Claude Code or GSD) wrote new keys into your `~/.claude/settings.json`
that are not yet in your shared repo, run `nomad capture-settings` to promote them, or to save a
hook or other entry it added inside a setting your repo already tracks (such as a plugin
marketplace). Until you do, `nomad pull` leaves `settings.json` unchanged rather than drop them.
With `--host`, the keys land in `hosts/<NOMAD_HOST>.json` instead of `shared/settings.base.json`
(useful for machine-specific values such as absolute paths). `--dry-run` shows what would be written
without touching anything. Before it writes, `capture-settings` shows the destination and the keys
and asks you to confirm; pass `--yes` (or `-y`) to skip the prompt, which is required when running
without an interactive terminal. `nomad push` also warns when it detects ahead-drift so you have a
prompt to act before the push completes.

## Claude Code plugin

An optional companion plugin puts nomad one slash away inside Claude Code, warns you at session
start when your synced setup has drifted, and tells you when you changed shared config and have not
pushed it. It is a thin layer over the CLI: install `claude-nomad` first (minimum version
`>= 0.57.0`), then add the plugin.

```text
/plugin marketplace add funkadelic/claude-nomad
/plugin install nomad@claude-nomad
```

It adds `/nomad:sync`, `/nomad:pull`, `/nomad:diff`, `/nomad:push`, `/nomad:capture-settings`,
`/nomad:adopt`, `/nomad:doctor`, and `/nomad:clean`, plus a session-start drift check and a hint
about config you have not pushed. Each nomad release includes the plugin, with the same version
number. The two do not have to match, but the plugin requires nomad `>= 0.57.0`, the first version
with `nomad sync`, and reads the doctor command's status output. See the
[plugin guide](https://funkadelic.github.io/claude-nomad/plugin/) for details.

## Requirements

- Node.js 22.22.1 or newer (24 LTS recommended)
- Git
- [`gitleaks`](https://github.com/gitleaks/gitleaks) (required for `nomad push`)
- `gh` ([GitHub CLI](https://cli.github.com/)), required by `nomad init` unless you use
  `nomad init --remote <url>`

Works on macOS, Linux (including WSL2), and native Windows (PowerShell or cmd). See
[Windows](#windows) above for the native Windows equivalents of the install and host-label steps and
the copy-sync trade-off.

**Optional:** [curl](https://curl.se/) or [wget](https://www.gnu.org/software/wget/) for the
version-staleness check and `nomad doctor --check-schema`. The CLI works without them. The opt-in
`nomad doctor --check-remote` flag reads the locally cached `origin/main` remote-tracking ref (no
curl or wget needed) and verifies that `shared/` and a valid `path-map.json` are present there; it
skips with a `⚠︎` when the ref is unavailable, and is non-fatal in all cases.

## Exit codes

Every `nomad` subcommand exits with one of a small set of codes, so a script or cron wrapper can
branch on `$?` without parsing stderr text.

| Code | Name             | Meaning                                                                                                                                       |
| ---- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success          | Completed successfully.                                                                                                                       |
| 1    | Generic failure  | Unclassified failure; the default for any error not covered below.                                                                            |
| 2    | Usage            | Bad argv: an unknown subcommand, an unknown flag, or a malformed flag value.                                                                  |
| 4    | Conflict         | The sync repo is wedged (e.g. an unresolved rebase) and needs manual git resolution.                                                          |
| 5    | Leak blocked     | gitleaks found a secret in what push would send, and the push was aborted.                                                                    |
| 6    | Settings blocked | Pull (or the pull half of `nomad sync`) found settings on this machine that are not in the sync repo, so it did not write your settings file. |
| 130  | Interrupted      | You pressed Ctrl+C at an interactive prompt, so nomad stopped without finishing.                                                              |

A run skipped because another nomad process already holds the lock also exits 0: this is an
intentional no-op skip, not a failure, so a backgrounded shell-rc or cron invocation never raises a
false alarm from a concurrent run. Value `3` is reserved for future use.

## Crash reports

If `nomad` ever hits an unexpected bug, it does not dump a raw stack trace. It prints a short "this
looks like a bug" banner (with a link to the issue tracker) and writes a small report you can attach
to a bug report if you choose. The exit code is unchanged: an unexpected crash exits `1`, and a
documented failure still exits with its own code from the table above. A prompt you cancel yourself
is not a crash: it exits `130` and writes no report.

What this means for you:

- **The report stays on your machine.** It is written to `~/.cache/claude-nomad/crash/` and nothing
  is ever uploaded anywhere. The file sits there until you decide to share it or delete it.
- **The saved report is scrubbed twice.** First a structural pass rewrites your home directory to
  `~` and your hostname to a placeholder (absolute paths are personal information a secret scanner
  would not catch), and redacts credential-shaped tokens it recognizes (GitHub, GitLab, Slack, and
  AWS keys, plus any credentials embedded in a URL); this pass needs no external tools. Then a
  best-effort secret scan runs the same gitleaks-based redaction nomad already uses for session
  transcripts. The secret scan works on a temporary, owner-only (`0o600`) copy that already has the
  structural scrub applied; that scratch file is deleted immediately after the scan, and only the
  fully redacted report is kept.
- **It degrades safely without gitleaks.** If gitleaks is not installed, the structural scrub and
  the credential-shape backstop still run and the report is still written, with a one-line note that
  the deeper secret scan did not run. The backstop catches common token shapes but not everything,
  so still give the report a glance before posting it publicly.
- **It is small and bounded.** The report contains only the nomad version, the command you ran
  (bounded, and including any flag values you typed), the error name and message, a trimmed stack,
  your platform, the Node.js version, and a timestamp. It never includes an environment dump or the
  contents of any file.
- **The directory manages itself.** Only the most recent reports are kept; older ones are pruned
  automatically on the next crash. There is no `nomad clean` flag for the crash directory, by
  design.

## Learn more

- [How it works](https://funkadelic.github.io/claude-nomad/how-it-works/): path remapping, settings
  merge, what syncs and what doesn't
- [When copies differ](https://funkadelic.github.io/claude-nomad/when-copies-differ/): what push and
  pull do when a file is not the same on two machines
- [GSD-aware sync](https://funkadelic.github.io/claude-nomad/gsd-aware-sync/): what nomad does for
  GSD users out of the box
- [Setup and migration](https://funkadelic.github.io/claude-nomad/quickstart/): full setup
  walkthrough, migrating an existing `~/.claude/`
- [Recipes](https://funkadelic.github.io/claude-nomad/recipes/): copy-pasteable example configs for
  common setups, from scratch to cross-OS remapping and GSD integration
- [Commands reference](https://funkadelic.github.io/claude-nomad/commands/): all CLI flags
- [Claude Code plugin](https://funkadelic.github.io/claude-nomad/plugin/): /nomad slash commands and
  the session-start drift check
- [Recovery flows](https://funkadelic.github.io/claude-nomad/recovery/): backups, drop-session,
  redact, gitleaks allowlist, non-interactive allow
- [FAQ](https://funkadelic.github.io/claude-nomad/faq/): common questions, like the right push/pull
  order when both sides have changes
- [Contributing](https://funkadelic.github.io/claude-nomad/contributing/)
- [Security policy](https://funkadelic.github.io/claude-nomad/security/)
