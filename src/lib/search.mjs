/**
 * Paginated Chomikuj document search with a self-imposed time and page budget.
 *
 * The client owns the wire format: it always adds `MediaType=Documents` and
 * `PageNumber`, and adds `Extension` only when this module passes it. This
 * module returns the raw `payload.Results` rows in API order; mapping,
 * filtering, ordering, and deduplication belong to later modules.
 *
 * A later page failure, an exhausted budget, or an aborted caller signal
 * returns the rows collected so far instead of throwing, so one search attempt
 * never spends the host's whole deadline. Only a failed or unusable first page
 * is thrown. A query is searched in both its NFC and NFD forms because
 * Chomikuj's index does not normalize filenames.
 *
 * Each selected format is searched with its own `Extension` hint. Chomikuj's
 * unfiltered result list can be dominated by one format's recent uploads, so a
 * single unfiltered query hides the other selected formats before the local
 * filter ever sees them.
 */

import { normalizeFormat } from './filename.mjs'

export const SEARCH_BUDGET_MS = 12000
export const MAX_PAGES = 3

const DEFAULT_LIMIT = 20

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function formatScopes(formats) {
  if (!Array.isArray(formats)) return [{ extension: undefined }]
  const unique = []
  for (const format of formats) {
    const normalized = normalizeFormat(format)
    if (normalized !== '' && !unique.includes(normalized)) unique.push(normalized)
  }
  if (unique.length === 0) return [{ extension: undefined }]
  return unique.map((extension) => ({ extension }))
}

function normalizeLimit(value) {
  if (value === undefined || value === null) return DEFAULT_LIMIT
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_LIMIT
  return Math.max(1, Math.floor(numeric))
}

function buildQueryText(query) {
  const title = trimmed(query?.title)
  const author = trimmed(query?.author)
  const isbn = trimmed(query?.isbn13)

  if (title === '' && author === '' && isbn !== '') return isbn
  if (title !== '' || author !== '') return [title, author].filter(Boolean).join(' ')
  return ''
}

/** Combine the caller signal with a timeout for the remaining budget. */
function combineWithTimeout(signal, remainingMs) {
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(remainingMs)))
  if (signal === undefined || signal === null) return timeout
  return AbortSignal.any([signal, timeout])
}

/**
 * Search Chomikuj for documents, merging raw result rows across up to three
 * pages per normalization form within a 12 s self-budget.
 *
 * @param {{
 *   client: { searchPage: Function },
 *   session: { apiKey?: string },
 *   query?: { title?: string, author?: string, isbn13?: string },
 *   formats?: string[],
 *   limit?: number,
 *   signal?: AbortSignal,
 *   host: { fail: Function },
 *   now?: () => number,
 *   budgetMs?: number
 * }} options
 * @returns {Promise<object[]>}
 */
export async function searchFiles({
  client,
  session,
  query,
  formats,
  limit,
  signal,
  host,
  now = Date.now,
  budgetMs = SEARCH_BUDGET_MS
} = {}) {
  const queryText = buildQueryText(query)
  if (queryText === '') {
    throw host.fail('error', 'Chomikuj search needs a title, author, or ISBN')
  }

  const scopes = formatScopes(formats)
  const apiKey = session?.apiKey
  const target = normalizeLimit(limit) * 3
  const budget = Number.isFinite(budgetMs) && budgetMs >= 0 ? budgetMs : SEARCH_BUDGET_MS
  const deadline = now() + budget

  // Chomikuj does not normalize its index, and the same Polish text can be
  // stored either composed (NFC) or decomposed (NFD). Try both forms; ASCII
  // and ISBN queries normalize to the same string, so they still make one pass.
  const variants = [...new Set([queryText.normalize('NFC'), queryText.normalize('NFD')])]

  const rows = []

  for (const scope of scopes) {
    const scopeTarget = Math.max(1, Math.ceil(target / scopes.length))
    const variantTarget = Math.max(1, Math.ceil(scopeTarget / variants.length))

    for (const variant of variants) {
      const variantIds = new Set()
      let page = 1

      while (page <= MAX_PAGES) {
        if (signal?.aborted) break

        const remaining = deadline - now()
        if (remaining <= 0) break

        const options = {
          query: variant,
          page,
          signal: combineWithTimeout(signal, remaining)
        }
        if (scope.extension !== undefined) options.extension = scope.extension

        let payload
        try {
          payload = await client.searchPage(apiKey, options)
        } catch (error) {
          if (page === 1) throw error
          break
        }

        const results = payload?.Results
        if (!Array.isArray(results)) {
          if (page === 1) {
            throw host.fail('error', 'Chomikuj search returned an invalid Results payload')
          }
          break
        }

        rows.push(...results)
        for (const file of results) {
          const fileId = file?.FileId
          if (fileId !== undefined && fileId !== null) variantIds.add(String(fileId))
        }

        if (variantIds.size >= variantTarget) break
        if (payload.IsNextPageAvailable !== true) break

        page += 1
      }

      if (signal?.aborted || deadline - now() <= 0) break
    }

    if (signal?.aborted || deadline - now() <= 0) break
  }

  return rows
}
