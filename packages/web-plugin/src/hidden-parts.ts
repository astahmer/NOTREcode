import { PagePart } from '@notrecode/runtime-contracts/page-parts'
import { rootNames } from './root-names.ts'

/**
 * The fixed parts of the page a setting leaves out (`web.hiddenParts`): `data-hidden-parts` on the root names them, and
 * one rule per part (`hidden-parts-css.ts`) hides it.
 */
export const HiddenParts = rootNames({
  name: PagePart,
  attribute: 'data-hidden-parts',
  styleId: 'notre-hidden-parts',
  storeKey: 'notrecode.hiddenParts',
  css: () => import('./hidden-parts-css.ts').then(module => module.hiddenPartsCss),
})
