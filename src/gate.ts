/**
 * Risk-tier adjudication gate (VISION P4). Mechanically decides, per clause,
 * whether it may auto-pass or must go to a human — and never the reverse.
 *
 *   auto-pass  ⟺  risk=low ∧ evidence=pass ∧ audit=agree ∧ not stale
 *   human      ⟺  anything else (high risk, missing/failing/pending evidence,
 *                 audit disagree, unaudited, stale) — with explicit reasons
 *
 * The overall merge verdict is auto-pass only when EVERY clause auto-passes
 * AND there are no unmapped working-tree changes (P3 feeds P4). This is the
 * "what triggers a human" boundary from DECISIONS D3 — the human is never
 * silently skipped, and a disagreement never auto-passes.
 *
 * Pure over the registry; the unmapped count is supplied by the caller
 * (computed from the real git diff via dwarf.detectUnmapped).
 */

import type { Database } from 'better-sqlite3'

import { coverage } from './audit.js'
import { decisionsAtHead, type DecisionVerdict } from './decision.js'
import { reviewsAtHead } from './review.js'
import type { LinkError } from './linker.js'
import type { ScanReport } from './scanner.js'
import { ensureEvidenceLedger } from './verifier.js'

export type Decision = 'auto-pass' | 'human'

export interface ClauseDecision {
  specPath: string
  clauseId: string
  title: string
  risk: 'low' | 'high'
  evidenceVerdict: 'pass' | 'fail' | 'pending' | 'missing'
  /**
   * Set when the clause has no evidence at its current revision but does at an
   * earlier one — the spec file changed, so the evidence was detached rather
   * than never recorded. `[oldRevision, currentRevision]`.
   */
  supersededFrom?: [number, number]
  auditVerdict: 'agree' | 'disagree' | 'unaudited'
  stale: boolean
  /** Origin key for a stale stamp; null for fresh or legacy unattributed rows. */
  invalidationSource: string | null
  /** Human code-review status for high-risk clauses at the current HEAD. */
  reviewStatus: 'approved' | 'rejected' | 'none' | 'n/a'
  /** Human decision for manual-oracle clauses at the current HEAD. */
  decisionVerdict: 'pass' | 'fail' | 'none' | 'n/a'
  decision: Decision
  /** Why this clause needs a human; empty for auto-pass. */
  reasons: string[]
}

export interface GateReport {
  decisions: ClauseDecision[]
  unmappedCount: number
  /** Subset of `unmappedCount` whose hunks touch a declared interface surface (L2). */
  interfaceSurfaceUnmappedCount: number
  overall: Decision
  /** Top-level triggers: per-clause escalations plus unmapped changes. */
  reasons: string[]
}

export interface GateOptions {
  dirtyWorktree?: boolean
  /** Current scanner/check outcomes that must block adjudication when invalid. */
  scanReport?: Pick<ScanReport, 'outcomes' | 'linkErrors'> & { decisionErrors?: LinkError[] }
  /** Subset of the caller's unmapped hunks that touch a declared interface surface. */
  interfaceSurfaceUnmappedCount?: number
  /** Malformed `contract.md` parse errors — fail-closed, never silently degraded. */
  contractErrorCount?: number
}

interface LiveClauseRow {
  spec_path: string
  clause_id: string
  title: string
  risk: 'low' | 'high'
  oracle_kind: string | null
  revision: number
}

/** Every clause of the latest live (non-tombstoned) revision per spec file. */
const liveClauses = (db: Database): LiveClauseRow[] =>
  db
    .prepare(
      `SELECT c.spec_path, c.clause_id, c.title, c.risk, c.oracle_kind, c.revision
       FROM clauses c
       JOIN (
         SELECT spec_path, MAX(revision) AS revision
         FROM revisions WHERE file_kind = 'clauses' GROUP BY spec_path
       ) latest ON latest.spec_path = c.spec_path AND latest.revision = c.revision
       JOIN revisions r ON r.spec_path = c.spec_path AND r.revision = c.revision
       WHERE r.status != 'tombstoned'
       ORDER BY c.spec_path, c.seq`
    )
    .all() as LiveClauseRow[]

interface EvidenceState {
  verdict: 'pass' | 'fail' | 'pending'
  stale: boolean
  invalidationSource: string | null
}

