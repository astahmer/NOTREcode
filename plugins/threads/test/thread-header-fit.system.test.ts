import type { Page } from '@playwright/test'
import { assert, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import { foldContextColumn, notreCli, openSession, phone, platform, seeText, seeVisible } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/** `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/thread-header-fit/`. */
const artifacts = `${import.meta.dirname}/../artifacts`

const Created = Schema.Struct({ id: Schema.String })

const titleFloor = 96

const items = Array.from({ length: 10 }, (_, index) => `tm${String(index + 1).padStart(6, '0')}`)

/** A repository whose one plan holds the items the thread works on. */
const seedWork = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-header-fit-' })
  const work = path.join(project, 'plans', 'work')
  yield* fs.makeDirectory(work, { recursive: true })
  yield* fs.writeFileString(path.join(work, 'garden.md'), '---\nwork: workstream\nid: ws000001\n---\n# Garden\n')
  const lines = items.map(id => `- [ ] Water bed ${id} ^${id}`)
  yield* fs.writeFileString(path.join(work, 'beds.md'), `---\nwork: plan\nid: pn000001\nworkstream: ws000001\n---\n# Beds\n\n${lines.join('\n')}\n`)
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* jj({ args: ['commit', '-m', 'docs: seed the work files'], cwd: project })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@-'], cwd: project })

  return project
})

/** The header's drawn words and icons as a reader sees them: each box cut by what clips it, and the pairs that overlap. */
const measure = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const header = document.querySelector('[data-thread-panel]:not([data-thread-panel=""]) > header')
      if (header === null) throw new Error('The thread header is missing')
      const seen = (element: Element) => {
        const rect = element.getBoundingClientRect()
        const box = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
        for (let parent: Element | null = element; parent !== null && parent !== header.parentElement; parent = parent.parentElement) {
          const style = getComputedStyle(parent)
          if (style.visibility !== 'visible' || style.display === 'none') return null
          if (style.overflowX === 'visible' || style.display === 'contents') continue
          const clip = parent.getBoundingClientRect()
          box.left = Math.max(box.left, clip.left)
          box.right = Math.min(box.right, clip.right)
          box.top = Math.max(box.top, clip.top)
          box.bottom = Math.min(box.bottom, clip.bottom)
        }
        // A 1 px box is there for screen readers only.
        return box.right - box.left > 1 && box.bottom - box.top > 1 ? box : null
      }
      const leaves = [...header.querySelectorAll('*')].flatMap(element => {
        const text = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim() !== '')
        const box = text || element.childNodes.length === 0 ? seen(element) : null
        return box === null
          ? []
          : [{ element, box, name: element.textContent?.trim() || element.closest('button, a')?.getAttribute('aria-label') || element.tagName }]
      })
      const overlaps = leaves.flatMap((one, index) =>
        leaves
          .slice(index + 1)
          .filter(
            two =>
              !one.element.contains(two.element) &&
              Math.min(one.box.right, two.box.right) - Math.max(one.box.left, two.box.left) > 1 &&
              Math.min(one.box.bottom, two.box.bottom) - Math.max(one.box.top, two.box.top) > 1,
          )
          .map(two => `"${one.name}" and "${two.name}"`),
      )
      const lead = header.querySelector('[data-part="header-lead"]')
      const rect = header.getBoundingClientRect()
      const title = header.querySelector('#thread-breadcrumb-trigger > span')
      // In fractions of a pixel: half a pixel too few already draws the `…`, and `scrollWidth` rounds it away.
      const wordsOf = (element: Element) => {
        const range = document.createRange()
        range.selectNodeContents(element)

        return range.getBoundingClientRect().width
      }
      const titleBox = title === null ? null : seen(title)
      const titleWidth = titleBox === null ? 0 : titleBox.right - titleBox.left
      const titleWords = title === null ? 0 : wordsOf(title)
      const firstCharacters = (count: number) => {
        const text = title?.firstChild
        if (text === null || text === undefined || text.nodeType !== Node.TEXT_NODE) return 0
        const range = document.createRange()
        range.setStart(text, 0)
        range.setEnd(text, Math.min(count, text.textContent?.length ?? 0))
        return range.getBoundingClientRect().width
      }
      const boxesOf = (element: Element): ReadonlyArray<Element> => {
        const display = getComputedStyle(element).display
        if (display === 'none') return []
        if (display === 'contents') return [...element.children].flatMap(boxesOf)
        return [element]
      }
      const leadBox = lead?.getBoundingClientRect() ?? null
      const right = [...header.children]
        .flatMap(boxesOf)
        .filter(element => element !== lead)
        .flatMap(element => {
          const box = seen(element)
          return box === null ? [] : [box]
        })
      const middle = (box: { readonly top: number; readonly bottom: number }) => (box.top + box.bottom) / 2
      const rightUnder = leadBox !== null && right.length > 0 && right.every(box => box.top >= leadBox.bottom - 1)
      const rightLine = right.length > 0 && Math.max(...right.map(middle)) - Math.min(...right.map(middle)) <= 4
      const oneLine = leadBox !== null && right.length > 0 && right.every(box => Math.abs(middle(leadBox) - middle(box)) <= 4)
      const pane = header.parentElement?.getBoundingClientRect() ?? rect
      const outside = [...header.querySelectorAll('button, a')]
        .filter(element => lead?.contains(element) !== true)
        .filter(element => {
          const box = element.getBoundingClientRect()
          return box.width > 1 && box.height > 1 && getComputedStyle(element).visibility === 'visible'
        })
        .filter(element => {
          const box = element.getBoundingClientRect()
          return box.left < pane.left - 1 || box.right > pane.right + 1
        })
        .map(element => element.textContent?.trim() || element.getAttribute('aria-label') || element.tagName)
      const cutNames = [...(lead?.querySelectorAll('*') ?? [])].filter(
        element =>
          element !== title && getComputedStyle(element).textOverflow === 'ellipsis' && wordsOf(element) > element.getBoundingClientRect().width + 0.02,
      )
      return {
        /** Names drawn with fewer than four characters: a reader takes them for another id. */
        stumps: cutNames
          .filter(element => seen(element) !== null && element.clientWidth < (4 * wordsOf(element)) / (element.textContent?.length ?? 1))
          .map(element => element.textContent),
        /** Names cut while the title still has words to give. */
        early: (title?.clientWidth ?? 0) > 24 ? cutNames.map(element => element.textContent) : [],
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        /** What the start group holds past its own box: a chip cut at its end. */
        cut: lead === null ? 0 : lead.scrollWidth - lead.clientWidth,
        lead: Math.round(lead?.getBoundingClientRect().width ?? 0),
        words: leaves
          .filter(leaf => lead?.contains(leaf.element) === true)
          .map(leaf => `${leaf.name.slice(0, 24)}:${String(Math.round(leaf.box.right - leaf.box.left))}`),
        overlaps,
        titleWidth,
        titleWords,
        titleFour: firstCharacters(4),
        rightUnder,
        rightLine,
        oneLine,
        outside,
        wrapAttribute: header.hasAttribute('data-header-wrap'),
      }
    }),
  )

