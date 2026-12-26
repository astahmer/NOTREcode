# How should a phone show the project's pull requests?

One list, open or closed, with one line of facts per row: number, author, age and the one word that decides what to do
next (Approved, Changes requested, Review needed, No review, Draft). **To review** keeps the ones nobody judged yet. A press opens the pull request on GitHub, and a second button
starts a thread's draft about it that nobody sends for you. The idea comes from pull request #136 by OzakIOne, whose own
page we do not take.

## References

1. GitHub Mobile, Home shortcuts: <https://github.blog/changelog/2022-01-13-introducing-shortcuts-on-github-mobile/>
   (documented). A list of pull requests is one press from Home.
2. GitHub's own list in a phone's browser: <https://github.com/orgs/community/discussions/158801> (seen in a screenshot).
   The title leads, the state is an icon before it, Open and Closed sit over the list with their counts.
3. Linear, reviewing on a phone: <https://linear.app/changelog/2026-11-04-mobile-diffs> (documented). The review itself
   is a page of its own, not a part of the list.
4. Pull request #136, its pull requests tab (read in source). It lists the ones the steward already watches, with their
   checks; a press opens a page of facts with one button, Work on PR, that writes a draft.

## Findings

| Finding                               | Who     | How known  | Constraint                                              | Ours before                            | Verdict                                                                                   |
| ------------------------------------- | ------- | ---------- | ------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------- |
| One press from the first screen       | 1, #136 | documented | five places at most in the bar                          | none                                   | adopt: PRs in the bar                                                                     |
| The title leads, the state is an icon | GitHub  | screenshot | 390 px wide                                             | a panel for one thread's pull requests | adopt                                                                                     |
| The list holds only watched ones      | #136    | source     | a fresh project has none watched                        | the steward's own list                 | reject: the list asks GitHub for all of them                                              |
| A press writes a draft, not a message | #136    | source     | sending is a person's act                               | none                                   | adopt; the draft leaves the title out, because someone else wrote it                      |
| A list of what waits for me           | GitHub  | screenshot | "review required" is only said where a rule requires it | none                                   | adapt: To review, the open ones nobody approved, sent back or drafted, from the same read |
| Check results on the rows             | #136    | source     | a read per pull request for unwatched ones              | in the steward and the thread's panel  | later, once its cost is measured                                                          |

## Which reader

`vcs.pullRequest.list` widens the reader the GitHub plugin already had, which goes through the shared `gh` runner.
`thread.pullRequest.list` needs a token setting and a thread's own workspace, and agents may call it; the steward's
reader reads one pull request at a time. No third reader was added.

## Visual council

Pictures of ours next to GitHub's list on a phone, neutral names, one score for the page and the shell's own bars apart.

1. Round 1: Opus 7 (GitHub's 6). Astra had no room left. Taken: a state on every row, Review needed in its own colour, the
   agent's icon on the button, a command to copy when `gh` is signed out, counts, "Updated just now".
2. Round 2: Opus 7 (GitHub's 6). Taken: To review, the word Review on the button, separators between the facts, the state
   first, the copy step as the main button.
3. Round 3: Opus 7, Astra 8, Gemini 9, median 8 (GitHub's 6, 8 and 6). Taken: room under the last row, so the round New button never covers
   its Review. Open: a wide pane sets the button far from the title (7, 8 and 7), and Astra would make titles larger and
   the selected list clearer.

## Skip

1. Check results on the rows and opening the code viewer from a row: [deferred](../plans/31-deferred.md).

## Couldn't check

1. The pull request list of the GitHub Mobile app, and Linear on a device: no signed-in phone was used.
