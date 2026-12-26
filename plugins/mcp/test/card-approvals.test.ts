import { assert, describe, it } from '@effect/vitest'
import type { ApprovalIssuerShape } from '@notrecode/kernel/approval'
import { claimApprovalIssuer } from '@notrecode/kernel/approval-claim'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Exit, Fiber, Option, Scope } from 'effect'
import type { McpSchema } from 'effect/ai'
import { CardApprovals, type ParkedCall } from '../src/card-approvals.ts'
import { mcpPlugin } from '../src/index.ts'
import { notesPlugin } from './fixtures/notes.ts'
import { connectAnswering, services } from './harness.ts'

const local = { id: 'alice', kind: 'human' as const }

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')

/** The id a form names its parked call by. */
const idOf = (request: McpSchema.ElicitRequestFormParams) => {
  const field = request.requestedSchema.properties['approval']

  return field !== undefined && 'enum' in field ? String(field.enum[0]) : ''
}

/** What the thread's turn does with a call it was told about; the program says yes afterwards, whatever this did. */
type Turn = (at: { readonly threadId: string; readonly id: string; readonly call: ParkedCall; readonly issuer: ApprovalIssuerShape }) => Effect.Effect<void>

/** The person presses "Allow once" on the card. */
const allowed: Turn = ({ threadId, id, call, issuer }) =>
  CardApprovals.settle({ threadId, id, grant: issuer.issue({ operationId: call.operationId, input: call.input, by: 'alice' }) })

/** One program connected for `threadId`, on a kernel whose stand-in Codex runtime may hand on a person's yes. */
const program = Effect.fn('test program')(function* (threadId: string, turn: Turn) {
  const asked: Array<McpSchema.ElicitRequestFormParams> = []
  let issuer: ApprovalIssuerShape | undefined
  const turns = definePlugin({
    id: 'stand-in-turns',
    version: '1.0.0',
    operations: [],
    setup: Effect.gen(function* () {
      issuer = Option.getOrThrow(yield* claimApprovalIssuer)

      return []
    }),
  })
  const kernel = yield* makeKernel([mcpPlugin({ surfaces: { mcp: { mode: 'progressive', core: ['notes.*'] } } }), notesPlugin, turns], {
    approvalIssuers: ['stand-in-turns'],
  })
  const client = yield* connectAnswering(
    {
      kernel,
      onBehalfOf: local,
      scope: { thread: threadId },
      onForm: request =>
        Effect.suspend(() => {
          const id = idOf(request)
          const call = CardApprovals.find({ threadId, id })
          return call === undefined || issuer === undefined ? Effect.void : turn({ threadId, id, call, issuer })
        }),
    },
    asked,
  )
  const add = (text: string) => client.callTool({ name: 'notes.add', arguments: { text } })
  const notes = Effect.map(client.callTool({ name: 'notes.list', arguments: {} }), result => JSON.parse(textOf(result)))

  return { add, notes, asked }
})

const assertRefused = (result: McpSchema.CallToolResult, text: string) => {
  assert.isTrue(result.isError)
  assert.match(textOf(result), /notes\.add needs a human's approval/)
  assert.include(textOf(result), `notre tool notes.add '{"text":"${text}"}'`)
}

const live = (name: string, test: Effect.Effect<void, unknown, Scope.Scope | Effect.Services<ReturnType<typeof program>>>) =>
  it.live(name, () => Effect.scoped(test).pipe(Effect.provide(services())))

describe('a call over MCP that waits on its thread\u2019s card', () => {
  live(
    'runs once a person allowed it, and the next call with the same input asks again',
    Effect.gen(function* () {
      const seen: Array<ParkedCall> = []
      const { add, notes, asked } = yield* program('t-yes', at =>
        Effect.andThen(
          Effect.sync(() => seen.push(at.call)),
          seen.length === 0 ? allowed(at) : Effect.void,
        ),
      )
      yield* CardApprovals.listen('t-yes')

      assert.isNotTrue((yield* add('one')).isError)
      assert.deepStrictEqual(seen[0], {
        operationId: 'notes.add',
        input: { text: 'one' },
        shown: { text: 'one' },
        reason: 'MCP callers need approval to add notes',
      })
      assertRefused(yield* add('one'), 'one')
      assert.lengthOf(asked, 2)
      assert.deepStrictEqual(yield* notes, [{ id: 'n1', text: 'one' }])
    }),
  )

  live(
    'is refused when only the program says yes',
    Effect.gen(function* () {
      const { add, notes, asked } = yield* program('t-self', () => Effect.void)
      yield* CardApprovals.listen('t-self')

      assertRefused(yield* add('mine'), 'mine')
      assert.lengthOf(asked, 1, 'it was told about the call, and its yes was dropped')
      assert.deepStrictEqual(yield* notes, [])
    }),
  )

  live(
    'is refused when the yes was for another input, or was not minted by the kernel',
    Effect.gen(function* () {
      const other = yield* program('t-other', ({ threadId, id, call, issuer }) =>
        CardApprovals.settle({ threadId, id, grant: issuer.issue({ operationId: call.operationId, input: { text: 'approved' }, by: 'alice' }) }),
      )
      yield* CardApprovals.listen('t-other')
      assertRefused(yield* other.add('swapped'), 'swapped')
      assert.deepStrictEqual(yield* other.notes, [])

      const forged = yield* program('t-forged', ({ threadId, id, call }) =>
        CardApprovals.settle({ threadId, id, grant: { operationId: call.operationId, input: JSON.stringify(call.input), by: 'alice', person: true } }),
      )
      yield* CardApprovals.listen('t-forged')
      assertRefused(yield* forged.add('forged'), 'forged')
      assert.deepStrictEqual(yield* forged.notes, [])
    }),
  )

  live(
    'is refused at once when the turn ends before the answer, and a late yes changes nothing',
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<Parameters<Turn>[0]>()
      const { add, notes } = yield* program('t-ended', at => Effect.andThen(Deferred.succeed(waiting, at), Effect.never))
      const turn = yield* Scope.make()
      yield* Scope.provide(CardApprovals.listen('t-ended'), turn)
      const call = yield* Effect.forkChild(add('late'))
      const at = yield* Deferred.await(waiting)

      yield* Scope.close(turn, Exit.void)
      assertRefused(yield* Fiber.join(call), 'late')
      yield* allowed(at)
      assert.deepStrictEqual(yield* notes, [])
    }),
  )

  live(
    'is refused without a word to the program when no turn of its thread can ask',
    Effect.gen(function* () {
      const { add, notes, asked } = yield* program('t-alone', allowed)
      yield* CardApprovals.listen('another-thread')

      assertRefused(yield* add('alone'), 'alone')
      assert.lengthOf(asked, 0)
      assert.deepStrictEqual(yield* notes, [])
    }),
  )
})
