import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test } from 'vitest'

import type { DistillFacts, DomainManifest } from '../src/distill.js'
import { snapshot, snapshotValidation, type SnapshotManifest } from '../src/snapshot.js'

const tempDirs: string[] = []

const git = (root: string, args: string[]): string =>
  execFileSync('git', args, { cwd: root }).toString().trim()

const headOf = (root: string): string => git(root, ['rev-parse', 'HEAD'])

/**
 * Fixture workspace with three TS domains:
 *  - alpha: main.ts (entrypoint) imports ../beta/util.js (resolvable) and
 *    './ghost.js' (unresolvable — must be ignored) and 'zod' (bare — ignored)
 *  - beta: util.ts imports ./helper.js (same domain — no self-edge)
 *  - gamma: lone.ts, imports nothing (isolated domain)
 */
const makeWorkspace = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'urtext-snapshot-'))
  tempDirs.push(root)
  mkdirSync(join(root, 'src/alpha'), { recursive: true })
  mkdirSync(join(root, 'src/beta'), { recursive: true })
  mkdirSync(join(root, 'src/gamma'), { recursive: true })
  mkdirSync(join(root, 'specs'), { recursive: true })
  writeFileSync(
    join(root, 'src/alpha/main.ts'),
    ["import { util } from '../beta/util.js'\n", "import { ghost } from './ghost.js'\n", "import zod from 'zod'\n", 'export const main = () => util(zod)\n'].join('')
  )
  writeFileSync(join(root, 'src/beta/util.ts'), "import { helper } from './helper.js'\nexport const util = (x: unknown) => helper(x)\n")
  writeFileSync(join(root, 'src/beta/helper.ts'), 'export const helper = (x: unknown) => x\n')
  writeFileSync(join(root, 'src/gamma/lone.ts'), 'export const lone = 1\n')
  writeFileSync(join(root, 'specs/spec.md'), '# untouched canonical spec\n')
  git(root, ['init', '--quiet'])
  git(root, ['add', '.'])
  git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'fixture'])
  return root
}

const makeFacts = (root: string): DistillFacts => ({
  schema: 'urtext-distill-facts/v2',
  workspaceHead: headOf(root),
  observed: {
    sourceFiles: ['src/alpha/main.ts', 'src/beta/helper.ts', 'src/beta/util.ts', 'src/gamma/lone.ts'],
    testFiles: [],
    contractFiles: [],
    entrypoints: ['src/alpha/main.ts'],
    unsupportedFiles: [],
  },
  declared: { features: [] },
})

const makeDomains = (root: string): DomainManifest => ({
  schema: 'urtext-distill-domains/v1',
  workspaceHead: headOf(root),
  domains: [
    { id: 'alpha', sourceFiles: ['src/alpha/main.ts'], testFiles: [], contractFiles: [] },
    { id: 'beta', sourceFiles: ['src/beta/helper.ts', 'src/beta/util.ts'], testFiles: [], contractFiles: [] },
    { id: 'gamma', sourceFiles: ['src/gamma/lone.ts'], testFiles: [], contractFiles: [] },
  ],
  unclassified: [],
})

const snapshotDir = (root: string): string => join(root, '.urtext/distill/snapshot')
const domainDoc = (root: string, id: string): string => join(snapshotDir(root), encodeURIComponent(id), 'snapshot.md')

const headerValue = (doc: string, label: string): string => {
  const m = doc.match(new RegExp(`\\*\\*${label}\\*\\*: (\\S+)`))
  if (!m) throw new Error(`header ${label} not found in snapshot.md`)
  return m[1]!
}

const proseOf = (doc: string): string => {
  const m = doc.match(/<!-- snapshot:prose:start -->\n([\s\S]*?)\n<!-- snapshot:prose:end -->/)
  if (!m) throw new Error('prose markers not found in snapshot.md')
  return m[1]!
}

const writeProse = (root: string, id: string, prose: string, filesetHash: string): void => {
  const path = domainDoc(root, id)
  const doc = readFileSync(path, 'utf8')
  const next = doc
    .replace(/<!-- snapshot:prose:start -->[\s\S]*?<!-- snapshot:prose:end -->/, `<!-- snapshot:prose:start -->\n${prose}\n<!-- snapshot:prose:end -->`)
    .replace(/\*\*Prose fileset\*\*: \S+/, `**Prose fileset**: ${filesetHash}`)
  writeFileSync(path, next)
}

