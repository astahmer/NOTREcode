import { Schema } from 'effect'
import type { PaletteTool, ToolForm } from './palette-tools.ts'

/**
 * What the palette reads off one operation before its form code is here: its title and the list a field is picked
 * from. In the palette's own chunk: the page's entry carries none of it.
 */

/** One row a picker offers: the value the field takes, and what a person reads. */
/** What a provider brand is read from (`BrandMarks.of`): an AI account's kind and provider, as a source's paths or a row's texts. */
export const PickMark = Schema.Struct({ kind: Schema.optionalKey(Schema.String), provider: Schema.optionalKey(Schema.String) })

/** One row a picker offers, with its provider brand's fields where its source names them. */
export const PickOption = Schema.Struct({ value: Schema.String, label: Schema.String, mark: Schema.optionalKey(PickMark) })
export type PickOption = typeof PickOption.Type

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** An operation id in words: `threads.rename` → `Threads: Rename`, `threads.setProject` → `Threads: Set Project`. */
const idWords = (id: string): string =>
  id
    .split('.')
    .map(part => capitalize(part.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/[_-]+/gu, ' ')))
    .join(': ')

/** What a person reads for an operation: its exposure's title, else its id in words. */
const toolTitle = (tool: PaletteTool): string => tool.title ?? idWords(tool.operation)

/**
 * The verb of an operation, read off its own id in a person's sentence case (`threads.setProject` → `Set project`, an
 * acronym stays one): a row on its object's actions page reads as what it does, not as the whole sentence its exposure
 * describes it with (council r4: "Set Project" read as a title, not a verb).
 */
const sentence = (text: string): string =>
  text
    .split(' ')
    .map((word, index) =>
      word.length > 1 && word === word.toUpperCase() ? word : index === 0 ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word.toLowerCase(),
    )
    .join(' ')

const operationVerb = (operation: string): string => sentence(idWords(operation.split('.').slice(1).join('.') || operation).replaceAll(': ', ' '))

/** A form not filled in yet, on its first step. */
const formFor = (operation: string): ToolForm => ({ operation, value: {}, drafts: {}, confirmed: false, error: '', step: 0 })

/** The list whose rows a field is picked from: the tool's own completion, or the one a list tool declares for that field (`tools.list`). */
const pickerOf = (tool: PaletteTool, field: string) => tool.complete?.[field]

/** What an empty picker says: `Pick an account`, `Pick a thread`. */
const pickPrompt = (label: string): string => {
  const noun = label.toLowerCase()
  return `Pick ${/^[aeiou]/u.test(noun) ? 'an' : 'a'} ${noun}`
}

/** What the palette reads off one operation before its form code is here: its title and its pickers. */
export class ToolCatalog {
  static readonly title = toolTitle
  static readonly verb = operationVerb
  static readonly formFor = formFor
  static readonly pickerOf = pickerOf
  static readonly pickPrompt = pickPrompt
}
