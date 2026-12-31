import { Participants } from '@notrecode/kernel/invocation'
import { isLoaded, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Record, Schema } from 'effect'
import {
  type CompositionsSection,
  ConfigImportInvalid,
  type ExportedSections,
  type LayoutsSection,
  type PacksSection,
  type SectionChange,
  type SectionName,
  type SkillsSection,
  type SkippedSection,
} from './contracts.ts'
import { SecretReferences } from './portable.ts'
import { ConfigDocument } from './resolve.ts'

/**
 * The parts of a setup that are not settings (layouts, packs, skills) belong to the plugin that stores them: an export
 * reads them and an import writes them through that plugin's own operations, never its store, so a plugin that is off
 * contributes nothing and the preview says so. Decoded here against the few fields a section needs.
 */
export interface SectionKernel {
  readonly served: (operation: string) => Effect.Effect<boolean>
  readonly invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, SectionCallFailed>
}

class SectionCallFailed extends Schema.TaggedError<SectionCallFailed>()('SectionCallFailed', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const PresetNames = Schema.Struct({ presets: Schema.Array(Schema.Struct({ name: Schema.String })) })
const Preset = Schema.Struct({ name: Schema.String, document: Schema.Json })
const DeviceLayout = Schema.Struct({ document: Schema.NullOr(Schema.Json) })
const PackRows = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    origin: Schema.String,
    installed: Schema.NullOr(Schema.Struct({ source: Schema.NullOr(Schema.String) })),
  }),
)
const SkillRows = Schema.Array(Schema.Struct({ name: Schema.String, origin: Schema.String, pack: Schema.NullOr(Schema.String) }))
const SkillContents = Schema.Struct({ contents: Schema.NullOr(Schema.Record(Schema.String, Schema.String)) })
const ActiveComposition = Schema.Struct({ version: Schema.NullOr(Schema.Int), document: Schema.Json })
const ProposalId = Schema.Struct({ id: Schema.String })

const owners = {
  layouts: { plugin: 'docklayout', operation: 'docklayout.presets.list' },
  packs: { plugin: 'plugin-manager', operation: 'packs.list' },
  skills: { plugin: 'skills', operation: 'skills.list' },
  themes: { plugin: 'themes', operation: 'themes.export' },
  compositions: { plugin: 'compositions', operation: 'compositions.get' },
} satisfies Record.ReadonlyRecord<SectionName, { readonly plugin: string; readonly operation: string }>

/** The name the exporting device's own arrangement travels under: layouts stay per device, a preset travels. */
const currentLayoutPreset = 'Current layout'

/** A composition is one document per installation: the item its section lists. */
const activeComposition = 'active composition'

const offReason = (section: SectionName) =>
  section === 'themes'
    ? 'User themes are not stored as data yet: the theme in use travels as the web.theme setting, and a plugin’s themes with that plugin.'
    : `${owners[section].plugin} is off here, so nothing of it was read or written: \`notre plugins enable ${owners[section].plugin}\`, then retry.`

const call = <S extends Schema.Top>(kernel: SectionKernel, operation: string, input: Schema.Json, schema: S) =>
  Effect.flatMap(kernel.invoke(operation, input), output =>
    Schema.decodeUnknownEffect(schema)(output).pipe(
      Effect.mapError(
        error =>
          new SectionCallFailed({
            operation,
            message: `${operation} answered an unexpected shape: ${error.message}`,
            hint: `Update NOTREcode so the config plugin and the plugin serving ${operation} are the same version (\`notre upgrade\`), then retry.`,
          }),
      ),
    ),
  )

/** The value, or `null` when the owner refuses it (a preset or skill this side does not have yet). */
const orAbsent = <A, R>(effect: Effect.Effect<A, SectionCallFailed, R>) => Effect.orElseSucceed(effect, () => null)

const exportLayouts = Effect.fn('config export layouts')(function* (kernel: SectionKernel, device: string | undefined) {
  const names = yield* call(kernel, 'docklayout.presets.list', {}, PresetNames)
  const presets = yield* Effect.forEach(names.presets, preset => call(kernel, 'docklayout.presets.get', { name: preset.name }, Preset))
  const current = device === undefined ? null : (yield* call(kernel, 'docklayout.get', { device }, DeviceLayout)).document

  const section: LayoutsSection = {
    version: 1,
    presets: [
      ...presets.filter(preset => current === null || preset.name !== currentLayoutPreset).map(preset => ({ name: preset.name, document: preset.document })),
      ...(current === null ? [] : [{ name: currentLayoutPreset, document: current }]),
    ],
  }
  return section
})

const exportPacks = (kernel: SectionKernel) =>
  Effect.map(call(kernel, 'packs.list', {}, PackRows), rows => {
    const section: PacksSection = {
      version: 1,
      packs: rows.filter(row => row.origin !== 'builtin').map(row => ({ name: row.name, source: row.installed?.source ?? null })),
    }
    return section
  })

