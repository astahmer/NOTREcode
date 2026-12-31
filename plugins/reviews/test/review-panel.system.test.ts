import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { ThreadDiff } from '@notrecode/reviews/thread-diff'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import { messagesList, Quotes } from '@notrecode/threads/contracts'
import { fill, openSession, openThreads, platform, press, pressKey, seeAttached, seeText, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Review island on the real app, on a real change set: a scratch JJ repository whose base holds the files a thread
 * workspace edits — one file with two hunks, one renamed file, one deleted file and one binary — so the panel draws the
 * totals `reviews.threadDiff` reports, the tree with its status letters, the hunks `n`/`N` walk, and the comment a line's
 * input posts back through `reviews.threadDiff`. Screenshots under `plugins/reviews/artifacts/` (desktop 1280 and phone 390)
 * with `NOTRECODE_SCREENSHOTS=1`.
 *
 * The second run is the pane, not the window: the panel sits in a 360 px right dock of a 1280 px window and on a 390 px
 * phone, where a renamed nested path, a 200-character line and the comment editor have to stay readable and inside the
 * pane — the path leads, the long line scrolls its own row, the Add and Cancel controls stay put, and a comment still
 * anchors on the deleted line it was written on across a file switch.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** One scripted turn per viewport: the agent loop answers, and nothing in it touches the workspace's files. */
const script = JSON.stringify(viewports.map(() => ({ text: ['Nothing to run here.'] })))
const openProjectSession = (project: string) =>
  Effect.flatMap(Path.Path, path => openSession(script, { devArgs: ['--project', project], artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') }))
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const titleOf = (viewport: Viewport) => `Review scratch thread (${viewport.name})`
const phone = (viewport: Viewport) => viewport.width < 768

/** The base's copy of the file that gets two hunks: 40 lines, so edits at both ends cannot merge into one hunk. */
const appBase = `${Array.from({ length: 40 }, (_, index) => `line ${String(index + 1).padStart(2, '0')}`).join('\n')}\n`
/** The same file in the workspace: line 2 and line 38 change, which is two hunks with three lines of context each. */
const appEdited = appBase.replace('line 02\n', 'line 02 edited\n').replace('line 38\n', 'line 38 edited\n')
const utilBase = 'export const util = 1\n'
const utilEdited = 'export const util = 2\n'
const oldName = 'the same bytes under another name\n'
const goneBase = 'a file the change set deletes\n'
/** A rename deep in the tree: the row has to name both paths, and neither fits a 360 px pane on one line. */
const nestedOld = 'src/lib/deep/nested/tree/the-same-module-under-another-name.ts'
const nestedNew = 'src/lib/deep/nested/tree/a-more-descriptive-module-name.ts'
const nestedText = 'export const nested = 1\n'
/** A line nothing can break: 200 characters with no space, which a pane must scroll rather than squeeze. */
const chunkPath = 'src/lib/deep/nested/tree/chunk.ts'
const longToken = 'x'.repeat(198)
const chunkBase = 'export const chunk = 1\n'
const chunkLong = `export const chunk = "${longToken}"\n`

/** Pictures the base holds (a PNG named by its colour): one the workspace redraws larger, one it deletes, one it renames. */
const pngOf = {
  /** 40 × 24, blue. */
  before: 'iVBORw0KGgoAAAANSUhEUgAAACgAAAAYCAIAAAAH5iiXAAAAL0lEQVR42mNQTX49IIhh1OJRiwfI4v8UgFGLRy0etXjU4lGL6WPxaLU4avEQtBgAMxbg+6lBu9gAAAAASUVORK5CYII=',
  /** 80 × 48, green. */
  after:
    'iVBORw0KGgoAAAANSUhEUgAAAFAAAAAwCAIAAAAJh2qgAAAAVElEQVR42u3ZQQ0AMAwDsaIoqNEc0BXGKsXREfA71fdEVcDAwMDAwMDAwMALwO/TgIGBgYGBgYGBgYGBgYGBgYGBgYGBM8GeB2BgYGBgYGBg4GDwACj8l8s+Ok27AAAAAElFTkSuQmCC',
} as const
const bytesOf = (base64: string) => Uint8Array.from(atob(base64), char => char.charCodeAt(0))
const basePictures = { 'art/changed.png': pngOf.before, 'art/gone.png': pngOf.before, 'art/was.png': pngOf.after } satisfies Record<string, string>

/** The base files: what the workspace starts from, so the diff has a modification, a rename and a deletion to show. */
const baseFiles = {
  'app.ts': appBase,
  'old-name.txt': oldName,
  'gone.txt': goneBase,
  'src/lib/util.ts': utilBase,
  [nestedOld]: nestedText,
  [chunkPath]: chunkBase,
} satisfies Record<string, string>

/** A real JJ repository with a `main` bookmark on its base revision and an empty working copy on top. */
const projectWith = (pictures: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-review-' })
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(project, { recursive: true })
    yield* jj({ args: ['git', 'init'], cwd: project })
    for (const [file, text] of Object.entries(baseFiles)) {
      yield* fs.makeDirectory(path.dirname(path.join(project, file)), { recursive: true })
      yield* fs.writeFileString(path.join(project, file), text)
    }
    for (const [file, base64] of Object.entries(pictures)) {
      yield* fs.makeDirectory(path.dirname(path.join(project, file)), { recursive: true })
      yield* fs.writeFile(path.join(project, file), bytesOf(base64))
    }
    yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
    yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
    yield* jj({ args: ['new'], cwd: project })

    return project
  })
const makeProject = projectWith({})

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })

/** The dev server's door as the page's own connection calls it, for the fixture writes and the assertions below. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/**
 * The fixture, through the app's own operations: a thread on the scratch project and its JJ workspace, then the edits
 * that make the change set — two hunks in `app.ts`, a rename, a deletion, a modified file under `src/lib` and one
 * binary. A failure names the operation that answered instead of letting the panel draw an empty state.
 */
const fixture = (options: { readonly page: Page; readonly project: string; readonly title: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const call = yield* door(options.page)
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const thread = (yield* decode(Created, yield* call('threads.create', { title: options.title, project: options.project }))).id
    // Its first message: a thread nothing was sent in is an empty draft, folded away from the list's sections.
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: options.title }] })
    const workspace = (yield* decode(CreatedWorkspace, yield* call('workspaces.create', { thread, project: options.project }))).path
    yield* fs.writeFileString(path.join(workspace, 'app.ts'), appEdited)
    yield* fs.writeFileString(path.join(workspace, 'src', 'lib', 'util.ts'), utilEdited)
    yield* fs.rename(path.join(workspace, 'old-name.txt'), path.join(workspace, 'renamed.txt'))
    yield* fs.rename(path.join(workspace, nestedOld), path.join(workspace, nestedNew))
    yield* fs.writeFileString(path.join(workspace, chunkPath), chunkLong)
    yield* fs.remove(path.join(workspace, 'gone.txt'))
    // A NUL in the first bytes is what both JJ and Git read as "binary": the file has no line to comment on.
    yield* fs.writeFileString(path.join(workspace, 'binary.bin'), '\u0000\u0001binary payload\n')

    return { thread, workspace }
  })