/** The thread scroller is column-reverse: 0 is newest, top is negative. */
const scrollerNow = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const scroller = document.querySelector('[data-thread-panel]:not([data-thread-panel=""]) [data-part="thread-scroll"]')
      if (!(scroller instanceof HTMLElement)) throw new Error('The thread scroller is missing')
      return { top: scroller.scrollTop, height: scroller.scrollHeight, view: scroller.clientHeight }
    }),
  )

const scrollTo = (page: Page, where: 'top' | 'bottom') =>
  Effect.gen(function* () {
    yield* Effect.promise(() =>
      page.evaluate(where => {
        const scroller = document.querySelector('[data-thread-panel]:not([data-thread-panel=""]) [data-part="thread-scroll"]')
        if (!(scroller instanceof HTMLElement)) throw new Error('The thread scroller is missing')
        scroller.scrollTop = where === 'top' ? -scroller.scrollHeight : 0
      }, where),
    )
    return yield* scrollerNow(page)
  })

const titleRoom = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const header = document.querySelector('[data-thread-panel]:not([data-thread-panel=""]) > header')
      const title = header?.querySelector('[data-breadcrumb-title]')
      if (!(header instanceof HTMLElement) || !(title instanceof HTMLElement)) throw new Error('The header title is missing')
      const wrapped = header.hasAttribute('data-header-wrap')
      header.removeAttribute('data-header-wrap')
      const room = title.getBoundingClientRect().width
      if (wrapped) header.setAttribute('data-header-wrap', '')
      const range = document.createRange()
      range.selectNodeContents(title)
      return { room, whole: range.getBoundingClientRect().width }
    }),
  )

