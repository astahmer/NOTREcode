// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { Refusal } from '../src/refusal.ts'

/** A refusal's next step draws its command as code, copies that exact command, and leaves no raw backticks. */

const Message = UiSchema.TaggedEnum({})

const sample = (refusal: { readonly message: string; readonly hint: string }) =>
  Html.component({ name: 'RefusalSample', model: Schema.Null, message: Message }).make({
    init: () => null,
    update: {},
    view: h => Refusal.view(h, refusal),
  })

const configCommand = ['notre', 'config', 'set', 'workspace.pullRequests.github.secret', 'secret:GITHUB'].join(' ')
const enableThreads = ['notre', 'plugins', 'enable', 'threads'].join(' ')
const configHint = `Enable it with \`${configCommand}\` (the alias, never the token itself), then retry.`

describe('a refusal', () => {
  it.effect('draws a backticked command as code and copies that exact command, never the prose around it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(
        sample({
          message: 'Pull requests need a GitHub token: this installation configures no forge token reference.',
          hint: configHint,
        }),
        {},
      )
      s.expect(Locator.attr('data-refusal')).toExist()
      s.expect(Locator.attr('data-refusal-message')).toHaveText('Pull requests need a GitHub token: this installation configures no forge token reference.')
      s.expect(Locator.inside(Locator.attr('data-refusal-hint'), Locator.tag('code'))).toHaveText(configCommand)
      assert.notInclude(Locator.textOf(s.get(Locator.attr('data-refusal-hint'))), '`')
      s.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', configCommand)
    }),
  )

  it.effect('copies the shell command when an earlier backticked term is not one, and offers no copy when none is named', () =>
    Effect.gen(function* () {
      const withTerm = yield* HtmlScene.make(
        sample({
          message: 'The known projects could not be read to search their pull requests.',
          hint: `Pass \`roots\` with the repositories to search, or enable the threads plugin (\`${enableThreads}\`), then retry.`,
        }),
        {},
      )
      withTerm.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', enableThreads)

      const noCommand = yield* HtmlScene.make(sample({ message: 'The read failed.', hint: 'Retry when the source answers.' }), {})
      noCommand.expect(Locator.attr('data-copy-command')).toBeAbsent()
      noCommand.expect(Locator.attr('data-refusal-hint')).toHaveText('Retry when the source answers.')
    }),
  )
})
