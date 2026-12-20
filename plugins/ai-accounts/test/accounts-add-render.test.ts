import { assert, describe, it } from '@effect/vitest'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { entries } from '../src/exposures.ts'

/**
 * `notre accounts add` answers with the account it stored, and it did print that object as JSON. The exposure's `render`
 * is what the generated command, the TUI and the web palette all show instead: one line naming the account, then the
 * step its live status calls for (`next`): the login while the profile is signed out, the models once it answers.
 */

/** The row, now that wave 6c put it beside the accounts operations. */
const entry = entries.find(exposure => exposure._tag === 'Tool' && exposure.operation === 'accounts.add')

/** A `vibe` account on the worker `wsl-box`, shaped as `accounts.add` answers (`AddedAccount`). */
const account = {
  id: 'vibe-1',
  kind: 'vibe',
  displayName: 'Vibe on wsl-box',
  host: 'wsl-box',
  profileDir: '/home/wsl-box/.vibe',
  secret: null,
  provider: null,
  enabled: true,
  priority: 0,
  labels: [],
  allowExtraUsage: false,
  createdAt: 1_764_547_200_000,
}

/** What `accounts.add` answers: the account, whether it turned the runtimes on, and the next step. */
type Added = typeof account & { readonly runtimesEnabled: boolean; readonly next: string }

/** The lines a spec renders, stdout and `! ` status kept apart as a terminal shows them. */
const linesOf = (spec: RenderSpec, output: Added) => (renderOutput({ spec, output })?.lines ?? []).map(line => `${line.status ? '! ' : ''}${line.text}`)

describe('accounts.add tells a person what it added and what to run next', () => {
  it('the exposure renders the account and its next step, not the Account object', () => {
    assert.isDefined(entry, 'the ai-accounts exposures must classify accounts.add')
    if (entry?._tag !== 'Tool') return
    assert.isDefined(entry.render, 'accounts.add declares a render; without it the command prints the Account as JSON')
    if (entry.render === undefined) return
    const signedOut = { ...account, runtimesEnabled: false, next: 'notre accounts login vibe-1' }
    assert.deepStrictEqual(linesOf(entry.render, signedOut), ['added vibe-1\tvibe\twsl-box', 'next: notre accounts login vibe-1'])
    // QA 2026-12-12 #1: a signed-in profile added by hand turned its runtime on and was still told to log in.
    const signedIn = { ...account, runtimesEnabled: true, next: 'notre models list' }
    assert.deepStrictEqual(linesOf(entry.render, signedIn), ['added vibe-1\tvibe\twsl-box', 'agent runtimes turned on', 'next: notre models list'])
  })
})
