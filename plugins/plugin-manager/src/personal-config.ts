import { callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { PersonalFields, type PersonalViewer } from '@notrecode/runtime-contracts/personal-fields'
import { Context, Effect, type Schema } from 'effect'
import type { PackDocument, PackPlugin, PackSummary, PluginDetail } from './contracts.ts'

/**
 * A plugin's config as a caller that is not the installation owner may read it: other people's rows of a per-person
 * setting left out (`inbox.email.recipients` keeps the caller's own address only, M51). `plugins.info` and `packs.export`
 * are `@default` reads that hand a plugin's stored config out whole, so without this any member read every member's
 * mail address through them while `config.get` already narrowed it (PR #82 review, must-fix 3).
 */

const narrowed = (plugin: string, config: Schema.Json | null, me: PersonalViewer): Schema.Json | null =>
  config === null ? null : PersonalFields.pluginConfig(plugin, config, me)

const info = (detail: PluginDetail, me: PersonalViewer): PluginDetail => ({
  ...detail,
  config: narrowed(detail.id, detail.config, me),
  settings: {
    installation: { ...detail.settings.installation, config: narrowed(detail.id, detail.settings.installation.config, me) },
    project: detail.settings.project === null ? null : { ...detail.settings.project, config: narrowed(detail.id, detail.settings.project.config, me) },
  },
})

const packPlugin = (plugin: PackPlugin, me: PersonalViewer): PackPlugin =>
  plugin.config === undefined ? plugin : { ...plugin, config: PersonalFields.pluginConfig(plugin.id, plugin.config, me) }

const pack = (document: PackDocument, me: PersonalViewer): PackDocument =>
  document.plugins === undefined ? document : { ...document, plugins: document.plugins.map(plugin => packPlugin(plugin, me)) }

/**
 * `packs.list` rows narrowed the same way. A pack the owner saved under `<home>/packs` (`notre packs export --save`, run
 * as the owner, keeps every row) or installed is listed with each plugin's config, so a member listing packs would read
 * the addresses `packs.export` no longer gives them (PR #82 review, must-fix 3, a sibling read).
 */
const summaries = (rows: ReadonlyArray<PackSummary>, me: PersonalViewer): ReadonlyArray<PackSummary> =>
  rows.map(row => ({ ...row, plugins: row.plugins.map(plugin => packPlugin(plugin, me)) }))

/**
 * The participant a pack plan's lines are shown to, when that is not the owner; `undefined` shows them whole. Set by
 * `planned` outside the manager's own context: the manager runs with the context it captured at setup, which carries
 * the invocation setup ran under, so a read of `CurrentInvocation` inside it never names the caller.
 */
const PlanViewer = Context.Reference<PersonalViewer | undefined>('@notrecode/plugin-manager/PlanViewer', { defaultValue: () => undefined })

/**
 * A pack plugin's config as a plan line may show it: other people's rows left out for a viewer who is not the owner.
 * Only what is shown changes: the plan and its fingerprint still compare the pack's real config, so an org admin who
 * previews and then installs is not refused for a state they never changed.
 */
/** `shown` as a function, for a write described outside an effect: the viewer read once, each config narrowed alike. */
const showing = Effect.map(
  PlanViewer,
  me =>
    (plugin: string, config: Schema.Json): Schema.Json =>
      me === undefined ? config : PersonalFields.pluginConfig(plugin, config, me),
)

const shown = (plugin: string, config: Schema.Json) => Effect.map(showing, show => show(plugin, config))

/**
 * `plan` (a `packs.preview`, `packs.install`, `packs.update` or `packs.remove`) with its lines, and the config writes its
 * files name (`plugins.builtin.inbox.config = …`, PR #82 review 2, point 4), shown as its caller may read them.
 * `packs.preview` is a `@default` read, and a plan line carries a pack's config: previewing a pack the owner saved
 * under `<home>/packs` named every member's address (PR #82 review, must-fix 3, a sibling read).
 */
const planned = <A, E, R>(plan: Effect.Effect<A, E, R>) =>
  Effect.flatMap(callerRootedAtOwner, owner =>
    owner ? plan : Effect.flatMap(CurrentInvocation, invocation => Effect.provideService(plan, PlanViewer, PersonalFields.viewerOf(invocation.participant))),
  )

/**
 * `read`'s answer as its caller may see it, checked per call: one generation serves the owner (and the process itself,
 * and what it started) whole, and every other caller narrowed to their own rows.
 */
const viewed = <A, E, R>(read: Effect.Effect<A, E, R>, narrow: (answer: A, me: PersonalViewer) => A) =>
  Effect.flatMap(callerRootedAtOwner, owner =>
    owner ? read : Effect.flatMap(CurrentInvocation, invocation => Effect.map(read, answer => narrow(answer, PersonalFields.viewerOf(invocation.participant)))),
  )

/**
 * The context the manager captures at setup, without the viewer a plan was shown to. A pack install or removal reloads
 * the runtime inside `planned`, so the next generation's setup ran with the caller's viewer and every later call into
 * that generation (the owner's, another member's) was shown that one person's rows (PR #82 review 2, point 4).
 */
const unviewed = <S>(context: Context.Context<S>) => Context.omit(PlanViewer)(context)

export const PersonalConfig = { info, pack, summaries, shown, showing, planned, viewed, unviewed } as const
