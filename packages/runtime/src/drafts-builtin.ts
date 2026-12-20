import { DraftsOptions } from '@notrecode/drafts/settings'
import { builtin, type BuiltinPlugin } from './builtins.ts'
import { loadPlugin } from './plugin-loader.ts'

/**
 * Shared drafts (`drafts.*`): real-time co-editing of a prompt, plan or note with a CRDT (Yjs), one bounded update log
 * per draft. On by default (invite-collab lead decision, 2026-11-26): a thread's composer binds to one shared draft as
 * soon as two people watch it, so co-editing is not a special command. Yjs loads on the first draft operation, not at
 * boot (a cached dynamic import in `plugins/drafts/src/document.ts`); the tables migrate at setup, measured at 0.2–0.4 ms
 * on an already-migrated home and 11 ms on a fresh one, so the first drafts operation is never slowed by schema work and
 * concurrent processes never race the migration. `plugins.builtin.drafts.enabled: false` (or `plugins disable drafts`)
 * turns it off, and every bound is configurable under `plugins.builtin.drafts.config`.
 */
export const draftsBuiltin = (): BuiltinPlugin =>
  builtin({
    id: 'drafts',
    description: 'Shared drafts: several people and agents co-edit one document with a CRDT, with a resumable live feed per draft.',
    enabledByDefault: true,
    // Not a people built-in (M34): one person needs it alone, for a queued message moved to an idle thread
    // (agent-loop `transfer`) and for spaces' page bodies, so a solo installation keeps it on.
    config: DraftsOptions,
    manifest: { tags: ['collaboration'], area: 'general', name: 'Drafts', capabilities: { operations: ['drafts.*'] } },
    // Imported lazily: a boot with drafts off never evaluates the plugin, and a boot that loads it never evaluates Yjs.
    load: async config => [(await loadPlugin('@notrecode/drafts')).makeDraftsPlugin(config)],
  })
