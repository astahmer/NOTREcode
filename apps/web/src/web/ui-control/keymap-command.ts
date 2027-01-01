import { keymapEntryFor, keymapInput, type KeymapBinding } from '@notrecode/runtime-contracts/keymap'
import type { Schema } from 'effect'

/**
 * The page command an active keymap binding binds `keys` to, with its `{threadId}` input filled: the shell resolves a
 * key press through this before its own bindings, so a bound key and a click reach the same typed command.
 */
export const keymapCommandOf = (options: {
  readonly keys: string
  readonly keymap: ReadonlyArray<KeymapBinding>
  readonly threadId: string
  readonly context?: Readonly<Record<string, boolean>> | undefined
}): { readonly id: string; readonly input: Schema.Json } | undefined => {
  const entry = keymapEntryFor(options.keymap, options.keys, options.context ?? {})
  return entry === undefined ? undefined : { id: entry.command, input: keymapInput(entry.input, options.threadId) }
}
