import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { instructionsPlugin, instructionsResolve } from '@notrecode/instructions'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { outputStylesBuiltin, OutputStylesConfig } from '../src/builtin.ts'
import { outputStylesGet, outputStylesList } from '../src/contracts.ts'
import { outputStylesPlugin } from '../src/plugin.ts'

class TrustUnreadable extends Schema.TaggedError<TrustUnreadable>()('TrustUnreadable', { reason: Schema.String }) {}

const fixtureTrustStatus = defineOperation({
  id: 'trust.status',
  kind: 'query',
  description: 'Whether a project directory is trusted; the fixture the output-styles tests drive.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ project: Schema.String, status: Schema.Literals(['trusted', 'untrusted', 'changed']) }),
  error: TrustUnreadable,
})

type Verdict = 'trusted' | 'untrusted' | 'changed' | undefined

/** A `trust.status` peer: a verdict, or `undefined` for a trust store that cannot be read. */
const trustPeer = (verdict: Verdict) =>
  definePlugin({
    id: 'output-styles-trust-peer',
    version: '0.0.0',
    operations: [fixtureTrustStatus],
    setup: Effect.succeed([
      contribute(fixtureTrustStatus).impl({
        name: 'fixture',
        run: input =>
          verdict === undefined
            ? Effect.fail(new TrustUnreadable({ reason: 'the trust store is unreadable' }))
            : Effect.succeed({ project: input.project ?? '', status: verdict }),
      }),
    ]),
  })

/** A base plugin that registers `tools.exposed`, so fixture exposures register in a kernel with no runtime. */
const toolsBase = definePlugin({
  id: 'output-styles-tools-base',
  version: '0.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const tree = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-output-styles-' })
    for (const [relative, content] of Object.entries(files)) {
      const full = path.join(root, relative)
      yield* fs.makeDirectory(path.dirname(full), { recursive: true })
      yield* fs.writeFileString(full, content)
    }

    return { root, home: path.join(root, 'home'), project: path.join(root, 'project') }
  })

const userStyle = '---\nname: calm\ndescription: Keep the tone measured.\n---\n\nStart with what matters and leave the drama out.\n'
const projectStyle = '---\nname: review\ndescription: Review with a checklist.\n---\n\nWalk the checklist and name each file.\n'
const projectCalm = '---\nname: calm\ndescription: Project calm.\n---\n\nProject version of the calm style.\n'

const scratch = (files: Readonly<Record<string, string>> = {}) =>
  tree({
    'home/.claude/output-styles/calm.md': userStyle,
    'project/.git/HEAD': '',
    'project/.claude/output-styles/review.md': projectStyle,
    'project/.claude/output-styles/calm.md': projectCalm,
    ...files,
  })

