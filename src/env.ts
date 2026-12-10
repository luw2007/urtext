/**
 * One policy for every numeric urtext env knob: unset falls back to the
 * default, present-but-invalid fails fast. Silently ignoring a typo'd
 * timeout would change verification behaviour without telling anyone.
 */
/**
 * A misconfigured environment, not a broken program — the CLI's error boundary
 * uses this to say `[invalid_env]` instead of `[internal_error]`, and to skip
 * the stack-trace hint that a typo'd env var has no use for.
 */
export class ConfigError extends Error {}

export const parsePositiveInt = (name: string, raw: string): number => {
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a positive integer, got ${JSON.stringify(raw)}`)
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive integer, got ${JSON.stringify(raw)}`)
  return value
}

/** Read `name` from the environment under that policy. */
export const positiveIntEnv = (name: string, fallback: number): number => {
  const raw = process.env[name]
  return raw === undefined ? fallback : parsePositiveInt(name, raw)
}
