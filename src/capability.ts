/**
 * Product capability projection — cross-domain product-capability documents
 * that describe a capability by citing the domains it draws on, rather than
 * following the directory-shaped domain boundary a single domain document is
 * stuck with (FR012).
 *
 * A capability's freshness is derived FROM its own written prose, never from
 * a separately declared membership list: the core parses every
 * `[evidence: <path>]` anchor already present in the prose block, maps each
 * cited path to its owning domain via the current domain manifest, and
 * hashes exactly that derived domain set's current fileset hashes. A domain
 * nobody cites can change freely without ever staling a capability that
 * doesn't mention it; a domain the prose does cite changing, or a citation
 * being added or removed, changes the expected hash. The deterministic core
 * never synthesizes capability prose — only its skeleton and freshness
 * verdict (FR005).
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  PENDING_PROSE,
  PROSE_END,
  PROSE_START,
  evidencePath,
  preservedProse,
  proseBody,
  proseEvidenceErrors,
  type PreservedProse,
  type SnapshotManifest,
} from './snapshot.js'

export interface CapabilityDeclaration {
  id: string
  title: string
}

export interface CapabilityParseResult {
  capabilities: CapabilityDeclaration[]
  errors: string[]
}

const CAPABILITY_MAP_FILE = 'capability-map.md'
export const CAPABILITIES_ROOT = '.urtext/distill/snapshot/capabilities'

/**
 * Parse `capability-map.md` at the workspace root. Mirrors the golden-flow
 * declaration format: a single-line `## CAP<n> <title> <!-- capability -->`
 * heading is a well-formed declaration; free prose and any other heading are
 * ignored. A missing file parses as zero capabilities and zero errors.
 */
export const parseCapabilities = (workspaceRoot: string): CapabilityParseResult => {
  let content: string
  try {
    content = readFileSync(join(workspaceRoot, CAPABILITY_MAP_FILE), 'utf8')
  } catch {
    return { capabilities: [], errors: [] }
  }

  const capabilities: CapabilityDeclaration[] = []
  const errors: string[] = []
  const ids = new Set<string>()
  for (const line of content.split(/\r?\n/)) {
    const heading = /^(## (CAP\d+) )/.exec(line)
    if (heading === null) continue
    const id = heading[2]!
    if (ids.has(id)) {
      errors.push(`${id} duplicate capability id`)
      continue
    }
    ids.add(id)
    const match = /^## (CAP\d+) (.+?)\s+<!--\s+capability\s+-->\s*$/.exec(line)
    if (match === null) {
      errors.push(`${id} malformed capability declaration (missing capability marker)`)
      continue
    }
    capabilities.push({ id, title: match[2]! })
  }
  return { capabilities: capabilities.sort((a, b) => a.id.localeCompare(b.id)), errors }
}

const capabilityPath = (root: string, id: string): string => join(root, CAPABILITIES_ROOT, encodeURIComponent(id), 'capability.md')

/** path -> owning domain id, for every source/test/contract file in the manifest. */
const domainFileIndex = (manifest: SnapshotManifest): Map<string, string> => {
  const index = new Map<string, string>()
  for (const domain of manifest.domains) {
    for (const path of [...domain.sourceFiles, ...domain.testFiles, ...domain.contractFiles]) index.set(path, domain.id)
  }
  return index
}

/** Every domain id that at least one evidence anchor in `prose` resolves into, sorted. */
export const citedDomains = (prose: string, index: Map<string, string>): string[] => {
  const domains = new Set<string>()
  for (const match of prose.matchAll(/\[evidence:\s*([^\]]*)\]/g)) {
    const domain = index.get(evidencePath(match[1]!.trim()).trim())
    if (domain !== undefined) domains.add(domain)
  }
  return [...domains].sort()
}

/** Hash of exactly the given domains' current fileset hashes — the expected `Prose fileset`. */
export const capabilityFileset = (manifest: SnapshotManifest, domainIds: string[]): string => {
  const byId = new Map(manifest.domains.map((domain) => [domain.id, domain.filesetHash] as const))
  const hash = createHash('sha256')
  for (const id of domainIds) hash.update(`${id}\n${byId.get(id) ?? 'missing'}\n`)
  return hash.digest('hex')
}