describe('output styles', () => {
  it.effect('lists built-in, user and project styles with project winning a name, and reads one with its body', () =>
    Effect.gen(function* () {
      const { home, project } = yield* scratch()
      const kernel = yield* makeKernel([trustPeer('trusted'), outputStylesPlugin({ home, project })])
      const listed = yield* kernel.invoke(outputStylesList, {})
      const byName = new Map(listed.styles.map(style => [style.name, style]))

      assert.strictEqual(byName.get('concise')?.origin, 'builtin')
      assert.isNull(byName.get('concise')?.path)
      assert.strictEqual(byName.get('calm')?.origin, 'project')
      assert.strictEqual(byName.get('calm')?.description, 'Project calm.')
      assert.strictEqual(byName.get('review')?.origin, 'project')
      assert.isTrue(byName.get('review')?.path?.endsWith('/project/.claude/output-styles/review.md'))
      assert.deepStrictEqual(listed.diagnostics, [])

      const review = yield* kernel.invoke(outputStylesGet, { name: 'review' })
      assert.deepInclude(review, {
        name: 'review',
        description: 'Review with a checklist.',
        origin: 'project',
        content: 'Walk the checklist and name each file.',
      })

      const filtered = yield* kernel.invoke(outputStylesList, { query: 'checklist' })
      assert.deepStrictEqual(
        filtered.styles.map(style => style.name),
        ['review'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('reads project styles only when the runtime trusts the project, and says why it skipped them', () =>
    Effect.gen(function* () {
      const { home, project } = yield* scratch()
      const untrusted = yield* makeKernel([trustPeer('untrusted'), outputStylesPlugin({ home, project })])
      const listed = yield* untrusted.invoke(outputStylesList, {})
      const names = listed.styles.map(style => style.name)

      assert.notInclude(names, 'review', 'an untrusted project’s style is not loaded')
      assert.strictEqual(listed.styles.find(style => style.name === 'calm')?.origin, 'user', 'the user style still applies')
      assert.isTrue(
        listed.diagnostics.some(note => note.includes('not trusted') && note.includes('notre trust')),
        'the note names the trust command',
      )
      const missing = yield* Effect.flip(untrusted.invoke(outputStylesGet, { name: 'review' }))
      assert.strictEqual(missing._tag, 'OutputStyleNotFound')
      assert.include(missing.hint, 'output-styles list')

      // A kernel with no trust model at all trusts nothing: project styles stay out.
      const modelless = yield* makeKernel([outputStylesPlugin({ home, project })])
      const modellessList = yield* modelless.invoke(outputStylesList, {})
      assert.notInclude(
        modellessList.styles.map(style => style.name),
        'review',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('joins the picked style’s body to instructions.resolve, with the project style only when trusted and unchanged', () =>
    Effect.gen(function* () {
      const { home, project } = yield* scratch()
      const kernel = yield* makeKernel([instructionsPlugin({ home }), trustPeer('trusted'), outputStylesPlugin({ home, project, style: 'review' })])
      const resolved = yield* kernel.invoke(instructionsResolve, { cwd: project })
      const style = resolved.documents.find(document => document.path === 'notrecode:output-style:review')
      assert.deepInclude(style, {
        path: 'notrecode:output-style:review',
        scope: 'project',
        content: 'Walk the checklist and name each file.',
        reason: { _tag: 'Contributed', plugin: 'output-styles' },
      })
      assert.isUndefined(
        resolved.documents.find(document => document.path === 'notrecode:output-style:concise'),
        'only the picked style joins the prompt',
      )

      const off = yield* makeKernel([instructionsPlugin({ home }), trustPeer('trusted'), outputStylesPlugin({ home, project })])
      const plain = yield* off.invoke(instructionsResolve, { cwd: project })
      assert.isUndefined(plain.documents.find(document => document.path.startsWith('notrecode:output-style:')))

      const untrusted = yield* makeKernel([instructionsPlugin({ home }), trustPeer('untrusted'), outputStylesPlugin({ home, project, style: 'review' })])
      const denied = yield* untrusted.invoke(instructionsResolve, { cwd: project })
      assert.isUndefined(denied.documents.find(document => document.path.startsWith('notrecode:output-style:')))

      const missing = yield* makeKernel([instructionsPlugin({ home }), trustPeer('trusted'), outputStylesPlugin({ home, project, style: 'nope' })])
      const unchanged = yield* missing.invoke(instructionsResolve, { cwd: project })
      assert.isUndefined(unchanged.documents.find(document => document.path.startsWith('notrecode:output-style:')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('treats none and default as no style and notes a configured style that does not exist', () =>
    Effect.gen(function* () {
      const { home, project } = yield* scratch()
      for (const style of ['', 'none', 'default']) {
        const kernel = yield* makeKernel([trustPeer('trusted'), outputStylesPlugin({ home, project, style })])
        const listed = yield* kernel.invoke(outputStylesList, {})
        assert.isFalse(
          listed.diagnostics.some(note => note.includes('was not found')),
          `${style || 'empty'} is no style`,
        )
      }
      const broken = yield* makeKernel([trustPeer('trusted'), outputStylesPlugin({ home, project, style: 'nope' })])
      const listed = yield* broken.invoke(outputStylesList, {})
      assert.isTrue(listed.diagnostics.some(note => note.includes('"nope"') && note.includes('was not found')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('falls back to the file name and first line without front matter, and skips an empty body with a note', () =>
    Effect.gen(function* () {
      const { home, project } = yield* scratch({
        'home/.claude/output-styles/quiet.md': 'Speak quietly.\nSay less than you think you should.\n',
        'home/.claude/output-styles/empty.md': '---\nname: empty\ndescription: Nothing here.\n---\n',
      })
      const kernel = yield* makeKernel([trustPeer('trusted'), outputStylesPlugin({ home, project })])
      const listed = yield* kernel.invoke(outputStylesList, {})
      const quiet = listed.styles.find(style => style.name === 'quiet')

      assert.strictEqual(quiet?.description, 'Speak quietly.')
      assert.isTrue(listed.diagnostics.some(note => note.includes('empty.md') && note.includes('empty body')))
      const detail = yield* kernel.invoke(outputStylesGet, { name: 'quiet' })
      assert.strictEqual(detail.content, 'Speak quietly.\nSay less than you think you should.')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('exposes both queries to the CLI, MCP and the palette', () =>
    Effect.gen(function* () {
      const { home, project } = yield* scratch()
      const kernel = yield* makeKernel([toolsBase, trustPeer('trusted'), outputStylesPlugin({ home, project })])
      const exposed = yield* kernel.invoke(toolsExposed, {})
      const ours = exposed.filter(
        (entry): entry is Extract<typeof entry, { readonly _tag: 'Tool' }> =>
          entry._tag === 'Tool' && (entry.operation === 'outputStyles.list' || entry.operation === 'outputStyles.get'),
      )

      assert.deepStrictEqual(
        ours.map(entry => [entry.operation, entry.cli?.positional ?? []]),
        [
          ['outputStyles.list', ['query']],
          ['outputStyles.get', ['name']],
        ],
      )
      assert.isTrue(ours.every(entry => entry.render?._tag === 'Text'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('is off by default and its style setting accepts a name or nothing', () => {
    assert.isFalse(outputStylesBuiltin.enabledByDefault)
    assert.deepStrictEqual(Schema.decodeUnknownSync(OutputStylesConfig)({}), {})
    assert.isTrue(Schema.is(OutputStylesConfig)({ style: 'concise' }))
    assert.isFalse(Schema.is(OutputStylesConfig)({ style: 42 }))
  })
})
