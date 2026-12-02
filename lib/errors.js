/**
 * An error of SwarmFS, with a `code`: `NOT_FOUND`, `EXISTS`, `NOT_AVAILABLE`, `MOVE_INTO_SELF`,
 * `INVALID_NAME`, `CANCELLED`, `INVALID_PARAMS`, `INVALID_TYPE`, `NOT_SUPPORTED`, `IMPORT_INVALID`, `CONTENT_UNAVAILABLE`.
 * Hypergraph's errors (`NOT_ALLOWED`, `INVITE_*`, `RULE_REJECTED`...) pass through as they are.
 */
export class SwarmFSError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ folder?: string }} [extra] - `NOT_ALLOWED` by a folder rule: `folder`, the folder the rule is set on
   */
  constructor (code, message, extra = {}) {
    super(message)
    this.name = 'SwarmFSError'
    this.code = code
    /** @type {string | undefined} */
    this.folder = extra.folder
  }
}
