/**
 * The id a model's calls are grouped under: its own id, without the provider some recorders put in front of it.
 * A CLI runtime records `claude-opus-5-5` while a DSH import records `claude-code/claude-opus-5-5`; both are one model.
 */
export const modelKeyOf = (entry: { readonly provider: string; readonly model: string }) =>
  entry.model.startsWith(`${entry.provider}/`) ? entry.model.slice(entry.provider.length + 1) : entry.model

/** `modelKeyOf` in SQL, for the stores that group in the database. */
export const modelKeySql = `CASE WHEN substr(model, 1, length(provider) + 1) = provider || '/' THEN substr(model, length(provider) + 2) ELSE model END`
