// The seed policy of this device (spec 011): what to hold for the network, within what it is willing to give.
// Settings are records of the personal space written by this device only; nothing here is written to a files space
// but the `priority` hints.

import { SwarmFSError } from './errors.js'
import { mine, all } from './holdings.js'
import { LEVELS } from './types.js'

/**
 * @typedef {import('./types.js').SeedRecord} SeedRecord
 * @typedef {import('./types.js').PriorityRecord} PriorityRecord
 * @typedef {'mirror' | 'rare' | 'browse'} Mode
 * @typedef {'critical' | 'normal' | 'low'} Level
 * @typedef {(id: string, parent: string) => Level} Resolver the closest priority of an entry, from its id and its parent's
 */

export const MODES = ['mirror', 'rare', 'browse']
const EMIT_MS = 250 // `seed` events: a burst of changes says it once

/**
 * A change in this device's seed state, in a `'seed'` event.
 * @typedef {object} SeedEvent
 * @property {'changed' | 'last-copy' | 'paused' | 'resumed'} action - `changed`: a setting, a holding or the queue
 *   changed (`status()` has the news; at most one every 250 ms); `last-copy`: fetching stopped for `space` because
 *   room could only be made by dropping a file no other device holds; `paused`, `resumed`: `pause()`
 * @property {string} [space] - the space key
 */

export class Seed {
  /** @param {import('./swarmfs.js').SwarmFS} sfs */
  constructor (sfs) {
    this.sfs = sfs
    /** @type {Promise<void> | null} */
    this._loaded = null
    /** @type {Map<string, { id: string, mode: string, cap: number }>} space key ('' the device) -> its record */
    this._settings = new Map()
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._emitTimer = null
    /** @type {Map<string, Map<string, Level>>} space key -> target -> level, until a priority record changes */
    this._levels = new Map()
    /** @type {Set<string>} spaces whose changes are followed */
    this._followed = new Set()
  }

  /**
   * Calls `fn` for a space's changes, once per space.
   * @param {string} key
   * @param {(records: Array<{ type: string, id: string }>) => void} fn
   */
  _follow (key, fn) {
    if (this._followed.has(key)) return
    this._followed.add(key)
    this.sfs.hg.space(key).on('change', (/** @type {{ records: Array<{ type: string, id: string }> }} */ { records }) => fn(records))
  }

  /** @returns {Promise<void>} */
  _load () {
    this._loaded ??= (async () => {
      for (const r of /** @type {SeedRecord[]} */ ((await all(mine(this.sfs.hg, 'seed'))).items)) this._settings.set(r.space, { id: r.id, mode: r.mode, cap: r.cap })
    })()
    return this._loaded
  }

  /**
   * @param {string} scope
   * @param {{ mode?: string, cap?: number }} change
   */
  async _write (scope, change) {
    await this._load()
    const was = this._settings.get(scope)
    const next = { mode: was?.mode ?? '', cap: was?.cap ?? 0, ...change }
    const r = was ? await this.sfs.hg.personal.edit(was.id, next) : await this.sfs.hg.personal.put('seed', { space: scope, ...next })
    this._settings.set(scope, { id: r.id, ...next })
    this._changed()
  }

  /** @param {SeedEvent} e */
  _emit (e) {
    for (const fn of this.sfs._seedListeners) fn(e)
  }

