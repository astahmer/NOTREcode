import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, FileSystem, Path } from 'effect'
import type { Prompt } from 'effect/ai'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  ShareLinksFailure,
  shareLinksCreate,
  shareLinksDownload,
  shareLinksList,
  shareLinksOpen,
  shareLinksPreview,
  shareLinksSummarize,
} from '../src/contracts.ts'
import { shareLinksPlugin, type ShareLinksPluginOptions } from '../src/index.ts'

/**
 * Publish (multiplayer M23): a page of a range, a summary or the whole thread, previewed before it exists, with hidden
 * messages left off and every public word redacted on the server. Alice owns the installation; Bob is a member.
 */
const alice = human('alice')
const bob = human('bob')
const owner = { id: 'alice', kind: 'human' } as const
const client = '203.0.113.9'
const day = 24 * 60 * 60 * 1000

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'share-links.db')
})

/** The share-links refusal a call failed with; anything else (a schema rejection) fails the test. */
const refusal = <A, R>(effect: Effect.Effect<A, ShareLinksFailure | { readonly _tag: string }, R>) =>
  Effect.flatMap(Effect.flip(effect), error =>
    error instanceof ShareLinksFailure ? Effect.succeed(error) : Effect.die(new Error(`expected ShareLinksFailure, got ${error._tag}`)),
  )

const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

/** A test key shape `redactText` knows; never a real credential. */
const fakeKey = 'sk-proj-abcdefghijklmnop1234'

const seeded = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(withInvocation(alice))
    for (const body of ['one: the plan', `two: the key ${fakeKey} lives in /home/alice/secrets.txt`, 'three: tried the fix', 'four: it works', 'five: wrap up'])
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [text(body)] }).pipe(withInvocation(alice))

    return thread.id
  })

const scenario = (
  title: string,
  body: (kernel: KernelShape, prompts: Array<Prompt.Prompt>) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  options: ShareLinksPluginOptions = { passphraseIterations: 1_000, owner },
) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const prompts: Array<Prompt.Prompt> = []
      yield* TestClock.setTime(1_000_000)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          modelsPlugin(),
          scriptedModels({
            provider: 'scripted',
            models: ['summary'],
            price: { inputPerMillion: 1, outputPerMillion: 1 },
            turns: [{ text: [`We fixed login. The model echoed ${fakeKey} from /home/alice/x.`] }],
            onPrompt: prompt => prompts.push(prompt),
          }),
          shareLinksPlugin(options),
        ])
        yield* body(kernel, prompts)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('shareLinks.preview', () => {
  scenario('serves exactly the range minus hidden messages, redacted, and counts what redaction replaced', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const preview = yield* kernel
        .invoke(shareLinksPreview, { thread, scope: { kind: 'range', fromSeq: 2, toSeq: 4 }, hidden: [3] })
        .pipe(withInvocation(alice))

      assert.deepStrictEqual(
        preview.entries.map(entry => entry.seq),
        [2, 4],
      )
      assert.deepStrictEqual(preview.entries[0]?.lines, ['two: the key [REDACTED:api-key] lives in ~/secrets.txt'])
      assert.strictEqual(preview.secrets, 1)
      assert.strictEqual(preview.paths, 1)
      const line = preview.entries[0]?.lines[0] ?? ''
      const marked = preview.spans.map(span => `${span.kind}:${line.slice(span.start, span.end)}`)
      assert.deepStrictEqual(marked, ['secret:[REDACTED:api-key]', 'path:~'])
      assert.isFalse(JSON.stringify(preview).includes(fakeKey), 'no secret leaves the server, outline included')
      assert.deepStrictEqual(
        preview.outline.map(entry => entry.seq),
        [1, 2, 3, 4, 5],
      )
      assert.deepStrictEqual(preview.policy, { publish: 'allowed', never: true, defaultExpiryDays: 7 })
      assert.isNull(preview.label)

      const links = yield* kernel.invoke(shareLinksList, { thread, includeInactive: true }).pipe(withInvocation(alice))
      assert.lengthOf(links, 0, 'a preview creates nothing')
    }),
  )

  scenario('a summary preview is the edited text, redacted again, labelled with its editor', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const preview = yield* kernel
        .invoke(shareLinksPreview, { thread, scope: { kind: 'summary', text: `Fixed login.\n\nUsed ${fakeKey}.` } })
        .pipe(withInvocation(alice))
      assert.deepStrictEqual(preview.entries[0]?.lines, ['Fixed login.', 'Used [REDACTED:api-key].'])
      assert.strictEqual(preview.secrets, 1)
      assert.strictEqual(preview.label, 'AI summary, edited by alice')
    }),
  )

  scenario('a range whose end comes before its start is refused', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const refused = yield* refusal(kernel.invoke(shareLinksPreview, { thread, scope: { kind: 'range', fromSeq: 4, toSeq: 2 } }).pipe(withInvocation(alice)))
      assert.strictEqual(refused.reason, 'invalid')
    }),
  )
})

