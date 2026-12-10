/**
 * Flow demo projection — turns a recorded asciicast into a self-contained
 * HTML player.
 *
 * Frozen surface: see .dispatch/DEMO-CONTRACT.md. This module is a PURE
 * projection: same `DemoProjection` (declaration, record, cast bytes) in, byte-identical HTML
 * out. It never executes anything, never reads the clock, and never emits
 * randomness — a demo can only ever replay evidence that was already recorded
 * (FR009).
 */

import type { FlowDeclaration, FlowRunRecord } from './snapshot-flows.js'

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/**
 * Make cast JSON safe inside a raw-text `<script>` element without changing
 * what `JSON.parse` yields: `\/` and `\u0021` are valid JSON escapes, and the
 * sequences rewritten here only ever occur inside JSON string literals.
 */
const escapeScriptJson = (cast: string): string =>
  cast.replace(/<\//g, '<\\/').replace(/<!--/g, '<\\u0021--')

/** Concatenated `"o"` event data — byte-equal to the recorded trace. */
export const castOutput = (castJson: string): string => {
  const output: string[] = []
  for (const line of castJson.split('\n')) {
    if (!line.startsWith('[')) continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (Array.isArray(event) && event[1] === 'o' && typeof event[2] === 'string') output.push(event[2])
  }
  return output.join('')
}

const STYLE = [
  ':root { color-scheme: dark }',
  'body { margin: 0; background: #0b0d10; color: #d8dee9;',
  '  font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace }',
  'main { max-width: 88ch; margin: 0 auto; padding: 2rem 1.25rem }',
  'h1 { font-size: 1.1rem; font-weight: 600; margin: 0 0 .25rem }',
  '.meta { color: #7b8794; font-size: .8rem; margin: 0 0 1.25rem }',
  '.meta code { color: #a3be8c }',
  '.bar { display: flex; align-items: center; gap: .75rem; margin-bottom: .5rem }',
  'button { font: inherit; color: #0b0d10; background: #88c0d0; border: 0;',
  '  border-radius: 4px; padding: .35rem .9rem; cursor: pointer }',
  'button:hover { background: #a3d3e0 }',
  '.clock { color: #7b8794; font-size: .8rem }',
  'pre { margin: 0; padding: 1rem; min-height: 24em; overflow-x: auto;',
  '  background: #05070a; border: 1px solid #1c2430; border-radius: 6px;',
  '  white-space: pre-wrap; word-break: break-word }',
  'footer { color: #4c566a; font-size: .75rem; margin-top: 1.25rem }',
].join('\n')

const SCRIPT = [
  "const source = document.getElementById('cast').textContent;",
  'const events = [];',
  "for (const line of source.split('\\n')) {",
  "  if (line.charAt(0) !== '[') continue;",
  '  try {',
  '    const event = JSON.parse(line);',
  "    if (Array.isArray(event) && event[1] === 'o' && typeof event[2] === 'string') events.push(event);",
  '  } catch (error) { /* a truncated line is simply not replayable */ }',
  '}',
  "const screen = document.getElementById('screen');",
  "const button = document.getElementById('play');",
  "const clock = document.getElementById('clock');",
  'let timers = [];',
  'const stop = () => { for (const timer of timers) clearTimeout(timer); timers = []; };',
  'const play = () => {',
  '  stop();',
  "  screen.textContent = '';",
  "  button.textContent = 'replay';",
  '  events.forEach((event, index) => {',
  '    timers.push(setTimeout(() => {',
  '      screen.textContent += event[2];',
  "      clock.textContent = event[0].toFixed(2) + 's';",
  '      if (index === events.length - 1) screen.scrollIntoView({ block: \'nearest\' });',
  '    }, event[0] * 1000));',
  '  });',
  '};',
  "button.addEventListener('click', play);",
  "screen.textContent = '';",
  "clock.textContent = '0.00s';",
].join('\n')

/**
 * Everything `renderDemoHtml` needs, fully resolved by the caller. The
 * renderer consumes only this typed projection — it never reaches into a
 * larger manifest or evidence store itself.
 */
export interface DemoProjection {
  declaration: FlowDeclaration
  record: FlowRunRecord
  castJson: string
}

export const renderDemoHtml = (projection: DemoProjection): string => {
  const { declaration, record, castJson } = projection
  const head7 = record.head === null ? 'unknown' : record.head.slice(0, 7)
  const title = `${declaration.id} ${declaration.title} — flow demo`
  const outcome = record.exitCode === 0 ? 'pass' : `failed(${record.exitCode})`
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    STYLE,
    '</style>',
    '</head>',
    `<body data-head7="${escapeHtml(head7)}" data-flow="${escapeHtml(declaration.id)}">`,
    '<main>',
    `<h1>${escapeHtml(`${declaration.id} ${declaration.title}`)}</h1>`,
    `<p class="meta">domain <code>${escapeHtml(declaration.domain)}</code> · head <code>${escapeHtml(head7)}</code> · ${escapeHtml(outcome)} · replay of recorded evidence, not a live run</p>`,
    '<div class="bar">',
    '<button id="play" type="button">play</button>',
    '<span class="clock" id="clock"></span>',
    '</div>',
    // The parser drops one leading newline inside <pre>; ours absorbs it so a
    // trace that starts with a blank line survives the no-JS fallback intact.
    `<pre id="screen">\n${escapeHtml(castOutput(castJson))}</pre>`,
    '<noscript>',
    '<p class="meta">JavaScript is off — the full recorded output is shown above, verbatim.</p>',
    '</noscript>',
    `<footer>Projection of demo.cast (sha256 ${escapeHtml(record.castSha256)}); trace sha256 ${escapeHtml(record.traceSha256)}.</footer>`,
    '</main>',
    // textContent of this element is byte-equal to demo.cast (it ends in \n).
    `<script type="application/json" id="cast">${escapeScriptJson(castJson)}</script>`,
    '<script>',
    SCRIPT,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
