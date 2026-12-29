/** The live test picture imported with Vite's `?inline`: its bytes as a data URL, for the scene viewer. */
declare module '*.jpg?inline' {
  const url: string
  export default url
}
