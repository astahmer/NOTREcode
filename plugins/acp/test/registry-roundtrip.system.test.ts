import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { builtCli } from '@notrecode/cli-testing/served'
import { ChildProcess } from 'effect/process'
import { Duration, Effect, FileSystem, Option, Path, Queue, Ref, Schema, Stream } from 'effect'
import { acpMethods, SessionUpdate } from '../src/schema.ts'

/**
 * `plugins/acp/registry/notrecode.json` is the artifact: an editor that installs notrecode from an ACP registry reads that
 * entry, downloads the archive for its platform and runs `cmd` with `args` over stdio. This test does what the editor
 * does with it — spawn the command the entry names with the arguments it names — then speaks ACP to that process:
 * `initialize`, `session/new`, one `session/prompt` answered by the scripted model, and the reply.
 *
 * One substitution, and only one: the executable. The release asset is the compiled form of `apps/cli/src/main.ts`
 * (`.github/workflows/release-cli.yml`), so the throwaway home the test spawns runs its bundle with `node` and keeps the
 * entry's `args`. The entry's `cmd` is checked against the asset it downloads, so a wrong command fails here too.
 *
 * Format: the ACP registry's `FORMAT.md` and `CONTRIBUTING.md` (https://github.com/agentclientprotocol/registry, read
 * 2026-11-29), whose index Zed's `zed: acp registry` reads (https://zed.dev/docs/ai/external-agents, read the same day).
 */

const entryFile = new URL('../registry/notrecode.json', import.meta.url)

/** One platform's binary distribution: what the entry says to download, then run. */
const BinaryTarget = Schema.Struct({
  archive: Schema.String,
  cmd: Schema.String,
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  sha256: Schema.optionalKey(Schema.String),
})

/** The fields of an `agent.json` this entry uses; `FORMAT.md` documents every one of them. */
const Entry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  repository: Schema.String,
  authors: Schema.Array(Schema.String),
  license: Schema.String,
  license_url: Schema.String,
  distribution: Schema.Struct({ binary: Schema.Record(Schema.String, BinaryTarget) }),
})

const Frame = Schema.Struct({
  jsonrpc: Schema.String,
  id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String })),
})
type Frame = typeof Frame.Type

const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Frame))
const Update = Schema.Struct({ sessionId: Schema.String, update: SessionUpdate })
const InitializeReply = Schema.Struct({ protocolVersion: Schema.Int, agentInfo: Schema.Struct({ name: Schema.String }) })
const SessionReply = Schema.Struct({ sessionId: Schema.String })
const PromptReply = Schema.Struct({ stopReason: Schema.String })

/** The registry's platform identifiers, mapped from the machine running the test (`FORMAT.md`, "Platform Targets"). */
const platformKey = (): string | undefined => {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? 'darwin-aarch64' : 'darwin-x86_64'
  if (process.platform === 'linux') return process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64'
  return undefined
}

