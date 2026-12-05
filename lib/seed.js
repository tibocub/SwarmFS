// The seed policy of this device (spec 011): what to hold for the network, within what it is willing to give.
// Settings are records of the personal space written by this device only; nothing here is written to a files space
// but the `priority` hints.

import { SwarmFSError } from './errors.js'
import fs from 'fs'
import path from 'path'
import Protomux from 'protomux'
import b4a from 'b4a'
import { mine, all, localPath, recordHeld, shareHeld, spaceOf } from './holdings.js'
import { freeSpace, floor } from './trash.js'
import { siteOf } from './members.js'
import { today, Tracker, checksum, bitsOf, encode, decode, BITMAP, REQUEST } from './seeders.js'
import { LEVELS, BIN, inlineOf, rootOf } from './types.js'
import { Partials } from './partial.js'
import { sweepVersions } from './retention.js'

/**
 * @typedef {import('./types.js').SeedRecord} SeedRecord
 * @typedef {import('./types.js').PriorityRecord} PriorityRecord
 * @typedef {import('./types.js').PinRecord} PinRecord
 * @typedef {import('./types.js').FileRecord} FileRecord
 * @typedef {import('stream').Duplex & { remotePublicKey: Uint8Array }} Stream
 * @typedef {'mirror' | 'rare' | 'browse'} Mode
 * @typedef {'critical' | 'normal' | 'low'} Level
 * @typedef {(id: string, parent: string) => Level} Resolver the closest priority of an entry, from its id and its parent's
 */

export const MODES = ['mirror', 'rare', 'browse']
const PROTOCOL = 'swarmfs-seed/0'
const SEND_MS = 1000 // a space's bitmap goes to its peers at most this often
const WANTED = 3 // seeders a file should have, unless the space says otherwise (setWanted); the priority moves it: +2 critical, -2 low
const PARALLEL = 3 // rare or mirrored files of one space fetched at once
const TICK = 10000 // a round: the work waiting is looked at again
const EMIT_MS = 250 // `seed` events: a burst of changes says it once

/**
 * Bytes held for a space, by why (`kept/` pins and installed sites; what was read or mirrored; rare fetches for
 * others; site files read).
 * @typedef {object} Used
 * @property {number} pinned
 * @property {number} requested
 * @property {number} helping
 * @property {number} cache
 * @property {number} total
 */

/**
 * A file at risk: 0 or 1 seeders.
 * @typedef {{ id: string, name: string, size: number, seeders: number }} AtRisk
 */

/**
 * One file of a space in {@link Seed#status}.
 * @typedef {object} FileStatus
 * @property {string} id
 * @property {string} name
 * @property {boolean} pinned - pinned here, or under a pinned folder
 * @property {boolean} held - its bytes are on this device
 * @property {boolean} partial - being fetched now
 * @property {number | null} seeders - null: unknown
 * @property {Level} priority
 */

/**
 * @typedef {object} SpaceStatus
 * @property {string} key
 * @property {string} name
 * @property {'files' | 'site'} kind
 * @property {Mode} mode
 * @property {number | null} cap - this space's cap; null: none set
 * @property {Used} used
 * @property {number | null} health - an estimate (connected peers and last-seen only): the share of the space's bytes,
 *   weighted by priority (critical 3, normal 2, low 1), with at least the wanted seeders (5, 3, 1); null: not tracked or unknown
 * @property {AtRisk[]} atRisk - files with 0 or 1 seeders, the fewest first (at most 100; `atRiskCount` is all)
 * @property {number} atRiskCount
 * @property {Array<{ id: string, name: string, size: number, done: number }>} queue - files due for fetching, the
 *   ones fetching now first, with the bytes done
 * @property {FileStatus[]} [files] - with `{ files: true }`
 */

