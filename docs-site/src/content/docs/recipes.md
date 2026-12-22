---
title: Recipes
description: Copy-pasteable example configs for common claude-nomad setups, from a fresh host to cross-OS remapping and GSD integration.
---

Complete example configs for common setups. Every `path-map.json` below is at the root of your
private sync repo. Pick the closest recipe and change the names.

The recipes assume this layout:

```text
<your-sync-repo>/
  path-map.json            # the config you edit in these recipes
  shared/
    settings.base.json     # settings common to every host
    CLAUDE.md              # your global instructions (symlinked into ~/.claude/)
  hosts/
    <host>.json            # per-host settings overrides
```

Your host label comes from the `NOMAD_HOST` environment variable, or the machine's hostname if it is
not set. Nomad lowercases it, so the keys in `path-map.json` and the `hosts/<label>.json` file name
must be lowercase. Set it once per machine in your shell rc:

```bash
export NOMAD_HOST=macbook
```

## Table of contents

- [From scratch (single host)](#from-scratch-single-host)
- [Cross-OS project remapping](#cross-os-project-remapping)
- [Per-host settings overrides](#per-host-settings-overrides)
- [Seed the repo from an existing ~/.claude/](#seed-the-repo-from-an-existing-claude)
- [GSD integration](#gsd-integration)
- [Per-project extras (.claude sidecar)](#per-project-extras-claude-sidecar)
- [Third-party tool directory](#third-party-tool-directory)
- [Stop using nomad (offboard a machine)](#stop-using-nomad-offboard-a-machine)

## From scratch (single host)

Start here on the first machine, with nothing synced yet.

```bash
# 1. Install the CLI.
npm i -g claude-nomad

# 2. Give this machine a stable label, then reload your shell (~/.bashrc for bash).
echo 'export NOMAD_HOST=macbook' >> ~/.zshrc && source ~/.zshrc

# 3. Create your private sync repo and scaffold it.
nomad init --repo my-config   # bare `nomad init` names it claude-nomad-config

# 4. Publish the scaffold.
nomad push
```

The scaffold writes a minimal `path-map.json`:

```json
{
  "projects": {}
}
```

An empty `projects` map is fine: your global config syncs without it. Add projects when you want
their sessions on your other machines, as in the next recipe. After this, run `nomad sync` on any
machine to pull and push in one step.

## Cross-OS project remapping

The same project often has a different path on each machine, so Claude Code stores its sessions in a
different directory on each one. Map one name to both paths:

```json
{
  "projects": {
    "app": {
      "macbook": "/Users/you/app",
      "linux-box": "/home/you/app"
    }
  }
}
```

The keys under `"app"` are host labels (each machine's `NOMAD_HOST`), and the values are the
project's absolute path there. Push copies this host's sessions into the repo under the name `app`,
and pull copies them into the right directory on each host. Add one block per project. Projects that
are not listed are left alone.

## Per-host settings overrides

`~/.claude/settings.json` is regenerated on every pull as a deep merge of
`shared/settings.base.json` (common to all hosts) with `hosts/<host>.json` (this machine only). Put
shared settings in the base and per-machine differences in the host file.

`shared/settings.base.json`:

```json
{
  "env": {
    "EDITOR": "nvim"
  },
  "permissions": {
    "allow": ["Bash(git status)", "Bash(git diff)"]
  }
}
```

`hosts/macbook.json`:

```json
{
  "env": {
    "EDITOR": "code --wait"
  }
}
```

On `macbook`, `EDITOR` becomes `code --wait`, and the `permissions.allow` list from the base stays.
Lists replace, they do not add up: if `hosts/macbook.json` set its own `permissions.allow`, it would
replace the base list. `null` in a host file blanks out the base value.

Do not edit `~/.claude/settings.json` by hand, because the next pull rebuilds it. To keep a setting
you already added there, run `nomad capture-settings` (with `--host` for this machine only). It
cannot save every kind of change; see [capture-settings](/claude-nomad/commands/#capture-settings).

## Seed the repo from an existing ~/.claude/

To start from the config this machine already has:

```bash
nomad init --repo my-config --snapshot
```

`--snapshot` copies your global config into `shared/` and your `settings.json` into
`hosts/<host>.json`. The originals are not changed. Look over both, then publish:

```bash
nomad push
```

Other hosts then `nomad pull` to adopt the same config.

## GSD integration

Nomad leaves GSD's own skills, hooks and agents alone, because GSD installs them on each machine. So
install it on each one:

```bash
npm i -g @opengsd/gsd-core
```

To sync a project's `.planning/` directory, add it under `extras`, with the same project name as in
`projects`:

```json
{
  "projects": {
    "app": {
      "macbook": "/Users/you/app",
      "linux-box": "/home/you/app"
    }
  },
  "extras": {
    "app": [".planning"]
  }
}
```

See [GSD-aware sync](/claude-nomad/gsd-aware-sync/) for everything nomad does with GSD.

## Per-project extras (.claude sidecar)

A project can also sync its own `<repo>/.claude/` directory (not the global `~/.claude/`). List the
extras you want per project. `.planning`, `CLAUDE.md` and `.claude` are supported:

```json
{
  "projects": {
    "app": {
      "macbook": "/Users/you/app",
      "linux-box": "/home/you/app"
    }
  },
  "extras": {
    "app": [".planning", ".claude"]
  }
}
```

Push leaves out credential files, `worktrees/`, files a `.gitignore` in the folder hides, and names
on the never-synced list, such as `settings.local.json`, `plans/` and `tasks/`. Everything else in
`.claude/` is synced. Add a name only if the project git-ignores it. See
[How it works](/claude-nomad/how-it-works/).

### Per-project plugins

Nomad syncs your plugin settings but not the plugins themselves, so install each plugin once per
machine. For one project, run `claude plugin install <plugin>@<marketplace> --scope project` in it
on each machine (add the marketplace first if it is missing). That writes the setting to
`.claude/settings.json`. Commit the file if collaborators should have the plugin too; each of them
still runs the install.

## Third-party tool directory

If another tool installs a directory under the global `~/.claude/`, share it with the top-level
`sharedDirs` field:

```json
{
  "projects": {},
  "sharedDirs": ["my-tool"]
}
```

Then run `nomad adopt my-tool` on the machine that has it, and `nomad push`. The directory becomes a
symlink to `shared/my-tool` (a real copy on native Windows, which pull and push keep in step).
Everything in it is synced, except credential files and per-host settings.

A name is refused, in any mix of upper and lower case, when it:

- is not a single path segment (it has `/` or `..`, or ends in `.`)
- is on the never-synced list, such as `plans` or `settings.local.json`
- is reserved: `hooks`, `agents` and `skills`, among others
- looks like a credential file: `.env`, `id_rsa`, `credentials`, `*.pem`, `*.key`
- is a native Windows device name, such as `nul`, `con` or `com1`, on every platform

`nomad pull` skips a refused name with a warning, and `nomad adopt` stops with an error.
`nomad doctor` lists each one with the reason. If an older version of nomad already shared a name
that is now refused, clean it up by hand:

- **`~/.claude/<name>` links to `shared/<name>`:** copy the content out first
  (`cp -RL ~/.claude/<name> /somewhere/safe`), then remove both. Deleting only `shared/<name>`
  destroys your only copy.
- **It links somewhere else:** it is not nomad's. Leave it and remove the entry from `sharedDirs`.
- **The link is broken:** do not delete anything under `shared/` yet, because it may hold the only
  copy left. Recover what you need, then remove the link.
- **Only `shared/<name>` is left:** remove it by hand.

## Stop using nomad (offboard a machine)

`nomad eject` leaves your `~/.claude/` working without nomad. It replaces each nomad symlink with a
real copy, so nothing breaks when you delete the sync repo:

```bash
# Preview what would be materialized, without writing anything.
nomad eject --dry-run

# Replace every managed symlink with a real copy.
nomad eject
```

Eject leaves real files alone and stops if it finds a broken link, before it copies anything. On
native Windows the files are already real copies. It also deletes nomad's records about this
machine, so you can set nomad up again later. At the end it prints the steps that are left for you:

```bash
# 1. Remove the CLI.
npm uninstall -g claude-nomad

# 2. Drop the env vars from your shell profile.
#    (NOMAD_HOST and NOMAD_REPO.)

# 3. Optional: delete the local clone of the sync repo once you no longer need it.
rm -rf ~/claude-nomad

# 4. Optional: delete the private sync repo on GitHub.

# 5. Optional: delete nomad's cache folder (backups and crash reports) once you no
#    longer need the backups in it.
rm -rf ~/.cache/claude-nomad
```

Your config, sessions and settings stay where they are, as plain files.
