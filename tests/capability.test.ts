import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test } from 'vitest'

import { capabilityFileset, capabilityValidation, citedDomains, parseCapabilities, projectCapabilities } from '../src/capability.js'
import { snapshot, snapshotValidation, type SnapshotManifest } from '../src/snapshot.js'

type Facts = Parameters<typeof snapshot>[0]
type Domains = Parameters<typeof snapshot>[1]

const tempDirs: string[] = []

const git = (root: string, args: string[]): string => execFileSync('git', args, { cwd: root }).toString().trim()
const headOf = (root: string): string => git(root, ['rev-parse', 'HEAD'])

const mktmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'urtext-capability-'))
  tempDirs.push(dir)
  return dir
}

/** Same alpha/beta/gamma fixture convention as tests/snapshot-flows.test.ts: alpha imports beta, gamma is isolated. */
const makeWorkspace = (): string => {
  const root = mktmp()
  mkdirSync(join(root, 'src/alpha'), { recursive: true })
  mkdirSync(join(root, 'src/beta'), { recursive: true })
  mkdirSync(join(root, 'src/gamma'), { recursive: true })
  writeFileSync(join(root, 'src/alpha/main.ts'), "import { util } from '../beta/util.js'\nexport const main = () => util(1)\n")
  writeFileSync(join(root, 'src/beta/util.ts'), 'export const util = (x: unknown) => x\n')
  writeFileSync(join(root, 'src/gamma/lone.ts'), 'export const lone = 1\n')
  git(root, ['init', '--quiet'])
  git(root, ['add', '.'])
  git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'fixture'])
  return root
}

const makeFacts = (root: string, head: string): Facts => ({
  schema: 'urtext-distill-facts/v2',
  workspaceHead: head,
  observed: {
    sourceFiles: ['src/alpha/main.ts', 'src/beta/util.ts', 'src/gamma/lone.ts'],
    testFiles: [],
    contractFiles: [],
    entrypoints: ['src/alpha/main.ts'],
    unsupportedFiles: [],
  },
  declared: { features: [] },
})

const makeDomains = (root: string, head: string): Domains => ({
  schema: 'urtext-distill-domains/v1',
  workspaceHead: head,
  domains: [
    { id: 'alpha', sourceFiles: ['src/alpha/main.ts'], testFiles: [], contractFiles: [] },
    { id: 'beta', sourceFiles: ['src/beta/util.ts'], testFiles: [], contractFiles: [] },
    { id: 'gamma', sourceFiles: ['src/gamma/lone.ts'], testFiles: [], contractFiles: [] },
  ],
  unclassified: [],
})

const capabilityMapDoc = (root: string, content: string): void => writeFileSync(join(root, 'capability-map.md'), content)

const capabilityDoc = (root: string, id: string): string =>
  join(root, '.urtext/distill/snapshot/capabilities', encodeURIComponent(id), 'capability.md')

const buildManifest = (root: string): SnapshotManifest => snapshot(makeFacts(root, headOf(root)), makeDomains(root, headOf(root)), root)

const validate = (root: string, manifest: SnapshotManifest) =>
  snapshotValidation(makeFacts(root, headOf(root)), makeDomains(root, headOf(root)), manifest, root)

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

describe('C018 capability declarations parse deterministically', () => {
  test('valid headings parse with defaults; malformed/duplicate are E14, missing file is zero/zero', () => {
    const root = makeWorkspace()

    capabilityMapDoc(
      root,
      ['# Capabilities', '', '## CAP001 Doing the thing <!-- capability -->', '', '## CAP002 Doing another thing <!-- capability -->'].join('\n')
    )
    const parsed = parseCapabilities(root)
    expect(parsed.errors).toEqual([])
    expect(parsed.capabilities).toEqual([
      { id: 'CAP001', title: 'Doing the thing' },
      { id: 'CAP002', title: 'Doing another thing' },
    ])

    rmSync(join(root, 'capability-map.md'))
    expect(parseCapabilities(root)).toEqual({ capabilities: [], errors: [] })

    capabilityMapDoc(root, ['## CAP001 missing marker', '## CAP001 duplicate id <!-- capability -->'].join('\n'))
    const bad = parseCapabilities(root)
    expect(bad.errors.some((e) => e.includes('CAP001') && e.toLowerCase().includes('marker'))).toBe(true)
    expect(bad.capabilities).toEqual([])

    capabilityMapDoc(root, ['## CAP001 first <!-- capability -->', '## CAP001 dupe <!-- capability -->'].join('\n'))
    const dup = parseCapabilities(root)
    expect(dup.errors.some((e) => e.includes('CAP001') && e.toLowerCase().includes('duplicate'))).toBe(true)
    expect(dup.capabilities).toEqual([{ id: 'CAP001', title: 'first' }])

    // Parse errors surface as E14 through snapshotValidation.
    capabilityMapDoc(root, '## CAP001 missing marker')
    const manifest = buildManifest(root)
    const report = validate(root, manifest)
    expect(report.errors.some((e) => e.includes('E14'))).toBe(true)
  })
})

