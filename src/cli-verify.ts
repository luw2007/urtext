import { readFileSync } from 'node:fs'

import type { Database } from 'better-sqlite3'

import { AUDIT_PROTOCOL, coverage as auditCoverage, exportRequest, importVerdicts, type AuditVerdictInput } from './audit.js'
import { runAuditAgent, type AuditorId } from './audit-runner.js'
import { classifyUnmapped } from './contract-classify.js'
import { loadContracts } from './contract-parser.js'
import { detectUnmapped } from './dwarf.js'
import { scanWorkspace } from './scanner.js'
import { verifyWorkspace } from './verifier.js'

/** `<spec-path>#C<n>` → parts, or null. */
export const parseClauseTarget = (target: string | undefined): { specPath: string; clauseId: string } | null => {
  const hash = target?.lastIndexOf('#') ?? -1
  if (!target || hash <= 0) return null
  const specPath = target.slice(0, hash)
  const clauseId = target.slice(hash + 1)
  return /^C\d+$/.test(clauseId) ? { specPath, clauseId } : null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/** Validate a parsed audit file into verdict inputs without trusting its shape. */
const normalizeVerdicts = (parsed: unknown): AuditVerdictInput[] | null => {
  if (!isRecord(parsed) || !Array.isArray(parsed.verdicts)) return null
  // A wrong protocol, or a file with nothing in it, must not read as a
  // successful import of zero verdicts. Absent protocol is tolerated — the
  // envelope predates the field being stated in AUDIT_INSTRUCTION.
  if (parsed.protocol !== undefined && parsed.protocol !== AUDIT_PROTOCOL) return null
  if (parsed.verdicts.length === 0) return null
  const verdicts: AuditVerdictInput[] = []
  for (const item of parsed.verdicts) {
    if (!isRecord(item)) return null
    const { evidenceId, auditor, verdict, note } = item
    if (typeof evidenceId !== 'number' || !Number.isInteger(evidenceId)) return null
    if (typeof auditor !== 'string' || auditor.length === 0) return null
    if (verdict !== 'agree' && verdict !== 'disagree') return null
    if (note !== undefined && typeof note !== 'string') return null
    verdicts.push({ evidenceId, auditor, verdict, ...(note !== undefined ? { note } : {}) })
  }
  return verdicts
}

const parseAuditor = (value: string | undefined): AuditorId | null => {
  if (value === 'claude' || value === 'codex' || value === 'traex' || value === 'omp') return value
  return null
}

export const runAuditCommand = (argv: string[], db: Database, workspaceRoot: string): number => {
  const mode = argv[1]
  scanWorkspace(db, workspaceRoot)
  if (mode === '--export') {
    console.log(JSON.stringify(exportRequest(db), null, 2))
    return 0
  }
  if (mode === '--import') {
    const file = argv[2]
    if (!file) {
      console.error('Usage: urtext audit --import <file>')
      return 1
    }
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      console.error(`[unreadable_audit_file] Cannot read ${file}.`)
      return 1
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      console.error(
        `[malformed_audit_file] ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
      )
      return 1
    }
    const verdicts = normalizeVerdicts(parsed)
    if (verdicts === null) {
      console.error(
        `[invalid_audit_file] Expected {protocol:"${AUDIT_PROTOCOL}",verdicts:[{evidenceId,auditor,verdict,note?}]} with at least one verdict.`
      )
      return 1
    }
    const outcome = importVerdicts(db, verdicts, Date.now())
    if (outcome.kind === 'rejected') {
      console.error(`[${outcome.code}] ${outcome.message}`)
      return 1
    }
    const report = auditCoverage(db)
    const cov = report.coverage === null ? 'n/a' : `${Math.round(report.coverage * 100)}%`
    console.log(
      `imported ${outcome.count} verdict(s) — coverage ${cov} (${report.counts.agree} agree, ${report.counts.disagree} disagree, ${report.counts.unaudited} unaudited)`
    )
    return report.counts.disagree > 0 ? 1 : 0
  }
  if (mode === '--run') {
    const id = parseAuditor(argv[2])
    const modelFlag = argv.indexOf('--model')
    const profileFlag = argv.indexOf('--profile')
    const model = modelFlag >= 0 ? argv[modelFlag + 1] : undefined
    const profile = profileFlag >= 0 ? argv[profileFlag + 1] : undefined
    if (id !== null && id === 'claude' && profile !== undefined) {
      // Say which auditor refused rather than reprinting a usage line that
      // shows [--profile] unconditionally.
      console.error('[unsupported_flag] `--profile` is not accepted by the claude auditor.')
      return 2
    }
    if (!id || (modelFlag >= 0 && !model) || (profileFlag >= 0 && !profile)) {
      console.error('Usage: urtext audit --run <claude|codex|traex|omp> [--model <model>] [--profile <profile>]')
      return 2
    }
    const result = runAuditAgent(exportRequest(db), { id, ...(model ? { model } : {}), ...(profile ? { profile } : {}) })
    if (result.kind === 'rejected') {
      console.error(`[audit_runner] ${result.message}`)
      return 2
    }
    if (result.verdicts === undefined || result.verdicts.length === 0) {
      console.log('No decided, current evidence to audit.')
      return 0
    }
    const outcome = importVerdicts(db, result.verdicts, Date.now())
    if (outcome.kind === 'rejected') {
      console.error(`[${outcome.code}] ${outcome.message}`)
      return 2
    }
    const report = auditCoverage(db)
    const cov = report.coverage === null ? 'n/a' : `${Math.round(report.coverage * 100)}%`
    console.log(`imported ${outcome.count} verdict(s) — coverage ${cov} (${report.counts.agree} agree, ${report.counts.disagree} disagree, ${report.counts.unaudited} unaudited)`)
    console.error(`D3 remains operator responsibility: selected auditor ${id}${model ? `:${model}` : ''}${profile ? `@${profile}` : ''}; ensure it differs from the implementation preset.`)
    return report.counts.disagree > 0 ? 1 : 0
  }
  console.error('Usage: urtext audit --export | --import <file> | --run <claude|codex|traex|omp> [--model <model>] [--profile <profile>]')
  return 1
}

export const runIndexCheckVerify = (
  command: string,
  argv: string[],
  db: Database,
  workspaceRoot: string
): number => {
  const report = scanWorkspace(db, workspaceRoot)
  const jsonMode = command === 'check' && argv.includes('--json')
  if (report.units.length === 0) {
    if (jsonMode) {
      console.log(
        JSON.stringify(
          { schema: 'urtext.check/1', failures: 0, building: [], linkErrors: [], decisionErrors: [], decisionWarnings: [], contractErrors: [], stale: report.stale, clauselessUnits: [], unmapped: [] },
          null,
          2
        )
      )
      return 0
    }
    console.log('No feature units found under specs/.')
    return 0
  }

  const contractLoad = loadContracts(workspaceRoot)
  // Workspace-level passes (link, decisions, contracts) report per file but
  // run outside the revision loop. Count them up front so a file that owns
  // errors is never ticked and then crossed out four lines later.
  const workspaceErrors = new Map<string, number>()
  const owningPaths = [
    ...report.linkErrors.map((error) => error.specPath),
    ...report.decisionErrors.map((error) => error.specPath),
    ...contractLoad.errors.map((error) => error.contractPath),
  ]
  for (const path of owningPaths) {
    workspaceErrors.set(path, (workspaceErrors.get(path) ?? 0) + 1)
  }
  const errorSuffix = (specPath: string): string => {
    const count = workspaceErrors.get(specPath) ?? 0
    // "after the file list", not "below": a building file already prints its
    // own parse errors immediately below this line, and a count that seemed
    // to describe those would contradict them.
    return count === 0 ? '' : ` — ${count} more error(s) after the file list`
  }
  const cleanMarker = (specPath: string, marker: string): string =>
    workspaceErrors.has(specPath) ? '✗' : marker

  let buildingCount = 0
  const building: {
    specPath: string
    revision: number
    errors: { line: number; code: string; message: string }[]
  }[] = []
  for (const { specPath, outcome } of report.outcomes) {
    if (outcome.kind === 'unchanged') {
      if (outcome.status === 'building') {
        // Fail-closed: an unchanged file whose latest revision never became
        // ready is still a validation failure (scanner re-parses, so the
        // original errors are reported on every check/verify).
        buildingCount++
        const errors = (outcome.errors ?? []).map((error) => ({
          line: error.line + 1,
          code: error.code,
          message: error.message,
        }))
        building.push({ specPath, revision: outcome.revision, errors })
        if (!jsonMode) {
          console.log(
            `  ✗ ${specPath} (rev ${outcome.revision}, building, unchanged)${errorSuffix(specPath)}`
          )
          for (const error of errors) {
            console.log(`      line ${error.line}: [${error.code}] ${error.message}`)
          }
        }
      } else if (!jsonMode) {
        console.log(
          `  ${cleanMarker(specPath, '=')} ${specPath} (rev ${outcome.revision}, unchanged)${errorSuffix(specPath)}`
        )
      }
      continue
    }
    if (outcome.kind === 'tombstoned') {
      if (!jsonMode) console.log(`  - ${specPath} (rev ${outcome.revision}, tombstoned)`)
      continue
    }
    const marker = cleanMarker(specPath, outcome.status === 'ready' ? '✓' : '✗')
    if (!jsonMode) {
      console.log(
        `  ${marker} ${specPath} (rev ${outcome.revision}, ${outcome.status})${errorSuffix(specPath)}`
      )
    }
    if (outcome.status === 'building') {
      buildingCount++
      building.push({
        specPath,
        revision: outcome.revision,
        errors: outcome.errors.map((error) => ({
          line: error.line + 1,
          code: error.code,
          message: error.message,
        })),
      })
      if (!jsonMode) {
        for (const error of outcome.errors) {
          console.log(`      line ${error.line + 1}: [${error.code}] ${error.message}`)
        }
      }
    }
  }

  if (!jsonMode) {
    for (const error of report.linkErrors) {
      console.log(
        `  ✗ ${error.specPath} line ${error.line + 1}: [${error.code}] ${error.message}`
      )
    }
    for (const error of report.decisionErrors) {
      console.log(
        `  ✗ ${error.specPath} line ${error.line + 1}: [${error.code}] ${error.message}`
      )
    }
    for (const warning of report.decisionWarnings) {
      console.log(
        `  ~ ${warning.specPath} line ${warning.line + 1}: [${warning.code}] ${warning.message}`
      )
    }
    for (const error of contractLoad.errors) {
      console.log(
        `  ✗ ${error.contractPath} line ${error.line + 1}: [${error.code}] ${error.message}`
      )
    }
    if (report.stale.staleClauses.length > 0) {
      const list = report.stale.staleClauses
        .map((clause) => `${clause.specPath}#${clause.clauseId}`)
        .join(', ')
      console.log(
        `  ~ stale: ${list} (${report.stale.invalidatedEvidence} evidence row(s) invalidated)`
      )
    }
    if (report.clauselessUnits.length > 0) {
      console.log(
        `  ⚠ no executable clause: ${report.clauselessUnits.join(', ')} — requirements/prose are valid, but this feature has no executable lock (add a \`## C<n> … <!-- oracle:… req:FR<n> -->\` clause)`
      )
    }
  }

  let failures = buildingCount + report.linkErrors.length + report.decisionErrors.length + contractLoad.errors.length

  // check --diff: unmapped working-tree changes are a validation failure
  // (VISION P3 — source-of-truth flip is enforced, not prompt-disciplined).
  let unmappedHunks: { filePath: string; lineStart: number; lineEnd: number; matchedInterfaces: string[] }[] = []
  if (command === 'check' && argv.includes('--diff')) {
    const unmappedReport = detectUnmapped(db, workspaceRoot)
    if ('error' in unmappedReport) {
      if (jsonMode) {
        console.log(JSON.stringify({ schema: 'urtext.check/1', error: unmappedReport.error }, null, 2))
        return 1
      }
      console.error(`\n${unmappedReport.error}`)
      return 1
    }
    unmappedHunks = classifyUnmapped(
      unmappedReport.unmapped.map((hunk) => ({ ...hunk, file: hunk.filePath })),
      contractLoad.contracts
    ).map(({ file: _file, ...hunk }) => hunk)
    if (!jsonMode) {
      for (const hunk of unmappedHunks) {
        const touches =
          hunk.matchedInterfaces.length > 0
            ? ` — touches ${hunk.matchedInterfaces.join(', ')}`
            : ''
        console.log(
          `  ⚠ unmapped ${hunk.filePath}:${hunk.lineStart}-${hunk.lineEnd}${touches} — map to a clause, ack, or write back to spec`
        )
      }
    }
    failures += unmappedHunks.length
  }

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schema: 'urtext.check/1',
          failures,
          building,
          linkErrors: report.linkErrors.map((error) => ({
            specPath: error.specPath,
            clauseId: error.clauseId,
            line: error.line + 1,
            code: error.code,
            message: error.message,
            ...(error.target !== undefined ? { target: error.target } : {}),
          })),
          decisionErrors: report.decisionErrors.map((error) => ({
            specPath: error.specPath,
            clauseId: error.clauseId,
            line: error.line + 1,
            code: error.code,
            message: error.message,
            ...(error.target !== undefined ? { target: error.target } : {}),
          })),
          decisionWarnings: report.decisionWarnings.map((warning) => ({
            specPath: warning.specPath,
            clauseId: warning.clauseId,
            line: warning.line + 1,
            code: warning.code,
            message: warning.message,
            target: warning.target,
            replacement: warning.replacement,
          })),
          contractErrors: contractLoad.errors.map((error) => ({
            contractPath: error.contractPath,
            line: error.line + 1,
            code: error.code,
            message: error.message,
          })),
          stale: report.stale,
          clauselessUnits: report.clauselessUnits,
          unmapped: unmappedHunks,
        },
        null,
        2
      )
    )
    return failures > 0 ? 1 : 0
  }

  if (command !== 'index' && failures > 0) {
    console.error(`\n${failures} validation failure(s).`)
    return 1
  }
  if (command !== 'verify') return 0

  // verify: run every clause oracle (or a single targeted clause) against
  // the latest ready revisions.
  const verifyTarget = argv[1]
  const only = parseClauseTarget(verifyTarget)
  if (verifyTarget !== undefined && !verifyTarget.startsWith('--') && !only) {
    console.error('Usage: urtext verify [<spec-path>#<clause-id>]')
    return 1
  }
  const verifyStartedAt = Date.now()
  const incremental = argv.includes('--incremental')
  const verifyReport = verifyWorkspace(db, workspaceRoot, only ?? undefined, { incremental })
  if (verifyReport.verdicts.length === 0) {
    if (only) {
      console.error(`\nNo ready clause matches ${only.specPath}#${only.clauseId}.`)
      return 1
    }
    console.log('\nNo clauses to verify.')
    return 0
  }
  console.log('')
  for (const verdict of verifyReport.verdicts) {
    const marker =
      verdict.verdict === 'pass' ? '✓' : verdict.verdict === 'pending' ? '?' : '✗'
    const risk = verdict.risk === 'high' ? ' [high]' : ''
    const seconds = (verdict.durationMs / 1000).toFixed(verdict.durationMs < 10_000 ? 1 : 0)
    const reused = verdict.source === 'reused' ? ', reused' : ''
    console.log(
      `  ${marker} ${verdict.clauseId} ${verdict.title}${risk} (${verdict.oracleKind}, ${verdict.verdict}, ${seconds}s${reused})`
    )
    if (verdict.verdict === 'fail') {
      for (const line of verdict.output.split('\n').slice(0, 6)) {
        console.log(`      ${line}`)
      }
    }
  }
  const { counts, passRate, manualShare } = verifyReport
  const rate = passRate === null ? 'n/a' : `${Math.round(passRate * 100)}%`
  const manual = manualShare === null ? 'n/a' : `${Math.round(manualShare * 100)}%`
  // Wall time is printed separately from per-clause durations: batched
  // oracles ran concurrently, so the per-clause column deliberately does
  // NOT sum to the elapsed time.
  const elapsed = ((Date.now() - verifyStartedAt) / 1000).toFixed(1)
  const reuse = verifyReport.reusedCount > 0 ? `, ${verifyReport.reusedCount} reused` : ''
  console.log(
    `\n${counts.pass} pass, ${counts.fail} fail, ${counts.pending} pending${reuse} — pass rate ${rate}, manual share ${manual} (${elapsed}s)`
  )
  if (manualShare !== null && manualShare > 0.5) {
    console.log('warning: manual oracle share exceeds 50% — the load-bearing assumption is failing (VISION P9)')
  }
  if (incremental && verifyReport.reuseDisabledReason !== undefined) {
    console.log(
      `warning: --incremental had no effect and this run recorded no reusable evidence — ${verifyReport.reuseDisabledReason}`
    )
  }
  return counts.fail > 0 ? 1 : 0
}
