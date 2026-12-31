import { callerIsPerson } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { OnboardingEvaluation, type OnboardingStep } from '@notrecode/runtime'
import { Context, Effect, Option, Schema } from 'effect'
import type { OnboardingRun, OnboardingStepStatus, SetupManager } from './contracts.ts'

/** The setting a first-run step records the user's choice in: done once a config file sets it, even to the default. */
const chosen = (key: string) => ({ operation: 'config.get', input: { key }, path: 'settings.0.modified', anyOf: [true] })

/** The harness's first step, before every plugin's: nothing in a project loads until it is trusted. */
const harnessLead: ReadonlyArray<OnboardingStep> = [
  {
    id: 'trust',
    title: 'Trust this project',
    hint: 'Trust the project so its .notrecode/ config and plugins load; you see what would load first.',
    check: { operation: 'runtime.info', path: 'trust.status', anyOf: ['trusted', null] },
    action: { operation: 'trust.grant', input: { confirm: true }, label: 'Trust project' },
    command: 'notre trust',
  },
]

/** The harness's steps after the plugins' own (accounts adopted first, so the model pick sees them). */
const harnessTail: ReadonlyArray<OnboardingStep> = [
  {
    id: 'model-source',
    title: 'Add an account',
    hint: 'Adopt a Claude Code or Codex sign-in (notre accounts adopt) or add an API key; until then nothing answers a turn.',
    check: { operation: 'models.recommend', path: 'usable', anyOf: [true] },
    action: { operation: 'accounts.adopt', input: {}, label: 'Adopt sign-ins' },
    command: 'notre accounts adopt',
    // Required: nothing answers a turn without it (the offline demo is a test model). Signing in is the owner's decision,
    // so the unattended run leaves it and names it as the next step.
    unattended: 'leave',
  },
  {
    id: 'approvals',
    title: 'Choose what agents may do unasked',
    hint: 'ask: every change asks; auto-edit: file edits run, commands ask; full-access: nothing asks. A thread or project can tighten it later.',
    check: chosen('approvals.mode'),
    action: {
      operation: 'config.set',
      input: { key: 'approvals.mode', value: '{{mode}}' },
      label: 'Set approvals',
      prompts: [{ key: 'mode', label: 'Approval mode', default: 'ask', choices: ['ask', 'auto-edit', 'full-access'] }],
    },
    command: 'notre config set approvals.mode ask',
  },
  {
    id: 'network-sandbox',
    title: 'Network for isolated plugins',
    hint: 'No network sandbox here (sandbox-exec on macOS, unshare on Linux): installed plugins not granted `net` are refused. Grant one plugin the network, or allow them all to run unenforced.',
    check: { operation: 'plugins.isolation', path: 'ok', anyOf: [true] },
    action: {
      operation: 'plugins.allowNetwork',
      input: { target: '{{target}}' },
      label: 'Allow network',
      prompts: [{ key: 'target', label: 'Plugin to grant net (or allowUnenforced for all)', choicesFrom: { operation: 'plugins.isolation', path: 'choices' } }],
    },
    command: 'notre plugins enable <id> --grant net',
    unattended: 'leave',
  },
  {
    id: 'model-account',
    title: 'Add an API-key model account',
    hint: 'Add an account for a model provider; its API key stays an environment variable (NOTRECODE_SECRET_<ALIAS>), referenced as secret:<ALIAS>.',
    // Its own check is the paid key it adds; a signed-in subscription settles it too, because then nothing answers
    // through an API key and none is needed (QA 2026-12-09, finding 3).
    check: { operation: 'plugins.info', input: { id: 'models' }, path: 'config.accounts' },
    settledBy: { operation: 'models.recommend', path: 'usable', anyOf: [true] },
    action: {
      operation: 'plugins.configure',
      input: { id: 'models', config: { accounts: [{ id: '{{provider}}', provider: '{{provider}}', apiKey: 'secret:{{secret}}' }] } },
      label: 'Add account',
      prompts: [
        { key: 'provider', label: 'Provider', default: 'anthropic', choices: ['anthropic', 'openai', 'deepseek', 'openrouter'] },
        { key: 'secret', label: 'Secret alias (the key is read from NOTRECODE_SECRET_<alias>)', default: 'ANTHROPIC_KEY' },
      ],
    },
    // Its command is built from the two answers above (`commandOf`): `notre plugins configure models '<json>'` is not a
    // line anybody types, and the card cut it off.
    optional: true,
    unattended: 'leave',
  },
  {
    // Marketplace D11 (Raycast's onboarding): the plugins most people want that are off by default, one toggle each.
    id: 'recommended-plugins',
    title: 'Recommended plugins',
    hint: 'Off by default and worth having. Discover lists every other plugin.',
    check: { operation: 'plugins.recommended', path: 'decided', anyOf: [true] },
    action: {
      operation: 'plugins.applyRecommended',
      input: { ids: '{{plugins}}' },
      // One action (owner round 37): it enables the ticked ones; Skip enables none.
      label: 'Enable',
      // Unticked by default (council 2026-12-06): each one is the person's pick, never a pre-ticked list to undo.
      prompts: [
        { key: 'plugins', label: 'Recommended plugins', multiple: true, default: '', choicesFrom: { operation: 'plugins.recommended', path: 'choices' } },
      ],
    },
    optional: true,
    // Turning plugins on is the owner's choice: an unattended run leaves it.
    unattended: 'leave',
  },
  {
    // Owner round 37 (council 2/2): the first task is the smoke test. Once a folder is picked, setup offers Explain this
    // repo: a thread in plan mode that asks the chosen account to explain the project, so the first answer proves the
    // account works and nothing changes. Skipping it leaves no thread; the composer starts one any time.
    id: 'first-thread',
    title: 'Explain this project',
    hint: 'A first task that changes nothing: the agent reads the project and explains it, so you see your account answer.',
    check: { operation: 'threads.list', input: { limit: 1 }, path: 'threads' },
    action: {
      operation: 'onboarding.explainRepo',
      input: { route: '{{account}}' },
      label: 'Explain this project',
      prompts: [{ key: 'account', label: 'Answered by', choicesFrom: { operation: 'models.recommend', path: 'starts' } }],
    },
    optional: true,
    // It spends the account's tokens: an unattended run leaves it for the person.
    unattended: 'leave',
  },
  {
    // The step that makes `notre serve` work from instinct: the same minting the CLI does on loopback, with the web UI.
    id: 'serve-web',
    title: 'Serve this installation and the web UI',
    hint: 'Mint the owner server token (stored in NOTRECODE_HOME/secrets, mode 0600, never printed) and serve on 127.0.0.1; `notre serve` then prints a one-use web sign-in link.',
    check: chosen('server.tokens'),
    action: { operation: 'server.ownerToken', input: {}, label: 'Mint the owner token' },
    command: 'notre serve',
    optional: true,
    // Minting a credential is the owner's decision: unattended setup leaves it, like adopting a login.
    unattended: 'leave',
  },
]

