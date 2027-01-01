# @notrecode/composer-suggest

Suggestions in the message box while a person types: grey text after the caret that Tab or → takes and Escape hides.
It never sends anything. An empty message box is not its business; the next-prompt suggestion owns that.

`composer.suggest { thread, draft, caret? }` returns at most one suggestion, `{ text, source, score }`, or null. The
message box asks it through the shared composer seam (a `ComposerSuggestion` entry with `offers: 'typing'`) once typing
pauses, and draws `suggestion.text` after the caret. Agents and the CLI can call it the same way.

## Sources

Each source wraps `composer.suggestCandidates` and appends its candidates, so a plugin adds a source with one `around`
contribution and the ranking stays in one place. All are local reads made as the caller and spend no tokens:

| Source     | Offers                                                            | Setting                     |
| ---------- | ----------------------------------------------------------------- | --------------------------- |
| `prompts`  | the rest of a line the person wrote in a thread of this project   | `composer-suggest.prompts`  |
| `paths`    | the rest of a path of the thread's folder (`fs.mentions`)         | `composer-suggest.paths`    |
| `skills`   | the rest of `/name` of a skill (`skills.list`)                    | `composer-suggest.skills`   |
| `commands` | the rest of a `/` command the message box declares                | `composer-suggest.commands` |
| `words`    | the rest of a word of 6 or more characters written in this thread | `composer-suggest.words`    |

All five are on by default. A source whose plugin is off offers nothing. Reads that walk several threads are kept for
30 seconds, so a keystroke reads memory.

## Ranking

A candidate must start like the typed part, ignoring case: the current line for `prompts` (4 characters at least),
the word at the caret for the others (3 at least). Its score runs from 0 to 1 and grows with the length typed, how
recently the text was written and how often it came. Nothing shows below `composer-suggest.minScore` (0.35). A
suggestion stops at the end of its line and at `composer-suggest.maxLength` characters (80), cut at a space.

It never offers:

- text that looks like a key or token: known key shapes, `password = …` lines, long runs of mixed letters and digits;
- a prompt from another project;
- a message another person or an agent wrote, as a prompt;
- anything while text follows the caret on its line.

## Not built

A model source: `claude -p` with Haiku took 6.9 s and 13.8 s for an 8-word continuation on a Linux host
(2027-01-01), far too slow for a 300 ms typing pause (plans/31). A word-by-word take and the 44 px take button on touch
belong to the shared composer seam.
