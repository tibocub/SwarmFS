import fs from 'fs'
import path from 'path'
import hypergraph from 'hypergraph/next'
import { types, rules, rootOf, inlineOf, siteTypes, BIN } from './types.js'
import { Drive } from './drive.js'
import { Site } from './site.js'
import { SwarmFSError } from './errors.js'
import { all, mine, stat, rescanSingles, spaceOf, localPath, hash, recordHeld } from './holdings.js'
import { Link } from './sync.js'
import { listTrash, emptyTrash } from './trash.js'
import { watch } from './watch.js'
import { transfer } from './transfer.js'
import { Journal, recover } from './unflushed.js'
import { setInvites, publishName, namesOf, syncHas, siteOf } from './members.js'
import { validPersonName } from './types.js'
import { Seed } from './seed.js'
import { PARTIAL_MIN } from './partial.js'

const { Hypergraph } = hypergraph

/**
 * @typedef {import('./types.js').Space} Space
 * @typedef {import('./types.js').HeldRecord} HeldRecord
 * @typedef {import('./types.js').AddedRecord} AddedRecord
 * @typedef {import('./types.js').ContentRecord} ContentRecord
 * @typedef {import('./holdings.js').Stat} Stat
 * @typedef {import('./members.js').InviteSetting} InviteSetting
 * @typedef {import('./sync.js').SyncEvent} SyncEvent
 * @typedef {import('hypergraph/next').Change} Change
 */

/**
 * Someone let in or gone, in a `'members'` event.
 * @typedef {{ identity: string, name: string | null }} Person
 */

/**
 * People let in or gone from a space (the `'members'` event).
 * @typedef {object} MembersEvent
 * @property {string} space - the space key
 * @property {Person[]} joined
 * @property {Person[]} left
 */

/**
 * A device of this person.
 * @typedef {object} Device
 * @property {string} publicKey
 * @property {string} name
 * @property {boolean} current - this device
 * @property {boolean} online - connected to this device now (or this device itself)
 */

/**
 * A linked folder of this device.
 * @typedef {object} LinkedFolder
 * @property {string} path
 * @property {string} space - the space key
 * @property {string} folder - the space folder's id (the space key for its top)
 * @property {'all'|'chosen'} mode - `'chosen'`: only pinned and opened files are placed
 * @property {'missing'|'mass-delete'|'removed'|'in-bin'|null} paused - while syncing; null otherwise
 * @property {Array<{ path: string, folder: string }>} blocked - local changes a folder rule forbids: they stay on this
 *   device and are not uploaded (`path`: local; `folder`: where the rule is set, the top for the space's roles); `sfs.on('sync')` says
 *   `blocked` when one is first found
 */

/**
 * A file in a linked folder's trash.
 * @typedef {object} TrashedFile
 * @property {string} folder - the linked folder
 * @property {string} path - where the file was, relative to it
 * @property {number} size - bytes
 * @property {number} trashed - ms
 */

