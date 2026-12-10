import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, test, vi } from 'vitest'

import { flowStatuses, parseFlows, runFlows } from '../src/snapshot-flows.js'
import { runFlowsCli } from '../src/cli.js'
import { snapshot, snapshotValidation, type SnapshotManifest } from '../src/snapshot.js'

type Facts = Parameters<typeof snapshot>[0]
type Domains = Parameters<typeof snapshot>[1]

/** N1 adds `flows` to SnapshotDomain; cast defensively until that lands. */
type ManifestWithFlows = SnapshotManifest & {
  domains: Array<{
    id: string
    flows?: Array<{ id: string; status: string; head: string | null; artifacts: string[] }>
  }>
}
/** N1 adds `pendingFlows` to SnapshotValidationReport; cast defensively. */
type ReportWithPendingFlows = ReturnType<typeof snapshotValidation> & { pendingFlows?: string[] }

const tempDirs: string[] = []

const git = (root: string, args: string[]): string =>
  execFileSync('git', args, { cwd: root }).toString().trim()

const headOf = (root: string): string => git(root, ['rev-parse', 'HEAD'])

const sha256hex = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')

const mktmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'urtext-flows-'))
  tempDirs.push(dir)
  return dir
}

/**
 * Same fixture convention as tests/snapshot.test.ts: real git init, three TS
 * domains (alpha/beta/gamma). snapshot-flows.md is written per-test.
 */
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

const flowsDoc = (root: string, content: string): void => {
  writeFileSync(join(root, 'snapshot-flows.md'), content)
}

const flowDir = (root: string, domain: string, id: string): string =>
  join(root, '.urtext/distill/snapshot', encodeURIComponent(domain), 'flows', id)

const domainDoc = (root: string, id: string): string =>
  join(root, '.urtext/distill/snapshot', encodeURIComponent(id), 'snapshot.md')

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true })
})

describe('C008 flow declarations parse deterministically', () => {
  test('valid headings parse with defaults; malformed/duplicate/unknown-domain are E9', () => {
    const root = makeWorkspace()
    const head = headOf(root)

    // Valid: default timeout 300 and an explicit timeout both parse.
    flowsDoc(
      root,
      [
        '# Flows',
        '',
        '## F001 Quickstart check loop <!-- flow:cmd:sh%20scripts/flows/quickstart.sh domain:alpha -->',
        '',
        '## F002 Slow walker <!-- flow:cmd:sh%20scripts/flows/slow.sh domain:beta timeout:20 -->',
      ].join('\n')
    )
    const parsed = parseFlows(root)
    expect(parsed.errors).toEqual([])
    expect(parsed.flows.map((f) => f.id)).toEqual(['F001', 'F002'])
    expect(parsed.flows[0]).toMatchObject({
      id: 'F001',
      title: 'Quickstart check loop',
      domain: 'alpha',
      cmdRef: 'sh%20scripts/flows/quickstart.sh',
      timeoutSeconds: 300,
    })
    expect(parsed.flows[1]!.timeoutSeconds).toBe(20)

    // Missing file is valid (zero flows), not an error.
    rmSync(join(root, 'snapshot-flows.md'))
    expect(parseFlows(root)).toEqual({ flows: [], errors: [] })

    // Malformed anchors (missing cmd; missing domain) and duplicate ids.
    flowsDoc(
      root,
      [
        '## F001 no cmd <!-- domain:alpha -->',
        '## F002 no domain <!-- flow:cmd:sh%20x.sh -->',
        '## F001 duplicate id <!-- flow:cmd:sh%20x.sh domain:alpha -->',
      ].join('\n')
    )
    const bad = parseFlows(root)
    expect(bad.errors.length).toBeGreaterThanOrEqual(3)
    expect(bad.errors.some((e) => e.toLowerCase().includes('cmd'))).toBe(true)
    expect(bad.errors.some((e) => e.toLowerCase().includes('domain'))).toBe(true)
    expect(bad.errors.some((e) => e.toLowerCase().includes('duplicate') || e.includes('F001'))).toBe(true)
    // Parse errors surface as E9 through snapshotValidation.
    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)
    const report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E9'))).toBe(true)

    // Valid parse but a declaration naming a domain absent from the manifest → E9.
    flowsDoc(root, '## F003 ghost walk <!-- flow:cmd:sh%20x.sh domain:ghost -->')
    const ghost = parseFlows(root)
    expect(ghost.errors).toEqual([])
    expect(ghost.flows.map((f) => f.id)).toEqual(['F003'])
    const ghostReport = snapshotValidation(
      makeFacts(root, head),
      makeDomains(root, head),
      snapshot(makeFacts(root, head), makeDomains(root, head), root),
      root
    ) as ReportWithPendingFlows
    expect(ghostReport.errors.some((e) => e.includes('E9') && e.includes('F003'))).toBe(true)
  })

  test('A2/M1: empty argv0 cmdRef is a parse error and is never executed', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    flowsDoc(root, "## F009 Ghost cmd <!-- flow:cmd:%20x domain:alpha -->")

    const parsed = parseFlows(root)
    expect(parsed.errors.length).toBeGreaterThan(0)
    expect(parsed.errors.some((e) => e.includes('E9') || e.toLowerCase().includes('cmd'))).toBe(true)
    expect(parsed.flows.map((f) => f.id)).toEqual([])

    // Parse error surfaces as E9 through validation.
    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)
    const report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E9'))).toBe(true)

    // runFlows over the broken declaration executes nothing and never throws.
    // Works against both the sync and async surfaces (await is a no-op on values).
    await expect((async () => runFlows(root, head))()).resolves.toEqual([])
    expect(existsSync(flowDir(root, 'alpha', 'F009'))).toBe(false)
  })
})

