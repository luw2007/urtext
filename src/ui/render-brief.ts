/**
 * S3 detail/error renderer (urtext-20260724-ui-redesign §3.2/§5/§6.2). Pure
 * string builders over the frozen `BriefPageInput` contract — no DOM, no
 * client state beyond the delegated brief-script listener.
 */
import type { BriefMapping } from '../brief.js'
import { briefScript } from './brief-script.js'
import type {
  BriefPageInput,
  RequirementBindingView,
  SpecImpactView,
  UiRenderConfig,
} from './contracts.js'
import { approvalSemantics, briefHref, esc, pageShell, riskBadge, statusChip } from './html.js'
import { DEFAULT_UI_LANG, uiStrings, type UiLang, type UiStrings } from './strings.js'

const clauseKey = (target: { specPath: string; clauseId: string }): string => `${target.specPath}#${target.clauseId}`

const oracleMeta = (view: SpecImpactView): string =>
  `<p>HEAD <code>${esc(view.head ?? '—')}</code> · oracle: ${esc(view.oracleKind ?? '—')}${
    view.oracleRef !== null ? ` <code>${esc(view.oracleRef)}</code>` : ''
  }</p>`

const evidenceChip = (view: SpecImpactView, t: UiStrings): string => {
  const stale = `<span data-tone="warn" data-state="stale">${t.evidenceStale}</span>`
  if (!view.hasEvidence) {
    const missing = `<span data-tone="muted" data-state="no-evidence">${t.evidenceMissing}</span>`
    return view.stale ? `${missing} ${stale}` : missing
  }
  return view.stale ? stale : `<span data-tone="ok" data-state="fresh">${t.evidenceFresh}</span>`
}

const resolvedRequirementBindingsHtml = (
  bindings: readonly RequirementBindingView[],
  t: UiStrings
): string => {
  const resolved = bindings.filter(
    (binding): binding is Extract<RequirementBindingView, { state: 'resolved' }> =>
      binding.state === 'resolved'
  )
  if (resolved.length === 0) return ''
  const items = resolved
    .map((binding) => {
      const key = `${binding.target.specPath}#${binding.target.reqId}`
      return `<li data-state="req-resolved"><code>${esc(key)}</code> ${esc(binding.target.title)}</li>`
    })
    .join('')
  return `<section data-section="requirement-bindings" aria-labelledby="requirement-bindings-title"><h2 id="requirement-bindings-title">${esc(
    t.requirementBindingsTitle
  )}</h2><ul>${items}</ul></section>`
}

const brokenRequirementBindingsHtml = (
  bindings: readonly RequirementBindingView[],
  t: UiStrings
): string => {
  const broken = bindings.filter(
    (binding): binding is Exclude<RequirementBindingView, { state: 'resolved' }> =>
      binding.state !== 'resolved'
  )
  if (broken.length === 0) return ''
  const items = broken
    .map((binding) => {
      if (binding.state === 'dangling') {
        return `<li data-state="req-dangling">${statusChip('danger', '✗', 'broken')} <code>${esc(
          binding.rawTarget
        )}</code> — ${esc(t.requirementDangling)}</li>`
      }
      const candidates = binding.candidates
        .map(
          (candidate) =>
            `${candidate.specPath}#${candidate.reqId} ${candidate.title}`
        )
        .join('；')
      return `<li data-state="req-ambiguous">${statusChip('danger', '✗', 'broken')} <code>${esc(
        binding.rawTarget
      )}</code> — ${esc(t.requirementAmbiguous(candidates))}</li>`
    })
    .join('')
  return `<section data-section="requirement-bindings" aria-labelledby="requirement-bindings-title"><h2 id="requirement-bindings-title">${esc(
    t.requirementBindingsTitle
  )}</h2><ul>${items}</ul></section>`
}

const mappedStatus = (view: SpecImpactView, t: UiStrings): string =>
  view.mappings.length === 0 ? t.mappingsNone : esc(t.mappingsCount(view.mappings.length))

