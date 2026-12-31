# pr-cockpit-github: GitHub support for PR Cockpit

Off by default. Connects PR Cockpit to GitHub on `github.com`: its pull request list, detail, checks, discussion,
changed files, images and the actions a person confirms, through your signed-in `gh` CLI. PR Cockpit itself (the panels,
list, reviews, thread links, badge, saved views and rules) is the `pr-cockpit` plugin; this plugin registers the
`github.com` code host that PR Cockpit reads through.

## Turn it on

```sh
notre plugins enable pr-cockpit-github
```

Turn it on once if PR Cockpit was already on before this plugin existed, or use the switch in **Settings › Plugins**.
Enabling this plugin enables PR Cockpit with it. Your settings, thread links, drafts and saved views stay, because
they belong to PR Cockpit.

This plugin is off by default because it reads GitHub on its own with your `gh` sign-in. While it is off, it makes no `gh`
calls, and PR Cockpit still boots and shows:

> PR Cockpit has no code host to read. Enable PR Cockpit for GitHub with `notre plugins enable pr-cockpit-github` or in Settings › Plugins, then select Refresh.

To disable it, run `notre plugins disable pr-cockpit-github`; to disable PR Cockpit too, run
`notre plugins disable pr-cockpit --with-dependents`.

## Requirements

1. **PR Cockpit** (`pr-cockpit`), named in this plugin's `requires.plugins`.
2. **A `gh` login** (`gh auth login`). The token is read with `gh auth token --hostname github.com`, kept in memory only
   and never logged or written. Without it the panels say what to run.

## What it reads and sends

While a PR Cockpit panel is open it reads GitHub for the list, detail, checks, discussion, changed files and images PR
Cockpit asks for, on the schedule PR Cockpit's README describes, and sends to GitHub only what a person confirms:
comments, replies, edits, reactions, resolving threads, reviews, labels, title and description edits, file-viewed marks,
merge, ready, close, reopen, revert, auto-merge and branch deletion. It fetches the images inside descriptions, comments
and reviews from the addresses GitHub rendered them at, without credentials. Linking or unlinking a pull request on a
thread is written in NOTREcode's own store on this server; nothing goes to GitHub.

## Configuration

The plugin has no settings of its own: it takes no configuration, and finds `gh` on the PATH.

## Operations

It defines none: it contributes the GitHub host strategy to the `prCockpit.forge.*` seam operations that PR Cockpit
defines. It registers its strategy with `registerForge` from `@notrecode/pr-cockpit/forge` and names `pr-cockpit` in
`requires.plugins`. PR Cockpit's exposed operations and panels stay in `pr-cockpit`.

## Known limits

- Only GitHub on `github.com` is served by this plugin, through the `gh` CLI.
- GitHub search returns at most the first 1,000 results per query, and the list says so when a search stopped there.
- After `gh auth switch`, restart the server: the previous sign-in is kept until GitHub refuses it.
- A `gh` token without `read:org` cannot open a pull request that asks a team for a review.

## Tests

`test/plugin.test.ts` boots the real PR Cockpit plugin with and without this one: with it, a scripted `gh` and fetch list
a `github.com` pull request through `prCockpit.pullRequests.list`; without it, PR Cockpit answers with the no-host
message and starts no `gh`. `test/core-independence.test.ts` holds that no source, UI, test or `package.json` file of
`plugins/pr-cockpit` names this plugin, and that only allow-listed data strings name GitHub in its source and UI; its
README, `features.json` and third-party notices are not checked. The GitHub tests cover every read and write strategy,
image rules, writing completion and the forge parity suite.

Adapted parts of the GitHub strategy come under the MIT license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
