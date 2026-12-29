/** What a deployer sets, read the same way by the deploy, which refuses a wrong value, and by the object. */

/** `openssl rand -hex 32` gives 64 characters. */
const shortestSetupCode = 32
const defaultLiveClaims = 5

const isSetupCode = (code: string | undefined): code is string => code !== undefined && code.trim().length >= shortestSetupCode
const isLiveClaims = (value: string) => /^[1-9]\d{0,3}$/u.test(value)

/** Why the deploy stops on these values, or nothing. It never repeats the code. */
const problemOf = (given: { readonly setupCode: string; readonly liveClaims: string }): string | undefined => {
  if (!isSetupCode(given.setupCode))
    return `SETUP_CODE has fewer than ${String(shortestSetupCode)} characters. Make one with \`openssl rand -hex 32\`, then deploy again.`
  if (!isLiveClaims(given.liveClaims)) return 'LIVE_CLAIMS is how many items one contributor may hold at once: a whole number from 1 to 9999.'

  return undefined
}

export const Settings = {
  isSetupCode,
  defaultLiveClaims,
  liveClaimsOf: (value: string | undefined) => (value !== undefined && isLiveClaims(value) ? Number(value) : defaultLiveClaims),
  problemOf,
}
