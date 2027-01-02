import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { webChordOfTypedKey } from '@notrecode/runtime-contracts/key-press'
import {
  builtinKeymapPresets,
  decodeKeymapActive,
  decodeKeymapBindings,
  decodeKeymapPresets,
  KeymapBinding,
  keymapRebind,
  keymapReset,
  type KeymapRow,
  keymapRows,
  keymapUnassign,
  presetById,
  webKeyChordProblem,
} from '@notrecode/runtime-contracts/keymap'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Ui } from '@notrecode/web-plugin/parts'
import { readSettings } from '@notrecode/web-plugin/setting-reads'
import { searchField } from '@notrecode/web-plugin/search-field'
import { ShortcutKeys } from '@notrecode/web-plugin/shortcut-keys'
import { Effect, Schema } from 'effect'

/**
 * Settings › Keybindings, the config plugin's `SettingsSection`: every action of the active keymap preset with its keys,
 * a Default or Custom mark, the other actions that answer the same key, and per row Record (press the new chord), Unassign
 * and Reset to default (VS Code's Keyboard Shortcuts editor and t3code's Keybindings settings). Every change writes the
 * person's own bindings, `web.keymapBindings`, which the shell follows live; the preset itself is never edited.
 */

const settingKeys = ['web.keymapPresets', 'web.keymapActive', 'web.keymapBindings'] as const

export const KeybindingsMessage = UiSchema.TaggedEnum({
  Loaded: { preset: Schema.Array(KeymapBinding), presetName: Schema.String, overrides: Schema.Array(KeymapBinding) },
  Saved: {},
  Failed: { message: Schema.String },
  TypedQuery: { value: Schema.String },
  ClickedRecord: { row: Schema.String },
  /** A key pressed while a row records, read from the key it typed: the modifiers alone never arrive. */
  Pressed: { key: Schema.String, shift: Schema.Boolean, ctrl: Schema.Boolean, alt: Schema.Boolean, meta: Schema.Boolean },
  CancelledRecord: {},
  ClickedUnassign: { row: Schema.String },
  ClickedReset: { row: Schema.String },
  ClickedResetAll: {},
})

