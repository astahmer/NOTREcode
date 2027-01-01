import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, inlineError, menuSheet, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu } from '@notrecode/web-plugin/menu'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import { Effect, Option, Schema } from 'effect'
import { delegationStartSuggested, delegationSuggestedState, type SuggestedTask, SuggestedTasks as SuggestedTasksData } from '../contracts.ts'

/**
 * The suggested task card (`timeline.part:delegation.suggestedTasks`): one row per task with its title, the first line
 * of its prompt and its actions. A person presses Start session (its own workspace, the default), Do it here (the
 * prompt in this thread as their message) or opens Options for the same choices plus Copy prompt. Two or more open
 * tasks also offer Start all, which starts every open task in its own workspace. A started row reads Started and opens
 * that thread in a tab. Everything a button does is a typed command: delegation.startSuggested runs only for a person
 * and the card reads what already started with delegation.suggestedState. Errors say what the operation answered and
 * offer Retry.
 */

const unreadable = 'This suggested task card could not be read: reload the thread, then try again.'

const decodeSuggestedTasks = Schema.decodeUnknownOption(Schema.fromJsonString(SuggestedTasksData))

export const tasksFromParams = (
  params: Readonly<Record<string, string>>,
): Option.Option<{ readonly threadId: string; readonly messageId: string; readonly tasks: ReadonlyArray<SuggestedTask> }> => {
  const threadId = params['threadId'] ?? ''
  const messageId = params['messageId'] ?? ''
  const decoded = decodeSuggestedTasks(params['data'] ?? '')
  if (threadId === '' || messageId === '' || Option.isNone(decoded)) return Option.none()

  return Option.some({ threadId, messageId, tasks: decoded.value.tasks })
}

/** The first line of a prompt that carries words, whitespace folded; CSS truncates its overflow. */
const firstLineOf = (prompt: string): string =>
  prompt
    .split('\n')
    .find(line => line.trim() !== '')
    ?.trim() ?? ''

export const SuggestedTasksMessage = UiSchema.TaggedEnum({
  Loaded: {
    threadId: Schema.String,
    messageId: Schema.String,
    tasks: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, prompt: Schema.String, folder: Schema.optionalKey(Schema.String) })),
    started: Schema.Record(Schema.String, Schema.String),
  },
  Unreadable: { message: Schema.String },
  LoadFailed: {
    threadId: Schema.String,
    messageId: Schema.String,
    tasks: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, prompt: Schema.String, folder: Schema.optionalKey(Schema.String) })),
    message: Schema.String,
  },
  StartTask: { taskId: Schema.String, where: Schema.Literals(['workspace', 'here']) },
  StartAll: {},
  CopyPrompt: { taskId: Schema.String },
  Copied: { taskId: Schema.String, copied: Schema.Boolean },
  PickedOption: { taskId: Schema.String, value: Schema.Literals(['workspace', 'here', 'copy']) },
  ToggledOptions: { taskId: Schema.String, open: Schema.Boolean },
  Started: { started: Schema.Record(Schema.String, Schema.String) },
  StartFailed: { message: Schema.String, taskIds: Schema.Array(Schema.String), where: Schema.Literals(['workspace', 'here']) },
  Retry: {},
  OpenThread: { threadId: Schema.String },
})

const Task = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  folder: Schema.optionalKey(Schema.String),
})

/** Reads this slot item's params and what already started for its card message. */
export class LoadCard extends Command.Service<LoadCard>()('suggested-tasks/Load', { args: {}, success: SuggestedTasksMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient
      const decoded = tasksFromParams(params)

      return () => {
        if (Option.isNone(decoded)) return Effect.succeed(SuggestedTasksMessage.Unreadable({ message: unreadable }))
        const card = decoded.value
        return client.invoke(delegationSuggestedState, { message: card.messageId }).pipe(
          Effect.map(answer => SuggestedTasksMessage.Loaded({ ...card, tasks: [...card.tasks], started: answer.started })),
          Effect.catch(error => Effect.succeed(SuggestedTasksMessage.LoadFailed({ ...card, tasks: [...card.tasks], message: describeError(error) }))),
        )
      }
    }),
  )
}

