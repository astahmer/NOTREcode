/**
 * The annotation key a setting names the known ids it may hold with (golden rule 16): a query whose answer lists them.
 * A list of strings with one is a list a person picks from the known ids and drags into order; an object with one is a
 * table of every known id, ordered by its `order` list, with a toggle per row for each of its `flags` lists (the status
 * bar's chips: order, pinned, hidden). A list nobody declares a source for stays free text.
 */
export const settingSourceKey = 'x-source'

/**
 * The annotation key a text setting carries what it holds, when it holds the id of something the installation lists
 * (`x-kind: 'model'`) instead of free text: `models.list` names the models, `accounts.list` the accounts, and a
 * `secret:ALIAS` reference the aliases (`secrets.list`). The form looks up the control a plugin contributed for that
 * word in the `setting.control:<kind>` slot. A name that reads like a model id or a credential and carries no annotation
 * fails the tree guard (`apps/web/test/setting-kinds.test.ts`).
 */
export const settingKindKey = 'x-kind'
