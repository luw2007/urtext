#!/usr/bin/env node
/**
 * Urtext CLI — v0 surface:
 *
 *   urtext index          Scan specs/ and reconcile the clause registry.
 *   urtext check [--diff] [--json]
 *                         Index, then report errors; exit 1 when any file is `building`
 *                         or any cross-file ref is unknown. `--diff` additionally
 *                         fails on unmapped working-tree changes (VISION P3).
 *   urtext status [--json] [--wip-limit <n>]
 *                         One item-keyed queue: human lane vs agent lane.
 *   urtext brief <spec-path>#<clause-id> | <file>:<line>[-<end>]
 *                         Full adjudication context + freshness hash (P2).
 *   urtext impact <spec-path>#<clause-id> | <spec-path>#FR<n>
 *                         Clause impact, or FR defenders + reverse closure + tasks.
 *   urtext map <spec-path>#<clause-id> <file>:<start>-<end> [note…]
 *                         Record a diff-verified clause→code mapping (D4).
 *   urtext ack <file>:<start>-<end> <reason…>
 *                         Explicitly acknowledge an intentionally unmapped change.
 *   urtext blame <file>:<line>
 *                         Which clauses constrain this line.
 *   urtext audit --export | --import <file>
 *                         Cross-model meta-verification protocol (evidence coverage).
 *   urtext gate [--diff] [--json]  Risk-tier adjudication: which clauses auto-pass vs need a human.
 *   urtext sandbox create|list|close <id>|open <id>
 *                         Ephemeral local git worktree pinned at a recorded SHA, for
 *                         explicitly rerunning declared snapshot flows (P4).
 *   urtext --help | -h
 *
 * Registry lives at `.urtext/registry.sqlite` under the workspace root (cwd).
 * Git-native and serverless: no daemon, no workspace registration (VISION P8).
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import DatabaseConstructor from 'better-sqlite3'

import { buildBrief, renderBriefText } from './brief.js'
import { rejectUnknownFlags, runDistillCommand, runFlowsCli, runSandboxCli } from './cli-distill.js'
import { parseClauseTarget, runAuditCommand, runIndexCheckVerify } from './cli-verify.js'
import { listDecisions, recordDecision } from './decision.js'
import { distillUsage } from './distill.js'
import { classifyUnmapped } from './contract-classify.js'
import { loadContracts } from './contract-parser.js'
import { blame, detectUnmapped, recordAck, recordMapping } from './dwarf.js'
import { ConfigError } from './env.js'
import { adjudicate } from './gate.js'
import { impact, impactRequirement, isLiveClause } from './linker.js'
import { openRegistry } from './registry.js'
import { scanWorkspace } from './scanner.js'
import { buildStatus } from './status.js'
import { currentHead, recordReview, worktreeDirty } from './review.js'
import { briefHistory } from './review-ui.js'
import { startUiServer } from './ui-server.js'

export { runFlowsCli, runSandboxCli } from './cli-distill.js'

const USAGE = [
  'Usage:',
  '  urtext index     Scan specs/ and reconcile the clause registry.',
  '  urtext check [--diff] [--json]',
  '                   Index, then report errors; exit 1 on any building revision',
  '                   or unknown cross-file ref. --diff also fails on unmapped',
  '                   working-tree changes. --json emits the urtext.check/1 report',
  '                   instead of the text summary (same exit code).',
  '  urtext verify [<spec-path>#<clause-id>] [--incremental]',
  '                   Index + check, then run every clause oracle (or just one)',
  '                   and record evidence; exit 1 on any failing clause.',
  '                   --incremental reuses a passing test-oracle verdict only when',
  '                   nothing git-visible changed since it was recorded.',
  '  urtext status [--json] [--wip-limit <n>]',
  '                   One item-keyed queue: human lane (adjudications whose',
  '                   prerequisites are met, unmapped changes) + agent lane',
  '                   (remediable prerequisites). exit 1 when anything is pending.',
  '  urtext brief <spec-path>#<clause-id> | <file>:<line>[-<end>] [--json]',
  '                   Full adjudication context for a clause — text, mapped code,',
  '                   evidence, audit, impact — plus the brief-hash quoted back',
  '                   via `review`/`decide` --brief. Refuses building/link-broken',
  '                   revisions (no approvable hash, fail-closed).',
  '  urtext impact <spec-path>#<clause-id> | <spec-path>#FR<n>',
  '                   Clause target: list clauses and tasks affected if it changes.',
  '                   FR target: list direct defenders, their reverse closure,',
  '                   and tasks citing any affected clause.',
  '  urtext map <spec-path>#<clause-id> <file>:<start>-<end> [note…]',
  '                   Record a clause→code mapping, cross-verified against git diff.',
  '  urtext ack <file>:<start>-<end> <reason…>',
  '                   Acknowledge an intentionally unmapped change (reason required).',
  '  urtext blame <file>:<line>',
  '                   List the clauses constraining a code line.',
  '  urtext audit --export | --import <file>',
  '                   Meta-verification: export the evidence-coverage package for a',
  '                   different-preset auditor, or import its agree/disagree verdicts.',
  '  urtext gate [--diff] [--json]',
  '                   Risk-tier adjudication; --diff also counts unmapped changes.',
  '                   exit 1 when any clause needs a human.',
  '  urtext review <spec-path>#<clause-id> --approve|--reject [--brief <hash>] [note…]',
  '                   Record a human code review for a high-risk clause (unsafe lane).',
  '                   Approving requires a clean worktree and the current brief-hash.',
  '  urtext decide <spec-path>#<clause-id> --pass|--fail [--brief <hash>] [note…]',
  '                   Record a human decision for a manual-oracle clause (Decision ledger).',
  '                   Passing a risk:high manual clause requires the current brief-hash.',
  '  urtext audit --export | --import <file> | --run <claude|codex|traex|omp> [--model <model>] [--profile <profile>]',
  '                   Export/import meta-audits, or invoke a selected headless auditor.',
  '                   --run does not enforce D3 preset separation; the operator must do so.',
  '  urtext ui [--port <n>] [--no-open]',
  '                   Open a local review panel to adjudicate manual clauses by',
  '                   click; writes the Decision ledger. Ctrl-C to quit.',
  '  urtext decisions List the Decision ledger, newest first.',
  distillUsage(),
  '  urtext sandbox create | list | close <id> | open <id>',
  '                   Create an ephemeral local git worktree pinned at the current',
  '                   recorded HEAD and replay only declared snapshot flows in it.',
  '                   State: manifests under .urtext/sandboxes/, worktrees beside the',
  '                   repository under ../.urtext-sandboxes/; `close` removes only those.',
  '                   A sandbox is Git checkout isolation at a pinned revision — not a',
  '                   product environment: it starts no undeclared service, seeds no data,',
  '                   touches no remote, and never mirrors production. `open` serves a',
  '                   loopback page whose Run control executes declared flows only.',
  '',
  'The registry lives at .urtext/registry.sqlite under the current directory.',
].join('\n')

/** Reviewer identity for the audit trail: URTEXT_REVIEWER, else git user, else $USER. */
const reviewerName = (): string => {
  const fromEnv = process.env.URTEXT_REVIEWER
  if (fromEnv) return fromEnv
  const gitUser = spawnSync('git', ['config', 'user.name'], { encoding: 'utf8' })
  const name = gitUser.status === 0 ? gitUser.stdout.trim() : ''
  return name || process.env.USER || 'unknown'
}

