import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { closeStatus, fill, openSession, openStatus, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A long list of subagents in a real browser, since only a layout shows it (owner 2026-12-23: "section title should be
 * sticky inside the container"): the title of the group under the reader stays at the top while its rows scroll, and a row
 * reached from the keyboard stops under it. Under a turn the list scrolls in its own box; in Status the Status box is what
 * scrolls, so there is one scroll and not two.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/delegation/artifacts/turn-subagents/groups-{turn,status}-{desktop,phone}.webp`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const working = ['Trace the slow boot', 'Check the phone dock']
const counted = [
  'Read the release notes',
  'Map the settings',
  'Count the retries',
  'List the open flags',
  'Check the icons',
  'Sort the imports',
  'Read the queue log',
  'Name the slow tests',
  'Check the links',
  'Count the panels',
  'Find dead styles',
  'Read the crash report',
  'Check the shortcuts',
  'List the old drafts',
]
const summary = '16 subagents · 2 running · 14 finished'

/** Where the list stands once its last group is scrolled halfway: measured in one go, so nothing moves in between. */
const measure = (page: Page, list: string) =>
  Effect.promise(() =>
    page
      .locator(list)
      .first()
      .evaluate(element => {
        const scrolls = (at: Element) => at.scrollHeight > at.clientHeight + 1 && ['auto', 'scroll'].includes(getComputedStyle(at).overflowY)
        const group = element.querySelector('[data-part="group"][data-state="finished"]')
        const title = group?.firstElementChild
        const rows = [...(group?.querySelectorAll<HTMLElement>('[data-turn-subagent]') ?? [])]
        const inside: Array<Element> = []
        for (let at: Element | null = title ?? null; at !== null && !at.matches('#messages, [data-part="conversation"]'); at = at.parentElement)
          if (scrolls(at)) inside.push(at)
        const box = inside[0]
        if (title === undefined || title === null || box === undefined) return { boxes: inside.length }
        const top = (at: Element) => at.getBoundingClientRect().top
        rows[7]?.scrollIntoView({ block: 'center' })
        const held = title.getBoundingClientRect()
        // The Status sheet of a phone keeps its own title over the list's.
        const over = box.querySelector(':scope > :has(> [aria-label="Close Status"])')?.getBoundingClientRect().height ?? 0
        // Read together with the title, before the focus steps below, which may scroll the conversation too.
        const gap = Math.round(held.top - box.getBoundingClientRect().top - over)
        const shown = document.elementFromPoint(held.left + 20, held.top + held.height / 2)
        const passed = rows.filter(row => top(row) < held.top).length
        const reached = rows[3]
        reached?.focus()
        const focusedUnderTitle = reached !== undefined && document.activeElement === reached && top(reached) >= title.getBoundingClientRect().bottom - 1
        // Shift+Tab from the group's last row back to its first: each focus scrolls only as far as the browser needs, so a
        // row it leaves under the sticky title is one a keyboard reader cannot see.
        rows.at(-1)?.scrollIntoView({ block: 'end' })
        const covered: Array<string> = []
        for (const row of [...rows].reverse()) {
          row.focus()
          const bottom = title.getBoundingClientRect().bottom
          if (top(row) < bottom - 1)
            covered.push(`"${(row.textContent ?? '').trim().slice(0, 40)}" top ${Math.round(top(row))} px, its title's bottom ${Math.round(bottom)} px`)
        }
        return {
          boxes: inside.length,
          gap,
          onTop: shown !== null && title.contains(shown),
          passed,
          boxHeight: Math.round(box.getBoundingClientRect().height),
          focusedUnderTitle,
          covered,
        }
      }),
  )

const sees = (at: string, found: Effect.Success<ReturnType<typeof measure>>, most: number) => {
  assert.strictEqual(found.boxes, 1, `${at}: one box scrolls the list`)
  assert.isAtMost(Math.abs(found.gap ?? 99), 2, `${at}: the group's title is at the top of its box`)
  assert.isTrue(found.onTop, `${at}: no row is drawn over the title`)
  assert.isAbove(found.passed ?? 0, 0, `${at}: rows have scrolled past the title`)
  assert.isAtMost(found.boxHeight ?? 9_999, most, `${at}: the box leaves the thread in sight`)
  assert.isTrue(found.focusedUnderTitle, `${at}: a row reached from the keyboard stops under the title`)
  const hidden = found.covered ?? []
  assert.strictEqual(hidden.length, 0, `${at}: rows focused from the last back to the first stop under the group's title: ${hidden.join('; ')}`)
}

