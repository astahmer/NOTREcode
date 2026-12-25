import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { shellEndThreadJobs, shellOutput, shellRun, shellThreadJobs } from '../src/contracts.ts'
import { sandboxExecCommand } from '../src/sandbox-darwin.ts'
import { sandboxCommand } from '../src/sandbox-settings.ts'
import { WrittenCommand } from '../src/written-command.ts'
import { agentIn, alice, workspace } from './harness.ts'

describe('the context a turn exports into its shell', () => {
  it.live(
    "names the turn's agent, so a nested notre call acts as it; a person's command names none",
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* workspace({ tools: { turnContext: { project: 'p' } } })
        const echo = kernel.invoke(shellRun, { command: 'printf "%s|%s" "$NOTRE_AGENT_ID" "$NOTRE_THREAD_ID"' })

        const fromTurn = yield* echo.pipe(withInvocation(agentIn('t1')))
        assert.strictEqual(fromTurn._tag === 'Completed' ? fromTurn.stdout : fromTurn._tag, 'claude|t1')
        // Scoped to a thread too, so only the agent tells the two apart.
        const fromPerson = yield* echo.pipe(withInvocation({ ...alice, scope: { thread: 't1' } }))
        assert.strictEqual(fromPerson._tag === 'Completed' ? fromPerson.stdout : fromPerson._tag, '|t1')
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    20_000,
  )

  it.live('a background job keeps the command its agent wrote, not the exports that run in front of it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ tools: { turnContext: { project: "it's p" } } })
      const command = `printf %s "$NOTRE_THREAD_ID"; exec /bin/sleep 30`
      const started = yield* kernel.invoke(shellRun, { command, background: true }).pipe(withInvocation(agentIn('t1')))
      if (started._tag !== 'Started') return assert.fail('a background job answers with its id')
      const { own } = yield* kernel.invoke(shellThreadJobs, { threadId: 't1' })
      assert.deepStrictEqual(
        own.map(job => [job.jobId, job.name]),
        [[started.jobId, command]],
      )
      const read = yield* kernel.invoke(shellOutput, { jobId: started.jobId }).pipe(withInvocation(alice))
      assert.strictEqual(read.command, command)
      assert.deepStrictEqual(yield* kernel.invoke(shellEndThreadJobs, { threadId: 't1' }), { ended: own })
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})

/** Runs until its job is stopped, or its scope closes. */
const endless = 'echo started; exec /bin/sleep 30'

describe('the choice of what happens at the time limit', () => {
  it.live(
    'reaches the command through the exports: kill ends it at the limit, background keeps it',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* workspace({ tools: { turnContext: { project: 'p' }, limits: { shellTimeoutMs: 1_500 }, shell: { detachAfterMs: 50 } } })
        const [killed, kept] = yield* Effect.all(
          [
            kernel.invoke(shellRun, { command: endless, onTimeout: 'kill' }).pipe(withInvocation(agentIn('t1'))),
            kernel.invoke(shellRun, { command: endless, timeoutMs: 1_500, onTimeout: 'background' }).pipe(withInvocation(alice)),
          ],
          { concurrency: 'unbounded' },
        )
        assert.deepStrictEqual(
          [killed, kept].map(result => [result._tag, 'status' in result ? result.status : '']),
          [
            ['Completed', 'timedOut'],
            ['Backgrounded', 'running'],
          ],
        )
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    20_000,
  )
})

describe('the command as it was written', () => {
  const commands = ['pnpm dev', "echo 'it'\\''s'; true", `export PORT='1'; pnpm dev`, `/bin/sh -c 'tail -f x'`]
  const context = [
    ['NOTRE_THREAD_ID', "t'; 1"],
    ['NOTRE_AGENT_ID', undefined],
    ['NOTRE_CLI', '/usr/bin/node /x/main.ts'],
  ] as const

  it.each(commands)('is read back from behind the exports: %s', command => {
    assert.strictEqual(WrittenCommand.of(WrittenCommand.withContext(context, command), { sandboxed: false }), command)
  })

  it.each(commands)('is read back from inside either sandbox: %s', command => {
    const linux = sandboxCommand({
      bwrap: '/usr/bin/bwrap',
      root: '/w s',
      cwd: '/w s',
      command,
      filter: '\\040\\000',
      network: false,
      allowWrite: [],
      caps: {},
      prlimit: undefined,
    })
    const darwin = sandboxExecCommand({ sandboxExec: '/usr/bin/sandbox-exec', profile: `(allow file-write* (subpath "/w's"))`, command })
    for (const wrapped of [linux, darwin]) assert.strictEqual(WrittenCommand.of(WrittenCommand.withContext(context, wrapped), { sandboxed: true }), command)
  })
})