/** `<spec-path>#FR<n>` → parts, or null. Bare FR ids are not CLI targets. */
const parseRequirementTarget = (
  target: string | undefined
): { specPath: string; reqId: string } | null => {
  const hash = target?.lastIndexOf('#') ?? -1
  if (!target || hash <= 0) return null
  const specPath = target.slice(0, hash)
  const reqId = target.slice(hash + 1)
  return /^FR\d+$/.test(reqId) ? { specPath, reqId } : null
}

/** `<file>:<start>-<end>` (or `<file>:<line>`) → parts, or null. */
const parseRangeTarget = (
  target: string | undefined
): { filePath: string; lineStart: number; lineEnd: number } | null => {
  const match = target?.match(/^(.+):(\d+)(?:-(\d+))?$/)
  if (!match || match[1] === undefined || match[2] === undefined) return null
  const lineStart = Number(match[2])
  const lineEnd = match[3] === undefined ? lineStart : Number(match[3])
  return lineStart >= 1 && lineEnd >= lineStart
    ? { filePath: match[1], lineStart, lineEnd }
    : null
}

/**
 * `map`/`ack` record the observed diff hunk, not the claimed range (D4). Say so
 * when the two differ, or the very next `blame` on a claimed-only line denies
 * the mapping the user was just told about.
 */
