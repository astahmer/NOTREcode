import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { inspectHide, operations, uiProvenance } from './contracts.ts'
import { inspectExposures } from './exposures.ts'
import { hideItem, regionProvenance } from './provenance.ts'
import { inspectEntries } from './ui-metadata.ts'

/**
 * Inspect: "Why is this here?" for any item of the page. Borrowed from the browser devtools' element picker, Figma's
 * layer selection and VS Code's "Inspect Editor Tokens and Scopes", applied to plugins: the answer is the contributing
 * plugin, the contribution that put the item in its slot and the config layers that decided it.
 */
export const inspectPlugin = () =>
  definePlugin({
    id: 'inspect',
    version: '0.1.0',
    operations,
    setup: Effect.succeed([
      contribute(uiProvenance).impl({ name: 'inspect', strength: 'default', run: regionProvenance }),
      contribute(inspectHide).impl({ name: 'inspect', strength: 'default', run: hideItem }),
      contributeUi({ plugin: 'inspect', entries: inspectEntries }),
      whenLoaded(exposeTools({ name: 'inspect', entries: inspectExposures })),
    ]),
  })