/** Recursive listing of the fixture tree outside the snapshot output boundary. */
const treeOutsideBoundary = (root: string): string[] => {
  const out: string[] = []
  const walk = (rel: string): void => {
    const abs = join(root, rel)
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (relPath === '.git' || relPath === '.urtext/distill/snapshot') continue
      // Parent directories of the output boundary are inherent to writing
      // under it: do not record the bare dirs, but walk them to catch rogue
      // files (e.g. a stray .urtext/distill/facts.json).
      if (relPath === '.urtext' || relPath === '.urtext/distill') {
        walk(relPath)
        continue
      }
      out.push(entry.isDirectory() ? `${relPath}/` : relPath)
      if (entry.isDirectory()) walk(relPath)
    }
  }
  walk('')
  return out
}

const snapshotOnce = (root: string): SnapshotManifest => {
  const facts = makeFacts(root)
  return snapshot(facts, makeDomains(root), root)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

describe('C001 snapshot determinism and HEAD stamp', () => {
  test('two runs are byte-identical, HEAD-stamped, with a stable sorted manifest schema', () => {
    const root = makeWorkspace()

    const first = snapshotOnce(root)
    const firstManifestBytes = readFileSync(join(snapshotDir(root), 'manifest.json'), 'utf8')
    const firstDocs = ['alpha', 'beta', 'gamma'].map((id) => readFileSync(domainDoc(root, id), 'utf8'))

    const second = snapshotOnce(root)

    expect(second).toEqual(first)
    expect(readFileSync(join(snapshotDir(root), 'manifest.json'), 'utf8')).toBe(firstManifestBytes)
    expect(['alpha', 'beta', 'gamma'].map((id) => readFileSync(domainDoc(root, id), 'utf8'))).toEqual(firstDocs)

    expect(first.schema).toBe('urtext-distill-snapshot/v1')
    expect(first.workspaceHead).toBe(headOf(root))
    expect(first.domains.map((d) => d.id)).toEqual(['alpha', 'beta', 'gamma'])
    for (const domain of first.domains) {
      expect(domain.filesetHash).toMatch(/^[0-9a-f]{64}$/)
      expect(domain.sourceFiles).toEqual([...domain.sourceFiles].sort())
    }
    // manifest.json style: 2-space JSON + trailing newline
    expect(firstManifestBytes).toBe(`${JSON.stringify(first, null, 2)}\n`)
    // snapshot.md HEAD stamp mirrors the manifest
    expect(readFileSync(domainDoc(root, 'alpha'), 'utf8')).toContain(`**HEAD**: ${headOf(root)}`)
  })
})

describe('C002 prose preservation across regeneration', () => {
  test('unchanged fileset preserves prose verbatim; changed files regenerate Fileset but keep prose', () => {
    const root = makeWorkspace()
    const first = snapshotOnce(root)

    const alphaDoc = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    const alphaHash = headerValue(alphaDoc, 'Fileset')
    const prose = ['## Observed behavior', '', '- Charges flow through `util`. [evidence: src/alpha/main.ts:4]'].join('\n')
    writeProse(root, 'alpha', prose, alphaHash)

    // Unchanged tree: prose and Prose fileset survive regeneration verbatim.
    const second = snapshotOnce(root)
    const preservedDoc = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    expect(proseOf(preservedDoc)).toBe(prose)
    expect(headerValue(preservedDoc, 'Prose fileset')).toBe(alphaHash)
    expect(headerValue(preservedDoc, 'Fileset')).toBe(alphaHash)
    expect(second.domains.find((d) => d.id === 'alpha')?.filesetHash).toBe(alphaHash)

    // Change a domain file: Fileset header changes, prose block still preserved.
    writeFileSync(join(root, 'src/alpha/main.ts'), 'export const main = () => 2\n')
    const third = snapshotOnce(root)
    const changedDoc = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    expect(proseOf(changedDoc)).toBe(prose)
    expect(headerValue(changedDoc, 'Prose fileset')).toBe(alphaHash)
    const changedHash = headerValue(changedDoc, 'Fileset')
    expect(changedHash).toMatch(/^[0-9a-f]{64}$/)
    expect(changedHash).not.toBe(alphaHash)
    expect(third.domains.find((d) => d.id === 'alpha')?.filesetHash).toBe(changedHash)
  })

  test('A1: prose survives regeneration even when the Prose fileset header line was deleted', () => {
    const root = makeWorkspace()
    const first = snapshotOnce(root)

    const alphaDoc = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    const alphaHash = headerValue(alphaDoc, 'Fileset')
    const prose = '- Charge path is stable. [evidence: src/alpha/main.ts:1]'
    writeProse(root, 'alpha', prose, alphaHash)

    // Delete ONLY the Prose fileset header line from the doc.
    const docPath = domainDoc(root, 'alpha')
    const doc = readFileSync(docPath, 'utf8')
    expect(doc).toMatch(/^\*\*Prose fileset\*\*: \S+$/m)
    writeFileSync(docPath, doc.replace(/^\*\*Prose fileset\*\*: \S+\n/m, ''))
    expect(readFileSync(docPath, 'utf8')).not.toMatch(/^\*\*Prose fileset\*\*:/m)

    const second = snapshotOnce(root)
    const regenerated = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    expect(proseOf(regenerated)).toBe(prose)
    expect(headerValue(regenerated, 'Prose fileset')).toBe('pending')
    expect(headerValue(regenerated, 'Fileset')).toBe(
      second.domains.find((d) => d.id === 'alpha')?.filesetHash ?? ''
    )
  })
})

describe('C003 staleness rejection', () => {
  test('stale manifest HEAD is E2; non-pending prose with mismatched Prose fileset is E5', () => {
    const root = makeWorkspace()
    const facts = makeFacts(root)
    const domains = makeDomains(root)
    const manifest = snapshot(facts, domains, root)

    // Fresh run: no errors.
    expect(snapshotValidation(facts, domains, manifest, root).errors).toEqual([])

    // Stale manifest: workspaceHead no longer matches facts (E2).
    const stale: SnapshotManifest = { ...manifest, workspaceHead: '0'.repeat(40) }
    const staleReport = snapshotValidation(facts, domains, stale, root)
    expect(staleReport.errors.some((e) => e.includes('E2') || e.toLowerCase().includes('stale'))).toBe(true)

    // Stale prose: non-pending prose whose Prose fileset ≠ Fileset (E5).
    const alphaHash = headerValue(readFileSync(domainDoc(root, 'alpha'), 'utf8'), 'Fileset')
    writeProse(root, 'alpha', '- Charge path is stable. [evidence: src/alpha/main.ts:1]', 'f'.repeat(64))
    const proseReport = snapshotValidation(facts, domains, manifest, root)
    expect(
      proseReport.errors.some(
        (e) => e.includes('E5') || (e.includes('alpha') && e.toLowerCase().includes('prose'))
      )
    ).toBe(true)
    // Sanity: the fixture really is non-pending with a mismatched fileset.
    expect(alphaHash).not.toBe('f'.repeat(64))
  })
})

describe('C004 evidence discipline', () => {
  test('E6 on claims without anchors or (inferred); E7 on unresolvable anchors; valid anchors and (inferred) pass', () => {
    const root = makeWorkspace()
    const facts = makeFacts(root)
    const domains = makeDomains(root)
    const manifest = snapshot(facts, domains, root)
    const alphaHash = headerValue(readFileSync(domainDoc(root, 'alpha'), 'utf8'), 'Fileset')

    // Claim bullet with neither an anchor nor (inferred) → E6.
    writeProse(root, 'alpha', '- The moon is made of cheese.', alphaHash)
    const e6 = snapshotValidation(facts, domains, manifest, root)
    expect(e6.errors.some((msg) => msg.includes('E6') || msg.toLowerCase().includes('evidence'))).toBe(true)
    expect(e6.pending).not.toContain('alpha')

    // Anchor whose path does not resolve in the workspace → E7.
    writeProse(root, 'alpha', '- Ghost logic. [evidence: src/ghost/missing.ts:12]', alphaHash)
    const e7 = snapshotValidation(facts, domains, manifest, root)
    expect(e7.errors.some((msg) => msg.includes('E7') || msg.toLowerCase().includes('anchor'))).toBe(true)

    // Valid anchored bullet + (inferred) bullet + free narrative → no E6/E7.
    writeProse(
      root,
      'alpha',
      [
        'Narrative framing is free prose, not a claim.',
        '',
        '- Anchored claim. [evidence: src/alpha/main.ts:1-4]',
        '  - Nested inferred claim (inferred)',
      ].join('\n'),
      alphaHash
    )
    const clean = snapshotValidation(facts, domains, manifest, root)
    expect(clean.errors).toEqual([])
    expect(clean.pending).not.toContain('alpha')

    // Untouched domains remain pending, not errors.
    expect(clean.pending).toContain('gamma')
  })

  test('A1: blank and dot-only evidence anchors are never clean; anchored bullet with unbacked tail is E6', () => {
    const root = makeWorkspace()
    const facts = makeFacts(root)
    const domains = makeDomains(root)
    const manifest = snapshot(facts, domains, root)
    const alphaHash = headerValue(readFileSync(domainDoc(root, 'alpha'), 'utf8'), 'Fileset')

    // Empty anchor path (two spaces) must not count as resolvable evidence.
    for (const bullet of ['- fabricated. [evidence:  ]', '- fabricated. [evidence: .]']) {
      writeProse(root, 'alpha', bullet, alphaHash)
      const report = snapshotValidation(facts, domains, manifest, root)
      expect(report.errors.length).toBeGreaterThan(0)
    }

    // Valid anchor followed by extra non-whitespace text: the claim no longer
    // ends with the anchor, so it is unbacked (E6).
    writeProse(root, 'alpha', '- claim. [evidence: src/alpha/main.ts] plus unbacked tail', alphaHash)
    const tail = snapshotValidation(facts, domains, manifest, root)
    expect(tail.errors.some((msg) => msg.includes('E6') || msg.toLowerCase().includes('evidence'))).toBe(true)
    expect(tail.errors).not.toEqual([])
  })
})

describe('C005 output boundary', () => {
  test('snapshot() writes only under .urtext/distill/snapshot/ and prunes stray domain dirs', () => {
    const root = makeWorkspace()
    const before = treeOutsideBoundary(root)

    snapshotOnce(root)

    expect(treeOutsideBoundary(root)).toEqual(before)
    expect(readFileSync(join(root, 'specs/spec.md'), 'utf8')).toBe('# untouched canonical spec\n')
    expect(existsSync(join(snapshotDir(root), 'manifest.json'))).toBe(true)
    for (const id of ['alpha', 'beta', 'gamma']) expect(existsSync(domainDoc(root, id))).toBe(true)

    // Stray directory matching no current domain is pruned (step 4).
    mkdirSync(join(snapshotDir(root), encodeURIComponent('ghost-domain')), { recursive: true })
    writeFileSync(join(snapshotDir(root), encodeURIComponent('ghost-domain'), 'snapshot.md'), 'stale\n')
    snapshotOnce(root)
    expect(existsSync(join(snapshotDir(root), encodeURIComponent('ghost-domain')))).toBe(false)
    expect(existsSync(domainDoc(root, 'alpha'))).toBe(true)
  })

  test('A1: a stray file directly under the snapshot output dir is pruned', () => {
    const root = makeWorkspace()
    snapshotOnce(root)

    const rogue = join(snapshotDir(root), 'rogue.md')
    writeFileSync(rogue, 'not a domain directory\n')

    snapshotOnce(root)
    expect(existsSync(rogue)).toBe(false)
    // Legitimate output is untouched by the pruning.
    expect(existsSync(join(snapshotDir(root), 'manifest.json'))).toBe(true)
    for (const id of ['alpha', 'beta', 'gamma']) expect(existsSync(domainDoc(root, id))).toBe(true)
  })
})

describe('C006 import-edge derivation', () => {
  test('only resolvable intra-repo relative imports yield edges; bare and unresolvable specifiers yield none; no self-edges', () => {
    const root = makeWorkspace()
    const manifest = snapshotOnce(root)

    const alpha = manifest.domains.find((d) => d.id === 'alpha')
    const beta = manifest.domains.find((d) => d.id === 'beta')
    const gamma = manifest.domains.find((d) => d.id === 'gamma')
    if (!alpha || !beta || !gamma) throw new Error('domains missing from manifest')

    // main.ts imports ../beta/util.js (resolves to src/beta/util.ts in beta).
    expect(alpha.imports).toEqual(['beta'])
    // util.ts imports ./helper.js — same domain: no self-edge.
    expect(beta.imports).toEqual([])
    // lone.ts imports nothing.
    expect(gamma.imports).toEqual([])

    // Mermaid domain map: alpha's doc shows the alpha<->beta edge; isolated
    // gamma gets the isolated node line.
    const alphaMap = readFileSync(domainDoc(root, 'alpha'), 'utf8').match(/## Domain map\n\n```mermaid\n([\s\S]*?)```/)
    if (!alphaMap) throw new Error('alpha domain map not found')
    expect(alphaMap[1]!).toMatch(/(beta\["beta"\] --> alpha\["alpha"\]|alpha\["alpha"\] --> beta\["beta"\])/)

    const gammaMap = readFileSync(domainDoc(root, 'gamma'), 'utf8').match(/## Domain map\n\n```mermaid\n([\s\S]*?)```/)
    if (!gammaMap) throw new Error('gamma domain map not found')
    expect(gammaMap[1]!).toContain('isolated["gamma"]')
  })
})