const snappedNote = (
  claim: { lineStart: number; lineEnd: number },
  recorded: { lineStart: number; lineEnd: number }
): string =>
  claim.lineStart === recorded.lineStart && claim.lineEnd === recorded.lineEnd
    ? ''
    : ` (snapped to the observed hunk; you claimed ${claim.lineStart}-${claim.lineEnd})`

const openWorkspaceRegistry = (workspaceRoot: string) => {
  const dir = join(workspaceRoot, '.urtext')
  mkdirSync(dir, { recursive: true })
  // A self-ignoring registry directory. Without it every consumer workspace is
  // permanently dirty, which makes `review` and `gate` fail closed forever.
  // Writing `.urtext/.gitignore` keeps us out of the user's own .gitignore.
  const ignore = join(dir, '.gitignore')
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n')
  const db = new DatabaseConstructor(join(dir, 'registry.sqlite'))
  db.pragma('journal_mode = WAL')
  openRegistry(db)
  return db
}

export const run = (argv: string[]): number => {
  const command = argv[0]
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE)
    return command ? 0 : 1
  }

  const COMMANDS: Record<string, true> = {
    index: true,
    check: true,
    verify: true,
    status: true,
    brief: true,
    impact: true,
    map: true,
    ack: true,
    blame: true,
    audit: true,
    gate: true,
    review: true,
    decide: true,
    decisions: true,
    distill: true,
    // `sandbox` is deliberately absent: it is long-running/async and is
    // dispatched to runSandboxCli before run() is ever reached.
  }
  if (COMMANDS[command] !== true) {
    console.error(`Unknown command: ${command}\n\n${USAGE}`)
    return 1
  }

  // Asking for `verify --json` and silently getting prose is worse than being
  // told the flag does not exist. `map`, `ack`, `review` and `decide` are
  // absent: they take a trailing free-text note, where a `--word` is note text.
  const COMMAND_FLAGS: Record<string, readonly string[]> = {
    index: [],
    check: ['--diff', '--json'],
    verify: ['--incremental'],
    status: ['--json', '--wip-limit'],
    brief: ['--json'],
    impact: [],
    blame: [],
    gate: ['--diff', '--json'],
    decisions: [],
    audit: ['--export', '--import', '--run', '--model', '--profile'],
    distill: ['--target', '--confirm', '--domain', '--flow'],
  }
  const accepted = COMMAND_FLAGS[command]
  if (accepted && rejectUnknownFlags(command, argv.slice(1), accepted)) return 1

  const workspaceRoot = process.cwd()
  const db = openWorkspaceRegistry(workspaceRoot)
  try {
    if (command === 'distill') return runDistillCommand(argv, workspaceRoot)
    if (command === 'audit') return runAuditCommand(argv, db, workspaceRoot)

    if (command === 'gate') {
      const scanReport = scanWorkspace(db, workspaceRoot)
      const contractLoad = loadContracts(workspaceRoot)
      let unmappedCount = 0
      let interfaceSurfaceUnmappedCount = 0
      if (argv.includes('--diff')) {
        const unmappedReport = detectUnmapped(db, workspaceRoot)
        if ('error' in unmappedReport) {
          console.error(unmappedReport.error)
          return 1
        }
        unmappedCount = unmappedReport.unmapped.length
        interfaceSurfaceUnmappedCount = classifyUnmapped(
          unmappedReport.unmapped.map((hunk) => ({ ...hunk, file: hunk.filePath })),
          contractLoad.contracts
        ).filter((hunk) => hunk.matchedInterfaces.length > 0).length
      }
      const head = currentHead(workspaceRoot)
      const dirty = worktreeDirty(workspaceRoot) ?? false
      const report = adjudicate(db, unmappedCount, head ?? undefined, {
        dirtyWorktree: dirty,
        scanReport,
        interfaceSurfaceUnmappedCount,
        contractErrorCount: contractLoad.errors.length,
      })
      if (argv.includes('--json')) {
        console.log(
          JSON.stringify({ schema: 'urtext.gate/1', head, worktreeDirty: dirty, ...report }, null, 2)
        )
        return report.overall === 'auto-pass' ? 0 : 1
      }
      for (const decision of report.decisions) {
        const marker = decision.decision === 'auto-pass' ? '✓' : '⊗'
        const risk = decision.risk === 'high' ? ' [high]' : ''
        console.log(`  ${marker} ${decision.clauseId} ${decision.title}${risk} → ${decision.decision}`)
        for (const reason of decision.reasons) console.log(`      · ${reason}`)
      }
      console.log(`\noverall: ${report.overall}`)
      for (const reason of report.reasons) console.log(`  · ${reason}`)
      return report.overall === 'auto-pass' ? 0 : 1
    }

    if (command === 'status') {
      const wipFlag = argv.indexOf('--wip-limit')
      const wipRaw = wipFlag >= 0 ? argv[wipFlag + 1] : undefined
      const wipLimit = wipFlag >= 0 ? Number(wipRaw) : undefined
      if (wipLimit !== undefined && (!Number.isInteger(wipLimit) || wipLimit < 1)) {
        // Name the offending value: `--wip-limit 0` is a plausible way to mean
        // "no limit", and bare usage leaves the reader re-reading their own
        // command for a syntax error that is not there.
        console.error(
          `--wip-limit must be a positive integer, got ${wipRaw === undefined ? 'nothing' : JSON.stringify(wipRaw)}`
        )
        console.error('Usage: urtext status [--json] [--wip-limit <n>]')
        return 1
      }
      scanWorkspace(db, workspaceRoot)
      const contractLoad = loadContracts(workspaceRoot)
      if (contractLoad.errors.length > 0) {
        for (const error of contractLoad.errors) {
          console.error(`${error.contractPath} line ${error.line + 1}: [${error.code}] ${error.message}`)
        }
        return 1
      }
      const unmappedReport = detectUnmapped(db, workspaceRoot)
      if ('error' in unmappedReport) {
        console.error(unmappedReport.error)
        return 1
      }
      const interfaceTitles: Record<string, string> = {}
      for (const contract of contractLoad.contracts) {
        for (const entry of contract.entries) interfaceTitles[entry.interfaceId] = entry.title
      }
      const classified = classifyUnmapped(
        unmappedReport.unmapped.map((hunk) => ({ ...hunk, file: hunk.filePath })),
        contractLoad.contracts
      ).map(({ file: _file, ...hunk }) => hunk)
      const report = buildStatus(db, {
        head: currentHead(workspaceRoot),
        unmapped: classified,
        interfaceTitles,
        dirtyWorktree: worktreeDirty(workspaceRoot) ?? false,
        ...(wipLimit !== undefined ? { wipLimit } : {}),
      })
      if (argv.includes('--json')) {
        console.log(JSON.stringify(report, null, 2))
        return report.items.length > 0 ? 1 : 0
      }
      const head = report.head ? report.head.slice(0, 7) : 'n/a'
      console.log(
        `status @ ${head} — ${report.counts.human} for you, ${report.counts.agent} for the agent, ${report.counts.autoPass} auto-pass`
      )
      const lanes = [
        { lane: 'human', label: 'your queue', marker: '⊗' },
        { lane: 'agent', label: 'agent lane', marker: '·' },
      ] as const
      for (const { lane, label, marker } of lanes) {
        const items = report.items.filter((item) => item.lane === lane)
        if (items.length === 0) continue
        console.log(`\n${label} (${items.length}):`)
        for (const item of items) {
          const risk = item.risk === 'high' ? ' [high]' : ''
          const title = item.title ? ` ${item.title}` : ''
          const secondary =
            item.reasons.length > 1 ? ` (+${item.reasons.slice(1).join(', ')})` : ''
          console.log(`  ${marker} ${item.key}${title}${risk} — ${item.primary}${secondary}`)
          console.log(`      next: ${item.next}`)
        }
      }
      if (report.uncoveredRequirements.length > 0) {
        console.log(`\nuncovered intent (${report.uncoveredRequirements.length}):`)
        for (const req of report.uncoveredRequirements) {
          console.log(
            `  ○ ${req.specPath}#${req.reqId} ${req.title} — no live clause defends this requirement`
          )
        }
      }
      if (report.wip.exceeded) {
        console.log(
          `\nwarning: human queue ${report.counts.human} exceeds wip limit ${report.wip.limit} — scrutiny degrades on large batches; consider smaller changes`
        )
      }
      if (report.items.length === 0) console.log('nothing pending — the gate should be green')
      return report.items.length > 0 ? 1 : 0
    }

    if (command === 'brief') {
      const target = argv[1]
      const clause = parseClauseTarget(target)
      const range = clause ? null : parseRangeTarget(target)
      if (!clause && !range) {
        console.error('Usage: urtext brief <spec-path>#<clause-id> | <file>:<line>[-<end>] [--json]')
        return 1
      }
      scanWorkspace(db, workspaceRoot)
      const targets: { specPath: string; clauseId: string }[] = []
      if (clause) targets.push(clause)
      else if (range) {
        for (const entry of blame(db, range.filePath, range.lineStart)) {
          if (!targets.some((t) => t.specPath === entry.specPath && t.clauseId === entry.clauseId)) {
            targets.push({ specPath: entry.specPath, clauseId: entry.clauseId })
          }
        }
        if (targets.length === 0) {
          console.error(
            `No clause constrains ${range.filePath}:${range.lineStart} — nothing to brief (try \`urtext blame\`).`
          )
          return 1
        }
      }
      const outcomes = targets.map((t) => buildBrief(db, workspaceRoot, t))
      if (argv.includes('--json')) {
        const payload = outcomes.map((outcome) =>
          outcome.kind === 'built'
            ? outcome.brief
            : { error: { code: outcome.code, message: outcome.message } }
        )
        console.log(JSON.stringify(clause ? payload[0] : payload, null, 2))
        return outcomes.some((outcome) => outcome.kind === 'refused') ? 1 : 0
      }
      let refused = false
      outcomes.forEach((outcome, index) => {
        if (index > 0) console.log('')
        if (outcome.kind === 'refused') {
          refused = true
          console.error(`[${outcome.code}] ${outcome.message}`)
          return
        }
        const { specPath, clauseId } = outcome.brief.manifest
        console.log(renderBriefText(outcome.brief, briefHistory(db, { specPath, clauseId })))
      })
      return refused ? 1 : 0
    }

    if (command === 'review') {
      const clause = parseClauseTarget(argv[1])
      const mode = argv[2]
      const decision = mode === '--approve' ? 'approve' : mode === '--reject' ? 'reject' : null
      const rest = argv.slice(3)
      const briefFlag = rest.indexOf('--brief')
      const briefHash = briefFlag >= 0 ? rest[briefFlag + 1] : undefined
      if (briefFlag >= 0) rest.splice(briefFlag, 2)
      const note = rest.join(' ')
      if (!clause || decision === null || (briefFlag >= 0 && !briefHash)) {
        console.error(
          'Usage: urtext review <spec-path>#<clause-id> --approve|--reject [--brief <hash>] [note…]'
        )
        return 1
      }
      scanWorkspace(db, workspaceRoot)
      const outcome = recordReview(
        db,
        {
          ...clause,
          decision,
          reviewer: reviewerName(),
          ...(note ? { note } : {}),
          ...(briefHash ? { briefHash } : {}),
        },
        workspaceRoot,
        Date.now()
      )
      if (outcome.kind === 'rejected') {
        console.error(`[${outcome.code}] ${outcome.message}`)
        return 1
      }
      console.log(
        `${decision === 'approve' ? 'approved' : 'rejected'} ${clause.specPath}#${clause.clauseId} @ ${outcome.commitSha.slice(0, 7)} by ${reviewerName()}`
      )
      return 0
    }

    if (command === 'decide') {
      const clause = parseClauseTarget(argv[1])
      const mode = argv[2]
      const verdict = mode === '--pass' ? 'pass' : mode === '--fail' ? 'fail' : null
      const rest = argv.slice(3)
      const briefFlag = rest.indexOf('--brief')
      const briefHash = briefFlag >= 0 ? rest[briefFlag + 1] : undefined
      if (briefFlag >= 0) rest.splice(briefFlag, 2)
      const note = rest.join(' ')
      if (!clause || verdict === null || (briefFlag >= 0 && !briefHash)) {
        console.error(
          'Usage: urtext decide <spec-path>#<clause-id> --pass|--fail [--brief <hash>] [note…]'
        )
        return 1
      }
      scanWorkspace(db, workspaceRoot)
      const outcome = recordDecision(
        db,
        {
          ...clause,
          verdict,
          decider: reviewerName(),
          ...(note ? { note } : {}),
          ...(briefHash ? { briefHash } : {}),
        },
        workspaceRoot,
        Date.now()
      )
      if (outcome.kind === 'rejected') {
        console.error(`[${outcome.code}] ${outcome.message}`)
        return 1
      }
      console.log(
        `decided ${clause.specPath}#${clause.clauseId} → ${verdict} @ ${outcome.commitSha.slice(0, 7)} by ${reviewerName()}`
      )
      return 0
    }

    if (command === 'decisions') {
      const records = listDecisions(db)
      if (records.length === 0) {
        console.log('No decisions recorded.')
        return 0
      }
      for (const record of records) {
        const when = new Date(record.createdAt).toISOString().slice(0, 19).replace('T', ' ')
        const note = record.note ? ` — ${record.note}` : ''
        console.log(
          `  ${when} ${record.specPath}#${record.clauseId} → ${record.verdict} @ ${record.commitSha.slice(0, 7)} by ${record.decider}${note}`
        )
      }
      return 0
    }

    if (command === 'map') {
      const clause = parseClauseTarget(argv[1])
      const range = parseRangeTarget(argv[2])
      if (!clause || !range) {
        console.error('Usage: urtext map <spec-path>#<clause-id> <file>:<start>-<end> [note…]')
        return 1
      }
      scanWorkspace(db, workspaceRoot)
      const note = argv.slice(3).join(' ')
      const outcome = recordMapping(
        db,
        { ...clause, ...range, ...(note ? { note } : {}) },
        workspaceRoot,
        Date.now()
      )
      if (outcome.kind === 'rejected') {
        console.error(`[${outcome.code}] ${outcome.message}`)
        return 1
      }
      console.log(
        `mapped ${clause.specPath}#${clause.clauseId} → ${range.filePath}:${outcome.lineStart}-${outcome.lineEnd} @ ${outcome.commitSha.slice(0, 7)}${snappedNote(range, outcome)}`
      )
      return 0
    }

    if (command === 'ack') {
      const range = parseRangeTarget(argv[1])
      const note = argv.slice(2).join(' ')
      if (!range || !note) {
        console.error('Usage: urtext ack <file>:<start>-<end> <reason…> (reason is required)')
        return 1
      }
      const outcome = recordAck(db, { ...range, note }, workspaceRoot, Date.now())
      if (outcome.kind === 'rejected') {
        console.error(`[${outcome.code}] ${outcome.message}`)
        return 1
      }
      console.log(
        `acked ${range.filePath}:${outcome.lineStart}-${outcome.lineEnd} @ ${outcome.commitSha.slice(0, 7)}${snappedNote(range, outcome)} — ${note}`
      )
      return 0
    }

    if (command === 'blame') {
      const range = parseRangeTarget(argv[1])
      if (!range) {
        console.error('Usage: urtext blame <file>:<line>')
        return 1
      }
      const entries = blame(db, range.filePath, range.lineStart)
      if (entries.length === 0) {
        console.log(`No clause constrains ${range.filePath}:${range.lineStart}.`)
        return 0
      }
      for (const entry of entries) {
        const note = entry.note ? ` — ${entry.note}` : ''
        console.log(
          `  ${entry.specPath}#${entry.clauseId} (${entry.lineStart}-${entry.lineEnd} @ ${entry.commitSha.slice(0, 7)})${note}`
        )
      }
      return 0
    }

    if (command === 'impact') {
      const clause = parseClauseTarget(argv[1])
      const requirement = clause === null ? parseRequirementTarget(argv[1]) : null
      if (clause === null && requirement === null) {
        console.error(
          `Usage: urtext impact <spec-path>#<clause-id> | <spec-path>#FR<n>\n\nGot: ${argv[1] ?? '(nothing)'}`
        )
        return 1
      }
      scanWorkspace(db, workspaceRoot)
      if (clause !== null) {
        const { specPath, clauseId } = clause
        // Fail closed on a name nothing declares: "nothing depends on it" is
        // also the true answer for a real leaf clause, so a typo would read as
        // a clean result. Mirrors the FR branch below.
        if (!isLiveClause(db, { specPath, clauseId })) {
          console.error(
            `No live clause ${specPath}#${clauseId} — undeclared, tombstoned, or the spec path is wrong.`
          )
          return 1
        }
        const report = impact(db, { specPath, clauseId })
        if (report.affectedClauses.length === 0 && report.affectedTasks.length === 0) {
          console.log(`No clause refs ${specPath}#${clauseId} and no task cites it.`)
          return 0
        }
        // Both headings always print: "none" is a finding, and an omitted
        // section reads as "this view does not report that".
        if (report.affectedClauses.length === 0) {
          console.log('Affected clauses (reverse closure): none')
        } else {
          console.log('Affected clauses (reverse closure):')
          for (const clause of report.affectedClauses) {
            console.log(`  ${clause.specPath}#${clause.clauseId}`)
          }
        }
        if (report.affectedTasks.length === 0) {
          console.log('Affected tasks: none')
        } else {
          console.log('Affected tasks:')
          for (const task of report.affectedTasks) {
            console.log(`  ${task.specPath} ${task.fileId} ${task.title} (cites ${task.clauseId})`)
          }
        }
        return 0
      }

      if (requirement === null) throw new Error('unreachable impact target')
      const outcome = impactRequirement(db, requirement)
      if (outcome.kind === 'unknown_requirement') {
        console.error(
          `No live requirement ${outcome.target.specPath}#${outcome.target.reqId} — undeclared, tombstoned, or the spec path is wrong.`
        )
        return 1
      }
      const direct = new Set(
        outcome.report.directClauses.map((item) => `${item.specPath}#${item.clauseId}`)
      )
      if (outcome.report.affectedClauses.length === 0) {
        console.log('Affected clauses (direct + reverse closure): none')
      } else {
        console.log('Affected clauses (direct + reverse closure):')
        for (const affected of outcome.report.affectedClauses) {
          const key = `${affected.specPath}#${affected.clauseId}`
          console.log(`  [${direct.has(key) ? 'direct' : 'transitive'}] ${key}`)
        }
      }
      if (outcome.report.affectedTasks.length === 0) {
        console.log('Affected tasks: none')
      } else {
        console.log('Affected tasks:')
        for (const task of outcome.report.affectedTasks) {
          console.log(`  ${task.specPath} ${task.fileId} ${task.title} (cites ${task.clauseId})`)
        }
      }
      return 0
    }

    return runIndexCheckVerify(command, argv, db, workspaceRoot)
  } finally {
    db.close()
  }
}