describe('C019 capability documents are generated skeletons with preserved prose', () => {
  test('one skeleton per declaration, HEAD-stamped and pending-prose by default; stray/undeclared ids are pruned', () => {
    const root = makeWorkspace()
    const head = headOf(root)
    capabilityMapDoc(root, '## CAP001 Doing the thing <!-- capability -->')

    const manifest = buildManifest(root)
    const content = readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')
    expect(content).toContain(`**HEAD**: ${head}`)
    expect(content).toContain('**Prose fileset**: pending')
    expect(content).toContain('_Pending synthesis._')
    expect(manifest.schema).toBe('urtext-distill-snapshot/v1')

    // Authored prose survives regeneration verbatim.
    writeFileSync(
      capabilityDoc(root, 'CAP001'),
      content.replace('_Pending synthesis._', '- Cites alpha [evidence: src/alpha/main.ts]').replace('**Prose fileset**: pending', '**Prose fileset**: deadbeef')
    )
    projectCapabilities(root, manifest)
    const preserved = readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')
    expect(preserved).toContain('- Cites alpha [evidence: src/alpha/main.ts]')
    expect(preserved).toContain('**Prose fileset**: deadbeef')

    // Un-declaring CAP001 prunes its directory entirely.
    capabilityMapDoc(root, '## CAP002 Something else <!-- capability -->')
    projectCapabilities(root, manifest)
    expect(() => readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')).toThrow()
    expect(readFileSync(capabilityDoc(root, 'CAP002'), 'utf8')).toContain('_Pending synthesis._')
  })

  test('capabilities/ is never pruned as a stray domain entry, and survives repeated snapshot() runs', () => {
    const root = makeWorkspace()
    capabilityMapDoc(root, '## CAP001 Doing the thing <!-- capability -->')
    const first = buildManifest(root)
    expect(readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')).toContain('_Pending synthesis._')
    // A second full snapshot() run (which prunes stray domain dirs) must not delete capabilities/.
    const second = buildManifest(root)
    expect(readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')).toContain('_Pending synthesis._')
    const report = validate(root, second)
    expect(report.errors.some((e) => e.includes('E8'))).toBe(false)
  })
})

describe('C020 capability freshness is derived from cited domains, not a declared membership list', () => {
  test('citedDomains resolves anchors to owning domains; capabilityFileset hashes exactly that set', () => {
    const root = makeWorkspace()
    const manifest = buildManifest(root)
    const index = new Map([
      ['src/alpha/main.ts', 'alpha'],
      ['src/beta/util.ts', 'beta'],
    ])
    expect(citedDomains('- a [evidence: src/alpha/main.ts]\n- b [evidence: src/beta/util.ts:1-2]', index)).toEqual(['alpha', 'beta'])
    expect(citedDomains('- a [evidence: src/nowhere.ts]', index)).toEqual([])
    expect(citedDomains('- a (inferred)', index)).toEqual([])

    const alphaOnly = capabilityFileset(manifest, ['alpha'])
    const alphaBeta = capabilityFileset(manifest, ['alpha', 'beta'])
    expect(alphaOnly).not.toBe(alphaBeta)
    // Deterministic and order-independent (citedDomains already sorts).
    expect(capabilityFileset(manifest, ['alpha', 'beta'])).toBe(alphaBeta)
  })

  test('E18 on mismatched stamp; a domain nobody cites can change freely; a cited domain changing stales it', () => {
    const root = makeWorkspace()
    capabilityMapDoc(root, '## CAP001 Doing the thing <!-- capability -->')
    const manifest = buildManifest(root)
    const expected = capabilityFileset(manifest, ['alpha'])

    // Wrong stamp -> E18, with the expected value named in the message.
    writeFileSync(
      capabilityDoc(root, 'CAP001'),
      readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')
        .replace('_Pending synthesis._', '- alpha does a thing [evidence: src/alpha/main.ts]')
        .replace('**Prose fileset**: pending', '**Prose fileset**: wrong')
    )
    let report = validate(root, manifest)
    expect(report.errors.some((e) => e.includes('E18') && e.includes('CAP001'))).toBe(true)
    expect(report.errors.some((e) => e.includes(expected))).toBe(true)

    // Correct stamp -> clean.
    writeFileSync(
      capabilityDoc(root, 'CAP001'),
      readFileSync(capabilityDoc(root, 'CAP001'), 'utf8').replace('**Prose fileset**: wrong', `**Prose fileset**: ${expected}`)
    )
    report = validate(root, manifest)
    expect(report.errors.some((e) => e.includes('CAP001'))).toBe(false)

    // gamma is never cited: changing it must not stale CAP001.
    writeFileSync(join(root, 'src/gamma/lone.ts'), 'export const lone = 2\n')
    git(root, ['add', '.'])
    git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'touch gamma'])
    const afterGammaManifest = buildManifest(root)
    report = validate(root, afterGammaManifest)
    expect(report.errors.some((e) => e.includes('CAP001'))).toBe(false)

    // alpha IS cited: changing it must stale CAP001.
    writeFileSync(join(root, 'src/alpha/main.ts'), "import { util } from '../beta/util.js'\nexport const main = () => util(2)\n")
    git(root, ['add', '.'])
    git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'touch alpha'])
    const afterAlphaManifest = buildManifest(root)
    report = validate(root, afterAlphaManifest)
    expect(report.errors.some((e) => e.includes('E18') && e.includes('CAP001'))).toBe(true)
  })

  test('a still-pending capability is reported as pending, never as an error', () => {
    const root = makeWorkspace()
    capabilityMapDoc(root, '## CAP001 Doing the thing <!-- capability -->')
    const manifest = buildManifest(root)
    const report = validate(root, manifest)
    expect(report.errors.some((e) => e.includes('CAP001'))).toBe(false)
    expect(report.pendingCapabilities).toEqual(['CAP001'])
  })
})

