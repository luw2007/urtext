/**
 * Sandboxes — ephemeral local Git worktrees pinned at a recorded SHA, used to
 * rerun declared `snapshot-flows.md` flows away from the working checkout.
 *
 * Frozen surface: see `.dispatch/SANDBOX-CONTRACT.md`. What a sandbox IS: a
 * detached `git worktree` at an immutable revision plus a manifest naming the
 * flows that may be replayed there. What it is NOT: a product environment. It
 * never starts an undeclared service, seeds data, touches a remote, or claims
 * to mirror production — isolation here is Git checkout isolation, nothing
 * more. Every service or data action a replay needs belongs to the flow script.
 *
 * Ownership discipline (the whole safety argument): this module only ever
 * removes a path it can *recompute* from `(workspaceRoot, id)`. A manifest is
 * data, not authority — a manifest whose `worktreePath` disagrees with the
 * canonical owned path is simply not ours, so it is never loaded and never
 * used to delete anything.
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { cluster, discover } from './distill.js'
import { snapshot } from './snapshot.js'
import { flowStatuses, parseFlows, runFlows, type FlowArtifact, type FlowStatusKind } from './snapshot-flows.js'

export interface SandboxManifest {
  schema: 'urtext-sandbox/v1'
  id: string
  workspaceRoot: string
  worktreePath: string
  head: string
  flows: string[]
}

export interface SandboxSummary {
  id: string
  head: string
  flows: string[]
  exists: boolean
}

export interface SandboxFlowView {
  id: string
  title: string
  domain: string
  status: FlowStatusKind
  demoPath: string | null
  artifacts: FlowArtifact[]
}

const SANDBOX_SCHEMA = 'urtext-sandbox/v1'
const MANIFEST_DIR = '.urtext/sandboxes'
const SNAPSHOT_ROOT = '.urtext/distill/snapshot'
/** `sbox-` + a lowercase UUID: a lifecycle identity, not a determinism claim. */
const ID_PATTERN = /^sbox-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEAD_PATTERN = /^[0-9a-f]{7,64}$/

