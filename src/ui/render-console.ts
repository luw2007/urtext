/**
 * Server-rendered console-family pages. Domain truth stays in UiSnapshot;
 * route selection and pagination are renderer-only projections.
 */
import type { UiClause, UiSnapshot } from '../review-ui.js'
import type { StatusItem } from '../status.js'

import { consoleScript } from './console-script.js'
import { approvalSemantics, briefHref, esc, pageShell, riskBadge, statusChip } from './html.js'
import { DEFAULT_PAGE_SIZE, pageHref, pageWindow, paginationNav, type PageWindow } from './pagination.js'
import { DEFAULT_UI_LANG, uiStrings, type UiLang, type UiStrings } from './strings.js'

export type ConsoleRoute = 'queue' | 'agent' | 'specs' | 'decisions'

export interface ConsolePageInput {
  route: ConsoleRoute
  snapshot: UiSnapshot
  csrfToken: string
  page: number
  pageSize: number
  auditResult?: string
  /** Omitted means `DEFAULT_UI_LANG`; the renderer never reads the environment. */
  lang?: UiLang
}

const ROUTE_PATH: Record<ConsoleRoute, string> = {
  queue: '/',
  agent: '/agent',
  specs: '/specs',
  decisions: '/decisions',
}

const dirtyChip = (dirty: boolean): string => (dirty ? ` ${statusChip('warn', '⚠', 'worktree dirty')}` : '')

const header = (snapshot: UiSnapshot, t: UiStrings): string =>
  `<header><h1 id="console-title">urtext console</h1> <code>${esc(snapshot.head?.slice(0, 7) ?? 'n/a')}</code>${dirtyChip(
    snapshot.dirty
  )} <small>${esc(t.quitHint)}</small></header>`

const appNav = (route: ConsoleRoute, page: number, t: UiStrings): string => {
  const link = (target: ConsoleRoute, label: string): string =>
    `<a href="${ROUTE_PATH[target]}"${target === route ? ' aria-current="page"' : ''}>${esc(label)}</a>`
  return `<nav data-nav="page" aria-label="${esc(t.navLabel)}">${link('queue', t.routeTitle.queue)} · ${link(
    'agent',
    t.routeTitle.agent
  )} · ${link('specs', t.routeTitle.specs)} · ${link('decisions', t.decidedNavLink)} · <a class="nav-refresh" href="${esc(
    pageHref(ROUTE_PATH[route], page)
  )}">${esc(t.refresh)}</a></nav>`
}

const summary = (snapshot: UiSnapshot, t: UiStrings): string => {
  const wip = snapshot.status.wip.exceeded
    ? `<p data-banner="wip">${esc(t.wipWarning(snapshot.status.counts.human, snapshot.status.wip.limit))}</p>`
    : ''
  return `<p>${esc(
    t.queueSummary(
      snapshot.status.counts.human,
      snapshot.status.counts.agent,
      snapshot.status.counts.autoPass,
      snapshot.decided,
      snapshot.totalManual
    )
  )}</p>${wip}`
}

