import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { KernelClient } from '@notrecode/web-plugin/client'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { Effect, Schema } from 'effect'
import { QuestionLine } from '../question-board.ts'
import { Question, questionsGet } from '../question-contracts.ts'
import { mockupProps, MockupSet } from './mockup.ts'
import { mockupStyles as styles } from './mockup-styles.ts'
import { questionChanges } from './question-changes.ts'
import { windowView } from './window-shell.ts'

/**
 * A mockup set opened where only its row is at hand (the Questions panel): its pages are too large for a list, so the
 * window reads the question itself and follows it while it is open.
 */

const WindowMessage = UiSchema.TaggedEnum({
  Loaded: { question: Question },
  Failed: { message: Schema.String },
  Closed: {},
  Changed: { sent: Schema.Boolean },
})
const WindowEvents = UiSchema.TaggedEnum({ Closed: {}, Changed: { sent: Schema.Boolean } })

const readQuestion = ([id, thread]: readonly [string, string]) =>
  LiveRead.follow({
    changes: questionChanges(thread),
    read: KernelClient.use(client => client.invoke(questionsGet, { id })).pipe(Effect.map(question => WindowMessage.Loaded({ question }))),
    failed: error => WindowMessage.Failed({ message: describeError(error) }),
  })

export const MockupWindow = Html.component({
  name: 'MockupWindow',
  props: Schema.Struct({ id: Schema.String, threadId: Schema.NullOr(Schema.String), callId: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({ question: Schema.NullOr(Question), problem: Schema.String }),
  message: WindowMessage,
  events: WindowEvents,
}).make({
  init: $ => $.set({ question: null, problem: '' }),
  update: {
    Loaded: ($, { question }) => $.set({ question, problem: '' }),
    Failed: ($, { message }) => $.evolve({ problem: message }),
    Closed: $ => $.emit(WindowEvents.Closed()),
    Changed: ($, { sent }) => $.emit(WindowEvents.Changed({ sent })),
  },
  subscriptions: ({ props }) => [Subscription.make('question', [props.id, props.threadId ?? ''] as const, readQuestion)],
  view: (h, model) => {
    const { question } = model
    const { id, threadId, callId } = h.props
    if (question?.mockup !== undefined)
      return MockupSet(h, {
        key: `mockup:${id}`,
        props: mockupProps({
          id: question.id,
          title: QuestionLine.of(question.question),
          threadId,
          callId,
          mockup: question.mockup,
          open: question.status === 'open',
        }),
        onEmit: { Closed: () => WindowMessage.Closed(), Changed: ({ sent }) => WindowMessage.Changed({ sent }) },
      })

    return windowView(h, {
      id: `mockup-window-${id}`,
      marker: 'data-mockup-window',
      name: id,
      closed: WindowMessage.Closed(),
      body: dialog => [
        h.header
          .key('bar')
          .class(styles.bar)
          .children(closeButton(h, { onPress: WindowMessage.Closed() }), dialog.title(h.h2.class(styles.barTitle).children('Mockup'))),
        h.p
          .key('state')
          .class(styles.message)
          .attr('role', model.problem === '' ? 'status' : 'alert')
          .children(model.problem === '' ? 'Reading the mockup…' : `The mockup could not be read: ${model.problem}. Close it and open it again.`),
      ],
    })
  },
})