const TICK = 10000 // paused folders, due fetches and the free-space floor checked again
const DEBOUNCE = 500 // a burst of a space's changes: one remote pass
const PROGRESS_MS = 250 // at most one `fetching` event per download in this time
/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One SwarmFS instance: a hypergraph identity on this device, its spaces as drives and sites,
 * and the linked folders kept in sync by {@link SwarmFS#sync}. Open it with {@link SwarmFS.open}.
 */
export class SwarmFS {
  /**
   * Use {@link SwarmFS.open}; the constructor takes an already open Hypergraph.
   * @param {import('./types.js').Hypergraph} hg - an open `Hypergraph` (from `hypergraph/next`), opened with SwarmFS's types and rules
   * @param {object} opts - as {@link SwarmFS.open}, plus `dir`
   * @param {string} opts.dir - the instance folder
   * @param {number} [opts.fetchTimeout=30000]
   * @param {number} [opts.minFree]
   * @param {number} [opts.appStorageMax=1073741824]
   * @param {number} [opts.uploadLimit]
   * @param {number} [opts.partialMin]
   */
  constructor (hg, { dir, fetchTimeout = 30000, minFree, appStorageMax, uploadLimit, partialMin }) {
    /** bytes: a file this big or bigger is held in part in mode `rare` (256 MB unless given) */
    this.partialMin = partialMin ?? PARTIAL_MIN
    /** the open Hypergraph */
    this.hg = hg
    /** the folder site files read here land in */
    this.appStorage = path.join(path.resolve(dir), 'app-storage')
    /** bytes: the device cap when none was set with `seed.setCap` (1 GiB unless given) */
    this.appStorageMax = appStorageMax ?? 1024 ** 3
    this._appStorageGiven = Number.isFinite(appStorageMax)
    /** @type {Map<string, number>} app storage path -> last read, while open */
    this._used = new Map()
    /** @type {Map<string, Promise<void>>} app storage path -> its fetch in progress */
    this._holding = new Map()
    /** @type {Set<string>} top spaces checked for "a site I own or installed" (kept while syncing) */
    this._kept = new Set()
    /** @type {Map<string, (opts?: { timeout?: number }) => Promise<void>>} site key -> its keeping pass, while syncing */
    this._keepers = new Map()
    /** ms without progress before a fetch gives up */
    this.fetchTimeout = fetchTimeout
    /** bytes left free on a linked folder's disk when fetching; undefined: the default */
    this.minFree = minFree
    /** @type {Map<string, Set<string>>} root -> Set of space keys it is downloading for */
    this._fetching = new Map()
    /** @type {Map<string, import('./drive.js').StreamReader>} root -> a reader of the full fetch going on (a second download of the root would end it) */
    this._readers = new Map()
    /** swarmwire, over the spaces' member streams */
    this._uploadGiven = uploadLimit !== undefined
    /** downloads not flushed to disk, to be checked after a crash */
    this._unflushed = new Journal(path.join(path.resolve(dir), 'unflushed'))
    /** @type {Array<{ path: string, space: string, entry: string }>} fetched files a crash left damaged, taken away when this instance opened */
    this.recovered = []
    this.transfer = transfer(hg, this._fetching, this._unflushed, uploadLimit)
    /** @type {Map<string, Drive>} */
    this._drives = new Map()
    /** @type {Set<(e: SyncEvent) => void>} */
    this._listeners = new Set()
    /** @type {Set<(e: import('./seed.js').SeedEvent) => void>} */
    this._seedListeners = new Set()
    /** this device's seed policy: modes, caps, priorities, pins and what it asks of the network */
    this.seed = new Seed(this)
    /** @type {Set<(e: MembersEvent) => void>} set before any open returns: an offline instance takes listeners too */
    this._memberListeners = new Set()
    /** @type {Map<string, Link>} linked path -> Link, while syncing */
    this._live = new Map()
    /** @type {Promise<void> | null} */
    this._syncing = null
    // Set later; declared here for the checker only (no assignment: nothing changes at run time).
    /** @type {Map<string, Set<string> | null> | undefined} space key -> identities, once {@link SwarmFS#_people} ran */
    this._known // eslint-disable-line no-unused-expressions
    /** @type {Set<string> | undefined} */
    this._listened // eslint-disable-line no-unused-expressions
    /** @type {Array<{ close (): void }> | undefined} */
    this._singles // eslint-disable-line no-unused-expressions
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this._timer // eslint-disable-line no-unused-expressions
    /** @type {boolean | undefined} */
    this._closed // eslint-disable-line no-unused-expressions
  }

  /**
   * Opens (or makes) the instance in `dir`, rescans the disk and connects.
   * @param {string} dir - the instance folder; made if missing
   * @param {object} [opts]
   * @param {string} [opts.password] - seals the recovery phrase when the folder is made (new, or with
   *   `joinCode`); not needed at later opens
   * @param {string} [opts.joinCode] - a code from {@link SwarmFS#addDevice}: open as a new device of that person
   * @param {number} [opts.joinTimeout] - ms a `joinCode` is tried (hypergraph's default)
   * @param {(info: { short: string }) => void} [opts.onJoining] - called when the join starts, with the short code the other device shows
   * @param {string} [opts.mnemonic] - a 24-word recovery phrase: restore that identity into a new folder;
   *   `NOT_ALLOWED` if the folder holds another identity, hypergraph's error for a phrase that isn't one
   * @param {string} [opts.deviceName] - this device's name, when made
   * @param {Array<{host: string, port: number}>} [opts.bootstrap] - DHT nodes (a private DHT, in tests)
   * @param {'normal' | 'dual' | 'i2p'} [opts.transport='normal'] - hypergraph's: `'i2p'` for an anonymous identity
   *   (I2P only; photos uploaded lose their metadata, and stay out of linked folders), `'dual'` to reach I2P-only peers too
   * @param {import('hypergraph/next').SamOptions} [opts.sam] - the local I2P router's SAM bridge, for `'dual'` and `'i2p'`
   * @param {(e: import('hypergraph/next').TransportEvent) => void} [opts.ontransport] - hypergraph's: the I2P side's
   *   state from the start of open() (with `'i2p'`, open() waits for it)
   * @param {number} [opts.fetchTimeout=30000] - ms without progress before a fetch gives up
   * @param {number} [opts.minFree] - bytes left free on a linked folder's disk when fetching;
   *   default max(5 GB, 5 % of the disk)
   * @param {number} [opts.appStorageMax=1073741824] - bytes: the device's cap when none was set with `sfs.seed.setCap` (Infinity: none)
   * @param {boolean} [opts.waitOnline=true] - `false`: `open` returns once the folder is read, while the swarm is still
   *   being joined (on a phone that takes tens of seconds); what is held here works at once, the rest as peers are found
   * @param {number} [opts.partialMin=268435456] - bytes: in mode `rare` a file this big is held in part, its rarest groups (docs/files.md)
   * @param {number} [opts.uploadLimit] - bytes per second for serving, all peers together; it wins over the one set with
   *   `sfs.seed.setUploadLimit` (docs/files.md)
   * @param {boolean} [opts.offline=false] - read the folder as it is: no rescan, no name published,
   *   never online (a build exporting sites with {@link SwarmFS#exportSites})
   * @returns {Promise<SwarmFS>}
   */
  static async open (dir, { password, joinCode, joinTimeout, onJoining, mnemonic, deviceName, bootstrap, transport, sam, ontransport, fetchTimeout, minFree, appStorageMax, uploadLimit, partialMin, offline = false, waitOnline = true } = {}) {
    if (uploadLimit !== undefined && !(uploadLimit >= 0)) throw new SwarmFSError('INVALID_PARAMS', 'uploadLimit: bytes per second')
    const hg = await Hypergraph.open(dir, { types, rules, password, joinCode, joinTimeout, onJoining, mnemonic, deviceName, bootstrap, transport, sam, ontransport })
    const sfs = new SwarmFS(hg, { dir, fetchTimeout, minFree, appStorageMax, uploadLimit, partialMin })
    sfs.recovered = await recover(hg, sfs._unflushed) // before anything rescans: a damaged file must not read as an edit
    if (offline) return sfs
    await sfs.seed.start()
    sfs._people()
    await sfs.rescan() // before connecting: writes don't wait for peers
    const online = hg.connectToSwarm()
    if (waitOnline) await online
    else online.catch(() => {}) // a join that fails later is the same as no peers
    return sfs
  }

  /** @type {string} this device's public key */
  get device () {
    return this.hg.device.publicKey
  }

  /**
   * A pairing code for a new device of this person (hypergraph's `addDevice`).
   * @param {object} [opts]
   * @param {string} [opts.password] - the password this device was made with
   * @returns {Promise<{code: string, added: Promise<{publicKey: string, name: string}|null>}>} `added`: the new device once it
   *   joined, or null when the code expired
   */
  addDevice ({ password } = {}) {
    return this.hg.addDevice({ password })
  }

  /**
   * This person's devices.
   * @returns {Promise<Device[]>}
   */
  async devices () {
    const online = new Set(this.hg.personal.peers().map((p) => p.device))
    return (await this.hg.devices()).map((d) => ({ ...d, online: d.current || online.has(d.publicKey) }))
  }

  /**
   * Listens to an event:
   * - `'spaces'`: a space appeared or left, also on another device of the person;
   * - `'sync'`: one per thing {@link SwarmFS#sync} does (see docs/sync.md for the event's shape);
   * - `'members'`: `{ space, joined, left }`, people let in or gone (`[{ identity, name }]`);
   * - `'seed'`: the seed policy's state changed, or fetching for it stopped (docs/files.md);
   * - any other: hypergraph's event of that name.
   * @overload
   * @param {'sync'} event
   * @param {(e: SyncEvent) => void} fn
   * @returns {this}
   */
  /**
   * @overload
   * @param {'members'} event
   * @param {(e: MembersEvent) => void} fn
   * @returns {this}
   */
  /**
   * @overload
   * @param {'seed'} event
   * @param {(e: import('./seed.js').SeedEvent) => void} fn
   * @returns {this}
   */
  /**
   * @overload
   * @param {string} event
   * @param {(...args: any[]) => void} fn - hypergraph's arguments for that event
   * @returns {this}
   */
  /**
   * @param {string} event
   * @param {(...args: any[]) => void} fn
   * @returns {this}
   */
  on (event, fn) {
    if (event === 'sync') this._listeners.add(fn)
    else if (event === 'members') this._memberListeners.add(fn)
    else if (event === 'seed') this._seedListeners.add(fn)
    else this.hg.on(event, fn)
    return this
  }

  /**
   * Stops listening (see {@link SwarmFS#on}).
   * @param {string} event
   * @param {(...args: any[]) => void} fn
   * @returns {this}
   */
  off (event, fn) {
    if (event === 'sync') this._listeners.delete(fn)
    else if (event === 'members') this._memberListeners.delete(fn)
    else if (event === 'seed') this._seedListeners.delete(fn)
    else this.hg.off(event, fn)
    return this
  }

  /** @param {SyncEvent} e */
  _emitSync (e) {
    for (const fn of this._listeners) fn(e)
  }

  // Members of `key`'s space may get a running download's verified parts (transfer.js `allowed`).
  /**
   * @param {string} root
   * @param {number} size
   * @param {string} file
   * @param {string} key
   * @returns {import('swarmwire-lib').Download}
   */
  _download (root, size, file, key) {
    const download = this.transfer.download({ root, size }, file, { announce: false })
    const keys = this._fetching.get(root) || new Set()
    this._fetching.set(root, keys.add(key))
    // shortcut: two downloads of one root for one space share an entry; the first to end refuses the other's peers until it ends too
    const done = () => { keys.delete(key); if (!keys.size) this._fetching.delete(root) }
    download.then(done, done)
    return download
  }

  // A download of chosen groups that stays, to serve them (lib/partial.js): its space may be served until it is dropped.
  /**
   * @param {string} root
   * @param {number} size
   * @param {string} file
   * @param {string} key
   * @param {Array<[number, number]>} groups
   * @returns {import('swarmwire-lib').Download}
   */
  _partialDownload (root, size, file, key, groups) {
    const download = this.transfer.download({ root, size }, file, { announce: false, groups, temporary: false })
    this._fetching.set(root, (this._fetching.get(root) || new Set()).add(key))
    return download
  }

  /**
   * @param {string} root
   * @param {string} key
   */
  _partialDone (root, key) {
    const keys = this._fetching.get(root)
    keys?.delete(key)
    if (keys && !keys.size) this._fetching.delete(root)
  }

  // A download's `fetching` events: one at the start, then at most one per PROGRESS_MS (blocks come far faster).
  /**
   * @param {import('swarmwire-lib').Download} download
   * @param {{ space: string, id: string, path: string, size: number }} file
   */
  _report (download, { space, id, path, size }) {
    let at = 0
    /** @param {number} done */
    const emit = (done) => this._emitSync({ space, action: 'fetching', id, path, done, size })
    emit(0)
    download.on('progress', ({ have, total }) => {
      if (Date.now() - at < PROGRESS_MS) return
      at = Date.now()
      emit(total ? Math.floor(size * have / total) : 0)
    })
  }

  /**
   * Makes a files space (private: only its members read it).
   * @param {string} name
   * @param {object} [opts]
   * @param {InviteSetting} [opts.invites='admins'] - who may invite people
   * @returns {Promise<Drive>}
   */
  async createSpace (name, { invites = 'admins' } = {}) {
    const space = await this.hg.createSpace({ name, private: true })
    await setInvites(space, invites)
    await publishName(this.hg, space)
    return this.space(space.key)
  }

  /**
   * Joins a space with an invite code. Hypergraph's `INVITE_*` errors pass through.
   * @param {string} code
   * @param {object} [opts]
   * @param {number} [opts.timeout] - ms to wait for the space (hypergraph's default)
   * @returns {Promise<Drive>}
   */
  async join (code, { timeout } = {}) {
    const space = await this.hg.redeemInvite(code, { timeout })
    await publishName(this.hg, space).catch(() => {}) // again on 'spaces' if it can't write yet
    return this.space(space.key)
  }

  /**
   * Leaves a space on this device: its linked folders are unlinked (files stay), then the space is dropped.
   * @param {string} key
   * @returns {Promise<void>}
   */
  async leave (key) {
    for (const l of await this._links()) if (l.space === key) await this.unlink(l.path)
    this._drives.delete(key)
    // its keeping pass and members watch were on the old handles: made anew if it is joined again
    this._keepers.delete(key)
    this._kept.delete(key)
    for (const s of this.hg.spaces()) if (s.key === key || s.parent === key) this._known?.delete(s.key)
    await this.seed._forget(key)
    await this.hg.leaveSpace(key)
  }

  /**
   * Sets the person's name, the same on every device, shown to the people of their files spaces.
   * @param {string} name - 1 to 64 characters, no control characters; else `INVALID_NAME`
   * @returns {Promise<void>}
   */
  async setName (name) {
    if (!validPersonName(name)) throw new SwarmFSError('INVALID_NAME', `not a valid name: ${JSON.stringify(name)}`)
    await this.hg.setSetting('name', name)
    for (const { key } of this.hg.spaces()) await publishName(this.hg, this.hg.space(key)).catch(() => {})
  }

  /**
   * The person's name.
   * @returns {Promise<string|null>}
   */
  async name () {
    return (await this.hg.settings()).name || null
  }

  _people () {
    /** @type {Map<string, Set<string> | null>} */
    const known = new Map() // space key -> Set of identities
    this._known = known
    /** @param {Space} space */
    const watchSpace = (space) => {
      if (known.has(space.key)) return
      known.set(space.key, null)
      const diff = async () => {
        const now = new Set((await space.members()).filter((m) => m.role).map((m) => m.identity))
        const before = known.get(space.key)
        known.set(space.key, now)
        if (!before) return
        const joined = [...now].filter((i) => !before.has(i))
        const left = [...before].filter((i) => !now.has(i))
        if (!joined.length && !left.length) return
        // A newcomer publishes their name once let in, so it arrives a moment after they do.
        // shortcut: polls up to 10 s; listen for the name record arriving if this ever matters.
        let names = await namesOf(space)
        for (let i = 0; i < 20 && joined.some((id) => !names.has(id)); i++) {
          await new Promise((resolve) => setTimeout(resolve, 500))
          names = await namesOf(space)
        }
        /** @param {string[]} ids @returns {Person[]} */
        const named = (ids) => ids.map((identity) => ({ identity, name: names.get(identity) || null }))
        for (const fn of this._memberListeners) fn({ space: space.key, joined: named(joined), left: named(left) })
      }
      space.on('members', () => diff().catch(() => {}))
      diff().catch(() => {})
    }
    const each = () => {
      for (const { key } of this.hg.spaces()) {
        const space = spaceOf(this.hg, key)
        if (!space) continue
        watchSpace(space)
        publishName(this.hg, space).catch(() => {})
      }
    }
    this.hg.on('spaces', each)
    this.hg.on('settings', () => { for (const { key } of this.hg.spaces()) { const s = spaceOf(this.hg, key); if (s) syncHas(this.hg, s).catch(() => {}) } })
    each()
  }

  /**
   * The spaces held here (files spaces, sites and their sub-spaces).
   * @returns {Array<{key: string, name: string}>}
   */
  spaces () {
    return this.hg.spaces().map(({ key, name }) => ({ key, name }))
  }

  /**
   * Makes a site: a space anyone let in can read (not private unless asked), its pages in a
   * sub-space only the owner and admins write.
   * @param {string} name
   * @param {object} [opts]
   * @param {InviteSetting} [opts.invites='admins'] - who may invite people
   * @param {import('./types.js').TypeDeclarations} [opts.types={}] - the site's own record types, as hypergraph takes them
   *   (`{ post: { fields: { title: 'string' } } }`); `INVALID_TYPE` for one of SwarmFS's names
   * @param {string|null} [opts.app=null] - the key of the site whose code this one runs (an app's
   *   instance); its own pages stay empty
   * @param {boolean} [opts.private=false] - read by its members only; it can never be made public
   * @returns {Promise<Site>}
   */
  async createSite (name, { invites = 'admins', types: own = {}, app = null, private: priv = false } = {}) {
    if (app !== null && (typeof app !== 'string' || !app)) throw new SwarmFSError('INVALID_PARAMS', 'app is a site key')
    if (typeof priv !== 'boolean') throw new SwarmFSError('INVALID_PARAMS', 'private is true or false')
    const space = await this.hg.createSpace({ name, private: priv, types: { ...types, ...siteTypes(own) } })
    await setInvites(space, invites)
    const pages = await space.createSubspace({ name: 'pages', writeRoles: ['admin'] })
    await space.put('site', app ? { pages: pages.key, app } : { pages: pages.key })
    if (this._syncing) await this._keep(space.key, { again: true }) // 'spaces' may have checked it before its site record
    return this.site(space.key)
  }

  /**
   * Enters a site with an invite or its public link. A visit writes nothing into the site.
   * @param {string} link
   * @param {object} [opts]
   * @param {number} [opts.timeout=30000] - ms to wait for the space and its site record
   * @returns {Promise<Site>}
   */
  async visit (link, { timeout = 30000 } = {}) {
    const space = await this.hg.redeemInvite(link, { timeout })
    return this.site(space.key, { timeout })
  }

  /**
   * A site held here. `NOT_FOUND` if the space isn't a site, or its pages never arrive.
   * @param {string} key
   * @param {object} [opts]
   * @param {number} [opts.timeout=10000] - ms to wait for its site record and pages sub-space when not here yet
   * @returns {Promise<Site>}
   */
  async site (key, { timeout = 10000 } = {}) {
    const known = this._drives.get(key)
    if (known instanceof Site) return known
    const { space } = this.space(key)
    const { site } = await siteOf(space, { timeout })
    if (!site) throw new SwarmFSError('NOT_FOUND', `not a site: ${key}`)
    // shortcut: polls for the pages sub-space to be held here; wait on 'spaces' if this is ever slow
    let pages = null
    for (const until = Date.now() + timeout; !(pages = spaceOf(this.hg, site.pages)) && Date.now() < until;) await sleep(50)
    if (!pages) throw new SwarmFSError('NOT_FOUND', `the pages of ${key} never arrived`)
    const s = new Site(this, space, pages, site.app || null)
    this._drives.set(key, s)
    return s
  }

  /**
   * Writes what a visitor downloads of public sites into the folder `out`: their spaces and pages
   * sub-spaces (hypergraph's `exportSpaces`, in `out/spaces`) and the bytes of their files too big for a
   * record (`out/files/<root>`). No key, identity, personal space or setting. A build opens the owner's
   * folder with `{ offline: true }` first.
   * `NOT_FOUND` for a space that isn't a site here or a file not held here (a pack is whole);
   * hypergraph's `NOT_ALLOWED` for a site that isn't public.
   * @param {string[]} keys - site keys
   * @param {string} out - a folder; made if missing
   * @returns {Promise<void>}
   */
  exportSites (keys, out) {
    return exportSites(this.hg, keys, out)
  }

  /**
   * Joins the sites of a pack ({@link SwarmFS#exportSites}) with nobody online, as visits. The spaces are
   * checked as replicated data (hypergraph's `importSpaces`), and a file is kept only if a record of the
   * sites names its hash, so a pack can't add what the sites' writers didn't sign. `IMPORT_INVALID` (a
   * changed file, missing blocks, a site not public): nothing kept.
   * @param {string} from - the pack's folder
   * @param {object} [opts]
   * @param {number} [opts.timeout] - passed to hypergraph's import
   * @returns {Promise<string[]>} the sites' keys
   */
  async importSites (from, { timeout } = {}) {
    const dir = path.join(from, 'files')
    /** @type {string[]} */
    let names = []
    try { names = await fs.promises.readdir(dir) } catch (err) { if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err }
    for (const name of names) { // before anything is kept: a changed file refuses the whole pack
      if ((await hash(path.join(dir, name))).root !== name) throw new SwarmFSError('IMPORT_INVALID', `the pack's file ${name} was changed`)
    }
    const keys = await this.hg.importSpaces(path.join(from, 'spaces'), { timeout })
    /** @type {Map<string, Array<[string, string]>>} root -> [[space key, record id]] */
    const named = new Map()
    for (const key of keys) {
      const space = this.hg.space(key)
      for (const type of ['file', 'upload']) {
        for (const r of /** @type {ContentRecord[]} */ ((await all(space.query(type))).items)) {
          if (inlineOf(r) || !r.content) continue
          const root = rootOf(r.content)
          if (!named.has(root)) named.set(root, [])
          const uses = /** @type {Array<[string, string]>} */ (named.get(root))
          uses.push([key, r.id])
        }
      }
    }
    for (const name of names) {
      const uses = named.get(name)
      if (!uses || await localPath(this.hg, name)) continue // named by no record here, or held already
      const file = path.join(this.appStorage, name)
      await fs.promises.mkdir(this.appStorage, { recursive: true })
      await fs.promises.copyFile(path.join(dir, name), file)
      const { size } = /** @type {Stat} */ (await stat(file)) // just copied
      const spaces = new Map(uses)
      for (const [space, entry] of spaces) await recordHeld(this.hg, { root: name, path: file, size, space, entry })
    }
    const sites = []
    for (const key of keys) if (!this.hg.space(key).parent && (await siteOf(this.hg.space(key))).site) sites.push(key)
    return sites
  }

  /**
   * @param {Drive} drive
   * @param {ContentRecord} record
   * @returns {Promise<Uint8Array>}
   */
  async _bytes (drive, record) {
    const inline = inlineOf(record)
    if (inline) return inline
    const root = rootOf(record.content)
    let file = await localPath(this.hg, root)
    if (!file) {
      file = path.join(this.appStorage, root)
      let fetching = this._holding.get(file)
      if (!fetching) {
        // the app can tell the person a big one will take a while (over I2P: minutes)
        this._emitSync({ space: drive.key, action: 'fetching', path: record.name, size: record.content.size })
        fetching = (async () => {
          await fs.promises.mkdir(this.appStorage, { recursive: true })
          await fs.promises.rm(file, { force: true }) // ours: a copy left without its held record
          await drive.fetch(record.id, file)
        })().finally(() => this._holding.delete(/** @type {string} */ (file)))
        this._holding.set(file, fetching)
      }
      await fetching
      this._used.set(file, Date.now())
      // read before evicting: on a disk short of space the eviction removes what was just fetched
      const bytes = await fs.promises.readFile(file)
      await this._evict()
      return bytes
    } else if (path.dirname(file) === this.appStorage) {
      this._used.set(file, Date.now())
    }
    return fs.promises.readFile(file)
  }

  // What is over a cap or near the floor goes (lib/seed.js decides which).
  async _evict () {
    await this.seed._evict()
  }

  /**
   * `again`: check anew (a new site record or kept choice); `opts`: the pass's read options.
   * @param {string} key
   * @param {{ again?: boolean, timeout?: number }} [opts]
   * @returns {Promise<void>}
   */
  async _keep (key, { again = false, ...opts } = {}) {
    const pass = this._keepers.get(key)
    if (pass) return pass(opts)
    if (this._kept.has(key) && !again) return
    this._kept.add(key)
    const space = spaceOf(this.hg, key)
    if (!space || space.parent || !(await siteOf(space)).site) return
    const site = await this.site(key)
    if ((await space.getRole(this.hg.identity.publicKey)) !== 'owner' && !(await site.kept())) return
    if (this._keepers.has(key)) return /** @type {(o: { timeout?: number }) => Promise<void>} */ (this._keepers.get(key))(opts) // set up meanwhile
    let running = Promise.resolve()
    /** @param {{ timeout?: number }} [o] */
    const next = (o) => (running = running.then(() => site._keep(o)).catch(() => {}))
    for (const s of [space, site.pages.space]) {
      s.on('change', (/** @type {{ records: Change[] }} */ { records }) => { if (records.some((r) => r.type === 'upload' || r.type === 'file')) next() })
      s.on('peers', () => next())
    }
    this._keepers.set(key, next)
    return next(opts)
  }

  /**
   * The drive of a space held here (a site's too, as a plain Drive). `NOT_FOUND` if not held here.
   * @param {string} key
   * @returns {Drive}
   */
  space (key) {
    let drive = this._drives.get(key)
    if (!drive) {
      let space
      try {
        space = this.hg.space(key)
      } catch (err) {
        throw /** @type {{ code?: string }} */ (err).code === 'NOT_FOUND' ? new SwarmFSError('NOT_FOUND', `no space ${key}`) : err
      }
      drive = new Drive(this, space)
      this._drives.set(key, drive)
    }
    return drive
  }

  /**
   * Stars or unstars an entry: a mark of this person's, on every device of theirs (the personal space), never seen by
   * the space's other members. `NOT_FOUND`: no such space or entry here.
   * @param {string} space
   * @param {string} id
   * @param {boolean} [on=true]
   * @returns {Promise<void>}
   */
  async star (space, id, on = true) {
    if (on) await this.space(space).get(id) // NOT_FOUND
    const marks = /** @type {import('./types.js').StarRecord[]} */ ((await all(this.hg.personal.query('star'))).items).filter((r) => r.space === space && r.entry === id)
    if (on && marks.length === 0) await this.hg.personal.put('star', { space, entry: id })
    if (!on) for (const r of marks) await this.hg.personal.del(r.id)
  }

  /**
   * The entries this person starred, newest mark first, those whose space is gone from here or whose entry no longer
   * exists left out.
   * @returns {Promise<Array<{ space: string, entry: import('./drive.js').Entry, starred: number }>>}
   */
  async starred () {
    const marks = /** @type {import('./types.js').StarRecord[]} */ ((await all(this.hg.personal.query('star'))).items).sort((a, b) => b.stamp - a.stamp)
    /** @type {Array<{ space: string, entry: import('./drive.js').Entry, starred: number }>} */
    const out = []
    for (const m of marks) {
      const entry = await this.space(m.space).get(m.entry).catch(() => null) // a space left, an entry removed
      if (entry && !out.some((o) => o.space === m.space && o.entry.id === m.entry)) out.push({ space: m.space, entry, starred: m.stamp })
    }
    return out
  }

  /**
   * This device's linked folders.
   * @returns {Promise<LinkedFolder[]>}
   */
  async links () {
    return (await this._links()).map(({ path, space, folder, mode }) => ({ path, space, folder, mode: mode === 'chosen' ? 'chosen' : 'all', paused: this._live.get(path)?.paused ?? null, blocked: this._live.get(path)?.ruledList() ?? [] }))
  }

  /** @returns {Promise<AddedRecord[]>} */
  async _links () {
    return /** @type {AddedRecord[]} */ ((await all(mine(this.hg, 'added'))).items)
  }

  /**
   * One local file, one entry: linked folders may not overlap.
   * @param {string} full
   */
  async _overlaps (full) {
    for (const l of await this._links()) {
      if (full === l.path || full.startsWith(l.path + path.sep) || l.path.startsWith(full + path.sep)) {
        throw new SwarmFSError('EXISTS', `${full} overlaps the linked folder ${l.path}`)
      }
    }
  }

  // A remote pass of every linked folder of a space (pins and opens decide what a `chosen` one places).
  /** @param {string} key */
  async _remotePass (key) {
    for (const link of this._live.values()) {
      if (link.rec.space === key && link.rec.mode === 'chosen') link.run(async () => { if ((await link.reachable()) && !link.paused) await link.remote() }).then(() => link.pump())
    }
  }

  /** @param {AddedRecord} rec */
  async _linked (rec) {
    if (this._syncing) await this._start(rec)
  }

  /**
   * Stops syncing a linked folder. No file and no entry is removed. `NOT_FOUND` if not linked here.
   * @param {string} localPath
   * @returns {Promise<void>}
   */
  async unlink (localPath) {
    const full = path.resolve(localPath)
    const rec = (await this._links()).find((l) => l.path === full)
    if (!rec) throw new SwarmFSError('NOT_FOUND', `${full} is not linked here`)
    const live = this._live.get(full)
    this._live.delete(full)
    if (live) await live.unlinked()
    await this.hg.personal.del(rec.id)
    for (const h of /** @type {HeldRecord[]} */ ((await all(mine(this.hg, 'held'))).items)) {
      if (h.root === '' && h.path.startsWith(full + path.sep)) await this.hg.personal.del(h.id)
    }
  }

  /**
   * Applies the removals a linked folder was paused for (a mass delete), and resumes it.
   * `NOT_FOUND` if it isn't paused for a mass delete (or not syncing).
   * @param {string} localPath
   * @returns {Promise<void>}
   */
  async confirm (localPath) {
    const link = this._live.get(path.resolve(localPath))
    if (!link || link.paused !== 'mass-delete') throw new SwarmFSError('NOT_FOUND', `${localPath} is not paused for a mass delete`)
    await link.run(() => link.pass([''], { confirmed: true }))
    link.pump()
  }

  /**
   * Keeps every linked folder in step with its space folder, both ways, until {@link SwarmFS#close}:
   * watches the folders and files added on their own, fetches what is missing, applies changes made
   * elsewhere, and keeps the sites this person owns or installed. Calling it again returns the same promise.
   * @returns {Promise<void>} resolves once the first pass of each linked folder is done
   */
  sync () {
    if (!this._syncing) {
      this._syncing = (async () => {
        for (const rec of await this._links()) if (!this._closed) await this._start(rec)
        if (this._closed) return
        await this._watchSingles()
        if (this._closed) return this._unwatchSingles() // close() came first: nothing may be left running
        const keep = () => { for (const { key } of this.hg.spaces()) this._keep(key).catch(() => {}) }
        this.hg.on('spaces', keep)
        keep()
        this._timer = setInterval(() => { for (const l of this._live.values()) l.tick() }, TICK)
      })()
    }
    return this._syncing
  }

  /** @param {AddedRecord} rec */
  async _start (rec) {
    if (this._live.has(rec.path) || !spaceOf(this.hg, rec.space)) return
    const link = new Link(this, rec)
    this._live.set(rec.path, link)
    this._listen(link.space)
    await link.start()
  }

  /** @param {Space} space */
  _listen (space) {
    this._listened ??= new Set()
    if (this._listened.has(space.key)) return
    this._listened.add(space.key)
    const linksOf = () => [...this._live.values()].filter((l) => l.space === space)
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const changed = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        for (const link of linksOf()) {
          link.run(async () => { if ((await link.reachable()) && !link.paused) await link.remote() }).then(() => link.pump())
        }
      }, DEBOUNCE)
    }
    space.on('change', (/** @type {{ records: Change[] }} */ { records }) => { if (linksOf().filter((l) => l.changed(records)).length) changed() })
    space.on('peers', () => { for (const link of linksOf()) link.pump() })
    // removed or let back in shows as an access change
    let access = space.status().access
    space.on('status', (/** @type {import('hypergraph/next').SpaceStatus} */ st) => {
      if (st.access === access) return
      access = st.access
      for (const link of linksOf()) link.run(() => link.pass([''])).then(() => link.pump())
    })
  }

  _unwatchSingles () {
    for (const w of this._singles || []) w.close()
    this._singles = []
  }

  async _watchSingles () {
    this._unwatchSingles()
    const linked = [...(await this._links()).map((l) => l.path), this.appStorage]
    /** @param {string} p */
    const inside = (p) => linked.some((l) => p.startsWith(l + path.sep))
    const files = /** @type {HeldRecord[]} */ ((await all(mine(this.hg, 'held'))).items).filter((h) => h.root !== '' && !inside(h.path)).map((h) => h.path)
    /** @type {Map<string, Set<string>>} */
    const dirs = new Map()
    for (const f of files) {
      if (!dirs.has(path.dirname(f))) dirs.set(path.dirname(f), new Set())
      const names = /** @type {Set<string>} */ (dirs.get(path.dirname(f)))
      names.add(path.basename(f))
    }
    this._singles = []
    for (const [dir, names] of dirs) {
      if (!(await stat(dir))) continue
      this._singles.push(watch(dir, {
        recursive: false,
        filter: (rel) => names.has(rel),
        onBatch: async () => {
          for (const p of await rescanSingles(this.hg, [...(await this._links()).map((l) => l.path), this.appStorage])) this._emitSync({ action: 'updated', path: p })
        },
        onError: () => {}
      }))
    }
  }

  /**
   * Follows the disk once (also done at open): linked folders get a local pass (edits, new files,
   * renames, moves, deletions); files added on their own get their edits recorded, and stop being
   * held when deleted (their entries stay).
   * @returns {Promise<void>}
   */
  async rescan () {
    const recs = await this._links()
    for (const rec of recs) {
      const live = this._live.get(rec.path)
      if (live) {
        await live.run(() => live.pass(['']))
        continue
      }
      if (!spaceOf(this.hg, rec.space)) continue
      const link = new Link(this, rec)
      if (await link.reachable()) await link.local([''])
    }
    await rescanSingles(this.hg, [...recs.map((r) => r.path), this.appStorage]) // app storage: not the person's files
    if (this._syncing) await this._watchSingles()
  }

  /**
   * What syncing replaced or removed, in every linked folder's trash (paused folders left out).
   * @returns {Promise<TrashedFile[]>}
   */
  async trash () {
    const items = []
    for (const { path: folder } of await this._links()) {
      if (!(await stat(folder))) continue // paused: not there
      for (const i of await listTrash(folder)) items.push({ folder, ...i })
    }
    return items
  }

  /**
   * Deletes every linked folder's trash. The only call that deletes a person's bytes.
   * @returns {Promise<{files: number, bytes: number}>}
   */
  async emptyTrash () {
    let files = 0
    let bytes = 0
    for (const { path: folder } of await this._links()) {
      if (!(await stat(folder))) continue
      const r = await emptyTrash(folder)
      files += r.files
      bytes += r.bytes
    }
    return { files, bytes }
  }

  /**
   * Lists the roots of files about to be fetched in the unflushed-downloads journal, in one flush: a fetch of one of them
   * then finds its root listed already. For an app that fetches many files at once; without it each fetch waits for the
   * journal's flush, which is shared by the fetches that finish together but still one for each few files. Only roots not
   * held here: after a crash the files held under the roots listed are hashed again.
   * @param {string[]} roots
   * @returns {Promise<void>}
   */
  async prepareFetch (roots) {
    await Promise.all([...new Set(roots)].map((root) => this._unflushed.add(root)))
  }

  /**
   * Stops syncing and fetching (partial downloads stay, resumable) and closes the instance.
   * @returns {Promise<void>}
   */
  async close () {
    this._closed = true
    clearInterval(this._timer)
    await this.seed.close()
    this._unwatchSingles()
    for (const link of this._live.values()) link.stop()
    this._live.clear()
    await this.transfer.destroy()
    await this._unflushed.close()
    await this.hg.close()
  }
}

