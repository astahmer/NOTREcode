// Rspack calls a loader where Vite calls `transform` and `load`. Both go to the adapter that owns the YumCSS plugin.
module.exports = function yumcssLoader(code) {
  const { adapter } = this.getOptions()
  const served = /[?&]yumcss=([^&]+)/u.exec(this.resourceQuery)
  if (served !== null) return adapter.load(decodeURIComponent(served[1]))
  const done = this.async()
  adapter.transform({ code, file: this.resourcePath, dependsOn: file => this.addDependency(file) }).then(
    result => done(null, result),
    error => done(error),
  )
}