/** Latest evidence verdict + stale stamp facts for each current clause revision. */
const evidenceByClause = (db: Database): Map<string, EvidenceState> => {
  ensureEvidenceLedger(db)
  const rows = db
    .prepare(
      `SELECT e.spec_path, e.clause_id, e.verdict, e.invalidated_at, e.invalidation_source
       FROM evidence e
       JOIN (
         SELECT spec_path, MAX(revision) AS revision
         FROM revisions WHERE file_kind = 'clauses' GROUP BY spec_path
       ) current ON current.spec_path = e.spec_path AND current.revision = e.revision
       JOIN (
         SELECT spec_path, revision, clause_id, MAX(id) AS id
         FROM evidence GROUP BY spec_path, revision, clause_id
       ) latest ON latest.id = e.id`
    )
    .all() as {
      spec_path: string
      clause_id: string
      verdict: 'pass' | 'fail' | 'pending'
      invalidated_at: number | null
      invalidation_source: string | null
    }[]
  const map = new Map<string, EvidenceState>()
  for (const row of rows) {
    map.set(`${row.spec_path}#${row.clause_id}`, {
      verdict: row.verdict,
      stale: row.invalidated_at !== null,
      invalidationSource: row.invalidated_at === null ? null : row.invalidation_source,
    })
  }
  return map
}

/**
 * Highest revision at which each clause has ANY evidence. Evidence is bound to
 * the spec file's revision, so editing one clause bumps the file and detaches
 * every sibling's evidence. That is not the same as never having verified, and
 * `missing_evidence` alone does not explain it.
 */
const lastEvidenceRevision = (db: Database): Map<string, number> => {
  ensureEvidenceLedger(db)
  const rows = db
    .prepare(
      `SELECT spec_path, clause_id, MAX(revision) AS revision FROM evidence
       GROUP BY spec_path, clause_id`
    )
    .all() as { spec_path: string; clause_id: string; revision: number }[]
  return new Map(rows.map((row) => [`${row.spec_path}#${row.clause_id}`, row.revision]))
}

/**
 * Adjudicate every live clause and roll up an overall merge verdict.
 * `unmappedCount` comes from the caller's real-diff scan (0 when unchecked).
 * `headSha`, when given, activates the unsafe lane: a high-risk clause with
 * an `approve` review at that commit is cleared for auto-pass; a `reject` or
 * missing review keeps it human. `opts.dirtyWorktree` closes the loophole
 * where uncommitted edits ride an earlier clean-tree approval: an approved
 * high-risk clause goes back to human until the tree is clean again.
 */
