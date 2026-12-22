# The section's `Open …` row: where it does not appear yet (r85, 2026-12-08)

`research/settings-forms-2026-12-07.md` § "Item 5" holds the design and what landed: a settings section whose plugin
declares a view that opens alone ends with one `Open <view> →` row, read from the panel kinds the layout registered. This
note is the remainder: the sections that show no row, why, and the cheapest fix for each.

## Status

| Section                                                                      | Row today | Why                                                                                                                                                        |
| ---------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A plugin's own section (`plugin:<id>`)                                       | yes       | It names its plugin; the row offers that plugin's first view that opens alone (in `ui.contributions` order).                                               |
| The shell's `Plugins` page (the plugin manager's)                            | yes       | A shell section with `plugin: 'plugin-manager'`, so its row offers Packs.                                                                                  |
| `SettingsSection.opens` (an `↗` row a plugin declares, e.g. Backlog)         | its ↗     | The plugin chose where its row goes; a second `Open …` would be the same destination twice. The Decision joins that row in `settings-panels.ts`.           |
| Built-in island Settings pages (`island:<id>`, e.g. Health)                  | **no**    | They name no plugin (`plugin: ''`), and `IslandEntry` carries none: nothing in the list's data says which views the island belongs to.                     |
| Views a plugin contributes with no Settings section of its own (Discover, …) | **no**    | They are that plugin's `PanelKind`s, but the shell's list has no section for that plugin to hang the row on.                                               |
| The shell's page for a plugin's settings (`config:<plugin>`)                 | **no**    | `SettingsGroups.shownPlugin` reads that plugin from the value, but the row needs it in the section list's own model, which a draw must not decide (below). |

## Why the last three are not one line each

1. **Built-in islands carry no plugin id.** `IslandEntry` (the core island registry, since removed) had `id`, `label`,
   `icon`, `place`, `load`. The honest sources are the registry's `PanelKind.plugin` (read when the list answers) or the
   islands' own modules.
2. **A draw decides nothing in this shell.** The section list's `view` may push one message a draw
   (`SettingsSectionsFacts.asked`); running the plugin lookup there re-rendered the section on every draw and lost its
   scroll. The list's `update` keeps what it is told, so the plugin has to reach it as a fact, not as a lookup.
3. **Payload size.** `Page regions`' tool picker carries 540 choices in `PanelKind` payloads. Sending the kinds through the
   channel on every draw would trade a redraw loop for a many-MB message. The plugin id per section is the small thing to
   send, never the kinds.

## Candidate follow-ups (owner picks)

1. `IslandEntry.plugin` (the plugin a view belongs to, `''` for the shell's own), then `SettingsGroups.shownPlugin` reads
   it and the islands' pages get their rows. One field in the entry table, one unit test.
2. `config:<plugin>` pages: the list already sets their `subject`; have it send `subject.plugin` with the shown section
   (`SettingsSectionsFacts.asked`), so the row needs no lookup at draw time.
3. Decide `SettingsSection.opens` against the new row: keep the ↗ only, or replace it with `Open … →` so one gesture
   everywhere.