/** `ui` is long-running and owns its db for the whole session, so it lives
 * outside the synchronous `run` (which closes the db in a finally). */
const runUi = async (argv: string[]): Promise<number> => {
  const root = process.cwd()
  if (rejectUnknownFlags('ui', argv, ['--port', '--no-open'])) return 1
  const portFlag = argv.indexOf('--port')
  const port = portFlag >= 0 ? Number(argv[portFlag + 1]) : undefined
  if (port !== undefined && !Number.isInteger(port)) {
    console.error('Usage: urtext ui [--port <n>] [--no-open]')
    return 1
  }
  const db = openWorkspaceRegistry(root)
  scanWorkspace(db, root)
  const handle = await startUiServer(db, root, {
    ...(port !== undefined ? { port } : {}),
    open: !argv.includes('--no-open'),
    decider: reviewerName(),
  })
  console.log(`review: ${handle.url}  (Ctrl-C to quit)`)
  const { promise } = Promise.withResolvers<number>()
  process.on('SIGINT', () => {
    handle.close()
    db.close()
    process.exit(0)
  })
  return promise
}

const isMain = (): boolean => {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

/**
 * The CLI's error boundary. Both servers already guarantee "respond, never
 * crash"; a stack trace is not a user-facing error message here either.
 * Exit 1 — a crash is a failure, not a verdict.
 */
const fatal = (error: unknown): never => {
  const message = error instanceof Error ? error.message : String(error)
  // A misconfigured environment is the user's to fix and the stack trace says
  // nothing they can act on; only genuine internal faults offer one.
  if (error instanceof ConfigError) {
    console.error(`[invalid_env] ${message}`)
    process.exit(1)
  }
  console.error(`[internal_error] ${message}`)
  if (process.env.URTEXT_DEBUG && error instanceof Error && error.stack) {
    console.error(error.stack)
  } else {
    console.error('Set URTEXT_DEBUG=1 for the stack trace.')
  }
  process.exit(1)
}

if (isMain()) {
  const flowsRun =
    process.argv[2] === 'distill' &&
    process.argv[3] === 'snapshot' &&
    process.argv[4] === 'flows' &&
    process.argv[5] === 'run'
  if (process.argv[2] === 'ui') {
    runUi(process.argv.slice(3)).then((code) => process.exit(code), fatal)
  } else if (process.argv[2] === 'sandbox') {
    runSandboxCli(process.argv.slice(3)).then((code) => process.exit(code), fatal)
  } else if (flowsRun) {
    runFlowsCli(process.argv.slice(6)).then((code) => process.exit(code), fatal)
  } else {
    try {
      process.exit(run(process.argv.slice(2)))
    } catch (error) {
      fatal(error)
    }
  }
}
