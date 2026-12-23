import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Dogfood J30, VISION 1.26: a preset is applied deliberately, never from a stale preview.
 *
 * The scenario is a person's own recipe in a scratch home (`quiet-desk`: the agent loop as it is, web tools off). They
 * preview it, change one plugin it names on their own, then apply the preview they still hold: the apply refuses with
 * nothing written and names the next step, and the plan they take afterwards applies exactly what it shows.
 *
 * What the recording proves, and what a reader should check against it: (1) the preview lists every plugin the preset
 * names, the unchanged one included; (2) the refused apply left the switch, the config the person edited and the
 * installation record untouched; (3) the fresh plan applies the one change it previewed and keeps the edit made since.
 * The transcript is `artifacts/preset-stale-dogfood.txt`; `NOTRECODE_SCREENSHOTS=1` rewrites it, a normal run compares it.
 */

/** The fixture recipe: a file of the person's own in the scratch home, so it plans everywhere and fetches nothing. */
const quietDesk = {
  presets: [{ id: 'quiet-desk', sentence: 'Web tools off; the agent loop as it is.', plugins: { 'agent-loop': true, 'web-tools': false } }],
}

/** The one plugin the person changes independently, named by the preset, plus the value they set on it. */
const edit = '{"fetch":{"maxBytes":2097152}}'

/** One recorded command: the `$ …` line, its output, and the rendered `error:`/`hint:` lines when it failed. */
const line = (command: string, result: CliResult) =>
  [
    `$ ${command}`,
    ...(result.output.trimEnd() === '' ? [] : [result.output.trimEnd()]),
    ...(result.success || result.failure === undefined ? [] : [`error: ${result.failure.message}`, `hint: ${result.failure.hint}`]),
  ].join('\n')

const transcript = (lines: ReadonlyArray<string>) => lines.join('\n\n')

/** Paths and tokens change every run; the plan's `files` are absolute, and a token is a hash of the state it read. */
const normalize = (text: string, replacements: ReadonlyArray<readonly [string, string]>) =>
  replacements
    .reduce((current, [from, to]) => current.replaceAll(from, to), text.replaceAll('\\', '/'))
    .replace(/preset-[0-9a-f]{32}/gu, '<token>')
    .trimEnd()

/** `plugins info <id>` in a person's terms: the status line and the config it prints back, which is what they read. */
const stateOf = (result: CliResult) => {
  assert.isTrue(result.success, result.output)
  const status = /^status\s+(\S+)$/mu.exec(result.stdout)?.[1]
  const config = /^config\s+(\{.*\}); schema:/mu.exec(result.stdout)?.[1]
  assert.isDefined(status, `a status line: ${result.stdout}`)
  return { status, config }
}

/** The shapes the recorded JSON has to hold: the plugins a plan names, the token an apply takes, the catalog. */
const Item = Schema.Struct({ kind: Schema.String, id: Schema.String, action: Schema.String })
const PlanItems = Schema.Struct({ items: Schema.Array(Item) })
const Previewed = Schema.Struct({ preset: Schema.Struct({ token: Schema.String }), items: Schema.Array(Item) })
const Catalog = Schema.Array(Schema.Struct({ name: Schema.String, source: Schema.String, applied: Schema.Boolean }))

/** One command's stdout, decoded: a shape that does not decode fails the test with the parse error it names. */
const decode =
  <A>(schema: Schema.Codec<A, unknown>) =>
  (result: CliResult): A =>
    Schema.decodeUnknownSync(schema)(JSON.parse(result.stdout))

const planItemsOf = decode(PlanItems)
const previewedOf = decode(Previewed)
const catalogOf = decode(Catalog)

const pluginsOf = (plan: typeof PlanItems.Type) => plan.items.filter(item => item.kind === 'plugin').map(item => `${item.id} ${item.action}`)