const dependentsHtml = (view: SpecImpactView, t: UiStrings): string =>
  view.dependents.length === 0
    ? esc(t.dependentsNone)
    : `<ul>${view.dependents
        .map((dependent) => {
          const key = clauseKey(dependent)
          const state = dependent.stale ? 'dependent-stale' : 'dependent-current'
          const label = dependent.stale ? 'stale' : dependent.evidenceVerdict
          return `<li data-state="${state}"><a href="${esc(briefHref(dependent.specPath, dependent.clauseId))}">${esc(key)}</a> ${esc(dependent.title)} — ${esc(label)}</li>`
        })
        .join('')}</ul>`

const neighborItem = (neighbor: SpecImpactView['refs'][number]): string => {
  const state = neighbor.stale ? 'neighbor-stale' : 'neighbor-current'
  const label = neighbor.stale ? 'stale' : neighbor.evidenceVerdict
  return `<li data-state="${state}"><a href="${esc(
    briefHref(neighbor.specPath, neighbor.clauseId)
  )}">${esc(clauseKey(neighbor))}</a> ${esc(neighbor.title)} — ${esc(label)}</li>`
}

const neighborColumn = (slot: string, heading: string, items: string[], empty: string): string =>
  `<div data-neighbor="${esc(slot)}"><h3>${esc(heading)}</h3>${
    items.length === 0 ? `<p data-state="neighborhood-empty">${esc(empty)}</p>` : `<ul>${items.join('')}</ul>`
  }</div>`

const neighborhoodSection = (view: SpecImpactView, t: UiStrings): string => {
  const defended = view.requirementBindings
    .filter(
      (binding): binding is Extract<RequirementBindingView, { state: 'resolved' }> =>
        binding.state === 'resolved'
    )
    .map(
      (binding) =>
        `<li data-state="neighbor-req"><code>${esc(
          `${binding.target.specPath}#${binding.target.reqId}`
        )}</code> ${esc(binding.target.title)}</li>`
    )
  const self = `<div data-neighbor="self"><h3>${esc(t.neighborSelf)}</h3><p><code>${esc(
    clauseKey(view.target)
  )}</code> ${riskBadge(view.risk)}</p></div>`
  return `<section data-section="neighborhood" aria-labelledby="neighborhood-title"><h2 id="neighborhood-title">${esc(
    t.neighborhoodTitle
  )}</h2><div data-neighborhood>${neighborColumn(
    'reqs',
    t.neighborRequirements,
    defended,
    t.neighborRequirementsEmpty
  )}${self}${neighborColumn(
    'refs',
    t.neighborRefs,
    view.refs.map(neighborItem),
    t.neighborRefsEmpty
  )}${neighborColumn(
    'dependents',
    t.neighborDependents,
    view.oneHopDependents.map(neighborItem),
    t.neighborDependentsEmpty
  )}</div><p><small>${esc(t.neighborhoodNote(view.dependents.length))}</small></p></section>`
}

/** Classifies one raw (unescaped) diff line by its leading ASCII marker
 * before it is escaped for display (§3.2 pt.5). */
const classifyDiffLine = (line: string): 'diff-hunk' | 'diff-add' | 'diff-del' | null =>
  line.startsWith('@@') ? 'diff-hunk' : line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : null

const diffLineCounts = (diff: string): { added: number; removed: number } =>
  diff.split('\n').reduce(
    (acc, line) => {
      const cls = classifyDiffLine(line)
      return cls === 'diff-add'
        ? { ...acc, added: acc.added + 1 }
        : cls === 'diff-del'
          ? { ...acc, removed: acc.removed + 1 }
          : acc
    },
    { added: 0, removed: 0 }
  )

const renderDiffBody = (diff: string, config: UiRenderConfig): { html: string; truncated: boolean; total: number } => {
  const lines = diff.split('\n')
  const truncated = lines.length > config.diffDisplayMaxLines
  const shown = truncated ? lines.slice(0, config.diffDisplayMaxLines) : lines
  const html = shown
    .map((line) => {
      const cls = classifyDiffLine(line)
      return cls !== null ? `<span class="${cls}">${esc(line)}</span>` : esc(line)
    })
    .join('\n')
  return { html, truncated, total: lines.length }
}

const renderMappingDiff = (
  mapping: BriefMapping,
  index: number,
  risk: 'low' | 'high',
  config: UiRenderConfig,
  t: UiStrings
): string => {
  const range = `${mapping.filePath}:${mapping.lineStart}-${mapping.lineEnd}`
  const titleId = `blame-diff-${index}-title`
  if (mapping.diffError !== null) {
    return `<section data-section="blame-diff-error"><h3 id="${titleId}">${esc(range)}</h3><p>${esc(mapping.diffError)}</p></section>`
  }
  if (mapping.diff === null) {
    return `<section data-section="blame-diff-empty"><h3 id="${titleId}">${esc(range)}</h3><p>${esc(
      t.diffUnchanged
    )}</p></section>`
  }
  const { added, removed } = diffLineCounts(mapping.diff)
  const { html, truncated, total } = renderDiffBody(mapping.diff, config)
  const open = risk === 'high' || total <= config.diffOpenMaxLines
  return `<details data-section="blame-diff"${open ? ' open' : ''}>