/**
 * @param {import('./types.js').Hypergraph} hg
 * @param {string[]} keys
 * @param {string} out
 * @returns {Promise<void>}
 */
async function exportSites (hg, keys, out) {
  const spaces = []
  /** @type {Map<string, string>} root -> where it is held here */
  const files = new Map()
  for (const key of keys) {
    const space = spaceOf(hg, key)
    if (!space) throw new SwarmFSError('NOT_FOUND', `no site ${key} here`)
    await space.ready()
    const { site } = await siteOf(space)
    const pages = site && spaceOf(hg, site.pages)
    if (!pages) throw new SwarmFSError('NOT_FOUND', `not a site held here: ${key}`)
    await pages.ready()
    spaces.push(key, site.pages)
    for (const [s, type] of /** @type {Array<[Space, string]>} */ ([[space, 'upload'], [pages, 'file']])) {
      for (const r of /** @type {Array<import('./types.js').FileRecord | import('./types.js').UploadRecord>} */ ((await all(s.query(type))).items)) {
        if ((type === 'file' && r.parent === BIN) || inlineOf(r)) continue
        const root = rootOf(r.content)
        const at = await localPath(hg, root)
        if (!at) throw new SwarmFSError('NOT_FOUND', `${r.name} of ${key} isn't held here: a pack holds every file`)
        files.set(root, at)
      }
    }
  }
  await hg.exportSpaces(spaces, path.join(out, 'spaces'))
  await fs.promises.mkdir(path.join(out, 'files'), { recursive: true })
  for (const [root, at] of files) await fs.promises.copyFile(at, path.join(out, 'files', root))
}