describe('C009 flow runs record observed evidence at HEAD', () => {
  test('trace captures both streams verbatim; meta records schema/id/head/exit 0, sorted sha256 artifacts, and castSha256', async () => {
    const root = makeWorkspace()
    const head = headOf(root)

    flowsDoc(root, '## F001 Talker <!-- flow:cmd:sh%20fixture-flows/talk.sh domain:alpha -->')
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(
      join(root, 'fixture-flows/talk.sh'),
      [
        '#!/bin/sh',
        'echo "out-line-1"',
        'echo "err-line-1" >&2',
        'printf "artifact-bytes" > "$URTEXT_FLOW_OUT/notes.txt"',
        'printf "b" > "$URTEXT_FLOW_OUT/a-first.txt"',
        'exit 0',
      ].join('\n')
    )

    const records = await runFlows(root, head)
    expect(records.length).toBe(1)
    expect(records[0]!.id).toBe('F001')
    expect(records[0]!.exitCode).toBe(0)
    expect(records[0]!.head).toBe(head)

    const dir = flowDir(root, 'alpha', 'F001')
    const trace = readFileSync(join(dir, 'trace.txt'), 'utf8')
    expect(trace).toContain('out-line-1')
    expect(trace).toContain('err-line-1')

    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))
    // A2: trace is load-bearing evidence — meta carries sha256 of the exact
    // trace.txt bytes; hash the file read back from disk.
    const traceBytes = readFileSync(join(dir, 'trace.txt'))
    // C013: the cast is content-addressed the same way. Read castSha256 from
    // the parsed meta JSON (not typed record fields) so this typechecks
    // against either surface while N1 lands.
    const castBytes = readFileSync(join(dir, 'demo.cast'))
    expect(meta).toEqual({
      schema: 'urtext-snapshot-flow-run/v1',
      id: 'F001',
      head,
      exitCode: 0,
      traceSha256: sha256hex(traceBytes),
      castSha256: sha256hex(castBytes),
      artifacts: [
        { path: 'a-first.txt', sha256: sha256hex('b') },
        { path: 'notes.txt', sha256: sha256hex('artifact-bytes') },
      ],
    })

    // demo.cast is asciicast v2 with the exact frozen header, every event
    // shaped [number, "o", string] with non-decreasing times, and the byte
    // concatenation of all "o" data === trace.txt bytes (single capture path).
    const castText = castBytes.toString('utf8')
    const castLines = castText.split('\n').filter((l) => l !== '')
    expect(castLines[0]).toBe('{"version": 2, "width": 80, "height": 24}')
    let prevTime = -1
    const dataParts: string[] = []
    for (const line of castLines.slice(1)) {
      const event = JSON.parse(line) as [number, string, string]
      expect(typeof event[0]).toBe('number')
      expect(event[1]).toBe('o')
      expect(typeof event[2]).toBe('string')
      expect(event[0]).toBeGreaterThanOrEqual(prevTime)
      prevTime = event[0]
      dataParts.push(event[2])
    }
    expect(castText.endsWith('\n')).toBe(true)
    expect(Buffer.concat(dataParts.map((d) => Buffer.from(d, 'utf8'))).equals(traceBytes)).toBe(true)
    // Both streams land in the cast (fixture prints to stdout AND stderr).
    expect(castText).toContain('out-line-1')
    expect(castText).toContain('err-line-1')

    // meta.json style: 2-space JSON + trailing newline, no timestamps.
    expect(readFileSync(join(dir, 'meta.json'), 'utf8')).toBe(`${JSON.stringify(meta, null, 2)}\n`)

    // Re-run wipes prior artifacts/ contents (fresh dir per run).
    writeFileSync(join(dir, 'artifacts', 'stale-extra.txt'), 'should disappear')
    await runFlows(root, head)
    expect(existsSync(join(dir, 'artifacts', 'stale-extra.txt'))).toBe(false)

    // Unknown filter values run nothing.
    expect(await runFlows(root, head, { flow: 'F999' })).toEqual([])
    expect(await runFlows(root, head, { domain: 'ghost' })).toEqual([])
  })
})

