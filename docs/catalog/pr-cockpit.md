---
readme: plugins/pr-cockpit/README.md
---

Pull requests across the repositories of every NOTREcode project, in one list, with a Pull request panel beside it for the
discussion, changed files, checks and next action, and each thread's linked pull requests with a row badge. PR Cockpit
holds the panels, list, reviews, thread links, badge, saved views and rules for any code host, and reads pull requests
only through a code host plugin; today only GitHub on `github.com` has one. Off by default so the built-in Pull requests
page stays the only pull request view until you enable it.

## Use cases

1. **See every pull request that needs you**: `notre plugins enable pr-cockpit-github` turns on PR Cockpit and GitHub support, then press **Pull requests** in the left rail; rows are grouped as Authored, Review requested and Others, filtered by projects, author, labels, state and more, and sorted by merge readiness or what is blocked on you.
2. **Review without leaving NOTREcode**: open a pull request beside the list, read and answer its discussion, mark files viewed, comment on lines of its diff, and submit comments with a verdict pinned to the diff on screen.
3. **Act on what the pull request needs next**: mark a draft ready, merge after confirming the head commit you saw, or hand failing checks or conflicts to a linked thread's composer for you to review and send.
4. **Find a thread's pull request**: a thread's branch is looked up while the page follows the badge feed, linked by you from its address or `#42`, and shown on its row and in its **Linked pull requests** panel.

## Key settings

1. The plugin has no settings of its own: `notre plugins enable pr-cockpit-github` turns on PR Cockpit and its GitHub plugin together, or `notre plugins enable pr-cockpit` turns on the panels alone. Without a code host plugin, the panels say: PR Cockpit has no code host to read. Turn on PR Cockpit for GitHub with `notre plugins enable pr-cockpit-github` or in Settings › Plugins, then select Refresh.
2. It needs `git` (and `ssh` for host aliases in `~/.ssh/config`). A code host plugin connects by registering its strategy with `registerForge` from `@notrecode/pr-cockpit/forge` and naming `pr-cockpit` in its `requires.plugins`.
