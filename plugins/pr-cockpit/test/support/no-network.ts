globalThis.fetch = input =>
  Promise.reject(
    new Error(
      `A test reached the network (${String(input)}). Tests never call a forge: pass a scripted fetch to the GitHub HTTP port, or use makeReplayingGitHubPort / makeInMemoryForgeStrategy (test/support/).`,
    ),
  )