const uncoveredIntentSection = (snapshot: UiSnapshot, t: UiStrings): string => {
  const requirements = snapshot.status.uncoveredRequirements
  const content =
    requirements.length === 0
      ? `<p>${statusChip('muted', '○', t.uncoveredNone, 'uncovered-none')} — ${esc(t.uncoveredNoneNote)}</p>`
      : `<ul>${requirements
          .map((requirement) => {
            const key = `${requirement.specPath}#${requirement.reqId}`
            return `<li data-uncovered="${esc(key)}">${statusChip(
              'warn',
              '⚠',
              t.uncovered,
              'uncovered'
            )} <code>${esc(key)}</code> ${esc(requirement.title)}</li>`
          })
          .join('')}</ul>`
  return `<section id="uncovered-intent" aria-labelledby="uncovered-intent-title"><h2 id="uncovered-intent-title">${esc(
    t.uncoveredIntentTitle(requirements.length)
  )}</h2>${content}<p><small>${esc(t.uncoveredIntentNote)}</small></p></section>`
}

const FEATURE_PATH = /^specs\/([^/]+)\//

const featureOf = (specPath: string): string => specPath.match(FEATURE_PATH)?.[1] ?? specPath

interface FeatureHealthRow {
  feature: string
  total: number
  evidencePass: number
  evidenceTotal: number
  auditAgree: number
  auditTotal: number
  highRiskApproved: number
  highRiskTotal: number
  uncovered: number
}

/** P2 is intentionally renderer-owned: fixtures provide raw clause facts. */
const featureHealthRows = (snapshot: UiSnapshot): FeatureHealthRow[] => {
  const rows = new Map<string, FeatureHealthRow>()
  const rowFor = (specPath: string): FeatureHealthRow => {
    const feature = featureOf(specPath)
    const current = rows.get(feature)
    if (current !== undefined) return current
    const created: FeatureHealthRow = {
      feature,
      total: 0,
      evidencePass: 0,
      evidenceTotal: 0,
      auditAgree: 0,
      auditTotal: 0,
      highRiskApproved: 0,
      highRiskTotal: 0,
      uncovered: 0,
    }
    rows.set(feature, created)
    return created
  }
  for (const clause of snapshot.clauses) {
    const row = rowFor(clause.specPath)
    row.total += 1
    if (clause.decisionVerdict === 'n/a' && !clause.stale) {
      row.evidenceTotal += 1
      row.auditTotal += 1
      if (clause.evidenceVerdict === 'pass') row.evidencePass += 1
      if (clause.auditVerdict === 'agree') row.auditAgree += 1
    }
    if (clause.risk === 'high') {
      row.highRiskTotal += 1
      if (
        clause.reviewStatus === 'approved' &&
        !snapshot.dirty &&
        !clause.stale &&
        (clause.decisionVerdict !== 'n/a' ||
          (clause.evidenceVerdict === 'pass' && clause.auditVerdict === 'agree'))
      ) {
        row.highRiskApproved += 1
      }
    }
  }
  for (const requirement of snapshot.status.uncoveredRequirements) {
    rowFor(requirement.specPath).uncovered += 1
  }
  return [...rows.values()].sort((left, right) => left.feature.localeCompare(right.feature))
}

const healthCell = (label: string, numerator: number, denominator: number): string => {
  if (denominator === 0) {
    return `${esc(label)} ${statusChip('muted', '—', `n/a (${numerator}/${denominator})`, 'health-unavailable')}`
  }
  const complete = numerator === denominator
  return `${esc(label)} ${statusChip(
    complete ? 'ok' : 'warn',
    complete ? '✓' : '⚠',
    `${numerator}/${denominator}`,
    complete ? 'health-complete' : 'health-incomplete'
  )}`
}

const featureHealthSection = (snapshot: UiSnapshot, t: UiStrings): string => {
  const rows = featureHealthRows(snapshot)
  const body =
    rows.length === 0
      ? `<p data-state="feature-health-empty">${statusChip('muted', '○', t.noActiveClauses)}</p>`
      : `<ul id="feature-health">${rows
          .map(
            (row) =>
              `<li data-feature="${esc(row.feature)}"><a href="/specs">${esc(row.feature)}</a> <small>${esc(
                t.clauseCount(row.total)
              )}</small> ${healthCell(t.healthEvidence, row.evidencePass, row.evidenceTotal)} ${healthCell(
                t.healthAudit,
                row.auditAgree,
                row.auditTotal
              )} ${healthCell(t.healthHighRiskApproved, row.highRiskApproved, row.highRiskTotal)} ${esc(
                t.healthUncovered
              )} ${
                row.uncovered === 0
                  ? statusChip('ok', '✓', '0', 'health-uncovered-none')
                  : statusChip('warn', '⚠', String(row.uncovered), 'health-uncovered')
              }</li>`
          )
          .join('')}</ul>`
  return `<section id="feature-health-section" aria-labelledby="feature-health-title"><h2 id="feature-health-title">${esc(
    t.featureHealthTitle(rows.length)
  )}</h2>${body}<p><small>${esc(t.featureHealthNote)}</small></p></section>`
}

const explainControls = (t: UiStrings): string =>
  `<section id="queue-explain" aria-labelledby="queue-explain-title">
