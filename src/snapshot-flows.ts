/**
 * Golden flows — executable per-domain walkthrough scripts whose trace, cast
 * recording, and captured artifacts are observed evidence for the product
 * snapshot.
 *
 * Frozen surface: see .dispatch/FLOWS-CONTRACT.md (+A2) and
 * .dispatch/DEMO-CONTRACT.md. Execution is explicit (runFlows); parsing and
 * status derivation are deterministic projections of committed declarations
 * plus recorded evidence. A flow failing at the current HEAD is a decidable
 * "this flow changed" signal (FR007). Recording is effectful evidence; the
 * human demo page is a pure projection rendered by snapshot() (FR009).
 */

import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { Readable } from 'node:stream'

export interface FlowDeclaration {
  id: string
  title: string
  domain: string
  /** Command ref, still %20-encoded (existing cmd-oracle convention). */
  cmdRef: string
  timeoutSeconds: number
}

export interface FlowParseResult {
  flows: FlowDeclaration[]
  errors: string[]
}

/** Path relative to the flow's artifacts/ directory. */
export interface FlowArtifact {
  path: string
  sha256: string
}

export interface FlowRunRecord {
  schema: 'urtext-snapshot-flow-run/v1'
  id: string
  head: string | null
  exitCode: number
  traceSha256: string
  /** sha256 of the exact demo.cast bytes (asciicast v2 recording). */
  castSha256: string
  artifacts: FlowArtifact[]
}

export type FlowStatusKind = 'pass' | 'failed' | 'stale' | 'pending' | 'corrupt'

export interface FlowStatus {
  declaration: FlowDeclaration
  kind: FlowStatusKind
  head: string | null
  artifacts: FlowArtifact[]
}

const FLOW_SCHEMA = 'urtext-snapshot-flow-run/v1'
const SNAPSHOT_ROOT = '.urtext/distill/snapshot'
/** asciicast v2 header — no absolute timestamp field (wall-clock discipline). */
const CAST_HEADER = '{"version": 2, "width": 80, "height": 24}'
const toPosix = (path: string): string => path.split(sep).join('/')
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

const evidenceDirectory = (root: string, flow: FlowDeclaration): string =>
  join(root, SNAPSHOT_ROOT, encodeURIComponent(flow.domain), 'flows', flow.id)

const artifactFiles = (directory: string, current = ''): string[] => {
  let entries
  try {
    entries = readdirSync(join(directory, current), { withFileTypes: true })
  } catch {
    return []
  }
  const paths: string[] = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = current === '' ? entry.name : join(current, entry.name)
    if (entry.isDirectory()) paths.push(...artifactFiles(directory, path))
    else if (entry.isFile()) paths.push(toPosix(path))
  }
  return paths.sort()
}

const artifactsOnDisk = (directory: string): FlowArtifact[] =>
  artifactFiles(directory).map((path) => ({
    path,
    sha256: sha256(readFileSync(join(directory, path))),
  }))

const isArtifact = (value: unknown): value is FlowArtifact => {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return typeof item.path === 'string' && typeof item.sha256 === 'string'
}

const readRecord = (path: string, id: string): FlowRunRecord | null => {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (
      value.schema !== FLOW_SCHEMA ||
      value.id !== id ||
      (value.head !== null && typeof value.head !== 'string') ||
      typeof value.exitCode !== 'number' ||
      !Number.isInteger(value.exitCode) ||
      typeof value.traceSha256 !== 'string' ||
      typeof value.castSha256 !== 'string' ||
      !Array.isArray(value.artifacts) ||
      !value.artifacts.every(isArtifact)
    ) return null
    return value as unknown as FlowRunRecord
  } catch {
    return null
  }
}

export type FlowEvidenceClassification =
  | { kind: 'pending' }
  | { kind: 'E12' }
  | { kind: 'E13'; record: FlowRunRecord }
  | { kind: 'valid'; record: FlowRunRecord }