/** delegation.startSuggested: the card's typed command to start one task or all open tasks. */
export class StartTasks extends Command.Service<StartTasks>()('suggested-tasks/Start', {
  args: {
    threadId: Schema.String,
    messageId: Schema.String,
    taskIds: Schema.Array(Schema.String),
    where: Schema.Literals(['workspace', 'here']),
  },
  success: SuggestedTasksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      (client: (typeof KernelClient)['Service']) =>
        (input: { readonly threadId: string; readonly messageId: string; readonly taskIds: ReadonlyArray<string>; readonly where: 'workspace' | 'here' }) =>
          client
            .invoke(delegationStartSuggested, {
              thread: input.threadId,
              message: input.messageId,
              taskIds: [...input.taskIds],
              where: input.where,
            })
            .pipe(
              Effect.match({
                onSuccess: output => SuggestedTasksMessage.Started({ started: output.started }),
                onFailure: error => SuggestedTasksMessage.StartFailed({ message: describeError(error), taskIds: [...input.taskIds], where: input.where }),
              }),
            ),
    ),
  )
}

/** Puts one task's prompt on the clipboard through the page's clipboard path. */
export class CopyPrompt extends Command.Service<CopyPrompt>()('suggested-tasks/Copy', {
  args: { taskId: Schema.String, text: Schema.String },
  success: SuggestedTasksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((input: { readonly taskId: string; readonly text: string }) =>
      copyText(input.text).pipe(Effect.map(copied => SuggestedTasksMessage.Copied({ taskId: input.taskId, copied }))),
    ),
  )
}

const options = [
  { value: 'workspace', label: 'Start in its own workspace' },
  { value: 'here', label: 'Do it here' },
  { value: 'copy', label: 'Copy prompt' },
] as const

