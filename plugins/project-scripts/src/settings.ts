import { Schema } from 'effect'

/**
 * One run action a project declares (t3code's `ProjectScript`): its id (`dev`), the words its button and palette row
 * read, the shell command, and an address its preview opens on once it runs.
 */
export const ProjectScript = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)).annotate({ description: 'A short id, `dev` or `test`: `notre scripts run dev`.' }),
  name: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(60)).annotate({ description: 'What its button and palette row read: `Dev server`.' }),
  command: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4000)).annotate({
    description: "The shell command, run with `/bin/sh -c` in the thread's workspace: `pnpm dev`.",
  }),
  previewUrl: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400))).annotate({
    description: 'An address to show in the thread’s preview once it runs: `localhost:5173`.',
  }),
})
export type ProjectScript = typeof ProjectScript.Type

/** Where a project's scripts come from: this plugin's settings, the repository's `t3.json`, or both in precedence order. */
const ScriptSource = Schema.Literals(['notrecode', 't3json'])

/**
 * `project-scripts`' settings (`plugins.builtin.project-scripts.config`): the scripts, set for the installation or for a
 * project in its own `.notrecode/` settings (a project's replaces the installation's, and only a trusted project's loads).
 */
export const ProjectScriptsOptions = Schema.Struct({
  // The description sits on the array, before the checks: on the custom filter it would vanish from the JSON Schema the
  // settings registry reads, and the setting would read as `project-scripts sources.`.
  sources: Schema.optionalKey(
    Schema.Array(ScriptSource).annotate({
      description:
        "Where the project's scripts come from, in precedence order: `notrecode` for this plugin's settings (the default), `t3json` for the repository's t3.json `scripts` (trusted projects only). An earlier source wins when two declare the same id.",
    }),
  ),
  // The description sits on the array, before the checks: on the custom filter it would vanish from the JSON Schema the
  // settings registry reads, and the setting would read as `project-scripts scripts.`.
  scripts: Schema.optionalKey(
    Schema.Array(ProjectScript)
      .annotate({ description: 'The run actions this project offers (Dev, Test, Storybook): an id, a name, a command and an optional preview address.' })
      .check(Schema.isMaxLength(20))
      .check(
        Schema.makeFilter(scripts => {
          const ids = scripts.map(script => script.id)
          const twice = ids.find((id, index) => ids.indexOf(id) !== index)
          return twice === undefined ? undefined : `two scripts are named ${twice}: give each its own id`
        }),
      ),
  ),
})
export type ProjectScriptsOptions = typeof ProjectScriptsOptions.Type
