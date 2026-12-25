import { Option, type Tracer } from 'effect'
import { messagesList } from './contracts.ts'

const operationOf = (span: Tracer.Span): string | undefined => {
  const id = span.attributes.get('operation.id')

  return typeof id === 'string' && id !== messagesList.id ? id : undefined
}

/**
 * Finds a call that reads the messages of one thread after another, as a list that asks for the last words of each of its
 * rows does: it is quick with three rows and stops the server with two hundred. The threads add up under every operation
 * around the read, so a helper or an operation called once per row does not hide the list above it.
 */
const make = (options: { readonly threads: number }) => {
  const read = new WeakMap<Tracer.Span, Set<string>>()
  const named = new Set<string>()

  return {
    /** Notes one read; answers the operations around it that pass the bound now, each once for as long as the server runs. */
    page: (input: { readonly thread: string; readonly span: Tracer.AnySpan }): ReadonlyArray<string> => {
      const passed: Array<string> = []
      let at: Tracer.AnySpan | undefined = input.span
      while (at !== undefined && at._tag === 'Span') {
        const operation = operationOf(at)
        if (operation !== undefined && !named.has(operation)) {
          const threads = read.get(at) ?? new Set<string>()
          threads.add(input.thread)
          read.set(at, threads)
          if (threads.size > options.threads) {
            named.add(operation)
            passed.push(operation)
          }
        }
        at = Option.getOrUndefined(at.parent)
      }

      return passed
    },
  }
}

export const RowReads = { make }
