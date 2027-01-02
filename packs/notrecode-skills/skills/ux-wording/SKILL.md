---
name: ux-wording
description: Picks the words of a text a person or an agent reads in NOTREcode, with the rules and real before/after pairs of the 2027-01 wording pass. Use for any new or changed label, button, empty state, error or hint, confirm dialog, toast or notification, setting or operation description, CLI help or output, TUI line, onboarding step or README sentence.
---

# UX wording

The words come from [GLOSSARY.md](../../../../GLOSSARY.md); this skill is about how many of them a text uses and in what
order. The rules were drawn from the 2027-01 pass over every text (pull request #239). Visual polish and copy tone in
general: `unslop`. Empty, error and undo states as behaviour: `ux-patterns` (E1, E2, U1, F2).

## Before writing, answer three questions

1. **Who reads it, and where?** A person scanning a panel, a person about to press a button, an agent reading a tool's
   description, someone in a terminal at 80 columns. An operation description is a rule an agent follows, not a blurb.
2. **What do they want to do next?** The text leads with the result, then the one next step (a command, a button, a
   setting). If there is no next step, the text is probably one sentence shorter.
3. **Which glossary word exists?** Search GLOSSARY.md for the concept and its verb. Never use a word from its **Never**
   column. No row, but the plugin already shows a word for it (pool, offer)? Keep that word. A new concept gets its row
   (see "A new word") before the label ships.

## Rules

1. The glossary word and verb, always. Synonyms go only in search `keywords`.
2. Result first, then the one next step. Delete a sentence that repeats the title, the label or the control, or explains
   how it works inside ("each through the operation that owns it").
3. Lengths: label 1–3 words. Button: a verb, plus its object when the object is not obvious; `…` when it asks for input.
   Setting description: one sentence, a second only for a consequence the person would regret missing. Empty state: what
   goes here, plus one action, with what the action gets the person when the verb alone does not say it. Error: what
   happened, plus what to do.
4. Sentence case, active voice, present tense ("replaces", not "will replace"), plain words. No filler (please, simply,
   just, successfully, in order to, currently, note that, exactly, right now), no apology, no exclamation mark.
5. Too short is a fault too. Keep the words that prevent a wrong click, name what a destructive action deletes, keep every
   recovery path, unit, default, limit, cost and security warning, and the operation clauses "Runs only when the person
   asked." and "Read-only." (once, not "Changes nothing. Read-only.").
6. A description starts with what the thing does or shows ("Shows…", "Sends…", "Keeps…"). Not "This setting…",
   "Whether to…", "Allows you to…". "Click"/"tap" become the control's verb. No plan ids, decision numbers or owner-round
   references in product text: they belong in the plan.
7. A shortened visible text keeps a meaningful accessible name. Placeholders, `${interpolations}`, commands in backticks
   with their arguments, setting keys and palette row names stay exact.
8. Words only. A fix that needs a behaviour, layout, id, setting key or stored-format change is a separate change. A new
   glossary row is words, so it goes in the same change.

## Before and after (#239)

| Kind                        | Before                                                                                                                                                                 | After                                                                                                                                       | Why                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Empty state                 | No media yet: Attach, or drop a file on this page, stores it as an artifact the page holds and appends the line that shows it.                                         | No media yet. Attach a file, or drop one on this page.                                                                                      | What goes here plus the action; how it is stored is inside |
| Empty state with a command  | The command palette’s “Workspaces: Create” makes one for a thread; from a terminal, notre workspaces create does the same.                                             | Create one for a thread with “Workspaces: Create” in the palette, or run notre workspaces create.                                           | Start with the verb the person does                        |
| Error hint                  | Try again. If it goes on, look at the plugin with                                                                                                                      | Retry. If it keeps failing, check the plugin with                                                                                           | Button verb, plain words, recovery kept                    |
| CLI hint                    | Record the session again and let it draw a frame before stopping it, then export it: ${name} captures nothing to play.                                                 | ${name} holds nothing to play. Record the session again, let it draw a frame before you stop it, then export it.                            | What happened first, then the steps                        |
| Confirm dialog              | … item(s) are removed permanently, each through the operation that owns it.                                                                                            | … item(s) are deleted for good.                                                                                                             | Name the loss plainly; drop the internals                  |
| Warning before a risky step | After this last step, agents can use every website you are signed in to. They can also buy, send or delete in your name without asking. If you want to be asked first… | After this step, agents can use every website you are signed in to, and buy, send or delete in your name without asking. To be asked first… | Shorter, but every risk stays                              |
| Tooltip / status            | Shows exactly what will happen first; nothing runs until you confirm                                                                                                   | Shows what happens first; nothing runs until you confirm                                                                                    | Filler and future tense out                                |
| Button label                | Forget visited pages…                                                                                                                                                  | Remove visited pages…                                                                                                                       | The glossary verb                                          |
| Setting description         | Whether a judge may second-guess the session-pattern classifier: 'off' (the default) keeps the heuristic final…                                                        | Let a judge check the session-pattern classifier: `off` (the default) keeps the heuristic’s answer…                                         | Start with what it does, not "Whether"                     |
| Plugin description          | health.list: background failures that would otherwise only be logged, each with a recovery hint; …                                                                     | Background failures that would otherwise only be logged, each with a next step; …                                                           | No operation id in a person's text                         |
| Operation description       | … (owner decision D43: the server keeps the code, so a person can copy it again after a reload).                                                                       | … so a person can copy it again after a reload.                                                                                             | The reason stays, the plan reference goes                  |
| Panel line                  | Runs under this installation’s supervisor, so it outlives a page reload and a harness restart.                                                                         | Outlives a page reload and a server restart.                                                                                                | The result the person cares about, in glossary words       |

## Choosing between candidates

1. Write three versions.
2. Drop any with a banned synonym, an internal reference (operation id, plan id, code name), or a lost warning, unit,
   default or recovery step.
3. Read the rest aloud as the reader from question 1 and drop any where: the person's action is not the verb, a
   pronoun (it, one, itself) could point to two nouns, the same word repeats ("Offer … pools offer"), or "instead",
   "it" or "this" hides what it refers to.
4. Check the fit where it shows: panel text in a 390 px phone row with room for a longer language (French is the first
   one planned); CLI output in 80 columns. A command in backticks never breaks: shorten the words around it.
5. Pick the shortest that still says what happens and what to do next.

## A new word

A concept with no glossary row gets one in GLOSSARY.md in the same change, with its **Never** synonyms in backticks
(`tooling/tree-rules/test/tree-rules.test.ts` then refuses them). The reason: PRINCIPLES.md, "One word per concept". A
rename of an existing word is a terminology change ([plans/work/terminology.md](../../../../plans/work/terminology.md)), not
a wording fix.

## Where texts are quoted, and how to refresh them

Never edit a generated file by hand.

- Generated tables (CLI help and syntax, exposed operations, marketplace, SDK, docs reference): `node --run regen`, or
  `node tooling/regen/main.ts --only <file|generator>`; `--check` names what is stale.
- Recorded CLI output (`apps/cli/artifacts/render-parity/*.txt`): `NOTRECODE_RENDER_BASELINE=<name,…> pnpm exec vitest run
  apps/cli/test/recorded-declarations.test.ts`, then rerun without the variable. `docs/start/quick-start.transcript.txt`
  comes from regen.
- TUI screens (`apps/tui/test/__screens__/*.txt`, `toMatchFileSnapshot`): rerun the screen test with `-u` and read the
  diff.
- Unit tests that assert a text: find them with `rg` on a distinctive fragment of the old text. A test that checks
  behaviour keeps checking behaviour: update the expected words, never weaken the assertion to `toBeDefined`.
- Screenshots: `NOTRECODE_SCREENSHOTS=1` retakes a feature's pictures; a visible change ends with a visual review
  (AGENTS.md baseline rule 16).

## Translatable texts

[plans/work/i18n.md](../../../../plans/work/i18n.md) decided a small texts primitive: a plugin declares each text with a stable
key and its English source next to its code, in a strict subset of ICU MessageFormat. Until it lands, write every text so
it survives translation: whole sentences (never glue fragments together), one interpolation per fact, plurals spelled as
a count with its noun, and room for a longer translation.
