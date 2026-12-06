import fs from 'fs'
import path from 'path'
import { SwarmFSError } from './errors.js'
import { validName, rootOf, inlineOf, nextBase, BIN } from './types.js'
import { setInvites, invitesOf, isShared, namesOf, writers, syncHas } from './members.js'
import { addFile, all, mine, stat, hash, contentOf, inlines, localPath, recordHeld, pruneStripped, shareHeld } from './holdings.js'
import { compile, ignored, isPhoto } from './ignore.js'
import * as past from './history.js'

/**
 * @typedef {import('./types.js').Space} Space
 * @typedef {import('./types.js').HgRecord} HgRecord
 * @typedef {import('./types.js').EntryRecord} EntryRecord
 * @typedef {import('./types.js').HeldRecord} HeldRecord
 * @typedef {import('./types.js').HasRecord} HasRecord
 * @typedef {import('./types.js').ContentRef} ContentRef
 * @typedef {import('./types.js').HgRecord & { name: string, parent?: string, content?: import('./types.js').ContentRef, mtime?: number }} EntryLike a folder, file or upload record
 * @typedef {import('./ignore.js').Rule} Rule
 * @typedef {import('./members.js').InviteSetting} InviteSetting
 * @typedef {{ names: Map<string, string>, online: Set<string>, people: Map<string, string>, owner: Map<string, string> }} HolderContext
 */

/**
 * An entry of a space: a folder or a file (or, read by id from a site's space, an upload).
 * @typedef {{ size: number, read: (offset: number, length: number, opts?: { signal?: AbortSignal }) => Promise<Uint8Array> }} StreamReader
 *   verified bytes of a range of a fetch in progress (`fetch`'s `onstart`)
 * @typedef {object} Entry
 * @property {string} id
 * @property {'folder'|'file'|'upload'} kind
 * @property {string} name
 * @property {string} [parent] - the folder's id, or the space key (the top); none for an upload
 * @property {number|null} size - bytes; null for a folder
 * @property {string|null} hash - the BLAKE3 root (hex); null for a folder
 * @property {number|null} mtime - ms, when the content was last modified (as its device saw it); null for a folder, or a file added before this was recorded
 * @property {{ identity: string, name: string|null }|null} by - who last changed it (name: their profile's, if any); null when unknown
 * @property {Holder[]} holders - devices holding the file (filled by {@link Drive#list} and {@link Drive#get})
 * @property {number|null} seeders - a file: other devices seen holding it in the last 7 days, never this one; null
 *   when unknown (the space is not in mode `rare` or `mirror` here, or no peer told yet) and for a folder
 */

/**
 * A removed entry, in a shared space's bin. `from`: the folder it was in; `binned`: ms; `by`: who removed it.
 * @typedef {Omit<Entry, 'by'> & { from: string, binned: number, by: { identity: string | null, name: string | null } }} BinnedEntry
 */

/**
 * A person of a space.
 * @typedef {object} Member
 * @property {string} identity
 * @property {string|null} name
 * @property {string|null} role
 * @property {boolean} you
 * @property {boolean} removed
 * @property {boolean} banned
 * @property {boolean} online
 * @property {{ allowed: boolean, from: 'role' | 'minRole' | 'override', folder: string | null }} [write] - with `members(folder)`
 */

/**
 * Who writes in a folder ({@link Drive#setFolderRule}).
 * @typedef {object} FolderRule
 * @property {string | null} [minRole] - the lowest role that writes
 * @property {Array<{ identity: string, write: boolean }>} [members] - per person: may or may not, whatever `minRole` says
 */

/**
 * One version of an entry ({@link Drive#history}).
 * @typedef {object} Change
 * @property {string} id - the entry
 * @property {'folder'|'file'} kind
 * @property {string} name - its name as of this version
 * @property {number} version - 1 is the oldest
 * @property {{ identity: string | null, name: string | null }} by
 * @property {number} time - ms
 * @property {number | null} size - the content's bytes; null for a folder
 * @property {string | null} hash - the content's BLAKE3 root; null for a folder, or a version whose fields are not readable here
 * @property {Array<'added'|'edited'|'renamed'|'moved'|'binned'|'restored'>} changes
 * @property {boolean} counts - false: a version the rules refused (kept for the record, not in force)
 */

/**
 * What {@link Drive#revertFolder} did. `restored[].what`: among `'content'`, `'name'`, `'place'`, `'bin'` (out of
 * it, or into it as it stood), `'removed'` (did not exist yet: binned); `failed`: `code` `CONTENT_UNAVAILABLE` (no
 * online device holds the bytes); `skipped`: entries already as they stood.
 * @typedef {object} RevertReport
 * @property {Array<{ id: string, name: string, what: string[] }>} restored
 * @property {Array<{ id: string, name: string, code: string, message: string }>} failed
 * @property {number} skipped
 * @property {number} own - restored entries whose latest change was this person's own
 * @property {string | null} note - says so when `own` is not 0
 */

/**
 * A device holding a file.
 * @typedef {object} Holder
 * @property {string} device - its public key
 * @property {string} [identity] - another person's device: their identity
 * @property {string} name - the device's name, or the other person's name
 * @property {boolean} online
 * @property {string|null} path - where this device holds it; null for other devices
 */

/**
 * A files space: folders and files as records, the bytes where they lie on each device.
 * Get one from {@link SwarmFS#createSpace}, {@link SwarmFS#join} or {@link SwarmFS#space}.
 */
export class Drive {
  /**
   * @param {import('./swarmfs.js').SwarmFS} sfs
   * @param {Space} space
   */
  constructor (sfs, space) {
    /** the instance it belongs to */
    this.sfs = sfs
    /** its open Hypergraph */
    this.hg = sfs.hg
    /** the hypergraph space */
    this.space = space
  }