/** The three keymap settings, read once: the active preset's bindings (none without one) and the person's own. */
export class LoadKeymap extends Command.Service<LoadKeymap>()('config-keybindings/Load', {
  args: {},
  success: KeybindingsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readSettings(settingKeys).pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(([presets, active, overrides]) => {
            const preset = presetById([...builtinKeymapPresets, ...decodeKeymapPresets(presets)], decodeKeymapActive(active).web)

            return KeybindingsMessage.Loaded({
              preset: preset?.bindings ?? [],
              presetName: preset?.name ?? '',
              overrides: decodeKeymapBindings(overrides),
            })
          }),
          Effect.catch(error => Effect.succeed(KeybindingsMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** `config.set web.keymapBindings`: the person's whole list, as the row actions computed it. */
export class SaveBindings extends Command.Service<SaveBindings>()('config-keybindings/Save', {
  args: { bindings: Schema.Array(KeymapBinding) },
  success: KeybindingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ bindings }: { readonly bindings: ReadonlyArray<KeymapBinding> }) =>
        client.invokeById('config.set', { key: 'web.keymapBindings', value: bindings }).pipe(
          Effect.as(KeybindingsMessage.Saved()),
          Effect.catch(error => Effect.succeed(KeybindingsMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const KeybindingsModel = Schema.Struct({
  preset: Schema.Array(KeymapBinding),
  presetName: Schema.String,
  overrides: Schema.Array(KeymapBinding),
  query: Schema.String,
  recording: Schema.String,
  loaded: Schema.Boolean,
  error: Schema.String,
  notice: Schema.String,
})
type KeybindingsModel = typeof KeybindingsModel.Type

const KeybindingsDef = Html.component({ name: 'ConfigKeybindings', model: KeybindingsModel, message: KeybindingsMessage, events: IslandEvents })

const styles = {
  search: css.class({ width: '100%', flex: 'none' }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1.5,
    rowGap: 0.5,
    paddingBlock: 0.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  title: css.class({ fontSize: 'sm', color: 'fg' }),
  facts: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, fontSize: 'xs', color: 'fg-muted' }),
  conflict: css.class({ color: 'warning' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 0.5 }),
  recording: css.class({ '&[data-recording="true"]': { borderColor: 'accent', color: 'accent-ink', backgroundColor: 'accent-subtle' } }),
  unassigned: css.class({ fontStyle: 'italic' }),
}

const modifierKeys = new Set(['Shift', 'Control', 'Alt', 'Meta', 'OS', 'CapsLock', 'Fn'])

/** A chord as the reader's keyboard prints it: ⌘ ⌥ ⇧ on a Mac, Ctrl Alt Shift elsewhere, one cap per key. */
const capsOf = (chord: string, apple: boolean): ReadonlyArray<string> =>
  chord.split('+').map(part => {
    const word = part.toLowerCase()
    if (word === 'mod') return apple ? '⌘' : 'Ctrl'
    if (word === 'alt') return apple ? '⌥' : 'Alt'
    if (word === 'shift') return apple ? '⇧' : 'Shift'

    return part.length === 1 ? part.toUpperCase() : part
  })

/** The group a row reads under: its title's word before the colon ("Composer: Stash" is under Composer). */
const groupOf = (row: KeymapRow): string => (row.title.includes(':') ? row.title.slice(0, row.title.indexOf(':')).trim() : 'Other')

const rowsOf = (model: KeybindingsModel) => keymapRows({ preset: model.preset, overrides: model.overrides })

const matches = (row: KeymapRow, query: string): boolean => {
  const words = query.trim().toLowerCase()

  return words === '' || `${row.title} ${row.command} ${row.keys.join(' ')}`.toLowerCase().includes(words)
}

/** The row's next `web.keymapBindings`, shown at once and saved behind it (the shell follows the setting live). */
const shown = (overrides: ReadonlyArray<KeymapBinding>, notice: string) => ({ overrides, recording: '', error: '', notice })

const capsView = KeybindingsDef.fragment((h, keys: ReadonlyArray<string>) =>
  keys.map(key =>
    h.span
      .attr('data-keys', key)
      .class(Ui.kbdRow)
      .children(...capsOf(key, ShortcutKeys.apple()).map(cap => h.kbd.class(Ui.kbdKey).children(cap))),
  ),
)

const rowView = KeybindingsDef.fragment((h, model: KeybindingsModel, row: KeymapRow) => {
  const recording = model.recording === row.id
  const record = Button(h, {
    props: { type: 'button' },
    onPress: recording ? KeybindingsMessage.CancelledRecord() : KeybindingsMessage.ClickedRecord({ row: row.id }),
  })
    .attr('data-keybinding-action', 'record')
    .attr('data-recording', String(recording))
    .attr('aria-label', recording ? `Press the new keys for ${row.title}, Escape to cancel` : `Record new keys for ${row.title}`)
    .class(classes(buttonClasses.ghostSm, styles.recording))
    .children(recording ? 'Press keys…' : 'Record')
  const recordingKeys = recording
    ? record.on(
        'keydown',
        ({ key, shift, ctrl, alt, meta, composing }) =>
          composing || modifierKeys.has(key)
            ? undefined
            : key === 'Escape'
              ? KeybindingsMessage.CancelledRecord()
              : KeybindingsMessage.Pressed({ key, shift, ctrl, alt, meta }),
        { preventDefault: true },
      )
    : record

  return h.li
    .key(row.id)
    .attr('data-keybinding', row.id)
    .attr('data-keybinding-command', row.command)
    .attr('data-keybinding-source', row.source)
    .class(styles.row)
    .children(
      h.div.class(styles.main).children(
        h.span.class(styles.title).children(row.title),
        h.span.class(styles.facts).children(
          row.keys.length === 0 ? h.span.class(styles.unassigned).attr('data-keybinding-unassigned', '').children('Unassigned') : capsView(h, row.keys),
          h.span.attr('data-keybinding-badge', row.source).children(row.source),
          row.when === undefined ? [] : h.span.attr('data-keybinding-when', '').children(`when ${row.when}`),
          row.conflicts.length === 0
            ? []
            : h.span
                .class(styles.conflict)
                .attr('data-keybinding-conflict', '')
                .children(`Also bound: ${row.conflicts.join(', ')}`),
        ),
      ),
      h.div.class(styles.actions).children(
        recordingKeys,
        row.keys.length === 0
          ? []
          : Button(h, { props: { type: 'button' }, onPress: KeybindingsMessage.ClickedUnassign({ row: row.id }) })
              .attr('data-keybinding-action', 'unassign')
              .attr('aria-label', `Unassign ${row.title}`)
              .class(buttonClasses.ghostSm)
              .children('Unassign'),
        row.source === 'Default'
          ? []
          : Button(h, { props: { type: 'button' }, onPress: KeybindingsMessage.ClickedReset({ row: row.id }) })
              .attr('data-keybinding-action', 'reset')
              .attr('aria-label', `Reset ${row.title} to default`)
              .class(buttonClasses.ghostSm)
              .children('Reset to default'),
      ),
    )
})

const rowById = (model: KeybindingsModel, id: string) => rowsOf(model).find(row => row.id === id)

export const ConfigKeybindingsNoDeps = KeybindingsDef.make({
  init: $ => $.set({ preset: [], presetName: '', overrides: [], query: '', recording: '', loaded: false, error: '', notice: '' }).run(LoadKeymap.make({})),
  update: {
    Loaded: ($, { preset, presetName, overrides }) => $.evolve({ preset, presetName, overrides, loaded: true, error: '' }),
    Saved: $ => $,
    Failed: ($, { message }) => $.evolve({ loaded: true, error: message, notice: '' }).run(LoadKeymap.make({})),
    TypedQuery: ($, { value }) => $.evolve({ query: value }),
    ClickedRecord: ($, { row }) => $.evolve({ recording: row, error: '', notice: '' }),
    CancelledRecord: $ => $.evolve({ recording: '' }),
    Pressed: ($, press) => {
      const row = rowById($.model, $.model.recording)
      const chord = webChordOfTypedKey(press)
      if (row === undefined) return $.evolve({ recording: '' })
      const problem = chord === undefined ? 'That key cannot be bound here. Try a chord with Ctrl, ⌘ or Alt.' : webKeyChordProblem(chord, row.when)
      if (chord === undefined || problem !== undefined) return $.evolve({ error: `${row.title}: ${problem ?? ''}` })

      const next = keymapRebind($.model.overrides, row, chord)

      return $.evolve(shown(next, `${row.title} is now ${capsOf(chord, ShortcutKeys.apple()).join(' ')}.`)).run(SaveBindings.make({ bindings: next }))
    },
    ClickedUnassign: ($, { row: id }) => {
      const row = rowById($.model, id)

      if (row === undefined) return $
      const next = keymapUnassign($.model.overrides, row)

      return $.evolve(shown(next, `${row.title} has no key now.`)).run(SaveBindings.make({ bindings: next }))
    },
    ClickedReset: ($, { row: id }) => {
      const row = rowById($.model, id)

      if (row === undefined) return $
      const next = keymapReset($.model.overrides, row)

      return $.evolve(shown(next, `${row.title} is back to its default keys.`)).run(SaveBindings.make({ bindings: next }))
    },
    ClickedResetAll: $ => $.evolve(shown([], 'Every key is back to its default.')).run(SaveBindings.make({ bindings: [] })),
  },
  view: (h, model) => {
    const rows = rowsOf(model).filter(row => matches(row, model.query))
    const groups = rows.reduce<Array<{ readonly name: string; readonly rows: Array<KeymapRow> }>>((all, row) => {
      const name = groupOf(row)
      const group = all.find(each => each.name === name)
      if (group === undefined) all.push({ name, rows: [row] })
      else group.rows.push(row)

      return all
    }, [])

    return h.section
      .attr('id', 'keybindings')
      .attr('aria-label', 'Keybindings')
      .class(classes(settingsPanel, phoneTargets))
      .children(
        h.p
          .attr('id', 'keybindings-preset')
          .class(settingsNote)
          .children(
            model.presetName === ''
              ? 'No keymap preset is active: the keys below are your own. Choose a preset with a pack, or record a key for any action you add.'
              : `Keys of the ${model.presetName} keymap. A key you record is yours and wins over the preset.`,
          ),
        h.input
          .attr('id', 'keybindings-search')
          .attr('type', 'search')
          .attr('aria-label', 'Search keybindings')
          .attr('placeholder', 'Search keybindings')
          .class(classes(searchField, styles.search))
          .value(model.query)
          .on('input', ({ value }) => KeybindingsMessage.TypedQuery({ value })),
        model.error === '' ? [] : h.p.attrs({ id: 'keybindings-error', role: 'alert' }).class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'keybindings-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        !model.loaded
          ? []
          : rows.length === 0
            ? h.p
                .attr('data-keybindings-empty', '')
                .class(settingsNote)
                .children(model.query.trim() === '' ? 'No action has a key yet.' : 'No keybinding matches.')
            : groups.map(group =>
                h.div
                  .key(group.name)
                  .attr('data-keybinding-group', group.name)
                  .class(styles.group)
                  .children(
                    h.h3.class(Ui.sectionTitle).children(group.name),
                    h.ul.class(styles.list).children(...group.rows.map(row => rowView(h, model, row))),
                  ),
              ),
        model.overrides.length === 0
          ? []
          : Button(h, { props: { type: 'button' }, onPress: KeybindingsMessage.ClickedResetAll() })
              .attr('id', 'keybindings-reset-all')
              .class(buttonClasses.ghostSm)
              .children('Reset all to default'),
      )
  },
})

/** What the section tells the shell: nothing, an island's one event is its panels' (`effect-ui/island.ts`). */
export const ConfigKeybindingsEvents = IslandEvents

export const ConfigKeybindings = ConfigKeybindingsNoDeps.pipe(Component.provide([LoadKeymap.layer, SaveBindings.layer]))

export default { component: ConfigKeybindings, events: ConfigKeybindingsEvents } satisfies IslandModule