/** The harness's own first-run steps, reported under the plugin id `harness`: `lead` before the plugins' steps, `tail` after. */
export const harnessSteps = { lead: harnessLead, tail: harnessTail }

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Json))
const isArray = Schema.is(Schema.Array(Schema.Json))

/** A `choicesFrom` output: strings as they are, objects by their `id`. */
const choicesOf = (value: Schema.Json): ReadonlyArray<string> =>
  isArray(value) ? value.flatMap(item => (typeof item === 'string' ? [item] : isRecord(item) && typeof item['id'] === 'string' ? [item['id']] : [])) : []

/** What a channel shows for a `choicesFrom` object: its `name` (or `label`) and `pitch` (or `description`). */
const labelsOf = (value: Schema.Json): ReadonlyArray<ChoiceLabel> =>
  isArray(value)
    ? value.flatMap(item => {
        if (!isRecord(item) || typeof item['id'] !== 'string') return []
        const label = typeof item['name'] === 'string' ? item['name'] : typeof item['label'] === 'string' ? item['label'] : null
        const detail = typeof item['pitch'] === 'string' ? item['pitch'] : typeof item['description'] === 'string' ? item['description'] : null
        return label === null && detail === null ? [] : [{ value: item['id'], label: label ?? item['id'], detail }]
      })
    : []

