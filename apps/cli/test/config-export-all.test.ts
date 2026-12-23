import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { ConfigExport } from '@notrecode/config/contracts'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const skillMd = '---\nname: checklist\ndescription: Keep a checklist per change.\n---\n\nTick every box.\n'

it.live(
  'notre config export --all: one document with every section, its size and what was left out; it imports section by section',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* scratch
      const target = yield* scratch
      yield* fs.makeDirectory(path.join(source.home, 'skills', 'checklist'), { recursive: true })
      yield* fs.writeFileString(path.join(source.home, 'skills', 'checklist', 'SKILL.md'), skillMd)
      const file = path.join(source.root, 'setup.json')

      const exported = yield* runCliIn({ home: source.home, project: source.project, args: ['config', 'export', '--all', '--out', file] })
      assert.isTrue(exported.success, exported.output)
      const document = Schema.decodeUnknownSync(Schema.fromJsonString(ConfigExport))(yield* fs.readFileString(file))
      assert.deepStrictEqual(Object.keys(document.sections ?? {}).toSorted(), ['compositions', 'layouts', 'packs', 'skills'])
      assert.deepStrictEqual(
        document.sections?.skills?.skills.map(skill => skill.name),
        ['checklist'],
      )
      assert.match(exported.stderr, /wrote .*setup\.json: 0 settings, 0 layouts, 0 packs, 1 skill, no composition \(\d+ bytes\)/)
      assert.include(exported.stderr, 'left out themes:')

      const preview = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'import', file] })
      assert.isTrue(preview.success, preview.output)
      assert.include(preview.stdout, 'set    skills: checklist')
      const applied = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'import', file, '--apply', '--yes'] })
      assert.isTrue(applied.success, applied.output)
      assert.strictEqual(yield* fs.readFileString(path.join(target.home, 'skills', 'checklist', 'SKILL.md')), skillMd)

      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'config-export-all',
        command: 'notre config export --all --out <tmp>/setup.json && notre config import <tmp>/setup.json',
        text: `${exported.output}${preview.output}`,
        replace: [[source.root, '<tmp>']],
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60000,
)

it.live(
  'a pack installed from a source travels in the packs section and installs from it through the plugin manager',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* scratch
      const target = yield* scratch
      const kit = path.join(source.root, 'mini-kit')
      yield* fs.makeDirectory(path.join(kit, '.claude-plugin'), { recursive: true })
      yield* fs.makeDirectory(path.join(kit, 'skills', 'note'), { recursive: true })
      yield* fs.writeFileString(path.join(kit, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'mini-kit', version: '1.0.0', description: 'Mini.' }))
      yield* fs.writeFileString(path.join(kit, 'skills', 'note', 'SKILL.md'), '---\nname: note\ndescription: Notes.\n---\nWrite a note.\n')
      const installed = yield* runCliIn({ home: source.home, project: source.project, args: ['packs', 'install', kit, '--yes'] })
      assert.isTrue(installed.success, installed.output)
      const file = path.join(source.root, 'packs.json')
      const exported = yield* runCliIn({ home: source.home, project: source.project, args: ['config', 'export', '--section', 'packs', '--out', file] })
      assert.isTrue(exported.success, exported.output)
      assert.include(exported.stderr, '1 pack')

      const preview = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'import', file] })
      assert.include(preview.stdout, `install packs: mini-kit  (installs from ${kit})`)
      const applied = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'import', file, '--apply', '--yes'] })
      assert.isTrue(applied.success, applied.output)
      const listed = yield* runCliIn({ home: target.home, project: target.project, args: ['packs', 'list'] })
      assert.include(listed.stdout, 'mini-kit@1.0.0')
      const again = yield* runCliIn({ home: target.home, project: target.project, args: ['config', 'import', file] })
      assert.include(again.stdout, 'same   packs: mini-kit')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60000,
)
