import { assert, describe, it } from '@effect/vitest'
import type { ModelRequest } from '@notrecode/models/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { chatBridgeChannelsAdd, chatBridgeChannelsSet, chatBridgeLinksList, chatBridgeLinksPlan, chatBridgeLinksVerdict } from '../src/index.ts'
import { ChatLinks } from '../src/links.ts'
import { serving, session } from './harness.ts'

/**
 * Multiplayer M45 (VISION §6 item 28): a links verdict that says yes becomes a draft plan a person can land. The bridge
 * writes `plans/inbox/<entry>.md` into the project and names it in the entry; it never commits, branches or pushes.
 */
const owner = 'discord-owner'
const timeout = 20_000
const post = { id: 'dump-1', place: 'channel-2', guild: 'guild-1', authorId: owner, authorName: 'owner', text: 'look: https://github.com/vercel/chat' }

/** The scout: a `planned` verdict on the first entry, then a plan drafted from it, then done. */
const scout = (request: ModelRequest) => {
  const seen = JSON.stringify(request.messages)
  const thread = /thread \\"([^\\]+)\\"/u.exec(seen)?.[1] ?? ''
  const entry = /- (\d{4}-\d\d-\d\d-[a-z0-9-]+): /u.exec(seen)?.[1] ?? ''
  if (seen.includes('plan-0')) return { text: ['done'] }
  if (seen.includes('verdict-0'))
    return {
      toolCalls: [
        {
          id: 'plan-0',
          name: 'chatBridge_links_plan',
          params: {
            thread,
            entry,
            goal: 'Render chat posts through one adapter seam.',
            steps: ['Read its renderer.', 'Sketch the seam in plugins/chat-bridge.'],
          },
        },
      ],
    }
  return {
    toolCalls: [
      {
        id: 'verdict-0',
        name: 'chatBridge_links_verdict',
        params: { thread, entry, status: 'planned', reason: 'the seam our adapter needs', summary: 'A chat SDK with one renderer.' },
      },
    ],
  }
}

const tools = ['chatBridge.links.verdict', 'chatBridge.links.plan']

describe('a plan drafted from a links verdict', () => {
  it.live(
    'the agent drafts plans/inbox/<entry>.md from a planned verdict, the entry names it, and nothing is committed',
    () =>
      session({ script: scout, agents: [{ id: 'scout', systemPrompt: 'You are the scout.', tools }] }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-links-plan-' })
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeChannelsAdd, { channels: ['channel-2'], mode: 'links' })
          yield* kernel.invoke(chatBridgeChannelsSet, { channel: 'channel-2', profile: 'scout', project })
          yield* chat.say(post)
          yield* chat.nextPost
          assert.include((yield* chat.nextPost).text, 'done')
          const [link] = (yield* kernel.invoke(chatBridgeLinksList, {})).links
          assert.strictEqual(link?.status, 'planned')
          assert.strictEqual(link?.plan, `plans/inbox/${link?.entry}.md`)
          const plan = yield* fs.readFileString(path.join(project, 'plans/inbox', `${link?.entry}.md`))
          assert.include(plan, 'Render chat posts through one adapter seam.')
          assert.include(plan, '1. Read its renderer.')
          assert.include(plan, '2. Sketch the seam in plugins/chat-bridge.')
          assert.include(plan, '<https://github.com/vercel/chat>')
          assert.include(plan, 'Draft')
          const entry = yield* fs.readFileString(path.join(project, ChatLinks.directory, `${link?.entry}.md`))
          assert.include(entry, `- Plan: plans/inbox/${link?.entry}.md`)
          assert.isFalse(yield* fs.exists(path.join(project, '.git')), 'no repository was made, nothing committed')
        }),
      ),
    timeout,
  )

  it.live(
    'is refused for a link still an idea or rejected, and says to record a yes first; answers the commands a person lands it with',
    () =>
      session({ script: () => ({ text: ['ok'] }), agents: [{ id: 'scout', systemPrompt: 'You are the scout.' }] }, ({ kernel, chat }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-links-plan-' })
          yield* serving(kernel)
          yield* kernel.invoke(chatBridgeChannelsAdd, { channels: ['channel-2'], mode: 'links' })
          yield* kernel.invoke(chatBridgeChannelsSet, { channel: 'channel-2', profile: 'scout', project })
          yield* chat.say(post)
          yield* chat.nextPost
          yield* chat.nextPost
          const [link] = (yield* kernel.invoke(chatBridgeLinksList, {})).links
          const input = { thread: link?.thread ?? '', entry: link?.entry ?? '', goal: 'A goal.', steps: ['One step.'] as const }
          const idea = yield* Effect.flip(kernel.invoke(chatBridgeLinksPlan, input))
          assert.strictEqual(idea._tag, 'ChatBridgeRefused')
          if (idea._tag === 'ChatBridgeRefused') assert.include(idea.hint, 'chatBridge.links.verdict')
          yield* kernel.invoke(chatBridgeLinksVerdict, { thread: input.thread, entry: input.entry, status: 'rejected', reason: 'no', summary: 'Not for us.' })
          assert.strictEqual((yield* Effect.flip(kernel.invoke(chatBridgeLinksPlan, input)))._tag, 'ChatBridgeRefused')
          assert.isFalse(yield* fs.exists(path.join(project, 'plans')), 'no plan file for a no')
          yield* kernel.invoke(chatBridgeLinksVerdict, { thread: input.thread, entry: input.entry, status: 'adopted', reason: 'yes', summary: 'Take it.' })
          const drafted = yield* kernel.invoke(chatBridgeLinksPlan, input)
          assert.strictEqual(drafted.file, path.join(project, 'plans/inbox', `${input.entry}.md`))
          assert.strictEqual(drafted.link.plan, `plans/inbox/${input.entry}.md`)
          assert.isTrue(drafted.land.some(line => line.startsWith('git switch -c ')))
          assert.isTrue(drafted.land.some(line => line.startsWith('git commit ')))
          const again = yield* kernel.invoke(chatBridgeLinksVerdict, {
            thread: input.thread,
            entry: input.entry,
            status: 'adopted',
            reason: 'still yes',
            summary: 'Take it.',
          })
          assert.strictEqual(again.link.plan, `plans/inbox/${input.entry}.md`, 'a later verdict keeps the plan')
        }),
      ),
    timeout,
  )

  it('the research request asks for a plan when the verdict is a yes', () => {
    const request = ChatLinks.researchRequest({ thread: 't1', links: [] })
    assert.include(request, 'chatBridge.links.plan')
  })
})
