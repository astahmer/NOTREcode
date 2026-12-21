import { isBuiltinEnabled } from './builtin-enabled.ts'
import type { BuiltinPlugin } from './builtins.ts'

/**
 * The team set (plans/work/solo-and-team.md M3, multiplayer M42): what a person who shares with a team turns on in one
 * switch, `notre sharing start --team`. A profile and not plugin switches in the installation file, so switching back to
 * solo drops one key instead of guessing which switches the person wrote by hand.
 *
 * Switches only, no plugin `config`: a profile's config for a plugin replaces the installation's whole, so a team profile
 * that set members' options would erase the owners a person configured. Its permission defaults are those plugins' own:
 * the person who shares owns the installation, another person's agent turn asks before it runs (members'
 * `defaultApprovals: everyone`), sign-in follows the bind, and an invitation lasts seven days. Team space (`team`, the
 * signed roster of installations) and share links stay out: they publish beyond the people a person invites.
 */
export const teamBuiltins = ['web-auth', 'members', 'invites', 'comments', 'presence', 'multiplayer'] as const

/**
 * What joining a teammate's team turns on beyond sharing (multiplayer M61, D148): federation, which signs with the
 * installation key, and the team plugin, which requires it. Join writes these as switches, since a profile cannot be
 * layered over a default the person chose, and records them in the plugin manager's own `sharing-joined.json` (M64,
 * D154; M61 wrote `profile.joined` in config.json, which an older binary refuses), so the way back to solo turns them off
 * like the profile's set and never a switch the person wrote.
 */
export const joinBuiltins = ['federation', 'team'] as const

/**
 * Each sharing mode's plugin set, declared here once (multiplayer M55, D136): `team` is what the team profile turns on
 * that a fresh solo home does not already load, `solo` what a solo home leaves off, every built-in the catalog flags
 * `people` (D95). Sign-in (`web-auth`) and agent mail serve one person too, so they are in neither (D137): the team
 * profile still names sign-in, for a distribution that ships it off, but where it is on by default listing it under
 * "turns on" would promise a change a solo home never sees. `sharing.status`, Settings, the terminal's /sharing screen and
 * the solo boot-closure test all read these lists, so what a switch changes and what the screen says it changes are one
 * list.
 *
 * A switch the person wrote themselves always wins over a set: a profile lays its set under the installation file and
 * the way back to solo removes only what the profile added, never the person's own `enabled`.
 */
export const profileSets = (catalog: ReadonlyArray<Pick<BuiltinPlugin, 'id' | 'people' | 'enabledByDefault' | 'enabledWhen'>>) => {
  /** Whether a fresh solo home (no switch written, `sharing` off) already loads the entry: then team turns nothing on. */
  const soloLoads = (id: string) => {
    const entry = catalog.find(each => each.id === id)
    return entry !== undefined && isBuiltinEnabled(entry, { plugins: { builtin: {} }, sharing: false })
  }
  const team: ReadonlyArray<string> = teamBuiltins.filter(id => !soloLoads(id))
  return { solo: catalog.filter(entry => entry.people === true).map(entry => entry.id), team }
}