/** One source of truth for structural (E12) and content-integrity (E13) corruption. */
export const classifyFlowEvidence = (
  workspaceRoot: string,
  declaration: FlowDeclaration
): FlowEvidenceClassification => {
  const directory = evidenceDirectory(workspaceRoot, declaration)
  const metaPath = join(directory, 'meta.json')
  try {
    if (!statSync(metaPath).isFile()) return { kind: 'pending' }
  } catch {
    return { kind: 'pending' }
  }
  const record = readRecord(metaPath, declaration.id)
  if (record === null) return { kind: 'E12' }
  try {
    const trace = readFileSync(join(directory, 'trace.txt'))
    if (sha256(trace) !== record.traceSha256) return { kind: 'E13', record }
    const cast = readFileSync(join(directory, 'demo.cast'))
    if (sha256(cast) !== record.castSha256) return { kind: 'E13', record }
    const actual = artifactsOnDisk(join(directory, 'artifacts'))
    const expected = [...record.artifacts].sort((a, b) => a.path.localeCompare(b.path))
    const matches = actual.length === expected.length && actual.every(
      (artifact, index) => artifact.path === expected[index]!.path && artifact.sha256 === expected[index]!.sha256
    )
    return matches ? { kind: 'valid', record } : { kind: 'E13', record }
  } catch {
    return { kind: 'E13', record }
  }
}

export const parseFlows = (workspaceRoot: string): FlowParseResult => {
  let content: string
  try {
    content = readFileSync(join(workspaceRoot, 'snapshot-flows.md'), 'utf8')
  } catch {
    return { flows: [], errors: [] }
  }

  const flows: FlowDeclaration[] = []
  const errors: string[] = []
  const ids = new Set<string>()
  for (const line of content.split(/\r?\n/)) {
    const declaration = /^(## (F\d+) )/.exec(line)
    if (declaration === null) continue
    const id = declaration[2]!
    if (ids.has(id)) {
      errors.push(`${id} duplicate flow id`)
      continue
    }
    ids.add(id)
    const match = /^## (F\d+) (.+?)\s+<!--\s+flow:cmd:([^\s]+)\s+domain:([^\s]+)(?:\s+timeout:(\d+))?\s+-->\s*$/.exec(line)
    if (match === null) {
      const missing = [
        !/flow:cmd:/.test(line) && 'missing cmd',
        !/\bdomain:/.test(line) && 'missing domain',
      ].filter((part): part is string => part !== false)
      errors.push(`${id} malformed flow declaration${missing.length > 0 ? ` (${missing.join(', ')})` : ''}`)
      continue
    }
    const cmdRef = match[3]!
    if (cmdRef.split('%20')[0] === '') {
      errors.push(`${id} malformed flow declaration (empty cmd)`)
      continue
    }
    const timeoutSeconds = match[5] === undefined ? 300 : Number(match[5])
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds <= 0) {
      errors.push(`${id} malformed flow declaration (invalid timeout)`)
      continue
    }
    flows.push({
      id,
      title: match[2]!,
      cmdRef,
      domain: match[4]!,
      timeoutSeconds,
    })
  }
  return { flows: flows.sort((a, b) => a.id.localeCompare(b.id)), errors }
}

/** One captured piece of output: the exact text and its elapsed-time stamp. */
interface CastCapture {
  /** Trace bytes === UTF-8 encoding of this text (single capture path). */
  text: string
  cast: string
  exitCode: number
}

/**
 * Real-timed capture of one flow. stdout and stderr are recorded as `"o"`
 * events in true arrival order; the trace is materialised from the very same
 * pieces, so `concat(event data) === trace.txt bytes` holds by construction.
 */