/**
 * Opens the palette by keyboard, types `query` and clicks the Changes row once it is drawn. The row is named by its
 * key as well as its text, so a row of another panel the same words match is never the one pressed.
 */
const openFromPalette = (page: Page, query: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* Effect.promise(async () => {
      const row = page.locator('#palette-list [role="option"][data-value="action:panel.open:review"]', { hasText: query })
      await row.waitFor({ timeout: 0 })
      await row.click()
    })
  })

/**
 * Opens the fixture's thread, as a person does on each density: a phone reaches the list from its bottom bar's
 * Threads (`#phone-nav-threads`).
 */
const openThread = (page: Page, viewport: Viewport, threadTitle: string) =>
  Effect.gen(function* () {
    if (!phone(viewport)) {
      yield* openThreads(page, viewport)
      yield* Effect.promise(() => page.locator('#threads li[data-thread]', { hasText: threadTitle }).first().waitFor({ timeout: 0 }))
      yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: threadTitle }).first().click())
    } else {
      yield* Effect.promise(() => page.locator('#phone-nav-threads').click({ timeout: 15_000 }))
      yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: threadTitle }).first().click({ timeout: 15_000 }))
    }
    yield* seeText(page, '#thread-title', threadTitle)
  })

const clickSelector = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/**
 * A pane narrower than 721 px folds the file tree behind the header's toggle (`data-review-tree-toggle`), and a file
 * pick folds it back: the tree is opened by its own affordance before any row it holds is clicked. The pane's width,
 * not the window's, decides (`@container review-pane`): a 400 px dock on a 1280 px window folds it too.
 */
const openTree = (page: Page) =>
  Effect.gen(function* () {
    if (yield* visible(page, '[data-review-tree]')) return
    yield* clickSelector(page, '[data-review-tree-toggle]')
  })

/** Clicks a file's row in the tree, opening the tree first when the pane folds it. */
const chooseFile = (page: Page, path: string) =>
  Effect.gen(function* () {
    yield* openTree(page)
    yield* clickSelector(page, `[data-file="${path}"]`)
  })

const attribute = (page: Page, selector: string, name: string) => Effect.promise(() => page.locator(selector).first().getAttribute(name))

const visible = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    return box !== null && box.width > 0 && box.height > 0
  })

/**
 * Whether a reader sees a hunk's `@@` header: the topmost element at its middle is the header itself, not the sticky
 * summary bar or file head drawn over it, nor whatever lies past the lane's edge. It waits up to two seconds, so a reveal
 * still being drawn counts once it lands.
 */
const seesHunkHeader = (page: Page, path: string, index: number) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        selector => {
          const header = document.querySelector(selector)
          if (header === null) return false
          const box = header.getBoundingClientRect()
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          return hit !== null && header.contains(hit)
        },
        `[data-review-file="${path}"] [data-code-hunk][data-hunk="${index}"]`,
        { timeout: 2_000 },
      )
      .then(
        () => true,
        () => false,
      ),
  )

/** A phone lifts every control to the 44 px touch target (`phone: { minHeight: 'tap' }` on the panel's own rows). */
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
    assert.isNotNull(box, `${selector} is drawn before it is measured`)
    assert.isAtLeast(box.height, 44, `${selector} keeps a 44 px target on a phone (height ${box.height})`)
  })

/**
 * What is wrong with the file heads on this screen: a part of the head drawn over another, or the path's text painted
 * past its own box (at 390 px a long name ran on under the open-file icon beside it). The path is cut with an ellipsis
 * instead, so what it paints stays inside it.
 */
