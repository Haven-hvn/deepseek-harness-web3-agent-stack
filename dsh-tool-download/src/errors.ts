/**
 * Classified acquisition failures. `message` never contains secrets —
 * every site redacts with {@link redactText} before throwing.
 *
 * @module dsh-tool-download/errors
 */

import type { DownloadErrorCode } from './types.ts'

/** A classified acquisition failure. */
export class DownloadError extends Error {
  /** Machine-readable code. */
  readonly code: DownloadErrorCode
  /** True when retrying the same call cannot help. */
  readonly permanent: boolean
  /** Suggested wait before retrying, when known. */
  readonly retryAfterMs: number | undefined

  constructor(message: string, code: DownloadErrorCode, options?: { cause?: unknown; permanent?: boolean; retryAfterMs?: number }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'DownloadError'
    this.code = code
    this.permanent = options?.permanent ?? false
    this.retryAfterMs = options?.retryAfterMs
  }
}

/** An outbound fetch target derived from untrusted data was refused. Always permanent. */
export class UnsafeURLError extends DownloadError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'DOWNLOAD_UNSAFE_URL', { ...options, permanent: true })
    this.name = 'UnsafeURLError'
  }
}