describe('C010 stale, failed, and never-run flows are decidable', () => {
  test('wrong head → E10 + stale; exit 7 → E11 + failed; declared-but-never-run → pendingFlows', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(join(root, 'fixture-flows/ok.sh'), '#!/bin/sh\necho ok\nexit 0\n')
    writeFileSync(join(root, 'fixture-flows/bad.sh'), '#!/bin/sh\necho boom >&2\nexit 7\n')
    flowsDoc(
      root,
      [
        '## F001 Good walker <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:alpha -->',
        '## F002 Bad walker <!-- flow:cmd:sh%20fixture-flows/bad.sh domain:beta -->',
        '## F003 Never run <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:gamma -->',
      ].join('\n')
    )

    // Run only F001 and F002 — F003 must stay never-run for the pending check.
    await runFlows(root, head, { flow: 'F001' })
    await runFlows(root, head, { flow: 'F002' })

    // Fresh head: F001 pass, F002 failed (exit recorded), F003 pending.
    const statuses = flowStatuses(root, head)
    const byId = new Map(statuses.map((s) => [s.declaration.id, s]))
    expect(byId.get('F001')?.kind).toBe('pass')
    expect(byId.get('F002')?.kind).toBe('failed')
    expect(byId.get('F003')?.kind).toBe('pending')

    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)
    const fresh = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(fresh.errors.some((e) => e.includes('E11') && e.includes('F002'))).toBe(true)
    expect(fresh.errors.some((e) => e.includes('F003'))).toBe(false)
    expect((fresh.pendingFlows ?? []).includes('F003')).toBe(true)

    // Stale evidence: statuses evaluated at a different head → stale + E10.
    const otherHead = 'e'.repeat(40)
    const staleStatuses = flowStatuses(root, otherHead)
    const staleById = new Map(staleStatuses.map((s) => [s.declaration.id, s]))
    expect(staleById.get('F001')?.kind).toBe('stale')
    expect(staleById.get('F002')?.kind).toBe('stale')
    const staleFacts = makeFacts(root, otherHead)
    const staleManifest: SnapshotManifest = { ...manifest, workspaceHead: otherHead }
    const staleReport = snapshotValidation(
      staleFacts,
      { ...domains, workspaceHead: otherHead },
      staleManifest,
      root
    ) as ReportWithPendingFlows
    expect(staleReport.errors.some((e) => e.includes('E10') && e.includes('F001'))).toBe(true)
  })

  test('A2/M2: unknown-domain flow with recorded evidence dirs yields E9, not an extra E8 naming that domain', () => {
    const root = makeWorkspace()
    const head = headOf(root)
    flowsDoc(root, '## F004 Ghost walker <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:ghost -->')
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(join(root, 'fixture-flows/ok.sh'), '#!/bin/sh\necho ok\nexit 0\n')

    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)

    // Recorded evidence dirs for the unknown domain exist under the snapshot
    // root (a stray entry per E8 rules) alongside its E9 declaration error.
    const ghostDir = flowDir(root, 'ghost', 'F004')
    mkdirSync(join(ghostDir, 'artifacts'), { recursive: true })
    writeFileSync(
      join(ghostDir, 'meta.json'),
      JSON.stringify(
        { schema: 'urtext-snapshot-flow-run/v1', id: 'F004', head, exitCode: 0, traceSha256: '0'.repeat(64), artifacts: [] },
        null,
        2
      ) + '\n'
    )

    const report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E9') && e.includes('F004'))).toBe(true)
    // Dedup: the ghost domain is not double-reported as E8.
    expect(report.errors.some((e) => e.includes('E8') && e.toLowerCase().includes('ghost'))).toBe(false)
  })
})

