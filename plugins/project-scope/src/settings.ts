import { Schema } from 'effect'

/** The plugin configuration (`plugins.builtin.project-scope.config`): none yet. Each layout says whether scope is on (VP4). */
export const ProjectScopeOptions = Schema.Struct({})
export type ProjectScopeOptions = typeof ProjectScopeOptions.Type
