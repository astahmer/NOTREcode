interface CliBootModule {
  load: (() => Promise<object>) | undefined
}

/**
 * Where a repository's CLI boot is: its Vitest setup sets `load` to an import of the module that calls
 * `registerCliBoot`. The path stays with whoever owns the CLI, so a plugin's tests run the same in another repository.
 * This module imports nothing, so the setup costs a test file nothing.
 */
export const cliBootModule: CliBootModule = { load: undefined }
