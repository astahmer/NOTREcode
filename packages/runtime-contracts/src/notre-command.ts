import { Config, Effect, Option, Path } from 'effect'

const shellWord = (word: string) => (/^[\w./:@%+=-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

/**
 * What a shell on this machine types to run `notre` against `home`: `notre`, or `NOTRECODE_HOME=<home> notre` when the home is
 * not the default `$HOME/.notrecode`, because a shell without it (a systemd unit's home is not the login shell's) asks
 * another installation. A hint copied from a log or a waiting page must reach the installation that printed it.
 */
export const notreCommandFor = Effect.fn('runtime notre command')(function* (options: { readonly home: string }) {
  const path = yield* Path.Path
  const userHome = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  const isDefault = Option.isSome(userHome) && path.resolve(userHome.value, '.notrecode') === path.resolve(options.home)
  return isDefault ? 'notre' : `NOTRECODE_HOME=${shellWord(options.home)} notre`
})