  /** @type {string} the space key */
  get key () { return this.space.key }
  /** @type {string} the space name */
  get name () { return this.space.name }
  /** @type {string} the id of the top folder (the space key) */
  get top () { return this.space.key }

  /**
   * Listens to the space's events (hypergraph's: `'change'` when records change, `'peers'`, `'members'`...).
   * @param {string} event
   * @param {(...args: any[]) => void} fn - its arguments: hypergraph's, per event
   * @returns {this}
   */
  on (event, fn) {
    this.space.on(event, fn)
    return this
  }

  /**
   * @param {string} event
   * @param {(...args: any[]) => void} fn
   * @returns {this}
   */
  off (event, fn) {
    this.space.off(event, fn)
    return this
  }

  /**
   * Adds a file or a folder (with all under it) in place: hashed where it lies, nothing copied or
   * written to disk. A folder becomes a linked folder of this device, kept in sync both ways.
   * `NOT_FOUND`: no such path; `EXISTS`: it is, is inside, or holds a folder linked here; `NOT_ALLOWED`: a folder
   * rule forbids writing in `parent` (see {@link Drive#canWrite}); `INVALID_NAME`: `name` is not a valid name;
   * `INVALID_PARAMS`: `name` with a folder.
   * @param {string} localPath
   * @param {object} [opts]
   * @param {string} [opts.parent=this.top] - the folder to add it to
   * @param {string} [opts.name] - a file's name in the space when it is not the file's own (the file on disk keeps its name)
   * @param {{ aborted: boolean }} [opts.signal] - stops the hashing, even in the middle of a big file (`CANCELLED`); what a folder had already
   *   gained stays as entries, but it is not linked
   * @returns {Promise<Entry>}
   */
  async add (localPath, { parent = this.top, name, signal } = {}) {
    if (signal?.aborted) throw new SwarmFSError('CANCELLED', `adding ${localPath} cancelled`)
    const full = path.resolve(localPath)
    const st = await stat(full)
    if (!st) throw new SwarmFSError('NOT_FOUND', `no such file or folder: ${full}`)
    if (name !== undefined && !validName(name)) throw new SwarmFSError('INVALID_NAME', `not a valid name: ${JSON.stringify(name)}`)
    if (name !== undefined && st.directory) throw new SwarmFSError('INVALID_PARAMS', 'name is for a file')
    await this.sfs._overlaps(full)
    await this._need(parent)
    if (!st.directory) return this.#entry(await addFile(this.hg, this.space, full, parent, name, signal))
    const folder = await this.space.put('folder', { name: path.basename(full), parent })
    const rules = compile(await fs.promises.readFile(path.join(full, '.swarmfsignore'), 'utf8').catch(() => ''), { images: this.hg.transport === 'i2p' })
    await this.#addChildren(full, folder.id, rules, full, signal)
    const rec = /** @type {import('./types.js').AddedRecord} */ (await this.hg.personal.put('added', { path: full, space: this.key, folder: folder.id }))
    await this.sfs._linked(rec)
    return this.#entry(folder)
  }

  /**
   * Gives a file's entry the content of a local file: an edit of the entry, as a person's editor makes. Hashed where it lies;
   * the entry's other versions stay in its history. `base` is the content (a hash) the editor started from: when the entry
   * has another since, someone else edited meanwhile and nothing is changed (`CONFLICT`), unless that other content is exactly
   * this file's. This device holds the entry at `localPath` afterwards (its other held copies of the entry are forgotten).
   * `NOT_FOUND`: no such file entry or local file; `NOT_ALLOWED`: a rule forbids writing there.
   * @param {string} id
   * @param {string} localPath
   * @param {object} [opts]
   * @param {string} [opts.base] - the entry's content (its `hash`) the new one is made from
   * @returns {Promise<Entry>}
   */
  async replace (id, localPath, { base } = {}) {
    const full = path.resolve(localPath)
    const st = await stat(full)
    if (!st || !st.file) throw new SwarmFSError('NOT_FOUND', `no such file: ${full}`)
    const { record } = /** @type {{ record: import('./types.js').FileRecord | null }} */ (await this.space.get(id))
    if (!record || record.type !== 'file') throw new SwarmFSError('NOT_FOUND', `no file ${id}`)
    const { root, size, mtime } = await hash(full)
    const current = rootOf(record.content)
    if (root !== current) {
      if (base !== undefined && current !== base) throw new SwarmFSError('CONFLICT', `${id} changed since the version this was made from`)
      await this.space.edit(id, { mtime, ...await contentOf(full, root, size, inlines(this.space)), base: base === undefined ? undefined : nextBase(record) })
    }
    for (const h of /** @type {import('./types.js').HeldRecord[]} */ ((await all(mine(this.hg, 'held'))).items)) {
      if (h.space === this.key && h.entry === id && h.path !== full) await this.hg.personal.del(h.id)
    }
    await recordHeld(this.hg, { root, path: full, size, space: this.key, entry: id })
    await syncHas(this.hg, this.space) // the others learn this device holds the new content now, not at the next pass
    return this.#entry(/** @type {HgRecord} */ ((await this.space.get(id)).record))
  }

