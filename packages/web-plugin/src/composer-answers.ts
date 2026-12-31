import { makePanelChannels } from './panel-channel.ts'

/**
 * One text input while a question waits (Slack's and iMessage's reply in place), one channel per thread tab: who the
 * composer answers (`as`, which it publishes, with whether its field holds text), the question whose Answering chip was closed, and the composer's last send
 * as the answer (`custom`, counted by `sent`), which the question card answers with its picks. Deciding and drawing it
 * are the composer's and the card's lazy chunks; the page's commands drive it too.
 */
interface ComposerAnswer {
  readonly as: string
  /** Who it would answer if its closed Answering chip were opened again; `''` while the chip is open or nothing waits. */
  readonly closed: string
  /** The field holds text while it answers: the card's choices step back, since a send answers with those words. */
  readonly typing: boolean
  readonly dismissed: string
  readonly custom: string
  readonly sent: number
  /** Why a send now would lose the answer's files, in words; `''` when it may go. */
  readonly held: string
  /** Files the person added to the composer while it answers a docked question, counted by `handed`: its card takes them. */
  readonly files: ReadonlyArray<globalThis.File>
  readonly handed: number
  /** The question `as` stands for, so a card answers only its own; `''` while the composer answers none. */
  readonly question: string
  /** The form of several docked above the composer, by its first question's id; `''` while none is (the thread line says so). */
  readonly docked: string
}

export const composerAnswers = makePanelChannels<ComposerAnswer>({
  empty: { as: '', closed: '', typing: false, dismissed: '', custom: '', sent: 0, held: '', files: [], handed: 0, question: '', docked: '' },
  same: (left, right) =>
    left.as === right.as &&
    left.closed === right.closed &&
    left.typing === right.typing &&
    left.dismissed === right.dismissed &&
    left.sent === right.sent &&
    left.held === right.held &&
    left.handed === right.handed &&
    left.question === right.question &&
    left.docked === right.docked,
})

/**
 * Sends `custom` as the answer of the question `panel`'s composer answers: `none` when it answers none or `custom` is
 * blank, `held` while a file of that answer is on its way or failed (`held` says why), and the words stay in the field.
 */
export const sendAnswer = (options: { readonly panel: string; readonly custom: string }): 'sent' | 'held' | 'none' => {
  const channel = composerAnswers.of(options.panel)
  const now = channel.current()
  if (now.as === '' || options.custom.trim() === '') return 'none'
  if (now.held !== '') return 'held'
  channel.publish({ ...now, custom: options.custom, sent: now.sent + 1 })
  return 'sent'
}

/** Hands files a person added to the composer to the docked question it answers. */
export const handFiles = (options: { readonly panel: string; readonly files: ReadonlyArray<globalThis.File> }): void => {
  const channel = composerAnswers.of(options.panel)
  const now = channel.current()
  channel.publish({ ...now, files: options.files, handed: now.handed + 1 })
}
