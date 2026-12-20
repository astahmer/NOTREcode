// oxlint-disable-next-line no-restricted-imports -- a module load hook is Node's own loader API: no Effect service observes which modules a process loads
import { registerHooks } from 'node:module'

/**
 * Run by `boot-set.system.test.ts` under plain `node`, once per command of a built bundle: loads the command the way the
 * bundle's own `contributedLoaders` table does and prints, on one `boot-set\t` line, the bundle files Node loaded for it,
 * relative to the bundle directory as `plugin-index.json` names them. With no command it prints the table's routes.
 *
 * `node boot-set-probe.ts <bundle directory URL> <loader table chunk URL> [command]`
 */

const [bundleRoot = '', tableUrl = '', route] = process.argv.slice(2)

// A command chunk may import the entry, which boots the CLI from argv as it loads: `--version` is the one boot that loads
// nothing, so the entry adds itself and no chunk of its own.
process.argv = [process.argv[0] ?? 'node', 'notre.mjs', '--version']

const loaded = new Set<string>()
registerHooks({
  load: (url, context, nextLoad) => {
    if (url.startsWith(bundleRoot)) loaded.add(url.slice(bundleRoot.length))
    return nextLoad(url, context)
  },
})

const { contributedLoaders } = await import(tableUrl)

if (route === undefined) console.log(`boot-set\t${JSON.stringify([...contributedLoaders.keys()])}`)
else {
  const tableOnly = [...loaded]
  loaded.clear()
  await contributedLoaders.get(route)()
  console.log(`boot-set\t${JSON.stringify({ tableOnly, loaded: [...loaded] })}`)
}
