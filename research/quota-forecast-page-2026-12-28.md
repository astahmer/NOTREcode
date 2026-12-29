# How should a page say whether your quota lasts? (2026-12-28)

**Say it in one sentence per service, then which account to use, then its accounts as one pool, then each
account.** The first version of
Usage › Quota's forecast copied dshfiles' three views (Forecast, Hand-off, Coverage) and the owner called it awful: each
view answered a part, and the reader had to put the answer together.

The question a person brings: "Will I run out before the reset, when, and which account should I use now?"

## Candidates

Source kinds: **looked at** (the project's own screenshot or demo opened on 2026-12-28), **read** (its text).

| Finding                                                                 | Who                                                                                                                                        | How known | Verdict                                                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------- | ---------------------------------------------------------------------------------------- |
| A verdict in words before any chart ("Lasts to reset", "Runs out in …") | [CodexBar](https://github.com/steipete/CodexBar)                                                                                           | looked at | adopt, as the headline of each service                                                   |
| "Runs out around 4p, 1h early" beside each provider                     | [Fuel Gauge](https://fuelgauge.app/demo)                                                                                                   | looked at | adapt: the time in the row, how long it is out in the headline                           |
| The dial, the brushed metal, the advice to slow down                    | Fuel Gauge                                                                                                                                 | looked at | reject: decoration that pushes the answer down                                           |
| Each account's bars, with how early it runs out                         | [claude-switcher](https://github.com/Lemelson/claude-switcher)                                                                             | looked at | adapt: one bar per account; the other limits are in the opened row                       |
| Status colour on every bar                                              | [ClaudeBar](https://github.com/tddworks/ClaudeBar), [ai-status-bar](https://github.com/sshykvlv/ai-status-bar)                             | looked at | reject: with three accounts running out in turn everything is red and nothing stands out |
| Use first the account that resets soonest                               | [HarnessDesk #1969](https://github.com/HarnessDesk/HarnessDesk/pull/1969), [budgie #1713](https://github.com/budgie-at/budgie/issues/1713) | read      | adopt: quota left at a reset is lost                                                     |
| A battery-like drain estimate from the recent rate                      | [battery #2](https://github.com/and/battery/issues/2)                                                                                      | read      | adopt, as it was: the pace of the last day                                               |

## What changed

1. One page instead of three views; a service that runs out first stands first.
2. Amber only for a stretch with no account left. One account running out while another stands in is no alarm.
3. The five-week look back at uncovered work hours is gone, with its work-hours setting: nothing on the page follows from it.
4. The plan skips an account whose five-hour session is spent, and lets an account run out again after its reset. The
   first version did neither.

5. The accounts of a service are one pool, 100% each: what they used together, where that leads at their paces added up,
   and where it falls when one of them resets.

## The owner's answer to the strip

The version the council scored drew the coming week as a strip, one stretch per account ("Home", "Lab", "Out 19h"). The
owner: "the bar with home lab out 19h meann nothing", and of the opened account's curve: "better but maybe we want to have
a view with all provider account in one like 2 claude max account = 200% for example". The strip is gone and the pool
stands in its place, drawn like that curve. This answers the council's own question too, why an account could run out while
another was the one to use: paces now add up, and an account's own run-out is only in its opened row.

## What the page cannot know

How large a plan is: no CLI reports it. So each account counts as 100%, whatever its plan, and work that moves from a
large plan to a small one empties the small one sooner than the page says.

## The council

These scores are for the version with the strip; the pool was not scored.

Two seats, Claude Opus 5.6 and GPT-6.3 Astra, each shown our screens among the references under neutral file names.
Three rounds, the most the method allows. Each cell is the median of five scores per picture of ours, out of 10.

| Round | Opus       | Astra      | Best design of the round |
| ----- | ---------- | ---------- | ------------------------ |
| 1     | 7, 7, 7, 7 | 8, 8, 8, 9 | ours, both seats         |
| 2     | 7, 7, 7, 7 | 8, 9, 9, 8 | ours, both seats         |
| 3     | 7, 7, 7, 7 | 8, 9, 8, 9 | ours, both seats         |

`council:check` takes round 3 at a median of 8 over the seats, which is the bar. Opus alone stayed under it; it gave no
picture of any product more than 7 in any round. In
round 1 the same seats gave the rejected version 6 and 5 (Opus), 8 and 8 (Astra).

Taken after round 3, and not scored again:

- The pace that would last to the reset is counted from now, from what is left. It was the even pace of a whole window,
  which said 14% a day where 12% was true. It shows only for an account that runs out, in the text and in the chart.

Left out: "use Codex while Claude is out", because which service can do the work is not the page's to say; and hiding the
line on how the estimate is made, because the numbers mislead without it.
