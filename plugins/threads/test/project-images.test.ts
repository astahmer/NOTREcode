import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { maxProjectImageBytes, ProjectImage, projectsAdd, projectsDetectedImage, projectsList, projectsSetImage } from '../src/projects-contracts.ts'
import { makeThreadsPlugin, threadsPlugin } from '../src/index.ts'
import { database } from './harness.ts'

/**
 * A project's picture (owner, 2026-12-18; views-and-projects VP17): a bubble draws it instead of the initials, as a
 * Discord server icon. A person sets it (`projects.setImage`, a small `data:` URL) or the folder's own logo or favicon is
 * found and shown, read-only; clearing a set one brings the found one back.
 */

const pngBytes = (size = 16) => Uint8Array.from({ length: size }, (_, index) => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][index] ?? index % 251)
const dataUrl = (type: string, bytes: Uint8Array | string) => `data:${type};base64,${Base64.encode(bytes)}`
const png = dataUrl('image/png', pngBytes())
const decode = Schema.decodeUnknownResult(ProjectImage)
const problem = (url: string) => {
  const result = decode(url)
  return Result.isFailure(result) ? String(result.failure) : undefined
}

describe('a project image', () => {
  it('accepts a small PNG, JPEG, WebP or plain SVG data URL', () => {
    assert.isUndefined(problem(png))
    assert.isUndefined(problem(dataUrl('image/jpeg', Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2))))
    assert.isUndefined(problem(dataUrl('image/webp', Uint8Array.of(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50))))
    assert.isUndefined(problem(dataUrl('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4" fill="red"/></svg>')))
  })

  it('refuses an oversized image, one that is not an image, bytes that lie about their type and a script-bearing SVG, saying what to pick', () => {
    const oversized = problem(dataUrl('image/png', pngBytes(maxProjectImageBytes + 1)))
    assert.include(oversized ?? '', 'at most 256 KB')
    assert.include(problem(dataUrl('text/plain', 'hello')) ?? '', 'not an image type')
    assert.include(problem(dataUrl('image/png', 'GIF89a not a png')) ?? '', 'not image/png')
    assert.include(problem('https://example.com/logo.png') ?? '', 'data URL')
    assert.include(problem(dataUrl('image/svg+xml', '<svg><script>alert(1)</script></svg>')) ?? '', 'script')
    assert.include(problem(dataUrl('image/svg+xml', '<svg onload="alert(1)"></svg>')) ?? '', 'script')
    assert.include(problem(dataUrl('image/svg+xml', '<svg><image href="https://tracker.example/p.png"/></svg>')) ?? '', 'outside references')
    assert.include(problem(dataUrl('image/svg+xml', 'plain text')) ?? '', '<svg>')
  })
})

/** A scratch project folder, added to the known projects. */
const scratchProject = (kernel: Effect.Success<ReturnType<typeof makeKernelWithBus>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'project-image-' }))
    yield* kernel.invoke(projectsAdd, { path: folder })

    return { folder, fs, path }
  })

const listed = (kernel: Effect.Success<ReturnType<typeof makeKernelWithBus>>, folder: string) =>
  kernel.invoke(projectsList, {}).pipe(
    Effect.map(result => result.projects.find(project => project.path === folder)),
    Effect.map(project => ({ image: project?.image ?? null, imageSource: project?.imageSource ?? null })),
  )

describe('projects.setImage', () => {
  it('serves only a full interactive client (the web app, the TUI): never a paired token or a guest', () => {
    assert.deepStrictEqual(projectsSetImage.exposure, ['ui'])
    assert.include(projectsSetImage.description, 'Runs only when the person asked')
  })

  it.live('sets the picture projects.list returns, and clears it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const { folder } = yield* scratchProject(kernel)
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: null, imageSource: null }, 'nothing set, nothing found')

      const set = yield* kernel.invoke(projectsSetImage, { path: folder, image: png })
      assert.deepStrictEqual([set.image, set.imageSource], [png, 'set'])
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: png, imageSource: 'set' })

      const cleared = yield* kernel.invoke(projectsSetImage, { path: folder, image: null })
      assert.deepStrictEqual([cleared.image, cleared.imageSource], [null, null])
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: null, imageSource: null })
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('refuses an unknown project with the next step, and an invalid image before anything is written', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const { folder } = yield* scratchProject(kernel)
      const unknown = yield* Effect.flip(kernel.invoke(projectsSetImage, { path: '/nowhere/at/all', image: png }))
      assert.strictEqual(unknown._tag, 'ProjectUnavailable')
      assert.include(unknown._tag === 'ProjectUnavailable' ? unknown.hint : '', 'notre projects add')
      const refused = yield* Effect.flip(kernel.invoke(projectsSetImage, { path: folder, image: dataUrl('image/svg+xml', '<svg><script>x()</script></svg>') }))
      assert.strictEqual(refused._tag, 'ProjectImageRejected')
      assert.include(refused._tag === 'ProjectImageRejected' ? refused.hint : '', 'Change image')
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: null, imageSource: null })
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})