<summary id="${titleId}">${esc(range)} · baseline ${esc(mapping.commitSha.slice(0, 7))} · <span data-tone="ok">+${added}</span> <span data-tone="danger">−${removed}</span></summary>
<pre${truncated ? ' data-state="diff-truncated"' : ''}>${html}</pre>${
    truncated
      ? `<p data-state="diff-truncated">${esc(t.diffTruncated(config.diffDisplayMaxLines, total))}</p>`
      : ''
  }
</details>`
}

const reviewSection = (input: BriefPageInput, t: UiStrings): string => {
  const fileList = input.facts.files.length > 0 ? input.facts.files.join('、') : t.reviewNoMappedFiles
  return `<section aria-labelledby="review-title">
<h3 id="review-title">${esc(t.reviewTitle(input.facts.title))}</h3>
<p>${t.reviewSummary(`<code>${esc(fileList)}</code>`, input.facts.dependents)}</p>
<form id="review-form" data-key="${esc(input.key)}" data-brief="${esc(input.briefHash)}">
<label for="review-note">${esc(t.reviewNoteLabel)}</label>
<textarea id="review-note" name="note"></textarea>
<p data-state="approval-semantics"><small>${esc(approvalSemantics(input.view.head, t))}</small></p>
<button type="submit" data-v="approve">${esc(t.approve)}</button>
<button type="submit" data-v="reject">${esc(t.reject)}</button>
<output id="review-msg" aria-live="polite"></output>
</form>
</section>`
}

const explainSection = (input: BriefPageInput, t: UiStrings): string =>
  `<section id="explain" aria-labelledby="explain-title" data-explain-key="${esc(input.key)}">