<h2 id="queue-explain-title">${esc(t.explainTitle)}</h2>
<label for="queue-explain-auditor">${esc(t.explainClientLabel)}</label>
<select id="queue-explain-auditor"><option value="omp" selected>OMP</option><option value="claude">Claude Code</option><option value="codex">Codex</option><option value="traex">Traex</option></select>
<label for="queue-explain-model">${esc(t.explainModelLabel)}</label>
<input id="queue-explain-model" value="deepseek/deepseek-v4-flash">
<button type="button" id="queue-explain-btn" aria-controls="queue-explain-out">${esc(t.explainQueueButton)}</button>
<output id="queue-explain-out" aria-live="polite"></output>
<p><small>${esc(t.explainQueueNote)}</small></p>
</section>`

const workspaceAlert = (snapshot: UiSnapshot, route: ConsoleRoute, t: UiStrings): string => {
  if (snapshot.unmappedError !== null) {
    const action = route === 'queue' ? '' : ` — <a href="/">${esc(t.unmappedViewLink)}</a>`
    return `<p role="alert" data-banner="unmapped-error">${esc(t.unmappedFailed(snapshot.unmappedError))}${action}</p>`
  }
  if (snapshot.unmapped.length > 0) {
    const action =
      route === 'queue' ? ` — ${esc(t.unmappedSeeRows)}` : ` — <a href="/">${esc(t.unmappedHandleLink)}</a>`
    return `<p role="alert" data-banner="unmapped">${esc(t.unmappedCount(snapshot.unmapped.length))}${action}</p>`
  }
  return ''
}

const caption = (route: ConsoleRoute, w: PageWindow, t: UiStrings): string =>
  t.tableCaption(t.routeTitle[route], w.total, w.page, w.pageCount)

const causalLine = (item: StatusItem, t: UiStrings): string => {
  if (!item.reasons.includes('stale')) return ''
  const culprit =
    item.invalidationSource === undefined
      ? esc(t.causalUpstream)
      : t.causalTextChange(`<code>${esc(item.invalidationSource)}</code>`)
  return `<p data-causal="${esc(item.key)}">${statusChip('warn', '⚠', t.causalChain, 'causal')} ${culprit} ${t.causalEffect(
    `<code>${esc(item.key)}</code>`
  )}</p>`
}

interface QueueRowOptions {
  decideForm: boolean
  explainForItem: boolean
  head: string | null
}

const itemExplainControl = (item: StatusItem, index: number, t: UiStrings): string =>
  ` <button type="button" id="explain-item-btn-${index}" aria-controls="explain-item-out-${index}" data-explain-key="${esc(
    item.key
  )}">${esc(t.explainItemButton)}</button> <output id="explain-item-out-${index}" aria-live="polite"></output>`

const queueRow = (item: StatusItem, options: QueueRowOptions, index: number, t: UiStrings): string => {
  const risk = item.risk === 'high' ? ` ${riskBadge('high')}` : ''
  const secondary = item.reasons.length > 1 ? ` <small>(+${esc(item.reasons.slice(1).join(', '))})</small>` : ''
  const title = item.title ? ` ${esc(item.title)}` : ''
  let action: string
  if (item.kind === 'unmapped') {
    action = `<small>${t.unmappedActions(esc(item.key))}</small>${
      options.explainForItem ? itemExplainControl(item, index, t) : ''
    }`
  } else {
    const key = `${item.specPath}#${item.clauseId}`
    const brief = `<a href="${esc(briefHref(item.specPath!, item.clauseId!))}">${esc(t.briefLink)}</a>`
    if (options.decideForm && item.reasons.includes('manual_undecided')) {
      action = `${brief} <details><summary>${esc(t.decideSummary)}</summary><form class="decide-form" data-key="${esc(
        key
      )}" id="decision-form-${index}"><label for="decision-note-${index}">${esc(
        t.decideReasonLabel
      )}</label><textarea id="decision-note-${index}" name="note"></textarea><p data-state="approval-semantics"><small>${esc(
        approvalSemantics(options.head, t)
      )}</small></p><button type="submit" data-v="pass">✓ pass</button><button type="submit" data-v="fail">✗ fail</button></form><output class="decision-msg" aria-live="polite" for="decision-form-${index}"></output></details>`
    } else if (options.decideForm) {
      action = `${brief} <small>${esc(item.next)}</small>`
    } else {
      action = brief
    }
    if (options.explainForItem) action += itemExplainControl(item, index, t)
  }
  return `<tr data-row="${esc(item.key)}"><td>${esc(item.key)}${title}${risk}</td><td>${esc(
    item.primary
  )}${secondary}${causalLine(item, t)}</td><td>${action}</td></tr>`
}

const queueTable = (id: string, tableCaption: string, rows: string, emptyText: string, t: UiStrings): string =>
  `<table><caption>${esc(tableCaption)}</caption><thead><tr><th scope="col">${esc(t.colClause)}</th><th scope="col">${esc(
    t.colBlocker
  )}</th><th scope="col">${esc(t.colAction)}</th></tr></thead><tbody id="${esc(
    id
  )}">${rows || `<tr><td colspan="3">${esc(emptyText)}</td></tr>`}</tbody></table>`