const fileHeadFaults = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-review-file-head]').evaluateAll(heads =>
      heads.flatMap(head => {
        const faults: Array<string> = []
        const file = head.getAttribute('data-review-file-head') ?? ''
        const parts = [...head.children].filter(node => node.getBoundingClientRect().width > 0)
        for (const [index, part] of parts.entries()) {
          const box = part.getBoundingClientRect()
          for (const other of parts.slice(index + 1)) {
            const next = other.getBoundingClientRect()
            // A narrow head reads on two rows (the name, then the size and actions): only parts on one row can collide.
            const sameRow = box.bottom > next.top + 0.5 && next.bottom > box.top + 0.5
            if (sameRow && box.right > next.left + 0.5 && next.right > box.left + 0.5) faults.push(`${file}: ${part.tagName} overlaps ${other.tagName}`)
          }
          for (const piece of part.querySelectorAll('span')) {
            const inner = piece.getBoundingClientRect()
            if (inner.width > 0 && inner.right > box.right + 0.5) faults.push(`${file}: "${piece.textContent ?? ''}" is drawn past its box`)
          }
        }
        return faults
      }),
    ),
  )

/** `reviews.threadDiff` as the panel reads it: the fixture's change set, decoded by its own contract. */
/** The person's line comments: annotation drafts that name a file (`annotations.list`), what the Review panel writes. */
const LineDrafts = Schema.fromJsonString(
  Schema.Struct({
    annotations: Schema.Array(Schema.Struct({ path: Schema.String, startLine: Schema.Int, side: Schema.String, comment: Schema.String })),
  }),
)
const readLineComments = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const call = yield* door(page)
    const body = yield* call('annotations.list', { threadId: thread })

    return (yield* Schema.decodeUnknownEffect(LineDrafts)(body)).annotations.filter(draft => draft.path !== '')
  })

/** Every quote the thread's stored messages carry (`messages.list`): what a sent line comment became. */
const readQuotes = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const call = yield* door(page)
    const body = yield* call('messages.list', { thread })
    const listed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(messagesList.output))(body)

    return listed.messages.flatMap(message => Quotes.of(message.parts))
  })

const readThreadDiff = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const call = yield* door(page)
    const body = yield* call('reviews.threadDiff', { threadId: thread })
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadDiff))(body)
  })

/** One element's box: a control that is not drawn has no box to measure, and that fails here by name. */
const boxOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return box
  })

/** How far an element's own content reaches past its box, and how far the page does: the pane and the diff, measured. */
const metricsOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(element => ({
        scroll: element.scrollWidth,
        client: element.clientWidth,
        root: document.documentElement.scrollWidth - window.innerWidth,
      })),
  )

/** A 160 × 96 PNG with a transparent margin: an added screenshot the change set holds as a binary file. */
const shotPng =
  'iVBORw0KGgoAAAANSUhEUgAAAKAAAABgCAYAAACaJ3mZAAAA5ElEQVR42u3ZQQkAIBBFwY1jCIMZ0RAm8aIdBBF1Bn6CfbeNAAAAAAAAAAAAAAAAADgtlTbszQnQBChAAQrQBChAAQrQBChAAQrQBChAAQrQBOhQAhSgCdAEKEAToAlQgCZAE6AATYAmQAGaAE2AAjQBmgAFaAI0AQrQBGgCFKAJ0AQoQBOgCVCAJkAToAAFKEAToAAFKEAToAAFKEAToAAFeF+AvWZbnAAFKEABClCAAhSgAAUoQAEKUIACFKAABShAAQrQfEIEaAI0AQrQBGgCFKB9ESAAAAAAAAAAAAAAAABbTRmg13r8Gi4MAAAAAElFTkSuQmCC'

