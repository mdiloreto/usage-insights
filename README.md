# Insights

A native [Herdr](https://herdr.dev) dashboard for coding-agent token usage.
See which models you use, how usage changes over time, and your daily activity.
Reads local sessions from **Pi, Codex, Claude Code, OpenCode, and Antigravity**.

<img width="1204" height="538" alt="Tokens history" src="preview-history.png" />

![Insights](preview.png)

## Install

Ask your agent:
```
Read https://github.com/harshcurious/usage-insights/blob/main/INSTALL.md and install Insights following it.
```

Or install from a checkout:

```sh
git clone https://github.com/harshcurious/usage-insights.git
cd usage-insights
npm run install:local
```

With Herdr running, the installer checks the `insights` mod and adds an
**Insights** button beside the native tabs; clicking it reuses the current
space's dashboard tab, opening one only when absent. It installs `mods/insights/`
and records ownership in `data/insights/`. Shipped files, tabs, keys, terminals,
and usage data are unchanged. See [INSTALL.md](INSTALL.md) for the layout and
click-state rules. Set `HERDR_APP_HOME` to use a different app home.

## Use

- Compare models and providers with period filters and up/down trends.
- Explore a stacked usage chart, daily heatmap, lifetime totals, and streaks.
- Open **Settings** to choose sources, edit paths, toggle cached tokens, or
  change the palette and refresh interval.

## Fleet

The dashboard also shows what the **other machines** connected to Herdr used. A
**Fleet usage** card sits above the local sections: one row per machine with
the tokens it used in the selected period, the fleet total, and how fresh that
machine's data is.

```
Fleet usage        All time · 1.56B tokens across 1 machine
192.168.88.251     1m old                              1.56B
```

The numbers obey the same period, the same facets and the same
"include cached tokens" rule as this computer's, because they come out of the
same analytics.

### How a machine is measured

The collector runs **on the machine that owns the sessions**: it reads local
session files, so it has to be local. Each measured host therefore runs the
collector itself, and the viewer only reads what that host collected.

- A machine that runs Herdr already has the collector: the mod installs it and
  keeps it fresh.
- A measured host **without** Herdr (an Omarchy box, a server) installs the
  collector and a timer:

  ```sh
  git clone https://github.com/mdiloreto/usage-insights.git
  cd usage-insights
  bash scripts/install-headless.sh --install --enable
  ```

  It installs the collector under `~/.local/share/herdr-insights`, writes a
  user timer that collects every five minutes, and stores the result in
  `<app home>/data/insights/insights.json`. `--check` reports what it would do
  and changes nothing.

The viewer reads the **presentation cache** beside the store (a small file, a
few tens of kilobytes) over the same `exec` the mod already uses. The machine
name only ever travels as Herdr's `on` option, so it never reaches a shell.
Nothing is written to another machine, no code is pushed onto it, and no
filesystem is shared.

### When a machine cannot be read

A machine that cannot be reached keeps its own reason — *could not reach that
machine*, *no cache on that machine*, *cache unreadable*, *cache is not valid
JSON*, *cache is not an insights cache* — and is **never** counted as a
machine that used nothing. It is listed with the reason and left out of the
fleet total. A machine whose data is older than its own refresh interval is
marked stale.

## Privacy

Usage statistics need no request to any provider, and nothing is uploaded. The
mod runs a local Node helper, reads session files and OpenCode/Antigravity SQLite
databases, and writes usage metadata to
`~/.config/herdr-app/data/insights/insights.json`. It does not store prompt or
response text or modify source transcripts.

Reading another machine's usage cache is a local file read over Herdr's own
connection: nothing leaves the fleet, and the helper still never uploads
anything.

### Quotas

Quota readings are different: they come from the providers, asked with the
sign-in already on the machine being read. When herdr-glass's
`fleet-resources` mod publishes `fleet-resources.readings`, the fleet bar also
shows each machine's CPU, RAM and disk use at its left end, as far as the room
beside the quotas allows, and nothing extra otherwise.

- **This computer:** each loaded copy of the bar in
  `mods/usage-limits-fleet-canary`, which `npm run install:local` does not
  install, asks Claude (`claude -p`, `get_usage`) and Codex (`codex app-server`)
  when it loads and every five minutes (hourly while a CLI is not installed). A
  manual refresh, or showing a hidden provider again, asks sooner. The bar also
  counts OpenCode and Pi tokens from local files; when it does not find
  OpenCode's database, or `HERDR_USAGE_OPENCODE_BIN` is set, it runs
  `opencode stats` instead, and what that CLI contacts is outside this project.
  It also reads OpenCode Go limits from the local OpenCode server: it runs
  `opencode service status`, and only while a server is running,
  `opencode api GET /api/experimental/usage/limits` (an experimental route).
  The local server uses its own OpenCode Console sign-in to ask OpenCode for them,
  and the bar reads no credential. A stopped server or a signed-out Console shows
  as unavailable, and an OpenCode without that route shows as not installed.
  It also asks this computer's own `agy` for Antigravity usage, at most every
  10 minutes (see [Antigravity](#antigravity)). The dashboard only shows what a
  bar has read.
- **Another machine:** its providers are not asked until you install the quota
  helper there (Linux: `sh scripts/install-quota.sh`, or the
  [host command](#install-or-upgrade-a-linux-host), then
  `sh scripts/install-quota.sh enroll`) and add that grant by hand to the
  viewer's enrollment file, `<app home>/data/fleet-quota/enrollments.json`. The
  dashboard and the bar share it. `enroll` prints only the binding, and running
  it again replaces it; you write the rest of the grant (each mod's
  `fleet-quota/enrollments.mjs` checks the file, and `readGrants` and
  `fingerprintCore` in its `fleet-quota/protocol.mjs` define the values). While
  loaded, either one may ask the helper, only about the providers in that grant:
  - Codex through `codex app-server`, falling back to the Omarchy collector's
    record.
  - Claude through `claude -p` `get_usage`, or `/usage` in a hidden terminal
    session if you set that up. It skips both while that machine's Omarchy
    collector record is current.
  - Copilot only from the Omarchy collector's record.
  - Antigravity from the `agy` reading that machine's own script saved, never
    by running `agy` for the viewer.
  - A manual refresh may also run `~/.local/bin/herdr-fleet-quota-refresh` on
    that machine, if present. That is the [refresh helper](#install-or-upgrade-a-linux-host),
    and it may contact the provider.

  Disabling or removing the grant stops both viewers. Older versions of the bar
  read `data/fleet-quota-canary/` instead. When upgrading from one, move its
  `enrollments.json` to `data/fleet-quota/` if there is none there, move any
  `revoked-*.json` too, so a revoked grant stays revoked, and restart Herdr: a
  running app keeps the folder it loaded first.

  Under one grant, the helper starts a CLI quota check for a provider at most
  every five minutes, or every 30 seconds on a manual refresh, and less often
  after repeated failures. One Claude check can make both requests above. In
  between, it may ask the CLI which account is signed in.

Enrolled or not, every registered machine also gets a `uname -s` from the bar,
over Herdr, to label it with its operating system.

The helper returns only quota data, over Herdr's connection: percentages used,
window names and lengths, reset times, plan, Claude's credit amounts,
timestamps, a status and hashed identifiers. It returns no tokens, e-mail
addresses, prompts or responses, and this project uploads nothing anywhere else.
On the machine being read it keeps its own state, such as the last reading and
retry times, in `~/.local/state/herdr-quota-v1/`.

To stop the bar on this computer from asking, clear each provider in both the
**Bar** and **Panel** columns of its settings, or remove it from your layout
(whether those settings survive a Herdr restart has not been verified).
Remote reads continue, from the dashboard too, until you run
`sh scripts/install-quota.sh revoke` on the machine being read (this computer as
well, if you enrolled it): its helper then refuses before asking anyone.
Revoking stops only the quota helper. A bar loaded on that machine, Omarchy's
own refresher and the refresh timer below keep asking providers; the Insights
timer from `install-headless.sh` keeps reading local session files.

#### Install or upgrade a Linux host

One command installs or upgrades, from the checkout it runs in, both the quota
helper and the refresh helper with its systemd user timer (Linux, Node 22.15 or
newer):

```sh
sh scripts/install-quota.sh host            # report only: same, differs or missing
sh scripts/install-quota.sh host --apply    # install or upgrade
sh scripts/install-quota.sh host --providers "claude codex" --interval 120 --apply
```

Without `--apply` it writes nothing. With it, differing files are replaced
without a backup, hand edits included, and the timer is enabled and started. It
then asks the listed providers on timer passes (subject to the spacing described
below), enrolled or not.

- `--providers` takes space-separated Omarchy collector ids; the default is the
  list in the repository's service unit. `--interval` is the pause between
  passes, 30 to 3600 seconds, default 60. Neither is remembered: pass them again
  on every upgrade.
- It writes the quota helper (`~/.local/lib/herdr-quota-v1/` and
  `~/.local/bin/herdr-quota-v1`), the refresh helper
  (`~/.local/bin/herdr-fleet-quota-refresh`), and
  `herdr-fleet-quota-refresh.service` and `.timer` in
  `$XDG_CONFIG_HOME/systemd/user/` (default `~/.config`). A successful apply
  records the providers, interval and source commit in `installed.json` beside
  the quota helper; the commit is `null` unless it comes from a git checkout
  without local changes to the installed files.
- It never changes an enrollment. A new host still needs the separate `enroll`
  step, and an enrolled one stays enrolled through an upgrade.
- It refuses a symbolic link among the files it writes and the install
  directories, an install directory that others can write, and an existing quota
  helper without a usable `grant.lock`. It does not check the directories above
  `HOME` or above a custom `XDG_CONFIG_HOME`.

The refresh helper (`scripts/quota/refresh.py`) needs `python3`, a systemd user
manager and Omarchy's collectors
(`$OMARCHY_PATH/bin/omarchy-agent-usage-<id>`, default `/usr/share/omarchy`),
with each provider signed in on that host. Without linger the timer runs only
while you have a session; the installer does not enable it.

- Claude and Codex are collected through quota-only adapters that skip the
  local history scan, and fail without a fallback if the collector's interface
  no longer matches. Antigravity (`agy`) runs no collector: it runs the
  [shared script](#antigravity) from the installed quota helper, which keeps its
  own pacing and state. Other ids run their collector with `--limits-only`.
- Each collector gets 100 seconds. After a failure that provider waits 60
  seconds, doubling up to 900; after a success it waits 60, or 150 for Claude,
  however short the timer interval is.
- It renews no sign-in itself.
- It writes Omarchy's usage records in
  `$XDG_STATE_HOME/omarchy/agents/usage/` and keeps its retry state and lock in
  `$XDG_STATE_HOME/herdr-fleet-quota/` (default `~/.local/state`).

To stop it, run
`systemctl --user disable --now herdr-fleet-quota-refresh.timer`; the next
`host --apply` enables it again.

#### Antigravity

Antigravity quota comes from the machine's own `agy` (1.1.11 or newer), through
`agy -p /usage --output-format json`, which starts no model turn. One script,
`mods/usage-limits-fleet-canary/helpers/agy-usage.sh`, is the only code that runs
`agy`, for the bar (Linux, macOS, and Windows with Git for Windows) and for the
Linux helper's refresh timer (the quota helper itself only reads what the script
saved, so a viewer never waits on `agy`). The Omarchy collector's record is no
longer a source for Antigravity.

- It asks `agy` at most every 10 minutes per machine. After failures it waits
  10 minutes, doubling up to an hour; signed out and too-old `agy` wait an hour.
- Each run starts in an empty directory with no input, display or browser, so an
  `agy` that needs to sign in again cannot open a window. It never signs in for
  you. An `agy` older than 1.1.11 is not asked at all.
- Each run of `agy` writes its own log file; that is `agy`'s behavior, not this
  project's.
- The last report and retry state are kept in
  `$XDG_STATE_HOME/herdr-agy-usage/` (default `~/.local/state`).
- Upgrade the viewers before a Linux helper: older viewers reject the new
  Claude-and-GPT window ids and show that machine's Antigravity as unavailable.

##### Check Antigravity on Windows

On the Windows machine whose Herdr window shows the bar, with Git for Windows
installed, from a checkout:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\check-agy-quota.ps1 -Install
```

It prints `PASS <check>` or `FAIL <check>: <what to do>` for `agy-version`
(1.1.11 or newer), `git-sh` (Git's `sh.exe`), `mod-installed` (the bar's mod
and helper under `<app home>\mods`), `agy-signed-in` (the helper reports an
`ok` outcome, with no browser) and `bar-reading` (the four windows, percents
used, from a reading under 15 minutes old), and exits 1 if any failed. Without
`-Install` it only checks; rerunning is safe. The app home is `-AppHome`, else
`$env:HERDR_APP_HOME`, else `%USERPROFILE%\.config\herdr-app`, which is this
repo's documented default and has not been confirmed on Windows. It never starts
`agy` interactively and prints no token, but a native `agy.exe` that ignores
`BROWSER` could still open a browser at a failed sign-in. After `FAIL
agy-signed-in: sign in ...`, sign in once in a terminal and rerun.

## Development

One native mod, `mods/insights`, provides both views. A pane whose content is
`{mod: "insights", props: {mode: "toolbar"}}` renders only the button; any other
pane shows the dashboard. Toolbar mode starts no Node helper, scans, tasks,
timers, or editors. No layouts or key bindings ship; the button lives in a
personal layout clone composed by the installer, which wraps the native tabs
without modifying them (see [INSTALL.md](INSTALL.md)).

[RECIPE.md](RECIPE.md) is the self-contained rebuild brief required by Herdr.

Tests and package checks run from the repository root (no dependencies):

```sh
npm test        # node --test tests/*.test.mjs
npm run check   # validates mods/insights and the installer
```

## About this fork

Usage Insights is a fork of **Insights** (`herdr-insights`) by
[Gagan Devagiri](https://github.com/GaganSD), from
[GaganSD/coding-agent-toolkit](https://github.com/GaganSD/coding-agent-toolkit/tree/main/herdr-insights),
MIT licensed (see [LICENSE](LICENSE)). It is imported at upstream `522dce2` and
flattened into its own repository. The mod ID stays `insights` and the install
ownership name stays `herdr-insights`, so an existing install upgrades in place.

Changes from upstream:

- The dashboard reads the usage cache of every other machine connected to Herdr
  and shows a **Fleet usage** card: each machine's tokens for the selected
  period, the fleet total, and how fresh that machine's data is. A machine that
  cannot be read keeps its own reason and is never counted as a machine that
  used nothing. `scripts/install-headless.sh` installs the collector and a
  timer on a measured host that has no Herdr app, so every machine collects its
  own sessions where they live.
- Toggling, re-rooting or remapping a source keeps collected history; only the
  files a change invalidates are dropped, and disabled sources are hidden.
- A corrupt store is replaced without losing settings; a store written by a
  newer version is left untouched instead of being reset.
- Locks and worker claims are recognised across hostname changes (macOS
  renames `.local` hosts) by machine ID, so a renamed Mac no longer stays locked.
- Refresh, prepare and save have explicit exec timeouts that cover their work.
- OpenCode reasoning tokens are counted as output (its `tokens.output`
  excludes them); OpenCode databases are read incrementally by `time_updated`,
  including the newer `session_message` schema.
- The selected day's detail follows the model/provider filters; the heatmap is
  scoped to the period and greys out days before it; leaderboard changes show
  one sign.
- Dashboard polling backs off while the background indexer runs.
- Leftover temp/lock files are swept; only three corrupt backups are kept.
- Settings sync can no longer stall; the selected day/year follow today across
  midnight and New Year; a prepare error shows once; unknown
  `insights.period.<x>` commands are ignored; a removed default source stays
  removed.
- Survives Node upgrades: the installer records a stable `node` path (such as
  Homebrew's `bin/node`) and the panel falls back to `node` on PATH when the
  recorded binary is gone.

## Credits

- Insights:
  [GaganSD/coding-agent-toolkit](https://github.com/GaganSD/coding-agent-toolkit/tree/main/herdr-insights)
  (MIT, © Gagan Devagiri) →
  [harshcurious/usage-insights](https://github.com/harshcurious/usage-insights) →
  this fork.
- `mods/usage-limits-fleet-canary` is derived from
  [nozikov/herdr-usage-limits](https://github.com/nozikov/herdr-usage-limits) at
  [`7ea49bb`](https://github.com/nozikov/herdr-usage-limits/commit/7ea49bb)
  (MIT, © 2026 Anton Nozikov). Commit `2128d83` says it derives from Herdr's
  native usage-limits mod; that is wrong.
- Its panel icons are from [Lucide](https://lucide.dev) (ISC), as
  [credited upstream](https://github.com/nozikov/herdr-usage-limits#credits).

The notices for the last two are in
[LICENSE-THIRD-PARTY.md](mods/usage-limits-fleet-canary/LICENSE-THIRD-PARTY.md).
