/**
 * The variables a turn's shell commands see: `@notrecode/tools-core` exports them into every `shell.run`, so a nested `notre`
 * call targets the same thread, run and project by default. The list lives here because `notre status` reports what this
 * process exported; `apps/cli/test/core-imports.test.ts` holds it equal to the plugin's.
 */
export const contextVariables = ['NOTRE_THREAD_ID', 'NOTRE_AGENT_ID', 'NOTRE_RUN_ID', 'NOTRE_PROJECT', 'NOTRE_WORKSPACE', 'NOTRE_HOME', 'NOTRE_CLI'] as const
