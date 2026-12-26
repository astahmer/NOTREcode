import { assert, describe, it } from '@effect/vitest'
import { connect } from '@notrecode/sdk'
import { hmacHex, macLayer } from '@notrecode/triggers'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { run, succeeded } from './support/processes.ts'
import { buildCli, installation, jjEnvironment, jjRepository, json, notreOk, platform, serve } from './support/installation.ts'

const token = 'day-in-the-life-token'
const hookSecret = 'day-in-the-life-hook'

const Row = Schema.Record(Schema.String, Schema.Json)
const decodeRows = Schema.decodeUnknownSync(Schema.Array(Row))
const decodeRow = Schema.decodeUnknownSync(Row)

/** The string at `key` of a JSON object a command printed; a missing key fails with the whole object. */
const text = (value: Schema.Json | undefined, key: string) => {
  const found = value === undefined ? undefined : decodeRow(value)[key]
  if (typeof found !== 'string') throw new Error(`no string ${key} in ${JSON.stringify(value).slice(0, 2_000)}`)
  return found
}

/**
 * One user's day, through the real `notre` processes and the SDK, each step on the state the previous one left: a first run
 * on a fresh home, a trusted JJ project, a backlog item, a chat that edits a file in its own workspace and delegates to
 * a subagent, a review gate accepted with integration, a wake on a signed GitHub webhook, a budget alert, a checkpoint
 * rewind and a configuration export.
 */
