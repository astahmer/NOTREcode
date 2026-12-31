import { Frontmatter } from '@notrecode/skills/frontmatter'
import { Effect, FileSystem, Path } from 'effect'
import type { OutputStyleOrigin } from './contracts.ts'

/** A style as the setting and the built-in list name it: the name, the one-line description and the body. */
export interface OutputStyleDefinition {
  readonly name: string
  readonly description: string
  readonly content: string
}

/** A style reading found, with where it came from and the file it lives in (null for a built-in). */
export interface LoadedOutputStyle extends OutputStyleDefinition {
  readonly origin: OutputStyleOrigin
  readonly path: string | null
}

/** One style file over this size is skipped rather than put into the system prompt: styles are short instructions. */
const maxStyleBytes = 64 * 1024

/**
 * The built-in styles, written for NOTREcode. Their names are the familiar three plus proactive, and their wording is
 * our own: nothing is copied from Claude Code, whose output style text is all rights reserved (plans/work/notreclaude.md C3).
 */
const builtinStyles: ReadonlyArray<OutputStyleDefinition> = [
  {
    name: 'concise',
    description: 'Short answers and small diffs: the result first, then only what is needed to trust it.',
    content:
      'Answer with the change or the result first, then only the context the person needs to trust it. Skip greetings, restating the request and recaps of work they can already see. Prefer short sentences, small diffs and one clear next step.',
  },
  {
    name: 'explanatory',
    description: 'Walk through the work: what changes and why, with examples when a concept is hard to picture.',
    content:
      'Explain as you work. With each change, say what you are doing and why, and how it fits the surrounding code. When a concept is hard to picture, add a short example or a small diagram. Close by naming what you checked and what the person should review.',
  },
  {
    name: 'learning',
    description: 'Work through the task with the person, pausing at decisions so they can try each step themselves.',
    content:
      'Make the task a chance for the person to learn the code. Before editing, ask what they would try and wait for their answer. When they can write a piece themselves, let them; otherwise write it and explain each choice. Pause at the next decision to check what they understood.',
  },
  {
    name: 'proactive',
    description: 'Do the obvious next step in the task, and still pause before anything destructive or outward-facing.',
    content:
      'Take the obvious next step without waiting to be asked: run the check, read the file, fix the small breakage in the part you are changing. Still pause before anything destructive, outward-facing or outside the request, and say plainly what you did and why.',
  },
]

/** The notes and the styles one read found. A skipped file or an unreadable folder is a note, never a failed read. */
export interface LoadedStyles {
  readonly styles: ReadonlyArray<LoadedOutputStyle>
  readonly diagnostics: ReadonlyArray<string>
}

/**
 * Reads the built-in styles, then the person’s folder, then the project’s folder: a later source wins a name, so a project
 * style overrides a user style and a user style overrides a built-in one. Each `.md` file holds `name` and `description`
 * front matter (falling back to the file name and the first line) and its body is the style’s text. A file that cannot
 * be read, is too large, has an empty body or repeats a name from the same folder is skipped with a note in diagnostics.
 * `FileSystem` and `Path` are passed in so the call needs no services beyond the caller’s own.
 */
const loadStyles = Effect.fn('styles load')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly builtins: ReadonlyArray<OutputStyleDefinition>
  readonly userDirectory: string | undefined
  readonly projectDirectory: string | undefined
}) {
  const { fs, path } = input
  const found = new Map<string, LoadedOutputStyle>()
  const diagnostics = new Array<string>()

  for (const style of input.builtins) {
    if (!found.has(style.name)) found.set(style.name, { ...style, origin: 'builtin', path: null })
  }

  const readDirectory = (directory: string, origin: 'user' | 'project') =>
    Effect.gen(function* () {
      const exists = yield* fs.exists(directory).pipe(Effect.result)
      if (exists._tag === 'Failure') {
        diagnostics.push(`could not read ${directory}: ${exists.failure.message}`)
        return
      }
      if (!exists.success) return
      const listed = yield* fs.readDirectory(directory).pipe(Effect.result)
      if (listed._tag === 'Failure') {
        diagnostics.push(`could not read ${directory}: ${listed.failure.message}`)
        return
      }
      const names = listed.success.filter(name => !name.startsWith('.') && name.toLowerCase().endsWith('.md')).sort()
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- files are read in sorted order so the first file wins a duplicate name and the diagnostics keep file order
      for (const file of names) {
        const full = path.join(directory, file)
        const read = yield* fs.readFileString(full).pipe(Effect.result)
        if (read._tag === 'Failure') {
          diagnostics.push(`could not read ${full}: ${read.failure.message}`)
          continue
        }
        if (read.success.length > maxStyleBytes) {
          diagnostics.push(`${full} is larger than ${maxStyleBytes} bytes; move the style’s instructions elsewhere or shorten it.`)
          continue
        }
        const parsed = Frontmatter.parse(read.success)
        const stem = file.replace(/\.md$/iu, '')
        const name = (Frontmatter.text(parsed.fields, 'name') ?? stem).trim()
        const content = parsed.body.trim()
        if (name === '') {
          diagnostics.push(`${full} declares no style name; give it a name: front matter field.`)
          continue
        }
        if (content === '') {
          diagnostics.push(`${full} has an empty body; add the instructions the style gives the agent.`)
          continue
        }
        const description = (Frontmatter.text(parsed.fields, 'description') ?? content.split('\n')[0] ?? '').trim()
        const existing = found.get(name)
        if (existing !== undefined && existing.origin === origin) {
          diagnostics.push(`${full} declares the style "${name}" already loaded from ${existing.path ?? existing.origin}; the first file wins.`)
          continue
        }
        found.set(name, { name, description, content, origin, path: full })
      }
    })

  if (input.userDirectory !== undefined) yield* readDirectory(input.userDirectory, 'user')
  if (input.projectDirectory !== undefined) yield* readDirectory(input.projectDirectory, 'project')

  return { styles: [...found.values()], diagnostics } satisfies LoadedStyles
})

export { builtinStyles, loadStyles }
