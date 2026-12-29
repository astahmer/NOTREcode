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
commits**. Comments not submitted yet stay in this browser. Everything you send goes to the forge under your `gh` login.

The built-in Pull requests page stays where it is: this plugin stands beside it with its own reader and its own panels.
PR Cockpit is off by default because it uses your `gh` sign-in to read GitHub. While it is off, the server runs no
cockpit work, the browser loads no cockpit islands, and the plugin makes no `gh` calls and starts no timers or polls.
The distribution still includes the plugin and its assets, so they take up space on disk.

## Turn it on

```sh
notre plugins enable pr-cockpit
```

Then press **Pull requests** in the left rail, or run **Open pull requests** from the palette (⌘K).

## Requirements

1. **A `gh` login** (`gh auth login`). The token is read with `gh auth token --hostname <host>`, kept in memory only, and
   never logged or written. Without it the panels say what to run.
2. **`git`**, to read each project's `origin` remote, and **`ssh`** when that remote uses a host alias from
   `~/.ssh/config` (`git@github-work:acme/app.git`): `ssh -G` names the real host.

## What it reads, and what it sends

On its own, while a panel is open or a page follows the thread badge feed:

1. The **Pull requests** list and the **Pull request** panel read GitHub when opened, on Refresh, on window focus, on a
   timer while the page shows (the list every 5 minutes; the detail every 10 minutes; the checks every 45 to 60 seconds
   while they are pending or pass), and when a pull request is seen to change. The **Linked pull requests** panel reads
   its thread's links when opened, every minute while shown, and when the badge feed announces a change.
2. While any page follows the badge feed, a background sweep runs every 30 seconds. It looks up the pull request of each
   unarchived thread's workspace branch (its project's repository, then a fork's parent) and links one found from the
   branch, never re-adding a dismissed link or one closed before the thread existed. It reads linked pull requests again
   every minute while recently updated (30 minutes) and every 5 minutes otherwise, never again once merged, and stops
   following a closed one after a day. It skips a forge under 10% of its rate limit. A read that changes what a badge or
   row shows announces the threads that link it.
3. Images inside descriptions, comments and reviews are fetched from the addresses GitHub rendered them at, without
   credentials.

It sends to GitHub only what a person presses: comments, replies, edits, reactions, resolving threads, submitting a
review, marking a pull request ready, merging, closing or reopening it, reverting, auto-merge, deleting a branch, changing
labels, editing the title or description, and marking files viewed. Linking or unlinking a pull request on a thread is
written in NOTREcode's own store on this server; nothing goes to GitHub. The plugin gives no agent tool, no MCP tool and
no generated command at all: every operation is for the interface only.

## Known limits

- Only GitHub on `github.com` is served today, through the `gh` CLI. A repository on another host is reported as an
  unsupported host under the rows.
- Unsubmitted review comments, the discussion filter, saved views and the last used settings live in this browser's
  storage, not on the server; another browser starts without them.
- GitHub search returns at most the first 1,000 results per query, and the list says so when a search stopped there.
- Starting a thread from a pull request needs a project whose `origin` has the branch; a pull request no project can
  check out names which clone is missing.
- After `gh auth switch`, restart the server: the previous sign-in is kept until GitHub refuses it.
- A `gh` token without `read:org` cannot open a pull request that asks a team for a review.

Adapted parts of the domain logic and views come under the MIT license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
for the files and licence text.
