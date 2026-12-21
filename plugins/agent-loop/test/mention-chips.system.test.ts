import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { composerValue, fill, notreCli, openSession, platform, press, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner rounds 11 and 13 (r11-img1, r13-img14/15): the composer showed `@thread:f10d4d36-… @skill:… @agent:… @file:…` as
 * raw text, then as grey boxes as wide as those tokens. Each picked reference now reads as DSH's inline reference, at its
 * own width — accent text with an icon: a thread's title, `/` and a skill's name, `@` and an agent's name in its colour, a
 * file's name — while the draft keeps the tokens the agent reads, and each kind has its own hover card and click.
 * Backspace takes a reference whole and Undo puts it back, the references come back with the draft after a reload, and
 * the sent message draws them the same way. `NOTRECODE_SCREENSHOTS=1` writes `plugins/agent-loop/artifacts/mention-chips/*-{desktop,phone}.png`
 * next to DSH's (`00-dsh-reference.webp`).
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const answer = { text: ['Read them all.'] }
const script = JSON.stringify([answer])

const field = '#message-draft'
const menu = '#mentions'

const draft = (page: Page) => Effect.promise(() => composerValue(page.locator(field)))

/** Types `query` after what the field holds, waits for the row of `kind` showing `label`, and takes it with Enter. */
const pick = (page: Page, input: { readonly query: string; readonly kind: string; readonly label: string }) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(field).pressSequentially(input.query, { delay: 15 }))
    // A list still answering an earlier draft takes no key: Enter would send. Wait for the list that answers this one.
    yield* Effect.promise(() =>
      page.locator(`${menu}[aria-busy="false"] [data-mention="${input.kind}"][data-active="true"]`, { hasText: input.label }).waitFor({ timeout: 15_000 }),
    )
    yield* press(page, field, 'Enter')
    yield* Effect.promise(() => page.locator(menu).waitFor({ state: 'detached', timeout: 10_000 }))
  })

/** The chips a container draws: their kind and state. */
const chipsIn = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(`${selector} [data-mention-chip]`).evaluateAll(found =>
      found.map(node => ({
        kind: node.getAttribute('data-mention-chip'),
        state: node.getAttribute('data-state'),
      })),
    ),
  )

const Created = Schema.Struct({ id: Schema.String })

/** Long enough that its chip cuts at 240 px: plans/17 W19, a long chip pushed a phone's bubble past the screen's edge. */
const otherTitle = 'Fix the login flow before a long reference chip runs off a phone'

