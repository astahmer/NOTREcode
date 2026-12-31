# @notrecode/pr-cockpit

Pull requests across the repositories of every NOTREcode project, in one place, and the pull requests of each thread.
It adds three panels and a row badge: **Pull requests**, every pull request of your projects' repositories grouped by
involvement, filtered (projects, author, labels and more), searchable and sorted by merge readiness, by what is blocked
on you, by date or by size, with saved **Views** and the last filters kept in the browser, opened from a left-rail button
whose pill counts the open pull requests awaiting your review; **Pull request**, one pull request in full beside the list,
with its description, reviewers, labels, checks, discussion, changed files and next action, and starting a new thread on
its branch in a workspace of its own; and **Linked pull requests**, the pull requests of one thread found from its branch
or linked by you, opened from every thread header, with a badge on each thread list row showing the thread's current
pull request.

The **Pull request** panel is also where you review: read and answer the discussion, resolve threads, request reviewers,
comment on lines of the diff, then submit those comments together with a verdict (comment, approve or request changes),
pinned to the commits of the diff on screen: when new commits are pushed, that diff stays until you press **Load new
commits**. Comments not submitted yet stay in this browser. Everything you send goes to the code host through the
code host plugin you have on.

The built-in Pull requests page stays where it is: this plugin stands beside it with its own panels.
PR Cockpit is off by default so the built-in Pull requests page stays the only pull request view until you choose the
cockpit. While it is off, the server runs no cockpit work, the browser loads no cockpit islands, and the plugin starts no
timers or polls. The distribution still includes the plugin and its assets, so they take up space on disk.

## Turn it on

```sh
notre plugins enable pr-cockpit-github
```

This enables PR Cockpit and its GitHub plugin together. You can also use the switch in **Settings › Plugins**. To turn
on the panels alone, run `notre plugins enable pr-cockpit`: PR Cockpit then has no code host to read, and the panels
say:

> PR Cockpit has no code host to read. Enable PR Cockpit for GitHub with `notre plugins enable pr-cockpit-github` or in Settings › Plugins, then select Refresh.

Then press **Pull requests** in the left rail, or run **Open pull requests** from the palette (⌘K).

## Requirements

1. **A code host plugin**, to read pull requests. Without one the panels name the plugin to enable. Today only GitHub
   on `github.com` has one: PR Cockpit for GitHub (`pr-cockpit-github`).
2. **`git`**, to read each project's `origin` remote, and **`ssh`** when that remote uses a host alias from
   `~/.ssh/config` (`git@github-work:acme/app.git`): `ssh -G` names the real host.

## Code host plugins

PR Cockpit reads no code host by itself. The core plugin holds the panels, list, reviews, thread links, badge, saved
views and rules for any code host. A code host plugin connects one by registering its strategy with `registerForge` from
`@notrecode/pr-cockpit/forge` and naming `pr-cockpit` in its `requires.plugins`.

## What it reads, and what it sends

Through the code host plugin, while a panel is open or a page follows the thread badge feed:

1. The **Pull requests** list and the **Pull request** panel read the code host when opened, on Refresh, on window focus,
   on a timer while the page shows (the list every 5 minutes; the detail every 10 minutes; the checks every 45 to 60
   seconds while they are pending or pass), and when a pull request is seen to change. The **Linked pull requests** panel
   reads its thread's links when opened, every minute while shown, and when the badge feed announces a change.
2. While any page follows the badge feed, a background sweep runs every 30 seconds. It looks up the pull request of each
   unarchived thread's workspace branch (its project's repository, then a fork's parent) and links one found from the
   branch, never re-adding a dismissed link or one closed before the thread existed. It reads linked pull requests again
   every minute while recently updated (30 minutes) and every 5 minutes otherwise, never again once merged, and stops
   following a closed one after a day. It skips a code host under 10% of its rate limit. A read that changes what a badge
   or row shows announces the threads that link it.

It sends to the code host only what a person presses: comments, replies, edits, reactions, resolving threads, submitting
a review, marking a pull request ready, merging, closing or reopening it, reverting, auto-merge, deleting a branch,
changing labels, editing the title or description, and marking files viewed. Linking or unlinking a pull request on a
thread is written in NOTREcode's own store on this server; nothing goes to the code host. The plugin gives no agent tool,
no MCP tool and no generated command at all: every operation is for the interface only.

## Disable it

Disabling PR Cockpit while a code host plugin requires it is refused with the names of the plugins that require it.
Disable the code host plugin first with `notre plugins disable pr-cockpit-github`, or disable PR Cockpit and every
plugin that requires it with:

```sh
notre plugins disable pr-cockpit --with-dependents
```

## Known limits

- PR Cockpit reads no code host by itself. Without a code host plugin the list shows the no-host message; a repository
  on a host no code host plugin serves is reported as an unsupported host under the rows.
- Unsubmitted review comments, the discussion filter, saved views and the last used settings live in this browser's
  storage, not on the server; another browser starts without them.
- Starting a thread from a pull request needs a project whose `origin` has the branch; a pull request no project can
  check out names which clone is missing.

Adapted parts of the domain logic and views come under the MIT license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
for the files and licence text.