type ScrollBox = Effect.Success<ReturnType<typeof scrollerNow>>

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'the sub-thread count and the linked work stay apart in the thread header at every pane width',
    () =>
      Effect.gen(function* () {
        const project = yield* seedWork
        const { open, paths, home, invoke } = yield* openSession('[]', { devArgs: ['--project', project], artifacts })
        const create = (title: string) =>
          Effect.gen(function* () {
            const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title }))
            yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: title }] })

            return id
          })
        const threadId = yield* create('Plan the spring garden and every bed along the south wall')
        for (const title of ['Order the seeds', 'Repair the fence']) {
          // A page may not link threads, so this one goes through the CLI.
          const link = JSON.stringify({ threadId: yield* create(title), parentId: threadId, kind: 'delegation', seq: 1 })
          yield* notreCli(home, ['ops', 'run', 'threads.link', link])
        }
        yield* invoke('workstream.link', { threadId, nodes: items, root: project })
        // The backlog is off on a fresh home.
        yield* invoke('plugins.enable', { id: 'backlog' })
        const { id: item } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('backlog.create', { title: 'Compost' }))
        yield* invoke('backlog.update', { id: item, addLinks: [{ type: 'thread', target: threadId, relation: 'attempt' }] })

        const page = yield* open({ name: 'desktop', width: 1280, height: 720 })
        yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${threadId}`))
        yield* foldContextColumn(page)
        for (const part of ['#thread-breadcrumb-trigger', '#thread-work-more', `[data-thread-item="${item}"]`])
          yield* seeVisible(page, `header ${part}`, 30_000)
        const beside = 1280 - (yield* measure(page)).width
        const table: string[] = []
        const faults: string[] = []
        interface Measured {
          readonly width: number
          readonly overlaps: ReadonlyArray<string>
          readonly early: ReadonlyArray<string | null>
          readonly stumps: ReadonlyArray<string | null>
          readonly titleWidth: number
          readonly titleWords: number
          readonly titleFour: number
          readonly rightUnder: boolean
          readonly rightLine: boolean
          readonly oneLine: boolean
          readonly outside: ReadonlyArray<string>
        }
        const judge = (pane: number, at: Measured) => {
          const needed = Math.min(at.titleWords, titleFloor)
          const readable = at.titleWidth >= needed - 0.02
          faults.push(...at.overlaps.map(pair => `${String(at.width)} px: ${pair}`))
          faults.push(...at.early.map(name => `${String(at.width)} px: "${String(name)}" is cut before the title`))
          faults.push(...at.stumps.map(name => `${String(at.width)} px: "${String(name)}" shows under four characters`))
          if (at.rightUnder) {
            if (!at.rightLine) faults.push(`${String(at.width)} px: the right group is not on one line under the left group`)
            if (at.outside.length > 0) faults.push(`${String(at.width)} px: right controls outside the pane: ${at.outside.join(', ')}`)
            if ((pane === 390 || pane === 570) && at.titleWidth < at.titleFour - 0.02)
              faults.push(
                `${String(at.width)} px: the wrapped title shows ${at.titleWidth.toFixed(1)} px, under four characters (${at.titleFour.toFixed(1)} px)`,
              )
          } else {
            if (!at.oneLine) faults.push(`${String(at.width)} px: the right group is neither under the left group nor beside it on one line`)
            if (!readable)
              faults.push(`${String(at.width)} px: the title is ${at.titleWidth.toFixed(1)} px, under ${needed.toFixed(1)} px, beside the right group`)
          }
        }
        // An icon alone stands for an item whose tip says its whole id.
        for (const [selector, words] of [
          ['[data-thread-work]', 'tm000001 · Water bed tm000001'],
          [`[data-thread-item="${item}"]`, `${item} · Compost`],
        ] as const) {
          const tip = yield* Effect.promise(() => page.locator(`header ${selector}`).getAttribute('data-tip'))
          if (tip !== words) faults.push(`${selector}: the tip is "${String(tip)}", not "${words}"`)
        }
        for (let pane = 390; pane <= 900; pane += 30) {
          yield* Effect.promise(() => page.setViewportSize({ width: beside + pane, height: 720 }))
          const at = yield* measure(page)
          table.push(JSON.stringify(at))
          judge(pane, at)
          if (pane === 390 || pane === 570 || pane === 900) yield* paths.shoot(page, `thread-header-fit/${String(pane)}.png`)
        }
        for (let pane = 900; pane >= 390; pane -= 30) {
          yield* Effect.promise(() => page.setViewportSize({ width: beside + pane, height: 720 }))
          const at = yield* measure(page)
          table.push(JSON.stringify({ ...at, back: pane }))
          judge(pane, at)
        }
        yield* Effect.promise(() => page.close())
        const small = yield* open(phone)
        yield* Effect.promise(() => small.goto(`${new URL(small.url()).origin}/?thread=${threadId}`))
        yield* seeVisible(small, 'header #thread-breadcrumb-trigger', 30_000)
        const onPhone = yield* measure(small)
        table.push(JSON.stringify(onPhone))
        faults.push(...onPhone.overlaps.map(pair => `phone: ${pair}`))
        if (onPhone.wrapAttribute) faults.push('phone: the wide-page wrap attribute is set on a phone')
        yield* paths.shoot(small, 'thread-header-fit/phone.png')
        yield* Effect.promise(() => small.close())
        const longTitle = 'Plan the spring garden and every bed along the south wall'
        const shortTitle = 'Seed bed'
        for (let index = 0; index < 40; index++)
          yield* invoke('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: `Garden note ${String(index + 1)}: water the south beds.` }] })
        const scrolled = yield* open({ name: 'desktop', width: beside + 390, height: 720 })
        yield* Effect.promise(() => scrolled.goto(`${new URL(scrolled.url()).origin}/?thread=${threadId}`))
        yield* foldContextColumn(scrolled)
        yield* seeVisible(scrolled, 'header #thread-breadcrumb-trigger', 30_000)
        yield* seeText(scrolled, '[data-part="thread-scroll"]', 'Garden note 40')
        yield* Effect.promise(() =>
          scrolled.waitForFunction(
            () => document.querySelector('[data-thread-panel]:not([data-thread-panel=""]) header')?.hasAttribute('data-header-wrap') === true,
            undefined,
            { timeout: 30_000 },
          ),
        )
        const rename = (title: string) =>
          Effect.gen(function* () {
            yield* invoke('threads.rename', { thread: threadId, title })
            yield* Effect.promise(() => scrolled.locator('#thread-breadcrumb-trigger').click())
            yield* seeText(scrolled, '#thread-breadcrumb-trigger [data-breadcrumb-title]', title)
            yield* Effect.promise(() => scrolled.keyboard.press('Escape'))
            yield* Effect.promise(() => scrolled.locator('#thread-breadcrumb-menu').waitFor({ state: 'hidden', timeout: 10_000 }))
          })
        const scrollLog: string[] = []
        const sameScroll = (where: string, before: ScrollBox, after: ScrollBox) => {
          scrollLog.push(
            `${where}: before top=${String(before.top)} height=${String(before.height)} view=${String(before.view)}; after top=${String(after.top)} height=${String(after.height)} view=${String(after.view)}`,
          )
          if (Math.abs(before.top - after.top) > 0.5)
            faults.push(`${where}: the scroll moved from ${String(before.top)} to ${String(after.top)} on a header text change`)
        }
        const topBefore = yield* scrollTo(scrolled, 'top')
        yield* rename(shortTitle)
        sameScroll('top after rename to the short title', topBefore, yield* scrollerNow(scrolled))
        const bottomBefore = yield* scrollTo(scrolled, 'bottom')
        yield* rename(longTitle)
        sameScroll('bottom after rename to the long title', bottomBefore, yield* scrollerNow(scrolled))
        const bottomBackBefore = yield* scrollerNow(scrolled)
        yield* rename(shortTitle)
        sameScroll('bottom after rename to the short title', bottomBackBefore, yield* scrollerNow(scrolled))
        for (let pane = 390; pane <= 900; pane += 30) {
          yield* Effect.promise(() => scrolled.setViewportSize({ width: beside + pane, height: 720 }))
          const at = yield* measure(scrolled)
          const room = yield* titleRoom(scrolled)
          table.push(JSON.stringify({ short: pane, ...at, room }))
          judge(pane, at)
          if (room.room >= room.whole - 0.02 && (at.rightUnder || !at.oneLine))
            faults.push(
              `${String(at.width)} px: the short title has ${room.room.toFixed(1)} px for ${room.whole.toFixed(1)} px beside the buttons, yet the row is wrapped`,
            )
          if (pane === 900 && (at.rightUnder || !at.oneLine || at.titleWidth < room.whole - 0.02))
            faults.push(
              `900 px: the short title is not wholly visible on one line (${at.titleWidth.toFixed(1)} of ${room.whole.toFixed(1)} px, wrapped=${String(at.rightUnder)})`,
            )
        }
        yield* Effect.promise(() => scrolled.close())
        yield* Effect.log([...table, ...scrollLog].join('\n'))
        assert.deepStrictEqual(faults, [], [...table, ...scrollLog].join('\n'))
      }).pipe(Effect.scoped),
    // One dev process, three pages, three seeded threads, forty notes and two CLI starts.
    90_000,
  )
})
