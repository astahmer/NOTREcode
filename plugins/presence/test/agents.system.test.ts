import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import { scriptedTurns } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M21 on the real app: each person's "Agents" choice. One real `notre serve` (a scratch home, the run's
 * shared bundle) with presence on, a one-second heartbeat, a ten-minute lease and a scripted agent. The agent heartbeats
 * on two threads the owner shared with the teammate: on "Release notes" it then answers, on "Login fix" it then writes a
 * file and its run parks on the owner's approval. Here now folds the two agents into one row. The owner picks Hidden
 * in the section's ⋯ menu: Here now lists the teammate alone, while the thread header still shows the agent that
 * waits for the owner's approval. The teammate's own view keeps the agents (her choice is her own), and on a phone the
 * owner's choice holds, since the server stores it.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/agents-{desktop,phone}-01-hidden.webp`.
 */

const CreatedThread = Schema.Struct({ id: Schema.String })

/** The page is signed in and live. */
const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

const signIn = (page: Page, link: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.goto(link))
    yield* connected(page)
  })

/** A thread's row, in its group or the folded "Empty drafts" one. */
const showRow = (page: Page, threadId: string) =>
  Effect.promise(async () => {
    const row = page.locator(`#threads li[data-thread="${threadId}"]`)
    const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
    await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
    if ((await row.count()) === 0) await folded.click()
    await row.waitFor({ state: 'attached', timeout: 30_000 })
  })

const openThread = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

const section = '[data-here-now="shown"]'
const agentsRow = `${section} [data-part="here-agents"]`
const agentEntries = `${section} li[data-here^="agent:"], ${section} li[data-here^="run:"]`
const menuButton = `${section} [data-part="here-agents-menu"]`
/** The header's face of the run that waits for the owner's approval (the runs source of `presence.list`). */
const waitingFace = '#presence-chip [data-presence="avatars"] [data-shape="square"][data-activity="waiting-approval"]'

describe('web: the "Agents" choice of presence', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Hidden takes the agents out of the owner’s Here now but keeps the one waiting for his approval in the header, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            script: scriptedTurns([
              { match: 'Review the release notes', text: ['Reading them.'], toolCalls: [{ name: 'presence_watch', params: {} }] },
              { match: 'Review the release notes', text: ['They read well.'] },
              {
                match: 'Fix the login label',
                text: ['Writing the fix.'],
                toolCalls: [
                  { name: 'presence_watch', params: {} },
                  { name: 'fs_write', params: { path: 'src/login.ts', content: "export const label = 'Log in'\n" } },
                ],
              },
              { match: 'Fix the login label', text: ['Fixed.'] },
            ]),
            plugins: {
              // Off in the shipped profile (fdd717fa76f6). A one-second heartbeat, and a lease that outlives the agent's
              // single heartbeat for the whole test.
              presence: { enabled: true, config: { heartbeatMillis: 1_000, ttlMillis: 600_000 } },
              'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default' }] } },
            },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const notes = decode(yield* call('owner', 'threads.create', { title: 'Release notes' }))
          const login = decode(yield* call('owner', 'threads.create', { title: 'Login fix' }))
          for (const thread of [notes, login]) yield* call('owner', 'threads.share', { thread: thread.id, with: 'mate' })

          const ask = (threadId: string, text: string) =>
            Effect.gen(function* () {
              yield* call('owner', 'messages.send', { thread: threadId, parts: [{ _tag: 'Text', text }] })
              yield* call('owner', 'agent.run', { threadId, wait: true })
            })
          yield* ask(notes.id, 'Review the release notes')
          yield* ask(login.id, 'Fix the login label')

          // The teammate reads the login thread.
          const mate = yield* open(desktop, 'mate')
          yield* signIn(mate, yield* loginLink('mate'))
          yield* openThread(mate, desktop, login.id)

          for (const viewport of bothViewports) {
            const owner = yield* open(viewport, `owner ${viewport.name}`)
            yield* signIn(owner, yield* loginLink('owner'))
            yield* openThread(owner, viewport, login.id)
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            yield* waitStep({
              page: owner,
              step: `the teammate in Here now (${viewport.name})`,
              locator: owner.locator(`${section} li[data-here="mate"]`),
              state: 'visible',
            })
            if (viewport.name === 'desktop') {
              // Grouped, the default: the two agents are one row.
              yield* waitStep({ page: owner, step: 'the folded agents', locator: owner.locator(agentsRow), state: 'visible' })
              assert.include(yield* Effect.promise(() => owner.locator(agentsRow).innerText()), '2 agents')
              const button = owner.locator(menuButton)
              const box = yield* Effect.promise(() => button.boundingBox())
              assert.isAtLeast(box?.height ?? 0, 24)
              yield* Effect.promise(() => button.click())
              const hidden = owner.locator('[role="menuitemradio"][data-agents-choice="hidden"]')
              yield* waitStep({ page: owner, step: 'the Agents menu', locator: hidden, state: 'visible' })
              assert.strictEqual(
                yield* Effect.promise(() => owner.locator('[role="menuitemradio"][data-agents-choice="grouped"]').getAttribute('aria-checked')),
                'true',
              )
              yield* Effect.promise(() => hidden.click())
            } else {
              const box = yield* Effect.promise(() => owner.locator(menuButton).boundingBox())
              assert.isAtLeast(box?.height ?? 0, 44, 'the ⋯ is a 44 px target on a phone')
              assert.isAtLeast(box?.width ?? 0, 44, 'the ⋯ is a 44 px target on a phone')
            }
            // Hidden: no agent in Here now, the teammate still there.
            yield* waitStep({ page: owner, step: `no agent in Here now (${viewport.name})`, locator: owner.locator(agentsRow), state: 'detached' })
            assert.strictEqual(yield* Effect.promise(() => owner.locator(agentEntries).count()), 0, 'Here now lists no agent')
            // The agent that waits for the owner's approval stays in the thread header (a phone shows the list, not the thread).
            if (viewport.name === 'desktop')
              yield* waitStep({ page: owner, step: 'the waiting agent in the header', locator: owner.locator(waitingFace).first(), state: 'attached' })
            yield* shoot(owner, `agents-${viewport.name}-01-hidden.png`)
            yield* Effect.promise(() => owner.close())
          }
          // The owner's choice is his own: the teammate still has the agents in her Here now.
          yield* waitStep({ page: mate, step: 'the agents in the teammate’s Here now', locator: mate.locator(agentsRow), state: 'visible' })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, three Chromium contexts and two scripted turns: cross-process, on a loaded machine.
      240_000,
    )
  })
})