export const adjudicate = (
  db: Database,
  unmappedCount = 0,
  headSha?: string,
  opts: GateOptions = {}
): GateReport => {
  const evidence = evidenceByClause(db)
  const audits = coverage(db)
  const auditByClause = new Map<string, 'agree' | 'disagree'>()
  for (const row of audits.rows) {
    if (row.auditVerdict) auditByClause.set(`${row.specPath}#${row.clauseId}`, row.auditVerdict)
  }
  const reviews = headSha ? reviewsAtHead(db, headSha) : new Map<string, 'approve' | 'reject'>()
  const humanDecisions = headSha ? decisionsAtHead(db, headSha) : new Map<string, DecisionVerdict>()

  const lastEvidence = lastEvidenceRevision(db)
  const decisions: ClauseDecision[] = []
  for (const clause of liveClauses(db)) {
    const key = `${clause.spec_path}#${clause.clause_id}`
    const state = evidence.get(key)
    const evidenceVerdict = state?.verdict ?? 'missing'
    const stale = state?.stale ?? false
    const invalidationSource = state?.invalidationSource ?? null
    const auditVerdict = auditByClause.get(key) ?? 'unaudited'
    const isManual = clause.oracle_kind === 'manual'

    const reasons: string[] = []
    // Unsafe lane (P5): a high-risk clause needs a human code-review approval
    // at the current HEAD; evidence alone never clears it.
    let reviewStatus: ClauseDecision['reviewStatus'] = 'n/a'
    if (clause.risk === 'high') {
      const review = reviews.get(key)
      reviewStatus = review === 'approve' ? 'approved' : review === 'reject' ? 'rejected' : 'none'
      if (reviewStatus === 'rejected') reasons.push('high-risk: human code review REJECTED (P5)')
      else if (reviewStatus === 'none') reasons.push('high-risk: needs human code review — `urtext review` (P5)')
      else if (opts.dirtyWorktree === true)
        reasons.push('high-risk: worktree dirty since approval — commit or re-review (P5)')
    }

    // Memory layer (DESIGN §7): a manual clause is `pending` forever; only a
    // human decision at the current HEAD resolves it. A `pass` decision clears
    // the clause; `fail` blocks; no decision keeps it pending.
    let decisionVerdict: ClauseDecision['decisionVerdict'] = 'n/a'
    if (isManual) {
      const decided = humanDecisions.get(key)
      decisionVerdict = decided ?? 'none'
    }

    const priorRevision = lastEvidence.get(key)
    const superseded: [number, number] | null =
      evidenceVerdict === 'missing' && priorRevision !== undefined && priorRevision < clause.revision
        ? [priorRevision, clause.revision]
        : null
    if (superseded !== null) {
      reasons.push(
        `evidence superseded — ${clause.spec_path} moved rev ${superseded[0]}→${superseded[1]}; re-run \`urtext verify\``
      )
    } else if (evidenceVerdict === 'missing') reasons.push('no evidence — run `urtext verify`')
    else if (evidenceVerdict === 'fail') reasons.push('evidence failing')
    else if (evidenceVerdict === 'pending') {
      // pending ⟺ manual oracle (only manual yields pending).
      if (decisionVerdict === 'fail') reasons.push('manual clause decided FAIL (P4: human adjudication)')
      else if (decisionVerdict !== 'pass') reasons.push('manual clause undecided — `urtext decide`')
    }
    if (stale) reasons.push('stale — upstream changed, re-verify required')
    // Meta-audit applies only to runnable oracles (D3: audit judges whether
    // objective evidence covers the clause). A manual clause's ground truth is
    // the human decision, not a cross-model read — it needs no meta-audit.
    if (!isManual) {
      if (auditVerdict === 'disagree') reasons.push('meta-audit disagreement (D3)')
      else if (auditVerdict === 'unaudited') reasons.push('no meta-audit verdict')
    }

    decisions.push({
      specPath: clause.spec_path,
      clauseId: clause.clause_id,
      title: clause.title,
      risk: clause.risk,
      evidenceVerdict,
      ...(superseded !== null ? { supersededFrom: superseded } : {}),
      auditVerdict,
      stale,
      invalidationSource,
      reviewStatus,
      decisionVerdict,
      decision: reasons.length === 0 ? 'auto-pass' : 'human',
      reasons,
    })
  }

  const reasons: string[] = []
  const humanClauses = decisions.filter((decision) => decision.decision === 'human')
  if (humanClauses.length > 0) {
    reasons.push(`${humanClauses.length} clause(s) require human adjudication`)
  }
  const touching = opts.interfaceSurfaceUnmappedCount ?? 0
  if (unmappedCount > 0) {
    const touches = touching > 0 ? `, ${touching} touching a declared interface surface` : ''
    reasons.push(`${unmappedCount} unmapped change(s)${touches} (P3: write back to spec or ack)`)
  }
  const buildingCount =
    opts.scanReport?.outcomes.filter(
      ({ outcome }) => outcome.kind !== 'tombstoned' && outcome.status === 'building'
    ).length ?? 0
  if (buildingCount > 0) {
    reasons.push(
      `${buildingCount} building revision(s) — fix \`urtext check\` failures before adjudicating`
    )
  }
  const linkErrorCount = opts.scanReport?.linkErrors.length ?? 0
  if (linkErrorCount > 0) {
    reasons.push(
      `${linkErrorCount} unresolved link error(s) — fix \`urtext check\` failures before adjudicating`
    )
  }
  const decisionErrorCount = opts.scanReport?.decisionErrors?.length ?? 0
  if (decisionErrorCount > 0) {
    reasons.push(
      `${decisionErrorCount} decision reference error(s) — fix \`urtext check\` failures before adjudicating`
    )
  }
  const contractErrorCount = opts.contractErrorCount ?? 0
  if (contractErrorCount > 0) {
    reasons.push(
      `${contractErrorCount} contract parse error(s) — fix \`urtext check\` failures before adjudicating`
    )
  }
  return {
    decisions,
    unmappedCount,
    interfaceSurfaceUnmappedCount: touching,
    overall: reasons.length === 0 ? 'auto-pass' : 'human',
    reasons,
  }
}
