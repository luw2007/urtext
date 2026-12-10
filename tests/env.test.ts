import { readFileSync } from 'node:fs'

import { describe, expect, test } from 'vitest'

import { ConfigError, parsePositiveInt, positiveIntEnv } from '../src/env.js'

describe('numeric env knob policy', () => {
  test('unset falls back, a positive integer is accepted', () => {
    delete process.env.URTEXT_TEST_KNOB
    expect(positiveIntEnv('URTEXT_TEST_KNOB', 7)).toBe(7)
    try {
      process.env.URTEXT_TEST_KNOB = '42'
      expect(positiveIntEnv('URTEXT_TEST_KNOB', 7)).toBe(42)
    } finally {
      delete process.env.URTEXT_TEST_KNOB
    }
  })

  test.each(['0', '-5', 'abc', '', ' 3', '3.5', '1e3'])(
    'present-but-invalid %j throws a ConfigError naming the variable and the value',
    (raw) => {
      expect(() => parsePositiveInt('URTEXT_TEST_KNOB', raw)).toThrow(ConfigError)
      expect(() => parsePositiveInt('URTEXT_TEST_KNOB', raw)).toThrow(
        `URTEXT_TEST_KNOB must be a positive integer, got ${JSON.stringify(raw)}`
      )
    }
  )

  // The CLI boundary reports a misconfigured environment as [invalid_env] with
  // no stack-trace hint; without this branch a typo'd knob reads as a crash.
  test('the cli error boundary distinguishes ConfigError from an internal fault', () => {
    const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8')
    expect(cli).toMatch(/error instanceof ConfigError/)
    expect(cli).toMatch(/\[invalid_env\]/)
    expect(cli).toMatch(/\[internal_error\]/)
  })
})
