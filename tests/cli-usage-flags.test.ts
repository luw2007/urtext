import { readFileSync } from 'node:fs'

import { describe, expect, test } from 'vitest'

import { distillUsage } from '../src/distill.js'

/**
 * The unknown-flag guard reads COMMAND_FLAGS; the operator reads USAGE. When the
 * two disagree the CLI rejects a flag it documents (or documents one it rejects),
 * and both failures look like a bug in the caller's script. `gate --json` shipped
 * implemented and documented but unlisted — this ties the two together statically.
 */
const source = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8')

const commandFlags = (): Map<string, string[]> => {
  const block = /const COMMAND_FLAGS: Record<string, readonly string\[\]> = \{([\s\S]*?)\n  \}/.exec(source)
  expect(block, 'COMMAND_FLAGS literal not found in src/cli.ts').not.toBeNull()
  const map = new Map<string, string[]>()
  for (const line of block![1]!.split('\n')) {
    const entry = /^\s*(\w+):\s*\[(.*)\],\s*$/.exec(line)
    if (!entry) continue
    map.set(entry[1]!, [...entry[2]!.matchAll(/'(--[\w-]+)'/g)].map((m) => m[1]!))
  }
  return map
}

/** Command → every usage line for it (signature plus its indented description). */
const usageBlocks = (): Map<string, string[]> => {
  const lines = [
    ...[...source.matchAll(/^ {2}'(.*)',$/gm)].map((m) => m[1]!),
    ...distillUsage().split('\n'),
  ]
  const blocks = new Map<string, string[]>()
  let current: string[] | null = null
  for (const line of lines) {
    const signature = /^ {2}urtext (\w+)\b/.exec(line)
    if (signature) {
      current = blocks.get(signature[1]!) ?? []
      blocks.set(signature[1]!, current)
    } else if (!/^ {8}/.test(line)) {
      current = null
    }
    current?.push(line)
  }
  return blocks
}

describe('documented flags and accepted flags are the same set', () => {
  const flags = commandFlags()
  const blocks = usageBlocks()

  test('every guarded command appears in the usage text', () => {
    expect([...flags.keys()].filter((command) => !blocks.has(command))).toEqual([])
  })

  test.each([...flags.keys()])('`urtext %s` accepts every flag its signature line shows', (command) => {
    const signatures = (blocks.get(command) ?? []).filter((line) => /^ {2}urtext /.test(line))
    const shown = new Set(signatures.flatMap((line) => [...line.matchAll(/--[\w-]+/g)].map((m) => m[0])))
    expect([...shown].filter((flag) => !flags.get(command)!.includes(flag)).sort()).toEqual([])
  })

  test.each([...flags.entries()].filter(([, list]) => list.length > 0))(
    '`urtext %s` documents every flag it accepts',
    (command, list) => {
      const text = (blocks.get(command) ?? []).join('\n')
      expect(list.filter((flag) => !text.includes(flag))).toEqual([])
    }
  )
})