describe('C011 snapshot() projects flow status without executing', () => {
  test('Golden-flows section renders pass@head7/pending/none-declared; manifest flows field; sentinel never written', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(join(root, 'fixture-flows/ok.sh'), '#!/bin/sh\necho ok\nprintf "e" > "$URTEXT_FLOW_OUT/e.txt"\nexit 0\n')
    // Sentinel script: if snapshot() ever executed flows, this file would appear.
    writeFileSync(join(root, 'fixture-flows/sentinel.sh'), '#!/bin/sh\n: > sentinel-ran.txt\nexit 0\n')
    flowsDoc(
      root,
      [
        '## F001 Quickstart check loop <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:alpha -->',
        '## F002 Snapshot self-run <!-- flow:cmd:sh%20fixture-flows/sentinel.sh domain:alpha -->',
      ].join('\n')
    )

    await runFlows(root, head, { flow: 'F001' })

    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root) as ManifestWithFlows

    // Recorded evidence survives snapshot() untouched (no execution, no wipe).
    expect(existsSync(join(flowDir(root, 'alpha', 'F001'), 'trace.txt'))).toBe(true)

    const alphaDoc = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    const section = alphaDoc.match(/## Golden flows\n\n([\s\S]*?)(\n\n|$)/)
    expect(section).not.toBeNull()
    const lines = section?.[1] ?? ''
    const head7 = head.slice(0, 7)
    expect(lines).toMatch(new RegExp(`^\\- F001 Quickstart check loop — pass@${head7} \\[trace: flows/F001/trace\\.txt\\] \\[artifacts: 1\\] \\[demo: flows/F001/demo\\.html\\]$`, 'm'))
    expect(lines).toMatch(/^- F002 Snapshot self-run — pending$/m)

    // Flowless domains render the bare marker.
    const betaDoc = readFileSync(domainDoc(root, 'beta'), 'utf8')
    expect(betaDoc).toMatch(/## Golden flows\n\n\- none declared/)

    // Manifest flows field: deterministic projection, sorted by id.
    const alphaFlows = manifest.domains.find((d) => d.id === 'alpha')?.flows
    expect(alphaFlows?.map((f) => f.id)).toEqual(['F001', 'F002'])
    expect(alphaFlows?.find((f) => f.id === 'F001')).toMatchObject({
      status: 'pass',
      head,
      artifacts: ['e.txt'],
    })
    expect(alphaFlows?.find((f) => f.id === 'F002')).toMatchObject({ status: 'pending', head: null })
    expect(manifest.domains.find((d) => d.id === 'beta')?.flows).toEqual([])

    // Deterministic: a second snapshot() run renders byte-identical docs and
    // still never executes the sentinel flow.
    const before = readFileSync(domainDoc(root, 'alpha'), 'utf8')
    snapshot(facts, domains, root)
    expect(readFileSync(domainDoc(root, 'alpha'), 'utf8')).toBe(before)
    expect(existsSync(join(root, 'sentinel-ran.txt'))).toBe(false)
  })
})

describe('C012 corrupt or tampered flow evidence is rejected', () => {
  test('garbage meta.json → E12/corrupt; tampered artifact bytes and unlisted extras → E13/corrupt', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(join(root, 'fixture-flows/ok.sh'), '#!/bin/sh\necho ok\nprintf "e" > "$URTEXT_FLOW_OUT/e.txt"\nexit 0\n')
    flowsDoc(root, '## F001 Quickstart check loop <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:alpha -->')
    await runFlows(root, head)

    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)
    const dir = flowDir(root, 'alpha', 'F001')
    const metaPath = join(dir, 'meta.json')

    // Truncated / garbage meta.json → E12, status corrupt.
    writeFileSync(metaPath, '{"schema": "urtext-snapshot-flow-run/v1", "id": "F00')
    let report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E12') && e.includes('F001'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // Wrong schema / id mismatch also count as corrupt (E12).
    writeFileSync(metaPath, JSON.stringify({ schema: 'other/v9', id: 'F001', head, exitCode: 0, artifacts: [] }, null, 2) + '\n')
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E12'))).toBe(true)

    // A2/B1 forgery PoC: hand-written meta with exit 0, current head, empty
    // artifacts, and NO trace.txt on disk must never count as pass.
    rmSync(join(dir, 'trace.txt'), { force: true })
    const forged: Record<string, unknown> = {
      schema: 'urtext-snapshot-flow-run/v1',
      id: 'F001',
      head,
      exitCode: 0,
      artifacts: [],
    }
    writeFileSync(metaPath, JSON.stringify(forged, null, 2) + '\n')
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => (e.includes('E13') || e.includes('E12')) && e.includes('F001'))).toBe(true)
    const forgedStatus = flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind
    expect(forgedStatus).toBe('corrupt')
    expect(forgedStatus).not.toBe('pass')

    // Restore via a real run, then tamper with the artifact bytes → E13, corrupt.
    await runFlows(root, head)
    writeFileSync(join(dir, 'artifacts', 'e.txt'), 'tampered')
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E13') && e.includes('F001'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // Restore bytes; add an unlisted extra file under artifacts/ → E13.
    await runFlows(root, head)
    writeFileSync(join(dir, 'artifacts', 'smuggled.txt'), 'not declared in meta')
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E13'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // A2: tampering trace.txt bytes after a real run (load-bearing trace)
    // → corrupt E13 even though meta.json itself is intact.
    await runFlows(root, head)
    writeFileSync(join(dir, 'trace.txt'), readFileSync(join(dir, 'trace.txt'), 'utf8') + 'sneaky edit')
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E13') && e.includes('F001'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // Fully restored evidence validates clean again.
    await runFlows(root, head)
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.filter((e) => e.includes('F001'))).toEqual([])
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('pass')
  })
})

