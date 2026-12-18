// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect, Redacted } from 'effect'
import {
  AddAccountDialogNoDeps,
  AddAccountEvents,
  AddAccountMessage,
  AddKey,
  CopyCommand,
  Discard,
  LoadProviders,
  Prepare,
  Verify,
} from '../src/ui/add-account.ts'

/**
 * DSH's add-account dialog (owner round 12, r12-img11 / r12-img13): the provider grid, then the connect form with its
 * subscription and API-key modes. Each scene drives one press and asserts the operation it asks for; the operations
 * themselves (`accounts.enable { verify }` refusing an account that is not signed in) are proven in `accounts.test.ts`.
 */

const providers = [
  { id: 'anthropic', label: 'Anthropic', models: 3, available: false, keyVariable: 'ANTHROPIC_API_KEY' },
  { id: 'deepseek', label: 'DeepSeek', models: 2, available: false, keyVariable: 'DEEPSEEK_API_KEY' },
  { id: 'offline', label: 'Offline demo', models: 1, available: true, keyVariable: null },
]

const shell = "CLAUDE_CONFIG_DIR='/profiles/claude/claude-1' claude auth login"

const opened = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(AddAccountDialogNoDeps, { scope: 'test' })

    return s.resolve(LoadProviders, AddAccountMessage.LoadedProviders({ providers }))
  })

describe('add-account dialog', () => {
  it.effect('scene: the grid offers every subscription CLI, then the providers only a key reaches, never the offline demo', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-add-step', 'choose'))
        .toHaveText(/Add account.*Choose a provider\./)
        .expect(Locator.attr('data-add-provider', 'codex'))
        .toHaveText('Codex account')
        .expect(Locator.attr('data-add-provider', 'claude'))
        .toHaveText('Claude account')
        .expect(Locator.attr('data-add-provider', 'copilot'))
        .toExist()
        .expect(Locator.attr('data-add-provider', 'deepseek'))
        .toHaveText('DeepSeek account')
        // Anthropic is the Claude card's API-key mode, not a second card; the demo needs no account.
        .expect(Locator.attr('data-add-provider', 'anthropic'))
        .toBeAbsent()
        .expect(Locator.attr('data-add-provider', 'offline'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a subscription prepares a disabled account, copies its sign-in line and verifies it before adding', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-add-provider', 'claude'))
        .expectExact(Prepare.make({ kind: 'claude', name: 'Claude', profileDir: '', replaces: '', intent: '' }))
        .expect(Locator.attr('data-add-step', 'connect'))
        .toHaveText(/Connect Claude.*Added only after verification\./)
        .expect(Locator.attr('data-add-mode', 'subscription'))
        .toHaveAttribute('aria-checked', 'true')
        .resolve(Prepare, AddAccountMessage.Prepared({ account: 'claude-1', shell, profileDir: '' }))
        .click(Locator.attr('data-add-fold', 'command'))
        .expect(Locator.attr('data-add-command', ''))
        .toHaveText(shell)
        .click(Locator.attr('data-add-copy', ''))
        .expectExact(CopyCommand.make({ shell }))
        .resolve(CopyCommand, AddAccountMessage.Copied())
        .click(Locator.attr('data-add-rename', ''))
        .type(Locator.attr('data-add-name-input', ''), 'Claude work')
        .keydown(Locator.attr('data-add-name-input', ''), 'Enter')
        .click(Locator.attr('data-add-verify', ''))
        .expectExact(Verify.make({ account: 'claude-1', name: 'Claude work' }))
        .resolve(Verify, AddAccountMessage.Failed({ message: 'claude-1 is not signed in: run the sign-in command' }))
        .expect(Locator.attr('data-add-error', ''))
        .toHaveText(/not signed in/)
        .click(Locator.attr('data-add-verify', ''))
        .expectExact(Verify.make({ account: 'claude-1', name: 'Claude work' }))
        .resolve(Verify, AddAccountMessage.Verified({ account: 'claude-1' }))
        .emitted(AddAccountEvents.Closed({ added: 'claude-1' }))
    }),
  )

  it.effect('scene: Cancel removes the account it prepared; the API-key mode drops it too', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-add-provider', 'codex'))
        .resolve(Prepare, AddAccountMessage.Prepared({ account: 'codex-1', shell: 'codex login', profileDir: '' }))
        .click(Locator.attr('data-add-mode', 'key'))
        .expectExact(Discard.make({ account: 'codex-1', close: false }))
        .resolve(Discard, AddAccountMessage.Discarded({ close: false }))
        .expect(Locator.attr('data-add-key', ''))
        .toExist()
        .click(Locator.attr('data-add-mode', 'subscription'))
        .resolve(Prepare, AddAccountMessage.Prepared({ account: 'codex-2', shell: 'codex login', profileDir: '' }))
        .click(Locator.attr('data-add-cancel', ''))
        .expectExact(Discard.make({ account: 'codex-2', close: true }))
        .resolve(Discard, AddAccountMessage.Discarded({ close: true }))
        .emitted(AddAccountEvents.Closed({ added: '' }))
    }),
  )

  it.effect('scene: a key-only provider asks for the key, stores it through secrets.set and adds the account once it resolves', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-add-provider', 'deepseek'))
        .expect(Locator.attr('data-add-mode', 'subscription'))
        .toBeAbsent()
        .click(Locator.attr('data-add-verify', ''))
        .expect(Locator.attr('data-add-error', ''))
        .toHaveText('Paste a DeepSeek API key first.')
        .type(Locator.attr('data-add-key', ''), ' sk-test ')
        .click(Locator.attr('data-add-verify', ''))
        .expectExact(AddKey.make({ provider: 'deepseek', name: 'DeepSeek', key: Redacted.make('sk-test'), intent: '' }))
        // The add may have reached the server: pressing again sends the key it was sent with, so it adds at most one account.
        .resolve(AddKey, AddAccountMessage.Failed({ message: 'Disconnected', intent: 'key-1' }))
        .type(Locator.attr('data-add-key', ''), 'sk-test')
        .click(Locator.attr('data-add-verify', ''))
        .expectExact(AddKey.make({ provider: 'deepseek', name: 'DeepSeek', key: Redacted.make('sk-test'), intent: 'key-1' }))
        .resolve(AddKey, AddAccountMessage.Verified({ account: 'api-1' }))
        .emitted(AddAccountEvents.Closed({ added: 'api-1' }))
    }),
  )
})
