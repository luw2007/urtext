import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path'

import type { DistillFacts, DomainManifest } from './distill.js'
import { renderDemoHtml } from './snapshot-demo.js'
import { classifyFlowEvidence, flowStatuses, parseFlows, type FlowDeclaration, type FlowStatusKind } from './snapshot-flows.js'
import { capabilityValidation, projectCapabilities } from './capability.js'

/**
 * Product snapshot — deterministic, offline projection of the codebase into
 * per-domain snapshot skeletons (text + facts-derived Mermaid domain maps).
 *
 * Frozen surface: see .dispatch/SNAPSHOT-CONTRACT.md. Descriptive, never
 * normative: output states what the code at HEAD does, not what it should do.
 * Agent-authored prose lives between `snapshot:prose` markers and is cached by
 * fileset hash; the deterministic core never synthesizes prose (FR005).
 */

export interface SnapshotDomain {
  id: string
  filesetHash: string
  entrypoints: string[]
  sourceFiles: string[]
  testFiles: string[]
  contractFiles: string[]
  /** Sorted domain ids this domain imports from; no self-edges. */
  imports: string[]
  flows: { id: string; title: string; status: FlowStatusKind; head: string | null; artifacts: string[]; demo: boolean }[]
}

export interface SnapshotManifest {
  schema: 'urtext-distill-snapshot/v1'
  workspaceHead: string | null
  domains: SnapshotDomain[]
}

export interface SnapshotValidationReport {
  errors: string[]
  /** Domain ids whose prose block is still the pending placeholder. */
  pending: string[]
  /** Flow ids with no recorded evidence. */
  pendingFlows: string[]
  /** Capability ids whose prose block is still the pending placeholder. */
  pendingCapabilities: string[]
}

export const SNAPSHOT_ROOT = '.urtext/distill/snapshot'
export const PROSE_START = '<!-- snapshot:prose:start -->'
export const PROSE_END = '<!-- snapshot:prose:end -->'
export const PENDING_PROSE = '_Pending synthesis._'

const toPosix = (path: string): string => path.split(sep).join('/')
const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex')

const filesetHash = (root: string, paths: string[]): string => {
  const hash = createHash('sha256')
  for (const path of [...new Set(paths)].sort()) {
    let digest = 'missing'
    try {
      digest = sha256(readFileSync(join(root, path)))
    } catch {
      // Deleted files remain part of the hash as an explicit missing entry.
    }
    hash.update(`${path}\n${digest}\n`)
  }
  return hash.digest('hex')
}

const fileDomainIndex = (domains: DomainManifest): Map<string, string> => {
  const index = new Map<string, string>()
  for (const domain of domains.domains) {
    for (const path of [...domain.sourceFiles, ...domain.testFiles, ...domain.contractFiles]) index.set(path, domain.id)
  }
  return index
}

const existingFile = (root: string, absolute: string): string | null => {
  try {
    if (!statSync(absolute).isFile()) return null
    const path = toPosix(relative(root, absolute))
    return path.startsWith('../') || path === '..' ? null : path
  } catch {
    return null
  }
}

const resolveTsImport = (root: string, importer: string, specifier: string): string | null => {
  if (!specifier.startsWith('.')) return null
  const base = resolve(root, dirname(importer), specifier)
  const extension = extname(specifier)
  const candidates = extension === '.js'
    ? [base.slice(0, -3) + '.ts']
    : extension.length > 0
      ? [base]
      : [`${base}.ts`, join(base, 'index.ts')]
  for (const candidate of candidates) {
    const found = existingFile(root, candidate)
    if (found !== null) return found
  }
  return null
}