describe('shareLinks.create with a scope', () => {
  scenario('a range snapshot serves the previewed entries and nothing outside the range', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const selection = { thread, scope: { kind: 'range', fromSeq: 2, toSeq: 4 }, hidden: [3] } as const
      const preview = yield* kernel.invoke(shareLinksPreview, selection).pipe(withInvocation(alice))
      const created = yield* kernel.invoke(shareLinksCreate, { ...selection, mode: 'snapshot' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(created.share.scope, { kind: 'range', fromSeq: 2, toSeq: 4 })
      assert.strictEqual(created.share.expiresAt, 1_000_000 + 7 * day, 'defaultExpiryDays applies when no expiry is asked')

      const page = yield* kernel.invoke(shareLinksOpen, { token: created.token, client })
      assert.strictEqual(page.status, 200)
      for (const line of preview.entries.flatMap(entry => entry.lines)) assert.include(page.html, line)
      assert.include(page.html, '[REDACTED:api-key]')
      for (const outside of ['one: the plan', 'three: tried the fix', 'five: wrap up']) assert.notInclude(page.html, outside)
      assert.notInclude(page.html, fakeKey)
      assert.notInclude(page.html, '/home/alice')
    }),
  )

  scenario('a summary page renders the edited text redacted on the server, labelled, linking nowhere', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const created = yield* kernel
        .invoke(shareLinksCreate, { thread, mode: 'snapshot', scope: { kind: 'summary', text: `We shipped it. Key ${fakeKey} in /Users/alice/k.` } })
        .pipe(withInvocation(alice))
      assert.deepStrictEqual(created.share.scope, { kind: 'summary' })
      const page = yield* kernel.invoke(shareLinksOpen, { token: created.token, client })
      assert.include(page.html, 'AI summary, edited by alice')
      assert.include(page.html, 'We shipped it. Key [REDACTED:api-key] in ~/k.')
      assert.notInclude(page.html, fakeKey)
      assert.notInclude(page.html, '<a ')
      assert.notInclude(page.html, 'one: the plan')
    }),
  )

  scenario('a live link cannot carry a range, a summary or hidden messages', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const refused = yield* refusal(
        kernel.invoke(shareLinksCreate, { thread, mode: 'live', scope: { kind: 'range', fromSeq: 1, toSeq: 2 } }).pipe(withInvocation(alice)),
      )
      assert.strictEqual(refused.reason, 'invalid')
      const hidden = yield* refusal(kernel.invoke(shareLinksCreate, { thread, mode: 'live', hidden: [1] }).pipe(withInvocation(alice)))
      assert.strictEqual(hidden.reason, 'invalid')
    }),
  )

  scenario('never expiring is the owner’s; a member gets the default and is refused never', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const owned = yield* kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot', neverExpires: true }).pipe(withInvocation(alice))
      assert.isNull(owned.share.expiresAt)
      const preview = yield* kernel.invoke(shareLinksPreview, { thread }).pipe(withInvocation(bob))
      assert.isFalse(preview.policy.never)
      const refused = yield* refusal(kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot', neverExpires: true }).pipe(withInvocation(bob)))
      assert.strictEqual(refused.reason, 'forbidden')
      const both = yield* refusal(
        kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot', neverExpires: true, expiresInHours: 24 }).pipe(withInvocation(alice)),
      )
      assert.strictEqual(both.reason, 'invalid')
      const oneDay = yield* kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot', expiresInHours: 24 }).pipe(withInvocation(alice))
      assert.strictEqual(oneDay.share.expiresAt, 1_000_000 + day)
    }),
  )

  scenario(
    'defaultExpiryDays 0 lets anyone pick no expiry and is the default',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* seeded(kernel)
        const preview = yield* kernel.invoke(shareLinksPreview, { thread }).pipe(withInvocation(bob))
        assert.deepStrictEqual(preview.policy, { publish: 'allowed', never: true, defaultExpiryDays: 0 })
        const created = yield* kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot' }).pipe(withInvocation(alice))
        assert.isNull(created.share.expiresAt)
      }),
    { passphraseIterations: 1_000, owner, defaultExpiryDays: 0 },
  )
})