  // Bounded in rate: the burst's last word.
  _changed () {
    if (this._emitTimer) return
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null
      this._emit({ action: 'changed' })
    }, EMIT_MS)
  }

  /**
   * How this device holds a space: `'mirror'` (everything), `'rare'` (what was asked for, plus the files with
   * fewer seeders than wanted, up to the cap) or `'browse'` (only what was opened or pinned). It is this
   * device's choice, not the person's: their other devices choose their own. `NOT_FOUND`: no such space;
   * `INVALID_PARAMS`: no such mode; `NEEDS_CAP`: `'rare'` with no cap on the space or the device
   * ({@link Seed#setCap}); the app suggests the smaller of 5 GB and 10 % of the free disk.
   * @param {string} space - the space key
   * @param {Mode} mode
   * @returns {Promise<void>}
   */
  async setMode (space, mode) {
    if (!MODES.includes(mode)) throw new SwarmFSError('INVALID_PARAMS', `mode: ${MODES.join(', ')}`)
    this.sfs.space(space) // NOT_FOUND
    await this._load()
    if (mode === 'rare' && !this._cap(space) && !this._deviceCap()) throw new SwarmFSError('NEEDS_CAP', 'rare takes a cap on the space or the device')
    await this._write(space, { mode })
  }

  /**
   * @param {string} space - the space key
   * @returns {Promise<Mode>} `'browse'` until set
   */
  async getMode (space) {
    await this._load()
    return /** @type {Mode} */ (this._settings.get(space)?.mode || 'browse')
  }

  /**
   * The cap set for a space or the device, not the effective one.
   * @param {string} scope - a space key, '' for the device
   * @returns {number | null}
   */
  _cap (scope) {
    return this._settings.get(scope)?.cap || null
  }

  /**
   * The device's cap: the one set, else the instance's `appStorageMax` if it was given.
   * @returns {number | null}
   */
  _deviceCap () {
    return this._cap('') ?? (this.sfs._appStorageGiven ? this.sfs.appStorageMax : null)
  }

  /**
   * The most a space may use here, bytes: the lowest cap set (the space's, the device's or the instance's default).
   * Settings are read at open.
   * @param {string} space
   * @returns {number}
   */
  limit (space) {
    return Math.min(this._cap(space) ?? Infinity, this._deviceCap() ?? this.sfs.appStorageMax)
  }

  /**
   * Sets the most a space (`space` a key) or this device (`null`) may use of the disk with what it holds for
   * the network, in bytes; `null` removes it. Every cap set is enforced, so the lowest wins; one unset limits
   * nothing (a device with none is held to the instance's `appStorageMax`). `minFree` is always a floor.
   * `NOT_FOUND`: no such space; `INVALID_PARAMS`: not a positive integer; `NEEDS_CAP`: that would leave a space
   * in mode `rare` with no cap.
   * @param {string | null} space
   * @param {number | null} bytes
   * @returns {Promise<void>}
   */
  async setCap (space, bytes) {
    if (space !== null) this.sfs.space(space)
    if (bytes !== null && !(Number.isSafeInteger(bytes) && bytes > 0)) throw new SwarmFSError('INVALID_PARAMS', 'cap: a positive number of bytes, or null')
    await this._load()
    if (bytes === null) { // what would be left
      /** @param {string} k */
      const left = (k) => (k === (space ?? '') ? null : this._cap(k))
      for (const [key, s] of this._settings) {
        if (key && s.mode === 'rare' && !left(key) && !left('') && !(this.sfs._appStorageGiven && !left(''))) throw new SwarmFSError('NEEDS_CAP', `${key} is in mode rare and would have no cap`)
      }
    }
    await this._write(space ?? '', { cap: bytes ?? 0 })
  }

  /**
   * The cap set for a space or the device.
   * @param {string | null} space
   * @returns {Promise<number | null>} bytes; null: unset
   */
  async getCap (space) {
    await this._load()
    return this._cap(space ?? '')
  }

  /**
   * What a space's members asked for a folder, a file or the space (`id` its key): the closest `priority` record
   * on the way up from it, `'normal'` if none. A hint written by editors and above (the latest record of a target
   * wins): this device weighs it under its own caps, so no space can take more than its cap.
   * `NOT_FOUND`: no such space or entry.
   * @param {string} space
   * @param {string} id
   * @returns {Promise<Level>}
   */
  async priorityOf (space, id) {
    const parent = await this._parentOf(space, id)
    return (await this._resolver(space))(id, parent)
  }

  /**
   * Writes the hint for a folder, a file or the space (`id` its key). Needs the right to write there
   * (hypergraph's `NOT_ALLOWED`); `NOT_FOUND`: no such space or entry; `INVALID_PARAMS`: no such level.
   * @param {string} space
   * @param {string} id
   * @param {Level} level - `'critical'` wants 5 seeders of each file, `'normal'` 3, `'low'` 1
   * @returns {Promise<void>}
   */
  async setPriority (space, id, level) {
    if (!LEVELS.includes(level)) throw new SwarmFSError('INVALID_PARAMS', `level: ${LEVELS.join(', ')}`)
    await this._parentOf(space, id)
    const s = this.sfs.hg.space(space)
    const before = /** @type {PriorityRecord[]} */ ((await all(s.query('priority').where({ target: id }))).items)
    await s.put('priority', { target: id, level })
    for (const r of before) if (r.author === this.sfs.hg.identity.publicKey) await s.del(r.id)
    this._levels.delete(space)
    this._changed()
  }

  /**
   * @param {string} space
   * @param {string} id
   * @returns {Promise<string>} the id's parent: the space key for the space itself and its top entries
   */
  async _parentOf (space, id) {
    this.sfs.space(space) // NOT_FOUND
    if (id === space) return space
    const { record } = /** @type {{ record: import('./types.js').EntryRecord | null }} */ (await this.sfs.hg.space(space).get(id))
    if (!record || (record.type !== 'folder' && record.type !== 'file')) throw new SwarmFSError('NOT_FOUND', `no entry ${id}`)
    return record.parent
  }

  /**
   * @param {string} key
   * @returns {Promise<Map<string, Level>>} target -> level, the latest record of each
   */
  async _priorities (key) {
    this._follow(key, (records) => { if (records.some((r) => r.type === 'priority')) { this._levels.delete(key); this._changed() } })
    let map = this._levels.get(key)
    if (!map) {
      const records = /** @type {PriorityRecord[]} */ ((await all(this.sfs.hg.space(key).query('priority'))).items).sort((a, b) => a.stamp - b.stamp)
      map = new Map(records.map((r) => [r.target, /** @type {Level} */ (r.level)]))
      this._levels.set(key, map)
    }
    return map
  }

  /**
   * The closest priority of any entry of a space, read once.
   * @param {string} key
   * @returns {Promise<Resolver>}
   */
  async _resolver (key) {
    const priorities = await this._priorities(key)
    if (!priorities.size) return () => 'normal'
    const parents = new Map(/** @type {import('./types.js').FolderRecord[]} */ ((await all(this.sfs.hg.space(key).query('folder'))).items).map((f) => [f.id, f.parent]))
    /** @type {Map<string, Level>} */
    const memo = new Map()
    /** @param {string} id @returns {Level} */
    const up = (id) => {
      const own = priorities.get(id)
      if (own) return own
      if (id === key || !parents.has(id)) return 'normal'
      let level = memo.get(id)
      if (!level) memo.set(id, level = up(/** @type {string} */ (parents.get(id))))
      return level
    }
    return (id, parent) => priorities.get(id) ?? up(parent)
  }

  async start () {
    await this._load()
  }

  async close () {
    clearTimeout(this._emitTimer ?? undefined)
  }
}
