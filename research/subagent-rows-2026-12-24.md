# What a waiting subagent's row says (2026-12-24)

The need: a person started several helpers and glances at the list to know, for each, whether it works, waits or is done;
for a waiting one, what exactly it waits for and since when. A healthy wait must not look like a stuck helper.

## References

1. Claude Code's agent view (https://code.claude.com/docs/en/agent-view): sessions grouped by state, one line each with
   what the session does or asks, the time in one column at the right.
2. Buildkite's build page (https://buildkite.com/docs/pipelines/build-page): steps grouped by state with a count, the
   running time at the right.

## Element by element

| Element           | Best product                        | Before                               | Verdict                                                                                                                                   |
| ----------------- | ----------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Time              | Claude Code: one right column       | age since the first start: "36h 57m" | Adopt: the time in the present state, at the right edge on every width; total age only in the hover card                                  |
| What a wait is on | Claude Code: the question it asks   | "Its background work still runs"     | Adopt: the first job by the name its CLI gave it, the others counted                                                                      |
| A healthy wait    | none of the references              | nothing                              | Build: the heading says "Waiting · resumes by itself", only when a wake that is set has a known time; a wait on a job says only "Waiting" |
| Long names        | Claude Code cuts the line           | cut                                  | Adapt: a waiting row on a narrow list drops the model and gives the reason two lines                                                      |
| Place in a queue  | Buildkite: a count of waiting steps | none                                 | Not built: the CLI reports only the job's description (`^hvyq3rnm`)                                                                       |

## Council

Two rounds, two seats: Opus and GPT (Astra). The third seat, DeepSeek Flash, was missing in both: its free route answered
"Free usage limit reached" and both paid accounts were spent for the month. The orchestrator accepted two seats.

| Round | Opus, ours / references | GPT, ours / references | Our median |
| ----- | ----------------------- | ---------------------- | ---------- |
| 1     | 6 / 8                   | 8 / 9                  | 7          |
| 2     | 7 / 8                   | 8 / 9                  | 7.5        |

The bar is 8, so it is not reached, and there is no third round: the owner decides. Opus would ship the references, GPT
ours. Between the rounds the time moved to the right edge on a narrow list and a healthy wait got its sign. What round 2
asked for came after it, in a change of its own that no seat has scored: a count beside each group heading (Buildkite's
sidebar), no "Waiting ·" on a row that stands under that heading, and the reason of a wait in the text's own colour while
the model stays muted.