describe('acp registry entry', () => {
  // Spawns the real CLI, which boots every capability before it answers `initialize`: the boot dominates the run.
  it.live(
    'the entry starts notre acp, and one prompt round-trips through the scripted model',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const file = yield* path.fromFileUrl(entryFile)
        assert.isTrue(yield* fs.exists(file), `the registry entry exists: ${file}`)
        const entry = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Entry))(yield* fs.readFileString(file))

        // What an editor needs before it downloads anything: one id, one name, a pinned version and a license.
        assert.strictEqual(entry.id, 'notrecode')
        assert.isNotEmpty(entry.name)
        assert.match(entry.version, /^\d+\.\d+\.\d+$/u)
        assert.isNotEmpty(entry.description)
        assert.isNotEmpty(entry.authors)
        // The registry's publishing rules refuse `latest`, and `license_url` must link the license text itself.
        assert.isNotEmpty(entry.license)
        assert.match(entry.license_url, /^https:\/\/\S+\/LICENSE(\.\w+)?$/u)
        for (const [platform, target] of Object.entries(entry.distribution.binary)) {
          assert.include(target.archive, `/cli/${entry.version}/`, `${platform} downloads a pinned release`)
          assert.notInclude(target.archive, '/latest', `${platform} never points at a moving 'latest'`)
          // A raw binary has nothing to extract, so the file that lands is the asset, and `cmd` names it.
          assert.strictEqual(target.cmd, `./${path.basename(target.archive)}`, `${platform} runs the asset it downloads`)
          assert.deepStrictEqual(target.args, ['acp'], `${platform} starts the ACP channel`)
          assert.match(target.sha256 ?? '', /^[0-9a-f]{64}$/u, `${platform} publishes the release's sha256`)
        }

        const machine = platformKey()
        if (machine === undefined)
          return yield* Effect.die(new Error(`notrecode publishes macOS and Linux binaries; this host is ${process.platform}/${process.arch}`))
        const target = entry.distribution.binary[machine]
        if (target === undefined) return yield* Effect.die(new Error(`the registry entry has no binary for this host (${machine})`))

        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-acp-registry-' })
        const cli = yield* builtCli
        const project = path.join(home, 'project')
        yield* fs.makeDirectory(project, { recursive: true })
        const script = path.join(home, 'turns.json')
        const answer = 'Installed from the ACP registry entry.'
        yield* fs.writeFileString(script, JSON.stringify([{ text: [answer] }]))

        return yield* Effect.scoped(
          Effect.gen(function* () {
            const stdin = yield* Queue.unbounded<Uint8Array>()
            const lines = yield* Queue.unbounded<string>()
            const diagnostics = yield* Ref.make('')
            const child = yield* ChildProcess.make('node', [cli, ...(target.args ?? [])], {
              cwd: project,
              // The installation the editor's child writes to, and the model it answers with: the scripted one.
              env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project, NOTRECODE_SCRIPTED_MODEL: script, NOTRECODE_OPEN: '0', ...target.env },
              extendEnv: true,
              killSignal: 'SIGTERM',
              forceKillAfter: '5 seconds',
              stdin: { stream: Stream.fromQueue(stdin), endOnDone: false },
            })
            yield* child.stderr.pipe(
              Stream.decodeText(),
              Stream.runForEach(text => Ref.update(diagnostics, current => `${current}${text}`)),
              Effect.forkScoped,
            )
            yield* child.stdout.pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.filter(line => line.trim().length > 0),
              Stream.runForEach(line => Queue.offer(lines, line)),
              Effect.forkScoped,
            )

            /** A frame the agent never sends is a failure that says what it wrote on stderr, never a silent timeout. */
            const nextFrame = (): Effect.Effect<Frame, Error> =>
              Effect.gen(function* () {
                const taken = yield* Queue.take(lines).pipe(Effect.timeoutOption(Duration.seconds(45)))
                if (Option.isNone(taken))
                  return yield* Effect.flatMap(Ref.get(diagnostics), text =>
                    Effect.die(new Error(`notre acp wrote no ACP frame within 45 seconds; stderr:\n${text}`)),
                  )
                return yield* decodeFrame(taken.value).pipe(
                  Effect.mapError(error => new Error(`notre acp answered with a line that is not an ACP frame (${error.message}): ${taken.value}`)),
                )
              })

            let nextId = 1
            /** Sends one ACP request and returns its response with the `session/update` notifications before it. */
            const call = (method: string, params: Schema.Json) =>
              Effect.gen(function* () {
                const id = nextId++
                yield* Queue.offer(stdin, new TextEncoder().encode(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`))
                const seen: Array<typeof SessionUpdate.Type> = []
                while (true) {
                  const frame = yield* nextFrame()
                  if (frame.id === id) return { frame, updates: seen }
                  if (frame.method !== acpMethods.sessionUpdate || frame.params === undefined) continue
                  const notification = yield* Schema.decodeUnknownEffect(Update)(frame.params)
                  seen.push(notification.update)
                }
              })

            const initialized = yield* call(acpMethods.initialize, { protocolVersion: 1, clientCapabilities: {} })
            const capabilities = yield* Schema.decodeUnknownEffect(InitializeReply)(initialized.frame.result)
            assert.strictEqual(capabilities.protocolVersion, 1)
            assert.strictEqual(capabilities.agentInfo.name, 'notrecode')

            const opened = yield* call(acpMethods.newSession, { cwd: project, mcpServers: [] })
            const { sessionId } = yield* Schema.decodeUnknownEffect(SessionReply)(opened.frame.result)

            const prompted = yield* call(acpMethods.prompt, { sessionId, prompt: [{ type: 'text', text: 'Are you there?' }] })
            const reply = yield* Schema.decodeUnknownEffect(PromptReply)(prompted.frame.result)

            assert.strictEqual(reply.stopReason, 'end_turn')
            assert.deepStrictEqual(
              prompted.updates.flatMap(update => (update.sessionUpdate === 'agent_message_chunk' ? [update.content.text] : [])),
              [answer],
            )
            return { sessionId }
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