describe('C013 cast evidence is content-addressed and load-bearing', () => {
  test('cast tamper/deletion → E13 corrupt; meta without castSha256 → E12 corrupt', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(join(root, 'fixture-flows/ok.sh'), '#!/bin/sh\necho ok\nprintf "e" > "$URTEXT_FLOW_OUT/e.txt"\nexit 0\n')
    flowsDoc(root, '## F001 Quickstart check loop <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:alpha -->')
    await runFlows(root, head)

    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)
    const dir = flowDir(root, 'alpha', 'F001')
    const castPath = join(dir, 'demo.cast')
    const metaPath = join(dir, 'meta.json')
    const okCast = readFileSync(castPath)
    const okMeta = readFileSync(metaPath, 'utf8')

    // Tamper one byte of demo.cast → corrupt + E13.
    const tampered = Buffer.from(okCast)
    tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 0x20
    writeFileSync(castPath, tampered)
    let report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E13') && e.includes('F001'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // Delete demo.cast → corrupt + E13.
    writeFileSync(castPath, okCast)
    rmSync(castPath, { force: true })
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E13') && e.includes('F001'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // Rewrite meta.json without castSha256 → corrupt + E12 (schema check).
    writeFileSync(castPath, okCast)
    const meta = JSON.parse(okMeta) as Record<string, unknown>
    delete meta.castSha256
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`)
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.some((e) => e.includes('E12') && e.includes('F001'))).toBe(true)
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('corrupt')

    // Restore → clean again.
    writeFileSync(metaPath, okMeta)
    report = snapshotValidation(facts, domains, manifest, root) as ReportWithPendingFlows
    expect(report.errors.filter((e) => e.includes('F001'))).toEqual([])
    expect(flowStatuses(root, head).find((s) => s.declaration.id === 'F001')?.kind).toBe('pass')
  })
})

describe('C014 demo.html is a deterministic projection without execution', () => {
  test('rendered for pass, absent for pending, byte-stable, deleted on corruption; sentinel proves no execution', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(
      join(root, 'fixture-flows/ok.sh'),
      '#!/bin/sh\necho "flow-output-line"\nprintf "e" > "$URTEXT_FLOW_OUT/e.txt"\nexit 0\n'
    )
    // Sentinel script: if snapshot() ever executed flows, this file would appear.
    writeFileSync(join(root, 'fixture-flows/sentinel.sh'), '#!/bin/sh\n: > sentinel-ran.txt\nexit 0\n')
    flowsDoc(
      root,
      [
        '## F001 Quickstart check loop <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:alpha -->',
        '## F002 Snapshot self-run <!-- flow:cmd:sh%20fixture-flows/sentinel.sh domain:alpha -->',
      ].join('\n')
    )

    await runFlows(root, head, { flow: 'F001' })

    const facts = makeFacts(root, head)
    const domains = makeDomains(root, head)
    const manifest = snapshot(facts, domains, root)
    const dir = flowDir(root, 'alpha', 'F001')
    const demoPath = join(dir, 'demo.html')

    // demo.html exists for the passing flow and carries the frozen greppables.
    expect(existsSync(demoPath)).toBe(true)
    const html = readFileSync(demoPath, 'utf8')
    expect(html).toContain('<script type="application/json" id="cast">')
    expect(html).toContain('data-head7')
    expect(html).toContain('<title>')
    expect(html).toContain('F001')
    expect(html).toContain('Quickstart check loop')
    expect(html).toContain('<pre id="screen">')
    // No-JS fallback renders the flow's output text.
    expect(html).toContain('flow-output-line')
    // The embedded cast is the exact recorded cast bytes.
    expect(html).toContain(readFileSync(join(dir, 'demo.cast'), 'utf8').trimEnd())

    // Pending flow → no demo.html.
    expect(existsSync(join(flowDir(root, 'alpha', 'F002'), 'demo.html'))).toBe(false)

    // Deterministic: a second snapshot() renders byte-identical demo.html and
    // still never executes the sentinel flow.
    snapshot(facts, domains, root)
    expect(readFileSync(demoPath, 'utf8')).toBe(html)
    expect(existsSync(join(root, 'sentinel-ran.txt'))).toBe(false)

    // Corrupt the cast, then snapshot() → demo.html deleted.
    const castBytes = readFileSync(join(dir, 'demo.cast'))
    const bad = Buffer.from(castBytes)
    bad[bad.length - 2] = bad[bad.length - 2]! ^ 0x20
    writeFileSync(join(dir, 'demo.cast'), bad)
    snapshot(facts, domains, root)
    expect(existsSync(demoPath)).toBe(false)
    expect(existsSync(join(root, 'sentinel-ran.txt'))).toBe(false)
  })

  test('A3: stale flow with tampered cast renders no demo (hash gate before projection)', async () => {
    const root = makeWorkspace()
    const head = headOf(root)
    mkdirSync(join(root, 'fixture-flows'))
    writeFileSync(join(root, 'fixture-flows/ok.sh'), '#!/bin/sh\necho legit-original-output\nexit 0\n')
    flowsDoc(root, '## F001 Legit flow <!-- flow:cmd:sh%20fixture-flows/ok.sh domain:alpha -->')

    await runFlows(root, head, { flow: 'F001' })
    const dir = flowDir(root, 'alpha', 'F001')

    // Advance history so the recorded evidence becomes stale, then forge the
    // cast in place without touching meta.json (P3-N4 M2 PoC).
    writeFileSync(join(root, 'src/alpha/main.ts'), 'export const main = () => 3\n')
    git(root, ['add', '.'])
    git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'advance'])
    const newHead = headOf(root)
    writeFileSync(
      join(dir, 'demo.cast'),
      '{"version": 2, "width": 80, "height": 24}\n[0.01, "o", "ATTACKER-INJECTED-STALE-DEMO-CONTENT"]\n'
    )

    const facts = makeFacts(root, newHead)
    const domains = makeDomains(root, newHead)
    snapshot(facts, domains, root)
    expect(existsSync(join(dir, 'demo.html'))).toBe(false)

    // Untampered stale evidence still carries its demo (status stale, bytes verified).
    await runFlows(root, newHead, { flow: 'F001' })
    snapshot(facts, domains, root)
    const html = readFileSync(join(dir, 'demo.html'), 'utf8')
    expect(html).toContain('legit-original-output')
    expect(html).not.toContain('ATTACKER-INJECTED')
  })
})

describe('`urtext distill snapshot flows run` reports what it did', () => {
  test('an empty run says so, and a filter matching nothing fails instead of passing silently', async () => {
    const root = makeWorkspace()
    const logs: string[] = []
    const errors: string[] = []
    vi.spyOn(console, 'log').mockImplementation((value) => logs.push(String(value)))
    vi.spyOn(console, 'error').mockImplementation((value) => errors.push(String(value)))
    const previous = process.cwd()
    try {
      process.chdir(root)
      // No declarations: nothing ran, and silence would read as "all passed".
      expect(await runFlowsCli([])).toBe(0)
      expect(logs).toEqual(['No snapshot flows declared — nothing to run.'])

      // A named flow that does not exist is a failed request, not an empty
      // success — the operator asked for something and did not get it.
      flowsDoc(root, '## F001 Declared <!-- flow:cmd:true domain:alpha -->')
      logs.length = 0
      expect(await runFlowsCli(['--flow', 'F404'])).toBe(1)
      expect(logs).toEqual([])
      expect(errors.at(-1)).toContain('No snapshot flow matches --flow F404')
    } finally {
      process.chdir(previous)
      vi.restoreAllMocks()
    }
  })
})