/**
 * @typedef {object} SeedStatus
 * @property {number | null} cap - the device cap; null: none set
 * @property {number} limit - what holds in force for the device: its cap, else `appStorageMax`
 * @property {Used} used - the whole device
 * @property {boolean} paused
 * @property {SpaceStatus[]} spaces
 */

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
    /** @type {Map<string, { id: string, mode: string, cap: number, wanted: number, upload: number }>} space key ('' the device) -> its record */
    this._settings = new Map()
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._emitTimer = null
    /** @type {Map<string, Map<string, Level>>} space key -> target -> level, until a priority record changes */
    this._levels = new Map()
    this._levelsGeneration = 0 // counts invalidations: a read that began before one must not be kept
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
    this._paused = false
    /** @type {Map<string, { space: string, id: string, name: string, size: number, done: number }>} files being fetched, by entry id */
    this._queue = new Map()
    /** @type {Map<string, Array<{ id: string, name: string, size: number }>>} space key -> files due (rare or mirrored, not held yet) */
    this._due = new Map()
    /** @type {Set<string>} spaces said to be stuck on their last copies, until room is made */
    this._said = new Set()
    /** @type {Set<string>} files being fetched by the seed loop */
    this._busy = new Set()
    /** @type {Map<string, number>} space key -> bytes of the files being fetched by the seed loop */
    this._flying = new Map()
    /** the rarest groups of big files held (lib/partial.js) */
    this.partials = new Partials(this)
    /** @type {Map<string, Tracker>} tracked spaces' (mirror, rare) holdings of the others */
    this._trackers = new Map()
    /** @type {Map<string, Promise<Tracker>>} */
    this._reading = new Map()
    /** @type {Map<string, { at: number, files: FileRecord[] }>} */
    this._fileCache = new Map()
    /** @type {WeakMap<object, { send: (m: Uint8Array) => boolean, opened: boolean }>} stream -> its channel */
    this._channels = new WeakMap()
    /** @type {WeakSet<object>} */
    this._paired = new WeakSet()
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this._sending = new Map()
    /** @type {Map<string, number>} when a space's bitmap last went out */
    this._sent = new Map()
    /** @type {Map<string, Set<object>>} streams whose bitmap did not match our list: asked again when it changes */
    this._missed = new Map()
  }

  // Follows a files space once: what changes in it may need a round.
  /** @param {string} key */
  _watch (key) {
    if (this._followed.has(key)) return
    this._followed.add(key)
    const space = this.sfs.hg.space(key)
    space.on('change', (/** @type {{ records: Array<{ type: string }> }} */ { records }) => {
      if (records.some((r) => r.type === 'priority')) { this._levels.delete(key); this._levelsGeneration++; this._changed() }
      if (records.some((r) => r.type === 'file' || r.type === 'folder' || r.type === 'priority')) this._wake()
      if (records.some((r) => r.type === 'file')) { this._fileCache.delete(key); this._announce(key) }
    })
    space.on('peers', () => this._wake())
    space.on('member-connection', (/** @type {Stream} */ stream) => this._open(stream))
    space.on('member-disconnection', (/** @type {Stream} */ _stream, /** @type {{ device: string }} */ peer) => this._trackers.get(key)?.gone(peer.device))
    for (const m of space.memberConnections()) this._open(/** @type {Stream} */ (m.stream))
  }

  /** @param {string} key */
  _tracked (key) {
    const mode = this._settings.get(key)?.mode
    return mode === 'mirror' || mode === 'rare'
  }

  // A round soon: the work waiting (pins to fetch...) is looked at again.
  /** @param {boolean} [now] - without the short wait */
  _wake (now = false) {
    if (this._closed) return
    clearTimeout(this._wakeTimer ?? undefined)
    this._wakeTimer = setTimeout(() => {
      this._chain = this._chain.then(() => this._round()).catch(() => {})
    }, now ? 0 : 200)
  }

  /**
   * Holds off fetching for others (mode `rare`) while the host says so (battery, a metered network): serving
   * goes on, and so does what was asked for (pins, reads, a mirrored space). `pause(false)` runs a round at once.
   * @param {boolean} on
   */
  pause (on) {
    if (this._paused === !!on) return
    this._paused = !!on
    this._emit({ action: on ? 'paused' : 'resumed' })
    if (!on) this._wake(true)
  }

  async _round () {
    if (this._closed) return
    await this._sweepPins()
    await sweepVersions(this.sfs, () => this._closed).catch(() => {}) // an owner's or admin's device keeps old versions (FR-008)
    for (const [key, s] of [...this._settings]) {
      if (key && (s.mode === 'rare' || s.mode === 'mirror') && spaceOf(this.sfs.hg, key)) await this._fill(key, s.mode)
    }
    for (const [key, t] of this._trackers) if (spaceOf(this.sfs.hg, key)) t.setIds((await this._files(key)).map((f) => f.id))
    await this._saveTrackers()
  }

  /** @returns {Promise<void>} */
  _load () {
    this._loaded ??= (async () => {
      for (const r of /** @type {SeedRecord[]} */ ((await all(mine(this.sfs.hg, 'seed'))).items)) this._settings.set(r.space, { id: r.id, mode: r.mode, cap: r.cap, wanted: r.wanted, upload: r.upload })
      for (const r of /** @type {PinRecord[]} */ ((await all(mine(this.sfs.hg, 'pin'))).items)) this._pinSet(r.space, r.entry, r.kind, r.id)
    })()
    return this._loaded
  }

  /**
   * @param {string} scope
   * @param {{ mode?: string, cap?: number, wanted?: number, upload?: number }} change
   */
  async _write (scope, change) {
    await this._load()
    const was = this._settings.get(scope)
    const next = { mode: was?.mode ?? '', cap: was?.cap ?? 0, wanted: was?.wanted ?? 0, upload: was?.upload ?? 0, ...change }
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
    if (this._tracked(space)) { // ask the peers for what they hold, once
      this._watch(space)
      for (const m of this.sfs.hg.space(space).memberConnections()) {
        const c = this._channels.get(/** @type {Stream} */ (m.stream))
        if (c?.opened) c.send(encode(REQUEST, space))
      }
    } else if (this._trackers.delete(space)) {
      this._reading.delete(space)
      await fs.promises.rm(this._trackerFile(space), { force: true })
    }
    this._wake()
  }

  /**
   * The most this device sends to everyone together, bytes per second; `null` removes it. Remembered, unless
   * `SwarmFS.open` was given an `uploadLimit`, which wins. `INVALID_PARAMS`: not a positive integer.
   * @param {number | null} bytes
   * @returns {Promise<void>}
   */
  async setUploadLimit (bytes) {
    if (bytes !== null && !(Number.isSafeInteger(bytes) && bytes > 0)) throw new SwarmFSError('INVALID_PARAMS', 'upload limit: a positive number of bytes per second, or null')
    await this._write('', { upload: bytes ?? 0 })
    if (!this.sfs._uploadGiven) this.sfs.transfer.setUploadLimit(bytes ?? 0)
  }

  /** @returns {Promise<number | null>} the limit set with {@link Seed#setUploadLimit}, bytes per second */
  async getUploadLimit () {
    await this._load()
    return this._settings.get('')?.upload || null
  }

  /**
   * How many other seeders a file of a space should have on this device's view: fewer is rare. The priority moves
   * it: two more for critical, two fewer (at least 1) for low. 3 until set; `null` sets it back. A choice of this
   * device. `NOT_FOUND`: no such space; `INVALID_PARAMS`: not a whole number from 1 to 20.
   * @param {string} space - the space key
   * @param {number | null} seeders
   * @returns {Promise<void>}
   */
  async setWanted (space, seeders) {
    this.sfs.space(space) // NOT_FOUND
    if (seeders !== null && !(Number.isInteger(seeders) && seeders >= 1 && seeders <= 20)) throw new SwarmFSError('INVALID_PARAMS', 'wanted seeders: a whole number from 1 to 20, or null')
    await this._write(space, { wanted: seeders ?? 0 })
    this._wake()
  }

  /**
   * @param {string} space
   * @param {Level} level
   * @returns {number} seeders a file of that level should have
   */
  wanted (space, level) {
    const n = this._settings.get(space)?.wanted || WANTED
    return level === 'critical' ? n + 2 : level === 'low' ? Math.max(1, n - 2) : n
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
    await this.sfs._evict() // a lower cap takes effect now
    this._wake()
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
    this._levelsGeneration++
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
      const generation = this._levelsGeneration
      const records = /** @type {PriorityRecord[]} */ ((await all(this.sfs.hg.space(key).query('priority'))).items).sort((a, b) => a.stamp - b.stamp)
      map = new Map(records.map((r) => [r.target, /** @type {Level} */ (r.level)]))
      // A priority that arrived while the query ran is not in `records` and its invalidation found nothing to drop:
      // keeping this map would hide it until the next change
      if (generation === this._levelsGeneration) this._levels.set(key, map)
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
    await this.sfs._remotePass(space)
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
    /** @type {Map<string, import('./types.js').HeldRecord[]>} */
    const byPath = new Map()
    for (const h of held) if (path.dirname(h.path) === kept) byPath.set(h.path, [...(byPath.get(h.path) || []), h])
    for (const [file, hs] of byPath) {
      if (!hs.some((h) => h.space === space && before.has(h.entry) && !after.has(h.entry))) continue
      let other = false // pinned for another space too: stays
      for (const h of hs) if (h.space !== space && (await this._pinnedFiles(h.space)).has(h.entry)) other = true
      if (other) continue
      const to = path.join(this.sfs.appStorage, hs[0].root)
      try {
        await fs.promises.rename(file, to)
      } catch { continue } // being served (Windows): stays kept
      for (const h of hs) await this.sfs.hg.personal.edit(h.id, { path: to })
    }
    await this.sfs._evict()
    this._changed()
  }

  /**
   * The files a `chosen` linked folder places: pinned ones (and what is under pinned folders), and the ones opened.
   * @param {string} key
   * @returns {Promise<Set<string>>} entry ids
   */
  async _placed (key) {
    await this._load()
    const out = await this._pinnedFiles(key)
    for (const [id, kind] of this._pins.get(key) ?? []) if (kind === 'open') out.add(id)
    return out
  }

  /**
   * A file of a space was opened ({@link Drive#fetch}): a linked folder of the space in mode `chosen` places it from now on.
   * @param {string} key
   * @param {string} id
   * @param {string} [file] - where it was fetched to: the seed's own folders are not an opening
   */
  async _opened (key, id, file) {
    if (file && ['rare', 'mirror', 'kept'].some((d) => path.dirname(file) === path.join(this.sfs.appStorage, d))) return
    await this._load()
    if (this._pins.get(key)?.has(id)) return
    if (!(await this.sfs._links()).some((l) => l.space === key && l.mode === 'chosen')) return
    this._pinSet(key, id, 'open', (await this.sfs.hg.personal.put('pin', { space: key, entry: id, kind: 'open' })).id)
    await this.sfs._remotePass(key)
  }

  /**
   * @param {string} key
   * @returns {Promise<FileRecord[]>} the files of a space (not in the bin, not inside their records), by id
   */
  async _files (key) {
    const cached = this._fileCache.get(key)
    if (cached && Date.now() - cached.at < SEND_MS) return cached.files
    const items = /** @type {FileRecord[]} */ ((await all(this.sfs.hg.space(key).query('file'))).items)
    const files = items.filter((r) => r.parent !== BIN && !inlineOf(r)).sort((a, b) => (a.id < b.id ? -1 : 1))
    this._fileCache.set(key, { at: Date.now(), files })
    return files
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

  // Files of a space that are due, fetched into app storage (`rare/` or `mirror/`) while the caps and the floor allow:
  // priority first, then the fewest seeders, then at random (devices starting together spread out). A rare file nobody
  // online holds stays due: the next round tries again.
  /**
   * @param {string} key
   * @param {'rare' | 'mirror'} mode
   */
  async _fill (key, mode) {
    const tracker = await this._tracker(key)
    const files = await this._files(key)
    tracker.setIds(files.map((f) => f.id))
    /** @type {Map<string, import('./types.js').HeldRecord[]>} */
    const heldBy = new Map()
    for (const h of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(this.sfs.hg, 'held'))).items)) if (h.root !== '') heldBy.set(h.root, [...(heldBy.get(h.root) || []), h])
    const level = await this._resolver(key)
    const due = []
    for (let i = 0; i < files.length; i++) {
      const f = files[i]
      const root = rootOf(f.content)
      if (heldBy.has(root) && await shareHeld(this.sfs.hg, root, key, f.id, heldBy.get(root))) continue // held already, for this entry too
      const lv = level(f.id, f.parent)
      const seeders = tracker.seeders(i)
      if (mode === 'rare' && !(tracker.known && seeders < this.wanted(key, lv))) continue
      due.push({ f, lv, seeders, r: Math.random() })
    }
    due.sort((a, b) => LEVELS.indexOf(b.lv) - LEVELS.indexOf(a.lv) || a.seeders - b.seeders || a.r - b.r)
    this._due.set(key, due.map((d) => ({ id: d.f.id, name: d.f.name, size: d.f.content.size })))
    if (!due.length) return
    this._changed()
    const dir = path.join(this.sfs.appStorage, mode)
    let failed = 0
    let spent = false // the budget is used up
    /** @type {Set<Promise<void>>} */
    const running = new Set()
    for (const { f, lv, seeders } of due) {
      if (running.size >= PARALLEL) await Promise.race(running)
      if (this._closed || (mode === 'rare' && this._paused) || failed >= 3 || spent) break
      const root = rootOf(f.content)
      const target = path.join(dir, root)
      if (this._busy.has(target)) continue
      if (mode === 'rare' && f.content.size >= this.sfs.partialMin) { // a big file: its rarest blocks only
        this._busy.add(target)
        this._queue.set(f.id, { space: key, id: f.id, name: f.name, size: f.content.size, done: 0 })
        const part = (async () => {
          try {
            const r = await this.partials.fill(key, f, lv, seeders, () => this._closed || this._paused)
            if (r === 'failed') failed++
            else if (r === 'full') spent = true
          } catch {
            failed++
          } finally {
            this._busy.delete(target)
            this._queue.delete(f.id)
          }
          this._changed()
        })()
        running.add(part)
        part.then(() => running.delete(part))
        continue
      }
      const room = await this._evict({ need: f.content.size, space: key, incoming: { level: lv, seeders } })
      if (!room.ok) break // the budget is spent (or only a last copy could go): nothing more for this space
      this._busy.add(target)
      this._flying.set(key, (this._flying.get(key) ?? 0) + f.content.size)
      this._queue.set(f.id, { space: key, id: f.id, name: f.name, size: f.content.size, done: 0 })
      const one = (async () => {
        try {
          await fs.promises.mkdir(dir, { recursive: true })
          await fs.promises.rm(target, { force: true })
          await this.sfs.space(key).fetch(f.id, target)
        } catch {
          failed++ // no holder online, or it stalled: the next round
        } finally {
          this._busy.delete(target)
          this._flying.set(key, (this._flying.get(key) ?? 0) - f.content.size)
          this._queue.delete(f.id)
        }
        this._changed()
      })()
      running.add(one)
      one.then(() => running.delete(one))
    }
    await Promise.all(running)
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
        if (here) await shareHeld(this.sfs.hg, root, key, f.id)
        if (here && (path.dirname(here) !== this.sfs.appStorage && path.dirname(here) !== path.join(this.sfs.appStorage, 'rare') && path.dirname(here) !== path.join(this.sfs.appStorage, 'mirror'))) continue
        await fs.promises.mkdir(kept, { recursive: true })
        if (here) {
          try {
            await fs.promises.rename(here, target)
          } catch {
            continue // being served (Windows): next round
          }
          this.sfs._used.delete(here)
          // every space's record of the copy follows it
          for (const h of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(this.sfs.hg, 'held').where({ root }))).items)) if (h.path === here) await this.sfs.hg.personal.edit(h.id, { path: target })
        } else {
          await fs.promises.rm(target, { force: true })
          await this.sfs.space(key).fetch(f.id, target).catch(() => {}) // no holder online: the next round
        }
        this._changed()
      }
    }
  }

  // The wire: one channel per member stream (swarmwire's is another), carrying bitmaps of the files a device holds.
  /** @param {Stream} stream */
  _open (stream) {
    if (this._channels.has(stream) || this._closed) return
    const mux = Protomux.from(stream)
    if (!this._paired.has(stream)) { // the other side may open first: take it then
      this._paired.add(stream)
      mux.pair({ protocol: PROTOCOL }, () => this._open(stream))
    }
    /** @type {{ send: (m: Uint8Array) => boolean, opened: boolean }} */
    const state = { send: () => false, opened: false }
    const channel = mux.createChannel({
      protocol: PROTOCOL,
      onopen: () => { state.opened = true; this._greet(stream).catch(() => {}) },
      onclose: () => { this._channels.delete(stream) }
    })
    if (!channel) return
    const message = channel.addMessage({ encoding: RAW, onmessage: (/** @type {Uint8Array} */ buf) => { this._recv(stream, buf).catch(() => {}) } })
    state.send = (m) => message.send(m)
    this._channels.set(stream, state)
    channel.open()
  }

  // Our bitmap of every space this stream's device shares with us.
  /** @param {Stream} stream */
  async _greet (stream) {
    for (const key of this._followed) {
      const space = spaceOf(this.sfs.hg, key)
      if (space && space.memberConnections().some((m) => m.stream === stream)) await this._sendTo(key, stream)
    }
  }

  /**
   * @param {string} key
   * @returns {Promise<{ count: number, check: number, bits: Uint8Array }>} which of the space's files this device holds
   */
  async _bitmap (key) {
    const files = await this._files(key)
    // only what this device would serve for this space: a record of the space names the root
    const roots = new Set(/** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(this.sfs.hg, 'held'))).items).filter((h) => h.root !== '' && h.space === key).map((h) => h.root))
    return { count: files.length, check: checksum(files.map((f) => f.id)), bits: bitsOf(files.length, (i) => roots.has(rootOf(files[i].content))) }
  }

  /**
   * @param {string} key
   * @param {Stream} stream
   */
  async _sendTo (key, stream) {
    const c = this._channels.get(stream)
    if (c?.opened) c.send(encode(BITMAP, key, await this._bitmap(key)))
  }

  // To every peer of the space, at most once a second: a change is said once a burst has ended.
  /** @param {string} key */
  _announce (key) {
    if (this._sending.has(key) || this._closed) return
    const wait = Math.max(0, SEND_MS - (Date.now() - (this._sent.get(key) || 0)))
    this._sending.set(key, setTimeout(() => {
      this._sending.delete(key)
      this._sent.set(key, Date.now())
      this._sendAll(key).catch(() => {})
    }, wait))
  }

  /** @param {string} key */
  async _sendAll (key) {
    const space = spaceOf(this.sfs.hg, key)
    if (!space || this._closed) return
    const streams = space.memberConnections().map((m) => /** @type {Stream} */ (m.stream)).filter((st) => this._channels.get(st)?.opened)
    const missed = this._missed.get(key)
    this._missed.delete(key)
    for (const st of streams) if (missed?.has(st)) this._channels.get(st)?.send(encode(REQUEST, key)) // theirs came over another list
    if (!streams.length) return
    const msg = encode(BITMAP, key, await this._bitmap(key))
    for (const st of streams) this._channels.get(st)?.send(msg)
  }

  /**
   * @param {Stream} stream
   * @param {Uint8Array} buf
   */
  async _recv (stream, buf) {
    const m = decode(buf)
    if (!m) return
    const space = spaceOf(this.sfs.hg, m.space)
    const conn = space?.memberConnections().find((c) => c.stream === stream) // only a member of the space says anything of it
    if (!space || !conn) return
    if (m.kind === REQUEST) return this._sendTo(m.space, stream)
    if (!this._tracked(m.space) || !m.map) return
    const bits = b4a.from(m.map.bits) // a copy: the buffer is the wire's
    const tracker = await this._tracker(m.space)
    tracker.setIds((await this._files(m.space)).map((f) => f.id))
    tracker.connected.add(conn.device)
    if (tracker.receive(conn.device, m.map.count, m.map.check, bits)) {
      this._changed()
      this._wake()
    } else {
      let set = this._missed.get(m.space)
      if (!set) this._missed.set(m.space, set = new Set())
      set.add(stream)
    }
  }

  /**
   * @param {string} key
   * @returns {Promise<Tracker>}
   */
  _tracker (key) {
    const have = this._trackers.get(key)
    if (have) return Promise.resolve(have)
    let p = this._reading.get(key)
    if (!p) {
      p = (async () => {
        let t
        try { t = Tracker.from(await fs.promises.readFile(this._trackerFile(key), 'utf8')) } catch { t = new Tracker() }
        this._trackers.set(key, t)
        return t
      })()
      this._reading.set(key, p)
    }
    return p
  }

  /** @param {string} key */
  _trackerFile (key) {
    return path.join(this.sfs.hg.dir, 'seed', key + '.json')
  }

  async _saveTrackers () {
    for (const [key, t] of this._trackers) {
      if (!t.dirty) continue
      t.dirty = false
      await fs.promises.mkdir(path.dirname(this._trackerFile(key)), { recursive: true })
      await fs.promises.writeFile(this._trackerFile(key), t.toJSON())
    }
  }

  /**
   * How many other devices were seen holding a file in the last 7 days (connected ones as last said); never this
   * device. Known only for a space in mode `rare` or `mirror` that peers have told about.
   * @param {string} space
   * @param {string} id
   * @returns {number | null} null: not known
   */
  seedersOf (space, id) {
    const t = this._trackers.get(space)
    if (!t || !t.known) return null
    const i = t.indexOf(id)
    return i < 0 ? null : t.seeders(i)
  }

  // Is a device of another person, or another device of this one, connected in the file's space now? (For a file whose
  // seeders are not tracked: with nobody there, this copy may be the last.)
  /** @param {import('./types.js').HeldRecord} h */
  async _otherOnline (h) {
    const space = spaceOf(this.sfs.hg, h.space)
    if (!space) return true // gone from here: the cache's old rule
    const me = this.sfs.hg.device.publicKey
    return space.memberConnections().some((m) => m.device !== me)
  }

  /**
   * @param {string} space
   * @param {number} bytes
   * @param {1 | -1} sign
   */
  _fly (space, bytes, sign) {
    this._flying.set(space, (this._flying.get(space) ?? 0) + sign * bytes)
  }

  /**
   * A whole fetch of a file takes over from what was held of it in part: that is dropped first.
   * @param {string} root
   */
  async dropPartial (root) {
    await this.partials.drop(root)
  }

  /**
   * Makes room: drops what is over a cap (the device's, a space's) or past `minFree`, plus `need` bytes about to
   * come. Never pinned or kept files, never mirrored ones, never one being fetched. Low priority before normal
   * before critical; inside a level the file with the most seeders first, then the least recently read. A file no
   * other device was seen holding is the last copy and is never dropped to make room: then `ok` is false, `lastCopy`
   * true, and a `'last-copy'` event says so. Making room for a file (`incoming`), only what is worth less goes.
   * @param {{ need?: number, space?: string, incoming?: { level: Level, seeders: number }, keep?: string }} [opts] `keep`: a root held in part that is not to go
   * @returns {Promise<{ ok: boolean, lastCopy: boolean }>}
   */
  async _evict ({ need = 0, space = '', incoming, keep } = {}) {
    const sfs = this.sfs
    await this._load()
    await fs.promises.mkdir(sfs.appStorage, { recursive: true })
    const rare = path.join(sfs.appStorage, 'rare')
    const mirror = path.join(sfs.appStorage, 'mirror')
    /** @type {Map<string, import('./types.js').HeldRecord[]>} path -> its held records; `kept/` (pins, installed sites) is the person's choice, outside the caps */
    const byPath = new Map()
    for (const h of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(sfs.hg, 'held'))).items)) {
      if (h.root === '' || ![sfs.appStorage, rare, mirror].includes(path.dirname(h.path))) continue
      byPath.set(h.path, [...(byPath.get(h.path) || []), h])
    }
    let used = 0
    /** @type {Map<string, number>} */
    const usedBy = new Map()
    for (const [sp, n] of this._flying) { // fetches in progress count: they are about to be held
      used += n
      usedBy.set(sp, n)
    }
    for (const [, hs] of byPath) {
      used += hs[0].size
      for (const sp of new Set(hs.map((h) => h.space))) usedBy.set(sp, (usedBy.get(sp) || 0) + hs[0].size)
    }
    for (const p of this.partials.held.values()) { // held in part: the groups here
      const n = this.partials.bytes(p)
      used += n
      usedBy.set(p.space, (usedBy.get(p.space) || 0) + n)
    }
    const deviceLimit = this._deviceCap() ?? sfs.appStorageMax
    // what this device holds for its circles (hypergraph's holding) draws on the same device budget, and comes first
    if (this._deviceCap() !== null) used += sfs.hg.holding().used
    const min = await floor(sfs.appStorage, sfs.minFree)
    let free = (await freeSpace(sfs.appStorage)).free - need
    /** @returns {string | null | undefined} '': the device or the disk is short; a key: that space is over its cap; null: fine */
    const short = () => {
      if (used + need > deviceLimit || free < min) return ''
      for (const [sp, n] of usedBy) {
        const cap = this._cap(sp)
        if (cap && n + (sp === space ? need : 0) > cap) return sp
      }
      return null
    }
    if (short() === null) { this._said.delete(space); return { ok: true, lastCopy: false } }

    /** @type {Array<{ hs: import('./types.js').HeldRecord[], space: string, size: number, root?: string, level: number, seeders: number | null, read: number }>} a file, or (`root`, no `hs`) one held in part */
    const candidates = []
    /** @type {Map<string, Resolver>} */
    const resolvers = new Map()
    for (const [file, hs] of byPath) {
      if (path.dirname(file) !== sfs.appStorage && path.dirname(file) !== rare) continue
      if (sfs._holding.has(file) || this._busy.has(file)) continue
      const h = hs[0]
      let level = 'normal'
      const sp = spaceOf(sfs.hg, h.space)
      if (sp && (await this._priorities(h.space)).size) {
        let r = resolvers.get(h.space)
        if (!r) resolvers.set(h.space, r = await this._resolver(h.space))
        const { record } = /** @type {{ record: import('./types.js').EntryRecord | null }} */ (await sp.get(h.entry))
        if (record) level = r(record.id, record.parent)
      }
      candidates.push({ hs, space: h.space, size: h.size, level: LEVELS.indexOf(level), seeders: this.seedersOf(h.space, h.entry), read: sfs._used.get(file) || 0 })
    }
    for (const [root, p] of this.partials.held) {
      if (root === keep) continue
      let level = 'normal'
      const sp = spaceOf(sfs.hg, p.space)
      if (sp && (await this._priorities(p.space)).size) {
        let r = resolvers.get(p.space)
        if (!r) resolvers.set(p.space, r = await this._resolver(p.space))
        const { record } = /** @type {{ record: import('./types.js').EntryRecord | null }} */ (await sp.get(p.id))
        if (record) level = r(record.id, record.parent)
      }
      candidates.push({ hs: [], space: p.space, size: this.partials.bytes(p), root, level: LEVELS.indexOf(level), seeders: this.seedersOf(p.space, p.id), read: 0 })
    }
    // unknown seeders weigh as the wanted number: a file known to have more goes first, one known to have fewer goes later
    candidates.sort((a, b) => a.level - b.level || (b.seeders ?? WANTED) - (a.seeders ?? WANTED) || a.read - b.read)
    let lastCopy = false
    for (const c of candidates) {
      const need1 = short()
      if (need1 === null) break
      if (need1 && c.space !== need1 && !c.hs.some((h) => h.space === need1)) continue // only that space's files help its cap
      if (c.seeders === 0 && !c.root) { lastCopy = true; continue } // a file held in part is not a whole copy
      if (c.seeders === null && !c.root && !(await this._otherOnline(c.hs[0]))) { lastCopy = true; continue } // unknown: the last unless another holder is online
      // for an incoming file only what is worth less goes: a lower level, or at the same one a file with seeders to spare
      if (incoming && !(c.level < LEVELS.indexOf(incoming.level) || (c.level === LEVELS.indexOf(incoming.level) && (c.seeders ?? 1e9) > this.wanted(c.space, /** @type {Level} */ (LEVELS[c.level]))))) continue
      if (c.root) {
        await this.partials.drop(c.root)
        used -= c.size
        free += c.size
        usedBy.set(c.space, (usedBy.get(c.space) || 0) - c.size)
        continue
      }
      const file = c.hs[0].path
      try {
        await fs.promises.rm(file, { force: true })
      } catch {
        continue // being served (Windows): next time
      }
      for (const h of c.hs) await sfs.hg.personal.del(h.id)
      sfs._used.delete(file)
      used -= c.hs[0].size
      free += c.hs[0].size
      for (const sp of new Set(c.hs.map((h) => h.space))) usedBy.set(sp, (usedBy.get(sp) || 0) - c.hs[0].size)
    }
    const ok = short() === null
    if (!ok && lastCopy && !this._said.has(space)) {
      this._said.add(space)
      this._emit({ action: 'last-copy', space })
    }
    if (ok) this._said.delete(space)
    this._changed()
    return { ok, lastCopy: !ok && lastCopy }
  }

  /**
   * What this device holds for the network and how well each space is held, as of now. Health and seeders are
   * estimates: only connected peers and last-seen are known.
   * @param {object} [opts]
   * @param {boolean} [opts.files=false] - also each file's `pinned`, `held`, `partial`, `seeders` and `priority`
   * @returns {Promise<SeedStatus>}
   */
  async status ({ files = false } = {}) {
    const sfs = this.sfs
    await this._load()
    const kept = path.join(sfs.appStorage, 'kept')
    /** @type {Map<string, Used>} */
    const used = new Map()
    /** @type {Used} */
    const device = { pinned: 0, requested: 0, helping: 0, cache: 0, total: 0 }
    /** @type {Set<string>} */
    const seen = new Set()
    const sites = new Set()
    for (const { key, parent } of sfs.hg.spaces()) if (!parent && (await siteOf(sfs.hg.space(key))).site) sites.add(key)
    for (const h of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(sfs.hg, 'held'))).items)) {
      const dir = path.dirname(h.path)
      if (h.root === '' || seen.has(h.path) || ![sfs.appStorage, kept, path.join(sfs.appStorage, 'rare'), path.join(sfs.appStorage, 'mirror')].includes(dir)) continue
      seen.add(h.path)
      const sp = spaceOf(sfs.hg, h.space)
      const top = sp?.parent ?? h.space
      const u = used.get(top) ?? { pinned: 0, requested: 0, helping: 0, cache: 0, total: 0 }
      used.set(top, u)
      const kind = dir === kept ? 'pinned' : dir === path.join(sfs.appStorage, 'rare') ? 'helping' : sites.has(top) ? 'cache' : 'requested'
      for (const x of [u, device]) { x[kind] += h.size; x.total += h.size }
    }
    for (const [, p] of this.partials.held) { // held in part: bytes helping others
      const top = spaceOf(sfs.hg, p.space)?.parent ?? p.space
      const u = used.get(top) ?? { pinned: 0, requested: 0, helping: 0, cache: 0, total: 0 }
      used.set(top, u)
      const n = this.partials.bytes(p)
      for (const x of [u, device]) { x.helping += n; x.total += n }
    }
    const heldRoots = new Set(/** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(sfs.hg, 'held'))).items).filter((h) => h.root !== '').map((h) => h.root))
    const day = today()
    /** @type {SpaceStatus[]} */
    const spaces = []
    for (const { key, name, parent } of sfs.hg.spaces()) {
      if (parent) continue
      const kind = sites.has(key) ? 'site' : 'files'
      /** @type {SpaceStatus} */
      const out = { key, name, kind, mode: await this.getMode(key), cap: this._cap(key), used: used.get(key) ?? { pinned: 0, requested: 0, helping: 0, cache: 0, total: 0 }, health: null, atRisk: [], atRiskCount: 0, queue: [] }
      spaces.push(out)
      if (kind === 'site') continue
      const list = await this._files(key)
      const level = await this._resolver(key)
      const tracker = this._trackers.get(key)
      if (tracker) tracker.setIds(list.map((f) => f.id))
      const pinned = await this._pinnedFiles(key)
      const known = !!tracker?.known
      let weight = 0
      let good = 0
      /** @type {AtRisk[]} */
      const risk = []
      /** @type {FileStatus[]} */
      const per = []
      for (let i = 0; i < list.length; i++) {
        const f = list[i]
        const lv = level(f.id, f.parent)
        const seeders = known ? /** @type {Tracker} */ (tracker).seeders(i, day) : null
        if (seeders !== null) {
          const w = ({ critical: 3, normal: 2, low: 1 }[lv]) * (f.content.size || 1)
          weight += w
          if (seeders >= this.wanted(key, lv)) good += w
          if (seeders <= 1) risk.push({ id: f.id, name: f.name, size: f.content.size, seeders })
        }
        if (files) per.push({ id: f.id, name: f.name, pinned: pinned.has(f.id), held: heldRoots.has(rootOf(f.content)), partial: this._queue.has(f.id), seeders, priority: lv })
      }
      if (known) out.health = weight ? good / weight : 1
      risk.sort((a, b) => a.seeders - b.seeders)
      out.atRiskCount = risk.length
      out.atRisk = risk.slice(0, 100)
      const now = [...this._queue.values()].filter((q) => q.space === key).map(({ id, name, size, done }) => ({ id, name, size, done }))
      out.queue = [...now, ...(this._due.get(key) ?? []).filter((d) => !this._queue.has(d.id)).map((d) => ({ ...d, done: 0 }))]
      if (files) out.files = per
    }
    return { cap: this._cap(''), limit: this._deviceCap() ?? sfs.appStorageMax, used: device, paused: this._paused, spaces }
  }

  /** @param {string} key */
  async _forget (key) {
    await this._load()
    const s = this._settings.get(key)
    if (s) await this.sfs.hg.personal.del(s.id)
    this._settings.delete(key)
    for (const entry of [...(this._pins.get(key)?.keys() ?? [])]) {
      await this.sfs.hg.personal.del(/** @type {string} */ (this._pinIds.get(key + entry)))
      this._pinSet(key, entry, null)
    }
    this._trackers.delete(key)
    this._reading.delete(key)
    await fs.promises.rm(this._trackerFile(key), { force: true })
  }

  async start () {
    await this._load()
    await this.partials.load()
    const upload = this._settings.get('')?.upload
    if (upload && !this.sfs._uploadGiven) this.sfs.transfer.setUploadLimit(upload)
    const watchAll = () => { for (const { key, parent } of this.sfs.hg.spaces()) if (!parent) this._watch(key) }
    this.sfs.hg.on('spaces', watchAll)
    watchAll()
    // what this device holds changed: the peers are told
    this.sfs.hg.personal.on('change', (/** @type {{ records: Array<{ type: string }> }} */ { records }) => {
      if (records.some((r) => r.type === 'held')) for (const key of this._followed) this._announce(key)
    })
    this.sfs._listeners.add((e) => { // a fetch's progress, for status()
      const q = e.id ? this._queue.get(e.id) : undefined
      if (q && e.action === 'fetching' && typeof e.done === 'number') q.done = e.done
    })
    this._timer = setInterval(() => this._wake(), TICK)
    this._wake()
  }

  async close () {
    this._closed = true
    clearInterval(this._timer ?? undefined)
    clearTimeout(this._wakeTimer ?? undefined)
    clearTimeout(this._emitTimer ?? undefined)
    for (const timer of this._sending.values()) clearTimeout(timer)
    await this._saveTrackers().catch(() => {})
    await this.partials.save().catch(() => {})
  }
}

// protomux's raw encoding: the message is the bytes (swarmwire's vendored protomux types have no encoder type)
const RAW = /** @type {any} */ ({
  /** @param {{ end: number }} state @param {Uint8Array} m */
  preencode (state, m) { state.end += m.byteLength },
  /** @param {{ buffer: Uint8Array, start: number }} state @param {Uint8Array} m */
  encode (state, m) { state.buffer.set(m, state.start); state.start += m.byteLength },
  /** @param {{ buffer: Uint8Array, start: number, end: number }} state */
  decode (state) { const b = state.buffer.subarray(state.start, state.end); state.start = state.end; return b }
})