const captureFlow = (
  flow: FlowDeclaration,
  workspaceRoot: string,
  artifactsDirectory: string
): Promise<CastCapture> =>
  new Promise<CastCapture>((settle) => {
    const [command, ...args] = flow.cmdRef.split('%20')
    const startedAt = process.hrtime.bigint()
    const pieces: string[] = []
    const events: string[] = []
    let lastSeconds = 0

    const record = (text: string): void => {
      if (text.length === 0) return
      const elapsed = Number(process.hrtime.bigint() - startedAt) / 1e9
      lastSeconds = Math.max(lastSeconds, Number(elapsed.toFixed(6)))
      pieces.push(text)
      events.push(`[${lastSeconds}, "o", ${JSON.stringify(text)}]`)
    }

    /** Degradation messages land in BOTH trace and cast, as one final event. */
    const recordMessage = (message: string): void => {
      const joined = pieces.join('')
      record(`${joined.length > 0 && !joined.endsWith('\n') ? '\n' : ''}${message}`)
    }

    const finish = (exitCode: number): void =>
      settle({
        text: pieces.join(''),
        cast: `${[CAST_HEADER, ...events].join('\n')}\n`,
        exitCode,
      })

    let child
    try {
      child = spawn(command!, args, {
        cwd: workspaceRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Own process group: a timeout must also reap grandchildren, which
        // would otherwise hold the pipes open long past the deadline.
        detached: true,
        env: { ...process.env, URTEXT_FLOW_OUT: artifactsDirectory },
      })
    } catch (error) {
      // Per-flow degradation, never a process crash (A2/M1).
      recordMessage(error instanceof Error ? error.message : String(error))
      finish(127)
      return
    }

    const attach = (stream: Readable | null): void => {
      if (stream === null) return
      const decoder = new StringDecoder('utf8')
      stream.on('data', (chunk: Buffer) => record(decoder.write(chunk)))
      stream.on('end', () => record(decoder.end()))
      stream.on('error', () => record(decoder.end()))
    }
    attach(child.stdout)
    attach(child.stderr)

    let timedOut = false
    let spawnFailure: string | null = null
    /** Signal the whole group, falling back to the child when it has none. */
    const killTree = (signal: NodeJS.Signals): void => {
      const { pid } = child
      try {
        if (pid !== undefined) process.kill(-pid, signal)
        else child.kill(signal)
      } catch {
        try {
          child.kill(signal)
        } catch {
          // The process is already gone; `close` still settles the capture.
        }
      }
    }
    const escalate = setTimeout(() => killTree('SIGKILL'), (flow.timeoutSeconds + 5) * 1_000)
    const deadline = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
    }, flow.timeoutSeconds * 1_000)
    escalate.unref()
    deadline.unref()

    child.on('error', (error) => {
      spawnFailure = error.message
    })
    child.on('close', (code) => {
      clearTimeout(deadline)
      clearTimeout(escalate)
      if (timedOut) {
        recordMessage(`flow ${flow.id} timed out after ${flow.timeoutSeconds}s`)
        finish(124)
        return
      }
      if (spawnFailure !== null) {
        recordMessage(spawnFailure)
        finish(127)
        return
      }
      finish(code ?? 1)
    })
  })

export const runFlows = async (
  workspaceRoot: string,
  head: string | null,
  filter?: { domain?: string; flow?: string }
): Promise<FlowRunRecord[]> => {
  const declarations = parseFlows(workspaceRoot).flows.filter((flow) =>
    (filter?.domain === undefined || flow.domain === filter.domain) &&
    (filter?.flow === undefined || flow.id === filter.flow)
  )
  const records: FlowRunRecord[] = []
  for (const flow of declarations) {
    const directory = evidenceDirectory(workspaceRoot, flow)
    const artifactsDirectory = join(directory, 'artifacts')
    rmSync(artifactsDirectory, { force: true, recursive: true })
    mkdirSync(artifactsDirectory, { recursive: true })
    const capture = await captureFlow(flow, workspaceRoot, artifactsDirectory)
    const traceBytes = Buffer.from(capture.text)
    const castBytes = Buffer.from(capture.cast)
    writeFileSync(join(directory, 'trace.txt'), traceBytes)
    writeFileSync(join(directory, 'demo.cast'), castBytes)
    const record: FlowRunRecord = {
      schema: FLOW_SCHEMA,
      id: flow.id,
      head,
      exitCode: capture.exitCode,
      traceSha256: sha256(traceBytes),
      castSha256: sha256(castBytes),
      artifacts: artifactsOnDisk(artifactsDirectory),
    }
    writeFileSync(join(directory, 'meta.json'), `${JSON.stringify(record, null, 2)}\n`)
    records.push(record)
  }
  return records
}

export const flowStatuses = (workspaceRoot: string, head: string | null): FlowStatus[] =>
  parseFlows(workspaceRoot).flows.map((declaration) => {
    const evidence = classifyFlowEvidence(workspaceRoot, declaration)
    if (evidence.kind === 'pending') return { declaration, kind: 'pending', head: null, artifacts: [] }
    if (evidence.kind === 'E12') return { declaration, kind: 'corrupt', head: null, artifacts: [] }
    const { record } = evidence
    if (record.head !== head) return { declaration, kind: 'stale', head: record.head, artifacts: record.artifacts }
    if (evidence.kind === 'E13') return { declaration, kind: 'corrupt', head: record.head, artifacts: record.artifacts }
    return {
      declaration,
      kind: record.exitCode === 0 ? 'pass' : 'failed',
      head: record.head,
      artifacts: record.artifacts,
    }
  })
