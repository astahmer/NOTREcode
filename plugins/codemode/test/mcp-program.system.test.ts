import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeApprovalIssuer } from '@notrecode/kernel/approval'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeHttpApp, mcpPlugin, mcpRegistrations } from '@notrecode/mcp'
import { CardApprovals, type ParkedCall } from '@notrecode/mcp/card-approvals'
import { mcpApprovalsGrant } from '@notrecode/mcp/contracts/servers'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { agentPresetsResolve, type PresetOverlay } from '@notrecode/runtime-contracts/tool-policy'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { approvalsSetMode } from '@notrecode/tools-core/contracts'
import { type Authenticated, layerStaticTokens } from '@notrecode/transport'
import { ConfigProvider, Effect, Layer, Ref, Schema } from 'effect'
import { McpProtocol, McpSchema, McpServer, McpTest } from 'effect/ai'
import { HttpEffect } from 'effect/http'
import type { CodemodeSettings, CodeRunOutput } from '../src/contracts.ts'
import { codemodePlugin } from '../src/plugin.ts'

/** Every program starts a real sandbox process (~150 ms) and may wait on a real approval card. */
const processTimeout = 40_000

const local = { id: 'alice', kind: 'human' as const }

const services = Layer.mergeAll(
  SqlitePlatform.node({ filename: ':memory:' }),
  NodeServices.layer,
  layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
)

const notesGet = defineOperation({
  id: 'notes.get',
  kind: 'query',
  description: 'Reads a note by name.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ name: Schema.String, text: Schema.String }),
})

const ledgerBump = defineOperation({
  id: 'ledger.bump',
  kind: 'mutation',
  description: 'Counts calls that really ran.',
  input: Schema.Struct({}),
  output: Schema.Struct({ count: Schema.Int }),
})

interface Ledger {
  readonly bumps: Ref.Ref<number>
  readonly ran: Ref.Ref<ReadonlyArray<string>>
}

const testOperations = (ledger: Ledger) =>
  definePlugin({
    id: 'test-operations',
    version: '1.0.0',
    operations: [notesGet, ledgerBump, approvalsSetMode],
    setup: Effect.succeed([
      contribute(notesGet).impl({
        name: 'read',
        run: input =>
          Effect.sync(() => {
            return { name: input.name, text: input.name === 'todo' ? 'write tests' : 'nothing here' }
          }),
      }),
      contribute(ledgerBump).impl({
        name: 'bump',
        run: () =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(ledger.bumps, value => value + 1)
            yield* Ref.update(ledger.ran, all => [...all, 'ledger.bump'])

            return { count }
          }),
      }),
      contribute(approvalsSetMode).impl({
        name: 'set-mode',
        run: input =>
          Effect.sync(() => {
            return { level: input.level, id: input.id, mode: input.mode }
          }),
      }),
      exposeTools({
        name: 'test-operations',
        entries: [
          { _tag: 'Tool', operation: 'notes.get' },
          { _tag: 'Tool', operation: 'ledger.bump' },
          { _tag: 'Tool', operation: 'approvals.setMode' },
          { _tag: 'Tool', operation: 'mcp.approvals.grant' },
        ],
      }),
    ]),
  })

/** Answers `config.resolve` for the threads a test holds to reading (`approvals.onlyReads`) and a single-level ancestry. */
const threadSettings = (threads: Readonly<Record<string, { readonly onlyReads?: boolean }>>) =>
  definePlugin({
    id: 'fixture-thread-settings',
    version: '1.0.0',
    operations: [configResolve, threadsAncestry],
    setup: Effect.succeed([
      contribute(threadsAncestry).impl({ name: 'one-level', run: () => Effect.succeed({ ancestors: [], complete: true }) }),
      contribute(configResolve).impl({
        name: 'threads',
        run: input =>
          Effect.succeed({
            key: input.key,
            value: input.key === 'approvals.onlyReads' && input.threadId !== undefined && threads[input.threadId]?.onlyReads === true ? true : null,
            source: 'thread' as const,
            apply: 'live' as const,
            threadScoped: true,
          }),
      }),
    ]),
  })

