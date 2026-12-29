export interface AgentDeviceHolder {
  readonly threadId: string
  readonly title: string | null
}

const holderLabel = (holder: AgentDeviceHolder): string => {
  const title = holder.title?.trim() ?? ''
  return title === '' || title === holder.threadId ? holder.threadId : `${title} (${holder.threadId})`
}

export const agentDeviceHolderWarning = (holders: ReadonlyArray<AgentDeviceHolder>): string | undefined => {
  const labels = [...new Set(holders.map(holderLabel))]
  if (labels.length === 0) {
    return undefined
  }
  if (labels.length === 1) {
    return `Thread ${labels[0] ?? ''} also has this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for that thread.`
  }
  return `Threads ${labels.join(', ')} also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.`
}
