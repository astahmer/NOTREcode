import { Option, Schema } from 'effect'
import { LayoutDocument } from './document.ts'

/**
 * A named layout preset as data, as `web.layoutPresets` carries them: the id a setting selects, the name a reader sees
 * and the layout document a browser profile with no saved layout starts on (and Restore default layout returns to).
 */
export const LayoutPreset = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u)).annotate({
    title: 'Id',
    description: 'The stable id a setting selects in `web.layoutPreset`.',
  }),
  name: Schema.NonEmptyString.annotate({ title: 'Name', description: 'What a person reads.' }),
  document: LayoutDocument.annotate({ title: 'Document', description: 'The layout document, the shape `docklayout.get` and the presets hold.' }),
})
export type LayoutPreset = typeof LayoutPreset.Type

/** The document of the layout preset `id` names (the last match, so a later declaration replaces an earlier one), or `null` when no preset has that id. */
export const layoutPresetDocument = (presets: ReadonlyArray<LayoutPreset>, id: string | undefined): LayoutDocument | null => {
  if (id === undefined) return null
  for (let index = presets.length - 1; index >= 0; index -= 1) {
    const preset = presets[index]
    if (preset?.id === id) return preset.document
  }
  return null
}

const decodePresetsOption = Schema.decodeUnknownOption(Schema.Array(LayoutPreset))

/** The layout presets a setting declares, dropping a value that does not decode. */
export const decodeLayoutPresets = (value: unknown): ReadonlyArray<LayoutPreset> => Option.getOrElse(decodePresetsOption(value ?? []), () => [])

/**
 * The first built-in layout preset, available without declaring it in `web.layoutPresets`: a project/thread sidebar on
 * the left, the review, files and browser panels docked on the right, and a terminal drawer at the bottom. As in t3code,
 * the right panel and the terminal drawer start closed until their toggle opens them, and neither side draws a rail nor
 * the main column a tab strip.
 */
export const t3codeLayoutPreset: LayoutPreset = {
  id: 't3code',
  name: 'Default',
  document: {
    version: 2,
    layout: {
      root: { _tag: 'Leaf', group: 'g1' },
      groups: {
        g1: { id: 'g1', panels: ['p1'], active: 'p1' },
        g2: { id: 'g2', panels: ['p2'], active: 'p2' },
        g3: { id: 'g3', panels: ['p3', 'p4', 'p5'], active: 'p3' },
        g4: { id: 'g4', panels: ['p6'], active: 'p6' },
      },
      panels: {
        p1: { id: 'p1', kind: 'thread', params: { threadId: '' } },
        p2: { id: 'p2', kind: 'threads', params: {} },
        p3: { id: 'p3', kind: 'review', params: {} },
        p4: { id: 'p4', kind: 'files', params: {} },
        p5: { id: 'p5', kind: 'agent-browser', params: {} },
        p6: { id: 'p6', kind: 'terminal', params: {} },
      },
      floating: [],
      active: 'g1',
      maximized: null,
      docks: {
        left: { group: 'g2', collapsed: false, width: 280, rail: false },
        right: { group: 'g3', collapsed: true, width: 420, rail: false },
      },
      bottom: { group: 'g4', collapsed: true, height: 260 },
      tabs: false,
      seq: 7,
    },
    states: {},
  },
}

/** The layout presets the shell knows without a setting: the first is `t3code`. */
export const builtinLayoutPresets: ReadonlyArray<LayoutPreset> = [t3codeLayoutPreset]
