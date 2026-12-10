import { esc } from './html.js'
import type { UiStrings } from './strings.js'

import { parsePositiveInt } from './contracts.js'

export const DEFAULT_PAGE_SIZE = 20
export const PAGE_SIZE_ENV = 'URTEXT_UI_PAGE_SIZE'

export interface PageWindow {
  page: number
  pageCount: number
  total: number
  start: number
  end: number
}

const PAGE_PATTERN = /^[1-9][0-9]*$/

export const readPageSize = (env: NodeJS.ProcessEnv): number => {
  const raw = env[PAGE_SIZE_ENV]
  return raw === undefined ? DEFAULT_PAGE_SIZE : parsePositiveInt(PAGE_SIZE_ENV, raw)
}

export const resolvePage = (search: URLSearchParams): number => {
  const values = search.getAll('page')
  if (values.length !== 1) return 1
  const raw = values[0]!
  // Overlong canonical integers may become Infinity; pageWindow clamps them.
  return PAGE_PATTERN.test(raw) ? Number(raw) : 1
}

export const pageWindow = (total: number, requested: number, pageSize: number): PageWindow => {
  const pageCount = total === 0 ? 1 : Math.ceil(total / pageSize)
  const page = Math.min(Math.max(requested, 1), pageCount)
  const start = (page - 1) * pageSize
  return { page, pageCount, total, start, end: Math.min(start + pageSize, total) }
}

export const pageHref = (basePath: string, page: number): string =>
  page === 1 ? basePath : `${basePath}?page=${page}`

/** `data-nav="pagination"` is what the stylesheet and the tests key on: the
 * aria-label is translated, so it cannot carry a stable selector. */
export const paginationNav = (basePath: string, w: PageWindow, t: UiStrings): string => {
  if (w.pageCount === 1) return ''
  const previous =
    w.page === 1
      ? `<span data-tone="muted" aria-disabled="true">${esc(t.previousPage)}</span>`
      : `<a rel="prev" href="${esc(pageHref(basePath, w.page - 1))}">${esc(t.previousPage)}</a>`
  const next =
    w.page === w.pageCount
      ? `<span data-tone="muted" aria-disabled="true">${esc(t.nextPage)}</span>`
      : `<a rel="next" href="${esc(pageHref(basePath, w.page + 1))}">${esc(t.nextPage)}</a>`
  return `<nav data-nav="pagination" aria-label="${esc(t.paginationLabel)}">${previous} <span>${esc(
    t.pageStatus(w.page, w.pageCount, w.total)
  )}</span> ${next}</nav>`
}