export interface CapabilityProjection {
  declaration: CapabilityDeclaration
  workspaceHead: string | null
  preservedProse: PreservedProse | null
}

/** Pure projection: same input in, byte-identical document out (mirrors renderSnapshot). */
export const renderCapability = (projection: CapabilityProjection): string => {
  const { declaration, workspaceHead, preservedProse: preserved } = projection
  const skeleton = [
    `# Product capability — ${declaration.id} ${declaration.title}`,
    '',
    '**Schema**: urtext-distill-capability/v1',
    `**HEAD**: ${workspaceHead ?? 'unknown'}`,
    preserved?.proseFileset ?? '**Prose fileset**: pending',
    '',
    '> Describes what this product capability actually does across the domains it',
    '> draws on, as observed at the HEAD above. Never a statement of intent. Cite',
    '> evidence from whichever domains this capability actually spans — freshness',
    '> is derived from exactly what you cite, not from a fixed domain list.',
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
 * Generate/preserve one `capability.md` per currently declared capability,
 * and prune any capability directory whose id is no longer declared. Never
 * touches a path outside `.urtext/distill/snapshot/capabilities/`.
 */
export const projectCapabilities = (root: string, manifest: SnapshotManifest): void => {
  const declarations = parseCapabilities(root).capabilities
  const outputRoot = join(root, CAPABILITIES_ROOT)
  mkdirSync(outputRoot, { recursive: true })

  const expected = new Set(declarations.map((declaration) => encodeURIComponent(declaration.id)))
  for (const entry of readdirSync(outputRoot, { withFileTypes: true })) {
    if (!(entry.isDirectory() && expected.has(entry.name))) rmSync(join(outputRoot, entry.name), { recursive: true, force: true })
  }

  for (const declaration of declarations) {
    const path = capabilityPath(root, declaration.id)
    let preserved: PreservedProse | null = null
    try {
      preserved = preservedProse(readFileSync(path, 'utf8'))
    } catch {
      // A missing document receives the pending prose placeholder.
    }
    mkdirSync(join(outputRoot, encodeURIComponent(declaration.id)), { recursive: true })
    writeFileSync(path, renderCapability({ declaration, workspaceHead: manifest.workspaceHead, preservedProse: preserved }))
  }
}

/**
 * Validate every declared capability: parse errors (E14), missing document
 * (E15), evidence discipline (E16/E17), stale freshness derived from cited
 * domains (E18), and a `capabilities/` entry naming no current declaration
 * (E19). A still-pending capability is reported as pending, not an error.
 */
export const capabilityValidation = (
  manifest: SnapshotManifest,
  root: string
): { errors: string[]; pending: string[] } => {
  const errors: string[] = []
  const pending: string[] = []
  const { capabilities, errors: parseErrors } = parseCapabilities(root)
  for (const error of parseErrors) errors.push(`E14 ${error}`)

  const index = domainFileIndex(manifest)
  for (const declaration of capabilities) {
    let content: string
    try {
      content = readFileSync(capabilityPath(root, declaration.id), 'utf8')
    } catch {
      errors.push(`E15 ${declaration.id} has no capability.md`)
      continue
    }
    const prose = proseBody(content)
    if (prose === PENDING_PROSE) {
      pending.push(declaration.id)
      continue
    }
    if (prose === null) continue
    errors.push(...proseEvidenceErrors(declaration.id, prose, root, { missing: 'E16', unresolved: 'E17' }))
    const expectedFileset = `**Prose fileset**: ${capabilityFileset(manifest, citedDomains(prose, index))}`
    const stamped = content.match(/^\*\*Prose fileset\*\*:.*$/m)?.[0] ?? null
    if (stamped !== expectedFileset) errors.push(`E18 ${declaration.id} prose is stale — set ${expectedFileset}`)
  }

  const expectedDirectories = new Set(capabilities.map((declaration) => encodeURIComponent(declaration.id)))
  try {
    for (const entry of readdirSync(join(root, CAPABILITIES_ROOT), { withFileTypes: true })) {
      if (entry.isDirectory() && !expectedDirectories.has(entry.name)) errors.push(`E19 stray capability entry: ${entry.name}`)
    }
  } catch {
    // No capabilities/ directory yet is not an error — nothing declared, or generation hasn't run.
  }

  return { errors, pending: pending.sort() }
}
