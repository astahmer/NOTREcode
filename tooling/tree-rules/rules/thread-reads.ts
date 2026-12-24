import { Visitor } from 'oxc-parser'
import { lineReader, parseOnce } from '../parse.ts'
import { type TreeFile, treeRule } from '../rule.ts'

/**
 * Loops that stay, each with its reason. The SDK client reads the messages after the prompt it just sent, so one turn
 * bounds it, and the shared reader would add 296 bytes to a browser bundle with 91 left in its budget.
 */
const kept: ReadonlyMap<string, number> = new Map([['packages/sdk/src/chat.ts', 1]])

type Span = { readonly start: number; readonly end: number }

const loopsIn = ({ path, text }: TreeFile): ReadonlyArray<string> => {
  const loops: Array<Span> = []
  const calls: Array<number> = []
  const loop = (node: Span) => {
    loops.push({ start: node.start, end: node.end })
  }
  new Visitor({
    WhileStatement: loop,
    DoWhileStatement: loop,
    ForStatement: loop,
    CallExpression: node => {
      const { callee } = node
      const name = callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : undefined
      if (name === 'paginate') loop(node)
      const [first] = node.arguments
      if (first === undefined) return
      const named = first.type === 'Identifier' ? first.name === 'messagesList' : first.type === 'Literal' && first.value === 'messages.list'
      if (named) calls.push(node.start)
    },
  }).visit(parseOnce(path, text).program)
  const lineOf = lineReader(text)

  return calls.flatMap(call => (loops.some(at => at.start <= call && call < at.end) ? [`${path}:${lineOf(call)} reads messages.list in a loop`] : []))
}

const messagesTable = /\b(?:FROM|JOIN)\s+messages\b/u

/**
 * A thread is read page by page only through `MessagePages` (`@notrecode/threads/message-pages`): `each` and `whole` say
 * why they need every message, `upTo` names its bound. A loop written by hand looks right on a new thread and reads
 * 60,000 messages a year later, which is what made one slow thread after another. A loop over threads (`for … of`) that
 * reads one page of each is not one of these. A loop whose read sits in a function declared outside it is not seen here:
 * the `messages long read` warning names that one at run time. The messages table itself is the threads plugin's alone,
 * where a test reads the plan of its statements.
 */
export const threadReads = treeRule({
  id: 'thread-reads',
  reads: path => /^(?:apps|packages|plugins)\/[^/]+\/(?:src|ui)\/.*\.tsx?$/u.test(path) && !path.endsWith('.gen.ts'),
  scan: file => {
    const looped = file.text.includes('messagesList') || file.text.includes("'messages.list'") ? loopsIn(file) : []
    const loops = looped.length <= (kept.get(file.path) ?? 0) ? [] : looped
    const table = !file.path.startsWith('plugins/threads/src/') && messagesTable.test(file.text) ? [`${file.path} queries the messages table`] : []
    const found = [...loops, ...table]

    return found.length === 0 ? undefined : found
  },
})
