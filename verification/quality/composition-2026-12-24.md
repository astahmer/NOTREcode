# Is everything truly a plugin? 2026-12-24

An audit of the composition line (`72a0e9e5a222`) against golden rule 1, by doing: turn plugins off, move one out of the
repository, and look for plugin names written where they should not be. Who depends on whom is in
[the dependency report](dependencies-2026-12-23.md); the open items are in [any-plugin-off](../../plans/work/any-plugin-off.md#open-items-from-the-composition-audit-2026-12-24).

## Answer

1. **Turning plugins off works.** 90 of 90 cases booted: 70 plugins alone, then 20 groups of eight. One command broke, now fixed.
2. **Moving all plugins to another repository is not proven.** A test that runs `policies` from an outside folder is written on
   the bookmark `dep-audit-moved-plugin`, but has not passed yet. By reading, a moved plugin keeps most of its server half and
   loses its screens.
3. **The shell, CLI and runtime still name plugins in 95 places.** A guard (G21) stops new ones.

## Ranked findings

| #   | Finding                                                                                                                                     | Where                                                                                                               | State                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1   | Which plugins a server or project starts is written as plugin names, three times                                                            | `packages/runtime/src/surfaces.ts:30`, `:46`; `apps/cli/src/capabilities.ts:7`; `apps/web/src/server/profile.ts:40` | open: make it a field of the built-in's entry, as `serves` is |
| 2   | `packages/runtime` imports 15 plugins, the wrong way round; 6 only through generated mounts                                                 | `http-mounts.gen.ts` and nine hand-written imports                                                                  | open                                                          |
| 3   | A moved plugin loses its screens: the page does not lend it `Button` (51 plugins need it), `Layer` (40), `inlineError` (39)                 | `packages/web-plugin/src/shared-modules.ts`                                                                         | open                                                          |
| 4   | A moved plugin's server half often needs modules the host does not lend: `wall-clock` (44), `threads/contracts` (43), `runs/contracts` (30) | `packages/runtime/src/plugin-api-modules.ts`                                                                        | open                                                          |
| 5   | `notre threads list` with `threads` off said `unknown command`                                                                              | `apps/cli/src/cli.ts`, `apps/cli/src/exposed/plugin-state.ts`                                                       | **fixed**, with a test                                        |
| 6   | `notre inbox list` with `threads` off still says so: `inbox` is off only because it needs `threads`                                         | `plugins/inbox/src/builtin.ts:26`, `apps/cli/src/exposed/plugin-state.ts`                                           | open                                                          |
| 7   | Profiles name their plugins                                                                                                                 | `packages/runtime/src/user-profiles.ts:96`, `profile-sets.ts:15`, `:24`, `sharing.ts:56`                            | open: same field as 1                                         |
| 8   | The page's state snapshot and the dev server name eight and seven plugins                                                                   | `apps/web/src/web/ui-control/snapshot.ts:252`, `apps/web/src/server/dev-config.ts:83`                               | open                                                          |
| 9   | A file that only translates old config formats remains, against the no-shims rule                                                           | `packages/runtime/src/legacy-config.ts`                                                                             | open                                                          |

The full list of 95 is `tooling/composition/test/hard-coded-plugins.allow.json`; it can only shrink. G21 misses a list that mixes
plugin names with other words, such as `quick-actions.ts`.

## Moving out, by reading the imports of 127 plugins

- Server half: 13 need nothing beyond what the host lends today.
- Screens: 86 plugins have some; 5 need nothing more.
- Both halves: 7 (`activity`, `assist`, `cli-repl`, `diagrams`, `pairing`, `themes`, `tunnel`).

No plugin has been moved and run successfully yet. An outside plugin also has no way to add a terminal screen or a hand-written command.

## What keeps it true

- [The any-plugin-off matrix](../../plans/work/any-plugin-off.md) now has the twenty groups and asks every input-free read.
- G18 (test loops), G19 (crowded plugins) and G21 (written plugin names) in `tooling/composition`.

## Not checked

- A plugin really running from outside the repository.
- Plugins that ship turned off, and the full matrix with its new rows. The 90 cases ran on an older base and did not open a browser or the terminal UI.
