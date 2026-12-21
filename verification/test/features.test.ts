import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Features } from '../src/features/check.ts'
import { decodeFile, type Feature } from '../src/features/schema.ts'

/**
 * `features:check` over small fixture repositories: each one has the two files the check reads outside the plugin
 * folder (the feature map and VISION.md), one catalog page pointing at the package, and the files it names.
 */

const map = `# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| backlog | \`plugins/backlog\` | \`backlog.list\` \`backlog.move\` | \`notre ops run backlog.list\` | \`plugins/backlog/test/\` |
`

const vision = `# Vision

## 1. Core platform

1. ✓ Every behavior is a typed operation.
2. ◐ A partly built line.
`

const testFile = `import { describe, it } from '@effect/vitest'

describe('backlog', () => {
  it('lists the items of a board', () => {})
  it('moves an item to done', () => {})
})
`

/**
 * A real 1x1 PNG: the 8-byte signature, a 13-byte IHDR, then the IDAT and IEND that make it open as an image. The check
 * reads only the header, so a fixture that is a header alone would prove less than a capture does.
 */
const png = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x7a, 0x5e, 0xab, 0x3f, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
])

/** The same PNG with its IHDR width zeroed: the bytes are a signature, but nothing could ever have been captured. */
const zeroWidth = png.slice()
zeroWidth.set([0, 0, 0, 0], 16)

const feature = (overrides: Partial<Feature> = {}) => ({
  plugin: 'backlog',
  features: [
    {
      id: 'board',
      title: 'The board',
      summary: 'People and agents share one kanban board.',
      surfaces: ['web'],
      operations: ['backlog.list', 'backlog.move'],
      vision: ['1.1'],
      proof: [
        { kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'lists the items of a board' },
        { kind: 'screenshot', desktop: 'apps/web/artifacts/board-desktop.png', phone: 'apps/web/artifacts/board-phone.png' },
      ],
      ...overrides,
    },
  ],
})

/** A repository laid out for one check: catalog page, feature map, VISION.md, and the files a proof names. */
const repository = (options: { readonly features: string; readonly files?: Readonly<Record<string, string | Uint8Array>>; readonly caps?: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'features-check-' })
    const files = {
      'docs/catalog/backlog.md': '---\nreadme: plugins/backlog/README.md\n---\n\nA board.\n',
      'plugins/backlog/README.md': '# backlog\n',
      'plugins/backlog/features.json': options.features,
      'plugins/backlog/test/backlog.test.ts': testFile,
      'apps/web/artifacts/board-desktop.png': png,
      'apps/web/artifacts/board-phone.png': png,
      '.agents/skills/verify-notrecode/references/feature-map.md': map,
      'VISION.md': vision,
      ...options.files,
    } satisfies Record<string, string | Uint8Array>
    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      if (typeof content === 'string') yield* fs.writeFileString(path.join(root, file), content)
      else yield* fs.writeFile(path.join(root, file), content)
    }
    if (options.caps !== undefined) {
      yield* fs.makeDirectory(path.join(root, 'verification', 'features'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'verification', 'features', 'caps.json'), options.caps)
    }

    return root
  })

const kinds = (report: { readonly findings: ReadonlyArray<{ readonly kind: string }> }) => report.findings.map(finding => finding.kind)

/** `packages/ui-scenes/index.json` as `SceneIndex.toJson` writes it: one entry per plugin declaration, every scene field. */
const sceneIndex = (
  entries: ReadonlyArray<{ readonly plugin: string; readonly scenes: ReadonlyArray<{ readonly id: string; readonly viewport?: 'desktop' | 'phone' }> }>,
) =>
  JSON.stringify(
    entries.map(entry => ({
      plugin: entry.plugin,
      file: `plugins/${entry.plugin}/ui/scenes.ts`,
      scenes: entry.scenes.map(scene => ({ id: scene.id, label: scene.id, state: 'populated', viewport: scene.viewport ?? 'desktop', fixtures: [] })),
    })),
  )

