import type { Page } from '@playwright/test'
import { assert, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import { foldContextColumn, notreCli, openSession, phone, platform, seeVisible } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

/** `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/thread-header-fit/`. */
const artifacts = `${import.meta.dirname}/../artifacts`

const Created = Schema.Struct({ id: Schema.String })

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
      }
    }),
  )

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
          faults.push(...at.overlaps.map(pair => `${String(at.width)} px: ${pair}`))
          faults.push(...at.early.map(name => `${String(at.width)} px: "${String(name)}" is cut before the title`))
          faults.push(...at.stumps.map(name => `${String(at.width)} px: "${String(name)}" shows under four characters`))
          if (pane === 390 || pane === 570 || pane === 900) yield* paths.shoot(page, `thread-header-fit/${String(pane)}.png`)
        }
        yield* Effect.promise(() => page.close())
        const small = yield* open(phone)
        yield* Effect.promise(() => small.goto(`${new URL(small.url()).origin}/?thread=${threadId}`))
        yield* seeVisible(small, 'header #thread-breadcrumb-trigger', 30_000)
        const onPhone = yield* measure(small)
        table.push(JSON.stringify(onPhone))
        faults.push(...onPhone.overlaps.map(pair => `phone: ${pair}`))
        yield* paths.shoot(small, 'thread-header-fit/phone.png')
        yield* Effect.log(table.join('\n'))
        assert.deepStrictEqual(faults, [], table.join('\n'))
      }).pipe(Effect.scoped),
    // One dev process, two pages, three seeded threads and two CLI starts.
    90_000,
  )
})
