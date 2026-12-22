/** The repository-side rules of a distill move: safe repo-relative paths, appended text, content matching and the commit message. */
export class Distill {
  /** A repo-relative POSIX path: no leading slash or drive, no backslash, no empty, `.` or `..` segment. */
  static readonly validPath = (path: string): boolean => {
    if (path.length === 0 || path.length > 500) return false
    if (path.startsWith('/') || /^[A-Za-z]:/u.test(path) || path.includes('\\')) return false
    return path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
  }

  /** Appends drafted text to the file's content, separating it with a newline and ending with one. */
  static readonly append = (existing: string, text: string): string => {
    if (existing === '') return text.endsWith('\n') ? text : `${text}\n`
    const separator = existing.endsWith('\n') ? '' : '\n'
    return `${existing}${separator}${text}${text.endsWith('\n') ? '' : '\n'}`
  }

  /** Whitespace-normalized text: runs of whitespace become one space and the ends are trimmed. */
  static readonly normalized = (text: string): string => text.replace(/\s+/gu, ' ').trim()

  /** Whether `content` (on the default branch) holds the drafted `text`, compared whitespace-normalized. */
  static readonly holds = (drafted: string, content: string): boolean => {
    const needle = Distill.normalized(drafted)
    return needle.length > 0 && Distill.normalized(content).includes(needle)
  }

  /** A conventional commit title and body naming the note ids one applied distill item moves. */
  static readonly commitMessage = (noteIds: ReadonlyArray<string>) => {
    const title = `docs(memory): move ${noteIds.length} notes into the repository`
    const body = `Moved from memory:\n${noteIds.map(id => `- ${id}`).join('\n')}`
    return { title, message: `${title}\n\n${body}` }
  }

  /** The archive reason reconcile writes when a note's drafted content is on main. */
  static readonly archiveReason = (path: string): string => `moved to ${path}`
}