describe('features:check', () => {
  it.effect('accepts a WebP capture beside a PNG and refuses mislabeled or truncated images', () =>
    Effect.gen(function* () {
      const file = 'apps/web/artifacts/board-phone.webp'
      const features = JSON.stringify(feature()).replace('board-phone.png', 'board-phone.webp')
      const webp = Uint8Array.from(atob('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='), c => c.charCodeAt(0))
      for (const bytes of [webp, png, webp.slice(0, 16)]) {
        const root = yield* repository({ features, files: { [file]: bytes } })
        const report = yield* Features.run({ repoRoot: root })
        expect(report.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual(
          bytes === webp ? [] : [`${file} is not a WebP image`],
        )
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
  it.effect('checks per-surface evidence and scene ownership for migrated features', () =>
    Effect.gen(function* () {
      const manifest = feature({ surfaces: ['web', 'cli'] })
      manifest.features[0] = {
        ...manifest.features[0],
        evidenceVersion: 1,
        evidence: {
          web: { scenes: ['board-populated'], screenshots: ['apps/web/artifacts/board-desktop.png', 'apps/web/artifacts/board-phone.png'], recordings: [] },
          cli: { scenes: [], screenshots: [], recordings: ['apps/cli/artifacts/board.txt'] },
        },
      }
      const files = {
        'packages/ui-scenes/index.json': sceneIndex([{ plugin: 'backlog', scenes: [{ id: 'board-populated' }] }]),
        'apps/cli/artifacts/board.txt': 'board',
      }
      const root = yield* repository({ features: JSON.stringify(manifest), files })
      const report = yield* Features.run({ repoRoot: root })
      expect(report.findings.filter(finding => finding.kind === 'broken')).toEqual([])
      expect(Features.exitWorthy(report)).toBe(false)

      const invalid = {
        ...manifest,
        features: [
          {
            ...manifest.features[0],
            evidence: {
              web: { scenes: ['board-missing', 'other-populated', 'board-phone'], screenshots: ['apps/web/artifacts/gone.png'], recordings: [] },
              cli: { scenes: [], screenshots: [], recordings: ['apps/cli/artifacts/gone.txt'] },
            },
          },
        ],
      }
      const badRoot = yield* repository({
        features: JSON.stringify(invalid),
        files: {
          ...files,
          'packages/ui-scenes/index.json': sceneIndex([
            { plugin: 'other', scenes: [{ id: 'other-populated' }] },
            { plugin: 'backlog', scenes: [{ id: 'board-phone', viewport: 'phone' }] },
          ]),
        },
      })
      const bad = yield* Features.run({ repoRoot: badRoot })
      const broken = bad.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)
      // An unknown id, one another plugin owns (naming its owner), and two absent files; the phone scene is a Web scene,
      // because a phone is the same feature's fixture at another viewport, never a second copy of it.
      expect(broken).toContain('web scene board-missing is in no declaration of packages/ui-scenes/index.json')
      expect(broken).toContain('web scene other-populated is declared by plugins/other, not plugins/backlog')
      expect(broken.join('\n')).not.toContain('board-phone')
      expect(broken).toContain('apps/web/artifacts/gone.png does not exist in the repository')
      expect(broken).toContain('apps/cli/artifacts/gone.txt does not exist in the repository')
      expect(Features.exitWorthy(bad)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('rejects directories, outside paths and evidence for a surface the feature does not declare', () =>
    Effect.gen(function* () {
      const manifest = feature({ surfaces: ['agent'] })
      manifest.features[0] = {
        ...manifest.features[0],
        evidenceVersion: 1,
        proof: [{ kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'lists the items of a board' }],
        evidence: {
          web: { scenes: [], screenshots: ['plugins/backlog', '../outside'], recordings: [] },
          cli: { scenes: [], screenshots: [], recordings: [] },
        },
      }
      const root = yield* repository({
        features: JSON.stringify(manifest),
        files: { 'packages/ui-scenes/index.json': sceneIndex([{ plugin: 'backlog', scenes: [{ id: 'board-populated' }] }]) },
      })
      const report = yield* Features.run({ repoRoot: root })
      // A block for a surface the feature never declares is broken, and so is a path that is a folder or leaves the
      // repository; the order follows the surfaces, web before cli. An evidence list that is short is judged by its own
      // surface's rule, which only the surfaces the feature declares reach.
      expect(report.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual([
        'web surface evidence has no matching surface',
        'plugins/backlog does not exist in the repository',
        '../outside does not exist in the repository',
        'cli surface evidence has no matching surface',
      ])
      expect(Features.exitWorthy(report)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('warns for unmigrated coverage and fails missing migrated coverage', () =>
    Effect.gen(function* () {
      const legacy = yield* repository({ features: JSON.stringify(feature()) })
      const warning = yield* Features.run({ repoRoot: legacy })
      expect(warning.findings.filter(finding => finding.kind === 'uncovered').map(finding => finding.message)).toEqual(['web surface evidence is missing'])
      expect(Features.exitWorthy(warning)).toBe(false)
      // Migrated: the web surface the feature declares and never evidenced is an error, and the file exits 1 on it. A
      // feature owes nothing for a surface it does not declare, so agent-only features stay clean once migrated.
      const migrated = feature()
      const migratedFile = { ...migrated, features: [{ ...migrated.features[0], evidenceVersion: 1 }] }
      const error = yield* repository({ features: JSON.stringify(migratedFile) })
      const errorReport = yield* Features.run({ repoRoot: error })
      expect(errorReport.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual(['web surface evidence is missing'])
      expect(Features.exitWorthy(errorReport)).toBe(true)

      // The marker is per feature: a pilot migrates while its siblings in the same file stay advisory, so a plugin does
      // not have to grow every scene at once to turn its first one into an error.
      const sibling = { ...migrated.features[0], id: 'sibling', surfaces: ['cli'], evidence: undefined }
      const mixed = { ...migrated, features: [{ ...migrated.features[0], evidenceVersion: 1 }, sibling] }
      const mixedReport = yield* Features.run({ repoRoot: yield* repository({ features: JSON.stringify(mixed) }) })
      expect(mixedReport.findings.filter(finding => finding.kind !== 'missing').map(finding => [finding.kind, finding.feature, finding.message])).toEqual([
        ['broken', 'board', 'web surface evidence is missing'],
        ['uncovered', 'sibling', 'cli surface evidence is missing'],
      ])
      expect(mixedReport.findings.some(finding => finding.feature === 'sibling' && finding.kind === 'broken')).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('counts generated evidence for an unmigrated surface, never for a migrated one, and holds the uncovered count under its cap', () =>
    Effect.gen(function* () {
      const generated = (files: ReadonlyArray<string>) =>
        JSON.stringify({ targets: [], features: { 'backlog/board': { web: { files, from: ['panel:backlog-board'] } } } })
      const pair = ['apps/web/artifacts/generated/panel-board-desktop.png', 'apps/web/artifacts/generated/panel-board-phone.png']
      const covered = yield* repository({
        features: JSON.stringify(feature()),
        files: { 'verification/features/generated.json': generated(pair), [pair[0] ?? '']: png, [pair[1] ?? '']: png },
      })
      const report = yield* Features.run({ repoRoot: covered })
      expect(report.surfaces).toEqual({ uncovered: 0, generated: 1, cap: undefined })
      expect(kinds(report)).toEqual([])
      expect(Features.render(report)).toContain('surfaces: 0 uncovered, 1 covered by generated evidence')

      // One capture is half a pair: the surface stays uncovered. A generated file that is gone is broken.
      const half = yield* Features.run({
        repoRoot: yield* repository({
          features: JSON.stringify(feature()),
          files: { 'verification/features/generated.json': generated(pair), [pair[0] ?? '']: png },
        }),
      })
      expect(half.surfaces.uncovered).toBe(1)
      expect(half.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual([
        `generated evidence ${pair[1]} does not exist`,
      ])

      // A migrated feature owes its own evidence block: generated captures never stand in for it.
      const migrated = feature()
      const migratedFile = { ...migrated, features: [{ ...migrated.features[0], evidenceVersion: 1 }] }
      const owed = yield* Features.run({
        repoRoot: yield* repository({
          features: JSON.stringify(migratedFile),
          files: { 'verification/features/generated.json': generated(pair), [pair[0] ?? '']: png, [pair[1] ?? '']: png },
        }),
      })
      expect(owed.surfaces.generated).toBe(0)
      expect(owed.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual(['web surface evidence is missing'])

      // The ratchet: one uncovered surface over a cap of 0 fails, and `--write` only ever lowers the cap.
      const capped = yield* repository({ features: JSON.stringify(feature()), files: { 'verification/features/surfaces-cap.json': '{ "uncovered": 0 }\n' } })
      const over = yield* Features.run({ repoRoot: capped })
      expect(over.surfaces).toEqual({ uncovered: 1, generated: 0, cap: 0 })
      expect(Features.exitWorthy(over)).toBe(true)
      expect(Features.render(over)).toContain('✗ cap surfaces: 1 uncovered > 0')
      yield* Features.writeSurfacesCap({ repoRoot: capped, surfaces: over.surfaces })
      const fs = yield* FileSystem.FileSystem
      expect(yield* fs.readFileString(`${capped}/verification/features/surfaces-cap.json`)).toBe('{\n  "uncovered": 0\n}\n')
      const roomy = yield* repository({ features: JSON.stringify(feature()), files: { 'verification/features/surfaces-cap.json': '{ "uncovered": 5 }\n' } })
      const under = yield* Features.run({ repoRoot: roomy })
      expect(Features.exitWorthy(under)).toBe(false)
      yield* Features.writeSurfacesCap({ repoRoot: roomy, surfaces: under.surfaces })
      expect(yield* fs.readFileString(`${roomy}/verification/features/surfaces-cap.json`)).toBe('{\n  "uncovered": 1\n}\n')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a migrated scene reference with no scene index is broken, never silently skipped', () =>
    Effect.gen(function* () {
      const manifest = feature()
      manifest.features[0] = {
        ...manifest.features[0],
        evidenceVersion: 1,
        evidence: {
          web: { scenes: ['board-populated'], screenshots: ['apps/web/artifacts/board-desktop.png', 'apps/web/artifacts/board-phone.png'], recordings: [] },
        },
      }
      const root = yield* repository({ features: JSON.stringify(manifest) })
      const report = yield* Features.run({ repoRoot: root })
      const broken = report.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)
      expect(broken).toContain('no scene index at packages/ui-scenes/index.json, so no scene reference can be checked')
      expect(broken).toContain('web scene board-populated is in no declaration of packages/ui-scenes/index.json')
      expect(Features.exitWorthy(report)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a valid legacy file whose proofs all resolve warns only about migration', () =>
    Effect.gen(function* () {
      const root = yield* repository({ features: JSON.stringify(feature()) })
      const report = yield* Features.run({ repoRoot: root })
      expect(report.catalogs).toBe(1)
      expect(report.findings.map(finding => finding.kind)).toEqual(['uncovered'])
      expect(report.plugins.map(plugin => [plugin.plugin, plugin.features, plugin.missing, plugin.broken])).toEqual([['backlog', 1, 0, 0]])
      expect(Features.exitWorthy(report)).toBe(false)
      expect(Features.render(report)).toContain('⚠ uncovered backlog/board: web surface evidence is missing')
      // An unknown key is a broken file, never silently dropped: that is how a misspelt `proof` loses a whole list.
      const misspelt = yield* Effect.result(decodeFile(JSON.stringify({ ...feature(), proofs: [] })))
      expect(misspelt._tag).toBe('Failure')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a test name the file does not contain, and a file that does not exist, are broken', () =>
    Effect.gen(function* () {
      const missingName = yield* repository({
        features: JSON.stringify(
          feature({
            proof: [
              { kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'deletes the whole board' },
              { kind: 'screenshot', desktop: 'apps/web/artifacts/board-desktop.png', phone: 'apps/web/artifacts/board-phone.png' },
            ],
          }),
        ),
      })
      const nameReport = yield* Features.run({ repoRoot: missingName })
      expect(kinds(nameReport)).toEqual(['uncovered', 'broken'])
      expect(nameReport.findings.find(finding => finding.kind === 'broken')?.message).toContain(
        'deletes the whole board is not in plugins/backlog/test/backlog.test.ts',
      )
      expect(Features.exitWorthy(nameReport)).toBe(true)

      const missingFile = yield* repository({
        features: JSON.stringify(
          feature({
            proof: [
              { kind: 'unit', file: 'plugins/backlog/test/gone.test.ts', test: 'lists the items of a board' },
              { kind: 'screenshot', desktop: 'apps/web/artifacts/board-desktop.png', phone: 'apps/web/artifacts/board-phone.png' },
            ],
          }),
        ),
      })
      const fileReport = yield* Features.run({ repoRoot: missingFile })
      expect(kinds(fileReport)).toEqual(['uncovered', 'broken'])
      expect(fileReport.findings.find(finding => finding.kind === 'broken')?.message).toContain('plugins/backlog/test/gone.test.ts does not exist')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a web feature missing the phone half of its screenshot pair is missing; a named screenshot that is not on disk is broken', () =>
    Effect.gen(function* () {
      const half = yield* repository({
        features: JSON.stringify(
          feature({
            proof: [
              { kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'lists the items of a board' },
              { kind: 'screenshot', desktop: 'apps/web/artifacts/board-desktop.png' },
            ],
          }),
        ),
      })
      const report = yield* Features.run({ repoRoot: half })
      expect(report.findings.filter(finding => finding.kind === 'missing').map(finding => [finding.kind, finding.message])).toEqual([
        ['missing', 'a web surface needs a desktop and phone screenshot pair'],
      ])
      expect(report.plugins[0]?.missing).toBe(1)
      expect(report.plugins[0]?.broken).toBe(0)
      expect(Features.exitWorthy(report)).toBe(false)

      const absent = yield* repository({
        features: JSON.stringify(
          feature({
            proof: [
              { kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'lists the items of a board' },
              { kind: 'screenshot', desktop: 'apps/web/artifacts/board-desktop.png', phone: 'apps/web/artifacts/gone-phone.png' },
            ],
          }),
        ),
      })
      const absentReport = yield* Features.run({ repoRoot: absent })
      expect(absentReport.findings.filter(finding => finding.kind === 'broken').map(finding => [finding.kind, finding.message])).toEqual([
        ['broken', 'apps/web/artifacts/gone-phone.png does not exist'],
      ])
      expect(Features.exitWorthy(absentReport)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a capture must be a real PNG or WebP inside the checkout, and two captures must be two files', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'features-outside-' })
      const root = yield* repository({
        features: JSON.stringify({
          plugin: 'backlog',
          features: [
            {
              ...feature().features[0],
              evidenceVersion: 1,
              evidence: {
                web: {
                  scenes: ['board-populated'],
                  screenshots: [
                    'apps/web/artifacts/board-desktop.png',
                    'apps/web/artifacts/folder.png',
                    'apps/web/artifacts/text.png',
                    'apps/web/artifacts/link.png',
                    'apps/web/artifacts/zero.png',
                  ],
                  recordings: [],
                },
              },
            },
            {
              ...feature().features[0],
              id: 'aliases',
              proof: [
                { kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'lists the items of a board' },
                { kind: 'screenshot', desktop: 'apps/web/artifacts/board-desktop.png', phone: 'apps/web/artifacts/./board-desktop.png' },
              ],
            },
          ],
        }),
        files: {
          'packages/ui-scenes/index.json': sceneIndex([{ plugin: 'backlog', scenes: [{ id: 'board-populated' }] }]),
          'apps/web/artifacts/text.png': 'png',
          'apps/web/artifacts/zero.png': zeroWidth,
        },
      })
      // A folder named like a capture, and a symlink to a file outside the checkout: both resolve, neither is a capture.
      yield* fs.makeDirectory(path.join(root, 'apps/web/artifacts/folder.png'), { recursive: true })
      yield* fs.writeFile(path.join(outside, 'shot.png'), png)
      yield* fs.symlink(path.join(outside, 'shot.png'), path.join(root, 'apps/web/artifacts/link.png'))

      const report = yield* Features.run({ repoRoot: root })
      expect(report.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual([
        'apps/web/artifacts/folder.png does not exist in the repository',
        'apps/web/artifacts/text.png is not a PNG image',
        'apps/web/artifacts/link.png resolves outside the repository',
        'apps/web/artifacts/zero.png is not a PNG image',
        'apps/web/artifacts/./board-desktop.png and apps/web/artifacts/board-desktop.png are the same file',
      ])
      // Every refusal says what to do next, never just that the file is wrong.
      expect(report.findings.filter(finding => finding.kind === 'broken').map(finding => finding.fix)).toEqual([
        'Capture the evidence and use its repository-relative file path, never a folder or a path outside the repository.',
        'Re-capture it as WebP (`shot --feature`, or a system test with NOTRECODE_SCREENSHOTS=1) and name the file it writes.',
        'Commit the capture in the checkout and name that path, never a symlink to a file outside the repository.',
        'Re-capture it as WebP (`shot --feature`, or a system test with NOTRECODE_SCREENSHOTS=1) and name the file it writes.',
        'Capture two distinct screenshots: the desktop and the phone are two pictures, never one file named twice.',
      ])
      expect(Features.exitWorthy(report)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('TUI snapshots and CLI recordings stay text: the capture rule is the web surface', () =>
    Effect.gen(function* () {
      const manifest = feature({ surfaces: ['tui', 'cli'] })
      manifest.features[0] = {
        ...manifest.features[0],
        evidenceVersion: 1,
        proof: [{ kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'lists the items of a board' }],
        evidence: {
          tui: {
            scenes: ['board-tui'],
            screenshots: ['apps/tui/test/__screens__/board-80x24.txt', 'apps/tui/test/__screens__/board-120x40.txt'],
            recordings: [],
          },
          cli: { scenes: [], screenshots: [], recordings: ['apps/cli/artifacts/board.txt'] },
        },
      }
      const root = yield* repository({
        features: JSON.stringify(manifest),
        files: {
          'packages/ui-scenes/index.json': sceneIndex([{ plugin: 'backlog', scenes: [{ id: 'board-tui' }] }]),
          'apps/tui/test/__screens__/board-80x24.txt': '┌─ board\n',
          'apps/tui/test/__screens__/board-120x40.txt': '┌── board\n',
          'apps/cli/artifacts/board.txt': 'board',
        },
      })
      const report = yield* Features.run({ repoRoot: root })
      expect(report.findings.filter(finding => finding.kind === 'broken')).toEqual([])
      expect(Features.exitWorthy(report)).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a debt proof is reported as debt and does not count as missing, even with a cap of 0', () =>
    Effect.gen(function* () {
      const root = yield* repository({
        features: JSON.stringify(feature({ proof: [{ kind: 'debt', id: 'W-12' }] })),
        caps: '{ "backlog": 0 }\n',
      })
      const report = yield* Features.run({ repoRoot: root })
      expect(kinds(report)).toEqual(['uncovered', 'debt'])
      expect(report.plugins[0]?.missing).toBe(0)
      expect(report.plugins[0]?.debt).toBe(1)
      expect(report.overCaps).toEqual([])
      expect(Features.exitWorthy(report)).toBe(false)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a plugin above its cap is exit-worthy, and at its cap it is not', () =>
    Effect.gen(function* () {
      const bare = JSON.stringify(feature({ proof: [], surfaces: ['agent'] }))
      const capped = yield* repository({ features: bare, caps: '{ "backlog": 0 }\n' })
      const over = yield* Features.run({ repoRoot: capped })
      expect(over.overCaps).toEqual([{ plugin: 'backlog', missing: 1, cap: 0 }])
      expect(Features.exitWorthy(over)).toBe(true)
      expect(Features.render(over)).toContain('✗ cap backlog: 1 missing > 0')

      const room = yield* repository({ features: bare, caps: '{ "backlog": 1 }\n' })
      const atCap = yield* Features.run({ repoRoot: room })
      expect(atCap.overCaps).toEqual([])
      expect(Features.exitWorthy(atCap)).toBe(false)
      expect(Features.render(atCap).split('\n')[0]).toBe('backlog: 1 feature, 1 missing, 0 broken, cap 1')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a duplicate feature id is broken', () =>
    Effect.gen(function* () {
      const root = yield* repository({
        features: JSON.stringify({
          plugin: 'backlog',
          features: [feature().features[0], feature().features[0]],
        }),
      })
      const report = yield* Features.run({ repoRoot: root })
      expect(report.findings.filter(finding => finding.kind === 'broken').map(finding => finding.message)).toEqual([
        'board appears 2 times in plugins/backlog/features.json',
      ])
      expect(Features.exitWorthy(report)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('an operation outside the feature map and a VISION.md line that does not exist are broken', () =>
    Effect.gen(function* () {
      const root = yield* repository({
        features: JSON.stringify(feature({ operations: ['backlog.list', 'backlog.teleport'], vision: ['1.1', '9.9'] })),
      })
      const report = yield* Features.run({ repoRoot: root })
      expect(report.findings.filter(finding => !finding.message.includes('surface evidence')).map(finding => [finding.kind, finding.message])).toEqual([
        ['broken', 'operation backlog.teleport is in no feature-map row'],
        ['broken', 'VISION.md line 9.9 does not exist'],
        ['uncovered', '1 operation(s) backlog defines belong to no feature: backlog.move'],
      ])
      expect(report.findings.find(finding => finding.message.includes('backlog.teleport'))?.fix).toContain('feature-map.md')
      expect(Features.exitWorthy(report)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('an operation counts for the plugin whose contract defines it, not for the row of its namespace', () =>
    Effect.gen(function* () {
      const shared = `# Feature map

## Map

| Feature | Defined in | Operations | CLI | Evidence |
| ------- | ---------- | ---------- | --- | -------- |
| backlog | \`plugins/backlog\` \`plugins/archive\` | \`backlog.list\` \`backlog.move\` \`backlog.archive\` | \`notre ops run backlog.list\` | \`plugins/backlog/test/\` |
`
      const archive = (operations: ReadonlyArray<string>) => ({
        'plugins/archive/src/contracts.ts': "export const archiveItem = { id: 'backlog.archive' }\n",
        'plugins/archive/features.json': JSON.stringify({
          plugin: 'archive',
          features: [
            {
              id: 'archive',
              title: 'Archive an item',
              summary: 'An archived item leaves the board.',
              surfaces: [],
              operations,
              proof: [{ kind: 'unit', file: 'plugins/backlog/test/backlog.test.ts', test: 'moves an item to done' }],
            },
          ],
        }),
        '.agents/skills/verify-notrecode/references/feature-map.md': shared,
      })
      const uncovered = (report: {
        readonly findings: ReadonlyArray<{ readonly plugin: string; readonly feature: string; readonly kind: string; readonly message: string }>
      }) => report.findings.filter(finding => finding.kind === 'uncovered' && finding.feature === '').map(finding => [finding.plugin, finding.message])

      const named = yield* Features.run({ repoRoot: yield* repository({ features: JSON.stringify(feature()), files: archive(['backlog.archive']) }) })
      expect(uncovered(named)).toEqual([])

      const unnamed = yield* Features.run({ repoRoot: yield* repository({ features: JSON.stringify(feature()), files: archive([]) }) })
      expect(uncovered(unnamed)).toEqual([['archive', '1 operation(s) archive defines belong to no feature: backlog.archive']])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a numbered VISION.md line with no status glyph is broken, so its state is never left unsaid', () =>
    Effect.gen(function* () {
      const root = yield* repository({
        features: JSON.stringify(feature()),
        files: { 'VISION.md': `${vision}3. Filter by turn.\n` },
      })
      const report = yield* Features.run({ repoRoot: root })
      const glyphless = report.findings.filter(finding => finding.message.includes('status glyph'))
      expect(glyphless.map(finding => [finding.kind, finding.message])).toEqual([['broken', 'VISION.md line 1.3 has no status glyph']])
      expect(glyphless[0]?.fix).toContain('✓')
      expect(Features.exitWorthy(report)).toBe(true)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