interface ChoiceLabel {
  readonly value: string
  readonly label: string
  readonly detail: string | null
}

/** One prompt, its choices resolved and its default picked: what a channel asks with. */
interface ResolvedPrompt {
  readonly key: string
  readonly label: string
  readonly default: string | null
  readonly choices: ReadonlyArray<string>
  readonly multiple: boolean
  readonly labels: ReadonlyArray<ChoiceLabel>
}

/** A step's action with its `choicesFrom` prompts filled from their queries: what a channel prompts with. */
interface ResolvedAction {
  readonly operation: string
  readonly input: Schema.Json
  readonly label: string
  readonly prompts: ReadonlyArray<ResolvedPrompt>
}

/** The step's action with each `choicesFrom` prompt filled from its query; a query that fails leaves the static choices. */
const actionOf = Effect.fn('action of')(function* (step: OnboardingStep): Effect.fn.Return<ResolvedAction | null, never, Kernel> {
  if (step.action === undefined) return null
  const kernel = yield* Kernel
  const prompts = yield* Effect.forEach(step.action.prompts ?? [], prompt =>
    Effect.gen(function* () {
      const source = prompt.choicesFrom
      const read =
        source === undefined
          ? undefined
          : yield* Effect.option(kernel.invokeEncoded(source.operation, source.input ?? {}).pipe(Effect.provideService(CheckingOnboarding, true)))

      const decoded = read === undefined ? undefined : Option.flatMap(read, Schema.decodeUnknownOption(Schema.Json))
      const at = decoded === undefined || Option.isNone(decoded) || source === undefined ? undefined : OnboardingEvaluation.valueAt(decoded.value, source.path)
      const dynamic = at === undefined ? undefined : choicesOf(at)
      const choices = dynamic ?? prompt.choices ?? []
      const multiple = prompt.multiple === true
      const fallback = multiple ? choices.join(',') : (choices[0] ?? null)
      return {
        key: prompt.key,
        label: prompt.label,
        default: prompt.default ?? (fallback === '' ? null : fallback),
        choices,
        multiple,
        labels: at === undefined ? [] : labelsOf(at),
      }
    }),
  )

  return { operation: step.action.operation, input: step.action.input ?? {}, label: step.action.label, prompts }
})

/**
 * Set while a check runs: a check may read `plugins.info` (to look at a plugin's config), which must not evaluate
 * onboarding steps again.
 */
export const CheckingOnboarding = Context.Reference<boolean>('notrecode/plugin-manager/CheckingOnboarding', { defaultValue: () => false })

/** `<plugin>/<step id>`: how a skipped step is recorded. */
const stepKey = (plugin: string, id: string) => `${plugin}/${id}`

/**
 * The steps whose check is done for having nothing to offer: an empty list, or a value it cannot read at all. Their static
 * prose asks for the work (turn the runtimes on, make the agent the default), which is wrong on the row that reports that
 * work is not owed, so `doneHint` replaces it with what the check read.
 */
const doneHints: ReadonlyMap<string, { readonly empty: string; readonly missing: string }> = new Map([
  [
    'ai-accounts/agent-runtimes',
    { empty: 'No subscription needs its runtime enabled.', missing: 'No subscription recommendation available in this setup run.' },
  ],
])

/** A done step's hint: its static one, unless the value the check read is what told it there is nothing to do. */
const doneHint = (plugin: string, step: OnboardingStep, value: Schema.Json): string => {
  const texts = doneHints.get(stepKey(plugin, step.id))
  if (texts === undefined) return step.hint
  if (value === null) return texts.missing
  return isArray(value) && value.length === 0 ? texts.empty : step.hint
}

/** A step's resolved prompts by key: what a command built from the answers a person would give reads. */
const promptsByKey = (action: ResolvedAction | null) => new Map((action?.prompts ?? []).map(prompt => [prompt.key, prompt]))

/** A value that survives a shell unquoted (`secret:ANTHROPIC_KEY`, `anthropic/claude-haiku`), so the command it ends can be pasted as printed. */
const commandValue = /^[A-Za-z0-9_][A-Za-z0-9._:/@%+=,-]*$/u

