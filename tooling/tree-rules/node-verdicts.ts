import { Array, Effect } from 'effect'
import { Tree } from '../composition/tree.ts'
import { adapters, hostAdapters, platformNodeReaders, processReaders, ptyAdapters } from './node-adapters.ts'
import { nodeImports, type NodeReach } from './rules/node-imports.ts'
import type { Finding, TreeVerdict } from './verdict.ts'

const listFile = 'tooling/tree-rules/node-adapters.ts'
const fileOf = (entry: string) => entry.split(':')[0] ?? entry

/** What `left` holds more often than `right`: one file may import the same built-in twice, and each time is reviewed. */
const surplus = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) => {
  const rest = [...right]
  return left.filter(entry => {
    const at = rest.indexOf(entry)
    if (at >= 0) rest.splice(at, 1)
    return at < 0
  })
}

const listed = (options: {
  readonly id: string
  readonly title: string
  readonly part: keyof NodeReach
  readonly list: ReadonlyArray<string>
  readonly name: string
  readonly advice: string
}): TreeVerdict => ({
  id: options.id,
  title: options.title,
  judge: ({ tree }) =>
    Effect.sync(() => {
      const found = [...tree.factsOf(nodeImports).values()].flatMap(reach => reach[options.part])
      return [
        ...surplus(found, options.list).map((entry): Finding => ({ file: fileOf(entry), message: `${entry}: ${options.advice}` })),
        ...surplus(options.list, found).map((entry): Finding => ({
          file: listFile,
          message: `${entry} is gone from the tree: remove it from ${options.name}`,
        })),
      ]
    }),
})

const hostAdaptersNamed: TreeVerdict = {
  id: 'host-adapters',
  title: 'AGENTS.md names every host adapter, so the reviewed lists cannot grow undocumented',
  judge: Effect.fn('host adapters judge')(function* ({ root }) {
    const [agents] = yield* Tree.read({ root, paths: ['AGENTS.md'] })
    const text = agents?.text ?? ''
    const start = text.indexOf('## Effect')
    const end = text.indexOf('## Toolchain')
    if (start <= 0 || end <= start) return [{ file: 'AGENTS.md', message: 'AGENTS.md no longer has an Effect section that ends at Toolchain' }]
    const effect = text.slice(start, end)
    const inLists = Array.dedupe([...adapters, ...processReaders].map(fileOf).filter(file => file.startsWith('packages/host/src/')))

    return [
      ...surplus(inLists, hostAdapters).map(file => ({ file: listFile, message: `${file} is a host adapter: add it to hostAdapters` })),
      ...surplus(hostAdapters, inLists).map(file => ({ file: listFile, message: `${file} is in no other list: remove it from hostAdapters` })),
      ...hostAdapters.filter(file => !effect.includes(file)).map(file => ({ file: 'AGENTS.md', message: `name ${file} in Effect rule 5` })),
    ]
  }),
}

/** What the repository reaches of Node beside Effect's platform services: exactly the reviewed lists, no more and no less. */
export const nodeVerdicts: ReadonlyArray<TreeVerdict> = [
  listed({
    id: nodeImports.id,
    title: 'node:* imports appear only at the listed adapters',
    part: 'builtins',
    list: adapters,
    name: 'adapters',
    advice: `use an Effect platform service (a genuine gap goes in ${listFile} with its reason)`,
  }),
  listed({
    id: 'pty-imports',
    title: 'a native pty binding loads only at the supervisor pty adapter',
    part: 'pty',
    list: ptyAdapters,
    name: 'ptyAdapters',
    advice: 'start the terminal through the processes supervisor',
  }),
  listed({
    id: 'platform-node',
    title: 'plugin library code reaches @effect/platform-node only at the frozen list',
    part: 'platform',
    list: platformNodeReaders,
    name: 'platformNodeReaders',
    advice: "import it from the plugin's *-main.ts, platform.ts or node.ts",
  }),
  listed({
    id: 'process-global',
    title: 'the process global is read only at the listed files',
    part: 'process',
    list: processReaders,
    name: 'processReaders',
    advice: `it reads the Node process global: use Stdio, Config, effect/process or @notrecode/host (a genuine gap goes in ${listFile} with its reason)`,
  }),
  hostAdaptersNamed,
]
