import type { Schema } from 'effect'
import { QuickActionBinding } from '../views/quick-action-binding.ts'
import { canonicalQuickAction, quickActionIds, quickActionItems, type QuickAction, type QuickActionCommand, type QuickActionIcon } from './quick-actions.ts'

/**
 * The actions the Phone quick actions picker offers: the built-in quick actions, then every shell action the palette's
 * Add to quick actions accepts (`QuickActionBinding.actionOf`: no required input field, since a single tap on the corner
 * button runs it with `{}`).
 */

/** One action the picker offers: its id, the label a person reads, and its glyph (an icon or a letter monogram). */
export interface QuickActionChoice {
  readonly id: QuickAction
  readonly label: string
  readonly icon: QuickActionIcon | undefined
  readonly monogram: string
}

/** What a shell action needs to be offered: its name, title and input Schema. */
interface CommandSource {
  readonly name: string
  readonly title: string
  readonly input: Schema.Top
}

/** The built-in quick actions then every bindable shell action, each resolved as the fan resolves it. */
export const quickActionChoices = (actions: ReadonlyArray<CommandSource>): ReadonlyArray<QuickActionChoice> => {
  const commands: ReadonlyArray<QuickActionCommand> = actions
    .filter(action => QuickActionBinding.actionOf(action))
    .map(action => ({ name: action.name, title: action.title }))
  // A command that repeats a built-in (`thread.new` is New thread) is offered once, as the built-in.
  const pageIds = commands.map(command => `page.${command.name}`).filter(id => canonicalQuickAction(id) === id)
  const ids: ReadonlyArray<QuickAction> = [...quickActionIds, ...pageIds]
  return quickActionItems(ids, commands).map(({ id, label, icon, monogram }) => ({ id, label, icon, monogram }))
}
