import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/** The page event `page.notret3stash.stash` sends: the composer item of the named panel hears it and acts only there. */
export const stashEvent = 'notre:notret3stash.stash'

/**
 * The prompt stash's listener inside the composer card (`thread.composer.lead`, drawn on a new thread too). It draws
 * nothing: it hears the stash page event, reads the panel's composer draft and attachments, calls `composerStash.push`
 * or `composerStash.take`, and clears or fills the message box through `page.composer.restore`. Never sends.
 */
export const stashBinder = {
  _tag: 'SlotItem',
  plugin: 'notret3-stash',
  slot: 'thread.composer.lead',
  id: 'notret3-stash.binder',
  rank: 50,
  title: 'Prompt stash',
  source: { _tag: 'Island', module: '@notrecode/notret3-stash/ui/stash' },
} satisfies UiContribution

/**
 * `page.notret3stash.stash`: the typed command the t3code keymap binds `mod+s` to. It sends a page event to the
 * focused panel's composer item, which stashes a non-empty draft or restores the newest stashed one in an empty box.
 */
export const stashCommand = {
  _tag: 'PageCommand',
  plugin: 'notret3-stash',
  id: 'page.notret3stash.stash',
  title: 'Stash the draft or restore the newest stashed draft',
  description:
    "Stashes the focused message box's draft and attachments as the newest saved draft and clears the box, or puts the newest stashed draft back when the box is empty. Never sends and starts no run.",
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human',
  run: { _tag: 'PageEvent', event: stashEvent, input: { panel: '{panel}' } },
  palette: [
    {
      label: 'Stash the draft or restore the newest stashed draft',
      keywords: 'stash draft save later restore recall prompt composer',
      input: {},
      icon: 'archive',
    },
  ],
} satisfies UiContribution
