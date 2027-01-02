# claude-nomad Plugin

Companion Claude Code plugin for the standalone
[claude-nomad](https://github.com/funkadelic/claude-nomad) sync CLI. Adds `/nomad:sync`,
`/nomad:pull`, `/nomad:push`, `/nomad:doctor`, `/nomad:clean`, `/nomad:diff`,
`/nomad:capture-settings` and `/nomad:adopt` slash commands plus a session-start drift warning and a
hint about config you have not pushed yet.

## Table of contents

- [Requires the nomad CLI](#requires-the-nomad-cli)
- [Install](#install)
- [Commands](#commands)
- [SessionStart hook](#sessionstart-hook)
- [Unsynced config hint](#unsynced-config-hint)

## Requires the nomad CLI

The plugin shells out to the `nomad` binary for all operations. It reimplements no sync logic of its
own. Install the standalone CLI separately before using the plugin:

```sh
npm i -g claude-nomad
```

**Minimum version: `>= 0.57.0`.** Each nomad release includes the plugin, with the same version
number. The two do not have to match, but `/nomad:sync` calls `nomad sync`, which first shipped in
0.57.0. On an older CLI that command errors, and on one older than 0.35.0 `/nomad:clean` does too.
Run `npm i -g claude-nomad` to update to the latest version.

If `nomad` is not on your PATH, the slash commands fail with a shell `command not found` error (they
shell out to `nomad` directly). The hooks, by contrast, stay silent, so the plugin can be enabled
globally without noise on hosts that lack the CLI.

## Install

**Production install (recommended):**

1. Add the marketplace catalog to Claude Code:

   ```text
   /plugin marketplace add funkadelic/claude-nomad
   ```

2. Install the plugin from the catalog:

   ```text
   /plugin install nomad@claude-nomad
   ```

If you install mid-session, run `/reload-plugins` to activate the new commands immediately.

To update the plugin later, run these in a terminal and restart Claude Code:

```sh
claude plugin marketplace update claude-nomad
claude plugin update nomad@claude-nomad
```

**Local development:**

Load the plugin for a single session without installing it globally:

```sh
claude --plugin-dir ./.claude-plugin/nomad-plugin/
```

## Commands

### `/nomad:sync`

Pulls, then pushes, in one step. Runs `nomad sync`. Accepts `--dry-run` to preview both halves
without applying them. If the push half finds a secret, nothing is sent, but the pull may already
have been applied: see `/nomad:push`.

### `/nomad:pull`

Syncs `~/.claude/` from the shared repo. Equivalent to running `nomad pull` in a terminal. Run this
after switching machines or when another host has pushed an update.

Accepts `--dry-run` to preview changes without applying them.

### `/nomad:diff`

Shows an offline, read-only preview of what a `pull` would change against the current local repo
state. Unlike `/nomad:pull --dry-run`, it takes no lock and touches nothing, so it is safe to run
any time to see whether a pull has pending changes.

### `/nomad:push`

Sends this machine's changes and sessions to the shared repo. Runs `nomad push`. Accepts `--dry-run`
to preview, and the other `nomad push` flags.

If the scan finds a secret, push stops and sends nothing. Claude Code then reports that the command
failed, with a list of the findings and the command that allows each false positive. nomad never
prints a whole secret. To redact the real ones, run `/nomad:push --redact-all`, or remove them from
the files yourself. To choose for each finding in a menu, run `nomad push` in a terminal.

Only you can start the plugin's commands, by typing them. Claude can still run `nomad` in its shell
if you allow it.

A first push or one with `--full-scan` can take several minutes. Claude Code moves a command that
runs longer than two minutes to the background and may stop it later, so run those in a terminal.

### `/nomad:doctor`

Runs `nomad doctor` health checks: symlink state, settings drift, path-map validation, gitleaks
probe, and remote reachability. Useful for diagnosing why pull or push is behaving unexpectedly.

### `/nomad:clean`

Prunes the host-local backup snapshots that pull and push accumulate. Runs `nomad clean --backups`.
With no arguments it removes only snapshots older than 14 days, so recent backups are kept. Pass
`--keep <N>` to retain the N newest snapshots instead (useful when recent backups have grown large),
`--older-than <dur>` for a custom age cutoff, or `--dry-run` to preview what would be removed.

### `/nomad:capture-settings`

Saves settings that are only in this machine's `~/.claude/settings.json` to the sync repo, so that
the next pull keeps them. Runs `nomad capture-settings`. Pass `--dry-run` to see which settings
those are, then `--yes` to save them. Without `--yes` it writes nothing. Add `--host` to save them
for this machine only. Then push to send them.

### `/nomad:adopt`

Starts syncing a folder or file that is only in this machine's `~/.claude/`, for example
`/nomad:adopt commands`. It works for the names that nomad shares by default and the ones you added
to `sharedDirs`. Runs `nomad adopt`, which saves a backup first. Add `--dry-run` after the name to
preview. Then push to send it.

## SessionStart hook

When a Claude Code session starts (including `--resume`, `/clear`, and post-compaction), the plugin
runs `nomad doctor` and injects any WARN or FAIL lines into session context. The check runs at
session start and finishes in about two seconds (bounded by a three-second network ceiling). If
everything is clean, the hook outputs nothing. The hook never mutates `~/.claude/` and always exits
0, so a doctor FAIL can never prevent a session from starting.

The hook is also silent when `nomad` is not installed, so the plugin can be enabled globally without
interfering on hosts that do not use the nomad sync workflow.

## Unsynced config hint

After each reply from Claude, a `Stop` hook checks whether your shared config changed on this
machine and was not pushed yet. If so, you see one line:

```text
nomad: my-statusline.cjs changed and is not synced yet. Run `nomad push` to send it.
```

It covers your shared files, your skills, the files in `hosts/` and `path-map.json`, but not
sessions or project files such as `.planning/`. It names each file once per session, until you push.
Only you see the line, not Claude, and the hook never pushes anything. It works offline and
remembers the names in `~/.cache/claude-nomad/unsynced-hint.json`.

It does not notice edits to `~/.claude/settings.json`, because nomad generates that file. The
SessionStart hook reports those. On native Windows, shared files other than skills are copies, so
the hint does not notice edits to them either. Nor does it name a skill file that you deleted,
turned into a link, or set back to an older text.