/** Answers `agentPresets.resolve`: the threads a test gives a preset; every other thread has none. */
const presetsPlugin = (presets: Readonly<Record<string, PresetOverlay>>) =>
  definePlugin({
    id: 'fixture-agent-presets',
    version: '1.0.0',
    operations: [agentPresetsResolve],
    setup: Effect.succeed([
      contribute(agentPresetsResolve).impl({
        name: 'threads',
        run: input => {
          const preset = input.threadId === undefined ? undefined : presets[input.threadId]
          return Effect.succeed({
            threadId: input.threadId ?? null,
            preset: preset ?? null,
            selectedBy: preset === undefined ? ('none' as const) : ('thread' as const),
            source: preset === undefined ? null : 'builtin',
          })
        },
      }),
    ]),
  })

const setup = (options: {
  readonly thread?: string
  readonly threads?: Readonly<Record<string, { readonly onlyReads?: boolean }>>
  readonly presets?: Readonly<Record<string, PresetOverlay>>
  readonly codemode?: CodemodeSettings
  readonly server?: { readonly include?: ReadonlyArray<string>; readonly exclude?: ReadonlyArray<string>; readonly only?: ReadonlyArray<string> }
}) =>
  Effect.gen(function* () {
    const ledger: Ledger = { bumps: yield* Ref.make(0), ran: yield* Ref.make<ReadonlyArray<string>>([]) }
    const issuer = makeApprovalIssuer()
    const kernel = yield* makeKernel(
      [
        mcpPlugin({ defaultExposures: false }),
        testOperations(ledger),
        threadSettings(options.threads ?? {}),
        presetsPlugin(options.presets ?? {}),
        personOnlyPlugin,
        codemodePlugin(options.codemode ?? {}),
      ],
      { approvalIssuer: issuer, approvalIssuers: ['codemode'] },
    )

    return { kernel, ledger, issuer }
  })

type OnForm = (request: McpSchema.ElicitRequestFormParams, call: ParkedCall | undefined) => Effect.Effect<void>

const accepted = new McpSchema.ElicitAcceptResult({ action: 'accept', content: { approve: true } })

/** The id a parked-call form names. */
const idOf = (request: McpSchema.ElicitRequestFormParams) => {
  const field = request.requestedSchema.properties['approval']
  return field !== undefined && 'enum' in field ? String(field.enum[0]) : ''
}

/** An in-process MCP client that can answer elicitation, so a parked approval card reaches the turn. */
const connect = (kernel: KernelShape, threadId: string, onForm: OnForm = () => Effect.void) => {
  const capabilities = new McpSchema.ClientCapabilities({ elicitation: {} })
  const reverse: McpSchema.McpReverseClient = {
    listRoots: () => Effect.die('the scripted client serves no roots'),
    createMessage: () => Effect.die('the scripted client samples nothing'),
    elicit: request =>
      'requestedSchema' in request
        ? Effect.suspend(() => Effect.as(onForm(request, CardApprovals.find({ threadId, id: idOf(request) })), accepted))
        : Effect.die('the scripted client answers forms only'),
  }
  const client = McpSchema.McpServerClient.of({
    clientId: 0,
    protocolVersion: '2025-11-25',
    clientCapabilities: capabilities,
    clientInfo: { name: 'answering-client', version: '0' },
    initializePayload: {
      protocolVersion: '2025-11-25',
      capabilities,
      clientInfo: { name: 'answering-client', version: '0' },
    },
    getClient: Effect.succeed(reverse),
  })
  return McpTest.makeClient(
    Layer.merge(
      mcpRegistrations({ kernel, onBehalfOf: local, scope: { thread: threadId }, include: ['codemode.run'] }),
      McpServer.middleware(effect => Effect.provideService(effect, McpSchema.McpServerClient, client), { global: true }),
    ),
    { protocols: [McpProtocol.v2025_11_25], clientCapabilities: capabilities, clientInfo: { name: 'answering-client', version: '0' } },
  )
}