const exportSkills = Effect.fn('config export skills')(function* (kernel: SectionKernel, redacted: Array<string>) {
  // A pack's skills travel with that pack; a project's stay in the project.
  const rows = (yield* call(kernel, 'skills.list', {}, SkillRows)).filter(row => row.origin === 'installed' && row.pack === null)
  const skills = yield* Effect.forEach(rows, row =>
    Effect.map(call(kernel, 'skills.get', { name: row.name, files: true }, SkillContents), detail => ({
      name: row.name,
      files: Record.map(detail.contents ?? {}, (text, file) => String(SecretReferences.redact(text, `skills:${row.name}/${file}`, redacted))),
    })),
  )

  const section: SkillsSection = { version: 1, skills }
  return section
})

const exportCompositions = (kernel: SectionKernel) =>
  Effect.map(call(kernel, 'compositions.get', {}, ActiveComposition), active => {
    const section: CompositionsSection = { version: 1, document: active.version === null ? null : active.document }
    return section
  })

const exportSections = Effect.fn('config export sections')(function* (options: {
  readonly kernel: SectionKernel | undefined
  readonly sections: ReadonlyArray<SectionName>
  readonly device: string | undefined
  readonly redacted: Array<string>
}) {
  const kernel = options.kernel
  const sections: { -readonly [K in keyof ExportedSections]: ExportedSections[K] } = {}
  const skipped: Array<SkippedSection> = []
  const readSection = (served: SectionKernel, section: Exclude<SectionName, 'themes'>) => {
    switch (section) {
      case 'layouts':
        return Effect.map(exportLayouts(served, options.device), value => {
          sections.layouts = value
        })
      case 'packs':
        return Effect.map(exportPacks(served), value => {
          sections.packs = value
        })
      case 'skills':
        return Effect.map(exportSkills(served, options.redacted), value => {
          sections.skills = value
        })
      case 'compositions':
        return Effect.map(exportCompositions(served), value => {
          sections.compositions = value
        })
    }
  }
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- at most five sections, each one owner call chain
  for (const section of new Set(options.sections)) {
    if (kernel === undefined || section === 'themes' || !(yield* kernel.served(owners[section].operation))) {
      skipped.push({ section, reason: offReason(section) })
      continue
    }
    yield* readSection(kernel, section).pipe(
      Effect.catchTag('SectionCallFailed', error =>
        Effect.sync(() => skipped.push({ section, reason: `${error.message} (\`notre ops run ${error.operation}\`)` })),
      ),
    )
  }

  return { sections, skipped }
})

interface PlannedChange {
  readonly change: SectionChange
  readonly apply: Effect.Effect<unknown, SectionCallFailed> | null
}

const planLayouts = (kernel: SectionKernel, section: LayoutsSection) =>
  Effect.forEach(section.presets, preset =>
    Effect.map(orAbsent(call(kernel, 'docklayout.presets.get', { name: preset.name }, Preset)), (existing): PlannedChange => {
      const same = existing !== null && ConfigDocument.sameJson(existing.document, preset.document)
      return {
        change: { section: 'layouts', item: preset.name, action: same ? 'unchanged' : 'set', hint: null },
        apply: same ? null : kernel.invoke('docklayout.presets.save', { name: preset.name, document: preset.document }),
      }
    }),
  )

const planPacks = (kernel: SectionKernel, section: PacksSection) =>
  Effect.map(call(kernel, 'packs.list', {}, PackRows), rows =>
    section.packs.map((pack): PlannedChange => {
      if (rows.some(row => row.name === pack.name)) return { change: { section: 'packs', item: pack.name, action: 'unchanged', hint: null }, apply: null }
      if (pack.source === null)
        return {
          change: {
            section: 'packs',
            item: pack.name,
            action: 'skipped',
            hint: `${pack.name} was saved on the other side and names no source: export it there with \`notre packs export\` and install that file here.`,
          },
          apply: null,
        }
      return {
        change: { section: 'packs', item: pack.name, action: 'install', hint: `installs from ${pack.source}` },
        apply: Participants.asPartOf('config')(kernel.invoke('packs.install', { source: pack.source, confirm: true })),
      }
    }),
  )

const planSkills = (kernel: SectionKernel, section: SkillsSection) =>
  Effect.forEach(section.skills, skill =>
    Effect.map(orAbsent(call(kernel, 'skills.get', { name: skill.name, files: true }, SkillContents)), (existing): PlannedChange => {
      const same = existing !== null && ConfigDocument.sameJson(existing.contents ?? {}, skill.files)
      return {
        change: { section: 'skills', item: skill.name, action: same ? 'unchanged' : 'set', hint: null },
        apply: same ? null : Participants.asPartOf('config')(kernel.invoke('skills.add', { name: skill.name, files: skill.files, replace: true })),
      }
    }),
  )

/**
 * A composition changes which code runs, so an import never applies one: it stores the document as a proposal and a
 * person approves it (`compositions.approve`), as an agent's change is.
 */