const queueSection = (items: readonly StatusItem[], w: PageWindow, head: string | null, t: UiStrings): string => {
  const rows = items
    .map((item, index) => queueRow(item, { decideForm: true, explainForItem: true, head }, index, t))
    .join('')
  return `<section aria-labelledby="your-queue-title"><h2 id="your-queue-title">${esc(t.routeTitle.queue)} (${
    w.total
  })</h2>${queueTable('your-queue-rows', caption('queue', w, t), rows, t.queueEmpty, t)}</section>`
}

const auditControls = (items: readonly StatusItem[], t: UiStrings): string => {
  const auditable = items.filter((item) => item.reasons.includes('unaudited') || item.reasons.includes('audit_disagreement')).length
  const disabled = auditable === 0 ? ' disabled' : ''
  const empty = auditable === 0 ? `<p>${esc(t.auditNoPending)}</p>` : ''
  return `<form id="audit-runner"><label>${esc(t.auditRunPrompt(auditable))}
    <select name="auditor"><option value="claude">Claude Code</option><option value="codex">Codex</option><option value="traex">Traex</option><option value="omp">OMP</option></select></label>
    <input name="model" placeholder="${esc(t.auditModelPlaceholder)}"><input name="profile" placeholder="${esc(
      t.auditProfilePlaceholder
    )}">
    <button type="submit"${disabled}>${esc(t.auditRunButton)}</button> <output id="audit-progress" aria-live="polite"></output> ${empty}<small>${esc(
      t.auditPresetWarning
    )}</small></form>`
}

const agentSection = (
  pageItems: readonly StatusItem[],
  all: readonly StatusItem[],
  w: PageWindow,
  t: UiStrings
): string => {
  const hints = [...new Set(pageItems.map((item) => item.next))]
  const hintList = hints.length > 0 ? `<ul>${hints.map((hint) => `<li>${esc(hint)}</li>`).join('')}</ul>` : ''
  const rows = pageItems
    .map((item, index) => queueRow(item, { decideForm: false, explainForItem: false, head: null }, index, t))
    .join('')
  return `${auditControls(all, t)}<section aria-labelledby="agent-lane-title"><h2 id="agent-lane-title">${esc(
    t.routeTitle.agent
  )} (${w.total})</h2>${hintList}${queueTable('agent-lane-rows', caption('agent', w, t), rows, t.laneEmpty, t)}</section>`
}

const evidenceCell = (clause: UiClause): string => {
  const primary =
    clause.evidenceVerdict === 'pass'
      ? statusChip('ok', '✓', 'pass', 'fresh')
      : clause.evidenceVerdict === 'fail'
        ? statusChip('danger', '✗', 'fail')
        : clause.evidenceVerdict === 'pending'
          ? statusChip('warn', '●', 'pending')
          : statusChip('muted', '○', 'no evidence', 'no-evidence')
  const stale = clause.stale ? ` ${statusChip('warn', '⚠', 'stale', 'stale')}` : ''
  return `${primary}${stale}`
}

const clauseRow = (clause: UiClause): string => {
  const key = `${clause.specPath}#${clause.clauseId}`
  return `<tr data-clause="${esc(key)}"><td><a href="${esc(briefHref(clause.specPath, clause.clauseId))}">${esc(
    clause.clauseId
  )}</a> ${esc(clause.title)}</td><td>${riskBadge(clause.risk)}</td><td>${evidenceCell(clause)}</td></tr>`
}

const specsSection = (pageClauses: readonly UiClause[], w: PageWindow, t: UiStrings): string => {
  if (w.total === 0) {
    return `<section id="all-specs" aria-labelledby="all-specs-title"><h2 id="all-specs-title">${esc(
      t.routeTitle.specs
    )} (0)</h2><p>${esc(t.specsEmpty)}</p></section>`
  }
  const groups: { specPath: string; clauses: UiClause[] }[] = []
  for (const clause of pageClauses) {
    const current = groups.at(-1)
    if (current?.specPath === clause.specPath) current.clauses.push(clause)
    else groups.push({ specPath: clause.specPath, clauses: [clause] })
  }
  const bodies = groups
    .map(
      ({ specPath, clauses }) =>
        `<tbody data-spec="${esc(specPath)}"><tr><th colspan="3" scope="rowgroup"><code>${esc(specPath)}</code> ${esc(
          t.specsGroupCount(clauses.length)
        )}</th></tr>${clauses.map(clauseRow).join('')}</tbody>`
    )
    .join('')
  return `<section id="all-specs" aria-labelledby="all-specs-title"><h2 id="all-specs-title">${esc(
    t.routeTitle.specs
  )} (${w.total})</h2><table><caption>${esc(caption('specs', w, t))}</caption><thead><tr><th scope="col">${esc(
    t.colClause
  )}</th><th scope="col">${esc(t.colRisk)}</th><th scope="col">${esc(t.colEvidence)}</th></tr></thead>${bodies}</table></section>`
}

