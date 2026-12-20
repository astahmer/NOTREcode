// What `import('sharp')` loads in a Worker bundle: workerd has no libvips, so the import rejects and the caller's
// `ImageLibraryUnavailable` path answers instead of the native loader being inlined with its `node:` imports.
throw new Error('sharp has no workerd build')