<h2 id="explain-title">${esc(t.explainTitle)}</h2>
<label for="explain-auditor">${esc(t.explainClientLabel)}</label>
<select id="explain-auditor"><option value="omp" selected>OMP</option><option value="claude">Claude Code</option><option value="codex">Codex</option><option value="traex">Traex</option></select>
<label for="explain-model">${esc(t.explainModelLabel)}</label>
<input id="explain-model" value="deepseek/deepseek-v4-flash">
<button type="button" id="explain-btn">${esc(t.explainClauseButton)}</button>
<output id="explain-out" aria-live="polite"></output>
<p><small>${esc(t.explainClauseNote)}</small></p>
</section>`

const briefNav = (view: SpecImpactView, t: UiStrings): string => {
  const previous = view.navigation.previous
  const next = view.navigation.next
  const navPrev = previous
    ? `<a rel="prev" href="${esc(briefHref(previous.specPath, previous.clauseId))}">${esc(t.previousClause)}</a>`
    : `<span aria-disabled="true">${esc(t.previousClause)}</span>`
  const navNext = next
    ? `<a rel="next" href="${esc(briefHref(next.specPath, next.clauseId))}">${esc(t.nextClause)}</a>`
    : `<span aria-disabled="true">${esc(t.nextClause)}</span>`
  return `<nav data-nav="page" aria-label="${esc(t.navLabel)}"><a href="/">← console</a> · <a href="/specs">${esc(
    t.allSpecsLink
  )}</a> · <a href="${esc(briefHref(view.target.specPath, view.target.clauseId))}">${esc(
    t.refresh
  )}</a> · ${navPrev} · ${navNext}</nav>`
}

/** Renders the clause detail page (§3.2). `input.config` is mandatory — the
 * renderer never reads the environment or falls back to defaults itself. */
export const renderBriefPage = (input: BriefPageInput): string => {
  const { view } = input
  const t = uiStrings(input.lang ?? DEFAULT_UI_LANG)
  const key = clauseKey(view.target)
  const titlePrefix = `${key} `
  const titleText = input.facts.title.startsWith(titlePrefix) ? input.facts.title.slice(titlePrefix.length) : input.facts.title
  const header = `<header>
<h1 id="brief-title"><code>${esc(key)}</code> ${esc(titleText)}</h1>
${riskBadge(view.risk)}
${oracleMeta(view)}
</header>`
  const main = `<main id="main">
<section id="spec-impact" aria-label="Spec impact">
<p>${evidenceChip(view, t)}</p>
${resolvedRequirementBindingsHtml(view.requirementBindings, t)}
${neighborhoodSection(view, t)}
<section data-section="mappings" aria-labelledby="mappings-title"><h2 id="mappings-title">${esc(
    t.mappingsTitle
  )}</h2><p>${mappedStatus(view, t)}</p></section>
<section data-section="stale-dependencies" aria-labelledby="stale-dependencies-title"><h2 id="stale-dependencies-title">${esc(
    t.staleDependenciesTitle
  )}</h2>${dependentsHtml(view, t)}<p>${esc(t.relatedTasks(view.impact.affectedTasks.length))}</p></section>
${view.mappings.length > 0 ? `<h2>${esc(t.blameDiffTitle)}</h2>` : ''}
${view.mappings.map((mapping, index) => renderMappingDiff(mapping, index, view.risk, input.config, t)).join('')}
</section>
<details aria-labelledby="raw-brief-title"><summary id="raw-brief-title">${esc(
    t.rawBriefTitle
  )}</summary><pre>${esc(input.text)}</pre></details>
${explainSection(input, t)}
${input.reviewable ? reviewSection(input, t) : ''}
</main>`
  return pageShell({
    title: 'urtext brief',
    csrfToken: input.csrfToken,
    header,
    nav: briefNav(view, t),
    main,
    strings: t,
    script: `<script>${briefScript(t)}</script>`,
  })
}

/** Fail-closed error page (404/409): same shell, no risk badge, no controls
 * (§3.2 pt.9). */
export const renderBriefErrorPage = (
  message: string,
  requirementBindings: readonly RequirementBindingView[] = [],
  lang: UiLang = DEFAULT_UI_LANG
): string => {
  const t = uiStrings(lang)
  return pageShell({
    title: 'urtext brief error',
    header: `<header><h1 id="error-title">${esc(t.briefErrorTitle)}</h1></header>`,
    nav: `<nav data-nav="page" aria-label="${esc(t.navLabel)}"><a href="/">← console</a> · <a href="/specs">${esc(
      t.allSpecsLink
    )}</a> · <a href="/">${esc(t.refresh)}</a></nav>`,
    main: `<main id="main"><p role="alert" data-state="error">${esc(message)}</p>${brokenRequirementBindingsHtml(
      requirementBindings,
      t
    )}</main>`,
    strings: t,
  })
}