const decidedRow = (clause: UiClause, t: UiStrings): string => {
  const key = `${clause.specPath}#${clause.clauseId}`
  const state = clause.decisionVerdict === 'pass' ? statusChip('ok', '✓', 'pass') : statusChip('danger', '✗', 'fail')
  return `<tr data-row="${esc(key)}"><td>${esc(key)} ${esc(clause.title)}</td><td>${state}</td><td><a href="${esc(
    briefHref(clause.specPath, clause.clauseId)
  )}">${esc(t.briefLink)}</a></td></tr>`
}

const decidedSection = (pageClauses: readonly UiClause[], w: PageWindow, t: UiStrings): string => {
  const rows = pageClauses.map((clause) => decidedRow(clause, t)).join('')
  return `<section aria-labelledby="decided-title"><h2 id="decided-title">${esc(t.routeTitle.decisions)} (${
    w.total
  })</h2><table><caption>${esc(caption('decisions', w, t))}</caption><thead><tr><th scope="col">${esc(
    t.colClause
  )}</th><th scope="col">${esc(t.colVerdict)}</th><th scope="col">${esc(t.colBrief)}</th></tr></thead><tbody>${
    rows || `<tr><td colspan="3">${esc(t.decidedEmpty)}</td></tr>`
  }</tbody></table></section>`
}

export const renderConsoleFamilyPage = (input: ConsolePageInput): string => {
  const { route, snapshot } = input
  const t = uiStrings(input.lang ?? DEFAULT_UI_LANG)
  const interactive = route === 'queue' || route === 'agent'
  const win = (total: number): PageWindow => pageWindow(total, input.page, input.pageSize)
  let w: PageWindow
  let body: string
  if (route === 'queue') {
    const items = snapshot.status.items.filter((item) => item.lane === 'human')
    w = win(items.length)
    body = queueSection(items.slice(w.start, w.end), w, snapshot.head, t)
  } else if (route === 'agent') {
    const items = snapshot.status.items.filter((item) => item.lane === 'agent')
    w = win(items.length)
    body = agentSection(items.slice(w.start, w.end), snapshot.status.items, w, t)
  } else if (route === 'specs') {
    w = win(snapshot.clauses.length)
    body = specsSection(snapshot.clauses.slice(w.start, w.end), w, t)
  } else {
    const clauses = snapshot.clauses.filter((clause) => clause.decisionVerdict === 'pass' || clause.decisionVerdict === 'fail')
    w = win(clauses.length)
    body = decidedSection(clauses.slice(w.start, w.end), w, t)
  }
  const notice = input.auditResult !== undefined ? `<p id="audit-result">${esc(input.auditResult)}</p>` : ''
  const main = `<main id="main">${route === 'queue' ? summary(snapshot, t) : ''}${workspaceAlert(
    snapshot,
    route,
    t
  )}${route === 'queue' ? featureHealthSection(snapshot, t) : ''}${
    route === 'queue' ? explainControls(t) : ''
  }${notice}${body}${paginationNav(ROUTE_PATH[route], w, t)}${
    route === 'queue' ? uncoveredIntentSection(snapshot, t) : ''
  }</main>`
  return pageShell({
    title: 'urtext console',
    ...(interactive ? { csrfToken: input.csrfToken } : {}),
    header: header(snapshot, t),
    nav: appNav(route, w.page, t),
    main,
    strings: t,
    ...(interactive ? { script: consoleScript(t) } : {}),
  })
}

/** Frozen public API: the root route at default page size. */
export const renderConsolePage = (snapshot: UiSnapshot, csrfToken: string, auditResult?: string): string =>
  renderConsoleFamilyPage({
    route: 'queue',
    snapshot,
    csrfToken,
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE,
    ...(auditResult !== undefined ? { auditResult } : {}),
  })
