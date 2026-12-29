import { type DraftCatalogue, type DraftMark, DraftNames } from './draft-names.ts'

/**
 * What the names question asks while a person writes: `all` asks about files and threads by itself, `files` asks by
 * itself about files and offers a thread on a press, `press` asks only when the person presses Check names.
 */
export type DraftNameMode = 'all' | 'files' | 'press'

/** The thread titles the page already holds, as the shell keeps them: read once, at the first use. */
type DraftNameThreads = () => ReadonlyArray<{ readonly id: string; readonly title: string }>

/** One list of workspace paths, independent of the text being typed. */
type DraftNamePaths = () => Iterable<string> | AsyncIterable<string>

interface DraftNameIndexInput {
  readonly threads: DraftNameThreads
  readonly files: DraftNamePaths
  /** The parts of the app being built, once a slice reads them from the source; none yet. */
  readonly parts?: DraftCatalogue['parts']
  readonly mode?: DraftNameMode
  /** Paths handed to the matcher in one step. */
  readonly batch?: number
  /** What a step waits on before the next one, so the page draws between them. */
  readonly later?: () => Promise<void>
}

/** Paths in one step: a twentieth of a large project, short enough that a letter typed meanwhile is not felt. */
const mostPerStep = 1_000

/** Between two steps the page gets the thread back: a task, so a frame is drawn before the next batch is indexed. */
const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/**
 * The names of one project, ready before a draft is read: the thread titles and the parts at the first use of the
 * message box, the files a thousand at a time after it, so twenty thousand files never hold a frame. No list is read
 * while a letter is typed, and none is read at page open.
 *
 * Wiring: `use()` at the first focus or first letter (`press()` instead on a press-only mode), `read(text)` on every
 * input, `filled` if something waits for the whole list, and `forget()` when the drawer leaves the page. The two lists
 * are the caller's: this class makes no request and calls no model.
 */
export class DraftNameIndex {
  private readonly input: DraftNameIndexInput
  private readonly most: number
  /** Nothing is built until the first use, so a page that never types holds no names. */
  private names: DraftNames | null = null
  private counted = 0
  readonly mode: DraftNameMode
  private filling: Promise<void> | null = null

  constructor(input: DraftNameIndexInput) {
    this.input = input
    this.mode = input.mode ?? 'all'
    this.most = Math.max(1, input.batch ?? mostPerStep)
  }

  /** How many paths the matcher holds: what a drawer shows while the list is still being read. */
  get indexed(): number {
    return this.counted
  }

  /** Whether a step of files still waits. */
  get pending(): boolean {
    return this.filling !== null
  }

  /** Resolves when every offered path is indexed, or at once before the first use. */
  get filled(): Promise<void> {
    return this.filling ?? Promise.resolve()
  }

  /** The first use of the message box: on a mode that asks by itself, this reads the names and starts the files. */
  use(): void {
    if (this.mode !== 'press') this.begin()
  }

  /** The person asked for the drawer, which reads the names even on a mode that only answers when pressed. */
  press(): void {
    this.begin()
  }

  /** The marks of a draft: what this index holds, and never a read of the lists it was built from. */
  read(text: string): ReadonlyArray<DraftMark> {
    if (this.names === null) return []
    // The limit is for the questions a person did not press for: `files` applies it after it drops the thread marks.
    return this.mode === 'all' ? this.names.read(text) : this.names.read(text, Infinity)
  }

  refreshThreads(): void {
    this.names?.setThreads(this.input.threads().map(({ id, title }) => ({ id, label: title })))
  }

  /** Throws away what was indexed, so a list nobody is asking about is never held: the drawer left the page. */
  forget(): void {
    this.names = null
    this.filling = null
    this.counted = 0
  }

  private begin(): void {
    if (this.names !== null) return
    this.names = new DraftNames({ parts: this.input.parts ?? [], threads: [], files: [] })
    this.refreshThreads()
    const names = this.names
    this.filling = this.fill(names).finally(() => {
      if (this.names === names) this.filling = null
    })
  }

  /** A cancelled load cannot write into a later one, even when a file list arrives after `forget()`. */
  private async fill(names: DraftNames): Promise<void> {
    const seen = new Set<string>()
    const batch: Array<string> = []
    const flush = () => {
      names.addFiles(batch)
      this.counted += batch.length
      batch.length = 0
    }
    for await (const path of this.input.files()) {
      if (names !== this.names) return
      if (seen.has(path)) continue
      seen.add(path)
      batch.push(path)
      if (batch.length >= this.most) {
        flush()
        await (this.input.later ?? nextTask)()
      }
    }
    if (names === this.names && batch.length > 0) flush()
  }
}
