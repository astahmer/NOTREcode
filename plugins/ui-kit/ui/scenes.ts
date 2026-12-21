import { kitEntries } from '@notrecode/web-plugin/kit-entries'
import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { KitCatalogs } from '../src/catalog.ts'
import type { KitCatalog } from '../src/contracts.ts'
import { kitThemes, tokenGroups } from '../src/tokens.ts'

/**
 * The UI kit panel's scenes (`plugins/ui-kit/src/ui/kit.ts`): a kit with nothing declared, the read in flight, a read
 * that failed (the plugin is off), and the real kit — every declared component and every preset token, so the capture
 * shows what the kit is today — on its overview, with Button open, with the colors open, and Panel parts on a phone. The live
 * examples come from the bundled kit sources, as in the page; `apps/web/sandbox/islands.ts` opens the item each scene names.
 */

const catalog: KitCatalog = {
  components: kitEntries
    .map(entry => KitCatalogs.componentOf(entry, '@notrecode/web-plugin/kit-entries'))
    .sort((a, b) => a.group.localeCompare(b.group) || a.title.localeCompare(b.title)),
  tokens: tokenGroups(),
  themes: kitThemes,
  failures: [],
}

/**
 * The catalog a scene answers with, keeping in full only the component it opens: the others keep what the sidebar and
 * the overview draw (title, group, example count), and the tokens only what the scene paints or shows, so the committed
 * scene index stays small.
 */
const opening = (open: string | null, tokens: 'paints' | 'names' = 'names'): KitCatalog => ({
  ...catalog,
  tokens: catalog.tokens.map(group =>
    tokens === 'paints' && group.tokens.some(token => token.paints.length > 0)
      ? group
      : { ...group, tokens: group.tokens.map(token => ({ name: token.name, variable: token.variable, value: '', paints: [] })) },
  ),
  components: catalog.components.map(component =>
    component.id === open
      ? component
      : { ...component, description: '', usage: '', props: [], keywords: [], examples: component.examples.map(example => ({ ...example, code: '' })) },
  ),
})

const answered = (output: KitCatalog) => [{ operation: 'kit.catalog', reply: { ok: true as const, output } }]

export default defineScenes({
  plugin: 'ui-kit',
  scenes: [
    {
      id: 'ui-kit-empty',
      label: 'No component declared and no token',
      state: 'empty',
      viewport: 'desktop',
      fixtures: answered({ components: [], tokens: [], themes: kitThemes, failures: [] }),
    },
    { id: 'ui-kit-loading', label: 'Reading the kit', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'ui-kit-error',
      label: 'The kit is off, and the panel says how to turn it on',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'kit.catalog', reply: { ok: false, error: 'the ui-kit plugin is off' } }],
    },
    {
      id: 'ui-kit-populated',
      label: 'The overview: every token group and component',
      state: 'populated',
      viewport: 'desktop',
      fixtures: answered(opening(null)),
    },
    {
      id: 'ui-kit-populated-button',
      label: 'Button in its variants, sizes and states, with its code open',
      state: 'populated',
      viewport: 'desktop',
      fixtures: answered(opening('button')),
    },
    {
      id: 'ui-kit-populated-colors',
      label: 'The semantic colors, light and dark side by side',
      state: 'populated',
      viewport: 'desktop',
      fixtures: answered(opening(null, 'paints')),
    },
    {
      id: 'ui-kit-phone',
      label: 'Panel parts on a phone, with the way back to the list',
      state: 'phone',
      viewport: 'phone',
      fixtures: answered(opening('panel')),
    },
  ],
})
