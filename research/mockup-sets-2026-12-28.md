# How should a person pick between designs an agent drew, and see the picks together?

Replicate the `/mockup` skill of Apollo, Christoph Nakazawa's design system: the agent draws one page that can show every
combination, the person goes through its decisions, picks lettered options, asks for changes and plays with the result.
Departures:

1. The combined page is the first thing on screen: every option is seen inside the other picks. Apollo opens an overview of
   all options first and shows the picks together in a mode of its own.
2. "Request changes" keeps the option as the closest one and says so. Apollo clears the approval and keeps the feedback.
3. A comment can be made with the keyboard alone (`C`, Tab, Enter). Apollo has the same Comment tool, and Shift with a click.
4. What nobody picked says "not chosen" wherever it is drawn. Apollo calls it "(default)", which reads as a pick.
5. The agent hears one message when the person presses Send, and that wakes it. Apollo saves each answer to a file beside the
   page, or gives it as an export, and the agent reads it when the person comes back to the chat.

Owner, 2026-12-28: "we already have almost the same in notrecode but this one is better steal the design + functionnality we
dont have megacook"

## References

1. **Apollo `/mockup`** (open source, MIT; [page](https://design.nakazawa.tech/mockup),
   [post](https://x.com/cnakazawa/status/2137534837057798178), package `@nkzw/design` 1.6.0; _used in a browser and read_):
   the workflow, the review page, the message it ends with.
2. **Vercel Toolbar comments** (_from the council's knowledge, not re-checked_): a comment pinned to an element of a live page.
3. **Storybook and Chromatic** (_same_): separate live variants, a state per item, a viewport switch.
4. **GitHub pull request review** (_same_): remarks stay drafts until one submit; afterwards only what changed is looked at again.
5. **Figma** (_same_): pinned comments and named options.
6. **Car configurators, Porsche and Tesla** (_same_): each pick changes one whole product at once.

## Findings

| Finding                                          | Who                   | How known       | Constraint                                     | notrecode before                            | Verdict                                                                    |
| ------------------------------------------------ | --------------------- | --------------- | ---------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------- |
| One page draws every combination                 | Apollo, configurators | used            | the page is untrusted and has no network       | a page per option, judged alone             | Copy: the picks are written on `<html>`, so CSS alone can draw them        |
| Decisions, each with a task and lettered options | Apollo                | used, read      | a letter must mean the same in chat            | one question, no letters                    | Copy                                                                       |
| One recommendation with its reason               | Apollo                | used, read      | silence must not read as approval              | a "Recommended" mark                        | Adapt: words instead of a star, drawn first, never picked for the person   |
| Compare on demand, with Choose on each card      | Apollo                | used            | thumbnails must be readable at 390 px          | previews in the card                        | Copy; the first round had no Choose there and lost points for it           |
| Preview of all picks                             | Apollo                | used            | open decisions have to be drawn as something   | none                                        | Adapt: "All together" names each pick and says which are not chosen        |
| Comment on a place in the page                   | Apollo, Vercel, Figma | used; knowledge | the element can be gone in another state       | none                                        | Adapt: the comment keeps the option, picks, width and the element's anchor |
| Request changes                                  | Apollo, GitHub        | used; knowledge | the agent must see that nothing was approved   | an own answer in words                      | Adapt: "to change", with the closest option and a note                     |
| A changed set asks again only what changed       | GitHub, Apollo        | read; knowledge | a pick must not move to an option that changed | none                                        | Copy: `follows`                                                            |
| Send with decisions open                         | council               | –               | the agent must not build on them               | every question of a form had to be answered | Build: allowed, and the message names the open ones                        |

## Skip

1. The overview of all options as the first screen, and the grid of picks at the end: up to 30 small live pages that teach little.
2. A star and a tick on the cards: both seats asked what they mean.
3. A Next button: Choose goes on to the next open decision, `N` does it without choosing.
4. The same interaction replayed on every option (one seat's idea): it needs a contract with the page; [recorded](../plans/31-deferred.md).
5. A picture of the page kept with a comment, an "Approve for build" apart from Send, and pairs of options that exclude each other.
6. Apollo's icons, fonts and components: the window is drawn with ours. The `mockup` skill is adapted from theirs, with its licence named.

## Council

Two design rounds and the visual rounds had the same two seats, Claude Opus 5.6 and GPT-6.3 Astra. The first design round
got the need without our plan. Settled there: the combined page is required from two decisions on; it opens on the first
open decision; a refusal keeps the closest option; Send works with decisions open.

### Visual council

Seven pictures of ours, four of them in pairs next to Apollo's public example, sides reshuffled each round. A cell is
GPT-6.3 Astra / Claude Opus 5.6, out of 10.

| Screen              | Round 1   | Round 2   | Round 3   | Apollo, round 3 |
| ------------------- | --------- | --------- | --------- | --------------- |
| Compare, wide       | 6.6 / 6.6 | 7.4 / 7.4 | 7.2 / 7.4 | 9.0 / 8.0       |
| Compare, phone      | 6.2 / 5.6 | 7.6 / 6.8 | 7.2 / 7.7 | 9.0 / 7.6       |
| All together, wide  | 7.4 / 7.8 | 8.6 / 7.8 | 8.6 / 8.4 | 8.6 / 6.8       |
| All together, phone | 7.5 / 7.4 | 8.6 / 7.8 | 8.6 / 8.0 | 7.2 / 5.6       |
| First screen, wide  | 7.8 / 7.8 | 8.5 / 8.2 | 8.4 / 8.2 | –               |
| First screen, phone | 7.2 / 7.0 | 8.2 / 7.6 | 8.2 / 7.7 | –               |
| Asking for a change | 7.5 / 7.0 | 8.4 / 7.7 | 8.3 / 7.9 | –               |

The median of the last round is 8.1 over both seats (Astra 8.3, Opus 7.9). Both seats would ship ours for the picks
together, at both sizes. For comparing, both would ship Apollo's on a wide screen; on a phone Astra would ship Apollo's and
Opus ours. What they still ask of Compare: a stronger mark on the chosen card, more weight on Choose, and shorter previews
on a phone so that two options fit. Not changed after the last round.

These scores are of the window before the person who asked for it reviewed it: "the UI/UX is not really good, less is more
in terms of ux/ui" (2026-12-28). It was cut down after that: no header over the page, no counts, no shortcut legend and no
frame around it; the tools are icons in the title bar and one line speaks for the option drawn. Not scored again.

Their next remark, on the first screen on a wide window: "no side by side ?" (2026-12-28). Compare had become an unnamed icon.
Each decision now opens side by side there, a press opens one option large, and the button says "Compare" again. A phone still
starts on one option: two do not fit beside each other. Not scored again.

Then: "there is regression from the the current UI comparator, we lack on functionnability rn" (2026-12-28). Read as our own
before/after review, next to which the side-by-side view was pictures to press. Taken from it: both sides move together, real
size (`Z`), outlines of what differs (`O`), an answer in place, and how far one is with "Next open". The sides are now the
real pages. Not taken: refusing the whole set at once; Skip on the card and a comment on the whole set say that.

## Couldn't check

1. The products under 2 to 6 were not opened for this note.
2. Apollo was looked at on its public example, not in a project of ours.

## What none of them do

A set can be left in the middle and finished on another device, and an answer given in another window meanwhile is not
written over.