const planCompositions = (kernel: SectionKernel, section: CompositionsSection) =>
  Effect.map(call(kernel, 'compositions.get', {}, ActiveComposition), (active): ReadonlyArray<PlannedChange> => {
    const document = section.document
    // The other side had none: an import never removes this side's composition (a rollback does).
    if (document === null) return []
    if (active.version !== null && ConfigDocument.sameJson(active.document, document))
      return [{ change: { section: 'compositions', item: activeComposition, action: 'unchanged', hint: null }, apply: null }]
    return [
      {
        change: {
          section: 'compositions',
          item: activeComposition,
          action: 'propose',
          hint: 'stored as a proposal; nothing runs differently until a person approves it: `notre compositions proposals`, then `notre compositions approve <id> --confirm`',
        },
        apply: Effect.flatMap(
          kernel.invoke('compositions.propose', { reason: 'Imported with the settings (config.import).', document }),
          Schema.decodeUnknownEffect(ProposalId),
        ).pipe(
          Effect.mapError(
            error =>
              new SectionCallFailed({
                operation: 'compositions.propose',
                message: error.message,
                hint: 'Run `notre compositions proposals` to see what is pending, then retry.',
              }),
          ),
        ),
      },
    ]
  })

const sectionNames = (sections: ExportedSections): ReadonlyArray<SectionName> =>
  (['layouts', 'packs', 'skills', 'compositions'] as const).filter(name => sections[name] !== undefined)

const itemsOf = (sections: ExportedSections, name: SectionName): ReadonlyArray<string> => {
  switch (name) {
    case 'layouts':
      return (sections.layouts?.presets ?? []).map(preset => preset.name)
    case 'packs':
      return (sections.packs?.packs ?? []).map(pack => pack.name)
    case 'skills':
      return (sections.skills?.skills ?? []).map(skill => skill.name)
    case 'compositions':
      return sections.compositions?.document == null ? [] : [activeComposition]
    case 'themes':
      return []
  }
}

/** The owner calls that plan one section of the document. */
const planOf = (kernel: SectionKernel, sections: ExportedSections, name: SectionName): Effect.Effect<ReadonlyArray<PlannedChange>, SectionCallFailed> => {
  if (name === 'layouts' && sections.layouts !== undefined) return planLayouts(kernel, sections.layouts)
  if (name === 'packs' && sections.packs !== undefined) return planPacks(kernel, sections.packs)
  if (name === 'skills' && sections.skills !== undefined) return planSkills(kernel, sections.skills)
  if (name === 'compositions' && sections.compositions !== undefined) return planCompositions(kernel, sections.compositions)
  return Effect.succeed([])
}

/** What importing the document's sections would change, and the owner calls that apply it once confirmed. */
const planSections = Effect.fn('config import sections')(function* (options: {
  readonly kernel: SectionKernel | undefined
  readonly sections: ExportedSections
  readonly wanted: ReadonlyArray<SectionName> | undefined
}) {
  const kernel = options.kernel
  const wanted = options.wanted === undefined ? null : new Set(options.wanted)
  const planned: Array<PlannedChange> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- at most four sections, each read through its owner
  for (const name of sectionNames(options.sections).filter(each => wanted === null || wanted.has(each))) {
    if (kernel === undefined || !(yield* kernel.served(owners[name].operation))) {
      planned.push(
        ...itemsOf(options.sections, name).map(item => ({ change: { section: name, item, action: 'skipped' as const, hint: offReason(name) }, apply: null })),
      )
      continue
    }
    const plan = planOf(kernel, options.sections, name)
    planned.push(
      ...(yield* plan.pipe(
        Effect.catchTag('SectionCallFailed', error =>
          Effect.succeed(
            itemsOf(options.sections, name).map(item => ({
              change: { section: name, item, action: 'skipped' as const, hint: `${error.message} (\`notre ops run ${error.operation}\`)` },
              apply: null,
            })),
          ),
        ),
      )),
    )
  }

  const apply = Effect.forEach(
    planned.flatMap(item => (item.apply === null ? [] : [item.apply])),
    effect =>
      effect.pipe(
        Effect.mapError(
          error =>
            new ConfigImportInvalid({
              message: `${error.operation} refused part of the import: ${error.message}`,
              hint: `The settings were written; fix what it names and import again (the parts already applied show as unchanged), or run \`notre ops run ${error.operation}\` to see why.`,
            }),
        ),
      ),
    { discard: true },
  )
  return { changes: planned.map(item => item.change), apply }
})

/** The kernel a section reaches its owner through: the current generation's, looked up per call. */
const fromKernel = <E extends { readonly message: string }>(current: Effect.Effect<KernelShape, E>): SectionKernel => ({
  served: operation =>
    current.pipe(
      Effect.flatMap(kernel => isLoaded(kernel, operation)),
      Effect.orElseSucceed(() => false),
    ),
  invoke: (operation, input) =>
    current.pipe(
      Effect.flatMap(kernel => kernel.invokeEncoded(operation, input)),
      Effect.mapError(
        error => new SectionCallFailed({ operation, message: error.message, hint: `Run \`notre ops run ${operation}\` to see why it fails, then retry.` }),
      ),
    ),
})

export class PortableSections {
  static readonly fromKernel = fromKernel
  static readonly export = exportSections
  static readonly plan = planSections
  static readonly owners = owners
}