/**
 * The answer a command may carry: the default its prompt offers, a value its choices offer when it declares any (so the
 * command names what the action would send — the same value the text, the JSON and the web card read, and never a choice
 * the installation does not have), and one that survives the shell unquoted. Null when there is nothing to name: done,
 * unavailable, or a resolved choice list that leaves the prompt empty.
 */
const answerOf = (prompts: ReadonlyMap<string, ResolvedPrompt>, key: string): string | null => {
  const prompt = prompts.get(key)
  const value = prompt?.default ?? null
  if (prompt === undefined || value === null || !commandValue.test(value)) return null
  return prompt.choices.length === 0 || prompt.choices.includes(value) ? value : null
}

/**
 * The steps whose command is built from the answers their prompts offer, because their action writes config or a store
 * rather than setting one value: the flags `notre help` prints, so the line is one a person can paste.
 *
 * Dogfooding: setup printed `notre config set agent-loop.defaultModel <provider/model>`, `notre config set
 * agent-loop.defaultAgent <codex|claude-code>` and `notre plugins configure models '{"accounts":[…]'`, none of which
 * anybody can paste (the last one was also cut off in the web card). For these steps the command is the one that does
 * the same from a terminal, with the defaults the prompts offer.
 */
const derivedCommands: ReadonlyMap<string, (prompts: ReadonlyMap<string, ResolvedPrompt>) => string | null> = new Map([
  [
    'harness/recommended-plugins',
    prompts => {
      const picked = prompts.get('plugins')?.default ?? null
      return picked === null || !commandValue.test(picked) ? null : `notre plugins apply-recommended ${picked}`
    },
  ],
  [
    'harness/first-thread',
    prompts => {
      const route = answerOf(prompts, 'account')
      return route === null ? 'notre onboarding explain-repo' : `notre onboarding explain-repo --route ${route}`
    },
  ],
  [
    'harness/model-account',
    prompts => {
      const provider = answerOf(prompts, 'provider')
      const secret = answerOf(prompts, 'secret')
      return provider === null || secret === null ? null : `notre accounts add --kind api --provider ${provider} --secret secret:${secret}`
    },
  ],
])

/**
 * What a step's Run needs from the machine, read once for a whole report: the package managers that can install a tool
 * here, which manager installed which executable, the manager the person chose last, and whether a terminal is loaded.
 */
export interface RunContext {
  readonly managers: ReadonlyArray<{ readonly id: SetupManager; readonly binDir: string | null; readonly onPath: boolean }>
  /** The manager that installed each executable this setup would use, by executable name; absent when nothing says. */
  readonly installedBy: ReadonlyMap<string, SetupManager | null>
  /** The manager the person picked last (`onboarding.json`), or null when they never picked one. */
  readonly chosen: SetupManager | null
  /** `terminal.open` is loaded, so a command can run where the person sees it. */
  readonly terminal: boolean
}

/** The run facts of the report being built, so a step's card and its command are read from one place. */
export const RunFacts = Context.Reference<RunContext | undefined>('notrecode/plugin-manager/RunFacts', { defaultValue: () => undefined })

/** The one line each manager installs a pinned package with: the version never floats. */
const installCommand = (manager: SetupManager, pkg: { readonly name: string; readonly version: string }): string =>
  manager === 'npm'
    ? `npm install -g ${pkg.name}@${pkg.version}`
    : manager === 'pnpm'
      ? `pnpm add -g ${pkg.name}@${pkg.version}`
      : `bun add -g ${pkg.name}@${pkg.version}`

/** The managers this computer has, in tab order: each gets a tab, and one whose programs this server cannot find says so. */
const offered = (run: RunContext) => run.managers

/** The ones a command can be typed for: installed here, and whose global folder this server's `PATH` reaches. */
const usable = (run: RunContext) => run.managers.filter(manager => manager.onPath)

/**
 * Why no manager here can install a tool, in one sentence naming the next step: nothing installed (Node.js brings npm),
 * or an install whose folder this server does not read.
 */