  /**
   * Makes an empty folder. In a folder linked on this device (or under one) the directory is made on disk too; an
   * empty directory made on disk there becomes a folder by itself.
   * `INVALID_NAME`: as for {@link Drive#rename}; `EXISTS`: `parent` holds an entry of that name, or the directory
   * is on disk; `NOT_FOUND`: `parent` isn't a folder; `NOT_ALLOWED`: a folder rule forbids writing in `parent`.
   * @param {string} name
   * @param {object} [opts]
   * @param {string} [opts.parent=this.top] - the folder to make it in
   * @returns {Promise<Entry>}
   */
  async mkdir (name, { parent = this.top } = {}) {
    if (!validName(name)) throw new SwarmFSError('INVALID_NAME', `not a valid name: ${JSON.stringify(name)}`)
    await this._need(parent)
    // where `parent` lies on disk when it is in a linked folder: its path, then the names down to it
    const links = await this.sfs._links()
    /** @type {string[]} */
    const down = []
    /** @type {string | null} */
    let dir = null
    for (let at = parent; ;) {
      const link = links.find((l) => l.space === this.key && l.folder === at)
      if (link) { dir = path.join(link.path, ...down); break }
      if (at === this.top) break
      const { record } = /** @type {{ record: EntryRecord | null }} */ (await this.space.get(at))
      if (!record || record.type !== 'folder') throw new SwarmFSError('NOT_FOUND', `no folder ${at}`)
      down.unshift(record.name)
      at = record.parent
    }
    if ((await this.#children(parent)).some((r) => r.name === name)) throw new SwarmFSError('EXISTS', `${parent} already holds ${name}`)
    const full = dir && path.join(dir, name)
    if (full && await stat(full)) throw new SwarmFSError('EXISTS', `already there: ${full}`)
    const folder = await this.space.put('folder', { name, parent })
    if (full) {
      // the record first: the watcher seeing the new directory finds its folder, not a second one
      const held = await this.hg.personal.put('held', { root: '', path: full, size: 0, mtime: 0, space: this.key, entry: folder.id })
      await fs.promises.mkdir(full).catch(async (err) => {
        await this.hg.personal.del(held.id)
        await this.space.del(folder.id)
        throw err
      })
    }
    return this.#entry(folder)
  }

  /**
   * Adds one photo a linked folder left out (an I2P-only instance: see {@link SwarmFS.open}'s `transport`), without its
   * metadata, into the space folder of its local folder (or `parent`). The person's own file stays as it is.
   * `NOT_FOUND`: no such file.
   * @param {string} localPath
   * @param {object} [opts]
   * @param {string} [opts.parent] - default: the space folder its local folder is linked to, else the top
   * @returns {Promise<Entry>}
   */
  async addPhoto (localPath, { parent } = {}) {
    const full = path.resolve(localPath)
    if (!(await stat(full))?.file) throw new SwarmFSError('NOT_FOUND', `no such file: ${full}`)
    if (parent) await this._need(parent)
    else {
      const dir = path.dirname(full)
      const held = (await all(this.hg.personal.query('held').fromDevice(this.hg.device.publicKey).where({ root: '' }))).items
      const folder = /** @type {import('./types.js').HeldRecord[]} */ (held).find((h) => h.space === this.key && h.path === dir)
      const added = (await this.sfs._links()).find((l) => l.space === this.key && l.path === dir)
      parent = folder?.entry || added?.folder || this.top
      await this._need(parent)
    }
    return this.#entry(await addFile(this.hg, this.space, full, parent))
  }

  /**
   * @param {string} dir
   * @param {string} parent
   * @param {Rule[]} rules
   * @param {string} root
   * @param {{ aborted: boolean }} [signal]
   * @returns {Promise<void>}
   */
  async #addChildren (dir, parent, rules, root, signal) {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      if (signal?.aborted) throw new SwarmFSError('CANCELLED', `adding ${root} cancelled`)
      const full = path.join(dir, e.name)
      if (ignored(rules, path.relative(root, full), e.isDirectory())) {
        if (e.isFile() && this.hg.transport === 'i2p' && isPhoto(full)) this.sfs._emitSync({ space: this.key, action: 'skipped', reason: 'photo', path: full })
        continue
      }
      if (e.isDirectory()) {
        const folder = await this.space.put('folder', { name: e.name, parent })
        await this.hg.personal.put('held', { root: '', path: full, size: 0, mtime: 0, space: this.key, entry: folder.id })
        await this.#addChildren(full, folder.id, rules, root, signal)
      } else if (e.isFile()) {
        await addFile(this.hg, this.space, full, parent, undefined, signal)
      }
    }
  }

  /**
   * Links a space folder to a local path on this device; {@link SwarmFS#sync} fills it and follows
   * it. The path is made if missing. Files already there: the same content at an entry's place is
   * taken as held; other content under an entry's name becomes a conflict copy; the rest is added.
   * `NOT_FOUND`: no such folder; `EXISTS`: the path overlaps a linked folder, or this folder is
   * already linked here; `INVALID_PARAMS`: no such mode.
   * @param {string} folder - a folder's id, or {@link Drive#top}
   * @param {string} localPath
   * @param {object} [opts]
   * @param {'all' | 'chosen'} [opts.mode='all'] - `'all'`: every file of the folder is placed; `'chosen'`: only
   *   pinned files ({@link Seed#pin}) and files opened ({@link Drive#fetch}); the rest is listed, not on the disk
   * @returns {Promise<void>}
   */
  async link (folder, localPath, { mode = 'all' } = {}) {
    if (mode !== 'all' && mode !== 'chosen') throw new SwarmFSError('INVALID_PARAMS', 'mode: all or chosen')
    const full = path.resolve(localPath)
    if (folder !== this.top) {
      const { record } = await this.space.get(folder)
      if (!record || record.type !== 'folder') throw new SwarmFSError('NOT_FOUND', `no folder ${folder}`)
    }
    await this.sfs._overlaps(full)
    if ((await this.sfs._links()).some((l) => l.space === this.key && l.folder === folder)) {
      throw new SwarmFSError('EXISTS', `${folder} is already linked on this device`)
    }
    await fs.promises.mkdir(full, { recursive: true })
    const rec = /** @type {import('./types.js').AddedRecord} */ (await this.hg.personal.put('added', { path: full, space: this.key, folder, mode }))
    await this.sfs._linked(rec)
  }

