// The seed policy of this device (spec 011): what to hold for the network, within what it is willing to give.
// Settings are records of the personal space written by this device only; nothing here is written to a files space
// but the `priority` hints.

import { SwarmFSError } from './errors.js'
import fs from 'fs'
import path from 'path'
import { mine, all, localPath, recordHeld, spaceOf } from './holdings.js'
import { LEVELS, BIN, inlineOf, rootOf } from './types.js'

/**
 * @typedef {import('./types.js').SeedRecord} SeedRecord
 * @typedef {import('./types.js').PriorityRecord} PriorityRecord
 * @typedef {import('./types.js').PinRecord} PinRecord
 * @typedef {import('./types.js').FileRecord} FileRecord
 * @typedef {'mirror' | 'rare' | 'browse'} Mode
 * @typedef {'critical' | 'normal' | 'low'} Level
 * @typedef {(id: string, parent: string) => Level} Resolver the closest priority of an entry, from its id and its parent's
 */

export const MODES = ['mirror', 'rare', 'browse']
const TICK = 10000 // a round: the work waiting is looked at again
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
    /** @type {Map<string, Map<string, string>>} space key -> entry id -> 'pin' | 'open' (this device's `pin` records) */
    this._pins = new Map()
    /** @type {Map<string, string>} pin record id by space key + entry */
    this._pinIds = new Map()
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._wakeTimer = null
    /** @type {ReturnType<typeof setInterval> | null} */
    this._timer = null
    /** @type {Promise<unknown>} */
    this._chain = Promise.resolve()
    this._closed = false
  }

  // Follows a files space once: what changes in it may need a round.
  /** @param {string} key */
  _watch (key) {
    if (this._followed.has(key)) return
    this._followed.add(key)
    const space = this.sfs.hg.space(key)
    space.on('change', (/** @type {{ records: Array<{ type: string }> }} */ { records }) => {
      if (records.some((r) => r.type === 'priority')) { this._levels.delete(key); this._changed() }
      if (records.some((r) => r.type === 'file' || r.type === 'folder' || r.type === 'priority')) this._wake()
    })
    space.on('peers', () => this._wake())
  }

  // A round soon: the work waiting (pins to fetch...) is looked at again.
  _wake () {
    if (this._closed) return
    clearTimeout(this._wakeTimer ?? undefined)
    this._wakeTimer = setTimeout(() => {
      this._chain = this._chain.then(() => this._round()).catch(() => {})
    }, 200)
  }

  async _round () {
    if (this._closed) return
    await this._sweepPins()
  }

  /** @returns {Promise<void>} */
  _load () {
    this._loaded ??= (async () => {
      for (const r of /** @type {SeedRecord[]} */ ((await all(mine(this.sfs.hg, 'seed'))).items)) this._settings.set(r.space, { id: r.id, mode: r.mode, cap: r.cap })
      for (const r of /** @type {PinRecord[]} */ ((await all(mine(this.sfs.hg, 'pin'))).items)) this._pinSet(r.space, r.entry, r.kind, r.id)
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
    this._watch(key)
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

  /**
   * @param {string} space
   * @param {string} entry
   * @param {string | null} kind - null: forgotten
   * @param {string} [id] - the record's id
   */
  _pinSet (space, entry, kind, id = '') {
    let m = this._pins.get(space)
    if (!m) this._pins.set(space, m = new Map())
    if (kind) { m.set(entry, kind); this._pinIds.set(space + entry, id) } else { m.delete(entry); this._pinIds.delete(space + entry) }
  }

  /**
   * Pins a folder, a file or the space (`id` its key) on this device: its files are fetched, kept in
   * `app-storage/kept/` as `site.keep` does, never evicted, and placed in a linked folder of the space in mode
   * `chosen`. A folder pins what is under it, now and later. Local to this device. The fetch goes on behind this
   * call (`seed` events, `status()`); a file no online device holds is tried again when one connects.
   * `NOT_FOUND`: no such space or entry.
   * @param {string} space
   * @param {string} id
   * @returns {Promise<void>}
   */
  async pin (space, id) {
    await this._parentOf(space, id)
    await this._load()
    const was = this._pinIds.get(space + id)
    if (was) await this.sfs.hg.personal.edit(was, { kind: 'pin' })
    else this._pinSet(space, id, 'pin', (await this.sfs.hg.personal.put('pin', { space, entry: id, kind: 'pin' })).id)
    this._pinSet(space, id, 'pin', this._pinIds.get(space + id))
    this._watch(space)
    this._changed()
    this._wake()
  }

  /**
   * Stops pinning (what a pinned folder held stays, now evictable like what was read).
   * @param {string} space
   * @param {string} id
   * @returns {Promise<void>}
   */
  async unpin (space, id) {
    await this._load()
    const rec = this._pinIds.get(space + id)
    if (!rec || this._pins.get(space)?.get(id) !== 'pin') return
    const before = await this._pinnedFiles(space)
    await this.sfs.hg.personal.del(rec)
    this._pinSet(space, id, null)
    const after = await this._pinnedFiles(space)
    const held = /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(this.sfs.hg, 'held'))).items)
    const kept = path.join(this.sfs.appStorage, 'kept')
    for (const h of held) {
      if (h.space !== space || !before.has(h.entry) || after.has(h.entry) || path.dirname(h.path) !== kept) continue
      const to = path.join(this.sfs.appStorage, h.root)
      try {
        await fs.promises.rename(h.path, to)
      } catch { continue } // being served (Windows): stays kept
      await this.sfs.hg.personal.del(h.id)
      await recordHeld(this.sfs.hg, { root: h.root, path: to, size: h.size, space, entry: h.entry })
    }
    await this.sfs._evict()
    this._changed()
  }

  /**
   * @param {string} key
   * @returns {Promise<FileRecord[]>} the files of a space (not in the bin, not inside their records), by id
   */
  async _files (key) {
    const items = /** @type {FileRecord[]} */ ((await all(this.sfs.hg.space(key).query('file'))).items)
    return items.filter((r) => r.parent !== BIN && !inlineOf(r)).sort((a, b) => (a.id < b.id ? -1 : 1))
  }

  /**
   * The files a space's pins reach: pinned files, and what is under pinned folders (or the space).
   * @param {string} key
   * @returns {Promise<Set<string>>} entry ids
   */
  async _pinnedFiles (key) {
    const out = new Set()
    const pins = this._pins.get(key)
    if (!pins || ![...pins.values()].includes('pin')) return out
    const parents = new Map(/** @type {import('./types.js').FolderRecord[]} */ ((await all(this.sfs.hg.space(key).query('folder'))).items).map((f) => [f.id, f.parent]))
    /** @type {Map<string, boolean>} */
    const memo = new Map()
    /** @param {string} id @returns {boolean} */
    const under = (id) => {
      if (pins.get(id) === 'pin') return true
      if (id === key || !parents.has(id)) return false
      let r = memo.get(id)
      if (r === undefined) memo.set(id, r = under(/** @type {string} */ (parents.get(id))))
      return r
    }
    for (const f of await this._files(key)) if (pins.get(f.id) === 'pin' || under(f.parent)) out.add(f.id)
    return out
  }

  // Every pinned file held, in `kept/`: fetched, or moved there from the cache; a file held in a linked folder is
  // never evicted and stays where it is.
  async _sweepPins () {
    const kept = path.join(this.sfs.appStorage, 'kept')
    for (const [key, pins] of this._pins) {
      if (!pins.size || !spaceOf(this.sfs.hg, key)) continue
      const wanted = await this._pinnedFiles(key)
      if (!wanted.size) continue
      for (const f of await this._files(key)) {
        if (this._closed) return
        if (!wanted.has(f.id)) continue
        const root = rootOf(f.content)
        const here = await localPath(this.sfs.hg, root)
        const target = path.join(kept, root)
        if (here && (path.dirname(here) !== this.sfs.appStorage && path.dirname(here) !== path.join(this.sfs.appStorage, 'rare') && path.dirname(here) !== path.join(this.sfs.appStorage, 'mirror'))) continue
        await fs.promises.mkdir(kept, { recursive: true })
        if (here) {
          for (const h of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(this.sfs.hg, 'held').where({ root }))).items)) if (h.path === here) await this.sfs.hg.personal.del(h.id)
          try {
            await fs.promises.rename(here, target)
          } catch {
            await recordHeld(this.sfs.hg, { root, path: here, size: f.content.size, space: key, entry: f.id }) // being served: next round
            continue
          }
          this.sfs._used.delete(here)
          await recordHeld(this.sfs.hg, { root, path: target, size: f.content.size, space: key, entry: f.id })
        } else {
          await fs.promises.rm(target, { force: true })
          await this.sfs.space(key).fetch(f.id, target).catch(() => {}) // no holder online: the next round
        }
        this._changed()
      }
    }
  }

  async start () {
    await this._load()
    for (const key of this._pins.keys()) if (spaceOf(this.sfs.hg, key)) this._watch(key)
    this._timer = setInterval(() => this._wake(), TICK)
    this._wake()
  }

  async close () {
    this._closed = true
    clearInterval(this._timer ?? undefined)
    clearTimeout(this._wakeTimer ?? undefined)
    clearTimeout(this._emitTimer ?? undefined)
  }
}