describe('C021 capability prose obeys the same evidence discipline as domain prose', () => {
  test('E16 on a claim without evidence or (inferred); E17 on an unresolvable anchor; E15 on a missing document; E19 on a stray entry', () => {
    const root = makeWorkspace()
    capabilityMapDoc(root, '## CAP001 Doing the thing <!-- capability -->')
    const manifest = buildManifest(root)

    writeFileSync(
      capabilityDoc(root, 'CAP001'),
      readFileSync(capabilityDoc(root, 'CAP001'), 'utf8')
        .replace('_Pending synthesis._', '- alpha does a thing\n- beta is broken [evidence: src/nowhere.ts]\n- fine (inferred)')
        .replace('**Prose fileset**: pending', `**Prose fileset**: ${capabilityFileset(manifest, [])}`)
    )
    let report = validate(root, manifest)
    expect(report.errors.some((e) => e.includes('E16') && e.includes('CAP001'))).toBe(true)
    expect(report.errors.some((e) => e.includes('E17') && e.includes('src/nowhere.ts'))).toBe(true)

    // Declared but missing document.
    rmSync(capabilityDoc(root, 'CAP001'))
    report = validate(root, manifest)
    expect(report.errors.some((e) => e.includes('E15') && e.includes('CAP001'))).toBe(true)

    // Stray capabilities/ entry naming no current declaration.
    projectCapabilities(root, manifest)
    mkdirSync(join(root, '.urtext/distill/snapshot/capabilities/GHOST'), { recursive: true })
    const strayReport = capabilityValidation(manifest, root)
    expect(strayReport.errors.some((e) => e.includes('E19') && e.includes('GHOST'))).toBe(true)
  })
})
