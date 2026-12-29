/**
 * Where Alchemy keeps this service's deploy records: NOTREcode's own store, by name. Alchemy's own commands act on the
 * account's default store when no name is given, so `node --run state` takes the name typed out and nothing else.
 */

const workerName = 'notrecode-state'
const usage = `\`node --run state -- bootstrap ${workerName}\` makes the store and \`node --run state -- teardown ${workerName}\` deletes it. Only \`--profile <profile>\` may follow.`

type Command = { readonly _tag: 'Run'; readonly args: ReadonlyArray<string> } | { readonly _tag: 'Refuse'; readonly said: string }

const refuse = (why: string): Command => ({ _tag: 'Refuse', said: `${why} Nothing was changed. ${usage}` })

/** The `alchemy` arguments for what was typed, or why nothing runs. */
const commandOf = (typed: ReadonlyArray<string>): Command => {
  const [action, name, flag, profile, ...more] = typed
  if (action !== 'bootstrap' && action !== 'teardown') return refuse('Say what to do with the store.')
  if (name !== workerName) return refuse(`This command acts on the store ${workerName} only, and its name has to be typed out.`)
  const rest = flag === undefined ? [] : [flag, profile ?? '']
  if (more.length > 0 || (flag !== undefined && (flag !== '--profile' || profile === undefined || !/^\w[\w.-]*$/u.test(profile))))
    return refuse('Another option could point the command at another store.')

  return { _tag: 'Run', args: ['state', action, '--backend', 'cloudflare', '--name', workerName, ...rest] }
}

export const StateStore = { workerName, commandOf }
