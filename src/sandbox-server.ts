/**
 * Interactive sandbox server behind `urtext sandbox open`. A foreground,
 * loopback-bound HTTP page that lets a human rerun *declared* flows inside an
 * ephemeral worktree pinned at a recorded SHA, watch the recorded demo, and
 * open the captured artifacts.
 *
 * Frozen surface: see .dispatch/SANDBOX-CONTRACT.md. Three hard boundaries
 * this module exists to defend (FR011):
 *
 * 1. **No command comes from HTTP.** The only thing a request can influence is
 *    *which declared flow id* is passed to `runSandboxFlows`, and only when
 *    that id is already present in `manifest.flows`. There is no shell, no
 *    argv construction, and no path-to-command mapping anywhere below.
 * 2. **No evidence escape.** `/files/` serves only regular files whose
 *    canonical path is contained in the sandbox's own
 *    `.urtext/distill/snapshot/` directory — never a source file, never a
 *    directory, never through a symlink.
 * 3. **No drive-by access.** Loopback-only Host, an unguessable per-server
 *    path token on every route, a per-server CSRF header on every POST, an
 *    exact `application/json` media type, and a byte-accurate body cap.
 *
 * Isolation here is Git checkout isolation, not VM/container/network
 * isolation; the dashboard says so in the page itself rather than letting the
 * viewer infer a stronger claim than the tool makes.
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'

import type { SandboxFlowView, SandboxManifest } from './sandbox.js'
import { runSandboxFlows, sandboxFlows } from './sandbox.js'
export interface SandboxServerHandle {
  url: string
  close: () => void
}

const MAX_BODY_BYTES = 4096
/** Every served file must canonically live under this subtree of the worktree. */
const EVIDENCE_ROOT = '.urtext/distill/snapshot'

/* ------------------------------------------------------------------ *
 * request hardening
 * ------------------------------------------------------------------ */

/** The bound TCP port, or null when the address is a pipe/not yet listening. */
const serverPort = (server: Server): number | null => {
  const addr = server.address()
  return addr !== null && typeof addr === 'object' ? addr.port : null
}

