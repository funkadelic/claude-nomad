---
title: Quickstart
description: Install and configure claude-nomad in four steps.
---

## Requirements

- Node.js 22.22.1 or newer (24 LTS recommended). npm warns on older versions.
- Git
- [`gitleaks`](https://github.com/gitleaks/gitleaks) 8.30.x. `nomad push` needs it and stops without
  it.
- [GitHub CLI](https://cli.github.com/) (`gh`), logged in, for `nomad init`. You do not need it if
  you use your own repo with `nomad init --remote <url>` (see
  [Using a Git host other than GitHub](#using-a-git-host-other-than-github)). On later machines it
  is optional, but without it nomad cannot check that a GitHub repo is still private.

**Optional:** [curl](https://curl.se/) or [wget](https://www.gnu.org/software/wget/), which
`nomad doctor` uses to look for new versions and for `--check-schema`.

## First host (once, ever)

```bash
# 1. Install the CLI.
$ npm i -g claude-nomad

# 2. Name this machine: add this line to ~/.zshrc or ~/.bashrc, then reload.
export NOMAD_HOST=<your-host-label>

# 3. Create your private sync repo on GitHub.
$ nomad init   # named claude-nomad-config; use --repo <name> for another name

# 4. Publish the scaffold to your private repo.
$ nomad push
```

Then the everyday loop on any host:

```bash
$ nomad doctor   # confirm setup
$ nomad sync     # pull config, then publish local changes, in one step
```

`nomad sync` pulls first and then pushes. Use `nomad pull` and `nomad push` when you need their
extra flags; see the [command reference](/claude-nomad/commands/#sync).

## Each additional host

```bash
$ npm i -g claude-nomad
$ gh repo clone <your-username>/<your-repo-name> ~/claude-nomad   # default: claude-nomad-config
export NOMAD_HOST=<your-host-label>   # add to ~/.zshrc or ~/.bashrc
$ nomad pull
```

## Using a Git host other than GitHub

`nomad init --remote <url>` points nomad at a repo you made yourself, on GitLab, Codeberg, Gitea, or
a bare repo on your own server over SSH. Syncing works the same as with GitHub, and you do not need
`gh`.

1. On your host, create an **empty, private** repo (no README, no license file, nothing in it).
   nomad can only check this on `github.com`, so make sure it is private and stays
   that way: it will hold your session transcripts.
2. On your first machine, run `nomad init --remote <url>`, for example
   `nomad init --remote git@codeberg.org:you/claude-nomad-config.git`, then `nomad push`.
3. On every other machine, clone your repo instead of using `gh repo clone`, then pull:

```bash
$ git clone -b main <url> ~/claude-nomad
export NOMAD_HOST=<your-host-label>   # add to ~/.zshrc or ~/.bashrc
$ nomad pull
```

If the repo is not empty, `nomad init --remote` stops. If it already holds your nomad config, clone
it and run `nomad pull`, as in step 3. If it only holds a README or a license, create a new repo
without those files and use that. The 100 MiB limit on a single session file applies on every host.

Use an SSH URL, or let a Git credential helper store your password. Git saves a password or token
typed into the URL as plain text in `~/claude-nomad/.git/config`.

## Windows

claude-nomad runs natively on Windows (PowerShell or cmd), and WSL2 works too. The everyday loop is
the same either way.

:::note[How native Windows differs]
On macOS, Linux and WSL2, nomad **symlinks** your shared config into `~/.claude/`, so there is one
file: the one in your sync repo.

On native Windows, symlinks need Developer Mode or admin rights, so nomad keeps a **real copy** in
`~/.claude/` and keeps the two in step. This is the same with Developer Mode on.
:::

The steps are the same as [First host](#first-host-once-ever) and
[Each additional host](#each-additional-host) above, with a few PowerShell differences:

```powershell
# 1. Install the CLI.
> npm i -g claude-nomad

# 2. Name this machine. PowerShell has no ~/.bashrc equivalent, so set it
#    as a persistent user environment variable instead, then restart your
#    terminal so the new value is picked up.
> [System.Environment]::SetEnvironmentVariable('NOMAD_HOST', '<your-host-label>', 'User')
#    Using cmd instead of PowerShell? The equivalent one-liner is:
#    setx NOMAD_HOST <your-host-label>

# 3. Create your private sync repo on GitHub.
> nomad init

# 4. Publish the scaffold to your private repo.
> nomad push
```

Good to know on native Windows (WSL2 behaves like Linux):

- **Installing gh:** `winget install GitHub.cli` (or `scoop install gh`), then `gh auth login`. You
  need it before `nomad init` on the first host.
- **Cloning on another machine:** write the folder as `$HOME\claude-nomad` in PowerShell or
  `%USERPROFILE%\claude-nomad` in cmd, because `~` may not work there.
- **Installing gitleaks:** `winget install gitleaks.gitleaks` (or `scoop install gitleaks`).
- **Shared config is copied, not symlinked.** `nomad pull` and `nomad sync` copy your edits and
  deletions into the sync repo before they fetch. If nomad cannot read a file, it warns you and
  names it. The first pull after upgrading from an older version can bring back a file you deleted;
  delete it again. See
  [Shared config on native Windows](/claude-nomad/commands/#shared-config-on-native-windows) for the
  details.
- **This copy step skips your secrets:** your Claude login and credential files, per-host settings,
  prompt history, stats cache, and files named like a credential, such as `.env` or a private key.
  Session transcripts are synced separately.
- **Allowed findings may not carry over.** gitleaks records the file path with backslashes on native
  Windows and forward slashes elsewhere. A finding you allowed on native Windows can come up again
  on macOS, Linux or WSL2, and the reverse. Allow it again there.
- **Long paths.** Session folders can go past the 260-character path limit. `nomad doctor` warns if
  `git config core.longpaths` or the `LongPathsEnabled` registry value is off. Turn both on.
- **Line endings.** `nomad init` writes a `.gitattributes` with `* -text`, so Git never converts
  line endings. If your sync repo is older and lacks that line, `nomad doctor` warns you. Add it, or
  a native Windows checkout can rewrite every text file.

## Privacy by default

Keep your sync repo private: session transcripts contain the full text of your conversations.
`nomad init` stops if a GitHub repo you give it, or one that already has the name you picked, is not
private. Creating a new GitHub repo needs `gh`. With a repo of your own that it cannot check (no
working `gh`, or not on `github.com`), init carries on and reminds you to make sure the repo is
private before you push.

`nomad push` and `nomad sync` check again every time. If GitHub says the repo is not private, they
stop before changing anything, and no flag overrides that. `nomad pull` and `--dry-run` previews
still work. When push or sync cannot check, they carry on without a message; `nomad doctor` tells
you the privacy was not checked.

`nomad init` also tries to turn off GitHub Actions on the new repo, so no workflow can print your
transcripts into build logs. If that fails, it prints the command to run yourself. Pass
`--keep-actions` to skip that, for example when your organization already has an Actions policy.

:::caution
If you ever make the repo public, anyone can read your session transcripts. **Keep it private.**
:::

## Per-project Claude config: in-repo vs sidecar

Some projects commit their Claude config (a `.claude/` directory with `hooks/`, `agents/`,
`commands/` and a project `settings.json`) to their own Git repo. Others keep it local and list it
in `.gitignore`. Nomad's per-project extras are for the second case only.

- **Committed to the project repo:** do nothing in nomad. Cloning the project already brings
  `.claude/`. If you also add it to `extras`, a pull can overwrite the committed version.
- **Git-ignored:** add `.claude` to the project's entry in the `extras` field of `path-map.json`.
  Push leaves out session transcripts, `settings.local.json` and caches.

The same goes for `.planning/` and a project's `CLAUDE.md`. See
[How it works](/claude-nomad/how-it-works/) for the fields and what is filtered.

## Setup: first host in detail

`nomad init` creates the private repo with `gh`, or uses your own repo with `--remote <url>`. Then
`nomad push` publishes it.

```bash
# Install the CLI.
$ npm i -g claude-nomad

# Name this machine (add the line to ~/.zshrc or ~/.bashrc, then reload).
# Do this before nomad init, which uses the name for this machine's settings file.
export NOMAD_HOST=<your-host-label>

# Create the private sync repo. Run ONE of these:
$ nomad init                   # asks whether to copy your existing ~/.claude/ config
$ nomad init --repo my-config  # the same, with a different repo name
$ nomad init --snapshot        # copies your existing config without asking
```

`nomad init` never overwrites an existing scaffold: it stops and names the file in the way.
`nomad pull` stops on a repo that was never set up and tells you to run `nomad init`.

`NOMAD_HOST` replaces the machine's hostname, which can be a name like `WINDOWS-I5NT6OH` on WSL2 or
`<name>.local` on macOS. Pick a short name per machine, such as `wsl-laptop`, `macbook` or
`homelab-nuc`. `nomad doctor` shows the name in use.

Edit `path-map.json` to add your logical projects (see [How it works](/claude-nomad/how-it-works/)), then:

```bash
$ nomad doctor                # read-only state check; reports host, repo state, and any check
                              # needing action (compact by default; -v shows all passing checks),
                              # each marked checkmark (pass) / cross (fail) / warning (warn)
$ nomad doctor --check-shared # read-only gitleaks preflight over the session transcripts a push
                              # would stage
$ nomad diff                  # preview what nomad pull would change on this host; no lock,
                              # no network, no mutation
$ nomad push                  # send current state to the private remote
$ nomad pull                  # apply on another host (or this one after a remote update)
```

`nomad pull --dry-run` shows the same preview, but fetches the latest remote state first.

If this machine already has its own files in `~/.claude/` (a `CLAUDE.md`, `commands/` or `rules/`,
say), the first `nomad pull` moves any that the sync repo also has into
`~/.cache/claude-nomad/backup/<timestamp>/` and puts the synced version in their place. If the
synced copy is still the empty one from `nomad init`, pull keeps yours instead. To start from this
machine's files, see [Usage](/claude-nomad/usage/) before you pull.

## Setup: each additional host in detail

```bash
# Install the CLI.
$ npm i -g claude-nomad

# Clone your private data repo (<your-repo-name> defaults to claude-nomad-config).
$ gh repo clone <your-username>/<your-repo-name> ~/claude-nomad
# or with plain git:
$ git clone git@github.com:<your-username>/<your-repo-name>.git ~/claude-nomad

# Add to ~/.zshrc or ~/.bashrc, then reload.
export NOMAD_HOST=<your-host-label>

$ nomad pull   # apply config to ~/.claude/
```

Starting `nomad` compiles and downloads nothing. `nomad pull` does need the network, to reach your
sync repo.
