# The recorded `gh issue …` output `github-recorded.test.ts` replays

`plugins/backlog/src/github-tracker.ts` makes two kinds of call, and the field lists below are exactly the ones in that
file:

```
gh issue list --repo <repo> --state all --limit 500 --json number,title,body,state,labels,updatedAt,url,comments
gh issue comment <number> --repo <repo> --body <text>
```

`issue-list.json` is the first call's output, verbatim; `issue-comment.txt` is the second one's, verbatim (gh prints the
issue's URL, ending in `#issuecomment-<id>`, which is the id the tracker stores so a pushed comment is not re-imported).
Nothing here is hand-written or hand-shaped: if the files are not the output of those commands, they are wrong.

## Recording them

Use only a disposable scratch repository you control and have explicit permission to write to. The comment is public
if the repository is public. Use non-sensitive test data and prepare one open issue and one closed issue. Set
`SCRATCH_REPO` to that repository's `owner/name`. Review the list before posting anything.

```sh
gh issue list --repo "${SCRATCH_REPO:?Set SCRATCH_REPO to the authorized disposable repository}" --state all --limit 3 \
  --json number,title,body,state,labels,updatedAt,url,comments \
  > plugins/backlog/test/fixtures/gh-recorded/issue-list.json
```

Confirm the issue URLs belong to the authorized scratch repository. Set `SCRATCH_ISSUE` to the number of the first
open issue in that list. The next command posts a real comment.

```sh
gh issue comment "${SCRATCH_ISSUE:?Set SCRATCH_ISSUE to the first open scratch issue number}" \
  --repo "${SCRATCH_REPO:?Set SCRATCH_REPO to the authorized disposable repository}" \
  --body 'recorded by notrecode: backlog push shape' \
  > plugins/backlog/test/fixtures/gh-recorded/issue-comment.txt
```

The smaller limit keeps the recording readable. Keep both outputs verbatim.

## Status

**Not recorded yet.** The machine that wrote the test has `gh` 2.102.0 but no login (`gh auth status` exits 1), and a
recording is never hand-shaped: the two files are written by the commands above or they do not exist. Until they do,
`github-recorded.test.ts` skips and the row `plans/17-verification-debt.md` BL1 stays unproven.

Only set `NOTRECODE_VERIFY_GH_REPO` for a disposable scratch repository authorized for all three writes.
The periodic check `backlog/github-sync` (`verification/src/checks/gh.ts`) does not read these files: with
`NOTRECODE_VERIFY_GH_REPO=owner/name` it runs the same test live against the real CLI, and only ever writes (a comment, a
close, a reopen) to that scratch repository.