const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    paddingLeft: 1.5,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'field-edge',
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  row: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  title: css.class({ color: 'fg', fontSize: 'md', fontWeight: 'medium', minWidth: 0, overflowWrap: 'anywhere' }),
  prompt: css.class({ color: 'fg-muted', fontSize: 'sm', minWidth: 0 }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  startAll: css.class({ alignSelf: 'flex-start' }),
  errorRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  copied: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  options: css.class({ display: 'inline-flex', flex: 'none', minWidth: 0 }),
  optionsIcon: css.class({ flex: 'none', width: '12px', height: '12px' }),
  startedIcon: css.class({ flex: 'none', width: '12px', height: '12px' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  messageId: Schema.String,
  tasks: Schema.Array(Task),
  started: Schema.Record(Schema.String, Schema.String),
  error: Schema.String,
  retryKind: Schema.Literals(['', 'load', 'start']),
  retryTaskIds: Schema.Array(Schema.String),
  retryWhere: Schema.Literals(['workspace', 'here']),
  busy: Schema.Boolean,
  menu: Schema.String,
  copied: Schema.String,
})

const Def = Html.component({ name: 'SuggestedTasks', model: Model, message: SuggestedTasksMessage, events: IslandEvents })

export const SuggestedTasksNoDeps = Def.make({
  init: $ =>
    $.set({
      threadId: '',
      messageId: '',
      tasks: [],
      started: {},
      error: '',
      retryKind: '',
      retryTaskIds: [],
      retryWhere: 'workspace',
      busy: false,
      menu: '',
      copied: '',
    }).run(LoadCard.make()),
  update: {
    Loaded: ($, { threadId, messageId, tasks, started }) =>
      $.evolve({ threadId, messageId, tasks: [...tasks], started, error: '', retryKind: '', retryTaskIds: [], busy: false }),
    Unreadable: ($, { message }) => $.evolve({ tasks: [], error: message, retryKind: '', retryTaskIds: [], busy: false }),
    LoadFailed: ($, { threadId, messageId, tasks, message }) =>
      $.evolve({ threadId, messageId, tasks: [...tasks], error: message, retryKind: 'load', retryTaskIds: [], busy: false }),
    StartTask: ($, { taskId, where }) => {
      const task = $.model.tasks.find(each => each.id === taskId)
      if (task === undefined || $.model.busy || $.model.started[taskId] !== undefined) return $
      return $.evolve({ busy: true, error: '', retryKind: '', retryTaskIds: [], menu: '' }).run(
        StartTasks.make({ threadId: $.model.threadId, messageId: $.model.messageId, taskIds: [taskId], where }),
      )
    },
    StartAll: $ => {
      const open = $.model.tasks.filter(task => $.model.started[task.id] === undefined).map(task => task.id)
      if (open.length < 2 || $.model.busy) return $
      return $.evolve({ busy: true, error: '', retryKind: '', retryTaskIds: [], menu: '' }).run(
        StartTasks.make({ threadId: $.model.threadId, messageId: $.model.messageId, taskIds: open, where: 'workspace' }),
      )
    },
    CopyPrompt: ($, { taskId }) => {
      const task = $.model.tasks.find(each => each.id === taskId)
      if (task === undefined) return $
      return $.run(CopyPrompt.make({ taskId, text: task.prompt }))
    },
    Copied: ($, { taskId, copied }) =>
      $.evolve(copied ? { copied: taskId, error: '' } : { copied: '', error: 'The browser refused the copy. Select the prompt and copy it by hand.' }),
    PickedOption: ($, { taskId, value }) => {
      const task = $.model.tasks.find(each => each.id === taskId)
      const closed = $.evolve({ menu: '' })
      if (task === undefined) return closed
      if (value === 'copy') return closed.run(CopyPrompt.make({ taskId, text: task.prompt }))
      if ($.model.busy || $.model.started[taskId] !== undefined) return closed
      return closed
        .evolve({ busy: true, error: '', retryKind: '', retryTaskIds: [] })
        .run(StartTasks.make({ threadId: $.model.threadId, messageId: $.model.messageId, taskIds: [taskId], where: value }))
    },
    ToggledOptions: ($, { taskId, open }) => $.evolve({ menu: open ? taskId : '' }),
    Started: ($, { started }) => $.evolve({ started: { ...$.model.started, ...started }, busy: false, error: '', retryKind: '', retryTaskIds: [], copied: '' }),
    StartFailed: ($, { message, taskIds, where }) =>
      $.evolve({ busy: false, error: message, retryKind: 'start', retryTaskIds: [...taskIds], retryWhere: where }),
    Retry: $ => {
      if ($.model.retryKind === 'load') return $.evolve({ error: '', retryKind: '' }).run(LoadCard.make())
      if ($.model.retryKind !== 'start' || $.model.busy) return $
      return $.evolve({ busy: true, error: '', retryKind: '' }).run(
        StartTasks.make({
          threadId: $.model.threadId,
          messageId: $.model.messageId,
          taskIds: $.model.retryTaskIds,
          where: $.model.retryWhere,
        }),
      )
    },
    OpenThread: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
  },
  view: (h, model) => {
    const openCount = model.tasks.filter(task => model.started[task.id] === undefined).length
    return h.div
      .class(styles.card)
      .attr('data-part', 'suggested-tasks-card')
      .children(
        model.tasks.length > 0 &&
          h.ul.class(styles.list).children(
            ...model.tasks.map(task => {
              const startedThread = model.started[task.id]
              const menuId = `suggested-options-${task.id}`
              return h.li
                .key(task.id)
                .class(styles.row)
                .attr('data-task', task.id)
                .children(
                  h.span.class(styles.title).attr('data-part', 'task-title').children(task.title),
                  h.span.class(classes(styles.prompt, truncate)).attr('data-part', 'task-prompt').children(firstLineOf(task.prompt)),
                  h.div.class(styles.actions).children(
                    startedThread !== undefined
                      ? [
                          h.button
                            .attr('type', 'button')
                            .class(buttonClasses.ghostSm)
                            .attr('data-part', 'task-started')
                            .attr('aria-label', `Started: open the thread for ${task.title}`)
                            .on('click', SuggestedTasksMessage.OpenThread({ threadId: startedThread }))
                            .children(h.span.class(classes(stackIcons.external, styles.startedIcon)).attr('aria-hidden', 'true'), 'Started'),
                        ]
                      : [
                          h.button
                            .attr('type', 'button')
                            .class(buttonClasses.primarySm)
                            .attr('data-part', 'task-start')
                            .attr('disabled', model.busy ? '' : undefined)
                            .on('click', SuggestedTasksMessage.StartTask({ taskId: task.id, where: 'workspace' }))
                            .children('Start session'),
                          h.button
                            .attr('type', 'button')
                            .class(buttonClasses.secondarySm)
                            .attr('data-part', 'task-here')
                            .attr('disabled', model.busy ? '' : undefined)
                            .on('click', SuggestedTasksMessage.StartTask({ taskId: task.id, where: 'here' }))
                            .children('Do it here'),
                          Menu(h, {
                            key: `suggested-options:${task.id}`,
                            props: {
                              open: model.menu === task.id,
                              id: `${menuId}-menu`,
                              triggerId: menuId,
                              items: options.map(option => ({ value: option.value, label: option.label })),
                              side: 'bottom',
                              align: 'start',
                              disabled: model.busy,
                            },
                            onEmit: {
                              Picked: ({ value }) =>
                                SuggestedTasksMessage.PickedOption({
                                  taskId: task.id,
                                  value: value === 'here' ? 'here' : value === 'copy' ? 'copy' : 'workspace',
                                }),
                              Highlighted: () => undefined,
                              RequestedQuery: () => undefined,
                              Settled: () => undefined,
                              RequestedOpen: () => SuggestedTasksMessage.ToggledOptions({ taskId: task.id, open: true }),
                              RequestedClose: () => SuggestedTasksMessage.ToggledOptions({ taskId: task.id, open: false }),
                            },
                            view: menu =>
                              h.span.class(styles.options).children(
                                menu
                                  .trigger({ element: h.button })
                                  .attr('type', 'button')
                                  .attr('id', menuId)
                                  .attr('data-part', 'task-options')
                                  .attr('aria-label', `Options for ${task.title}`)
                                  .class(buttonClasses.ghostSm)
                                  .children('Options', h.span.class(classes(iconMasks.chevronDown, styles.optionsIcon)).attr('aria-hidden', 'true')),
                                menu.positioner(h.div.class(headerChip.positioner)).children(
                                  menu
                                    .popup(h.div.class(classes(headerChip.popup, menuSheet)))
                                    .attr('aria-label', `Options for ${task.title}`)
                                    .children(
                                      ...options.map(option =>
                                        menu
                                          .item({ element: h.div, value: option.value })
                                          .class(headerChip.entry)
                                          .attr('data-part', `option-${option.value}`)
                                          .children(option.label),
                                      ),
                                    ),
                                ),
                              ),
                          }),
                        ],
                  ),
                )
            }),
          ),
        openCount >= 2 &&
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.secondarySm, styles.startAll))
            .attr('data-part', 'start-all')
            .attr('disabled', model.busy ? '' : undefined)
            .on('click', SuggestedTasksMessage.StartAll())
            .children('Start all'),
        model.copied !== '' && h.span.class(styles.copied).attr('data-part', 'task-copied').children('Copied'),
        model.error !== '' &&
          h.div
            .class(styles.errorRow)
            .children(
              h.span.class(inlineError).attr('role', 'alert').attr('data-part', 'task-error').children(model.error),
              model.retryKind !== '' &&
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.secondarySm)
                  .attr('data-part', 'task-retry')
                  .on('click', SuggestedTasksMessage.Retry())
                  .children('Retry'),
            ),
      )
  },
})

export const SuggestedTasks = SuggestedTasksNoDeps.pipe(Component.provide([LoadCard.layer, StartTasks.layer, CopyPrompt.layer], { local: true }))

export default { component: SuggestedTasks, events: IslandEvents } satisfies IslandModule
