/** Variable names that look like credentials and must never cross a spawn boundary (OF-26). */
export const CREDENTIAL_SHAPE = /(key|token|secret|password|passwd|credential|auth|cookie|session)/i

/**
 * Deletes credential-shaped variables from `env` in place and returns their
 * names. `preserve` lets a daemon keep explicitly safe names (for example its
 * own config prefixes) while still dropping everything credential-shaped.
 */
export function scrubCredentialEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  preserve?: (key: string) => boolean,
): string[] {
  const removed: string[] = []
  for (const key of Object.keys(env)) {
    if (preserve?.(key)) continue
    if (!CREDENTIAL_SHAPE.test(key)) continue
    delete env[key]
    removed.push(key)
  }
  return removed
}

/** Returns a copy of `env` with credential-shaped variables removed. */
export function scrubbedEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  preserve?: (key: string) => boolean,
): Record<string, string> {
  const output: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!preserve?.(key) && CREDENTIAL_SHAPE.test(key)) continue
    output[key] = value
  }
  return output
}
