import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * The Permissions screen (`/approvals`, Codex's former name for its `/permissions` picker; NOTREcode's `/permissions`
 * shows the mode in effect and the deny policies): the named permission presets from `approvals.listPresets`, which
 * pairs Codex's two axes (`sandboxMode` and `approvalPolicy`) with the NOTREcode approval mode each preset applies.
 * Enter switches the open thread to the picked preset through `approvals.setPreset`.
 *
 * A preset is data: its label, description and axes read as the row's own words, and the active one is marked `●`.
 * Applying one is a person's decision (`human: true`) and the operation is person-only too, so a paired agent cannot
 * press it on the person's behalf.
 */

const Preset = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  mode: Schema.String,
  sandboxMode: Schema.String,
  approvalPolicy: Schema.String,
})

const Scope = Schema.Struct({
  project: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(Schema.String),
})

const Listed = Schema.Struct({
  presets: Schema.Array(Preset),
  active: Schema.NullOr(Schema.String),
  mode: Schema.String,
  source: Schema.String,
  scope: Scope,
})

const RowKey = Schema.Struct({
  preset: Schema.String,
  thread: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
})

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const listed = ScreenSpecs.decode(Listed, output)
  return listed.presets.map(preset => ({
    key: preset.id,
    label: `${preset.id === listed.active ? '●' : '○'} ${preset.label}`,
    detail: `${preset.description} · sandbox ${preset.sandboxMode} · approval ${preset.approvalPolicy} · mode ${preset.mode}`,
    section: 'presets',
    data: {
      preset: preset.id,
      thread: listed.scope.thread ?? null,
      project: listed.scope.project ?? null,
    },
  }))
}

/** The thread or project the presets were read for: what the switch acts on. */
const permissionsScreen: ScreenSpec = {
  id: 'permissions',
  title: 'Permissions',
  slash: 'approvals',
  load: {
    operation: 'approvals.listPresets',
    input: context => (context.thread === null ? {} : { thread: context.thread }),
  },
  empty: 'no permission presets configured: set approvals.presets',
  rows,
  actions: [
    {
      key: 'return',
      label: 'Use preset',
      operation: 'approvals.setPreset',
      input: row => {
        const picked = keyOf(row)
        if (picked.thread === null && picked.project === null) throw new Error('open a thread first: permission presets apply to a thread or its project')
        return {
          preset: picked.preset,
          ...(picked.thread === null ? {} : { thread: picked.thread }),
          ...(picked.project === null ? {} : { project: picked.project }),
        }
      },
      confirm: false,
      human: true,
      after: 'reload',
    },
  ],
}

export default permissionsScreen