describe('a preset is applied from the preview it was read on, not a stale one', () => {
  it.live(
    'refuses a stale preview with nothing written, then applies the fresh plan and keeps the edit made since',
    () => {
      const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
      return Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* dirs.writeFile(path.join(dirs.home, 'presets.json'), `${JSON.stringify(quietDesk, null, 2)}\n`)
        const record = path.join(dirs.home, 'packs', 'installed', 'quiet-desk.json')

        // (1) The catalog names it as the person's own recipe, and the preview lists both plugins it names.
        const catalog = yield* notre(dirs, ['presets', 'catalog', '--json'])
        assert.isTrue(catalog.success, catalog.output)
        const listed = catalogOf(catalog).find(entry => entry.name === 'quiet-desk')
        assert.isDefined(listed, `the catalog names the scratch recipe: ${catalog.output}`)
        assert.strictEqual(listed.source, 'installation', 'the scratch file is the layer it is declared in')
        assert.strictEqual(listed.applied, false)

        const preview = yield* notre(dirs, ['presets', 'preview', '--name', 'quiet-desk'])
        assert.isTrue(preview.success, preview.output)
        assert.deepStrictEqual(
          pluginsOf(planItemsOf(preview)),
          ['agent-loop unchanged', 'web-tools change'],
          'the unchanged switch is in the plan too, so the exact set is the answer',
        )

        // The plan an apply holds: the token comes with it, which is why this is the preview a person applies.
        const plan = yield* notre(dirs, ['presets', 'install-preview', '--name', 'quiet-desk'])
        assert.isTrue(plan.success, plan.output)
        const token = previewedOf(plan).preset.token

        // (2) One mentioned plugin is changed independently after that preview: its config, not its switch.
        const configured = yield* notre(dirs, ['plugins', 'configure', 'web-tools', edit])
        assert.isTrue(configured.success, configured.output)
        const edited = yield* notre(dirs, ['plugins', 'info', 'web-tools'])
        assert.deepStrictEqual(stateOf(edited), { status: 'enabled', config: edit })

        // The stale apply: refused, and the refusal names the next step.
        const stale = yield* notre(dirs, ['presets', 'apply', '--name', 'quiet-desk', '--token', token, '--yes'])
        assert.isFalse(stale.success, 'a plan read on another state is never applied')
        assert.include(stale.failure?.message ?? '', 'quiet-desk changed since the preview')
        assert.include(stale.failure?.hint ?? '', 'Nothing was written')
        assert.include(stale.failure?.hint ?? '', 'presets.installPreview', 'the hint names a caller that previews again')

        // No side effects: the switch the preset would make, the config the person edited and the record all as they were.
        const afterStale = yield* notre(dirs, ['plugins', 'info', 'web-tools'])
        assert.deepStrictEqual(
          stateOf(afterStale),
          { status: 'enabled', config: edit },
          'the switch the refused apply would have made is not written, and the config edited since the preview stays',
        )
        assert.isFalse(yield* fs.exists(record), 'a refused apply records no installation')

        // (3) The fresh plan, as the refusal asks for, then the apply: exactly the change it previewed.
        const fresh = yield* notre(dirs, ['presets', 'install-preview', '--name', 'quiet-desk'])
        assert.isTrue(fresh.success, fresh.output)
        const freshToken = previewedOf(fresh).preset.token
        assert.notStrictEqual(freshToken, token, 'the state that moved since makes a new token')

        const applied = yield* notre(dirs, ['presets', 'apply', '--name', 'quiet-desk', '--token', freshToken, '--yes'])
        assert.isTrue(applied.success, applied.output)
        assert.deepStrictEqual(pluginsOf(planItemsOf(applied)), ['agent-loop unchanged', 'web-tools change'])
        const afterApply = yield* notre(dirs, ['plugins', 'info', 'web-tools'])
        assert.deepStrictEqual(
          stateOf(afterApply),
          { status: 'disabled', config: edit },
          'the change the fresh plan showed is applied, and the preset carries no removal, so the edit made since stays',
        )
        assert.isTrue(yield* fs.exists(record), 'the applied plan records its installation, so packs.remove undoes it')

        // The transcript the artifact holds: the same commands, in the order a person ran them.
        const text = normalize(
          transcript([
            line('notre presets catalog --json   # <scratch>/presets.json holds quiet-desk: agent-loop on, web-tools off', catalog),
            line('notre presets preview --name quiet-desk', preview),
            line('notre presets install-preview --name quiet-desk   # the plan an apply takes: it carries the token', plan),
            line(`notre plugins configure web-tools '${edit}'   # one mentioned plugin, changed independently`, configured),
            line('notre presets apply --name quiet-desk --token <token> --yes   # the preview above is stale now', stale),
            line('notre plugins info web-tools   # nothing was written: the switch and the config are as they were', edited),
            line('notre presets install-preview --name quiet-desk   # the fresh plan, as the refusal asks', fresh),
            line('notre presets apply --name quiet-desk --token <token> --yes', applied),
            line('notre plugins info web-tools   # the fresh plan applied, and the edit made since stayed', afterApply),
          ]),
          [
            [dirs.home, '<scratch>'],
            [dirs.root, '<scratch>'],
            [dirs.project, '<scratch>'],
            [token, '<token>'],
            [freshToken, '<token>'],
          ],
        )
        const file = path.resolve(import.meta.dirname, '..', 'artifacts', 'preset-stale-dogfood.txt')
        const capture = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')))
        if (capture === '1') yield* writeRecording({ file, text: `${text}\n` })
        else assert.strictEqual((yield* fs.readFileString(file)).trimEnd(), text, 'run NOTRECODE_SCREENSHOTS=1 to refresh the recording')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    },
    // Seven CLI boots on one scratch home (catalog, two previews, a configure, two applies, two infos).
    180_000,
  )
})
