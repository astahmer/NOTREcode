import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { local } from '@notrecode/runtime'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { skillsGet, skillsList } from '../src/contracts.ts'

const asPerson: Invocation = { participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'corr-local' }

/** The one seam slash skills contribute to, without starting the agent loop or a model. */
const injectProbe = defineOperation({
  id: 'agent.context.inject',
  kind: 'query',
  description: 'Test probe: the collected runtime context.',
  input: Schema.Struct({ threadId: Schema.String, agent: Schema.String, step: Schema.Int }),
  output: Schema.Array(Schema.Struct({ kind: Schema.String, key: Schema.String, text: Schema.String, source: Schema.String })),
})
const probePlugin = definePlugin({
  id: 'context-probe',
  version: '1.0.0',
  operations: [injectProbe],
  setup: Effect.succeed([
    contribute(injectProbe).impl({
      name: 'empty',
      run: () => Effect.succeed([]),
    }),
  ]),
})

const writeText = (file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, text)
  })

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-claude-commands-' })
  const home = path.join(root, 'home')
  const userHome = path.join(root, 'user')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })

  return { root, home, userHome, project, claudeHome: path.join(userHome, '.claude') }
})

const writeHelloCommand = (dirs: { readonly claudeHome: string }) =>
  writeText(
    `${dirs.claudeHome}/commands/hello.md`,
    [
      '---',
      'description: Say hello to someone.',
      'argument-hint: <name>',
      'allowed-tools: Read, Bash',
      'model: sonnet',
      '---',
      'Greet $ARGUMENTS (first: $1, second: $2).',
      '',
    ].join('\n'),
  )

const writeProjectCommands = (dirs: { readonly project: string }) =>
  writeText(`${dirs.project}/.claude/commands/git/commit.md`, ['---', 'description: Commit with a message.', '---', 'Commit with $ARGUMENTS.', ''].join('\n'))

const session = <A, E>(
  dirs: { readonly home: string; readonly userHome: string; readonly project: string; readonly claudeHome: string },
  config: Schema.Json,
  use: Effect.Effect<A, E, Kernel>,
) =>
  Effect.gen(function* () {
    yield* writeText(`${dirs.home}/config.json`, `${JSON.stringify(config)}\n`)
    const environment = Layer.mergeAll(
      NodeServices.layer,
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home, HOME: dirs.userHome, CLAUDE_CONFIG_DIR: dirs.claudeHome } })),
    )
    return yield* use.pipe(
      Effect.provide(
        local({
          project: dirs.project,
          pluginLoad: 'off',
          // The probe stands in for the agent loop, so the real plugin must stay out of this generation.
          builtins: distribution => distribution.filter(entry => entry.id !== 'agent-loop'),
          plugins: [probePlugin],
        }).pipe(Layer.provideMerge(environment)),
      ),
    )
  })

const withCommands = (on: boolean) => ({
  trust: { default: 'trusted' },
  plugins: { builtin: { skills: { config: { claudeCommands: on } } } },
})

describe('Claude Code custom commands', () => {
  it.live(
    'the claudeCommands setting off loads no command files',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHelloCommand(dirs)
        yield* writeProjectCommands(dirs)
        yield* session(
          dirs,
          withCommands(false),
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = yield* kernel.invoke(skillsList, {})
            assert.isUndefined(listed.find(skill => skill.name === 'hello'))
            assert.isUndefined(listed.find(skill => skill.name === 'git:commit'))
            const failed = yield* Effect.flip(kernel.invoke(skillsGet, { name: 'hello' }))
            assert.strictEqual(failed._tag, 'SkillNotFound')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'a command runs as /name with $ARGUMENTS and $1, and subfolders become /folder:name',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHelloCommand(dirs)
        yield* writeProjectCommands(dirs)
        yield* session(
          dirs,
          withCommands(true),
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const hello = yield* kernel.invoke(skillsGet, { name: 'hello' })
            assert.strictEqual(hello.origin, 'installed')
            assert.strictEqual(hello.description, 'Say hello to someone.')
            assert.strictEqual(hello.argumentHint, '<name>')
            assert.deepStrictEqual(hello.allowedTools, ['Read', 'Bash'])
            assert.strictEqual(hello.model, 'sonnet')
            assert.strictEqual(hello.instructions, 'Greet $ARGUMENTS (first: $1, second: $2).')

            const commit = yield* kernel.invoke(skillsGet, { name: 'git:commit' })
            assert.strictEqual(commit.origin, 'project')
            assert.strictEqual(commit.description, 'Commit with a message.')
            assert.strictEqual(commit.instructions, 'Commit with $ARGUMENTS.')
            assert.include(
              (yield* kernel.invoke(skillsList, {})).map(skill => skill.name),
              'git:commit',
            )

            const thread = yield* kernel.invoke(threadsCreate, { title: 'commands' })
            const send = (text: string) =>
              kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(asPerson))
            yield* send('/hello Ada Lovelace')
            yield* send('/git:commit Fix the login bug')

            const entries = yield* kernel.invoke(injectProbe, { threadId: thread.id, agent: 'default', step: 1 })
            const texts = entries
              .filter(entry => entry.kind === 'skill-loaded')
              .map(entry => entry.text)
              .join('\n')
            assert.include(texts, 'Greet Ada Lovelace (first: Ada, second: Lovelace).')
            assert.include(texts, 'Commit with Fix the login bug.')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'an untrusted project loads no .claude/commands, while the user home commands still load',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeHelloCommand(dirs)
        yield* writeProjectCommands(dirs)
        // A file under .notrecode/ makes the project require trust, and no grant was stored.
        yield* writeText(`${dirs.project}/.notrecode/config.json`, '{}\n')
        yield* session(
          dirs,
          {
            plugins: { builtin: { skills: { config: { claudeCommands: true } } } },
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.strictEqual((yield* kernel.invoke(skillsGet, { name: 'hello' })).origin, 'installed')
            const failed = yield* Effect.flip(kernel.invoke(skillsGet, { name: 'git:commit' }))
            assert.strictEqual(failed._tag, 'SkillNotFound')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
