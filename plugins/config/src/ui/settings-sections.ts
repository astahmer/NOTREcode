export { settingsSectionsFacts } from './settings-sections-facts.ts'

/** Loads the Settings list island (`settings-sections-component.ts`) with its chunk: the shell draws it as a lazy child. */
export const loadSettingsSections = () => import('./settings-sections-component.ts').then(module => module.SettingsSections)
