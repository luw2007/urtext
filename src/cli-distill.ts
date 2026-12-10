import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseCapabilities } from './capability.js'
import { baseline, baselineValidation, cluster, coverage as distillCoverage, discover, l2IntentReview, l2IntentReviewValidation, promote, runBaseline, validate } from './distill.js'
import { currentHead } from './review.js'
import { closeSandbox, createSandbox, listSandboxes, loadSandbox, type SandboxManifest } from './sandbox.js'
import { flowStatuses, runFlows } from './snapshot-flows.js'
import { snapshot, snapshotValidation, type SnapshotManifest } from './snapshot.js'

/** Reject flags a command does not define, instead of silently ignoring them. */
export const rejectUnknownFlags = (command: string, argv: string[], accepted: readonly string[]): boolean => {
  const unknown = argv.filter((arg) => arg.startsWith('--') && !accepted.includes(arg))
  if (unknown.length === 0) return false
  console.error(
    `[unknown_flag] \`urtext ${command}\` does not accept ${unknown.join(', ')}. Accepted: ${accepted.length > 0 ? accepted.join(', ') : '(no flags)'}.`
  )
  return true
}

export const runDistillCommand = (argv: string[], workspaceRoot: string): number => {
  const mode = argv[1]
  const facts = discover(workspaceRoot)
  // Every distill subcommand reports on the observed set, so an unreadable
  // language has to be disclosed once, here: otherwise `0 unowned observed
  // file(s)` reads as coverage when it means distill saw nothing at all.
  // stderr keeps `discover`/`cluster` JSON on stdout parseable.
  if (facts.observed.unsupportedFiles.length > 0) {
    const byExtension = new Map<string, number>()
    for (const path of facts.observed.unsupportedFiles) {
      const extension = path.slice(path.lastIndexOf('.'))
      byExtension.set(extension, (byExtension.get(extension) ?? 0) + 1)
    }
    const summary = [...byExtension]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([extension, count]) => `${extension} ×${count}`)
      .join(', ')
    console.error(
      `note: ${facts.observed.unsupportedFiles.length} file(s) in a language distill cannot classify (${summary}) — they are absent from the observed facts below, so an empty result is not evidence of coverage.`
    )
  }
  if (mode === 'discover') {
    console.log(JSON.stringify(facts, null, 2))
    return 0
  }
  if (mode === 'cluster') {
    console.log(JSON.stringify(cluster(facts, workspaceRoot), null, 2))
    return 0
  }
  if (mode === 'baseline') {
    const domains = cluster(facts, workspaceRoot)
    const manifest = baseline(facts, domains, workspaceRoot)
    if (argv[2] === 'validate') {
      const report = baselineValidation(facts, domains, manifest)
      for (const error of report.errors) console.error(`  ✗ ${error}`)
      if (report.errors.length > 0) return 1
      console.log(`Baseline is valid: ${manifest.groups.length} executable groups, ${manifest.gaps.length} gaps.`)
      return 0
    }
    if (argv[2] === 'run') {
      const evidence = runBaseline(manifest, workspaceRoot)
      const failures = evidence.groups.filter((group) => group.verdict === 'fail')
      console.log(`${evidence.groups.length - failures.length} pass, ${failures.length} fail`)
      return failures.length === 0 ? 0 : 1
    }
    console.log(JSON.stringify(manifest, null, 2))
    return 0
  }
  if (mode === 'l2') {
    const domains = cluster(facts, workspaceRoot)
    const observedBaseline = baseline(facts, domains, workspaceRoot)
    const review = l2IntentReview(facts, domains, observedBaseline, workspaceRoot)
    if (argv[2] === 'validate') {
      const report = l2IntentReviewValidation(facts, domains, observedBaseline, review, workspaceRoot)
      for (const error of report.errors) console.error(`  ✗ ${error}`)
      if (report.errors.length > 0) return 1
      console.log(`L2 review inventory is valid: ${review.domains.length} structural domains.`)
      return 0
    }
    console.log(JSON.stringify(review, null, 2))
    return 0
  }
  if (mode === 'snapshot') {
    const domains = cluster(facts, workspaceRoot)
    const manifestPath = join(workspaceRoot, '.urtext/distill/snapshot/manifest.json')
    if (argv[2] === 'flows') {
      if (argv[3] === undefined) {
        const statuses = flowStatuses(workspaceRoot, facts.workspaceHead)
        if (statuses.length === 0) {
          console.log('No snapshot flows declared.')
          return 0
        }
        for (const status of statuses) {
          console.log(`${status.declaration.id} ${status.declaration.domain} ${status.kind}`)
        }
        return 0
      }
      if (argv[3] === 'run') {
        // Routed asynchronously outside run(); see runFlowsCli.
        console.error('Usage: urtext distill snapshot flows [run [--domain <id>] [--flow <id>]]')
        return 1
      }
      console.error('Usage: urtext distill snapshot flows [run [--domain <id>] [--flow <id>]]')
      return 1
    }
    if (argv[2] === 'validate') {
      let manifest: SnapshotManifest
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SnapshotManifest
      } catch {
        console.error('  ✗ E1 persisted snapshot manifest is missing or has an invalid schema')
        return 1
      }
      const report = snapshotValidation(facts, domains, manifest, workspaceRoot)
      for (const error of report.errors) console.error(`  ✗ ${error}`)
      for (const domain of report.pending) console.log(`  … ${domain}`)
      for (const flow of report.pendingFlows) console.log(`  … ${flow}`)
      for (const capability of report.pendingCapabilities) console.log(`  … ${capability}`)
      if (report.errors.length > 0) return 1
      console.log(
        `Snapshot is valid: ${manifest.domains.length} domain(s), ${report.pending.length} pending, ${report.pendingFlows.length} pending flow(s), ${report.pendingCapabilities.length} pending capability(ies).`
      )
      return 0
    }
    if (argv[2] !== undefined) {
      console.error('Usage: urtext distill snapshot [validate|flows [run [--domain <id>] [--flow <id>]]]')
      return 1
    }
    let previous: SnapshotManifest | null = null
    try {
      previous = JSON.parse(readFileSync(manifestPath, 'utf8')) as SnapshotManifest
    } catch {
      // First generation marks every domain changed.
    }
    const manifest = snapshot(facts, domains, workspaceRoot)
    const previousHashes = new Map(previous?.domains.map((domain) => [domain.id, domain.filesetHash]) ?? [])
    const report = snapshotValidation(facts, domains, manifest, workspaceRoot)
    const pending = new Set(report.pending)
    for (const domain of manifest.domains) {
      const freshness = previousHashes.get(domain.id) === domain.filesetHash ? 'unchanged' : 'changed'
      console.log(`${domain.id}: ${freshness}, ${pending.has(domain.id) ? 'pending' : 'synthesized'}`)
    }
    const capabilityCount = parseCapabilities(workspaceRoot).capabilities.length
    console.log(
      `wrote ${manifest.domains.length} domain(s), ${capabilityCount} capability(ies): .urtext/distill/snapshot/manifest.json (+ facts.json, domains.json under .urtext/distill/)`
    )
    return 0
  }
  if (mode === 'coverage') {
    const report = distillCoverage(facts, workspaceRoot)
    for (const gap of report.missingEvidence) {
      console.log(`  ✗ ${gap.feature}: missing declared evidence ${gap.path}`)
    }
    for (const path of report.unownedObservedFiles) {
      console.log(`  ? unowned observed file ${path}`)
    }
    const listed = report.missingEvidence.length + report.unownedObservedFiles.length
    console.log(`${listed > 0 ? '\n' : ''}${report.missingEvidence.length} missing declaration(s), ${report.unownedObservedFiles.length} unowned observed file(s)`)
    return 0
  }
  if (mode === 'validate') {
    const report = validate(facts, workspaceRoot)
    for (const error of report.errors) {
      console.log(`  ✗ ${error.feature}: [${error.kind}] ${error.path}`)
    }
    if (report.errors.length > 0) {
      console.error(`\n${report.errors.length} distill validation failure(s).`)
      return 1
    }
    console.log('Distill declarations are valid.')
    return 0
  }
  if (mode === 'promote') {
    const draft = argv[2]
    const targetFlag = argv.indexOf('--target')
    const target = targetFlag >= 0 ? argv[targetFlag + 1] : undefined
    if (!draft || !target || !argv.includes('--confirm')) {
      console.error('Usage: urtext distill promote <draft> --target <feature> --confirm')
      return 1
    }
    try {
      const report = promote(workspaceRoot, draft, target, true)
      console.log(`promoted: ${report.promoted.join(', ') || '(none)'}`)
      console.log(`retained: ${report.retained.join(', ') || '(none)'}`)
      return 0
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  console.error('Usage: urtext distill <discover|coverage|validate|cluster|baseline [validate|run]|l2 [validate]|snapshot [validate|flows [run]]|promote>')
  return 1
}

/** `distill snapshot flows run` records real-timed casts, so like `ui` it is
 * async and lives outside the synchronous `run` (which closes the db in a
 * finally). User-facing output and exit semantics are unchanged. */
export const runFlowsCli = async (argv: string[]): Promise<number> => {
  const workspaceRoot = process.cwd()
  if (rejectUnknownFlags('distill snapshot flows run', argv, ['--domain', '--flow'])) return 1
  const domainFlag = argv.indexOf('--domain')
  const flowFlag = argv.indexOf('--flow')
  const domain = domainFlag >= 0 ? argv[domainFlag + 1] : undefined
  const flow = flowFlag >= 0 ? argv[flowFlag + 1] : undefined
  if ((domainFlag >= 0 && !domain) || (flowFlag >= 0 && !flow)) {
    console.error('Usage: urtext distill snapshot flows run [--domain <id>] [--flow <id>]')
    return 1
  }
  const facts = discover(workspaceRoot)
  const records = await runFlows(workspaceRoot, facts.workspaceHead, {
    ...(domain !== undefined ? { domain } : {}),
    ...(flow !== undefined ? { flow } : {}),
  })
  if (records.length === 0) {
    // Silence would read as "ran and everything passed". A filter that matched
    // nothing is a failure of the request, not an empty success: the operator
    // named a flow and it did not run.
    const filters = [
      domain !== undefined ? `--domain ${domain}` : null,
      flow !== undefined ? `--flow ${flow}` : null,
    ].filter((part): part is string => part !== null)
    if (filters.length === 0) {
      console.log('No snapshot flows declared — nothing to run.')
      return 0
    }
    console.error(`No snapshot flow matches ${filters.join(' ')} — see \`urtext distill snapshot flows\`.`)
    return 1
  }
  for (const record of records) {
    console.log(`${record.id} ${record.exitCode === 0 ? 'pass' : `failed(${record.exitCode})`}`)
  }
  return records.some((record) => record.exitCode !== 0) ? 1 : 0
}

/** `sandbox` creates/removes Git worktrees and `open` serves a page for the
 * whole session, so like `ui` it is async and lives outside the synchronous
 * `run` (which opens and closes the registry db it does not need). */
export const runSandboxCli = async (argv: string[]): Promise<number> => {
  const workspaceRoot = process.cwd()
  if (rejectUnknownFlags('sandbox', argv, [])) return 1
  const mode = argv[0]
  const usage = 'Usage: urtext sandbox create | list | close <id> | open <id>'

  if (mode === 'create') {
    try {
      const manifest = createSandbox(workspaceRoot, currentHead(workspaceRoot))
      console.log(`${manifest.id} ${manifest.head.slice(0, 7)} ${manifest.flows.length} flows`)
      return 0
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }

  if (mode === 'list') {
    const summaries = listSandboxes(workspaceRoot)
    if (summaries.length === 0) {
      console.log('No sandboxes — create one with `urtext sandbox create`.')
      return 0
    }
    for (const summary of summaries) {
      console.log(
        `${summary.id} ${summary.head.slice(0, 7)} ${summary.exists ? 'exists' : 'missing'} ${summary.flows.length} flows`
      )
    }
    return 0
  }

  const id = argv[1]
  if (mode !== 'close' && mode !== 'open') {
    console.error(usage)
    return 1
  }
  if (id === undefined) {
    console.error(usage)
    return 1
  }

  if (mode === 'close') {
    // Split before calling: a mistyped id and a worktree Git would not release
    // need opposite responses, and `closeSandbox` reports both as false.
    const closing = loadSandbox(workspaceRoot, id)
    if (closing === null) {
      console.error(`no such sandbox: ${id}`)
      return 1
    }
    if (!closeSandbox(workspaceRoot, id)) {
      console.error(
        `sandbox ${id} is still open: its worktree at ${closing.worktreePath} could not be removed — close anything holding it, then retry.`
      )
      return 1
    }
    console.log(`closed ${id}`)
    return 0
  }

  {
    const manifest = loadSandbox(workspaceRoot, id)
    if (manifest === null) {
      console.error(`no such sandbox: ${id}`)
      return 1
    }
    let start: (root: string, manifest: SandboxManifest) => Promise<{ url: string; close: () => void }>
    try {
      // Indirect specifier: the interactive server is separately owned, and
      // create/list/close must keep working when it is absent.
      const serverModule = './sandbox-server.js'
      ;({ startSandboxServer: start } = (await import(serverModule)) as {
        startSandboxServer: (root: string, manifest: SandboxManifest) => Promise<{ url: string; close: () => void }>
      })
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
    const handle = await start(workspaceRoot, manifest)
    console.log(`sandbox: ${handle.url}  (Ctrl-C to quit)`)
    const { promise } = Promise.withResolvers<number>()
    process.on('SIGINT', () => {
      // Ctrl-C ends the session, not the sandbox: the pinned worktree and its
      // manifest survive until an explicit `close`.
      handle.close()
      process.exit(0)
    })
    return promise
  }
}