  /**
   * One page of a folder's entries: folders first, then files, by name.
   * @param {string} [folder=this.top]
   * @param {object} [opts]
   * @param {number} [opts.limit=100]
   * @param {Entry|string} [opts.after] - the last entry (or its id) of the previous page
   * @param {number} [opts.timeout] - ms to wait for entries other devices know of
   * @returns {Promise<{items: Entry[], complete: boolean}>} `complete` false: a device holding more
   *   of the space isn't online
   */
  // shortcut: reads the whole folder to sort it; fine for thousands, page server-side if folders get huge.
  async list (folder = this.top, { limit = 100, after, timeout } = {}) {
    const folders = /** @type {import('./types.js').Page<EntryRecord>} */ (await all(this.space.query('folder').where({ parent: folder }), { timeout }))
    const files = /** @type {import('./types.js').Page<EntryRecord>} */ (await all(this.space.query('file').where({ parent: folder }), { timeout }))
    /** @param {EntryRecord} a @param {EntryRecord} b */
    const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    let records = [...folders.items.sort(byName), ...files.items.sort(byName)]
    if (after) records = records.slice(records.findIndex((r) => r.id === (/** @type {Entry} */ (after).id || after)) + 1)
    const page = records.slice(0, limit)
    const ctx = await this.#holderContext()
    return {
      items: await Promise.all(page.map((r) => this.#withHolders(r, ctx))),
      complete: folders.complete && files.complete
    }
  }

  /**
   * One entry. `NOT_FOUND` if there is none.
   * @param {string} id
   * @returns {Promise<Entry>}
   */
  async get (id) {
    const { record } = await this.space.get(id)
    if (!record) throw new SwarmFSError('NOT_FOUND', `no entry ${id}`)
    return this.#withHolders(/** @type {EntryLike} */ (record), await this.#holderContext())
  }

  /**
   * Fetches a file from an online holder, verified piece by piece, into `<localFile>.part` until
   * complete (resumable). A file held here already is not fetched: its path is returned. A small
   * file inside its record is written from it.
   * `EXISTS`: `localFile` exists; `NOT_AVAILABLE`: no holder online, every holder refused, or no
   * progress for `fetchTimeout`; `NOT_FOUND`: no such file; `CANCELLED`: `signal` aborted (the `.part` file is removed).
   * A transfer says how far it is with `sfs.on('sync')` events (docs/sync.md): `fetching` `{ id, path, done, size }`
   * at most 4 a second, then `fetched`, `error` or `cancelled`.
   * @param {string} id
   * @param {string} localFile
   * @param {object} [opts]
   * @param {AbortSignal} [opts.signal] - abort to cancel
   * @param {(reader: StreamReader) => void} [opts.onstart] - called once when
   *   a transfer starts (not when the file is held or inline): `reader.read` gives verified bytes of a range while the
   *   transfer goes on (its groups first, then the file in order from there), for playing the file as it arrives. It
   *   works until the fetch has ended too
   * @returns {Promise<{path: string, bytes: number}>} `bytes`: transferred (0 when held or inline)
   */
  async fetch (id, localFile, { signal, onstart } = {}) {
    if (signal?.aborted) throw new SwarmFSError('CANCELLED', `fetch of ${id} cancelled`)
    const { record } = await this.space.get(id)
    if (!record) throw new SwarmFSError('NOT_FOUND', `no entry ${id}`)
    return this._pull(id, /** @type {EntryLike} */ (record), localFile, signal, onstart)
  }

  /**
   * For looking at a file without keeping it: a reader of a file this device does not hold, fetching only the ranges it is asked for
   * (and a little after them) into a part that is served to others and evicted when the seed needs the room. Null when there is
   * nothing to stream: the file is held here (use `fetch`, it gives the path) or small enough to be in its record.
   * `NOT_AVAILABLE`: no holder online.
   * @param {string} id
   * @returns {Promise<StreamReader | null>}
   */
  async stream (id) {
    const { record } = await this.space.get(id)
    if (!record) throw new SwarmFSError('NOT_FOUND', `no entry ${id}`)
    const e = await this.#withHolders(/** @type {EntryLike} */ (record), await this.#holderContext())
    if (!e.hash) throw new SwarmFSError('NOT_FOUND', `not a file: ${id}`)
    if ((await localPath(this.hg, e.hash)) || inlineOf(/** @type {import('./types.js').ContentRecord} */ (record))) return null
    const going = this.sfs._readers.get(e.hash) // a second download of the root would end the one going
    if (going) return going
    const me = this.hg.device.publicKey
    const mine = new Set((await this.hg.devices()).map((d) => d.publicKey))
    const others = this.space.memberConnections().some((m) => !mine.has(m.device))
    if (!others && !e.holders.some((h) => h.online && h.device !== me)) throw new SwarmFSError('NOT_AVAILABLE', `no holder online for ${id}`)
    return this.sfs.seed.partials.stream(this.key, id, e.hash, /** @type {number} */ (e.size))
  }

  // `fetch` of the content `record` names (an entry's current version, or an old one a restore needs).
  /**
   * @param {string} id
   * @param {EntryLike} record
   * @param {string} localFile
   * @param {AbortSignal} [signal]
   * @param {(reader: StreamReader) => void} [onstart]
   * @returns {Promise<{path: string, bytes: number}>}
   */
  async _pull (id, record, localFile, signal, onstart) {
    const e = await this.#withHolders(record, await this.#holderContext())
    if (!e.hash) throw new SwarmFSError('NOT_FOUND', `not a file: ${id}`)
    const here = await localPath(this.hg, e.hash)
    if (here) {
      await shareHeld(this.hg, e.hash, this.key, id) // the same bytes for another space's entry: served for this one too
      await this.sfs.seed._opened(this.key, id)
      return { path: here, bytes: 0 }
    }
    const full = path.resolve(localFile)
    if (await stat(full)) throw new SwarmFSError('EXISTS', `already there: ${full}`)
    const bytes = inlineOf(/** @type {import('./types.js').ContentRecord} */ (record))
    if (bytes) {
      await fs.promises.mkdir(path.dirname(full), { recursive: true })
      await fs.promises.writeFile(full, bytes)
      await recordHeld(this.hg, { root: e.hash, path: full, size: /** @type {number} */ (e.size), space: this.key, entry: id })
      return { path: full, bytes: 0 }
    }
    const me = this.hg.device.publicKey
    // other people's holdings may be private: any of their connected devices may have it
    const mine = new Set((await this.hg.devices()).map((d) => d.publicKey))
    const others = this.space.memberConnections().some((m) => !mine.has(m.device))
    if (!others && !e.holders.some((h) => h.online && h.device !== me)) throw new SwarmFSError('NOT_AVAILABLE', `no holder online for ${id}`)

    await this.sfs.seed.dropPartial(e.hash)
    const download = this.sfs._download(e.hash, /** @type {number} */ (e.size), full, this.key) // a file: a hash and a size
    const sync = { space: this.key, id, path: full }
    const reader = { size: /** @type {number} */ (e.size), read: (/** @type {number} */ offset, /** @type {number} */ length, /** @type {{ signal?: AbortSignal } | undefined} */ opts) => download.read(offset, length, opts) }
    this.sfs._readers.set(e.hash, reader)
    onstart?.(reader)
    this.sfs._report(download, { ...sync, size: /** @type {number} */ (e.size) })
    // `stalled` covers peers that answer; the idle timer, peers that never do
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const idle = () => { clearTimeout(timer); timer = setTimeout(() => download.stop(), this.sfs.fetchTimeout) }
    download.on('progress', idle)
    download.on('stalled', () => download.stop())
    idle()
    const cancel = () => download.stop()
    signal?.addEventListener('abort', cancel)
    if (signal?.aborted) cancel()
    try {
      await download
      if (signal?.aborted) {
        await download.stop() // closes the file: Windows won't remove it open
        await fs.promises.rm(full + '.part', { force: true, maxRetries: 5 })
        this.sfs._emitSync({ ...sync, action: 'cancelled' })
        throw new SwarmFSError('CANCELLED', `fetch of ${id} cancelled`)
      }
      if (!(await stat(full))) throw new SwarmFSError('NOT_AVAILABLE', `could not fetch ${id}: stopped, or no progress`)
    } catch (err) {
      if (/** @type {SwarmFSError} */ (err).code !== 'CANCELLED') this.sfs._emitSync({ ...sync, action: 'error', reason: /** @type {Error} */ (err).message })
      throw err
    } finally {
      this.sfs._readers.delete(e.hash)
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
    await recordHeld(this.hg, { root: e.hash, path: full, size: /** @type {number} */ (e.size), space: this.key, entry: id })
    this.sfs._emitSync({ ...sync, action: 'fetched' })
    await this.sfs.seed._opened(this.key, id, full)
    return { path: full, bytes: /** @type {number} */ (e.size) }
  }

  /**
   * Renames an entry. `INVALID_NAME`: empty, over 255 bytes, or holding `/` or a NUL; `NOT_ALLOWED`: a folder rule
   * forbids writing where it is.
   * @param {string} id
   * @param {string} name
   * @returns {Promise<Entry>}
   */
  async rename (id, name) {
    if (!validName(name)) throw new SwarmFSError('INVALID_NAME', `not a valid name: ${JSON.stringify(name)}`)
    await this._need(id)
    return this.#entry(await this.space.edit(id, { name }))
  }

  /**
   * Moves an entry into `folder`. `MOVE_INTO_SELF`: a folder into itself or its subtree;
   * `NOT_FOUND`: `folder` isn't a folder; `NOT_ALLOWED`: a folder rule forbids writing where it is or in `folder`.
   * @param {string} id
   * @param {string} folder - a folder's id, or {@link Drive#top}
   * @returns {Promise<Entry>}
   */
  async move (id, folder) {
    for (let at = folder; at !== this.top;) {
      if (at === id) throw new SwarmFSError('MOVE_INTO_SELF', `${id} cannot move into itself or its subtree`)
      const { record } = /** @type {{ record: EntryRecord | null }} */ (await this.space.get(at))
      if (!record || record.type !== 'folder') throw new SwarmFSError('NOT_FOUND', `no folder ${at}`)
      at = record.parent
    }
    await this._need(id, folder)
    return this.#entry(await this.space.edit(id, { parent: folder }))
  }

  /**
   * Removes an entry with all under it. In a shared space (a second person was ever in it) it goes
   * to the bin; otherwise it is deleted for good. Local files are never touched. `NOT_ALLOWED`: a folder rule
   * forbids writing where it is.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async remove (id) {
    const { record } = /** @type {{ record: EntryRecord | null }} */ (await this.space.get(id))
    if (!record) throw new SwarmFSError('NOT_FOUND', `no entry ${id}`)
    if (record.parent === BIN) return
    await this._need(id)
    if (await isShared(this.space)) return void await this.space.edit(id, { parent: BIN, from: record.parent, binned: Date.now() })
    await this.#erase(record)
    await pruneStripped(this.hg)
  }

  /**
   * @param {EntryRecord} record
   * @returns {Promise<void>}
   */
  async #erase (record) {
    if (record.type === 'folder') {
      for (const child of await this.#children(record.id)) await this.#erase(child)
    }
    await this.space.del(record.id)
  }

  /**
   * @param {string} id
   * @returns {Promise<EntryRecord[]>}
   */
  async #children (id) {
    return /** @type {EntryRecord[]} */ ([...(await all(this.space.query('folder').where({ parent: id }))).items, ...(await all(this.space.query('file').where({ parent: id }))).items])
  }

  /**
   * What was removed in a shared space, latest first.
   * @returns {Promise<BinnedEntry[]>}
   */
  async bin () {
    // `bin-v1`: an entry in the bin has its `from`, and `binned` comes with it
    const records = /** @type {Array<EntryRecord & { from: string, binned: number }>} */ (await this.#children(BIN)).sort((a, b) => b.binned - a.binned)
    const who = await this.#who()
    return records.map((r) => {
      const e = entry(r, who)
      return { ...e, from: r.from, binned: r.binned, by: e.by ?? { identity: null, name: null } }
    })
  }

  /**
   * Without `version`: puts an entry of the bin back where it was (`from`), or in `opts.folder`, or at the top if
   * that folder is gone. With `version` (as {@link Drive#history} numbers them): writes that version's content back
   * as the newest one, a new edit that keeps the history; the name and place stay. Needs write there, as any write
   * does. An entry in the bin too comes out of it. Restoring the version it has is a no-op.
   * `NOT_FOUND`: not in the bin (no `version`), or no such entry or version; `NOT_ALLOWED`: a folder rule;
   * `CONTENT_UNAVAILABLE`: no online device holds the version's bytes (they are fetched first, as {@link Drive#fetch}
   * does); `CANCELLED`: `opts.signal` aborted; `INVALID_PARAMS`: a folder has no versions of content.
   * @param {string} id
   * @param {number} [version] - from {@link Drive#history}; a file's
   * @param {object} [opts]
   * @param {string} [opts.folder] - an entry of the bin: the folder to put it in, instead of where it was
   * @param {AbortSignal} [opts.signal] - abort to cancel the fetch of the bytes
   * @returns {Promise<Entry>}
   */
  async restore (id, version, { folder, signal } = {}) {
    if (version !== undefined) return this.#entry(await past.restoreVersion(this, id, version, { signal }))
    const { record } = /** @type {{ record: (EntryRecord & { from: string }) | null }} */ (await this.space.get(id)) // `bin-v1`: a `from` in the bin
    if (!record || record.parent !== BIN) throw new SwarmFSError('NOT_FOUND', `${id} is not in the bin`)
    const want = folder ?? record.from
    const there = want === this.top || !!(await this.space.get(want)).record
    const to = there ? want : this.top
    await this._need(to)
    return this.#entry(await this.space.edit(id, { parent: to, from: '', binned: 0 }))
  }

  /**
   * What happened to an entry, newest first: one item per version (`version` 1 is the oldest), saying who changed
   * what and when. For a folder (or the top): the changes of everything in its subtree, and of the folder itself,
   * in one list. `changes`: what the version did, among `'added'`, `'edited'`, `'renamed'`, `'moved'`, `'binned'` and
   * `'restored'` (content an earlier version had, or out of the bin). `NOT_FOUND`: no version held; `NOT_ALLOWED`: a
   * private space that hides its history has none.
   * @param {string} id - an entry, a folder, or {@link Drive#top}
   * @param {object} [opts]
   * @param {string} [opts.author] - only the changes by this identity
   * @param {number} [opts.limit=100]
   * @param {string} [opts.after] - the `next` of the previous page
   * @returns {Promise<{ items: Change[], next: string | null }>} `next`: pass it as `after` for the following page
   */
  history (id, opts) {
    return past.history(this, id, opts)
  }

  /**
   * Puts every entry under `folder` back as it stood at `asOf`: content, name and parent. Entries removed or binned
   * since come back; entries that did not exist yet go to the bin (deleted for good in a space nobody else joined).
   * Owner or admin only (`NOT_ALLOWED`). A change made after `asOf` by anyone is undone, the admin's own too:
   * `report.own` counts those. It is a new write, so the history keeps everything and reverting again is possible.
   * Run again, nothing changes (`skipped`). Entries moved into `folder` since stay where they are; entries erased
   * for good have no history and are not seen. `CANCELLED`: `signal` aborted (what was done stays done).
   * @param {string} folder - a folder's id, or {@link Drive#top}
   * @param {number | Date} asOf
   * @param {object} [opts]
   * @param {AbortSignal} [opts.signal]
   * @returns {Promise<RevertReport>}
   */
  revertFolder (folder, asOf, opts) {
    return past.revertFolder(this, folder, asOf, opts)
  }

  /**
   * How many days owner and admin devices keep the content of old versions: a setting of the space, 30 by default.
   * @returns {Promise<number>}
   */
  keepVersions () {
    return past.keepDays(this)
  }

  /**
   * Sets {@link Drive#keepVersions}. 0: keep none. `NOT_ALLOWED`: not an owner or admin; `INVALID_PARAMS`: not 0-3650.
   * @param {number} days
   * @returns {Promise<void>}
   */
  setKeepVersions (days) {
    return past.setKeepDays(this, days)
  }

  /**
   * The folder rule set on `folder` itself, and the one that applies there (the nearest up the tree). Owners and
   * admins write everywhere whatever a rule says.
   * @param {string} [folder=this.top]
   * @returns {Promise<{ rule: FolderRule | null, effective: (FolderRule & { folder: string }) | null }>} `effective.folder`: the
   *   folder the rule is set on ({@link Drive#top}: the whole space); null: none, the space's roles decide
   */
  async folderRule (folder = this.top) {
    const rule = await this.space.getRule(this.#scope(folder))
    return { rule, effective: await this.#effective(folder) }
  }

  /**
   * Sets who writes in `folder` and below (owner and admins; `NOT_ALLOWED` for anyone else). It counts for writes made
   * after it; an empty rule removes it. `minRole` is the lowest role that writes (`'admin'`, `'moderator'`, `'member'`...:
   * hypergraph's roles; an editor is a `member`); a `members` entry decides for that identity, `minRole` or not.
   * @param {string} folder - a folder's id, or {@link Drive#top} for the whole space
   * @param {FolderRule} [rule]
   * @returns {Promise<void>}
   */
  setFolderRule (folder, { minRole, members } = {}) {
    return this.space.setRule(this.#scope(folder), { minRole: minRole ?? undefined, members })
  }

  /**
   * May this person write in `folder` (add, change, rename, move or remove an entry there, make a folder)? An app
   * greys its controls out when not. Given an entry's id: may they change that entry.
   * @param {string} [folder=this.top]
   * @returns {Promise<boolean>}
   */
  canWrite (folder = this.top) {
    return this.space.canWrite(this.hg.identity.publicKey, this.#scope(folder))
  }

  /**
   * @param {string} folder
   * @returns {string | null} hypergraph's scope: null is the top
   */
  #scope (folder) {
    return folder === this.top ? null : folder
  }

  /**
   * @param {string} folder
   * @returns {Promise<(FolderRule & { folder: string }) | null>}
   */
  async #effective (folder) {
    const at = this.#scope(folder)
    const hit = at === null ? await this.space.getRule(null).then((r) => r && { scope: null, ...r }) : await this.space.getEffectiveRule(at)
    return hit ? { folder: hit.scope ?? this.top, minRole: hit.minRole, members: hit.members } : null
  }

  // Checked before anything is written, so a refused write leaves nothing behind (hypergraph's own gate refuses it
  // too, from deep inside a put); and it can name the folder the rule is set on.
  /**
   * @param {string} where - a folder or an entry
   * @returns {Promise<{ folder: string | null, message: string } | null>} null: allowed
   */
  async _denied (where) {
    if (await this.canWrite(where)) return null
    const rule = await this.#effective(where)
    if (!rule) return { folder: null, message: 'your role in this space does not let you write' }
    const who = rule.minRole ? `${rule.minRole} and above` : 'the people its rule names'
    return { folder: rule.folder, message: `writing in ${await this.pathOf(where)} is limited to ${who} (rule set on ${await this.pathOf(rule.folder)})` }
  }

  /** @param {...string} where - folders or entries */
  async _need (...where) {
    for (const f of where) {
      const no = await this._denied(f)
      if (no) throw new SwarmFSError('NOT_ALLOWED', no.message, no.folder ? { folder: no.folder } : {})
    }
  }

  /**
   * An entry's path in the space, "/" for the top (an entry in the bin: where it was).
   * @param {string} id
   * @returns {Promise<string>}
   */
  async pathOf (id) {
    /** @type {string[]} */
    const names = []
    for (let at = id; at !== this.top && names.length < 64;) {
      const { record } = /** @type {{ record: (EntryRecord & { from?: string }) | null }} */ (await this.space.get(at))
      if (!record) break
      names.unshift(record.name)
      at = record.parent === BIN ? record.from || this.top : record.parent
    }
    return '/' + names.join('/')
  }

  /**
   * Deletes the bin for good: everything for an owner or admin; for others, only what they added
   * (with all under it).
   * @returns {Promise<{removed: number, kept: number}>} `kept`: entries this person may not delete
   */
  async emptyBin () {
    const me = this.hg.identity.publicKey
    const everything = ['owner', 'admin'].includes(/** @type {string} */ (await this.space.getRole(me)))
    /** @type {(r: EntryRecord) => Promise<boolean>} */
    const theirs = async (r) => r.author === me && (r.type !== 'folder' || (await Promise.all((await this.#children(r.id)).map(theirs))).every(Boolean))
    let removed = 0
    let kept = 0
    for (const r of await this.#children(BIN)) {
      if (everything || await theirs(r)) {
        await this.#erase(r)
        removed++
      } else kept++
    }
    await pruneStripped(this.hg)
    return { removed, kept }
  }

  /**
   * An invite code. `NOT_ALLOWED` (with why) if this person may not invite; `NOT_SUPPORTED` for a
   * reader in a private space.
   * @param {object} [opts]
   * @param {'editor'|'reader'} [opts.role='editor'] - an editor writes; a reader only reads
   * @param {number} [opts.uses=1]
   * @param {number} [opts.expires=0] - ms timestamp; 0: never
   * @returns {Promise<string>}
   */
  async invite ({ role = 'editor', uses = 1, expires = 0 } = {}) {
    if (role !== 'editor' && role !== 'reader') throw new TypeError('role: editor or reader')
    await this.space.ready()
    if (role === 'reader' && this.space.private) throw new SwarmFSError('NOT_SUPPORTED', 'a private space has no readers yet (hypergraph H6)')
    if (!(await invitesOf(this.space))) await setInvites(this.space, 'admins') // a space made before invite settings
    if (role === 'reader' && !(await this.space.roles()).some((r) => r.name === 'reader')) await this.space.defineRole('reader', []) // a space made before readers
    return this.space.createInvite({ role, uses, expires })
  }

  /**
   * No one else gets in with this code.
   * @param {string} code
   * @returns {Promise<void>}
   */
  revokeInvite (code) {
    return this.space.revokeInvite(code)
  }

  /**
   * Who may invite: `'everyone'`, `'chosen'` (trusted members), `'admins'`; null for a space made
   * before this setting.
   * @returns {Promise<'everyone'|'chosen'|'admins'|null>}
   */
  invites () {
    return invitesOf(this.space)
  }

  /**
   * Changes who may invite (owner, admins). A code is judged when used: its maker must still be allowed.
   * @param {InviteSetting} setting
   * @returns {Promise<void>}
   */
  setInvites (setting) {
    return setInvites(this.space, setting)
  }

  /**
   * The people of the space. With `folder`, each also says whether they write there (`write.allowed`) and why
   * (`write.from`): `'role'` (the space's roles; owners and admins always), `'minRole'` (the nearest folder rule's
   * lowest role) or `'override'` (that rule names them); `write.folder` is the folder the rule is set on.
   * @param {string} [folder] - a folder's id, or {@link Drive#top}
   * @returns {Promise<Member[]>}
   */
  async members (folder) {
    const names = await namesOf(this.space)
    const online = new Set(this.space.peers().map((p) => p.identity))
    const people = (await this.space.members()).map(({ identity, role, you, removed, banned }) =>
      ({ identity, name: names.get(identity) || null, role, you, removed, banned, online: you || online.has(identity) }))
    if (folder === undefined) return people
    const rule = await this.#effective(folder)
    return Promise.all(people.map(async (m) => {
      const allowed = await this.space.canWrite(m.identity, this.#scope(folder))
      const always = m.role === 'owner' || m.role === 'admin'
      const named = !always && !!rule?.members?.some((o) => o.identity === m.identity)
      const from = always || !rule ? 'role' : named ? 'override' : rule.minRole ? 'minRole' : 'role'
      return { ...m, write: { allowed, from, folder: from === 'role' ? null : rule?.folder ?? null } }
    }))
  }

  /**
   * Sets a member's role (hypergraph's rules decide who may).
   * @param {string} identity
   * @param {'admin'|'trusted'|'editor'|'reader'} role
   * @returns {Promise<void>}
   */
  setRole (identity, role) {
    return this.space.setRole(identity, role)
  }

  /**
   * Takes someone out of the space.
   * @param {string} identity
   * @param {object} [opts]
   * @param {boolean} [opts.ban=false] - keep them out
   * @param {boolean} [opts.dropAll=false] - ban, and drop everything they added
   * @returns {Promise<void>}
   */
  removeMember (identity, { ban = false, dropAll = false } = {}) {
    if (!ban && !dropAll) return this.space.removeRole(identity)
    return this.space.moderateAction('ban', identity, dropAll ? { drop: 'all' } : {})
  }

  /**
   * Whether this person's devices show the others which files they hold here (never paths). Off by default.
   * @param {boolean} on
   * @returns {Promise<void>}
   */
  async showHoldings (on) {
    const keys = new Set((await this.hg.settings())['show-holdings'] || [])
    if (on) keys.add(this.key)
    else keys.delete(this.key)
    await this.hg.setSetting('show-holdings', [...keys])
    await syncHas(this.hg, this.space)
  }

  /** @returns {Promise<HolderContext>} */
  async #holderContext () {
    const devices = await this.hg.devices()
    const names = new Map(devices.map((d) => [d.publicKey, d.name]))
    const online = new Set(this.space.peers().map((p) => p.device))
    online.add(this.hg.device.publicKey)
    return { names, online, ...await this.#who() }
  }

  /** @returns {Promise<{ people: Map<string, string>, owner: Map<string, string> }>} profile names by identity; identities by device */
  async #who () {
    return { people: await namesOf(this.space), owner: await writers(this.space) }
  }

  /**
   * @param {HgRecord} record
   * @returns {Promise<Entry>}
   */
  async #entry (record) {
    return entry(/** @type {EntryLike} */ (record), await this.#who())
  }

  /**
   * @param {EntryLike} record
   * @param {HolderContext} ctx
   * @returns {Promise<Entry>}
   */
  async #withHolders (record, { names, online, people, owner }) {
    const e = entry(record, { people, owner })
    if (e.hash) {
      const me = this.hg.device.publicKey
      /** @type {Map<string, Holder>} */
      const seen = new Map()
      for (const h of /** @type {HeldRecord[]} */ ((await all(this.hg.personal.query('held').where({ root: e.hash }))).items)) {
        // one per device; for this device, the path of this very entry if it has one
        if (seen.has(h.device) && !(h.device === me && h.entry === e.id)) continue
        seen.set(h.device,{ device: h.device, name: names.get(h.device) ?? '', online: online.has(h.device), path: h.device === me ? h.path : null })
      }
      const self = this.hg.identity.publicKey
      for (const h of /** @type {HasRecord[]} */ ((await all(this.space.query('has').where({ root: e.hash }))).items)) {
        if (h.author === self || seen.has(h.device)) continue
        seen.set(h.device, { device: h.device, identity: h.author, name: people.get(h.author) ?? '', online: online.has(h.device), path: null })
      }
      e.holders = [...seen.values()]
      e.seeders = this.sfs.seed.seedersOf(this.key, e.id)
    }
    return e
  }
}

/**
 * @param {EntryLike} r
 * @param {{ people: Map<string, string>, owner: Map<string, string> }} [who] - to name `by`
 * @returns {Entry}
 */
export function entry (r, who) {
  const file = !!r.content // a file, or an upload
  const identity = who?.owner.get(r.device) // the device that wrote its current version
  return {
    id: r.id,
    kind: /** @type {Entry['kind']} */ (r.type),
    name: r.name,
    parent: r.parent,
    size: file ? /** @type {ContentRef} */ (r.content).size : null,
    hash: file ? rootOf(/** @type {ContentRef} */ (r.content)) : null,
    mtime: typeof r.mtime === 'number' ? r.mtime : null,
    by: identity ? { identity, name: who?.people.get(identity) ?? null } : null,
    holders: [],
    seeders: null
  }
}