describe('publicPages', () => {
  scenario(
    '`admins` lets the owner publish and refuses a member, saying who can',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* seeded(kernel)
        const memberPolicy = yield* kernel.invoke(shareLinksPreview, { thread }).pipe(withInvocation(bob))
        assert.strictEqual(memberPolicy.policy.publish, 'admins-only')
        const refused = yield* refusal(kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot' }).pipe(withInvocation(bob)))
        assert.strictEqual(refused.reason, 'forbidden')
        assert.include(refused.hint, 'owner')
        const downloaded = yield* refusal(kernel.invoke(shareLinksDownload, { thread }).pipe(withInvocation(bob)))
        assert.strictEqual(downloaded.reason, 'forbidden')
        const owned = yield* kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot' }).pipe(withInvocation(alice))
        assert.strictEqual(owned.share.mode, 'snapshot')
      }),
    { passphraseIterations: 1_000, owner, publicPages: 'admins' },
  )

  scenario(
    '`off` refuses everyone, the owner too, and preview says so',
    kernel =>
      Effect.gen(function* () {
        const thread = yield* seeded(kernel)
        const preview = yield* kernel.invoke(shareLinksPreview, { thread }).pipe(withInvocation(alice))
        assert.strictEqual(preview.policy.publish, 'off')
        const refused = yield* refusal(kernel.invoke(shareLinksCreate, { thread, mode: 'snapshot' }).pipe(withInvocation(alice)))
        assert.strictEqual(refused.reason, 'forbidden')
        assert.include(refused.hint, 'publicPages')
      }),
    { passphraseIterations: 1_000, owner, publicPages: 'off' },
  )
})

describe('shareLinks.summarize', () => {
  scenario('redacts the messages before the model reads them, and the draft after', (kernel, prompts) =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const draft = yield* kernel
        .invoke(shareLinksSummarize, { thread, scope: { kind: 'range', fromSeq: 1, toSeq: 3 }, model: 'scripted/summary' })
        .pipe(withInvocation(alice))
      assert.strictEqual(draft.model, 'scripted/summary')
      assert.include(draft.text, 'We fixed login.')
      assert.notInclude(draft.text, fakeKey)
      assert.notInclude(draft.text, '/home/alice')
      assert.lengthOf(prompts, 1)
      const sent = JSON.stringify(prompts[0])
      assert.include(sent, 'one: the plan')
      assert.include(sent, '[REDACTED:api-key]')
      assert.notInclude(sent, fakeKey)
      assert.notInclude(sent, '/home/alice')
      assert.notInclude(sent, 'four: it works', 'only the selected range reaches the model')
    }),
  )

  scenario('a summary scope cannot be summarized again', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const refused = yield* refusal(
        kernel.invoke(shareLinksSummarize, { thread, scope: { kind: 'summary', text: 'x' }, model: 'scripted/summary' }).pipe(withInvocation(alice)),
      )
      assert.strictEqual(refused.reason, 'invalid')
    }),
  )
})

describe('shareLinks.download', () => {
  scenario('is the same static page: no script, inline style, redacted, nothing created', kernel =>
    Effect.gen(function* () {
      const thread = yield* seeded(kernel)
      const file = yield* kernel.invoke(shareLinksDownload, { thread, scope: { kind: 'range', fromSeq: 2, toSeq: 2 } }).pipe(withInvocation(alice))
      assert.match(file.filename, /^fix-login-\d{4}-\d{2}-\d{2}\.html$/)
      assert.include(file.html, '<style>')
      assert.notInclude(file.html, '<script')
      assert.notInclude(file.html, 'http-equiv="refresh"')
      assert.include(file.html, '[REDACTED:api-key]')
      assert.notInclude(file.html, fakeKey)
      assert.notInclude(file.html, 'one: the plan')
      const links = yield* kernel.invoke(shareLinksList, { thread, includeInactive: true }).pipe(withInvocation(alice))
      assert.lengthOf(links, 0)
    }),
  )

  scenario('names the file from the redacted title: no key or home path reaches the saved file name', kernel =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(threadsCreate, { title: `Rotate ${fakeKey} in /home/alice/app` }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: created.id, parts: [text('done')] }).pipe(withInvocation(alice))
      const file = yield* kernel.invoke(shareLinksDownload, { thread: created.id }).pipe(withInvocation(alice))
      assert.notInclude(file.filename, 'abcdefghijklmnop1234')
      assert.notInclude(file.filename, 'alice')
      assert.match(file.filename, /^rotate-redacted-api-key-in-app-\d{4}-\d{2}-\d{2}\.html$/)
    }),
  )
})