/** Symlink-resolved absolute path, so every owned-path comparison uses one form. */
const canonical = (path: string): string => {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

/**
 * Worktrees live beside the repository, never inside it: a checkout nested in
 * the workspace would show up in the workspace's own scans and diffs.
 */
const ownedWorktreeRoot = (root: string): string =>
  join(dirname(root), '.urtext-sandboxes', createHash('sha256').update(root).digest('hex').slice(0, 16))

const ownedWorktreePath = (root: string, id: string): string => join(ownedWorktreeRoot(root), id)

const manifestPath = (root: string, id: string): string => join(root, MANIFEST_DIR, `${id}.json`)

const git = (args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } => {
  // argv form only: a SHA or path never reaches a shell.
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return {
    ok: result.error === undefined && result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

/**
 * A manifest is trusted only when it is internally well-formed AND names
 * exactly the path this workspace/id pair owns.
 */
const validateManifest = (value: unknown, root: string, id: string): SandboxManifest | null => {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (record.schema !== SANDBOX_SCHEMA) return null
  if (record.id !== id || !ID_PATTERN.test(id)) return null
  if (record.workspaceRoot !== root) return null
  if (record.worktreePath !== ownedWorktreePath(root, id)) return null
  if (typeof record.head !== 'string' || !HEAD_PATTERN.test(record.head)) return null
  if (!Array.isArray(record.flows) || !record.flows.every((flow) => typeof flow === 'string' && /^F\d+$/.test(flow))) {
    return null
  }
  return {
    schema: SANDBOX_SCHEMA,
    id,
    workspaceRoot: root,
    worktreePath: record.worktreePath,
    head: record.head,
    flows: [...(record.flows as string[])].sort((a, b) => a.localeCompare(b)),
  }
}

const readManifest = (root: string, id: string): SandboxManifest | null => {
  try {
    return validateManifest(JSON.parse(readFileSync(manifestPath(root, id), 'utf8')) as unknown, root, id)
  } catch {
    return null
  }
}

export const createSandbox = (workspaceRoot: string, head: string | null): SandboxManifest => {
  const root = canonical(workspaceRoot)
  // A sandbox is a claim about one immutable revision; without a revision
  // there is nothing to pin, so this is an error rather than a silent HEAD.
  if (head === null) throw new Error('sandbox create requires a git revision (no HEAD resolved)')
  const resolved = git(['rev-parse', '--verify', `${head}^{commit}`], root)
  if (!resolved.ok || !HEAD_PATTERN.test(resolved.stdout)) {
    throw new Error(`sandbox create: not a commit: ${head}`)
  }
  const pinned = resolved.stdout

  const parsed = parseFlows(root)
  if (parsed.errors.length > 0) {
    throw new Error(`sandbox create: flow declarations are invalid: ${parsed.errors.join('; ')}`)
  }
  const flows = parsed.flows.map((flow) => flow.id).sort((a, b) => a.localeCompare(b))

  const id = `sbox-${randomUUID().toLowerCase()}`
  const worktreePath = ownedWorktreePath(root, id)
  mkdirSync(ownedWorktreeRoot(root), { recursive: true })
  const added = git(['worktree', 'add', '--detach', worktreePath, pinned], root)
  if (!added.ok) {
    // No manifest may exist for a checkout that was never created; clean up
    // whatever Git left behind inside our own directory.
    rmSync(worktreePath, { recursive: true, force: true })
    git(['worktree', 'prune'], root)
    throw new Error(`sandbox create: git worktree add failed: ${added.stderr || added.stdout}`)
  }

  const manifest: SandboxManifest = {
    schema: SANDBOX_SCHEMA,
    id,
    workspaceRoot: root,
    worktreePath,
    head: pinned,
    flows,
  }
  mkdirSync(join(root, MANIFEST_DIR), { recursive: true })
  writeFileSync(manifestPath(root, id), `${JSON.stringify(manifest, null, 2)}\n`)
  // Create pins a revision and nothing else: no flow runs, no evidence.
  return manifest
}

export const listSandboxes = (workspaceRoot: string): SandboxSummary[] => {
  const root = canonical(workspaceRoot)
  let entries
  try {
    entries = readdirSync(join(root, MANIFEST_DIR), { withFileTypes: true })
  } catch {
    return []
  }
  const summaries: SandboxSummary[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const id = entry.name.slice(0, -'.json'.length)
    if (!ID_PATTERN.test(id)) continue
    // Malformed files are simply not sandboxes of ours: skipped, never deleted.
    const manifest = readManifest(root, id)
    if (manifest === null) continue
    summaries.push({
      id: manifest.id,
      head: manifest.head,
      flows: manifest.flows,
      exists: existsSync(manifest.worktreePath),
    })
  }
  return summaries.sort((a, b) => a.id.localeCompare(b.id))
}

export const loadSandbox = (workspaceRoot: string, id: string): SandboxManifest | null => {
  if (!ID_PATTERN.test(id)) return null
  return readManifest(canonical(workspaceRoot), id)
}

export const closeSandbox = (workspaceRoot: string, id: string): boolean => {
  const root = canonical(workspaceRoot)
  const manifest = loadSandbox(root, id)
  if (manifest === null) return false
  const { worktreePath } = manifest

  let present: boolean
  try {
    // lstat, not stat: a symlink standing where our worktree should be is not
    // our worktree, and `--force` on it would delete somebody else's tree.
    const stats = lstatSync(worktreePath)
    if (!stats.isDirectory()) return false
    present = true
  } catch {
    present = false
  }

  if (present) {
    const removed = git(['worktree', 'remove', '--force', worktreePath], root)
    // A worktree may be deleted out-of-band after lstat but before Git's
    // removal. Prune then accept only when the owned path is now absent.
    if (!removed.ok && existsSync(worktreePath)) return false
  }
  git(['worktree', 'prune'], root)
  if (existsSync(worktreePath)) return false
  rmSync(manifestPath(root, id), { force: true })
  return true
}

/** Workspace-relative, URL-safe demo path — never an absolute filesystem path. */
const demoPathFor = (worktreePath: string, domain: string, id: string): string | null => {
  const relative = `${SNAPSHOT_ROOT}/${encodeURIComponent(domain)}/flows/${id}/demo.html`
  try {
    return statSync(join(worktreePath, ...relative.split('/'))).isFile() ? relative : null
  } catch {
    return null
  }
}

export const sandboxFlows = (manifest: SandboxManifest): SandboxFlowView[] => {
  const declared = new Set(manifest.flows)
  return flowStatuses(manifest.worktreePath, manifest.head)
    .filter((status) => declared.has(status.declaration.id))
    .map((status) => ({
      id: status.declaration.id,
      title: status.declaration.title,
      domain: status.declaration.domain,
      status: status.kind,
      demoPath: demoPathFor(manifest.worktreePath, status.declaration.domain, status.declaration.id),
      artifacts: status.artifacts,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

export const runSandboxFlows = async (
  manifest: SandboxManifest,
  filter?: { flow?: string }
): Promise<SandboxFlowView[]> => {
  // Only ids recorded at create time are runnable. An unknown filter runs
  // nothing at all — it never degrades into "run everything".
  const requested = filter?.flow === undefined ? manifest.flows : manifest.flows.filter((id) => id === filter.flow)
  const worktree = manifest.worktreePath
  for (const id of requested) {
    await runFlows(worktree, manifest.head, { flow: id })
  }
  if (requested.length > 0) {
    // Demos are a pure projection of recorded evidence, so reproject after the
    // runs; otherwise the page would show the previous recording.
    const facts = discover(worktree)
    snapshot(facts, cluster(facts, worktree), worktree)
  }
  return sandboxFlows(manifest)
}
