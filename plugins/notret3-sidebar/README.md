# @notrecode/notret3-sidebar

A thread sidebar in t3code's shape (`apps/web/src/components/Sidebar.tsx` at `4ecc20bc`, MIT; reimplemented, no code
copied), as one panel kind the NOTREt3 pack's layout preset puts in the left dock:

- a **Search** row with a filter button (only the threads that are unread, working, waiting or failed) and a
  **New thread** button (`page.thread.new`);
- **two-line rows**: the project's folder and the status (Working, Needs you, Failed, Done, or the age of the last
  write) on top, the title under them, and the host and model below; a press runs `page.thread.open`;
- **Snoozed** and **Settled** rows at the foot, each with its count, that open the threads they hold under the list.
  A thread marked done stays in the list with its green Done; one that is only settled (quiet past the settle delay)
  folds into Settled.
- **manual order**, as t3code's drag ordering: drag a row onto another (the upper half lands in front of it, the lower
  half behind it), press Alt+ArrowUp or Alt+ArrowDown on a row, or on a phone press **Arrange threads** and use each
  row's 44 px Move up and Move down buttons. The place is the reader's own `orderAt` mark (`threads.mark`), kept on the
  server: the row sorts as if last written then, halfway between its new neighbours, so a later write still brings a
  thread back to the top, as in t3code.

It reads `threads.list` (root threads) and `threads.facts`, again on each `threads.watch` change, and writes only the
`orderAt` mark. It adds no operation. The dock's own foot (settings, links) stays under it.

## What it provides

| Entry                                    | Exports                                                    |
| ---------------------------------------- | ---------------------------------------------------------- |
| `@notrecode/notret3-sidebar`             | `sidebarPlugin`                                            |
| `@notrecode/notret3-sidebar/ui-metadata` | the panel kind (`notret3-sidebar.threads`)                 |
| `@notrecode/notret3-sidebar/rows`        | `SidebarRows`: where a row sits and where a drop places it |
| `@notrecode/notret3-sidebar/ui/sidebar`  | the sidebar island                                         |

## Settings

| Key                       | Default | Meaning                                        |
| ------------------------- | ------- | ---------------------------------------------- |
| `notret3-sidebar.enabled` | `false` | Load the plugin. The NOTREt3 pack turns it on. |

The pack's layout preset (`web.layoutPresets`, `notret3`) places the panel; with the plugin off, choose the `t3code`
preset to get the core thread list there instead.

## Tests

`pnpm exec vitest run plugins/notret3-sidebar`
