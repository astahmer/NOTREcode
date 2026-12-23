import { expect, assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schedule, Schema } from 'effect'
import { fill, notreCli, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Claude Code's subagent calls in the real app at 1280 and 390 px, as dshfiles draws them (owner 2026-12-14): a launch
 * reads as its task with its model and a live time, "Done · 1h 19m" or "Turn failed"; a message reads "Send message" with
 * the subagent it went to and "Message queued". A turn holds on a gate
 * while the calls Claude Code posts for it, imported as an agent's message, read it as still running.
 *
 * Screenshots under `plugins/delegation/artifacts/subagent-tool-rows/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const decodeRuns = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String }))))
const decodeThread = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: Claude Code subagent calls read as dshfiles’ rows', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a launch reads its task, model and state, a message its recipient and delivery, and a press opens the subagent’s thread',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const artifacts = path.resolve(import.meta.dirname, '..', 'artifacts')
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-subagent-rows-' })
          const gate = (viewport: Viewport) => path.join(gates, `${viewport.name}.open`)
          const script = JSON.stringify(
            viewports.flatMap(viewport => [
              {
                match: `Coordinate on ${viewport.name}`,
                toolCalls: [{ name: 'shell_run', params: { command: `while [ ! -e ${gate(viewport)} ]; do sleep 0.05; done; echo released` } }],
              },
              { match: `Coordinate on ${viewport.name}`, text: ['All landed.'] },
            ]),
          )
          yield* fs.makeDirectory(path.join(artifacts, 'subagent-tool-rows'), { recursive: true })
          const { open, paths, pageErrors, home } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts,
            // Claude Code's tool views come with the runtimes plugin, which a scratch page leaves off.
            env: { NOTRECODE_WEB_ENABLE: 'agent-runtimes' },
          })
          for (const args of [
            ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['shell.run'] }])],
            ['config', 'set', 'approvals.mode', 'full-access'],
          ])
            yield* notreCli(home, args)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Coordinate on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* Effect.promise(() => page.waitForURL(url => (url.searchParams.get('thread') ?? '') !== '', { timeout: 60_000 }))
            const threadId = new URL(page.url()).searchParams.get('thread') ?? ''
            // The turn holds on its gate: its run is listed once it started.
            const runId = yield* notreCli(home, ['ops', 'run', 'runs.list', JSON.stringify({ threadId, kind: 'agent.turn', limit: 1 }), '--json']).pipe(
              Effect.map(runs =>
                Option.getOrElse(
                  Option.map(decodeRuns(runs.trim()), found => found[0]?.runId ?? ''),
                  () => '',
                ),
              ),
              Effect.repeat({ schedule: Schedule.spaced('500 millis'), until: found => found !== '' }),
              Effect.timeout('60 seconds'),
            )
            // The turn the calls belong to runs while its gate holds; Claude Code's own subagent calls are an agent's
            // message, which only an import writes from outside a runtime, so they land in a thread of their own.
            const agentId = `a3737583${viewport.name === 'desktop' ? '0' : '1'}eac894ae`
            const call = (callId: string) => `${callId}-${viewport.name}`
            const started = (callId: string, extra: { readonly agentId?: string } = {}) => ({
              _tag: 'Extension',
              kind: 'agent.subagent',
              data: { parent: call(callId), activity: { _tag: 'Started', background: true, name: null, task: null, model: null, ...extra } },
            })
            const now = 1_700_000_000_000
            const human = { id: 'local', kind: 'human', installation: null }
            const agent = { id: 'agent:default', kind: 'agent', installation: null }
            const coordinator = `coordinator-${viewport.name}`
            const message = (seq: number, author: typeof human, parts: ReadonlyArray<unknown>) => ({
              id: `${coordinator}-${String(seq)}`,
              thread: coordinator,
              seq,
              parts,
              author,
              onBehalfOf: null,
              correlationId: `${coordinator}-${String(seq)}`,
              at: now - 60_000 + seq * 1_000,
            })
            const made = yield* notreCli(home, ['ops', 'run', 'threads.create', JSON.stringify({ title: `Refusal slice X1 on ${viewport.name}` }), '--json'])
            const subThread = Option.getOrElse(
              Option.map(decodeThread(made.trim()), found => found.id),
              () => '',
            )
            const document = {
              format: 'notrecode.threads.export',
              version: 1,
              exportedAt: now,
              thread: {
                id: coordinator,
                title: `Coordinate on ${viewport.name}`,
                project: null,
                createdBy: human,
                createdAt: now - 60_000,
                updatedAt: now,
                archivedAt: null,
                forkedFrom: null,
                importedFrom: null,
              },
              messages: [
                message(1, human, [{ _tag: 'Text', text: 'Land the refusal slices.' }]),
                // What the Claude Code runtime posts for its own subagents: launches stamped with the turn, the agent id
                // each was started as, their ends, and a message to a running one.
                message(2, agent, [
                  { _tag: 'Extension', kind: 'agent.step', data: { runId, step: 1, model: { provider: 'claude-code', model: 'claude-opus-5-5' } } },
                  {
                    _tag: 'ToolCall',
                    callId: call('land'),
                    tool: 'Agent',
                    input: { description: 'Refusal slice X1 post-merge backstop', run_in_background: true },
                  },
                  started('land', { agentId }),
                  { _tag: 'Extension', kind: 'agent.subagent-thread', data: { parent: call('land'), threadId: subThread } },
                  {
                    _tag: 'ToolCall',
                    callId: call('watch'),
                    tool: 'Agent',
                    input: { description: 'Watch system baseline on 4 shards', model: 'deepseek-v4.1-flash' },
                  },
                  started('watch'),
                  { _tag: 'ToolCall', callId: call('done'), tool: 'Agent', input: { description: 'Map the delegation plugin', model: 'haiku' } },
                  started('done'),
                  { _tag: 'ToolResult', callId: call('watch'), output: { status: 'failed', summary: 'route broken' }, isError: true },
                  { _tag: 'ToolResult', callId: call('done'), output: { status: 'completed', summary: 'Found 3 slots' }, isError: false },
                  { _tag: 'ToolCall', callId: call('send'), tool: 'SendMessage', input: { to: agentId, summary: 'Third fix', message: 'go on' } },
                  {
                    _tag: 'ToolResult',
                    callId: call('send'),
                    output: {
                      content: [{ type: 'text', text: JSON.stringify({ success: true, message: 'Message queued for delivery at its next tool round.' }) }],
                    },
                    isError: false,
                  },
                ]),
              ],
            }
            const imported = yield* notreCli(home, ['ops', 'run', 'threads.import', JSON.stringify({ document, asNew: true }), '--json'])
            const coordinatorId = Option.getOrElse(
              Option.map(decodeThread(imported.trim()), found => found.id),
              () => '',
            )
            yield* notreCli(home, ['ops', 'run', 'threads.link', JSON.stringify({ threadId: subThread, parentId: coordinatorId, kind: 'subagent' })])
            yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${coordinatorId}`))
            yield* seeText(page, '#messages', 'Refusal slice X1 post-merge backstop')
            // A settled turn folds its work behind "Worked for …"; one group of calls alone in it draws its lines, with their
            // metas, directly under the fold.
            yield* seeVisible(page, '[data-part="fold"]', 30_000)
            yield* Effect.promise(async () => {
              for (const fold of await page.locator('[data-part="fold"][aria-expanded="false"]').all()) await fold.click()
            })
            yield* seeVisible(page, `[data-call-line="${call('send')}"]`, 30_000)
            yield* seeVisible(page, `[data-call-subagent="${call('send')}"]`, 60_000)
            yield* seeText(page, `[data-call-subagent="${call('send')}"]`, 'Refusal slice X1 post-merge backstop')
            yield* seeText(page, `[data-call-subagent="${call('send')}"]`, 'Message queued')
            yield* seeText(page, `[data-call-subagent="${call('watch')}"]`, 'Turn failed')
            yield* seeText(page, `[data-call-subagent="${call('done')}"]`, 'Done')
            yield* seeText(page, `[data-call-subagent="${call('land')}"]`, 'claude-opus-5-5')
            yield* paths.shoot(page, `subagent-tool-rows/${viewport.name}-01-rows.png`)

            // A press on a launch's meta opens the subagent's own thread, as its row in the turn's list does; inside a group's
            // line the meta only reads, so the line first reveals the call's whole row.
            yield* Effect.promise(async () => {
              const line = page.locator(`[data-call-line="${call('land')}"]`)
              if ((await line.count()) > 0) await line.click()
              const opener = page.locator(`button[data-call-subagent="${call('land')}"]`)
              await opener.waitFor({ state: 'visible', timeout: 30_000 })
              // On a phone the turn's running subagents stay pinned over the lower half of the conversation: scroll the row
              // clear of them, just below the turn's own header, as a person does before pressing it.
              await opener.evaluate(button => {
                const scroller = button.closest('#thread-scroll')
                scroller?.scrollBy(0, button.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 60)
              })
              // The name gives way to the meta beside it, so a press on the meta reaches it.
              const [title, meta] = await Promise.all([
                page.locator(`[data-call="${call('land')}"] [data-part="tool-title"]`).boundingBox(),
                opener.boundingBox(),
              ])
              if (title === null || meta === null) throw new Error('the opened launch draws no title or no meta')
              expect(title.x + title.width).toBeLessThanOrEqual(meta.x)
              await opener.click({ timeout: 30_000 })
            })
            yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('thread') === subThread, { timeout: 30_000 }))
            yield* paths.shoot(page, `subagent-tool-rows/${viewport.name}-02-opened.png`)
            yield* fs.writeFileString(gate(viewport), '')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then per viewport one turn held on a gate while the subagent calls land.
      240_000,
    )
  })
})
