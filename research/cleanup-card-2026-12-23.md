# How should a thread show what will be run or cleaned when it is done? (2026-12-23)

**Answer.** One `Clean-up` card in the thread's right column, read from the ownership ledger we already have. Each row is
a thing, who started it, and one word for what happens to it: Keep, Turn off, Run, Stop or Delete. A kept row says why. The
card removes nothing; its action opens the review, where a person confirms. An agent adds a step as one named tool call.

Owner ask (2026-12-23): "we should probably have the list of cleanup items (from leftovers maybe? idk) as a right floating
card no? (the useEffect returned callback stuff we discussed in the recent days) so we can easily see whats going to be ran /
cleaned once the thread is done".

## What existed and what was missing

| Piece                              | Before                                                                                    | Now                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Who owns what                      | `leftovers.own` and `leftovers.declare` ([thread clean-up](thread-cleanup-2026-12-20.md)) | unchanged                                             |
| Preview and removal for one thread | `leftovers.list`, `preview` and `remove` with `thread`                                    | each row also says what happens to it (`plan`)        |
| Withdraw a declaration             | nothing                                                                                   | `leftovers.undeclare`                                 |
| Run something at the end           | nothing                                                                                   | kind `step`: one tool call, last declared first       |
| A wake the agent did not declare   | not listed                                                                                | listed for its own thread, turned off by the clean-up |
| Seeing it beside the thread        | nothing                                                                                   | a `ContextCard`, declared as data                     |

## References

Two Opus 5.6 seats answered a neutral description of the need from memory; the first six rows were then read at their source.

| Source                                                                                                      | Taken                                                             | Left out                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [Terraform plan](https://developer.hashicorp.com/terraform/cli/commands/plan)                               | One verb per row, one count line, a stale plan is refused         | Attribute diffs                                                                |
| [GitHub Actions `post`](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax) | Steps run in reverse order of registration                        | Running without a person                                                       |
| [React effect clean-up](https://react.dev/reference/react/useEffect)                                        | The clean-up is registered beside the thing it undoes             | A free function: ours must be stored and shown                                 |
| [Docker prune](https://docs.docker.com/reference/cli/docker/system/prune/)                                  | Says what goes before it asks                                     | One yes for unnamed things                                                     |
| [pytest finalizers](https://docs.pytest.org/en/stable/how-to/fixtures.html)                                 | Last registered, first run                                        | Carrying on after a failure: later rows may delete what the failed step needed |
| [Claude Code worktrees](https://code.claude.com/docs/en/worktrees)                                          | A copy with changes is kept unless the person decides             | A prompt at exit                                                               |
| GitHub merge box (from memory)                                                                              | A quiet card beside the conversation with the reason on the row   | Rows of green checks                                                           |
| Kubernetes owner references (from memory)                                                                   | The owner is recorded at creation; what blocks a removal is named | Waiting without an explanation                                                 |

## Checked on a running instance

A sample thread declared a step, a scratch folder and two branches, and set a wake. Archiving it removed nothing. The
review's receipt named four rows; confirming it created the space the step names, turned the wake off, deleted the landed
branch and the scratch folder, and kept the branch whose commit was not recorded.

## Council rounds

In rounds 1 to 6 every seat was Opus 5.6; in rounds 7 and 8 the seats were Opus 5.5 and GPT Astra. They scored pictures of the running
app next to the references, out of 10.

| Round | Card        | Phone sheet | Review and receipt |
| ----- | ----------- | ----------- | ------------------ |
| 1     | 7.0 and 6.8 | 6.3 and 6.2 | 7.2 and 6.5        |
| 2     | 7.0         | 6.3         | 7.6                |
| 3     | 7.6 twice   | 7.7 twice   | 7.8 twice          |
| 4     | 7.6 twice   | 7.3 and 7.7 | 7.9 twice          |
| 5     | 7.3 and 7.6 | 7.7 and 8.1 | 7.6 and 7.8        |
| 6     | 7.8 and 7.9 | 7.9 and 7.7 | 8.1 and 8.0        |
| 7     | 6.0 and 6.4 | 6.0 and 6.6 | 6.0 and 6.7        |
| 8     | 7.0 and 6.4 | 7.0 and 6.6 | 6.0 and 6.2        |

In round 6 the references got 8.5 to 8.6, 7.8 to 8.0 and 8.6 to 8.7. The review reached 8; the card and its phone sheet did not.
The rounds changed the order (the same as the run), made a kept row stand out, named a folder's files and size, put the verb
first in the review, and replaced "no copy is kept" with "gone for good". Both round 6 seats would ship after two fixes: a
failure sentence that is easier to read, and who started each item in the review. Both were made afterwards.

The second round 6 seat was the one asked to look at density, wording and accessibility. The contrast it asked about was then
measured on the captures: the small grey text is 5.4:1 on the card and 5.9:1 in the receipt, above the 4.5:1 it needs.

**Round 7 (2026-12-24) did not reach the bar: median 6.0 (Opus) and 6.3 (GPT) against 8.** It used new pictures after the last
corrections, other references (Linear, GitHub Codespaces, Vercel) and, for the first time, a second provider. The references
got 8 to 9.2. In its third column the second number is the mean of GPT's 7.4 for the review and 6.0 for the receipt. The phone
review got 4.0 and 4.8, the phone receipt 5.0 and 6.2. Both seats objected to: names squeezed on the phone review; the words
"holds 1 file no commit carries"; what cannot be undone standing in the last paragraph; bare counts; "started by the agent" on
every row; a button on each row beside the one for all; a confirmation that covers the list without a backdrop. The DeepSeek
Flash seat did not run: its allowance was spent.

**Round 8 (2026-12-24) did not reach the bar either: median 6.0 (Opus) and 6.2 (GPT).** Same seats, question and references,
new pictures after five fixes of layout and wording: names above their verb on a phone, a kept row that names its uncommitted
file, what cannot be undone at the top of the confirmation beside the button, counts with their noun, and "started by the
agent" once. The phone review rose from 4.0 and 4.8 to 5.0 and 6.0. The confirmation did not gain: 6.0 and 5.4 on a wide
screen (6.0 and 6.0 before), 4.0 and 5.0 on a phone (5.0 and 6.2 before). The seats now object to the button standing before the
list it acts on, and to the failure rule below it, which the floating button covered on a phone. A real dialog, a fixed footer
and row actions in a menu are `^cwnd7way` in the disk writes plan. No further round was held: the owner decides.

After the round, the floating button hides while the confirmation is open. In a browser at 390 px, none of 162 points sampled
over the failure rule is covered; without the change the button covers 14. The seats have not scored this version.

Left open: the tab says "Leftovers" while the page says "Clean-up"; a kept branch has no "Compare with main"; an archived thread hardly looks archived; the space under the card's
header is tight. The tab name and that space belong to the shared shell and card, so changing them changes every panel and card.

## Limits

1. The seats of rounds 1 to 6 were all Opus 5.6, so their scores show one model's taste; a second provider scored lower.
2. The card reads every 30 seconds and after each tool call or turn; each read checks use and unlanded work again.
3. Shell steps, folded rows and a record after the clean-up are in [plans/31-deferred.md](../plans/31-deferred.md).
