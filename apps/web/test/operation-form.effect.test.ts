import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { ComboField, ComboFieldEvents } from '@notrecode/web-plugin/combo-field'
import { OperationFormEvents } from '@notrecode/web-plugin/operation-form'
import { Effect } from 'effect'
import { LoadTool, OperationForm, OperationFormMessage, ReadPicks } from '../src/web/views/operation-form-component.ts'
import { loadPaletteTools, type PaletteTool } from '../src/web/views/palette-tools.ts'

/**
 * The palette's operation form for a plugin's view (`views/operation-form-component.ts`, the Policies tester): the
 * fields come from the operation's input Schema as the palette's `>` form derives them, and every edit tells the view the
 * input it stands for — a number typed as a word is named, never sent as text.
 */

const shellRun: PaletteTool = {
  operation: 'shell.run',
  kind: 'mutation',
  description: 'Run a shell command.',
  readOnly: false,
  destructive: false,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line.' },
      timeout: { type: 'number', description: 'Seconds before it stops.' },
    },
    required: ['command'],
  },
  outputSchema: { type: 'object' },
}

const accountsQuota: PaletteTool = {
  operation: 'accounts.quota',
  kind: 'query',
  description: 'Read an account’s quota.',
  readOnly: true,
  destructive: false,
  inputSchema: { type: 'object', properties: { account: { type: 'string', description: 'The account id.' } }, required: ['account'] },
  outputSchema: { type: 'object' },
  complete: {
    account: {
      list: 'accounts.list',
      value: 'account.id',
      label: 'account.displayName',
      mark: { kind: 'account.kind', provider: 'account.provider' },
    },
  },
}

describe('Operation form', () => {
  it.effect('draws one field per input property and tells its view the input after every edit', () =>
    Effect.gen(function* () {
      yield* loadPaletteTools
      const s = yield* HtmlScene.make(OperationForm, { operation: 'shell.run' })
      s.expectExact(LoadTool.make({ operation: 'shell.run' }))
        .resolve(LoadTool, OperationFormMessage.Loaded({ tool: shellRun }))
        .emitted(OperationFormEvents.Changed({ input: {}, error: '' }))
        .expect(Locator.attr('data-tool-field'))
        .toHaveCount(2)
        .type(Locator.attr('id', 'operation-form-shell-run--command'), 'git push --force')
        .emitted(OperationFormEvents.Changed({ input: { command: 'git push --force' }, error: '' }))
        .type(Locator.attr('id', 'operation-form-shell-run--timeout'), 'soon')
        // While a field cannot be read the view gets why, and holds its call back.
        .emitted(OperationFormEvents.Changed({ input: {}, error: 'Timeout needs a number.' }))
    }),
  )

  it.effect('an operation the installation does not have says so with the command that lists them', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OperationForm, { operation: 'secret.op' })
      s.resolve(LoadTool, OperationFormMessage.Failed({ message: 'secret.op is not an operation of this installation: run `notre ops list` to see them.' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText(/notre ops list/)
    }),
  )
  // Owner 2026-12-18: the Policies tester's Account field was a bare text box; it is a searchable list of every account,
  // each with its provider's mark.
  it.effect('an account field is the searchable account list, and a pick sets the input', () =>
    Effect.gen(function* () {
      yield* loadPaletteTools
      const s = yield* HtmlScene.make(OperationForm, { operation: 'accounts.quota' })
      s.resolve(LoadTool, OperationFormMessage.Loaded({ tool: accountsQuota }))
        .emitted(OperationFormEvents.Changed({ input: {}, error: '' }))
        .resolve(
          ReadPicks,
          OperationFormMessage.PicksRead({
            field: 'account',
            options: [
              { value: 'claude-work', label: 'Work', mark: { kind: 'claude' } },
              { value: 'ds-api', label: 'DeepSeek API', mark: { kind: 'api', provider: 'deepseek' } },
            ],
          }),
        )
        .childEmit(ComboField, 'operation-form-accounts-quota--account', ComboFieldEvents.Changed({ value: 'ds-api' }))
        .emitted(OperationFormEvents.Changed({ input: { account: 'ds-api' }, error: '' }))
    }),
  )
})
