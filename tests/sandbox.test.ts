/**
 * Sandbox oracle tests — C015/C016/C017 coverage per
 * .dispatch/SANDBOX-CONTRACT.md (FR010/FR011).
 *
 * Uses real tmp git fixture repositories (live `git worktree`) and live
 * loopback HTTP. Imports only the frozen public surfaces of the sandbox
 * manager (`src/sandbox.ts`) and sandbox server (`src/sandbox-server.ts`).
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  closeSandbox,
  createSandbox,
  listSandboxes,
  loadSandbox,
  runSandboxFlows,
  sandboxFlows,
  type SandboxManifest,
} from '../src/sandbox.js'
import { startSandboxServer, type SandboxServerHandle } from '../src/sandbox-server.js'
import { runSandboxCli } from '../src/cli.js'

const parents: string[] = []
const servers: SandboxServerHandle[] = []

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close()
  for (const parent of parents.splice(0)) {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      rmSync(join(parent, entry.name), { force: true, recursive: true })
    }
    rmSync(parent, { force: true, recursive: true })
  }
})

const gitOk = (root: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
}

const gitText = (root: string, args: string[]): string =>
  execFileSync('git', args, { cwd: root }).toString().trim()

const headOf = (root: string): string => gitText(root, ['rev-parse', 'HEAD'])

const worktreeParent = (workspaceRoot: string): string => {
  const root = realpathSync(workspaceRoot)
  return join(dirname(root), '.urtext-sandboxes', createHash('sha256').update(root).digest('hex').slice(0, 16))
}

const manifestPath = (workspaceRoot: string, id: string): string =>
  join(workspaceRoot, '.urtext', 'sandboxes', `${id}.json`)

const snapshotRootOf = (worktree: string): string =>
  join(worktree, '.urtext', 'distill', 'snapshot')

interface Fixture {
  /** parent temp dir; worktrees live at <parent>/.urtext-sandboxes/<hash>/<id> */
  parent: string
  root: string
  head: string
}

/** Fixture git repo with a pinned HEAD and two declared snapshot flows. */
const makeFixture = (): Fixture => {
  const parent = mkdtempSync(join(tmpdir(), 'urtext-sandbox-'))
  parents.push(parent)
  const root = join(parent, 'ws')
  mkdirSync(join(root, 'scripts/flows'), { recursive: true })
  mkdirSync(join(root, 'internal/domain/demo'), { recursive: true })
  writeFileSync(join(root, 'internal/domain/demo/model.ts'), 'export const demo = true\n')
  // F001 writes a cwd marker into the run directory and a workspace marker
  // file, proving execution happened inside the sandbox worktree only.
  writeFileSync(
    join(root, 'scripts/flows/f001.sh'),
    [
      '#!/bin/sh',
      'pwd > "$URTEXT_FLOW_OUT/cwd.txt"',
      'echo marker > marker.txt',
      'cp marker.txt "$URTEXT_FLOW_OUT/artifact.txt"',
      '',
    ].join('\n')
  )
  writeFileSync(join(root, 'scripts/flows/f002.sh'), '#!/bin/sh\necho ok\n')
  chmodSync(join(root, 'scripts/flows/f001.sh'), 0o755)
  chmodSync(join(root, 'scripts/flows/f002.sh'), 0o755)
  writeFileSync(
    join(root, 'snapshot-flows.md'),
    [
      '# flows',
      '## F002 noop flow <!-- flow:cmd:sh%20scripts/flows/f002.sh domain:demo timeout:30 -->',
      '## F001 marker flow <!-- flow:cmd:sh%20scripts/flows/f001.sh domain:demo timeout:30 -->',
      '',
    ].join('\n')
  )
  gitOk(root, ['init', '--quiet'])
  gitOk(root, ['add', '.'])
  gitOk(root, ['-c', 'user.name=t', '-c', 'user.email=t@urtext.dev', 'commit', '--quiet', '-m', 'fixture'])
  return { parent, root, head: headOf(root) }
}

/** Raw loopback HTTP client that can override Host and send raw paths. */
const rawRequest = (
  port: number,
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> => {
  const { promise, resolve, reject } = Promise.withResolvers<{
    status: number
    headers: Record<string, string | string[] | undefined>
    text: string
  }>()
  const req = httpRequest(
    { hostname: '127.0.0.1', port, path: rawPath, method, headers },
    (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text })
      })
    }
  )
  req.on('error', reject)
  if (body !== undefined) req.write(body)
  req.end()
  return promise
}

