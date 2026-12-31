export const supervisorEntryOf = <Module>(table: ReadonlyMap<string, () => Promise<Module>>) => {
  const load = table.get('supervisor')
  if (load === undefined)
    throw new Error(
      'this build ships no supervisor process: no plugin declares the "supervisor" entry; enable the processes plugin (notre plugins enable processes) or run a release build',
    )
  return load
}