const tsImports = (root: string, importer: string): string[] => {
  let content: string
  try {
    content = readFileSync(join(root, importer), 'utf8')
  } catch {
    return []
  }
  const specifiers = [
    ...content.matchAll(/\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?['"]([^'"]+)['"]/g),
    ...content.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((match) => match[1]!)
  return specifiers.flatMap((specifier) => {
    const resolved = resolveTsImport(root, importer, specifier)
    return resolved === null ? [] : [resolved]
  })
}

const goModulePath = (root: string): string | null => {
  try {
    return /^module\s+(\S+)\s*$/m.exec(readFileSync(join(root, 'go.mod'), 'utf8'))?.[1] ?? null
  } catch {
    return null
  }
}

const goImportDirectories = (root: string, importer: string, modulePath: string | null): string[] => {
  if (modulePath === null) return []
  let content: string
  try {
    content = readFileSync(join(root, importer), 'utf8')
  } catch {
    return []
  }
  const specifiers: string[] = []
  for (const declaration of content.matchAll(/\bimport\s*(?:\(([\s\S]*?)\)|(?:[.\w]+\s+)?["`]([^"`]+)["`])/g)) {
    if (declaration[2] !== undefined) specifiers.push(declaration[2])
    else for (const match of declaration[1]!.matchAll(/["`]([^"`]+)["`]/g)) specifiers.push(match[1]!)
  }
  return specifiers.flatMap((specifier) => {
    if (specifier === modulePath) return ['.']
    return specifier.startsWith(`${modulePath}/`) ? [specifier.slice(modulePath.length + 1)] : []
  })
}

const importedDomains = (
  root: string,
  domainId: string,
  sourceFiles: string[],
  index: Map<string, string>,
  modulePath: string | null
): string[] => {
  const imports = new Set<string>()
  for (const importer of sourceFiles) {
    if (importer.endsWith('.ts')) {
      for (const path of tsImports(root, importer)) {
        const target = index.get(path)
        if (target !== undefined && target !== domainId) imports.add(target)
      }
    } else if (importer.endsWith('.go')) {
      for (const directory of goImportDirectories(root, importer, modulePath)) {
        for (const [path, target] of index) {
          if (posix.dirname(path) === directory && target !== domainId) imports.add(target)
        }
      }
    }
  }
  return [...imports].sort()
}

const computeManifest = (facts: DistillFacts, domains: DomainManifest, root: string): SnapshotManifest => {
  const index = fileDomainIndex(domains)
  const modulePath = goModulePath(root)
  const statuses = flowStatuses(root, facts.workspaceHead)
  return {
    schema: 'urtext-distill-snapshot/v1',
    workspaceHead: facts.workspaceHead,
    domains: domains.domains
      .map((domain) => ({
        id: domain.id,
        filesetHash: filesetHash(root, [...domain.sourceFiles, ...domain.testFiles, ...domain.contractFiles]),
        entrypoints: facts.observed.entrypoints.filter((path) => domain.sourceFiles.includes(path)).sort(),
        sourceFiles: [...domain.sourceFiles].sort(),
        testFiles: [...domain.testFiles].sort(),
        contractFiles: [...domain.contractFiles].sort(),
        imports: importedDomains(root, domain.id, domain.sourceFiles, index, modulePath),
        flows: statuses
          .filter((status) => status.declaration.domain === domain.id)
          .map((status) => ({
            id: status.declaration.id,
            title: status.declaration.title,
            status: status.kind,
            head: status.head,
            artifacts: status.artifacts.map((artifact) => artifact.path).sort(),
            // A demo is only ever a projection of usable evidence (FR009).
            demo: status.kind !== 'pending' && status.kind !== 'corrupt',
          }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  }
}

const nodeId = (id: string): string => id.replace(/[^A-Za-z0-9]/g, '_')
const inventory = (paths: string[], empty = 'none'): string => paths.length > 0 ? paths.join(', ') : empty

export interface PreservedProse {
  proseFileset: string
  prose: string
}

export const preservedProse = (content: string): PreservedProse | null => {
  const start = content.indexOf(PROSE_START)
  const end = content.indexOf(PROSE_END, start + PROSE_START.length)
  if (start < 0 || end < 0) return null
  return {
    proseFileset: content.match(/^\*\*Prose fileset\*\*:.*$/m)?.[0] ?? '**Prose fileset**: pending',
    prose: content.slice(start + PROSE_START.length, end),
  }
}

/**
 * Everything `renderSnapshot` needs to print one domain's document, fully
 * resolved by the caller. The renderer consumes only this typed projection —
 * it never reaches into `SnapshotManifest.domains` (sibling domains) or any
 * other raw fact/manifest structure itself, so its output is a pure function
 * of one small, explicit input rather than an implicit read of shared state.
 */
export interface SnapshotProjection {
  domain: SnapshotDomain
  workspaceHead: string | null
  /** This domain's touching import edges only (it as source or target), already sorted. */
  domainMapEdges: { source: string; target: string }[]
  preservedProse: { proseFileset: string; prose: string } | null
}

/** All import edges in the manifest, source-domain-id-first, then target. */
const domainMapEdges = (manifest: SnapshotManifest): { source: string; target: string }[] =>
  manifest.domains
    .flatMap((source) => source.imports.map((target) => ({ source: source.id, target })))
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target))

const buildSnapshotProjection = (
  domain: SnapshotDomain,
  manifest: SnapshotManifest,
  allEdges: { source: string; target: string }[],
  preservedProse: { proseFileset: string; prose: string } | null
): SnapshotProjection => ({
  domain,
  workspaceHead: manifest.workspaceHead,
  domainMapEdges: allEdges.filter((edge) => edge.source === domain.id || edge.target === domain.id),
  preservedProse,
})

const renderSnapshot = (projection: SnapshotProjection): string => {
  const { domain, workspaceHead, domainMapEdges: touchingEdges, preservedProse: preserved } = projection
  const mapLines = touchingEdges.length > 0
    ? touchingEdges.map(({ source, target }) => `  ${nodeId(source)}["${source}"] --> ${nodeId(target)}["${target}"]`)
    : [`  isolated["${domain.id}"]`]
  const skeleton = [
    `# Product snapshot — ${domain.id}`,
    '',
    '**Schema**: urtext-distill-snapshot/v1',
    `**HEAD**: ${workspaceHead ?? 'unknown'}`,
    `**Fileset**: ${domain.filesetHash}`,
    preserved?.proseFileset ?? '**Prose fileset**: pending',
    '',
    '> Describes the actual behavior of the code at the HEAD above, including',
    '> implementation details never confirmed as product intent.',
    '> What it is ≠ what it should be.',
    '',
    '## Domain map',
    '',
    '```mermaid',
    'flowchart LR',
    ...mapLines,
    '```',
    '',
    '## Inventory',
    '',
    `- Entrypoints: ${inventory(domain.entrypoints)}`,
    `- Sources: ${inventory(domain.sourceFiles, '')}`,
    `- Tests: ${inventory(domain.testFiles)}`,
    `- Contracts: ${inventory(domain.contractFiles)}`,
    '',
    '## Golden flows',
    '',
    ...(domain.flows.length === 0
      ? ['- none declared']
      : domain.flows.map((flow) => flow.status === 'pending'
        ? `- ${flow.id} ${flow.title} — pending`
        : `- ${flow.id} ${flow.title} — ${flow.status}@${flow.head?.slice(0, 7) ?? 'unknown'} [trace: flows/${flow.id}/trace.txt] [artifacts: ${flow.artifacts.length}]${flow.demo ? ` [demo: flows/${flow.id}/demo.html]` : ''}`)),
    '',
    '## Behavior',
    '',
    `${PROSE_START}\n${PENDING_PROSE}\n${PROSE_END}`,
    '',
  ].join('\n')
  return preserved === null
    ? skeleton
    : skeleton.replace(`${PROSE_START}\n${PENDING_PROSE}\n${PROSE_END}`, `${PROSE_START}${preserved.prose}${PROSE_END}`)
}

/**
 * Project each flow's recorded cast into `demo.html`, or delete a stale page
 * when the evidence is pending/corrupt. demo.html is a projection, NOT
 * evidence: it is excluded from every integrity check and freely regenerated.
 * Reads recorded bytes only — snapshot() still never executes a flow (FR009).
 */
const projectDemos = (root: string, declarations: FlowDeclaration[], manifest: SnapshotManifest): void => {
  const rendered = new Map(
    manifest.domains.flatMap((domain) => domain.flows.map((flow) => [flow.id, flow.demo] as const))
  )
  for (const declaration of declarations) {
    const directory = join(root, SNAPSHOT_ROOT, encodeURIComponent(declaration.domain), 'flows', declaration.id)
    const path = join(directory, 'demo.html')
    const evidence = classifyFlowEvidence(root, declaration)
    // Frozen rule: the *status* decides, and the manifest agrees by
    // construction (both read the same statuses). E13 evidence can still be
    // status `stale`, and a stale flow does carry a demo.
    const record = evidence.kind === 'valid' || evidence.kind === 'E13' ? evidence.record : null
    if (rendered.get(declaration.id) !== true || record === null) {
      rmSync(path, { force: true })
      continue
    }
    let cast: string
    let castBytes: Buffer
    try {
      castBytes = readFileSync(join(directory, 'demo.cast'))
      cast = castBytes.toString('utf8')
    } catch {
      rmSync(path, { force: true })
      continue
    }
    // A3 (P3-N4 M2): a demo claims to replay recorded evidence — never render
    // cast bytes that disagree with the recorded castSha256 (reachable via
    // the stale path, where E13-tampered evidence keeps status `stale`).
    if (createHash('sha256').update(castBytes).digest('hex') !== record.castSha256) {
      rmSync(path, { force: true })
      continue
    }
    writeFileSync(path, renderDemoHtml({ declaration, record, castJson: cast }))
  }
}

export const snapshot = (
  facts: DistillFacts,
  domains: DomainManifest,
  workspaceRoot?: string
): SnapshotManifest => {
  const root = workspaceRoot ?? process.cwd()
  const manifest = computeManifest(facts, domains, root)
  const outputRoot = join(root, SNAPSHOT_ROOT)
  mkdirSync(outputRoot, { recursive: true })
  writeFileSync(join(outputRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  const expectedDirectories = new Set(manifest.domains.map((domain) => encodeURIComponent(domain.id)))
  for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
    const expected =
      entry.name === 'manifest.json' ||
      entry.name === 'capabilities' ||
      (entry.isDirectory() && expectedDirectories.has(entry.name))
    if (!expected) rmSync(join(outputRoot, entry.name), { recursive: true, force: true })
  }
  const allEdges = domainMapEdges(manifest)
  for (const domain of manifest.domains) {
    const directory = join(outputRoot, encodeURIComponent(domain.id))
    const path = join(directory, 'snapshot.md')
    let preserved: { proseFileset: string; prose: string } | null = null
    try {
      preserved = preservedProse(readFileSync(path, 'utf8'))
    } catch {
      // A missing document receives the pending prose placeholder.
    }
    mkdirSync(directory, { recursive: true })
    writeFileSync(path, renderSnapshot(buildSnapshotProjection(domain, manifest, allEdges, preserved)))
  }
  projectDemos(root, parseFlows(root).flows, manifest)
  projectCapabilities(root, manifest)
  return manifest
}

const snapshotPath = (root: string, domainId: string): string =>
  join(root, SNAPSHOT_ROOT, encodeURIComponent(domainId), 'snapshot.md')

const headerValue = (content: string, name: string): string | null =>
  new RegExp(`^\\*\\*${name}\\*\\*:\\s*(.*)$`, 'm').exec(content)?.[1]?.trim() ?? null

export const proseBody = (content: string): string | null => {
  const start = content.indexOf(PROSE_START)
  const end = content.indexOf(PROSE_END, start + PROSE_START.length)
  return start >= 0 && end >= 0 ? content.slice(start + PROSE_START.length, end).trim() : null
}

export const evidencePath = (anchor: string): string => anchor.replace(/:\d+(?:-\d+)?$/, '')

/**
 * Evidence-anchor discipline shared by domain and capability prose: every
 * bullet line ends in a resolvable `[evidence: <path>]` anchor or carries the
 * literal token `(inferred)`. `codes` lets capability.ts report the same
 * checks under its own E-codes (E16/E17) rather than the domain E6/E7.
 */
export const proseEvidenceErrors = (
  label: string,
  prose: string,
  root: string,
  codes: { missing: string; unresolved: string }
): string[] => {
  const errors: string[] = []
  for (const line of prose.split('\n')) {
    if (!/^\s*- /.test(line)) continue
    const anchors = [...line.matchAll(/\[evidence:\s*([^\]]*)\]/g)].map((match) => match[1]!.trim())
    const hasTrailingAnchor = /\[evidence:\s*[^\]\s][^\]]*\]\s*$/.test(line)
    if (!hasTrailingAnchor && !line.includes('(inferred)')) {
      errors.push(`${codes.missing} ${label} claim lacks evidence or an inferred marker`)
    }
    for (const anchor of anchors) {
      const candidate = evidencePath(anchor).trim()
      const resolvedRoot = resolve(root)
      const resolvedCandidate = resolve(root, candidate)
      const resolvesInsideWorkspace = resolvedCandidate.startsWith(`${resolvedRoot}${sep}`)
      if (
        candidate === '' ||
        candidate === '.' ||
        candidate.startsWith('/') ||
        candidate.split('/').includes('..') ||
        resolvedCandidate === resolvedRoot ||
        !resolvesInsideWorkspace ||
        !existsSync(resolvedCandidate)
      ) {
        errors.push(`${codes.unresolved} ${label} evidence does not resolve: ${anchor}`)
      }
    }
  }
  return errors
}

export const snapshotValidation = (
  facts: DistillFacts,
  domains: DomainManifest,
  manifest: SnapshotManifest,
  workspaceRoot?: string
): SnapshotValidationReport => {
  const root = workspaceRoot ?? process.cwd()
  const errors: string[] = []
  const pending: string[] = []
  const pendingFlows: string[] = []
  if (manifest?.schema !== 'urtext-distill-snapshot/v1') {
    errors.push('E1 persisted snapshot manifest is missing or has an invalid schema')
    return { errors, pending, pendingFlows, pendingCapabilities: [] }
  }
  if (manifest.workspaceHead !== facts.workspaceHead) errors.push('E2 persisted snapshot manifest is stale')

  const recomputed = new Map(computeManifest(facts, domains, root).domains.map((domain) => [domain.id, domain]))
  for (const domain of manifest.domains) {
    const path = snapshotPath(root, domain.id)
    let content: string
    try {
      content = readFileSync(path, 'utf8')
    } catch {
      errors.push(`E3 ${domain.id} has no snapshot.md`)
      continue
    }
    const fileset = headerValue(content, 'Fileset')
    const currentHash = recomputed.get(domain.id)?.filesetHash ?? filesetHash(root, [...domain.sourceFiles, ...domain.testFiles, ...domain.contractFiles])
    if (fileset !== currentHash) errors.push(`E4 ${domain.id} snapshot.md has a stale fileset`)

    const prose = proseBody(content)
    if (prose === PENDING_PROSE) pending.push(domain.id)
    else if (prose !== null) {
      if (headerValue(content, 'Prose fileset') !== fileset) errors.push(`E5 ${domain.id} prose is stale`)
      errors.push(...proseEvidenceErrors(domain.id, prose, root, { missing: 'E6', unresolved: 'E7' }))
    }
  }

  const declarations = parseFlows(root)
  for (const error of declarations.errors) errors.push(`E9 ${error}`)
  const domainIds = new Set(domains.domains.map((domain) => domain.id))
  const invalidDeclarationDomains = new Set<string>()
  for (const flow of declarations.flows) {
    if (!domainIds.has(flow.domain)) {
      errors.push(`E9 ${flow.id} names unknown domain ${flow.domain}`)
      invalidDeclarationDomains.add(flow.domain)
    }
  }

  const expectedDirectories = new Set(manifest.domains.map((domain) => encodeURIComponent(domain.id)))
  const outputRoot = join(root, SNAPSHOT_ROOT)
  try {
    for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
      const expected =
        entry.name === 'manifest.json' ||
        entry.name === 'capabilities' ||
        (entry.isDirectory() && expectedDirectories.has(entry.name))
      let decodedName: string | null = null
      try {
        decodedName = decodeURIComponent(entry.name)
      } catch {
        // Invalid URI encoding cannot match a declaration domain.
      }
      if (!expected && (decodedName === null || !invalidDeclarationDomains.has(decodedName))) {
        errors.push(`E8 stray snapshot entry: ${entry.name}`)
      }
    }
  } catch {
    // E1 is owned by the caller's persisted-manifest read; missing docs produce E3.
  }

  for (const declaration of declarations.flows) {
    const evidence = classifyFlowEvidence(root, declaration)
    if (evidence.kind === 'pending') pendingFlows.push(declaration.id)
    else if (evidence.kind === 'E12') errors.push(`E12 ${declaration.id} flow evidence is corrupt`)
    else if (evidence.record.head !== facts.workspaceHead) errors.push(`E10 ${declaration.id} flow evidence is stale`)
    else if (evidence.kind === 'E13') errors.push(`E13 ${declaration.id} flow evidence is corrupt`)
    else if (evidence.record.exitCode !== 0) errors.push(`E11 ${declaration.id} flow failed`)
  }
  const capabilities = capabilityValidation(manifest, root)
  errors.push(...capabilities.errors)
  return { errors, pending: pending.sort(), pendingFlows: pendingFlows.sort(), pendingCapabilities: capabilities.pending }
}
