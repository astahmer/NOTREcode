# workstream-github — GitHub Issues for the work files, GitHub pull requests for the code viewer

Off by default. Over the official `gh` CLI it fetches a pull request's refs for the code viewer and lists a repository's
pull requests for the Pull requests page (below), and it registers one tracker backend on the workstream seam
([plans/work/workstream-backends.md](../../plans/work/workstream-backends.md) B9, owner decision 1), so a sync projects
the work hierarchy onto GitHub Issues:

| work file | tracker object                   |
| --------- | -------------------------------- |
| phase     | milestone                        |
| plan      | issue                            |
| task      | task-list line in the issue body |

The repository owns a node's title, checklist and status; an assignee, a priority and comments belong to the tracker.
A tracker edit to a repository-owned field becomes a proposal (`workstream.proposals`, written by `workstream.intake`),
never an overwrite. The sync runs from the main line after a landing, never from an agent.

## How it talks to GitHub

Through the official `gh` CLI, reusing the backlog tracker's runner (`@notrecode/backlog/trackers/github`): the user's
own login, no extracted token. `command` and `args` let a test point at a fake `gh` script, so the adapter's tests run
entirely offline.

- read: `gh issue list --state all --json number,title,body,state,updatedAt` and
  `gh api repos/<repo>/milestones?state=all&per_page=100`, mapped to the engine's entities with `issue:<number>` /
  `milestone:<number>` as the remote id (a GitHub number never changes, and every `gh` command takes it);
- write: `gh issue create|edit|close|reopen` for a plan, `gh api -X POST|PATCH .../milestones` for a phase;
- a created issue carries `<!-- notre-sync:<idempotency key> -->` at the end of its body, so a create whose answer was
  lost is found by its marker instead of being sent twice; the marker is stripped from the checklist a sync reads back;
- a milestone create reuses an open milestone of the same title (milestones have no body to carry a marker).

## Configuration

```jsonc
{
  "plugins": {
    "builtin": {
      "workstream-github": {
        "config": {
          "repo": "astahmer/NOTREcode", // owner/name; the default
          "id": "github:astahmer/NOTREcode", // the binding id; default `github:<repo>`
          "command": "gh", // or an absolute path
          "args": [], // prefixed to every gh call
        },
      },
    },
  },
}
```

## Pull request refs (`vcs.pullRequest.refs`)

Slice 5 of [plans/work/code-viewer.md](../../plans/work/code-viewer.md). The workspace plugin defines the operation and a
`default` implementation that refuses; this plugin's `github` implementation (strength `normal`) answers it whenever
the plugin is on. Its CLI command (`notre vcs pullRequest refs <number>`), agent tool and MCP tool come from the
workspace plugin's exposure row, the operation's owner.

1. Locate the repository through `vcs.log` (`root` or the thread's workspace), and its git directory: the common dir
   of a git checkout, `.jj/repo/store/git_target` of a jj one (colocated or not).
2. Pick the remote: the one named, else `origin`, else the only one. Its configured URL (not the `insteadOf`
   rewrite) must name a GitHub repository; `gh` gets it as `--repo owner/name` (or `host/owner/name` on Enterprise).
3. `gh pr view <n> --repo … --json number,title,url,state,author,isCrossRepository,headRefName,baseRefName,headRefOid,baseRefOid,headRepository,headRepositoryOwner`,
   through the backlog tracker's runner (`makeGithubGh`), so every GitHub call shares one runner.
4. One `git fetch --no-tags --no-write-fetch-head <remote> +refs/pull/<n>/head:refs/pr/<n>/head +refs/heads/<base>:refs/pr/<n>/base`.
   No branch, bookmark, tag or working copy moves. A deleted base branch falls back to `baseRefOid` when that commit
   is already present.
5. The fetched head must equal GitHub's `headRefOid`; on a mismatch (a push in between) it asks and fetches once more,
   then refuses with `PullRequestUnfetchable`.
6. `git merge-base refs/pr/<n>/base refs/pr/<n>/head` is the answer's `mergeBaseCommitId`.

Errors, each with the next command in its hint: `PullRequestNotFound` (`gh pr list --repo …`),
`PullRequestUnfetchable` (the remote serves no `refs/pull/<n>/head`: a wrong remote, or a deleted or private fork;
the hint names `--remote upstream` or the `git remote add` to run), `PullRequestForgeFailed` (gh missing, signed out,
rate limited, the remote is not GitHub), `GitCommandFailed` and `JjCommandFailed`. The run leaves one span,
`github pull-request fetch`, with the number, attempts and ref count only.

### The list (`vcs.pullRequest.list`)

The same implementation lists a repository's pull requests for the page `plugins/workspace` draws: steps 1 and 2 above,
then one `gh pr list --repo … --state open|closed --limit 51 --json …` through the same runner. Fifty rows are kept and a
51st only says there are more. One answer per repository and state is kept for 30 seconds. gh missing, signed out, offline or
rate limited comes back as `PullRequestForgeFailed` with the one command to run; no answer, hint or span carries a token.

### Owner and sweep

Every fetch is recorded in `<home>/github/pull-request-refs.json` (repository, number, remote, GitHub's state, the time,
and the owner: the calling thread and participant). The plugin answers the `leftovers.scan` / `leftovers.reap` seams
for the kind `pull-request-ref`: a pull request GitHub last called closed or merged, or one nobody fetched for the
`olderThanDays` grace period, is listed, and removing it runs `git update-ref -d` on its two refs and drops the
record. Fetching the pull request again refreshes its state, so a reopened one leaves the list. `leftovers.list`
reaches the kind once it is in `leftovers.kinds` (or the built-in kind list).

## Operations

The Issues backend registers no operation of its own: it implements the workstream seam (`workstream.backend.pull`,
`workstream.backend.write`) and is driven by `workstream.sync`, `workstream.proposals` and `workstream.intake`. The
pull request half implements `vcs.pullRequest.refs`, `vcs.pullRequest.list`, `leftovers.scan` and `leftovers.reap` (kind `pull-request-ref`).

## Tests

`test/github-backend.test.ts` drives the whole adapter against `test/fixtures/fake-gh.mjs` (issue and milestone verbs,
a state file the test owns): a preview plans without writing, a real pass creates the objects, the second pass plans
nothing, a lost create is found by its marker, and a milestone is reused by title. No network, no real account.

`test/pull-request-refs.test.ts` covers the pure half: gh's JSON into `PullRequestRefs`, the refspecs, the remote URL
shapes, and every gh or git refusal mapped to its typed error with the hint asserted.
`test/pull-request-refs.system.test.ts` (system project, fleet only) runs real git and jj against a bare repository
serving `refs/pull/7/head` and `test/fixtures/fake-gh-pr.mjs`: the refs land, the merge base stays at the fork point
after the base advances, a pull request with no ref is unfetchable, a closed pull request's refs are swept, and a
colocated jj repository works.