const urlPort = (url: string): number => Number(new URL(url).port)

const tokenPath = (server: SandboxServerHandle): string => new URL(server.url).pathname

/** Extract the per-server CSRF token from the dashboard HTML. */
const csrfFromHtml = (html: string): string => {
  const patterns = [
    /csrf[^0-9a-f]*([0-9a-f]{16,})/i,
    /name="[^"]*csrf[^"]*"\s+content="([0-9a-f]+)"/i,
    /data-csrf="([0-9a-f]+)"/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(html)
    if (match !== null) return match[1]!
  }
  throw new Error('csrf token not found in sandbox dashboard')
}

describe('C015 sandbox lifecycle owns only canonical worktrees and manifests', () => {
  test('create records the pinned HEAD, a detached owned worktree, and no flow run', () => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)

    expect(manifest.schema).toBe('urtext-sandbox/v1')
    expect(manifest.id).toMatch(/^sbox-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(manifest.workspaceRoot).toBe(realpathSync(root))
    expect(manifest.head).toBe(head)
    expect(manifest.flows).toEqual(['F001', 'F002'])

    // Owned worktree outside the repository root, detached at the pinned HEAD.
    expect(realpathSync(manifest.worktreePath)).toBe(realpathSync(join(worktreeParent(root), manifest.id)))
    expect(manifest.worktreePath.startsWith(root + '/')).toBe(false)
    expect(existsSync(join(manifest.worktreePath, 'snapshot-flows.md'))).toBe(true)
    expect(gitText(manifest.worktreePath, ['rev-parse', 'HEAD'])).toBe(head)

    // Manifest is the canonical durable state.
    const onDisk = JSON.parse(readFileSync(manifestPath(root, manifest.id), 'utf8')) as SandboxManifest
    expect(onDisk).toEqual(manifest)

    // No flow ran during create: no evidence anywhere yet.
    expect(existsSync(snapshotRootOf(manifest.worktreePath))).toBe(false)
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(false)
    expect(existsSync(snapshotRootOf(root))).toBe(false)
  })

  test('create without snapshot-flows.md is valid with flows=[]', () => {
    const { root, head } = makeFixture()
    rmSync(join(root, 'snapshot-flows.md'))
    gitOk(root, ['add', '-A'])
    gitOk(root, ['-c', 'user.name=t', '-c', 'user.email=t@urtext.dev', 'commit', '--quiet', '-m', 'drop flows'])
    const manifest = createSandbox(root, head)
    expect(manifest.flows).toEqual([])
    expect(listSandboxes(root)).toEqual([
      { id: manifest.id, head, flows: [], exists: true },
    ])
  })

  test('list is stable and sorted; malformed non-owned manifests are ignored', () => {
    const { root, head } = makeFixture()
    const first = createSandbox(root, head)
    const second = createSandbox(root, head)
    writeFileSync(join(root, '.urtext/sandboxes/not-json.json'), '{oops')

    const summaries = listSandboxes(root)
    expect(summaries.map((summary) => summary.id)).toEqual([first.id, second.id].sort())
    for (const summary of summaries) {
      expect(summary.head).toBe(head)
      expect(summary.flows).toEqual(['F001', 'F002'])
      expect(summary.exists).toBe(true)
    }
    // A removed worktree is reported missing, never deleted by list.
    rmSync(second.worktreePath, { force: true, recursive: true })
    expect(listSandboxes(root).find((summary) => summary.id === second.id)?.exists).toBe(false)
  })

  test('load returns null for malformed, mismatched, and non-owned manifests', () => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)

    writeFileSync(manifestPath(root, 'sbox-00000000-0000-4000-8000-000000000000'), 'not json')
    expect(loadSandbox(root, 'sbox-00000000-0000-4000-8000-000000000000')).toBeNull()
    expect(loadSandbox(root, 'sbox-does-not-exist')).toBeNull()

    // Valid schema but a caller-provided arbitrary worktree path: non-owned.
    const hostile = {
      ...manifest,
      id: 'sbox-11111111-1111-4111-8111-111111111111',
      worktreePath: join(root, 'arbitrary'),
    } as SandboxManifest
    writeFileSync(manifestPath(root, hostile.id), JSON.stringify(hostile))
    expect(loadSandbox(root, hostile.id)).toBeNull()

    // The real manifest loads.
    expect(loadSandbox(root, manifest.id)).toEqual(manifest)
  })

  test('close removes the owned worktree and manifest exactly once', () => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)
    const parent = worktreeParent(root)

    expect(closeSandbox(root, manifest.id)).toBe(true)
    expect(existsSync(manifest.worktreePath)).toBe(false)
    expect(existsSync(manifestPath(root, manifest.id))).toBe(false)
    // A second close of the same (now gone) id is not a success.
    expect(closeSandbox(root, manifest.id)).toBe(false)
    // Sibling state under the owned parent is untouched by other closes.
    const other = createSandbox(root, head)
    expect(existsSync(join(realpathSync(parent), other.id))).toBe(true)
  })

  // `closeSandbox` answers both "no such id" and "the worktree would not go
  // away" with false; the CLI must not hand the operator one message for two
  // situations that need opposite responses.
  test('the CLI tells a mistyped id apart from a worktree it could not remove', async () => {
    const { root, head } = makeFixture()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((value) => errors.push(String(value)))
    const previous = process.cwd()
    try {
      process.chdir(root)
      expect(await runSandboxCli(['close', 'sbox-11111111-1111-4111-8111-111111111111'])).toBe(1)
      expect(errors.at(-1)).toBe('no such sandbox: sbox-11111111-1111-4111-8111-111111111111')

      // A real sandbox whose worktree cannot be unlinked: the id is valid, so
      // "no such sandbox" would be a lie and would stop the operator looking
      // for whatever is holding the directory.
      const stuck = createSandbox(root, head)
      const owned = realpathSync(worktreeParent(root))
      chmodSync(owned, 0o500)
      try {
        expect(await runSandboxCli(['close', stuck.id])).toBe(1)
      } finally {
        chmodSync(owned, 0o700)
      }
      expect(errors.at(-1)).toContain('could not be removed')
      expect(errors.at(-1)).toContain(stuck.worktreePath)
      expect(existsSync(stuck.worktreePath)).toBe(true)
      expect(existsSync(manifestPath(root, stuck.id))).toBe(true)
    } finally {
      process.chdir(previous)
      vi.restoreAllMocks()
    }
  })

  test('close of an already-removed worktree still removes the valid manifest', () => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)
    rmSync(manifest.worktreePath, { force: true, recursive: true })
    expect(closeSandbox(root, manifest.id)).toBe(true)
    expect(existsSync(manifestPath(root, manifest.id))).toBe(false)
  })

  test('malicious/malformed manifests and paths can never remove an arbitrary sentinel', () => {
    const { parent, root } = makeFixture()
    const sentinel = join(parent, 'sentinel-dir')
    mkdirSync(sentinel)
    writeFileSync(join(sentinel, 'keep.txt'), 'sentinel')

    mkdirSync(join(root, '.urtext/sandboxes'), { recursive: true })
    const hijack: SandboxManifest = {
      schema: 'urtext-sandbox/v1',
      id: 'sbox-22222222-2222-4222-8222-222222222222',
      workspaceRoot: root,
      worktreePath: sentinel,
      head: '0'.repeat(40),
      flows: [],
    }
    writeFileSync(manifestPath(root, hijack.id), JSON.stringify(hijack))
    expect(closeSandbox(root, hijack.id)).toBe(false)
    expect(existsSync(join(sentinel, 'keep.txt'))).toBe(true)
    expect(existsSync(manifestPath(root, hijack.id))).toBe(true)

    // Id mismatch between filename and payload is rejected too.
    const mismatch = { ...hijack, worktreePath: sentinel, id: 'sbox-33333333-3333-4333-8333-333333333333' }
    writeFileSync(manifestPath(root, 'sbox-44444444-4444-4444-8444-444444444444'), JSON.stringify(mismatch))
    expect(closeSandbox(root, 'sbox-44444444-4444-4444-8444-444444444444')).toBe(false)
    expect(existsSync(sentinel)).toBe(true)
  })

  test('null head is an error and writes no manifest', () => {
    const { root } = makeFixture()
    expect(() => createSandbox(root, null)).toThrow()
    expect(existsSync(join(root, '.urtext/sandboxes'))).toBe(false)
    const owned = join(dirname(root), '.urtext-sandboxes')
    if (existsSync(owned)) {
      for (const entry of readdirSync(owned, { withFileTypes: true })) {
        expect(entry.name).not.toMatch(/^sbox-/)
      }
    }
  })

  test('a head Git cannot resolve fails create with no manifest and no leftover worktree', () => {
    const { root } = makeFixture()
    const bogus = '4'.repeat(40)
    expect(() => createSandbox(root, bogus)).toThrow()
    expect(existsSync(join(root, '.urtext/sandboxes'))).toBe(false)
    const owned = join(dirname(root), '.urtext-sandboxes')
    if (existsSync(owned)) {
      for (const entry of readdirSync(owned, { withFileTypes: true })) {
        expect(entry.name).not.toMatch(/^sbox-/)
      }
    }
  })
})

