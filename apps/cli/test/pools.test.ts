import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

/** The scripted provider answers every call once, reporting 12 tokens in and 3 out. */
const script = JSON.stringify([{ text: ['Pooled answer.'], usage: { inputTokens: 12, outputTokens: 3 } }])

const ask = JSON.stringify({ _tag: 'Model', request: { model: 'scripted/default', messages: [{ role: 'user', content: 'hello' }], maxOutputTokens: 8 } })
const capacity = JSON.stringify({ _tag: 'Model', provider: 'scripted', model: 'scripted/*', billing: 'api' })

/** Ids, dids and times differ per run; the recording keeps their shape only. */
const stable = (text: string) =>
  text
    .replace(/did:key:z[1-9A-HJ-NP-Za-km-z]+/gu, 'did:key:z6Mk…')
    .replace(/notre:\/\/z[1-9A-HJ-NP-Za-km-z]+/gu, 'notre://z6Mk…')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')

describe('notre pools', () => {
  it.live(
    'create, offer, a reciprocity refusal, lease, use with a signed receipt, ledger, and an expired lease: one recorded session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') || arg.includes('{') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })
        const idOf = (result: CliResult) => /^lease (\S+) on /u.exec(result.stdout)?.[1] ?? assert.fail(result.output)
        const said = (result: CliResult) => `${result.output}${result.failure?.message ?? ''}\n${result.failure?.hint ?? ''}`

        const enabled = yield* notre(['plugins', 'enable', 'pools'])
        assert.isTrue(enabled.success, enabled.output)

        // A pool that asks every member to give before taking: the creator gave nothing yet.
        yield* notre(['pools', 'create', 'fair', '--reciprocity.k', '1', '--reciprocity.grace', '0'])
        yield* notre(['pools', 'offer', 'fair', '--offer.capacity', capacity])
        const refused = yield* notre(['pools', 'lease', 'fair', '--need', JSON.stringify({ _tag: 'Model', model: 'scripted/default' })])
        assert.isFalse(refused.success)
        assert.include(said(refused), 'reciprocity: local gave 0 and took 0 units in pool fair')

        const created = yield* notre(['pools', 'create', 'team'])
        assert.include(created.stdout, 'pool team (cheapest) coordinated by did:key:')
        yield* notre(['pools', 'offer', 'team', '--offer.capacity', capacity, '--offer.concurrency', '2'])
        yield* notre(['pools', 'offers', 'team'])
        const lease = yield* notre(['pools', 'lease', 'team', '--need', JSON.stringify({ _tag: 'Model', model: 'scripted/default' }), '--limits.calls', '1'])
        const leaseId = idOf(lease)
        const used = yield* notre(['pools', 'use', 'team', leaseId, '--use', ask])
        assert.isTrue(used.success, used.output)
        assert.include(used.stdout, 'Pooled answer.')
        assert.include(used.output, '15 units (usage.record) signed by did:key:')
        const again = yield* notre(['pools', 'use', 'team', leaseId, '--use', ask])
        assert.isFalse(again.success, 'a one-call lease refuses the second call')
        assert.include(said(again), 'is exhausted')
        yield* notre(['pools', 'receipts', 'team'])
        yield* notre(['pools', 'ledger', 'team'])

        const short = yield* notre(['pools', 'lease', 'team', '--need', JSON.stringify({ _tag: 'Model', model: 'scripted/default' }), '--ttl-ms', '1'])
        const late = yield* notre(['pools', 'use', 'team', idOf(short), '--use', ask])
        assert.isFalse(late.success, 'a lease past its end refuses the call')
        assert.include(said(late), 'is expired')
        yield* notre(['pools', 'leases', 'team'])
        yield* notre(['pools', 'list'])

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'pools-session',
          command: 'notre pools … (one session: enable, reciprocity refusal, offer, lease, use with a receipt, exhausted and expired leases, ledger)',
          text: stable(transcript.join('\n')),
          replace: [[dirs.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each of the ~17 commands boots a runtime (config, SQLite, scripted model) on a temp home.
    30_000,
  )
})
