import { css } from '@notrecode/design/css'
import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { CommandLines } from '@notrecode/web-plugin/command-line'
import { stepTrail } from '@notrecode/web-plugin/step-trail'
import { Effect, Option, Schema } from 'effect'
import { Component, Mount } from '@effect/ui'
import type { OnboardingStepStatus } from '../../contracts.ts'

const styles = {
  link: css.class({
    backgroundColor: 'transparent',
    border: 0,
    padding: 0,
    color: 'fg',
    textDecoration: 'underline',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
  }),
  setup: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, maxWidth: '72ch' }),
  progress: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  step: css.class({
    display: 'flex',
    gap: 1,
    alignItems: 'flex-start',
    padding: 1,
    borderRadius: 'sm',
    color: 'fg-muted',
    // Where the reader is stands on a quiet surface, so the eye lands there first.
    '&[aria-current="step"]': { backgroundColor: 'bg-muted', color: 'fg', paddingBlock: 1.5 },
  }),
  mark: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    height: '1.5em',
    fontSize: 'sm',
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 auto', minWidth: 0 }),
  title: css.class({ margin: 0, fontSize: 'sm', lineHeight: 'tight' }),
  current: css.class({ margin: 0, fontSize: 'sm', lineHeight: 'tight', fontWeight: 'semibold' }),
  note: css.class({ color: 'fg-muted', fontSize: 'sm', margin: 0, maxWidth: '65ch' }),
  command: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '65ch',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg',
  }),
  /** A manager's tab: the three a step may install with, small, above the line they change. */
  managers: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  code: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg', flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere', fontVariantLigatures: 'none' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  from: css.class({ color: 'fg-muted', fontSize: '2xs' }),
}

const managerFace = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minHeight: '24px',
  paddingInline: 0.75,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'transparent',
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  fontFamily: 'mono',
  fontSize: '2xs',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  phone: { minHeight: '44px', minWidth: '44px' },
  touch: { minHeight: '44px', minWidth: '44px' },
} as const

const managerStyles = {
  rest: css.class(managerFace),
  // The tab whose command the line below shows: the quiet surface, so the choice reads without a second colour.
  picked: css.class(managerFace, { backgroundColor: 'bg-raised', color: 'fg', borderColor: 'border-strong' }),
}

const SettingWrite = Schema.Struct({ key: Schema.NonEmptyString })

/** The setting a step's action writes (`config.set`), which its button opens Settings on; null for any other action. */
const settingOf = (step: OnboardingStepStatus): string | null =>
  step.action?.operation === 'config.set' ? Option.getOrNull(Option.map(Schema.decodeUnknownOption(SettingWrite)(step.action.input), write => write.key)) : null

/** `<plugin>/<step>`: how a card names the step whose command runs, and the tabs a person picked for it. */
const stepKeyOf = (step: OnboardingStepStatus) => `${step.plugin}/${step.id}`

/** The code a shell answers for a command Ctrl+C stopped (128 + SIGINT): the person did that, so it is not a failure. */
const INTERRUPTED = 130

/** What the card says when a command ended and the step is still to do: the terminal holds what it printed. */
const endedWords = (exitCode: number | null) => {
  if (exitCode === null || exitCode === INTERRUPTED) return 'It was stopped before it finished.'
  if (exitCode !== 0) return `It failed (exit ${exitCode}).`
  return 'The command ended, yet this step is still to do.'
}

/**
 * Run opens its terminal beside the page, which narrows the column and re-wraps everything above the step: the card a
 * person just pressed would slide out of sight. While its command runs, and once it ended, each resize brings it back.
 */
const KeepStepInView = Mount.make('KeepStepInView', { args: {} }, (step: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof ResizeObserver === 'undefined') return null
      const resized = new ResizeObserver(() => step.scrollIntoView({ block: 'nearest' }))
      resized.observe(step)
      return resized
    }),
    resized => Effect.sync(() => resized?.disconnect()),
  ).pipe(Effect.as(Component.noop)),
)