const isLoopbackHost = (headers: IncomingMessage['headers'], port: number): boolean => {
  const host = String(headers.host ?? '')
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

/** Absent or loopback Origin only; a cross-site page never reaches a handler. */
const isAllowedOrigin = (headers: IncomingMessage['headers'], port: number): boolean => {
  const origin = headers.origin
  if (origin === undefined) return true
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`
}

/** Length-checked constant-time comparison for the path token and CSRF token. */
const secretEquals = (actual: unknown, expected: string): boolean => {
  if (typeof actual !== 'string') return false
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** RFC 7231 token / quoted-string grammar, restricted to `content-type` params. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const QUOTED = /^"(?:[^"\\]|\\.)*"$/

/**
 * Exact, case-insensitive `application/json` with well-formed parameters — no
 * substring match, and the header must appear exactly once (Node drops
 * duplicate content-type lines from `req.headers`, so duplicates are counted
 * from `rawHeaders`).
 */
const isExactJsonContentType = (req: IncomingMessage): boolean => {
  let occurrences = 0
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if ((req.rawHeaders[i] ?? '').toLowerCase() === 'content-type') occurrences++
  }
  if (occurrences !== 1) return false
  const raw = req.headers['content-type']
  if (typeof raw !== 'string') return false
  const parts = raw.split(';')
  if ((parts[0] ?? '').trim().toLowerCase() !== 'application/json') return false
  for (const param of parts.slice(1)) {
    const trimmed = param.trim()
    const eq = trimmed.indexOf('=')
    if (eq <= 0) return false
    const name = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (!TOKEN.test(name)) return false
    if (!TOKEN.test(value) && !QUOTED.test(value)) return false
  }
  return true
}

/**
 * Reads the body up to `MAX_BODY_BYTES` counted in real HTTP bytes (never JS
 * string length). Exceeding the cap stops immediately without concatenating,
 * parsing, or dispatching.
 */
const readBodyWithCap = async (req: IncomingMessage): Promise<{ ok: true; text: string } | { ok: false }> => {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const size = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk)
    total += size
    if (total > MAX_BODY_BYTES) return { ok: false }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') }
}

/**
 * The run body must be *exactly* `{"flow": "<id>"}` — a plain object with that
 * one own key and a string value. An extra key, a nested object, an array, or
 * a bare string is rejected rather than coerced, because the only field this
 * server reads is the one it is willing to defend.
 */
const parseRunBody = (input: unknown): string | null => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const keys = Object.keys(input)
  if (keys.length !== 1 || keys[0] !== 'flow') return null
  const flow = (input as { flow: unknown }).flow
  return typeof flow === 'string' ? flow : null
}

/* ------------------------------------------------------------------ *
 * evidence-only file resolution
 * ------------------------------------------------------------------ */

/**
 * Resolve a URL-supplied relative path to a regular file inside the sandbox's
 * recorded evidence, or null. Rejects, in order: undecodable escapes, NUL,
 * absolute paths, empty/`.`/`..` segments, embedded separators, any symlinked
 * component, a canonical path outside the evidence root, and anything that is
 * not a regular file (directories included).
 */
const resolveEvidenceFile = (worktreePath: string, rawPath: string): string | null => {
  if (rawPath === '') return null
  let base: string
  try {
    base = realpathSync(join(worktreePath, EVIDENCE_ROOT))
  } catch {
    return null
  }
  const segments: string[] = []
  for (const raw of rawPath.split('/')) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (segment === '' || segment === '.' || segment === '..') return null
    if (segment.includes('\0') || segment.includes('/') || segment.includes('\\')) return null
    if (isAbsolute(segment)) return null
    segments.push(segment)
  }
  if (segments.length === 0) return null

  // Walk component by component so an intermediate symlink is refused outright
  // rather than being silently followed to a path that happens to be contained.
  let current = base
  for (const segment of segments) {
    current = join(current, segment)
    let stats
    try {
      stats = lstatSync(current)
    } catch {
      return null
    }
    if (stats.isSymbolicLink()) return null
  }
  if (!lstatSync(current).isFile()) return null

  const canonical = resolve(current)
  if (canonical !== base && !canonical.startsWith(base + sep)) return null
  return canonical
}

const contentTypeFor = (path: string): string => {
  const lower = path.toLowerCase()
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8'
  if (
    lower.endsWith('.txt') ||
    lower.endsWith('.md') ||
    lower.endsWith('.cast') ||
    lower.endsWith('.json') ||
    lower.endsWith('.log')
  ) {
    return 'text/plain; charset=utf-8'
  }
  return 'application/octet-stream'
}

/* ------------------------------------------------------------------ *
 * dashboard projection
 * ------------------------------------------------------------------ */

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** Workspace-relative evidence path → same-origin `/files/` URL, or null. */
const filesUrl = (token: string, workspaceRelative: string): string | null => {
  const prefix = `${EVIDENCE_ROOT}/`
  if (!workspaceRelative.startsWith(prefix)) return null
  const rest = workspaceRelative.slice(prefix.length)
  if (rest === '') return null
  return `/${token}/files/${rest.split('/').map((part) => encodeURIComponent(part)).join('/')}`
}

const artifactUrl = (token: string, view: SandboxFlowView, artifactPath: string): string =>
  filesUrl(
    token,
    `${EVIDENCE_ROOT}/${encodeURIComponent(view.domain)}/flows/${view.id}/artifacts/${artifactPath}`
  ) ?? '#'

const STYLE = [
  ':root { color-scheme: dark }',
  'body { margin: 0; background: #0b0d10; color: #d8dee9;',
  '  font: 14px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace }',
  'main { max-width: 96ch; margin: 0 auto; padding: 2rem 1.25rem }',
  'h1 { font-size: 1.15rem; margin: 0 0 .25rem }',
  'h2 { font-size: .95rem; margin: 0 0 .35rem }',
  '.meta { color: #7b8794; font-size: .8rem; margin: 0 0 1rem }',
  '.meta code, .flow code { color: #a3be8c }',
  '.disclaimer { border: 1px solid #4a3a1c; background: #17140c; color: #d8c48a;',
  '  border-radius: 6px; padding: .75rem 1rem; margin: 0 0 1.5rem; font-size: .8rem }',
  '.flow { border: 1px solid #1c2430; border-radius: 6px; padding: 1rem; margin: 0 0 1rem }',
  '.bar { display: flex; align-items: center; gap: .75rem; margin: .5rem 0 }',
  'button { font: inherit; color: #0b0d10; background: #88c0d0; border: 0;',
  '  border-radius: 4px; padding: .3rem .9rem; cursor: pointer }',
  'button:hover { background: #a3d3e0 }',
  'button[disabled] { background: #3b4652; color: #7b8794; cursor: progress }',
  '.status { font-size: .8rem; color: #7b8794 }',
  'ul { margin: .35rem 0; padding-left: 1.25rem; font-size: .8rem }',
  'a { color: #88c0d0 }',
  'iframe { width: 100%; height: 26em; border: 1px solid #1c2430; border-radius: 6px;',
  '  background: #05070a; margin-top: .5rem }',
  'footer { color: #4c566a; font-size: .75rem; margin-top: 1.5rem }',
].join('\n')

const SCRIPT = [
  "const csrf = document.body.getAttribute('data-csrf');",
  "const runUrl = document.body.getAttribute('data-run-url');",
  "const out = document.getElementById('result');",
  "for (const button of document.querySelectorAll('button[data-flow]')) {",
  "  button.addEventListener('click', () => {",
  "    const flow = button.getAttribute('data-flow');",
  '    button.disabled = true;',
  "    out.textContent = 'running ' + flow + '…';",
  '    fetch(runUrl, {',
  "      method: 'POST',",
  "      headers: { 'content-type': 'application/json', 'x-sandbox-csrf': csrf },",
  '      body: JSON.stringify({ flow: flow })',
  '    }).then((response) => response.json().then((body) => ({ ok: response.ok, body: body })))',
  '      .then((result) => {',
  '        button.disabled = false;',
  "        out.textContent = JSON.stringify(result.body, null, 2);",
  '        if (result.ok) location.reload();',
  '      })',
  '      .catch((error) => {',
  '        button.disabled = false;',
  "        out.textContent = 'request failed: ' + error;",
  '      });',
  '  });',
  '}',
].join('\n')

const renderFlow = (token: string, view: SandboxFlowView): string => {
  const demo = view.demoPath === null ? null : filesUrl(token, view.demoPath)
  const lines = [
    '<section class="flow">',
    `<h2>${escapeHtml(`${view.id} ${view.title}`)}</h2>`,
    `<p class="status">domain <code>${escapeHtml(view.domain)}</code> · status <code data-status="${escapeHtml(view.id)}">${escapeHtml(view.status)}</code></p>`,
    '<div class="bar">',
    `<button type="button" data-flow="${escapeHtml(view.id)}">Run ${escapeHtml(view.id)}</button>`,
    '<span class="status">reruns this declared flow inside the pinned worktree</span>',
    '</div>',
  ]
  if (view.artifacts.length === 0) {
    lines.push('<p class="status">no recorded artifacts</p>')
  } else {
    lines.push('<p class="status">artifacts</p>', '<ul>')
    for (const artifact of view.artifacts) {
      lines.push(
        `<li><a href="${escapeHtml(artifactUrl(token, view, artifact.path))}">${escapeHtml(artifact.path)}</a> <code>${escapeHtml(artifact.sha256.slice(0, 12))}</code></li>`
      )
    }
    lines.push('</ul>')
  }
  if (demo !== null) {
    lines.push(
      `<p class="status">recorded demo · <a href="${escapeHtml(demo)}">open</a></p>`,
      `<iframe src="${escapeHtml(demo)}" title="${escapeHtml(`${view.id} recorded demo`)}"></iframe>`
    )
  } else {
    lines.push('<p class="status">no recorded demo for this flow</p>')
  }
  lines.push('</section>')
  return lines.join('\n')
}

const renderDashboard = (
  token: string,
  csrfToken: string,
  manifest: SandboxManifest,
  views: SandboxFlowView[]
): string =>
  [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(`sandbox ${manifest.id}`)}</title>`,
    '<style>',
    STYLE,
    '</style>',
    '</head>',
    `<body data-sandbox="${escapeHtml(manifest.id)}" data-csrf="${escapeHtml(csrfToken)}" data-run-url="${escapeHtml(`/${token}/run`)}">`,
    '<main>',
    `<h1>sandbox ${escapeHtml(manifest.id)}</h1>`,
    `<p class="meta">pinned head <code>${escapeHtml(manifest.head)}</code> · <code>${escapeHtml(manifest.head.slice(0, 7))}</code> · ${views.length} declared flow(s)</p>`,
    '<p class="disclaimer">',
    'Isolation disclaimer: this sandbox is an ephemeral local git worktree checked out at the pinned',
    'revision above. Isolation is Git checkout isolation, not VM, container, or network isolation.',
    'It does not mirror production, provisions no services, and injects no seed data — only the flows',
    'declared in <code>snapshot-flows.md</code> can be rerun here, and each flow script owns every',
    'service or data action it performs. The source workspace, its remote, and its refs are untouched.',
    '</p>',
    views.length === 0
      ? '<p class="status">No flows are declared for this sandbox; there is nothing to run.</p>'
      : views.map((view) => renderFlow(token, view)).join('\n'),
    '<h2>Last run</h2>',
    '<pre id="result" class="status">no run in this page session</pre>',
    '<footer>Local loopback control surface. Closing it removes nothing: use <code>urtext sandbox close</code>.</footer>',
    '</main>',
    '<script>',
    SCRIPT,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n')

/* ------------------------------------------------------------------ *
 * server
 * ------------------------------------------------------------------ */

export const startSandboxServer = (
  workspaceRoot: string,
  manifest: SandboxManifest
): Promise<SandboxServerHandle> => {
  void workspaceRoot
  const pathToken = randomBytes(16).toString('hex')
  const csrfToken = randomBytes(16).toString('hex')
  let running = false

  const server: Server = createServer((req, res) => {
    void (async () => {
      const text = (code: number, body: string) => {
        res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(body)
      }
      const json = (code: number, obj: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      try {
        const port = serverPort(server)
        if (port === null) {
          json(500, { error: 'server not listening' })
          return
        }
        if (!isLoopbackHost(req.headers, port)) {
          json(403, { error: 'forbidden host' })
          return
        }
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
        const method = req.method ?? 'GET'
        const segments = url.pathname.split('/').slice(1)
        // Every route is token-gated; a wrong or missing token is indistinguishable
        // from a nonexistent path.
        if (!secretEquals(segments[0], pathToken)) {
          text(404, 'not found')
          return
        }
        const rest = segments.slice(1)

        if (method === 'GET' && (rest.length === 0 || (rest.length === 1 && rest[0] === ''))) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(renderDashboard(pathToken, csrfToken, manifest, sandboxFlows(manifest)))
          return
        }

        if (rest[0] === 'files' && method === 'GET') {
          const relative = rest.slice(1).join('/')
          const file = resolveEvidenceFile(manifest.worktreePath, relative)
          if (file === null) {
            text(404, 'not found')
            return
          }
          res.writeHead(200, { 'content-type': contentTypeFor(file) })
          createReadStream(file).pipe(res)
          return
        }

        if (rest.length === 1 && rest[0] === 'run') {
          if (method !== 'POST') {
            json(405, { error: 'method not allowed' })
            return
          }
          if (!isAllowedOrigin(req.headers, port)) {
            json(403, { error: 'forbidden origin' })
            return
          }
          // `x-csrf-token` is the name shared with the review console; the
          // dashboard's own JS still sends `x-sandbox-csrf`.
          const presented = req.headers['x-csrf-token'] ?? req.headers['x-sandbox-csrf']
          if (!secretEquals(presented, csrfToken)) {
            json(403, { error: 'bad csrf token' })
            return
          }
          if (!isExactJsonContentType(req)) {
            json(415, { error: 'expected application/json' })
            return
          }
          const body = await readBodyWithCap(req)
          if (!body.ok) {
            json(413, { error: 'request too large' })
            return
          }
          let input: unknown
          try {
            input = JSON.parse(body.text)
          } catch {
            json(400, { error: 'malformed json' })
            return
          }
          const flow = parseRunBody(input)
          if (flow === null) {
            json(400, { error: 'expected exactly {"flow": "<id>"}' })
            return
          }
          // The single point where request input reaches execution: an id that
          // is already declared in this sandbox's manifest, and nothing else.
          if (!manifest.flows.includes(flow)) {
            json(400, { error: 'unknown flow' })
            return
          }
          if (running) {
            json(409, { error: 'a run is already in progress' })
            return
          }
          running = true
          try {
            const flows = await runSandboxFlows(manifest, { flow })
            json(200, { sandbox: manifest.id, head: manifest.head, ran: flow, flows })
          } finally {
            running = false
          }
          return
        }

        text(404, 'not found')
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
        }
      }
    })()
  })

  const { promise, resolve: settle } = Promise.withResolvers<SandboxServerHandle>()
  server.listen(0, '127.0.0.1', () => {
    const port = serverPort(server)
    if (port === null) throw new Error('sandbox server failed to bind a port')
    settle({
      url: `http://127.0.0.1:${port}/${pathToken}/`,
      close: () => {
        server.close()
        server.closeAllConnections()
      },
    })
  })
  return promise
}
