import type { DraftNameMode } from './draft-name-index.ts'
import type { ThingMark } from './draft-names.ts'

/** The editor survives a drawer's mount. Its questions belong to the draft, not the drawer. */
export class DraftQuestions {
  private static readonly editors = new WeakMap<HTMLElement, { thread: string; questions: DraftQuestions }>()
  readonly asked = new Set<string>()
  readonly dismissed = new Set<string>()

  static forEditor(editor: HTMLElement, thread: string) {
    const held = this.editors.get(editor)
    if (held?.thread === thread) return held.questions
    const questions = new DraftQuestions()
    this.editors.set(editor, { thread, questions })
    return questions
  }
  /** A bound thread always takes precedence over a previously selected folder. */
  static fileInput(thread: string, project = '') {
    if (thread) return { thread, limit: 20000 }
    return project ? { project, limit: 20000 } : null
  }
  static canPress(composing: boolean, current: string, original: string) {
    return !composing && current === original
  }
  static key(mark: ThingMark, text: string) {
    return mark.kind + ':' + text.slice(mark.start, mark.end).toLowerCase()
  }
}

/** What the drawer shows for one draft: a question about a mark, the quiet Check names button, or nothing (with a status while pressed). */
export type DraftPick =
  | { readonly kind: 'question'; readonly mark: ThingMark; readonly restart: boolean }
  | { readonly kind: 'button'; readonly restart: boolean }
  | { readonly kind: 'nothing'; readonly status: boolean; readonly restart: boolean }

/** What the choice reads: the mode, the marks of the draft, what was asked and answered, and whether a person pressed. */
export interface DraftPickInput {
  readonly mode: DraftNameMode
  /** The draft's file and thread marks in the order of the text, the limit already applied for `all` and `press` only. */
  readonly marks: ReadonlyArray<ThingMark>
  /** The file names asked by themselves in this draft (`all` also asks threads by itself). */
  readonly asked: ReadonlySet<string>
  /** The names a person has dismissed (asked by themselves, or refused). */
  readonly dismissed: ReadonlySet<string>
  /** The names answered in this draft: a press skips them; `press` starts over when every name was answered. */
  readonly answered: ReadonlySet<string>
  /** Check names was pressed and no question has been closed since (typing closes it). */
  readonly requested: boolean
  /** The name list is still being read: a press with nothing answered waits for it instead of starting over. */
  readonly pending: boolean
  /** Whether a mark is the question on screen now, so it keeps its place while the person keeps typing. */
  readonly continuing: (mark: ThingMark) => boolean
  readonly keyOf: (mark: ThingMark) => string
}

/**
 * The question a draft shows, as a pure choice. `all`: the first mark that is not dismissed, at most two a draft.
 * `press`: a button over any non-empty draft, then each name in turn once pressed. `files`: a file asks by itself under
 * the `all` rules, a thread never does: it gets the quiet button while one stands unanswered, and asks once pressed.
 */
export const pickQuestion = (input: DraftPickInput): DraftPick => {
  const { mode, marks, asked, dismissed, answered, requested, pending, continuing, keyOf } = input
  const auto = (list: ReadonlyArray<ThingMark>) =>
    list.find(mark => !dismissed.has(keyOf(mark)) && (asked.size < 2 || asked.has(keyOf(mark)) || continuing(mark)))
  const threads = marks.filter(mark => mark.kind === 'thread')
  if (mode === 'all') {
    const mark = auto(marks)
    return mark === undefined ? { kind: 'nothing', status: false, restart: false } : { kind: 'question', mark, restart: false }
  }
  if (mode === 'files') {
    const file = auto(marks.filter(mark => mark.kind === 'file'))
    if (file !== undefined) return { kind: 'question', mark: file, restart: false }
  }
  if (!requested) {
    const offered = mode === 'press' || threads.some(mark => !answered.has(keyOf(mark)))
    return offered ? { kind: 'button', restart: false } : { kind: 'nothing', status: false, restart: false }
  }
  // Pressed: the names in turn. A press starts over once every name was answered (not while the list is still read).
  const pool = mode === 'press' ? marks : threads
  let mark = pool.find(item => !answered.has(keyOf(item)))
  const restart = mode === 'press' && mark === undefined && !pending
  if (restart) mark = pool[0]
  return mark === undefined ? { kind: 'nothing', status: true, restart } : { kind: 'question', mark, restart }
}
