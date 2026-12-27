---
work: plan
id: x3cm7v9a
workstream: rcjhw814
short: Composition audit
audience: internal
---

# Composition audit · 2sm4rc77

Source review at 1e0f62c5, 2026-12-27. Ranked by the choice a person or plugin author loses. These are verified source dependencies. None proves a crash with a plugin disabled.

## First three repairs

- [ ] **1. Let a replacement inbox own its destination.** apps/web/src/web/shell/phone-places.ts:57,79–83 checks the registered kind, but shell-update.ts:619–627 repeats the target in the quick-action switch. quick-actions.ts:12–27 owns the Inbox identity, default and label. A replacement must impersonate notification-inbox to reuse that route. Resolve both from one contributed command and its availability, preserving guest filtering. Guard panel.open literals naming plugin kinds in shell dispatch. Test with an absent inbox and with a differently named replacement before removing the switch. ^p8k4y6xs
- [ ] **2. Let distributions replace the REPL.** apps/cli/src/commands/repl.ts:1–2,40,158 and apps/cli/src/shared-server/thin-repl.ts:2,118 call the plugin loop directly. Changing the loop requires changing both hosts. Supply the existing loop through one CLI host contribution, with pendingCalls supplied by the turn provider. Preserve the prompt before boot and the shared-server path. Remove the three exact CLI import reviews together once both hosts pass with an alternate loop. The existing crossings verdict can enforce that. These calls implement host orchestration, not proof that agent turns bypass kernel guards. ^q5ks7z2m
- [ ] **3. Keep the carrier registry independent of the bundled relay.** packages/runtime/src/profiles.ts:29,699–700 builds a service from plugins/relay/src/carrier.ts:134 even when no carrier registers. A different distribution still needs this plugin module. Move only the service tag and empty registry factory to a shared contract package alongside the other relay services. Keep registration in plugin setup. Delete the sole runtimeStatic review after testing empty and contributed registries. The static-import verdict already checks this. ^b7xz3w4p

## What the rules actually cover

- tooling/tree-rules/rules/composition.ts:8–85 collects literal strings excluding module sources, skips .gen.ts in apps and packages and /generated/ in packages, and singles out the core exposure file. It recognizes literal id-first defineOperation calls, Frame tags, browser boots in web tests and screenshot calls. Counts and literal scans cannot prove a helper was invoked through a kernel. Add resolved-symbol checks for imports of operation implementations instead of matching function names.
- tooling/tree-rules/rules/imports.ts:6–7,39–103,112–137 scans TS/TSX under eight roots. It distinguishes type-only imports, re-exports and literal dynamic imports. Runtime edges omit declaration files. Computed targets need separate review. tooling/composition/imports.ts:44–62,159–184 classifies type-only, test kits, builtin registries and named contract subpaths separately. A subpath alone cannot prove a module is data-only.
- tooling/tree-rules/composition-verdicts.ts:35–46,132–135,184–188 scopes these crossing reviews to CLI and runtime. tooling/composition/allow.json has three file-wide generated CLI reviews, three REPL edges and one runtime static edge. Narrow the generated reviews to manifest-derived specifiers during generation. Keep them until a generated rogue import fails a fixture. No hand-written exception above can simply be deleted today.
- tooling/tree-rules/rules/calls.ts:3–39 guards two test constructors and literal messagesWatch streams in web and plugin UI TS. It skips snapshots for the constructor check. All three exemptions still contain matches (plugins/fleet/test/disk-floor.test.ts:29, execution-admission.system.test.ts:126 and tooling/tree-rules/test/text-rules.test.ts:67). Keep both floor tests. The self-test exemption could go with an AST call check that ignores strings. An aliased stream or a nested expression containing the word tail needs a resolved argument check.

## Suspicions and negative evidence

- plugins/agent-loop/src/ui/message-queue.ts:15–18,640 calls another plugin's SteerLines.of directly. plugins/threads/src/ui/steer-lines.ts:39–44 owns the waiting threshold and wording. The caller passes zero times. This is shared presentation code, not verified duplicated business policy. Check whether both surfaces should show the same wait before moving the decision into the operation result. A rule could flag cross-plugin web value imports for review, excluding schemas and types.
- plugins/workstream/src/sync-state.ts:2,15–22 uses packages/outside-sync, a shared engine with separate consumer tables. This is reuse. Likewise the two REPL hosts share one loop. The missing seam is host selection, not two copies of that loop.
- The provider literal search across shell, CLI and TUI did not establish a provider-specific routing bypass. apps/cli/src/cli.ts:185 is a help example. No general conclusion about computed calls, duplication or runtime disablement follows from this sample.

- [ ] Handover open for the combined pass requested by the orchestrator. Include the replacement and removal fixtures when the repairs above are commissioned. ^w4z7pk2r