describe('C016 flow runs are scoped to declared flows in the pinned worktree', () => {
  test('running F001 leaves the source workspace, refs, and remote untouched', async () => {
    const { root, head } = makeFixture()
    const refsBefore = gitText(root, ['for-each-ref'])
    const remoteBefore = gitText(root, ['remote', '-v'])
    const manifest = createSandbox(root, head)

    const views = await runSandboxFlows(manifest, { flow: 'F001' })

    // Only F001 ran; every declared flow is still viewed.
    expect(views.map((view) => view.id)).toEqual(['F001', 'F002'])
    const f001 = views.find((view) => view.id === 'F001')!
    const f002 = views.find((view) => view.id === 'F002')!
    expect(f001.status).toBe('pass')
    expect(f001.domain).toBe('demo')
    expect(f001.title).toBe('marker flow')
    expect(f001.artifacts.map((artifact) => artifact.path)).toEqual(['artifact.txt', 'cwd.txt'])
    expect(f002.status).toBe('pending')

    // The marker landed in the sandbox worktree, never the source workspace.
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(true)
    expect(existsSync(join(root, 'marker.txt'))).toBe(false)
    const cwdMarker = readFileSync(
      join(manifest.worktreePath, '.urtext/distill/snapshot/demo/flows/F001/artifacts/cwd.txt'),
      'utf8'
    ).trim()
    expect(cwdMarker).toBe(manifest.worktreePath)

    // Source evidence tree untouched; demo projection lives in the worktree.
    expect(existsSync(snapshotRootOf(root))).toBe(false)
    expect(f001.demoPath).not.toBeNull()
    expect(f001.demoPath!.startsWith('.urtext/distill/snapshot/')).toBe(true)
    expect(f001.demoPath!.startsWith('/')).toBe(false)
    expect(f001.demoPath!.includes(manifest.worktreePath)).toBe(false)
    expect(existsSync(join(manifest.worktreePath, f001.demoPath!))).toBe(true)

    // Source refs and remote unchanged; pinned head still pinned.
    expect(gitText(root, ['for-each-ref'])).toBe(refsBefore)
    expect(gitText(root, ['remote', '-v'])).toBe(remoteBefore)
    expect(manifest.head).toBe(head)
    expect(gitText(manifest.worktreePath, ['rev-parse', 'HEAD'])).toBe(head)
  })

  test('an unknown flow filter runs nothing', async () => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)

    const views = await runSandboxFlows(manifest, { flow: 'F999' })

    expect(views.map((view) => view.id)).toEqual(['F001', 'F002'])
    expect(views.every((view) => view.status === 'pending')).toBe(true)
    expect(existsSync(snapshotRootOf(manifest.worktreePath))).toBe(false)
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(false)
  })

  test('sandboxFlows reads statuses from the worktree without running anything', () => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)
    const views = sandboxFlows(manifest)
    expect(views.map((view) => view.id)).toEqual(['F001', 'F002'])
    expect(views.every((view) => view.status === 'pending')).toBe(true)
    expect(views.every((view) => view.demoPath === null)).toBe(true)
    expect(existsSync(snapshotRootOf(manifest.worktreePath))).toBe(false)
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(false)
  })
})