describe('projects.detectedImage', () => {
  it('serves only a full interactive client (the web app, the TUI): never a paired token or a guest', () => {
    assert.deepStrictEqual(projectsDetectedImage.exposure, ['ui'])
  })

  it.live('answers the folder’s own logo even when a person set another picture, and null when it has none', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const { folder, fs, path } = yield* scratchProject(kernel)
      yield* fs.makeDirectory(path.join(folder, '.github'))
      yield* fs.writeFile(path.join(folder, '.github', 'logo.png'), pngBytes(32))
      const found = dataUrl('image/png', pngBytes(32))
      yield* kernel.invoke(projectsSetImage, { path: folder, image: png })
      assert.deepStrictEqual(yield* kernel.invoke(projectsDetectedImage, { path: folder }), { path: folder, image: found })

      const bare = yield* scratchProject(kernel)
      assert.deepStrictEqual(yield* kernel.invoke(projectsDetectedImage, { path: bare.folder }), { path: bare.folder, image: null })
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('refuses an unknown project with the next step', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const unknown = yield* Effect.flip(kernel.invoke(projectsDetectedImage, { path: '/nowhere/at/all' }))
      assert.strictEqual(unknown._tag, 'ProjectUnavailable')
      assert.include(unknown._tag === 'ProjectUnavailable' ? unknown.hint : '', 'notre projects add')
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})

describe('a detected project image', () => {
  it.live('shows the folder’s logo when none is set, gives way to a set one, and comes back when that is cleared', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const { folder, fs, path } = yield* scratchProject(kernel)
      yield* fs.makeDirectory(path.join(folder, 'public'))
      yield* fs.writeFile(path.join(folder, 'public', 'favicon.png'), pngBytes(32))
      const found = dataUrl('image/png', pngBytes(32))
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: found, imageSource: 'detected' })

      yield* kernel.invoke(projectsSetImage, { path: folder, image: png })
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: png, imageSource: 'set' })
      yield* kernel.invoke(projectsSetImage, { path: folder, image: null })
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: found, imageSource: 'detected' })
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('prefers a logo to a favicon, skips a file that is not the image it claims and a script-bearing SVG', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const { folder, fs, path } = yield* scratchProject(kernel)
      yield* fs.writeFileString(path.join(folder, 'logo.svg'), '<svg onload="alert(1)"></svg>')
      yield* fs.writeFileString(path.join(folder, 'logo.png'), 'not a png at all')
      yield* fs.writeFile(path.join(folder, 'icon.png'), pngBytes(24))
      yield* fs.writeFile(path.join(folder, 'favicon.png'), pngBytes(40))
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: dataUrl('image/png', pngBytes(24)), imageSource: 'detected' })
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('finds nothing while detection is turned off (detectProjectImages: false)', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeThreadsPlugin({ detectProjectImages: false })])
      const { folder, fs, path } = yield* scratchProject(kernel)
      yield* fs.writeFile(path.join(folder, 'logo.png'), pngBytes(24))
      assert.deepStrictEqual(yield* listed(kernel, folder), { image: null, imageSource: null })
    }).pipe(Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  /** 2026-12-24: every turn asked for the list of projects at a server start, and each waited 7 s for its own search. */
  it.live('looks into a folder once for callers that ask together, and not at all for one that wants no picture', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const looks: Array<string> = []
      const watched = Layer.succeed(FileSystem.FileSystem, {
        ...real,
        stat: file =>
          Effect.andThen(
            Effect.sync(() => looks.push(file)),
            real.stat(file),
          ),
      })
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin])
        const { folder, fs, path } = yield* scratchProject(kernel)
        const logo = path.join(folder, 'logo.png')
        yield* fs.writeFile(logo, pngBytes(24))
        const looksAtLogo = () => looks.filter(file => file === logo).length

        const plain = yield* kernel.invoke(projectsList, { images: false })
        assert.deepStrictEqual(
          plain.projects.map(project => [project.path, project.image, project.imageSource]),
          [[folder, null, null]],
        )
        assert.strictEqual(looksAtLogo(), 0, 'a caller that wants no picture reads no project folder')

        const found = { image: dataUrl('image/png', pngBytes(24)), imageSource: 'detected' as const }
        assert.deepStrictEqual(yield* Effect.all([listed(kernel, folder), listed(kernel, folder), listed(kernel, folder)], { concurrency: 3 }), [
          found,
          found,
          found,
        ])
        assert.deepStrictEqual(yield* listed(kernel, folder), found)
        assert.strictEqual(looksAtLogo(), 1, 'one search serves every caller')
      }).pipe(Effect.provide(database), Effect.provide(watched))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