describe('web: picked @ references are chips', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'picks a thread, a skill, an agent and a file as chips; Backspace and Undo; a reload; the sent message draws the same chips',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          // One session per viewport: a page restores the layout the last one left (its dock tabs), and a phone shows one pane.
          yield* Effect.forEach(
            viewports,
            viewport =>
              Effect.gen(function* () {
                // A plain project folder (no VCS, so no Jujutsu pane takes a phone's one pane) with a file deep enough to show a folder.
                const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-chips-project-' })
                yield* fs.makeDirectory(path.join(project, 'apps', 'web', 'src', 'web', 'views'), { recursive: true })
                yield* fs.writeFileString(path.join(project, 'apps', 'web', 'src', 'web', 'views', 'mention-chips.ts'), 'export {}\n')
                yield* fs.writeFileString(path.join(project, 'README.md'), '# chips\n')
                const { open, home, paths, pageErrors } = yield* openSession(script, {
                  devArgs: ['--project', project],
                  artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
                })
                const skill = path.join(home, 'skills', 'release-notes')
                yield* fs.makeDirectory(skill, { recursive: true })
                yield* fs.writeFileString(
                  path.join(skill, 'SKILL.md'),
                  '---\nname: release-notes\ndescription: Write release notes by area.\n---\nGroup by area.\n',
                )
                // No version control pane: on a phone the dock's view can take the one pane while the person types.
                yield* notreCli(home, ['plugins', 'disable', 'workspace'])
                const other = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(yield* notreCli(home, ['threads', 'new', otherTitle, '--json']))
                // The person's own thread in that project, opened by its address: a phone's New thread page turning into the thread's
                // tab is the shell's, not what this proves.
                const mine = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(
                  yield* notreCli(home, ['threads', 'new', `Chips on the ${viewport.name}`, '--project', project, '--json']),
                )
                const page = yield* open(viewport)
                yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${mine.id}`))
                yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 15_000 }))
                yield* Effect.promise(() => page.locator(field).waitFor({ timeout: 15_000 }))
                const shoot = (name: string) => paths.shoot(page, `mention-chips/${name}-${viewport.name}.png`)

                yield* fill(page, field, 'compare ')
                yield* pick(page, { query: '@t:login', kind: 'thread', label: 'Fix the login flow' })
                yield* Effect.promise(() => page.locator(field).pressSequentially('with ', { delay: 15 }))
                yield* pick(page, { query: '@skill:release', kind: 'skill', label: 'release-notes' })
                yield* pick(page, { query: '@agent:', kind: 'agent', label: '' })
                yield* pick(page, { query: '@f:mention-chips.ts', kind: 'file', label: 'mention-chips.ts' })

                // The draft keeps the wire format; the editor draws four references, each saying what it names.
                const value = yield* draft(page)
                assert.match(
                  value,
                  new RegExp(`^compare @thread:${other.id} with @skill:release-notes @agent:[-\\w.]+ @file:[\\w./-]*mention-chips\\.ts $`, 'u'),
                )
                yield* Effect.promise(() => page.locator(`${field} [data-mention-chip="thread"][data-state="known"]`).waitFor({ timeout: 10_000 }))
                const drawn = yield* chipsIn(page, field)
                assert.deepStrictEqual(
                  drawn.map(chip => chip.kind),
                  ['thread', 'skill', 'agent', 'file'],
                )
                assert.isTrue(
                  drawn.every(chip => chip.state === 'known'),
                  `every chip resolved: ${JSON.stringify(drawn)}`,
                )
                yield* seeText(page, `${field} [data-mention-chip="thread"]`, 'Fix the login flow')
                yield* seeText(page, `${field} [data-mention-chip="file"]`, 'mention-chips.ts')
                // What the person reads is what each reference names, at its own width: no token, no gap after it.
                assert.strictEqual(
                  (yield* Effect.promise(() => page.locator(field).innerText())).replaceAll(/\s+/gu, ' ').trim(),
                  `compare ${otherTitle} with /release-notes ${(yield* Effect.promise(() => page.locator(`${field} [data-mention-chip="agent"]`).innerText())).trim()} mention-chips.ts`,
                )
                const threadWidth = yield* Effect.promise(() =>
                  page.locator(`${field} [data-mention-chip="thread"]`).evaluate(node => node.getBoundingClientRect().width),
                )
                assert.isBelow(threadWidth, 280, 'the thread reads as its title cut at 240 px, not as its 44-character token')
                yield* shoot('01-composer')
                yield* paths.shoot(page, `mention-chips/thread-chip-${viewport.name}.png`)

                // The composer's references have their cards too: a pointer (or a tap) on the skill shows its description.
                const skillInField = page.locator(`${field} [data-mention-chip="skill"]`)
                if (viewport.touch === true) yield* Effect.promise(() => skillInField.tap())
                else yield* Effect.promise(() => skillInField.hover())
                yield* seeText(page, '[data-part="mention-card"]', 'Write release notes by area.')
                yield* Effect.promise(() => page.keyboard.press('Escape'))
                yield* Effect.promise(() => page.locator(field).focus())
                yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+End'))

                // Backspace takes the space the pick wrote, then the file reference whole; Undo puts both back.
                yield* press(page, field, 'Backspace')
                yield* press(page, field, 'Backspace')
                assert.match(yield* draft(page), /@agent:[-\w.]+ $/u)
                assert.notInclude(yield* draft(page), '@file:')
                yield* press(page, field, 'ControlOrMeta+z')
                yield* press(page, field, 'ControlOrMeta+z')
                assert.strictEqual(yield* draft(page), value, 'Undo restores the reference')

                // The draft and its chips survive a reload (by the thread's address: the page's own address names the dock's view).
                yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${mine.id}`))
                yield* Effect.promise(() =>
                  page.waitForFunction(
                    ([selector, expected]) => {
                      const found = document.querySelector(selector)
                      return found !== null && 'value' in found && found.value === expected
                    },
                    [field, value] as const,
                    {
                      timeout: 15_000,
                    },
                  ),
                )
                yield* Effect.promise(() => page.locator(`${field} [data-mention-chip="thread"][data-state="known"]`).waitFor({ timeout: 10_000 }))
                assert.strictEqual((yield* chipsIn(page, field)).length, 4, 'the chips come back with the draft')

                // Sent: the message draws the same chips, and the field is empty again.
                yield* press(page, field, 'Enter')
                const sent = '#messages [data-turn="user"]'
                yield* Effect.promise(() =>
                  page.locator(`${sent} [data-mention-chip="thread"][data-state="known"]`, { hasText: 'Fix the login flow' }).waitFor({ timeout: 15_000 }),
                )
                // A percentage cap on the chip counted as none while the right-aligned bubble sized to its content: on a phone the
                // long title pushed the bubble 116 px past the screen's left edge.
                const box = yield* Effect.promise(() =>
                  page
                    .locator(sent, { has: page.locator('[data-mention-chip="thread"]') })
                    .last()
                    .evaluate(turn => {
                      const bubble = turn.querySelector('[data-part="message-bubble"]')
                      if (bubble === null) return undefined
                      const outer = turn.getBoundingClientRect()
                      const inner = bubble.getBoundingClientRect()
                      return { turnLeft: outer.left, turnRight: outer.right, bubbleLeft: inner.left, bubbleRight: inner.right }
                    }),
                )
                assert.isDefined(box, 'the sent message draws a bubble')
                assert.isAtLeast(box.bubbleLeft, 0, `the bubble starts on screen: ${JSON.stringify(box)}`)
                assert.isAtLeast(box.bubbleLeft, box.turnLeft, `the bubble starts inside its turn: ${JSON.stringify(box)}`)
                assert.isAtMost(box.bubbleRight, box.turnRight, `the bubble ends inside its turn: ${JSON.stringify(box)}`)
                // The page's own "Sending…" copy stays until the run takes the message: count the stored one alone.
                yield* Effect.promise(() => page.locator('#messages [data-part="message-sending"]').waitFor({ state: 'detached', timeout: 15_000 }))
                assert.deepStrictEqual(
                  (yield* chipsIn(page, sent)).map(chip => chip.kind),
                  ['thread', 'skill', 'agent', 'file'],
                )
                yield* seeText(page, '#messages', 'Read them all.')
                // The skill's reminder to the agent is one quiet closed row, not its <system-reminder> text.
                const updated = '#messages [data-part="context-updated"]'
                yield* seeText(page, updated, 'skill release-notes')
                assert.notInclude(yield* Effect.promise(() => page.locator('#messages').innerText()), 'system-reminder')
                yield* shoot('02-sent')
                yield* Effect.promise(() => page.locator(updated).click())
                yield* Effect.promise(() => page.locator('#messages [data-part="context-updated-body"]:not([hidden])').waitFor({ timeout: 10_000 }))
                yield* paths.shoot(page, `mention-chips/context-updated-${viewport.name}.png`)

                // Each kind's card: a pointer on the skill shows its description; a tap pins it (a phone has no hover).
                const card = '[data-part="mention-card"]'
                const skillChip = page.locator(`${sent} [data-mention-chip="skill"]`).last()
                yield* seeText(page, `${sent} [data-mention-chip="skill"]`, '/release-notes')
                if (viewport.touch === true) yield* Effect.promise(() => skillChip.tap())
                else yield* Effect.promise(() => skillChip.hover())
                yield* seeText(page, card, 'Write release notes by area.')
                yield* shoot('03-skill-card')
                yield* Effect.promise(() => page.keyboard.press('Escape'))
                yield* Effect.promise(() => page.locator(card).waitFor({ state: 'detached', timeout: 5_000 }))
                // The file's card holds its whole path.
                const fileChip = page.locator(`${sent} [data-mention-chip="file"]`).last()
                yield* Effect.promise(() => fileChip.click())
                yield* seeText(page, card, 'apps/web/src/web/views/mention-chips.ts')
                yield* Effect.promise(() => page.keyboard.press('Escape'))
                // The agent's card: its description.
                yield* Effect.promise(() => page.locator(`${sent} [data-mention-chip="agent"]`).last().click())
                yield* Effect.promise(() => page.locator(card).waitFor({ timeout: 5_000 }))
                yield* shoot('04-agent-card')
                yield* Effect.promise(() => page.keyboard.press('Escape'))

                // A thread's click opens the thread it names, beside this one.
                yield* Effect.promise(() => page.locator(`${sent} [data-mention-chip="thread"]`).last().click())
                yield* Effect.promise(() => page.waitForFunction(id => new URL(location.href).searchParams.get('thread') === id, other.id, { timeout: 10_000 }))
                yield* Effect.promise(() => page.close())
                assert.deepStrictEqual(pageErrors, [])
              }).pipe(Effect.scoped),
            { discard: true },
          )
        }),
      // Justified: a dev process and Chromium per viewport, two scripted turns and a reload each.
      180_000,
    )
  })
})