describe('web: review island', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws a thread’s change set: totals, a tree with its status letters, hunks that n and N walk, and a line comment it reads back',
      () =>
        Effect.gen(function* () {
          const project = yield* makeProject
          const { paths, open, pageErrors } = yield* openProjectSession(project)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-review-panel-${name}.png`)

            // One thread and workspace per viewport: the tree screenshot shows no comment the other pass posted.
            const { thread } = yield* fixture({ page, project, title: titleOf(viewport) })
            yield* openThread(page, viewport, titleOf(viewport))

            // The panel reads the focused thread's `threadId`: its palette row opens this thread's change set.
            yield* openFromPalette(page, 'Open Changes')
            yield* seeAttached(page, '[data-review-panel]')
            yield* seeAttached(page, '[data-review-tree]')

            // What the operation reports is what the panel draws: the same files, letters, totals and base.
            const diff = yield* readThreadDiff(page, thread)
            assert.isAtLeast(diff.files.length, 3, 'the change set holds the fixture’s files')
            assert.strictEqual(diff.files.filter(file => file.status === 'renamed').length, 2, 'the fixture’s two renames are two renamed files')
            assert.strictEqual(diff.files.filter(file => file.binary).length, 1, 'the fixture’s binary is one binary file')
            const twoHunks = diff.files.find(file => file.hunks.length >= 2)
            assert.isDefined(twoHunks, 'one file has two hunks for n and N to walk')

            yield* seeText(page, '[data-review-stats]', `${diff.stats.files} files`)
            yield* seeText(page, '[data-review-stats]', `+${diff.stats.additions}`)
            yield* seeText(page, '[data-review-stats]', `${diff.stats.binary} binary`)
            yield* seeText(page, '[data-review-stats]', `base ${diff.base.slice(0, 12)}`)

            for (const file of diff.files) {
              yield* seeAttached(page, `[data-file="${file.path}"]`)
              const letter = yield* attribute(page, `[data-file="${file.path}"] [data-file-status]`, 'data-file-status')
              const expected = file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : file.status === 'renamed' ? 'R' : 'M'
              assert.strictEqual(letter, expected, `${file.path} draws its status letter`)
              assert.strictEqual(
                yield* attribute(page, `[data-file="${file.path}"]`, 'data-binary'),
                String(file.binary),
                `${file.path} says whether it is binary`,
              )
            }
            yield* openTree(page)
            yield* seeText(page, '[data-review-tree]', 'src/')
            yield* seeText(page, '[data-review-tree]', 'renamed.txt')
            yield* shoot('01-tree')

            // Selecting a file makes it the current one, opened in the list, and Escape-free keys walk its hunks.
            const hunkFile = twoHunks ?? diff.files[0]
            assert.isDefined(hunkFile, 'the change set has a file to select')
            if (hunkFile === undefined) return yield* Effect.die(new Error('no changed file'))
            yield* chooseFile(page, hunkFile.path)
            yield* seeAttached(page, `[data-file="${hunkFile.path}"][data-selected="true"]`)
            yield* seeAttached(page, `[data-review-file="${hunkFile.path}"][data-current="true"][data-open="true"]`)
            yield* seeAttached(page, `[data-review-file="${hunkFile.path}"] [data-hunk="0"][data-active="true"]`)
            // The hunks take the focus, so `n` is the panel's key even though the page owns the rest.
            yield* Effect.promise(() => page.locator(`[data-review-file="${hunkFile.path}"] [data-review-hunks]`).focus())
            yield* pressKey(page, 'n')
            yield* seeAttached(page, `[data-review-file="${hunkFile.path}"] [data-hunk="1"][data-active="true"]`)
            assert.isTrue(yield* seesHunkHeader(page, hunkFile.path, 1), 'n shows the @@ header of the hunk it walked to')
            // A reader who scrolled the second hunk to the top of the lane no longer sees the first one's header (room
            // below the last file lets the short fixture scroll that far). Shift+N walks back to it and shows it: its
            // header, not only its changed lines under the sticky heads (claude-code's repair ask of 27/12).
            yield* Effect.promise(() =>
              page.evaluate(path => {
                const room = document.createElement('div')
                room.setAttribute('data-hunk-room', '')
                room.style.height = '2000px'
                document.querySelector('[data-review-files]')?.append(room)
                const header = document.querySelector(`[data-review-file="${path}"] [data-code-hunk][data-hunk="1"]`)
                let lane = header?.parentElement ?? null
                while (lane !== null && !(['auto', 'scroll'].includes(getComputedStyle(lane).overflowY) && lane.scrollHeight > lane.clientHeight + 1))
                  lane = lane.parentElement
                if (header !== null && lane !== null) lane.scrollTop += header.getBoundingClientRect().top - lane.getBoundingClientRect().top
              }, hunkFile.path),
            )
            assert.isFalse(yield* seesHunkHeader(page, hunkFile.path, 0), 'scrolled to the second hunk, the first header is out of sight')
            yield* pressKey(page, 'Shift+N')
            yield* seeAttached(page, `[data-review-file="${hunkFile.path}"] [data-hunk="0"][data-active="true"]`)
            yield* shoot('01-hunk-back')
            assert.isTrue(yield* seesHunkHeader(page, hunkFile.path, 0), 'Shift+N shows the @@ header of the hunk it walked back to')
            yield* Effect.promise(() => page.evaluate(() => document.querySelector('[data-hunk-room]')?.remove()))

            // Owner 2026-12-11: the summary bar scrolled away. Scrolled into a file, the bar sticks at the top of the
            // lane and the file's head right under it (GitHub's Files changed).
            // The tallest open file, scrolled 60 px under the bar: its head has lines below it to stick over.
            const stuck = yield* Effect.promise(async () => {
              const scrolled = await page.evaluate(() => {
                const box = [...document.querySelectorAll('[data-review-file][data-open="true"]')].sort(
                  (left, right) => right.getBoundingClientRect().height - left.getBoundingClientRect().height,
                )[0]
                let lane = box?.parentElement ?? null
                while (lane !== null && !(['auto', 'scroll'].includes(getComputedStyle(lane).overflowY) && lane.scrollHeight > lane.clientHeight + 1))
                  lane = lane.parentElement
                if (box === undefined || lane === null) return null
                box.setAttribute('data-sticky-probe', '')
                // The fixture's change set is short: room below its last file, so its head can scroll under the bar.
                const room = document.createElement('div')
                room.setAttribute('data-sticky-room', '')
                room.style.height = '2000px'
                document.querySelector('[data-review-files]')?.append(room)
                lane.scrollTo({ top: lane.scrollTop + box.getBoundingClientRect().top - lane.getBoundingClientRect().top + 60, behavior: 'instant' })
                return box.getBoundingClientRect().height
              })
              if (scrolled === null) return null
              await page.waitForTimeout(300)
              return page.evaluate(height => {
                const box = document.querySelector('[data-sticky-probe]')
                const head = box?.querySelector('[data-review-file-head]') ?? null
                const summary = document.querySelector('[data-review-stats]')
                let lane = box?.parentElement ?? null
                while (lane !== null && !(['auto', 'scroll'].includes(getComputedStyle(lane).overflowY) && lane.scrollHeight > lane.clientHeight + 1))
                  lane = lane.parentElement
                if (box === null || head === null || summary === null || lane === null) return null
                return {
                  height,
                  lane: lane.getBoundingClientRect().top,
                  box: box.getBoundingClientRect().top,
                  summary: summary.getBoundingClientRect().top,
                  summaryBottom: summary.getBoundingClientRect().bottom,
                  head: head.getBoundingClientRect().top,
                }
              }, scrolled)
            })
            assert.isNotNull(stuck, 'the files scroll in a lane')
            if (stuck !== null) {
              assert.isBelow(stuck.box, stuck.summaryBottom, 'the file scrolled under the bar')
              assert.approximately(stuck.summary, stuck.lane, 2, 'the summary bar sticks at the top of the lane')
              assert.approximately(stuck.head, stuck.summaryBottom, 2, "the file's head sticks right under the summary bar")
            }
            yield* shoot('02-sticky')
            yield* Effect.promise(() => page.evaluate(() => document.querySelector('[data-sticky-room]')?.remove()))

            // Split is the wide screen's reading: the same hunks in two columns, and no toggle on a phone.
            if (phone(viewport)) assert.isFalse(yield* visible(page, '[data-review-layout="split"]'), 'a phone draws one column')
            if (!phone(viewport)) {
              yield* clickSelector(page, '[data-review-layout="split"]')
              yield* seeAttached(page, '[data-review-layout="split"][aria-pressed="true"]')
              // A code area under 700 px reads unified whatever the toggle says (`narrowWidth`): widen the window to see the columns.
              yield* Effect.promise(() => page.setViewportSize({ width: 1920, height: viewport.height }))
              yield* seeAttached(page, `[data-review-file="${hunkFile.path}"] .cm-mergeView`)
              assert.strictEqual(
                yield* Effect.promise(() => page.locator(`[data-review-file="${hunkFile.path}"] .cm-mergeViewEditor`).count()),
                2,
                'split draws the base and the head side by side',
              )
              yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
              yield* clickSelector(page, '[data-review-layout="unified"]')
              yield* seeAttached(page, '[data-review-layout="unified"][aria-pressed="true"]')
            }

            // A clicked line is the place the file head's Comment opens its one-line input on; posting it adds an annotation
            // draft on that line (`annotations.add`).
            yield* clickSelector(page, `[data-review-file="${hunkFile.path}"] .cm-changedLine`)
            yield* clickSelector(page, `[data-review-comment="${hunkFile.path}"]`)
            yield* seeAttached(page, '[data-review-editor^="new:"]')
            yield* fill(page, '#review-line-comment', 'Name the version.')
            yield* clickSelector(page, '#review-line-comment-add')
            yield* seeText(page, '[data-comment]', 'Name the version.')
            yield* seeText(page, '[data-comment]', 'Pending')
            yield* shoot('02-comment')

            // The comment the input posted is one draft annotation, anchored on the line it names; it waits for the next message.
            const posted = (yield* readLineComments(page, thread)).filter(comment => comment.comment === 'Name the version.')
            assert.strictEqual(posted.length, 1, 'one submission is one draft')
            assert.strictEqual(posted[0]?.path, hunkFile.path)
            assert.strictEqual(posted[0]?.side, 'new')
            assert.isNumber(posted[0]?.startLine)

            if (phone(viewport)) {
              // The tree a file pick folded away: reopened, it stacks above the file list and keeps its 44 px rows.
              yield* openTree(page)
              yield* seeTouchTarget(page, '[data-file]')
              // One column: the tree stacks above the files, and nothing scrolls the page sideways at 390 px.
              const tree = yield* Effect.promise(() => page.locator('[data-review-tree]').boundingBox())
              const shownFiles = yield* Effect.promise(() => page.locator('[data-review-file]').first().boundingBox())
              assert.isNotNull(tree)
              assert.isNotNull(shownFiles)
              assert.isBelow((tree?.y ?? 0) + (tree?.height ?? 0), (shownFiles?.y ?? 0) + 1, 'the file tree stacks above the files')
              const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
              assert.isAtMost(overflow, 0, `the panel never scrolls the page sideways (overflows by ${overflow} px)`)
              assert.deepStrictEqual(yield* fileHeadFaults(page), [], 'every file head keeps its name off the icons beside it at 390 px')
            }

            // Viewed (GitHub's checkbox): the mark is stored for the version shown, counted, and the next file becomes current.
            const after = yield* readThreadDiff(page, thread)
            yield* seeText(page, '[data-review-progress]', `0 of ${after.files.length} viewed`)
            yield* clickSelector(page, `[data-review-viewed="${hunkFile.path}"]`)
            yield* seeText(page, '[data-review-progress]', `1 of ${after.files.length} viewed`)
            yield* seeAttached(page, `[data-file="${hunkFile.path}"][data-viewed="true"]`)
            yield* seeAttached(page, `[data-review-file]:not([data-review-file="${hunkFile.path}"])[data-current="true"]`)
            const marked = yield* readThreadDiff(page, thread)
            assert.deepStrictEqual(
              marked.files.filter(file => file.viewed).map(file => file.path),
              [hunkFile.path],
              'the mark is on reviews.threadDiff, for that file only',
            )
            yield* shoot('03-viewed')
            if (phone(viewport)) yield* seeTouchTarget(page, '[data-review-file] label')

            // Back in the thread, the comment waits above the message box and leaves with the next message typed there.
            yield* openThread(page, viewport, titleOf(viewport))
            yield* seeText(page, '[data-annotations="open"]', '1 annotation')
            yield* fill(page, '#message-draft', 'See my comment')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-part="message-quote"]', 'Name the version.')
            yield* Effect.promise(() => page.locator('[data-annotations="open"]').waitFor({ state: 'detached' }))
            // Read back from the server: the stored message holds the comment on its line, and no draft is left.
            const sent = (yield* readQuotes(page, thread)).map(({ comment, path, startLine }) => ({ comment, path, startLine }))
            assert.deepStrictEqual(sent, [{ comment: 'Name the version.', path: hunkFile.path, startLine: posted[0]?.startLine }])
            assert.deepStrictEqual(yield* readLineComments(page, thread), [], 'a sent comment is no longer a draft')

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the island mounts, reads and writes its own state')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, creates a JJ repository and a thread workspace, then drives
      // two viewports: measured ~45 s.
      180_000,
    )

    it.effect(
      'keeps a renamed nested path, a 200-character line and the comment editor inside a narrow pane, and anchors a deleted line’s comment across a file switch',
      () =>
        Effect.gen(function* () {
          const project = yield* makeProject
          const { paths, open, pageErrors } = yield* openProjectSession(project)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-review-narrow-${name}.png`)
            const title = `Review narrow pane (${viewport.name})`
            const { thread } = yield* fixture({ page, project, title })
            yield* openThread(page, viewport, title)
            yield* openFromPalette(page, 'Open Changes')
            yield* seeAttached(page, '[data-review-panel]')

            // A phone is a narrow pane already. A wide window narrows the pane instead: the panel moves into the right
            // dock and the splitter is dragged out 40 px, to 360, where the window's own breakpoints say nothing about it.
            if (!phone(viewport)) {
              yield* clickSelector(page, '[data-wb-center] [data-wb-menu]')
              yield* clickSelector(page, '[data-wb-center] [data-wb-action="toRight"]')
              yield* seeAttached(page, '[data-wb-dock="right"] [data-review-panel]')
              yield* Effect.promise(async () => {
                const handle = page.locator('[data-wb-dock-splitter="right"]')
                const box = await handle.boundingBox()
                if (box === null) throw new Error('the right dock has no splitter to drag')
                const x = box.x + box.width / 2
                const y = box.y + box.height / 2
                await page.mouse.move(x, y)
                await page.mouse.down()
                await page.mouse.move(x - 40, y, { steps: 8 })
                await page.mouse.up()
              })
            }
            const pane = yield* boxOf(page, '[data-review-panel]')
            assert.isAtMost(pane.width, 400, `the pane is narrow (${pane.width} px wide)`)

            // The row names the new path, and the whole `old → new` text stays reachable through its tooltip.
            yield* chooseFile(page, nestedNew)
            yield* seeAttached(page, `[data-review-file="${nestedNew}"][data-current="true"]`)
            const renamed = yield* text(page, `[data-file="${nestedNew}"]`)
            assert.include(renamed, 'a-more-descriptive-module-name.ts', 'a renamed row names its new path')
            assert.strictEqual(
              yield* attribute(page, `[data-file="${nestedNew}"]`, 'data-tip'),
              `${nestedOld} → ${nestedNew}`,
              'the full old → new text is reachable even where the row wraps',
            )
            // Counts are only drawn when they say something, and a pane under 520 px folds them away (`headCounts`):
            // the change set still counts the file, and the row never shows a `+0 −0`.
            const counted = (yield* readThreadDiff(page, thread)).files.find(file => file.path === chunkPath)
            assert.isAbove((counted?.additions ?? 0) + (counted?.deletions ?? 0), 0, 'the change set counts the changed file')
            assert.notInclude(yield* text(page, `[data-review-file-head="${chunkPath}"]`), '−0')
            yield* shoot('01-rename')

            // A 200-character line scrolls inside the code view (an editor's reading, as GitHub's and VS Code's diffs do): the
            // view never widens past the pane, and nothing scrolls the page or the pane sideways.
            yield* chooseFile(page, chunkPath)
            yield* seeAttached(page, `[data-review-file="${chunkPath}"]`)
            const code = yield* boxOf(page, `[data-review-file="${chunkPath}"] .cm-editor`)
            assert.isAtMost(code.x + code.width, pane.x + pane.width + 1, 'the code view of the 200-character line stays inside the pane')
            const longText = `[data-review-file="${chunkPath}"] .cm-changedLine`
            assert.strictEqual(yield* text(page, longText), chunkLong.trimEnd(), 'the 200-character line is drawn whole, not cut')
            const longLine = yield* metricsOf(page, longText)
            assert.isAtMost(longLine.root, 0, 'the diff never scrolls the page sideways')
            const paneMetrics = yield* metricsOf(page, '[data-review-panel]')
            assert.isAtMost(paneMetrics.scroll - paneMetrics.client, 1, 'the pane itself never scrolls sideways')
            // Read while the line is wrapped (the wide branch below): an unwrapped line has nothing to measure.
            const signIndent = Effect.promise(() =>
              page
                .locator(`[data-review-file="${chunkPath}"] .cm-changedLine`)
                .first()
                .evaluate(line => getComputedStyle(line, '::before').textIndent),
            )
            if (phone(viewport)) {
              // A phone hides the Wrap button (`styles.wrap`), and with the look off nothing wraps the diff in its place:
              // the 200-character line keeps the one row a short line takes and scrolls inside the code view, as it does
              // on main at 390 px. Whether a phone's diff should wrap by itself is a change of its own, not a test's.
              assert.isFalse(yield* visible(page, '[data-review-wrap]'), 'a phone draws no Wrap button')
              const shortRow = (yield* boxOf(page, `[data-review-file="${chunkPath}"] .cm-deletedChunk .cm-deletedLine`)).height
              assert.isAtMost((yield* boxOf(page, longText)).height, shortRow + 1, 'an unwrapped 200-character line keeps one row on a phone')
              const phoneCode = yield* metricsOf(page, `[data-review-file="${chunkPath}"] .cm-scroller`)
              assert.isAbove(phoneCode.scroll - phoneCode.client, 1, 'the code view scrolls the line sideways, since nothing wraps it')
            } else {
              // Wrap breaks that line into rows at the pane's edge, and gives the one row back when pressed again.
              const oneRow = (yield* boxOf(page, longText)).height
              yield* clickSelector(page, '[data-review-wrap]')
              yield* seeAttached(page, `[data-review-file="${chunkPath}"] .cm-lineWrapping`)
              assert.isAtLeast((yield* boxOf(page, longText)).height, oneRow * 3, 'a wrapped 200-character line takes several rows')
              const wrappedCode = yield* metricsOf(page, `[data-review-file="${chunkPath}"] .cm-scroller`)
              assert.isAtMost(wrappedCode.scroll - wrappedCode.client, 1, 'nothing is left to scroll sideways')
              assert.strictEqual(yield* signIndent, '0px', 'the + of a wrapped line stays in view')
              yield* clickSelector(page, '[data-review-wrap]')
              yield* seeAttached(page, `[data-review-file="${chunkPath}"] .cm-content:not(.cm-lineWrapping)`)
            }
            // One file is selected at a time, and both signs of a changed line are still drawn.
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-file][data-selected="true"]').count()),
              1,
              'the tree carries one selected-file cue',
            )
            assert.isTrue(yield* visible(page, `[data-review-file="${chunkPath}"] .cm-changedLine`), 'an added line is drawn')
            assert.isTrue(yield* visible(page, `[data-review-file="${chunkPath}"] .cm-deletedChunk`), 'the line it replaced is drawn above it')
            // A narrow pane stacks the tree above the files rather than squeezing both into one row.
            yield* openTree(page)
            const tree = yield* boxOf(page, '[data-review-tree]')
            const shown = yield* boxOf(page, '[data-review-file]')
            assert.isBelow(tree.y + tree.height, shown.y + 1, 'the tree sits above the files in a narrow pane')

            // The comment editor and its two controls stay inside the pane, whichever row opened them.
            yield* clickSelector(page, longText)
            yield* clickSelector(page, `[data-review-comment="${chunkPath}"]`)
            yield* seeAttached(page, '[data-review-editor]')
            // Measured again here: the dragged splitter widens the pane a frame or two after the mouse is up, so the box read
            // right after the drag can still start too far right.
            const settled = yield* boxOf(page, '[data-review-panel]')
            const editor = yield* boxOf(page, '[data-review-editor]')
            const add = yield* boxOf(page, '#review-line-comment-add')
            const cancel = yield* boxOf(page, '#review-line-comment-cancel')
            for (const [name, control] of [
              ['Comment', add],
              ['Cancel', cancel],
            ] as const) {
              assert.isAtLeast(control.x, settled.x - 1, `${name} starts inside the pane`)
              assert.isAtMost(control.x + control.width, settled.x + settled.width + 1, `${name} ends inside the pane`)
              assert.isAtLeast(control.height, 24, `${name} stays a control, not a word in the row`)
            }
            assert.isAtMost(editor.x + editor.width, settled.x + settled.width + 1, 'the comment editor stays inside the pane')
            if (phone(viewport)) {
              yield* seeTouchTarget(page, '#review-line-comment-add')
              yield* seeTouchTarget(page, '#review-line-comment-cancel')
            }
            yield* shoot('02-editor')

            // A deleted line's comment anchors on the old line it was written on, whichever file was looked at between.
            yield* clickSelector(page, '#review-line-comment-cancel')
            const deleted = '[data-review-file="gone.txt"] .cm-side-base .cm-line'
            yield* chooseFile(page, 'gone.txt')
            yield* seeAttached(page, '[data-review-file="gone.txt"]')
            yield* clickSelector(page, deleted)
            yield* clickSelector(page, '[data-review-comment="gone.txt"]')
            yield* seeAttached(page, '[data-review-editor^="old:"]')
            const deletedLine = (yield* attribute(page, '[data-review-editor]', 'data-review-editor'))?.slice('old:'.length) ?? null
            assert.isNotNull(deletedLine, 'a deleted line anchors on the old side')
            yield* chooseFile(page, chunkPath)
            yield* seeAttached(page, `[data-review-file="${chunkPath}"]`)
            yield* chooseFile(page, 'gone.txt')
            yield* seeAttached(page, '[data-review-file="gone.txt"]')
            yield* clickSelector(page, deleted)
            yield* clickSelector(page, '[data-review-comment="gone.txt"]')
            yield* seeAttached(page, `[data-review-editor="old:${deletedLine}"]`)
            yield* fill(page, '#review-line-comment', 'Why delete this file?')
            yield* clickSelector(page, '#review-line-comment-add')
            yield* seeText(page, '[data-review-file="gone.txt"] [data-comment]', 'Why delete this file?')
            const posted = (yield* readLineComments(page, thread)).find(comment => comment.comment === 'Why delete this file?')
            assert.isDefined(posted, 'the comment is a draft annotation')
            assert.strictEqual(posted?.path, 'gone.txt')
            assert.strictEqual(posted?.side, 'old', 'the comment is anchored on the deleted line, not the new side')
            assert.strictEqual(String(posted?.startLine), deletedLine, 'the comment keeps the deleted line number across the switch')
            yield* shoot('03-deleted-comment')

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the panel reflows and writes from inside its pane')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then drives both viewports: one pane narrowing, the other a whole phone.
      180_000,
    )

    // GitHub's image diff and DSH's image-preview: a changed image is drawn where a binary placeholder was (VISION 5.17).
    it.effect(
      'draws an added image from the thread workspace instead of a binary note, inside the pane',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { paths, open, pageErrors } = yield* openProjectSession(project)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const title = `Review image (${viewport.name})`
            const { workspace } = yield* fixture({ page, project, title })
            yield* fs.makeDirectory(path.join(workspace, 'artifacts'), { recursive: true })
            yield* fs.writeFile(path.join(workspace, 'artifacts', 'shot.png'), bytesOf(shotPng))
            yield* openThread(page, viewport, title)
            yield* openFromPalette(page, 'Open Changes')
            yield* seeAttached(page, '[data-file="artifacts/shot.png"][data-binary="true"]')
            yield* chooseFile(page, 'artifacts/shot.png')
            yield* seeAttached(page, '[data-review-image="artifacts/shot.png"]')
            const drawn = yield* Effect.promise(() =>
              page.locator('[data-review-image]').evaluate(element => (element instanceof HTMLImageElement ? element.naturalWidth : 0)),
            )
            assert.strictEqual(drawn, 160, 'the image decodes at its own width')
            yield* seeText(page, '[data-review-image-size]', 'B')
            const image = yield* boxOf(page, '[data-review-image]')
            const pane = yield* boxOf(page, '[data-review-panel]')
            assert.isAtMost(image.x + image.width, pane.x + pane.width + 1, 'the image stays inside the pane')
            // A binary that is not an image keeps its note.
            yield* chooseFile(page, 'binary.bin')
            yield* seeText(page, '[data-review-no-hunks]', 'Binary file')
            yield* chooseFile(page, 'artifacts/shot.png')
            yield* seeAttached(page, '[data-review-image="artifacts/shot.png"]')
            yield* paths.shoot(page, `${viewport.name}-review-panel-04-image.png`)
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the panel reads and draws the image')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then drives both viewports.
      180_000,
    )

    // GitHub's 2-up image diff: what a picture was, beside what it is now (VISION 5.17).
    it.effect(
      'draws a modified image before and after, side by side or stacked on a phone; a deleted one as it was; a renamed one from its old name',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* projectWith(basePictures)
          const { paths, open, pageErrors } = yield* openProjectSession(project)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const title = `Review pictures (${viewport.name})`
            const { workspace } = yield* fixture({ page, project, title })
            const art = path.join(workspace, 'art')
            yield* fs.writeFile(path.join(art, 'changed.png'), bytesOf(pngOf.after))
            yield* fs.remove(path.join(art, 'gone.png'))
            yield* fs.rename(path.join(art, 'was.png'), path.join(art, 'renamed.png'))
            yield* openThread(page, viewport, title)
            yield* openFromPalette(page, 'Open Changes')

            const widthOf = (selector: string) =>
              Effect.gen(function* () {
                yield* seeAttached(page, selector)
                return yield* Effect.promise(() =>
                  page.locator(selector).evaluate(async element => {
                    if (!(element instanceof HTMLImageElement)) return 0
                    await element.decode()
                    return element.naturalWidth
                  }),
                )
              })
            yield* seeAttached(page, '[data-file="art/changed.png"]')
            yield* chooseFile(page, 'art/changed.png')
            assert.strictEqual(yield* widthOf('[data-review-image-before="art/changed.png"]'), 40, 'the base’s picture is the one before')
            assert.strictEqual(yield* widthOf('[data-review-image="art/changed.png"]'), 80, 'the workspace’s picture is the one after')
            const pair = '[data-review-file="art/changed.png"] '
            yield* seeText(page, `${pair}[data-review-image-size="old"]`, `Before · ${bytesOf(pngOf.before).length} B`)
            yield* seeText(page, `${pair}[data-review-image-size="new"]`, `After · ${bytesOf(pngOf.after).length} B`)
            const old = yield* boxOf(page, `${pair}[data-review-image-side="old"]`)
            const next = yield* boxOf(page, `${pair}[data-review-image-side="new"]`)
            if (phone(viewport)) assert.isAtLeast(next.y, old.y + old.height, 'a phone stacks before over after')
            else {
              assert.strictEqual(next.y, old.y, 'a wide pane sets both on one row')
              assert.isAtLeast(next.x, old.x + old.width, 'before stands left of after')
            }
            const pane = yield* boxOf(page, '[data-review-panel]')
            assert.isAtMost(next.x + next.width, pane.x + pane.width + 1, 'both stay inside the pane')
            const head = yield* boxOf(page, '[data-review-file-head="art/changed.png"]')
            assert.isAtLeast(old.y, head.y + head.height, 'the file picked in the tree opens with its first size line in sight, not under its stuck head')
            yield* paths.shoot(page, `${viewport.name}-review-panel-05-image-before-after.png`)

            yield* chooseFile(page, 'art/gone.png')
            assert.strictEqual(yield* widthOf('[data-review-image-before="art/gone.png"]'), 40, 'a deleted picture is drawn as it was')
            yield* chooseFile(page, 'art/renamed.png')
            assert.strictEqual(yield* widthOf('[data-review-image-before="art/renamed.png"]'), 80, 'a renamed picture is read under its old name')
            assert.strictEqual(yield* widthOf('[data-review-image="art/renamed.png"]'), 80, 'and under its new one')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the panel reads and draws both sides')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then drives both viewports.
      180_000,
    )
  })
})