describe('web: a long list of subagents', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect.each(viewports)(
      "$name: a group's title stays in view while its rows scroll, under a turn and in Status",
      viewport =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const gates = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-turn-subagents-sticky-' })
          const gate = (name: string) => path.join(gates, name)
          const held = (name: string) => ({
            name: 'shell_run',
            params: { command: `while [ ! -e ${gate(name)} ] && [ -d ${gates} ]; do sleep 0.2; done; echo released` },
          })
          const script = JSON.stringify([
            {
              match: 'Clean up the week',
              toolCalls: [{ name: 'agent_delegate', params: { tasks: [...working, ...counted].map(name => ({ task: name, agent: 'worker', title: name })) } }],
            },
            { match: 'Clean up the week', toolCalls: [held('turn')] },
            ...Array.from({ length: 20 }, () => ({ match: 'Clean up the week', text: ['Split between sixteen.'] })),
            ...working.flatMap(name => [
              { match: name, toolCalls: [held('work')] },
              { match: name, text: ['Done.'] },
            ]),
            ...counted.map(name => ({ match: name, text: ['Nothing to change.'] })),
          ])
          const { open, invoke, pageErrors, paths } = yield* openSession(script, {
            devArgs: ['--project', path.resolve(import.meta.dirname, '..')],
            artifacts: `${import.meta.dirname}/../artifacts`,
          })
          // Set one by one: each starts the plugin again.
          for (const [key, value] of [
            ['delegation.maxChildren', 32],
            ['delegation.maxTasksPerCall', 32],
            ['delegation.handbackAdvice', 'off'],
            ['approvals.mode', 'full-access'],
            // A held command stays in its turn, however slow the host.
            ['tools.shellDetachAfterMs', 0],
          ] as const)
            yield* invoke('config.set', { key, value })
          yield* invoke('config.set', {
            key: 'agent-loop.agents',
            value: [
              { id: 'default', tools: ['shell.run', 'agent.delegate'], model: 'scripted/default' },
              { id: 'worker', tools: ['shell.run'], model: 'scripted/default' },
            ],
          })
          const page = yield* open(viewport)
          yield* fill(page, '#message-draft', 'Clean up the week')
          yield* press(page, '#message-draft', 'Enter')

          const most = Math.ceil(viewport.height * 0.4)
          const header = (list: string, open: boolean) => `${list} [data-part="summary"][aria-label="${summary}"][aria-expanded="${String(open)}"]`
          // Status names every subagent of the turn at work, and only the running ones once it ended: so Status comes first.
          const docked = '[data-ui-item="delegation.subagents"] [data-turn-subagents]'
          yield* openStatus(page)
          yield* seeVisible(page, header(docked, false), 60_000)
          yield* press(page, header(docked, false), 'Enter')
          yield* seeVisible(page, header(docked, true))
          // A phone's Status is a sheet of up to seven tenths of the window.
          sees(`${viewport.name}, in Status`, yield* measure(page, docked), viewport.touch === true ? Math.ceil(viewport.height * 0.7) : most)
          yield* paths.shoot(page, `turn-subagents/groups-status-${viewport.name}.png`)
          yield* press(page, header(docked, true), 'Enter')
          yield* seeVisible(page, header(docked, false))
          // Closed, so it covers nothing of the turn's own list: a phone's sheet by its button, a desktop's by the composer's.
          if (viewport.touch === true) yield* closeStatus(page)
          else {
            yield* press(page, '[data-ui-item="core:status"] button', 'Enter')
            yield* seeAttached(page, '[data-ui-item="core:status"] button[aria-expanded="false"]')
          }

          yield* fs.writeFileString(gate('turn'), '')
          yield* seeText(page, '#messages', 'Split between sixteen.')
          const turn = '[data-turn-subagents-run]'
          yield* seeVisible(page, header(turn, false), 60_000)
          yield* press(page, header(turn, false), 'Enter')
          yield* seeVisible(page, header(turn, true))
          sees(`${viewport.name}, under the turn`, yield* measure(page, turn), Math.min(most, 400))
          yield* paths.shoot(page, `turn-subagents/groups-turn-${viewport.name}.png`)
          yield* fs.writeFileString(gate('work'), '')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, and seventeen scripted turns.
      180_000,
    )
  })
})