describe('C017 sandbox HTTP controls are loopback/token/CSRF-bound', () => {
  const prepareServer = async (): Promise<{ server: SandboxServerHandle; manifest: SandboxManifest; root: string }> => {
    const { root, head } = makeFixture()
    const manifest = createSandbox(root, head)
    // Replay evidence served below the sandbox snapshot root, independent of
    // any run: a demo page, an artifact, and a symlink that must never serve.
    const demoDir = join(snapshotRootOf(manifest.worktreePath), 'demo/flows/F001')
    mkdirSync(demoDir, { recursive: true })
    writeFileSync(join(demoDir, 'demo.html'), '<!doctype html><html><body>demo</body></html>')
    writeFileSync(join(demoDir, 'artifact.txt'), 'artifact-bytes')
    symlinkSync(join(demoDir, 'artifact.txt'), join(demoDir, 'link.html'))
    // A source-side file that is NOT replay evidence: must never be served.
    mkdirSync(join(root, '.urtext/distill/snapshot/demo'), { recursive: true })
    writeFileSync(join(root, '.urtext/distill/snapshot/demo/secret.txt'), 'source-secret')
    const server = await startSandboxServer(root, manifest)
    servers.push(server)
    return { server, manifest, root }
  }

  test('root dashboard is self-contained: disclaimer, statuses, Run control', async () => {
    const { server, manifest } = await prepareServer()
    expect(new URL(server.url).hostname).toBe('127.0.0.1')

    const response = await rawRequest(urlPort(server.url), 'GET', tokenPath(server))
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toContain('text/html')
    const html = response.text
    expect(html).toContain(manifest.id)
    expect(html).toContain(manifest.head.slice(0, 7))
    expect(html.toLowerCase()).toContain('isolat')
    expect(html).toContain('F001')
    expect(html).toContain('F002')
    expect(/pending|stale|pass|failed|corrupt/.test(html)).toBe(true)
    expect(/<form[\s\S]*run|button[\s\S]*run/i.test(html)).toBe(true)
    // No external requests.
    expect(/src=["']https?:\/\//i.test(html)).toBe(false)
    expect(/href=["']https?:\/\//i.test(html)).toBe(false)
  })

  test('the random token path is required for every request', async () => {
    const { server } = await prepareServer()
    const port = urlPort(server.url)
    for (const path of ['/', '/run', `/${'0'.repeat(32)}/`, `${tokenPath(server)}extra`]) {
      const response = await rawRequest(port, 'GET', path)
      expect([403, 404]).toContain(response.status)
    }
    const wrongPost = await rawRequest(port, 'POST', '/run', { 'content-type': 'application/json' }, '{"flow":"F001"}')
    expect([403, 404]).toContain(wrongPost.status)
  })

  test('a hostile Host header is rejected on every route', async () => {
    const { server, manifest } = await prepareServer()
    const port = urlPort(server.url)
    const routes = [
      { method: 'GET', path: tokenPath(server) },
      { method: 'POST', path: `${tokenPath(server)}run` },
      { method: 'GET', path: `${tokenPath(server)}files/demo/flows/F001/demo.html` },
      { method: 'GET', path: '/nonexistent' },
    ]
    for (const route of routes) {
      const response = await rawRequest(port, route.method, route.path, { host: 'evil.example' }, route.method === 'POST' ? '{}' : undefined)
      expect(response.status).toBe(403)
    }
    void manifest
  })

  test('POST run requires exact JSON + CSRF and only runs declared flows', async () => {
    const { server, manifest } = await prepareServer()
    const port = urlPort(server.url)
    const run = `${tokenPath(server)}run`
    const dashboard = await rawRequest(port, 'GET', tokenPath(server))
    const csrf = csrfFromHtml(dashboard.text)

    const rejected = async (
      headers: Record<string, string>,
      body: string
    ): Promise<number> => (await rawRequest(port, 'POST', run, headers, body)).status

    // Bad CSRF, bad content-type, and non-exact JSON are all rejected...
    expect(await rejected({ 'content-type': 'application/json', 'x-sandbox-csrf': 'forged' }, '{"flow":"F001"}')).toBeGreaterThanOrEqual(400)
    expect(await rejected({ 'content-type': 'text/plain', 'x-sandbox-csrf': csrf }, '{"flow":"F001"}')).toBeGreaterThanOrEqual(400)
    expect(
      await rejected(
        { 'content-type': 'application/json', 'x-sandbox-csrf': csrf },
        JSON.stringify({ flow: 'F001', extra: 1 })
      )
    ).toBeGreaterThanOrEqual(400)
    expect(await rejected({ 'content-type': 'application/json', 'x-sandbox-csrf': csrf }, 'not json')).toBeGreaterThanOrEqual(400)
    // ...and nothing ran.
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(false)

    // An unknown flow is rejected without running anything.
    expect(
      await rejected({ 'content-type': 'application/json', 'x-sandbox-csrf': csrf }, '{"flow":"F999"}')
    ).toBeGreaterThanOrEqual(400)
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(false)

    // Bodies past the 4096-byte cap are rejected.
    const padded = JSON.stringify({ flow: 'F001', pad: 'a'.repeat(4096) })
    expect(Buffer.byteLength(padded)).toBeGreaterThan(4096)
    expect(await rejected({ 'content-type': 'application/json', 'x-sandbox-csrf': csrf }, padded)).toBeGreaterThanOrEqual(400)

    // The valid request runs exactly the declared flow.
    const ok = await rawRequest(
      port,
      'POST',
      run,
      { 'content-type': 'application/json', 'x-sandbox-csrf': csrf },
      '{"flow":"F001"}'
    )
    expect(ok.status).toBe(200)
    const payload = JSON.parse(ok.text) as { flows?: { id: string; status: string }[] }
    expect(payload.flows?.find((flow) => flow.id === 'F001')?.status).toBe('pass')
    expect(existsSync(join(manifest.worktreePath, 'marker.txt'))).toBe(true)
    // Source workspace still untouched by the HTTP-triggered run.
    expect(existsSync(join(manifest.workspaceRoot, 'marker.txt'))).toBe(false)
  })

  test('the console-shared `x-csrf-token` header is accepted here too', async () => {
    const { server } = await prepareServer()
    const port = urlPort(server.url)
    const dashboard = await rawRequest(port, 'GET', tokenPath(server))
    const csrf = csrfFromHtml(dashboard.text)
    const post = (headers: Record<string, string>) =>
      rawRequest(port, 'POST', `${tokenPath(server)}run`, { 'content-type': 'application/json', ...headers }, '{"flow":"F001"}')
    expect((await post({ 'x-csrf-token': csrf })).status).toBe(200)
    expect((await post({ 'x-csrf-token': 'forged' })).status).toBe(403)
  })

  test('file serving stays inside replay evidence: ../, absolute, symlink, source → 404', async () => {
    const { server, manifest, root } = await prepareServer()
    const port = urlPort(server.url)
    const files = `${tokenPath(server)}files`

    const good = await rawRequest(port, 'GET', `${files}/demo/flows/F001/demo.html`)
    expect(good.status).toBe(200)
    expect(good.headers['content-type']).toContain('text/html')
    expect(good.text).toContain('demo')

    const artifact = await rawRequest(port, 'GET', `${files}/demo/flows/F001/artifact.txt`)
    expect(artifact.status).toBe(200)
    expect(artifact.headers['content-type']).toContain('text/plain')
    expect(artifact.text).toBe('artifact-bytes')

    const unknownType = await rawRequest(port, 'GET', `${files}/demo/flows/F001/whatever.bin`)
    expect(unknownType.status).toBe(404)

    // Traversal out of the snapshot root is refused (raw path, no client normalization).
    const traversal = await rawRequest(port, 'GET', `${files}/../../../../etc/passwd`)
    expect(traversal.status).toBe(404)
    const encodedTraversal = await rawRequest(port, 'GET', `${files}/demo%2F..%2F..%2F..%2F..%2Fetc%2Fpasswd`)
    expect(encodedTraversal.status).toBe(404)

    // Absolute paths are refused.
    const absolute = await rawRequest(port, 'GET', `${files}//etc/passwd`)
    expect(absolute.status).toBe(404)

    // Symlinks never serve, even when they point at real replay evidence.
    const symlinked = await rawRequest(port, 'GET', `${files}/demo/flows/F001/link.html`)
    expect(symlinked.status).toBe(404)

    // Source-workspace paths are not replay evidence of this sandbox.
    const sourceFile = await rawRequest(port, 'GET', `${files}/demo/secret.txt`)
    expect(sourceFile.status).toBe(404)
    expect(existsSync(join(root, '.urtext/distill/snapshot/demo/secret.txt'))).toBe(true)
    void manifest
  })

  test('server close is sufficient cleanup (no browser needed)', async () => {
    const { server, manifest } = await prepareServer()
    const port = urlPort(server.url)
    server.close()
    const after = await rawRequest(port, 'GET', tokenPath(server)).catch(() => null)
    expect(after).toBeNull()
    // Closing the server never removes the sandbox itself.
    expect(existsSync(manifest.worktreePath)).toBe(true)
    expect(loadSandbox(manifest.workspaceRoot, manifest.id)).toEqual(manifest)
  })
})