describe('day in the life', () => {
  it.live(
    'setup → trust → backlog → chat + edit in a workspace → subagent → review → integrate → PR webhook wake → budget alert → rewind → export',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const cli = yield* buildCli
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-acceptance-day-' })
        // The user's own HOME: Claude Code has been used here (its default profile exists), nothing of NOTREcode yet.
        const userHome = path.join(scratch, 'user')
        yield* fs.makeDirectory(path.join(userHome, '.claude'), { recursive: true })
        const project = path.join(scratch, 'project')
        yield* jjRepository(project, { 'notes.txt': 'hello\n' })
        const where = yield* installation({ project })
        const script = path.join(where.root, 'turns.json')
        // Every CLI home a login probe reads points into the scratch user, so a runner that exports CODEX_HOME or
        // CLAUDE_CONFIG_DIR for its own agent never hands this day a real login (a cachyos gate host does).
        const env = {
          ...jjEnvironment,
          HOME: userHome,
          CLAUDE_CONFIG_DIR: path.join(userHome, '.claude'),
          CODEX_HOME: path.join(userHome, '.codex'),
          XDG_DATA_HOME: path.join(userHome, '.local', 'share'),
          COPILOT_HOME: path.join(userHome, '.copilot'),
          VIBE_HOME: path.join(userHome, '.vibe'),
          NOTRECODE_SCRIPTED_MODEL: script,
          NOTRECODE_SECRET_ME: token,
          NOTRECODE_SECRET_GH: hookSecret,
        }
        const notre = (...args: ReadonlyArray<string>) => notreOk(cli, where, args, env)
        const notreJson = (...args: ReadonlyArray<string>) => Effect.flatMap(notre('--json', ...args), ran => json(ran.stdout))

        // Every model call of the day, routed per conversation (`match`): the coordinator's and the subagent's turns
        // interleave in whatever order their runs reach the model.
        const coordinator = 'Replace hello with goodbye'
        yield* where.writeText(
          script,
          JSON.stringify([
            { match: coordinator, text: ['Reading notes.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
            { match: coordinator, toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
            { match: coordinator, toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Write a haiku about goodbye', title: 'haiku' }] } }] },
            { match: coordinator, text: ['Asked a helper for the haiku.'] },
            { match: 'haiku about goodbye', text: ['Goodbye replaces hello / one word in a quiet file / the diff says the rest'] },
            { match: coordinator, text: ['The helper wrote the haiku.'] },
            { match: coordinator, text: ['Ready for review.'] },
            { match: coordinator, text: ['The pull request was merged; nothing left to do.'] },
          ]),
        )
        yield* where.writeConfig({
          server: {
            // Two identities, the realistic setup: the SDK chats with a token for `me`, while every `notre` process (and
            // so `notre inbox`) runs as the installation's own human (`local`). An installation budget's alert goes to both,
            // so the CLI sees what a token participant spent.
            tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }],
            expose: ['@default', '@admin', 'agent.run', 'agent.events', 'agent.children', 'integrations.watch'],
          },
          plugins: {
            builtin: {
              workspace: { config: { autoWorkspace: true } },
              budgets: { config: { budgets: [{ id: 'model-calls', scope: 'installation', metric: 'calls', window: 'total', limit: 12, alertPercent: 50 }] } },
            },
          },
        })

        // 1. First run on a fresh home: the Claude Code login is adopted, the scripted model is the cheapest available.
        const setup = yield* notreJson('setup', '--yes')
        assert.isTrue(decodeRow(decodeRow(setup)['report'] ?? null)['complete'], JSON.stringify(setup))
        assert.include((yield* notre('op', 'run', 'models.recommend', '{}')).stdout, 'scripted/default')
        yield* notre('config', 'set', 'approvals.mode', 'auto-edit')

        // 2. Trust the JJ project: its .notrecode/config.json turns the backlog on, and loads only once trusted.
        yield* where.writeText(path.join(project, '.notrecode', 'config.json'), JSON.stringify({ plugins: { builtin: { backlog: { enabled: true } } } }))
        assert.include((yield* notre('trust', 'status')).stdout, 'untrusted')
        yield* notre('trust', '--yes')
        assert.include((yield* notre('trust', 'status')).stdout, 'trusted')

        // 3. A backlog item, when the backlog plugin ships in this tree.
        const backlogShipped = yield* fs.exists(path.join(where.root, '..', '..', '..', '..', 'plugins', 'backlog'))
        if (backlogShipped) {
          const item = yield* notreJson('op', 'run', 'backlog.create', JSON.stringify({ title: 'Say goodbye in notes.txt' }))
          const items = JSON.stringify(yield* notreJson('op', 'run', 'backlog.list', '{}'))
          assert.include(items, text(item, 'id'))
        }

        // 4. `notre serve` hosts the day: triggers, delegation wakes and webhooks run there; the SDK talks to it.
        const served = yield* serve(cli, where, env)
        const client = yield* Effect.promise(() => connect(served.wsUrl, { token }))
        yield* Effect.addFinalizer(() => Effect.promise(() => client.close()))

        // 5. A chat that edits a file in its own JJ workspace and delegates to a subagent.
        const first = yield* Effect.promise(() => client.chat('new', `${coordinator} in notes.txt, and ask a helper for a haiku about it`))
        assert.strictEqual(first.state, 'completed', JSON.stringify(first))
        assert.include(first.text, 'Asked a helper for the haiku.')
        const thread = first.threadId
        const workspaces = decodeRows(yield* notreJson('workspaces', 'list'))
        const workspace = text(
          workspaces.find(entry => entry['thread'] === thread),
          'path',
        )
        assert.strictEqual(yield* fs.readFileString(path.join(workspace, 'notes.txt')), 'goodbye\n', 'the edit landed in the thread workspace')
        assert.strictEqual(yield* fs.readFileString(path.join(project, 'notes.txt')), 'hello\n', 'the project copy is untouched')

        // 6. The subagent reports; the delegation trigger wakes the coordinator, which reads the haiku.
        const woke = yield* waitForAgentText(client, thread, 'The helper wrote the haiku.')
        assert.isTrue(woke)
        const children = yield* Effect.promise(() => client.call('agent.children', { threadId: thread }))
        assert.include(JSON.stringify(children), 'Goodbye replaces hello')

        // 7. A review gate on this thread: the next turn ends in review; accept with integration lands it on main.
        yield* notre('config', 'set', 'reviews.mode', 'human', '--thread', thread)
        const wrapped = yield* Effect.promise(() => client.chat(thread, 'Wrap up'))
        assert.notStrictEqual(wrapped.state, 'completed', 'the gated turn waits for its review')
        const reviews = decodeRows(yield* notreJson('review', 'list', '--thread', thread))
        const review = text(reviews[0], 'id')
        const accepted = yield* notreJson('review', 'accept', review, '--integrate')
        assert.include(JSON.stringify(accepted), 'accepted')
        // Accepting queues the landing; `notre serve` lands it.
        const landing = yield* landedOf(client, thread)
        assert.strictEqual(landing.status, 'landed', JSON.stringify({ landing, accepted }))
        const onMain = yield* Effect.flatMap(run('jj', ['file', 'show', '-r', 'main', 'notes.txt'], { cwd: project, env: jjEnvironment }), ran =>
          succeeded(ran, 'jj file show'),
        )
        assert.strictEqual(onMain.stdout, 'goodbye\n', 'integration moved main to the reviewed work')
        yield* notre('config', 'unset', 'reviews.mode', '--thread', thread)

        // 8. Wake on a pull-request event: a GitHub webhook, signed with the trigger's secret, posted to `notre serve`.
        const wake = yield* notreJson(
          'wake',
          thread,
          'on',
          'webhook',
          'github',
          '--secret',
          'secret:GH',
          '--event',
          'pull_request.closed',
          '--message',
          'The PR was merged',
        )
        const trigger = text(decodeRow(wake)['trigger'], 'id')
        const body = JSON.stringify({ action: 'closed', repository: { full_name: 'me/app' }, pull_request: { number: 12, merged: true } })
        const signature = yield* hmacHex(hookSecret, body).pipe(Effect.provide(macLayer))
        const delivered = yield* Effect.promise(() =>
          fetch(`${served.url}/hooks/${trigger}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-github-event': 'pull_request',
              'x-github-delivery': 'd-1',
              'x-hub-signature-256': `sha256=${signature}`,
            },
            body,
          }),
        )
        assert.isBelow(delivered.status, 300, `delivery answered ${delivered.status}`)
        assert.isTrue(yield* waitForAgentText(client, thread, 'The pull request was merged'))

        // 9. The budget alert: eight model calls of twelve crossed the 50 % alert once, into the inbox.
        const inbox = JSON.stringify(yield* notreJson('inbox', '--status', 'all'))
        assert.include(inbox, 'model-calls')

        // 10. Rewind the workspace files to the checkpoint taken before the first turn.
        const checkpoints = decodeRows(yield* notreJson('checkpoints', 'list', thread))
        const oldest = text(checkpoints.at(-1), 'id')
        yield* notre('checkpoints', 'rewind', oldest, '--files', '--yes')
        assert.strictEqual(yield* fs.readFileString(path.join(workspace, 'notes.txt')), 'hello\n', 'the rewind restored the file')

        // 11. Export the configuration: what differs from the defaults, secrets by reference only.
        const exported = JSON.stringify(yield* notreJson('config', 'export'))
        assert.include(exported, 'auto-edit')
        assert.include(exported, 'model-calls')
        assert.include(exported, 'secret:ME')
        assert.notInclude(exported, token)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Bundling (~1.5 s), `notre serve`, ~25 CLI processes, eight scripted model calls, two JJ workspace operations.
    120_000,
  )
})

const Landing = Schema.Struct({ status: Schema.String, note: Schema.NullOr(Schema.String) })
const decodeLanding = Schema.decodeUnknownSync(Landing)

/** Waits on `integrations.watch` (no polling) until the landing queued for `thread` settles. */
const landedOf = (client: Awaited<ReturnType<typeof connect>>, thread: string) =>
  Effect.promise(async () => {
    for await (const event of client.stream('integrations.watch', { thread })) {
      const landing = decodeLanding(event)
      if (landing.status !== 'queued' && landing.status !== 'running') return landing
    }
    return { status: 'the watch ended before the landing settled', note: null }
  }).pipe(Effect.timeout('30 seconds'))

/** Waits on `messages.watch` (no polling) until an agent message on `thread` contains `needle`. */
const waitForAgentText = (client: Awaited<ReturnType<typeof connect>>, thread: string, needle: string) =>
  Effect.promise(async () => {
    for await (const event of client.messages.watch({ thread })) {
      const found = (event._tag === 'Snapshot' ? event.messages : event._tag === 'Delta' ? [event.message] : []).some(
        message => message.author.kind === 'agent' && JSON.stringify(message.parts).includes(needle),
      )
      if (found) return true
    }
    return false
  }).pipe(Effect.timeout('30 seconds'))
