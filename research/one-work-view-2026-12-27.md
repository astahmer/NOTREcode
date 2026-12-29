# How do separate tools for work, each useful alone, also give one joined view when several are on?

Keep every tool the owner of its records, its words and its actions. Give them one small common row to fill in, let the
joined place read those rows and write nothing, and say for each source whether it could be read. Do not merge the
tools, do not force one full set of operations on them, and do not match records by guessing. Decision:
[plans/work/one-work-model.md](../plans/work/one-work-model.md).

## How it was asked

The need was described without naming our version to three Claude Opus 5.6 seats, which answered without seeing each
other or our code. The same three then attacked a first proposal (7, 7 and 7 out of 10). Three more Opus 5.6 seats read
our source and scored the design (8, 7 and 7.5) and then the written plan (7, 8 and 7.5). One model family answered every round, by instruction, so this is one
voice asked several times and not a mixed council. The references were then read at the source on 2026-12-27.

## References

1. VS Code: [source control](https://code.visualstudio.com/api/extension-guides/scm-provider),
   [testing](https://code.visualstudio.com/api/extension-guides/testing) and its `vscode.d.ts`.
2. Home Assistant: [to-do entity](https://developers.home-assistant.io/docs/core/entity/todo) and
   [to-do lists](https://www.home-assistant.io/integrations/todo/).
3. Backstage: [references](https://backstage.io/docs/features/software-catalog/references),
   [relations](https://backstage.io/docs/features/software-catalog/well-known-relations),
   [life of an entity](https://backstage.io/docs/features/software-catalog/life-of-an-entity).
4. Android: [contacts provider](https://developer.android.com/identity/providers/contacts-provider).
5. Apple Health: [sources and their order](https://support.apple.com/en-us/108779).
6. iCalendar, [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545) §3.8.1.11 (status) and §3.2.15 (relation type).
7. Linear: [GitHub](https://linear.app/docs/github), [cycles](https://linear.app/docs/use-cycles),
   [team pages](https://linear.app/docs/default-team-pages).

## What each one does

| Finding                                                                          | Who            | How known      | Holds when                         | notrecode on main `8837f48d`                                                  | Verdict                                                                  |
| -------------------------------------------------------------------------------- | -------------- | -------------- | ---------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| The editor draws one view; each extension fills it and runs its own actions      | VS Code        | read in source | the shared shape is small          | `questions.board` already works this way for asks                             | copy                                                                     |
| Only the entries are required; everything else is an ability the source declares | Home Assistant | documented     | sources differ a lot               | nothing equal for work                                                        | copy                                                                     |
| `unavailable` and `unknown` are different from empty                             | Home Assistant | documented     | a source can fail alone            | a failed read of asks shows as none (`plugins/workstream/src/plugin.ts:1642`) | copy                                                                     |
| A reference between systems is always complete: kind and name                    | Backstage      | documented     | ids repeat between sources         | ids are only unique inside one plugin                                         | copy                                                                     |
| Relations are worked out from what each record already says                      | Backstage      | documented     | records name each other            | a shared task keeps its backlog item's id                                     | copy                                                                     |
| A failed update keeps the old valid data and shows an error beside it            | Backstage      | documented     | a cache exists                     | no cache planned at first                                                     | adapt: say it failed; keep old rows only on the open page                |
| Joined records leave the originals whole                                         | Android        | documented     | always                             | not applicable yet                                                            | copy                                                                     |
| Records are matched automatically                                                | Android        | documented     | a person is easy to recognise      | titles of work repeat and change                                              | skip                                                                     |
| One source is put first when two disagree                                        | Apple Health   | documented     | two sources measure the same thing | file and landing disagree with a board column                                 | adapt: the outer record decides and the disagreement is written in words |
| A few shared states, other words per kind, cancelled apart from completed        | iCalendar      | read in source | states stay few                    | five stages in Workstreams, six columns in Backlog                            | copy: five shared states plus the source's own word                      |
| A merged pull request moves the linked issue by an explicit link                 | Linear         | documented     | the link is written by a person    | landing does it for work files only                                           | later                                                                    |
| A part's page disappears when the part is off                                    | Linear         | documented     | parts are optional                 | panels already behave this way                                                | keep                                                                     |

## Skip

- One section per source, as source control does: it repeats today's split inside one panel.
- A table of links kept by the joined place: it would be the second copy the design removes.
- A full set of operations every source must answer: claims, budgets and step conditions have no equal in the others.
- Hints in one tool about the tools that are off.

## Couldn't check

- Apple's reminders and calendar store: its reference pages could not be read, so it is not used.
- How people behave in our own joined list: nobody has used one. The plan names what would prove it wrong.
