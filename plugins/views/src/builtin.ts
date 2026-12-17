import { Schema } from 'effect'

/**
 * The `views` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Several live workspaces side by side, each with a name, a colour, its projects and its own dock layout, switched from
 * a bar on top of the page (plans/work/views-and-projects.md, VP1–VP8). Off by default (VP2): with it off, or on with
 * views turned off, the shell and `docklayout.get`/`set` are exactly today's.
 *
 * The views switch is per installation for now; a per-device override (VP3) is a later step.
 */
export const viewsBuiltin = {
  id: 'views',
  description:
    'Views: several workspaces side by side, each with a name, a colour, its projects and its own panel layout, switched from a bar on top of the page.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'Views', capabilities: { operations: ['views.*'], permissions: [] } },
  load: async () => {
    const { viewsPlugin } = await import('./plugin.ts')
    return [viewsPlugin()]
  },
}