const noManager = (run: RunContext): string => {
  const [first] = run.managers
  if (first === undefined) return 'This computer has none of npm, pnpm or bun: install Node.js from nodejs.org first (it brings npm), then check again.'
  return `${first.id} is installed, yet its programs are not on this server’s PATH (${first.binDir ?? 'it named no folder'}): start notrecode from a shell that has it, then check again.`
}

/** What a command Run cannot press here says instead: a terminal is off, or a part of the command is still a hole. */
const noTerminal = 'The terminal plugin is off, so this command cannot run here: copy it and run it in your own terminal.'

/** A part of a command still to fill in, as `notre plugins enable <id>` writes one. */
const hasGap = /<[^<> ]+>/u

/**
 * The manager whose command the card shows: the person's last choice when it is still offered, else the one that
 * installed this step's tool, else npm, else the first one offered. Null when the step names no package, or none is here.
 */
const chosenManager = (step: OnboardingStep, run: RunContext | undefined): SetupManager | null => {
  if (run === undefined) return 'npm'
  // A manager whose programs this server cannot find is shown only when it is the only one here: Run stays out of reach.
  const able = usable(run)
  const [firstAble] = able
  const [first] = offered(run)
  const fallback = firstAble?.id ?? first?.id ?? null
  if (fallback === null) return null
  const picked = run.chosen !== null && able.some(manager => manager.id === run.chosen) ? run.chosen : null
  if (picked !== null) return picked
  const bin = step.package?.bin
  const installer = bin === undefined ? null : (run.installedBy.get(bin) ?? null)
  if (installer !== null && able.some(manager => manager.id === installer)) return installer
  return able.some(manager => manager.id === 'npm') ? 'npm' : fallback
}

/**
 * What Run offers for one step: its managers with their commands and the one shown, or why nothing can run here. Absent
 * for a step with no command and no package, which a person does by hand.
 */
const runOf = (step: OnboardingStep, run: RunContext): OnboardingRun | undefined => {
  const pkg = step.package
  if (pkg !== undefined) {
    const here = offered(run)
    const blocked = !run.terminal ? noTerminal : usable(run).length === 0 ? noManager(run) : undefined
    return {
      managers: here.map(manager => ({
        id: manager.id,
        command: installCommand(manager.id, pkg),
        usable: manager.onPath,
        binDir: manager.binDir,
      })),
      manager: chosenManager(step, run),
      ...(blocked === undefined ? {} : { blocked }),
    }
  }
  if (step.command === undefined) return undefined
  // A hole in the command is the first thing to say: Run could never type it, terminal or not.
  const blocked = hasGap.test(step.command)
    ? 'This command has a part to fill in: copy it, and put your own values where the pointed brackets are.'
    : run.terminal
      ? undefined
      : noTerminal
  return { managers: [], manager: null, ...(blocked === undefined ? {} : { blocked }) }
}

/**
 * The command a step prints, or null: the one `derivedCommands` builds from the answers its prompts resolved, else the one
 * the step's package asks each manager for (npm's when nothing here says otherwise), else the one its manifest declares. A
 * step with nothing to name prints no command rather than a template.
 */
const commandOf = (plugin: string, step: OnboardingStep, action: ResolvedAction | null, run: RunContext | undefined): string | null => {
  const build = derivedCommands.get(stepKey(plugin, step.id))
  if (build !== undefined) return build(promptsByKey(action))
  if (step.package !== undefined) return installCommand(chosenManager(step, run) ?? 'npm', step.package)
  return step.command ?? null
}

/**
 * The steps that decide whether notrecode can answer at all, in the order a first run asks them: trust and a model before
 * the optional extras (archive sources, profiles, a second thread). Setup used to walk them in plugin load order, which
 * buried a usable model under four optional steps.
 */
const essentialOrder: ReadonlyArray<string> = [
  'harness/trust',
  'ai-accounts/import-dsh',
  'ai-accounts/adopt-logins',
  'ai-accounts/agent-runtimes',
  'harness/model-source',
  'harness/approvals',
  'harness/recommended-plugins',
  'harness/first-thread',
]