type Client = Effect.Success<ReturnType<typeof connect>>

const textOf = (result: McpSchema.CallToolResult) => result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')
const jsonOf = Schema.decodeUnknownSync(Schema.Json)

const CodeRun = Schema.Struct({
  ok: Schema.Boolean,
  value: Schema.Json,
  error: Schema.NullOr(Schema.Struct({ name: Schema.String, message: Schema.String, line: Schema.NullOr(Schema.Int), tag: Schema.NullOr(Schema.String) })),
  logs: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
  calls: Schema.Array(Schema.Struct({ operationId: Schema.String, ok: Schema.Boolean, replayed: Schema.Boolean })),
})
const decodeCodeRun = Schema.decodeUnknownSync(CodeRun)

const programOutput = (result: McpSchema.CallToolResult): CodeRunOutput => {
  const output = result.structuredContent === undefined ? jsonOf(JSON.parse(textOf(result))) : result.structuredContent
  return decodeCodeRun(output)
}

/** Arguments a test sends as JSON: a tool call's input is always a JSON object. */
type JsonArguments = Readonly<Record<string, Schema.Json>>

const direct = (client: Client, operation: string, input: JsonArguments = {}) => client.callTool({ name: operation, arguments: input })

const program = (client: Client, code: string) => client.callTool({ name: 'codemode.run', arguments: { code } })

const refusedDirect = (client: Client, operation: string, input: JsonArguments = {}) =>
  Effect.map(direct(client, operation, input), result => {
    assert.isTrue(result.isError, `${operation} should be refused: ${textOf(result)}`)
    return textOf(result)
  })

const refusedProgram = (client: Client, code: string) =>
  Effect.map(program(client, code), result => {
    const output = programOutput(result)
    assert.isFalse(output.ok, `the program should fail: ${JSON.stringify(output)}`)
    return output.error?.message ?? ''
  })

const bumpsOf = (ledger: Ledger) => Ref.get(ledger.bumps)

