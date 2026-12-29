# @notrecode/draft-names

Names in drafts: the drawer above the message box asks which file or recent thread a draft means. Yes turns the words
into an editable `@file:` or `@thread:` reference, No shows the next match, Escape dismisses it. Enter sends immediately,
leaving unconfirmed words alone.

The plugin is off by default. Turn it on in Plugins (Names in drafts) or with `notre plugins enable draft-names`; until
then the message box shows no drawer and no Check names button.

## Setting

`draft-names.ask` picks when the drawer asks:

| Value   | Files                       | Threads                                         |
| ------- | --------------------------- | ----------------------------------------------- |
| `files` | ask by themselves (default) | a quiet **Check names** button; asks on a press |
| `all`   | ask by themselves           | ask by themselves                               |
| `press` | only on **Check names**     | only on **Check names**                         |

Turn the whole plugin off with its built-in switch; the composer then draws no drawer and nothing else changes.

On first use the drawer reads up to 20,000 paths from `fs.mentions` once for that editor and uses the shell's recent
titles. Typing searches those names locally. No draft goes to a model for matching.

## How it plugs in

The thread composer draws the `thread.composer.lead` slot above its message box. This plugin contributes one island per
`ask` mode to that slot; the island's host binds the drawer to the card's one editor once a person focuses or types.
The threads plugin imports nothing from this one.