/**
 * The plugin's own setup steps as an ordered list, and how far the reader is. The first step left to do is where they are
 * (a screen reader hears it): it alone says what to do, shows its command and what to know about it, so the page never asks
 * for everything at once. Its buttons are one row: what the step takes (open its setting, or run its command where the
 * reader can watch it — and copy it when it cannot run here), then the one that looks again after the reader did it
 * elsewhere. A command a package manager builds shows those managers as tabs above it. A step this machine cannot check
 * says it too, because the reader can still do it by hand. A done or skipped step and a later one keep their title. The
 * setting of a later step waits for its turn; a skipped step never gets one, so it keeps the button.
 */
const listOf = <M>(
  h: Html.H<M>,
  steps: ReadonlyArray<OnboardingStepStatus>,
  on: {
    readonly openSetting: (key: string) => M
    readonly terminal: M
    readonly check: M
    readonly checking: boolean
    /** Run one step's command: the manager the card shows, null for a step that prints its own. */
    readonly run: (plugin: string, id: string, manager: string | null) => M
    /** Pick a manager's tab before pressing Run. */
    readonly pick: (plugin: string, id: string, manager: string) => M
    /** The `<plugin>/<step>` whose last command ended without doing it, with its exit code (null: stopped), or null. */
    readonly ended: { readonly key: string; readonly exitCode: number | null } | null
    /** `<plugin>/<step>` whose command runs now, or null. */
    readonly running: string | null
    /** The tabs this reader picked, by `<plugin>/<step>`. */
    readonly picks: Readonly<Record<string, string>>
    /** The plugin whose words the commands are, when it is not one of ours; null for a built-in. */
    readonly from: string | null
  },
) => {
  const open = steps.find(step => step.status === 'todo')
  return h.div.class(styles.setup).children(
    steps.length > 1 &&
      h.p
        .class(styles.progress)
        .attr('data-part', 'setup-progress')
        .children(open === undefined ? 'Nothing left to do' : `Step ${steps.indexOf(open) + 1} of ${steps.length}`),
    h.ol
      .class(styles.list)
      .attr('aria-label', 'setup steps')
      .children(
        ...steps.map(step => {
          const done = step.status === 'done' || step.status === 'skipped'
          const told = step === open || step.status === 'unavailable'
          const later = step.status === 'todo' && step !== open
          const opened = later ? null : settingOf(step)
          const key = stepKeyOf(step)
          const run = told ? step.run : undefined
          const managers = run?.managers ?? []
          const picked = on.picks[key] ?? run?.manager ?? null
          const showed = managers.find(manager => manager.id === picked)
          const command = told ? (showed?.command ?? step.command) : null
          // A manager this computer has, whose programs this server cannot find: its tab stays, with the reason in words.
          const unreachable = showed !== undefined && !showed.usable
          const whyUnreachable =
            showed === undefined
              ? null
              : `${showed.id} is installed, yet its programs are not on this server’s PATH (${showed.binDir ?? 'it named no folder'}): start notrecode from a shell that has it, or pick another manager.`
          // Run reads a step this machine can do here: not one with a part to fill in, no terminal, no manager, no PATH.
          const runnable = run !== undefined && run.blocked === undefined && !unreachable
          const running = on.running === key
          const ended = on.ended?.key === key ? on.ended : null
          const copied = told ? command : null
          const row = h.li.key(step.id).class(styles.step)
          return (running || ended !== null ? row.onMount(KeepStepInView({})) : row)
            .attr('data-step', step.id)
            .attr('data-state', done ? 'done' : step === open ? 'current' : 'todo')
            .attr('aria-current', step === open ? 'step' : undefined)
            .children(
              h.span.class(styles.mark).children(
                h.span
                  .class(done ? stepTrail.glyph.checked : step === open ? stepTrail.glyph.in_progress : stepTrail.glyph.pending)
                  .attr('role', 'img')
                  .attr('aria-label', done ? 'done' : step === open ? 'to do now' : 'to do'),
              ),
              h.div.class(styles.body).children(
                h.p.class(step === open ? styles.current : styles.title).children(step.title),
                told && h.p.class(styles.note).children(step.hint),
                told &&
                  command !== null &&
                  h.div
                    .class(styles.command)
                    .attr('data-part', 'setup-command')
                    .children(
                      managers.length > 1 &&
                        h.div
                          .class(styles.managers)
                          .attr('data-part', 'setup-managers')
                          .attr('role', 'tablist')
                          .attr('aria-label', 'package manager')
                          .children(
                            ...managers.map(manager =>
                              h.button
                                .key(manager.id)
                                .attr('type', 'button')
                                .attr('role', 'tab')
                                .attr('data-manager', manager.id)
                                .attr('aria-selected', manager.id === picked ? 'true' : 'false')
                                .class(manager.id === picked ? managerStyles.picked : managerStyles.rest)
                                .on('click', on.pick(step.plugin, step.id, manager.id))
                                .children(manager.id),
                            ),
                          ),
                      h.div.class(styles.line).children(
                        h.code.class(styles.code).attr('data-part', 'command-line').children(command),
                        // Run types it for the reader, so copying is the small way out of a step that cannot run here.
                        runnable && CommandLines.copyButton(h, command),
                      ),
                    ),
                told && step.note !== undefined && h.p.class(styles.note).attr('data-part', 'setup-note').children(step.note),
                told && run?.blocked !== undefined && h.p.class(styles.note).attr('data-part', 'setup-blocked').children(run.blocked),
                told && unreachable && h.p.class(styles.note).attr('data-part', 'setup-unreachable').children(whyUnreachable),
                told &&
                  ended !== null &&
                  h.p
                    .class(styles.note)
                    .attrs({ role: 'status', 'data-part': 'setup-ended' })
                    .children(
                      endedWords(ended.exitCode),
                      ended.exitCode !== null &&
                        ended.exitCode !== INTERRUPTED &&
                        h.span.children(' ', h.button.attr('type', 'button').class(styles.link).on('click', on.terminal).children('See the terminal'), '.'),
                    ),
                (copied !== null || opened !== null || step === open) &&
                  h.div.class(styles.actions).children(
                    opened !== null &&
                      h.button
                        .attr('type', 'button')
                        .attr('data-setting', opened)
                        .class(step === open && !runnable ? buttonClasses.primarySm : buttonClasses.secondarySm)
                        .on('click', on.openSetting(opened))
                        .children('Open this setting'),
                    runnable &&
                      h.button
                        .attr('type', 'button')
                        .attr('data-part', 'setup-run')
                        .disabled(running)
                        .class(buttonClasses.primarySm)
                        .on('click', on.run(step.plugin, step.id, picked))
                        .children(running ? 'Running…' : ended === null ? 'Run' : 'Run again'),
                    // A command that cannot run here — or a manager whose programs this server cannot find — keeps Copy as
                    // its one filled button, as before the Run existed.
                    !runnable &&
                      copied !== null &&
                      CommandLines.copyButton(h, copied, step === open && opened === null ? buttonClasses.primarySm : buttonClasses.secondarySm),
                    step === open &&
                      h.button
                        .attr('type', 'button')
                        .attr('data-part', 'setup-check')
                        // Always pressable: a command that failed at once must leave a way to look again.
                        .disabled(on.checking)
                        .class(buttonClasses.secondarySm)
                        .on('click', on.check)
                        .children(on.checking ? 'Checking…' : 'Check again'),
                    // Whose words the command is, when the plugin is not one of ours: its author's. Quiet, after the buttons.
                    runnable && on.from !== null && h.span.class(styles.from).attr('data-part', 'setup-from').children(`From ${on.from}`),
                  ),
              ),
            )
        }),
      ),
  )
}

/** The steps one plugin declares, from the report `onboarding.status` answers for the whole installation. */
const stepsOf = (steps: ReadonlyArray<OnboardingStepStatus>, plugin: string): ReadonlyArray<OnboardingStepStatus> =>
  steps.filter(step => step.plugin === plugin)

/** Discover's setup section: the steps of one plugin, and the list that draws them. */
export class DiscoverSteps {
  static readonly list = listOf
  static readonly of = stepsOf
}