describe('a code program over MCP takes the direct call path', () => {
  it.live(
    'C1: a refusal does not run it, an approval asks once and runs it once, directly and inside a program',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger, issuer } = yield* setup({})
          const threadId = 't-refuse'
          yield* CardApprovals.listen(threadId)
          const refusing = yield* connect(kernel, threadId)
          const refusedD = yield* refusedDirect(refusing, 'ledger.bump')
          const refusedP = yield* refusedProgram(refusing, 'return await tools.ledger.bump({})')
          assert.match(refusedD, /needs a human's approval/u)
          assert.match(refusedP, /approval/u)
          assert.strictEqual(yield* bumpsOf(ledger), 0, 'neither the direct call nor the program ran the refused write')

          const approving = yield* connect(kernel, threadId, (request, call) =>
            call === undefined
              ? Effect.void
              : Effect.andThen(
                  CardApprovals.settle({ threadId, id: idOf(request), grant: issuer.issue({ operationId: call.operationId, input: call.input, by: 'alice' }) }),
                  Effect.void,
                ),
          )
          const ranD = yield* direct(approving, 'ledger.bump')
          assert.isNotTrue(ranD.isError, textOf(ranD))
          assert.strictEqual(yield* bumpsOf(ledger), 1, 'the approved direct call ran once')
          const ranP = programOutput(yield* program(approving, 'return await tools.ledger.bump({})'))
          assert.isTrue(ranP.ok, JSON.stringify(ranP.error))
          assert.strictEqual(yield* bumpsOf(ledger), 2, 'the approved program call ran once')
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C1: two approvals in one program work one after another, as two direct calls do',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger, issuer } = yield* setup({})
          const threadId = 't-two'
          yield* CardApprovals.listen(threadId)
          let forms = 0
          const client = yield* connect(kernel, threadId, (request, call) =>
            Effect.suspend(() => {
              forms += 1
              return call === undefined
                ? Effect.void
                : Effect.as(
                    CardApprovals.settle({
                      threadId,
                      id: idOf(request),
                      grant: issuer.issue({ operationId: call.operationId, input: call.input, by: 'alice' }),
                    }),
                    Effect.void,
                  )
            }),
          )
          const directRun = yield* direct(client, 'ledger.bump')
          assert.isNotTrue(directRun.isError, textOf(directRun))
          const directAgain = yield* direct(client, 'ledger.bump')
          assert.isNotTrue(directAgain.isError, textOf(directAgain))
          assert.strictEqual(yield* bumpsOf(ledger), 2)
          // oxlint-disable-next-line antislop/no-passthrough-variable -- the baseline must be a copy: `forms` keeps counting the cards the program asks
          const formsBefore = forms

          const run = programOutput(yield* program(client, "await tools.ledger.bump({})\nawait tools.ledger.bump({})\nreturn 'done'"))
          assert.isTrue(run.ok, JSON.stringify(run.error))
          assert.strictEqual(yield* bumpsOf(ledger), 4)
          assert.strictEqual(forms - formsBefore, 2, 'each inner call asked its own card')
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C1: a standing approval is honoured the same, directly and inside a program',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger } = yield* setup({})
          const threadId = 't-standing'
          let forms = 0
          const client = yield* connect(kernel, threadId, () =>
            Effect.sync(() => {
              forms += 1
            }),
          )
          yield* kernel
            .invoke(mcpApprovalsGrant, { client: 'answering-client', operations: 'ledger.*' })
            .pipe(withInvocation({ participant: local, scope: {}, correlationId: 'test' }))
          const directRun = yield* direct(client, 'ledger.bump')
          assert.isNotTrue(directRun.isError, textOf(directRun))
          const programRun = programOutput(yield* program(client, 'return await tools.ledger.bump({})'))
          assert.isTrue(programRun.ok, JSON.stringify(programRun.error))
          assert.strictEqual(yield* bumpsOf(ledger), 2)
          assert.strictEqual(forms, 0, 'a standing approval asked no card')
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C1: time spent waiting for the person does not end the program',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger, issuer } = yield* setup({ codemode: { limits: { timeoutMs: 500 } } })
          const threadId = 't-wait'
          yield* CardApprovals.listen(threadId)
          const client = yield* connect(kernel, threadId, (request, call) => {
            if (call === undefined) return Effect.void
            return Effect.andThen(
              // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the card must settle after the program's own 500 ms limit has passed in real time: the limit runs in the sandbox child process, which a TestClock cannot drive
              Effect.sleep('900 millis'),
              CardApprovals.settle({ threadId, id: idOf(request), grant: issuer.issue({ operationId: call.operationId, input: call.input, by: 'alice' }) }),
            )
          })
          const directRun = yield* direct(client, 'ledger.bump')
          assert.isNotTrue(directRun.isError, textOf(directRun))
          const run = programOutput(yield* program(client, 'return await tools.ledger.bump({})'))
          assert.isTrue(run.ok, `the program waited past its limit: ${JSON.stringify(run.error)}`)
          assert.strictEqual(yield* bumpsOf(ledger), 2)
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C2: a thread that only reads refuses a write both ways and answers a read both ways',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger } = yield* setup({ threads: { 't-held': { onlyReads: true } } })
          const client = yield* connect(kernel, 't-held')
          const refusedD = yield* refusedDirect(client, 'ledger.bump')
          assert.include(refusedD, 'this thread only reads')
          const refusedP = yield* refusedProgram(client, 'return await tools.ledger.bump({})')
          assert.include(refusedP, 'this thread only reads')
          assert.strictEqual(yield* bumpsOf(ledger), 0)

          const readD = yield* direct(client, 'notes.get', { name: 'todo' })
          assert.isNotTrue(readD.isError, textOf(readD))
          const readP = programOutput(yield* program(client, "return await tools.notes.get({ name: 'todo' })"))
          assert.isTrue(readP.ok, JSON.stringify(readP.error))
          const readPValue = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, text: Schema.String }))(readP.value)
          assert.deepStrictEqual(readD.structuredContent, readPValue)
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C3: person-only operations are refused both ways, including granting approvals and changing the approval mode',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger } = yield* setup({})
          const client = yield* connect(kernel, 't-person')
          const setModeInput = { level: 'thread', id: 't-person', mode: 'ask' }
          const refusedD = yield* refusedDirect(client, 'approvals.setMode', setModeInput)
          assert.include(refusedD, 'only a person may')
          const refusedP = yield* refusedProgram(client, `return await tools.approvals.setMode(${JSON.stringify(setModeInput)})`)
          assert.include(refusedP, 'only a person may')
          assert.deepStrictEqual(yield* Ref.get(ledger.ran), [], 'no person-only implementation ran')

          const grantInput = { client: 'somebody', operations: 'ledger.*' }
          const grantD = yield* refusedDirect(client, 'mcp.approvals.grant', grantInput)
          assert.include(grantD, 'only a person may')
          const grantP = yield* refusedProgram(client, `return await tools.mcp['approvals.grant'](${JSON.stringify(grantInput)})`)
          assert.include(grantP, 'only a person may')
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C4: an operation outside the server include/exclude is refused both ways and not found by search',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger } = yield* setup({})
          const threadId = 't-excluded'
          // A second server with ledger.bump excluded, as a turn's gateway narrows the list.
          const narrowed = yield* McpTest.makeClient(
            mcpRegistrations({ kernel, onBehalfOf: local, scope: { thread: threadId }, include: ['codemode.run'], exclude: ['ledger.bump'] }),
            { protocols: [McpProtocol.v2025_11_25] },
          )
          const directResult = yield* Effect.result(narrowed.callTool({ name: 'ledger.bump', arguments: {} }))
          assert.strictEqual(directResult._tag, 'Failure', 'the excluded tool is not a callable tool here')
          const refused = yield* refusedProgram(narrowed, 'return await tools.ledger.bump({})')
          assert.match(refused, /undefined|not allowed|api/u)
          const viaMeta = yield* refusedProgram(narrowed, "return await tools.tools.call({ operation: 'ledger.bump', input: {} })")
          assert.match(viaMeta, /undefined|cannot be called/u)
          assert.strictEqual(yield* bumpsOf(ledger), 0)
          const searched = programOutput(yield* program(narrowed, "return (await search('counts calls that really ran')).found"))
          assert.isTrue(searched.ok, JSON.stringify(searched.error))
          assert.notInclude(JSON.stringify(searched.value), 'ledger.bump')

          const readD = yield* direct(narrowed, 'notes.get', { name: 'todo' })
          assert.isNotTrue(readD.isError, textOf(readD))
          const readP = programOutput(yield* program(narrowed, "return await tools.notes.get({ name: 'todo' })"))
          assert.isTrue(readP.ok, JSON.stringify(readP.error))
          assert.deepStrictEqual(readD.structuredContent, readP.value)
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    "C4: an operation outside the agent preset's list is refused both ways and not found by search",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const threadId = 't-listed'
          const preset: PresetOverlay = {
            id: 'read-notes',
            name: 'Read notes',
            instructions: '',
            model: null,
            tools: {
              allow: ['codemode.run', 'notes.get'],
              deny: [],
              rules: [{ tool: 'notes.get', match: '"private"', reason: 'private notes stay out of this preset', grant: 'remove the rule from the preset' }],
            },
            approvals: 'inherit',
            memory: 'shared',
            maxSteps: null,
          }
          const { kernel, ledger } = yield* setup({ presets: { [threadId]: preset } })
          const client = yield* connect(kernel, threadId)

          // ledger.bump is outside the preset's list: refused as a direct call, and a program's call is refused too.
          const refusedD = yield* refusedDirect(client, 'ledger.bump')
          assert.include(refusedD, 'does not allow ledger.bump')
          const refusedP = yield* refusedProgram(client, 'return await tools.ledger.bump({})')
          assert.match(refusedP, /undefined|does not allow ledger/u)
          assert.strictEqual(yield* bumpsOf(ledger), 0)
          const searched = programOutput(yield* program(client, "return (await search('counts calls that really ran')).found"))
          assert.isTrue(searched.ok, JSON.stringify(searched.error))
          assert.notInclude(JSON.stringify(searched.value), 'ledger.bump')

          // One allowed read works both ways.
          const readD = yield* direct(client, 'notes.get', { name: 'todo' })
          assert.isNotTrue(readD.isError, textOf(readD))
          const readP = programOutput(yield* program(client, "return await tools.notes.get({ name: 'todo' })"))
          assert.isTrue(readP.ok, JSON.stringify(readP.error))
          assert.deepStrictEqual(readD.structuredContent, readP.value)

          // One call rule of the preset refuses its call both ways.
          const ruledD = yield* refusedDirect(client, 'notes.get', { name: 'private' })
          assert.include(ruledD, 'refuses this notes.get call')
          const ruledP = yield* refusedProgram(client, "return await tools.notes.get({ name: 'private' })")
          assert.include(ruledP, 'refuses this notes.get call')
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C4: a preset that does not name the code tool still gets it, and its list holds inside',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const threadId = 't-unnamed-code'
          const preset: PresetOverlay = {
            id: 'read-notes-only',
            name: 'Read notes only',
            instructions: '',
            model: null,
            tools: { allow: ['notes.get'], deny: [], rules: [] },
            approvals: 'inherit',
            memory: 'shared',
            maxSteps: null,
          }
          const { kernel, ledger } = yield* setup({ presets: { [threadId]: preset } })

          // A code-mode server: it lists just the code tool, which the preset does not name. The exemption lets that one through.
          const only = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local, scope: { thread: threadId }, only: ['codemode.run'] }), {
            protocols: [McpProtocol.v2025_11_25],
          })
          const listed = (yield* only.listTools()).tools.map(tool => tool.name)
          assert.deepStrictEqual(listed, ['codemode.run'])

          // The program's read is on the preset's list, so it runs.
          const readP = programOutput(yield* program(only, "return await tools.notes.get({ name: 'todo' })"))
          assert.isTrue(readP.ok, JSON.stringify(readP.error))

          // ledger.bump is outside the preset's list: the program's call is refused, nothing runs, and search does not find it.
          const refusedP = yield* refusedProgram(only, 'return await tools.ledger.bump({})')
          assert.match(refusedP, /undefined|does not allow ledger\.bump/u)
          assert.strictEqual(yield* bumpsOf(ledger), 0)
          const searched = programOutput(yield* program(only, "return (await search('counts calls that really ran')).found"))
          assert.isTrue(searched.ok, JSON.stringify(searched.error))
          assert.notInclude(JSON.stringify(searched.value), 'ledger.bump')

          // The same preset on a server that does not set `only`: the list refuses the code tool itself.
          const wide = yield* McpTest.makeClient(mcpRegistrations({ kernel, onBehalfOf: local, scope: { thread: threadId }, include: ['codemode.run'] }), {
            protocols: [McpProtocol.v2025_11_25],
          })
          const refusedCode = yield* refusedDirect(wide, 'codemode.run', { code: 'return 1' })
          assert.include(refusedCode, 'does not allow codemode.run')
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )

  it.live(
    'C4: an operation outside the caller grant is refused both ways and not found by search',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, ledger } = yield* setup({})
          const token = 'token-granted'
          const credentials = new Map<string, Authenticated>([
            [token, { participant: { id: 'bob', kind: 'human' }, scope: {}, granted: new Set(['notes.get', 'codemode.run']) }],
          ])
          // `codemode.run` and `ledger.bump` are listed through `include`, as the include/exclude test lists them, so the direct call reaches the grant.
          const app = yield* makeHttpApp({ kernel, onBehalfOf: local, path: '/mcp', include: ['codemode.run', 'ledger.bump'] }).pipe(
            Effect.provide(layerStaticTokens(credentials)),
          )
          const handler = HttpEffect.toWebHandler(app)
          const post = (message: JsonArguments, session: string | undefined) =>
            Effect.promise(() =>
              handler(
                new Request('http://notrecode.local/mcp', {
                  method: 'POST',
                  headers: {
                    authorization: `Bearer ${token}`,
                    accept: 'application/json, text/event-stream',
                    'content-type': 'application/json',
                    ...(session === undefined ? {} : { 'mcp-session-id': session }),
                  },
                  body: JSON.stringify(message),
                }),
              ),
            ).pipe(
              Effect.flatMap(response =>
                Effect.promise(() => response.text()).pipe(
                  Effect.map(body => ({ status: response.status, session: response.headers.get('mcp-session-id') ?? undefined, body })),
                ),
              ),
            )
          const Reply = Schema.Struct({
            result: Schema.optionalKey(Schema.Json),
            error: Schema.optionalKey(Schema.Struct({ code: Schema.Number, message: Schema.String })),
          })
          const CallReply = Schema.Struct({
            content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
            isError: Schema.optionalKey(Schema.Boolean),
            structuredContent: Schema.optionalKey(Schema.Json),
          })
          const opened = yield* post(
            {
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'notrecode', version: '0' } },
            },
            undefined,
          )
          assert.strictEqual(opened.status, 200)
          const session = opened.session
          assert.isDefined(session)
          if (session === undefined) return
          yield* post({ jsonrpc: '2.0', method: 'notifications/initialized' }, session)
          let nextId = 2
          const call = (name: string, input: JsonArguments) =>
            Effect.gen(function* () {
              const answer = yield* post({ jsonrpc: '2.0', id: nextId, method: 'tools/call', params: { name, arguments: input } }, session)
              nextId += 1
              assert.strictEqual(answer.status, 200, answer.body)
              const reply = Schema.decodeUnknownSync(Reply)(JSON.parse(answer.body))
              assert.isDefined(reply.result, `${name} answered with a JSON-RPC error: ${reply.error?.message ?? 'no message'}`)

              return Schema.decodeUnknownSync(CallReply)(reply.result)
            })
          const textOfCall = (result: typeof CallReply.Type) => result.content.flatMap(block => (block.type === 'text' ? [block.text ?? ''] : [])).join('')

          const refusedD = yield* call('ledger.bump', {})
          assert.isTrue(refusedD.isError === true)
          assert.match(textOfCall(refusedD), /grant/u)
          const refusedP = yield* call('codemode.run', { code: 'return await tools.ledger.bump({})' })
          const refusedOut = decodeCodeRun(refusedP.structuredContent ?? JSON.parse(textOfCall(refusedP)))
          assert.isFalse(refusedOut.ok)
          assert.match(refusedOut.error?.message ?? '', /undefined|grant|not allowed/u)
          assert.strictEqual(yield* bumpsOf(ledger), 0)

          const searched = yield* call('codemode.run', { code: "return (await search('counts calls that really ran')).found" })
          const searchedOut = decodeCodeRun(searched.structuredContent ?? JSON.parse(textOfCall(searched)))
          assert.isTrue(searchedOut.ok, JSON.stringify(searchedOut.error))
          assert.notInclude(JSON.stringify(searchedOut.value), 'ledger.bump')

          const readD = yield* call('notes.get', { name: 'todo' })
          assert.isNotTrue(readD.isError === true)
          const readP = yield* call('codemode.run', { code: "return await tools.notes.get({ name: 'todo' })" })
          const readOut = decodeCodeRun(readP.structuredContent ?? JSON.parse(textOfCall(readP)))
          assert.isTrue(readOut.ok, JSON.stringify(readOut.error))
          assert.deepStrictEqual(readD.structuredContent, readOut.value)
        }),
      ).pipe(Effect.provide(services)),
    processTimeout,
  )
})
