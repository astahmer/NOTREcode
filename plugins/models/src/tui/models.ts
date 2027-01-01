import type { TuiFeatureSpec, TuiPickerSource } from '@notrecode/cli-plugin/tui'
import { Effect } from 'effect'
import { modelsList } from '../contracts.ts'

/**
 * The picker's model rows: what the installed providers offer, callable ones first, each with the provider that bills it.
 * The plugin names the row (a model that no account can serve says so), and the shell only draws what it is given.
 */

const rows: TuiPickerSource['rows'] = options =>
  Effect.map(options.connection.invoke(modelsList, {}), models =>
    [...models]
      .sort((left, right) => Number(right.available) - Number(left.available))
      .map(info => ({
        id: info.id,
        label: `model ${info.id}`,
        detail: info.available ? info.provider : `${info.provider} · no account`,
        available: info.available,
        ...(info.description === undefined ? {} : { description: info.description }),
      })),
  )

const pickers: TuiPickerSource = { rows }

/** The `./tui/models` module `notrecode.tui` declares: the TUI loads it the first time the picker opens. */
const modelsFeature: TuiFeatureSpec = {
  id: 'models',
  pickers,
}

export default modelsFeature
