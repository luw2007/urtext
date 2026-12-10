import { describe, expect, test } from 'vitest'

import { ConfigError } from '../src/env.js'
import type { BriefPageInput, SpecImpactView } from '../src/ui/contracts.js'
import { DEFAULT_UI_RENDER_CONFIG } from '../src/ui/contracts.js'
import { renderBriefErrorPage, renderBriefPage } from '../src/ui/render-brief.js'
import { briefScript } from '../src/ui/brief-script.js'
import { consoleScript } from '../src/ui/console-script.js'
import {
  DEFAULT_UI_LANG,
  jsLiteral,
  parseUiLang,
  readUiLang,
  uiStrings,
  UI_LANG_ENV,
} from '../src/ui/strings.js'

// ---------------------------------------------------------------------------
// URTEXT_UI_LANG: default, accepted values, fail-fast
// ---------------------------------------------------------------------------

describe('readUiLang', () => {
  test('unset falls back to English', () => {
    expect(DEFAULT_UI_LANG).toBe('en')
    expect(readUiLang({})).toBe('en')
  })

  test('accepts exactly the two supported tags', () => {
    expect(readUiLang({ [UI_LANG_ENV]: 'en' })).toBe('en')
    expect(readUiLang({ [UI_LANG_ENV]: 'zh' })).toBe('zh')
  })

  for (const bad of ['', 'EN', 'ZH', 'zh-CN', 'en-US', 'english', ' zh', 'zh ', 'fr']) {
    test(`fails fast on ${JSON.stringify(bad)} instead of silently defaulting`, () => {
      expect(() => readUiLang({ [UI_LANG_ENV]: bad })).toThrow(ConfigError)
      expect(() => readUiLang({ [UI_LANG_ENV]: bad })).toThrow(UI_LANG_ENV)
    })
  }

  test('parseUiLang names the offending variable in the message', () => {
    expect(() => parseUiLang('SOME_VAR', 'de')).toThrow('SOME_VAR must be en or zh, got "de"')
  })
})

// ---------------------------------------------------------------------------
// Table shape: both languages carry the same keys, of the same kind
// ---------------------------------------------------------------------------

describe('uiStrings', () => {
  const en = uiStrings('en')
  const zh = uiStrings('zh')

  test('both tables expose the same keys with the same value kinds', () => {
    const enKeys = Object.keys(en).sort()
    expect(Object.keys(zh).sort()).toEqual(enKeys)
    for (const key of enKeys) {
      const entry = key as keyof typeof en
      expect(typeof zh[entry]).toBe(typeof en[entry])
    }
  })

  test('route titles are translated as a group, not partially', () => {
    expect(Object.keys(zh.routeTitle).sort()).toEqual(Object.keys(en.routeTitle).sort())
    expect(en.htmlLang).toBe('en')
    expect(zh.htmlLang).toBe('zh-CN')
  })

  test('status vocabulary and command syntax stay untranslated in both copies', () => {
    expect(zh.evidenceMissing).toContain('urtext verify')
    expect(en.evidenceMissing).toContain('urtext verify')
    expect(zh.unmappedActions('a.ts:1-1')).toContain('urtext ack a.ts:1-1')
  })
})

// ---------------------------------------------------------------------------
// jsLiteral: a translated copy cannot break out of an inline <script>
// ---------------------------------------------------------------------------

describe('jsLiteral', () => {
  test('quotes the value and escapes every < so no copy can close the script early', () => {
    expect(jsLiteral('plain')).toBe('"plain"')
    expect(jsLiteral('</script><img>')).toBe('"\\u003c/script>\\u003cimg>"')
    expect(jsLiteral('quote " and \\ and \n')).toBe('"quote \\" and \\\\ and \\n"')
  })

  test('neither client script emits a literal </script', () => {
    for (const lang of ['en', 'zh'] as const) {
      expect(briefScript(uiStrings(lang))).not.toContain('</script')
      expect(consoleScript(uiStrings(lang)).slice('<script>'.length, -'</script>'.length)).not.toContain('</script')
    }
  })
})

// ---------------------------------------------------------------------------
// The brief renderer follows `lang`; it never reads the environment itself
// ---------------------------------------------------------------------------

const view: SpecImpactView = {
  schema: 'urtext.spec-impact/1',
  head: 'abc1234',
  target: { specPath: 'specs/x/spec.md', clauseId: 'C001' },
  oracleKind: 'manual',
  oracleRef: null,
  risk: 'high',
  stale: false,
  hasEvidence: true,
  requirementBindings: [],
  refs: [],
  mappings: [],
  impact: {
    source: { specPath: 'specs/x/spec.md', clauseId: 'C001' },
    directClauses: [],
    affectedClauses: [],
    affectedTasks: [],
  },
  dependents: [],
  oneHopDependents: [],
  navigation: { previous: null, next: null },
}

const input = (lang?: 'en' | 'zh'): BriefPageInput => ({
  text: 'raw',
  csrfToken: 'tok',
  key: 'specs/x/spec.md#C001',
  briefHash: 'hash',
  reviewable: true,
  facts: { title: 'specs/x/spec.md#C001 guarded', files: [], dependents: 0 },
  view,
  config: DEFAULT_UI_RENDER_CONFIG,
  ...(lang !== undefined ? { lang } : {}),
})

describe('renderBriefPage language selection', () => {
  test('omitting lang renders the English default', () => {
    const html = renderBriefPage(input())
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('Mapping status')
    expect(html).toContain('This approval is bound to HEAD abc1234;')
    expect(html).toContain('Skip to main content')
  })

  test('lang=zh renders the Chinese copy of the same page', () => {
    const html = renderBriefPage(input('zh'))
    expect(html).toContain('<html lang="zh-CN">')
    expect(html).toContain('映射状态')
    expect(html).toContain('本次批准绑定 HEAD abc1234；代码再动自动失效，需重审。')
    expect(html).toContain('跳到主内容')
  })

  test('both languages keep the same structural hooks, so only the copy differs', () => {
    const strip = (html: string): string[] => [
      ...html.matchAll(/(?:data-state|data-section|data-nav|id)="([^"]+)"/g),
    ].map((match) => match[0])
    expect(strip(renderBriefPage(input('zh')))).toEqual(strip(renderBriefPage(input('en'))))
  })

  test('the error page follows lang too and defaults to English', () => {
    expect(renderBriefErrorPage('boom')).toContain('<h1 id="error-title">Cannot build a decision brief</h1>')
    expect(renderBriefErrorPage('boom', [], 'zh')).toContain('<h1 id="error-title">无法生成裁决简报</h1>')
  })
})