/** The essentials first in `essentialOrder`; every other step keeps its current (plugin load) order. */
const essentialFirst = (steps: ReadonlyArray<OnboardingStepStatus>): ReadonlyArray<OnboardingStepStatus> => {
  const rank = new Map(essentialOrder.map((key, index) => [key, index]))
  const rankOf = (step: OnboardingStepStatus) => rank.get(stepKey(step.plugin, step.id)) ?? essentialOrder.length
  return steps.toSorted((left, right) => rankOf(left) - rankOf(right))
}

/**
 * Runs a step's check through the kernel. A check whose operation is not loaded is unavailable; one that fails is not
 * done. A step the user skipped and that is not done reports `skipped`.
 */
const evaluateStep = Effect.fn('evaluate step')(function* (
  plugin: string,
  step: OnboardingStep,
  registered: ReadonlySet<string>,
  skipped: ReadonlySet<string> = new Set(),
) {
  const base = {
    plugin,
    id: step.id,
    title: step.title,
    optional: step.optional ?? false,
    unattended: step.unattended ?? 'run',
  }
  const facts = yield* RunFacts
  if (!registered.has(step.check.operation))
    return {
      ...base,
      command: commandOf(plugin, step, null, facts),
      action: null,
      status: 'unavailable',
      hint: `${step.check.operation} is not loaded: enable the plugin that serves it (notre plugins list), then check again.`,
    } satisfies OnboardingStepStatus
  const kernel = yield* Kernel
  const person = yield* callerIsPerson
  const output =
    step.check.personOnly === true && !person
      ? undefined
      : yield* Effect.result(kernel.invokeEncoded(step.check.operation, step.check.input ?? {}).pipe(Effect.provideService(CheckingOnboarding, true)))
  const json = output === undefined || output._tag === 'Failure' ? Option.none() : Schema.decodeUnknownOption(Schema.Json)(output.success)
  // Read once, off the decoded check output: the value `isDone` judges is the one the done row explains.
  const checkedValue = Option.map(json, value => OnboardingEvaluation.valueAt(value, step.check.path))
  /** Whether the other check a step names settles it (a signed-in subscription makes the API-key step unnecessary). */
  const settled =
    step.settledBy !== undefined && registered.has(step.settledBy.operation)
      ? yield* Effect.result(
          kernel.invokeEncoded(step.settledBy.operation, step.settledBy.input ?? {}).pipe(Effect.provideService(CheckingOnboarding, true)),
        ).pipe(
          Effect.map(
            settledOutput =>
              settledOutput._tag === 'Success' &&
              Option.match(Schema.decodeUnknownOption(Schema.Json)(settledOutput.success), {
                onNone: () => false,
                onSome: value => OnboardingEvaluation.isSettled(step, value),
              }),
          ),
        )
      : false
  const done = (Option.isSome(json) && OnboardingEvaluation.isDone(step, json.value)) || settled
  if (done)
    return {
      ...base,
      command: commandOf(plugin, step, null, facts),
      action: null,
      status: 'done',
      hint: doneHint(
        plugin,
        step,
        Option.getOrElse(checkedValue, () => null),
      ),
    } satisfies OnboardingStepStatus
  const action = yield* actionOf(step)

  const status = skipped.has(stepKey(plugin, step.id)) ? 'skipped' : 'todo'
  const run = facts === undefined ? undefined : runOf(step, facts)
  const reported: OnboardingStepStatus = {
    ...base,
    command: commandOf(plugin, step, action, facts),
    ...(run === undefined ? {} : { run }),
    action,
    status,
    hint: step.hint,
    ...(step.note === undefined ? {} : { note: step.note }),
  }
  // What the check saw, so a setup action that ran without taking effect names the state it left behind.
  if (Option.isNone(json)) return reported satisfies OnboardingStepStatus
  return {
    ...reported,
    observed: { operation: step.check.operation, path: step.check.path ?? null, value: Option.getOrElse(checkedValue, () => null) },
  } satisfies OnboardingStepStatus
})

/** Onboarding checks: evaluate a step through the kernel, and fill an action input from prompt answers. */
export class Onboarding {
  static readonly evaluateStep = evaluateStep
  static readonly stepKey = stepKey
  static readonly essentialFirst = essentialFirst
}
