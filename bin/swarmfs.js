#!/usr/bin/env node
// The CLI, a thin tool over the library. Print with console.log: on Bare, process.stdout.write
// never reaches a piped stdout.

import fs from 'fs'
import os from 'os'
import path from 'path'
import process from 'process'
import { SwarmFS } from '../index.js'

/**
 * @typedef {import('../lib/drive.js').Drive} Drive
 * @typedef {import('../lib/drive.js').Entry} Entry
 * @typedef {import('../lib/members.js').InviteSetting} InviteSetting
 * @typedef {import('../lib/sync.js').SyncEvent} SyncEvent
 * @typedef {Error & { code?: string }} Failure what a command throws
 * @typedef {{ lines: string[], typed: string, cr: boolean, ended: boolean, wake: () => void }} Input stdin, line by line
 */

const USAGE = `usage: swarmfs [command] [--dir <folder>] [--name <device name>] [--bootstrap <host:port>]
  (none), shell              stay online and read the commands below from stdin, one per line
  init                       make this device; asks for a password
  join <code>                make this folder a new device of that person; asks for a password
  name <name>                your name, shown to the people you share spaces with
  create <name> [--invites everyone|chosen|admins]  a files space (who may invite; default admins)
  add <space> <path>         a file or folder, in place
  ls <space> [folder]        entries: id, kind, name, size, holders
  get <space> <file> <path>  fetch a file to <path>
  rescan                     follow the disk
  link <space> <folder> <path>  sync a space folder (the space's name for its top) with a
                             local folder, both ways (the shell keeps it in sync)
  unlink <path>              stop syncing it; files and entries stay
  links                      linked folders here
  confirm <path>             apply a mass delete a linked folder was paused for
  trash                      what syncing replaced or removed (kept until emptied)
  trash empty                delete it for good (asks first)
  invite <space> [--uses N] [--days N]  a code letting someone in (one use by default)
  accept <code>              join a space with a code
  invites <space> [everyone|chosen|admins]  who may invite; with a setting: change it
  revoke <space> <code>      no one else gets in with it
  members <space> [folder]   name, role, online, key; with a folder: who writes there and why
  role <space> <member> admin|trusted|editor
  remove <space> <member> [--ban] [--drop-all]  take someone out (--drop-all: and what they added)
  leave <space>              leave it on this device (files stay)
  bin <space>                what was deleted there: id, kind, name, by, when
  bin empty <space>          delete for good what you may (asks first)
  restore <space> <id> [<version>]  put an entry back from the bin; with a version (history): that content, as a new edit
  history <space> <entry> [--author <member>] [--limit N]  what changed, newest first (a folder: all under it)
  rule <space> <folder> [--min <role>] [--allow <member>] [--deny <member>] [--clear]  who writes in a folder
                             and below; without options: the rule there and the one that applies
  keep <space> [days]        how long owner and admin devices keep old versions' content; with days: change it
  show-holdings <space> on|off  let the others see what your devices hold there (default off)
  devices                    this person's devices
  pair                       print a code for a new device (one-shot: ends once it joined);
                             asks for the password (once per shell)
  quit                       end the shell (also: end of input, Ctrl+C)
<space>: a name or a key, quoted if it has spaces. <folder>, <file>: a path of names from the
top ("Photos/2024", quoted if it has spaces) or an id from ls. <member>: a name or the start of a key. --dir: default ~/.swarmfs. --name: this
device's name when made (default: the host name). --bootstrap: a private DHT (tests).
The password keeps the recovery phrase sealed in the folder; typed hidden, or taken from
SWARMFS_PASSWORD (scripts, tests). Syncing leaves max(5 GB, 5 % of the disk) free;
SWARMFS_MIN_FREE (bytes) sets another floor.`

const WAIT = 15000 // how long a one-shot command waits for the person's other devices to connect

const args = process.argv.slice(2)
/** @param {string} name */
const option = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args.splice(i, 2)[1]
}
const dir = option('--dir') || path.join(os.homedir(), '.swarmfs')
const name = option('--name') || os.hostname()
const node = option('--bootstrap')
const [command = 'shell', ...rest] = args
const inShell = command === 'shell'
/** @type {string | null} */
let pass = null
// null until stdin is first read (nextLine); read before that only by the null checks
let input = /** @type {Input} */ (/** @type {unknown} */ (null))
const terminal = !!process.stdout.isTTY // the shell's prompt: "> " on the line typed on
let waiting = false

/** @type {Record<string, (sfs: SwarmFS, ...words: string[]) => Promise<void>>} */
const commands = {
  init: async (sfs) => console.log(`device ${sfs.device}`),
  join: async (sfs) => console.log(`device ${sfs.device}`), // the open did it

  name: async (sfs, ...words) => {
    if (words.length) await sfs.setName(words.join(' '))
    console.log(`name: ${(await sfs.name()) || '(none)'}`)
  },

  create: async (sfs, ...words) => {
    const invites = flag(words, '--invites') || 'admins'
    const drive = await sfs.createSpace(words[0], { invites: /** @type {InviteSetting} */ (invites) }) // checked by the library
    console.log(`${drive.key}\t${drive.name}`)
  },

  invite: async (sfs, space, ...words) => {
    const uses = Number(flag(words, '--uses') || 1)
    const days = Number(flag(words, '--days') || 0)
    console.log(await (await drive(sfs, space)).invite({ uses, expires: days ? Date.now() + days * 864e5 : 0 }))
  },

  accept: async (sfs, code) => {
    const d = await sfs.join(code)
    console.log(`joined ${d.key}${d.name ? '\t' + d.name : ''}`)
  },

  invites: async (sfs, space, setting) => {
    const d = await drive(sfs, space)
    if (setting) await d.setInvites(/** @type {InviteSetting} */ (setting)) // checked by the library
    console.log(`invites: ${(await d.invites()) || 'admins'}`)
  },

  revoke: async (sfs, space, code) => {
    await (await drive(sfs, space)).revokeInvite(code)
    console.log('revoked')
  },

  members: async (sfs, space, folder) => {
    const d = await drive(sfs, space)
    for (const m of await d.members(await entry(d, folder))) {
      const state = m.banned ? 'banned' : m.removed ? 'removed' : m.online ? 'online' : 'offline'
      const write = m.write ? `\t${m.write.allowed ? 'writes' : 'read only'} (${m.write.from})` : ''
      console.log(`${m.name || '(no name)'}\t${m.role || '-'}\t${state}\t${m.identity.slice(0, 8)}${write}${m.you ? '\t(you)' : ''}`)
    }
  },

  role: async (sfs, space, who, role) => {
    const d = await drive(sfs, space)
    await d.setRole((await member(d, who)).identity, /** @type {Parameters<Drive['setRole']>[1]} */ (role)) // checked by hypergraph
    console.log(`${who}: ${role}`)
  },

  remove: async (sfs, space, who, ...words) => {
    const d = await drive(sfs, space)
    const dropAll = words.includes('--drop-all')
    const ban = dropAll || words.includes('--ban')
    await d.removeMember((await member(d, who)).identity, { ban, dropAll })
    console.log(`${who}: ${dropAll ? 'banned, what they added dropped' : ban ? 'banned' : 'removed'}`)
  },

  leave: async (sfs, space) => {
    const d = await drive(sfs, space)
    await sfs.leave(d.key)
    console.log(`left ${d.name || d.key}`)
  },

  bin: async (sfs, what, space) => {
    if (what !== 'empty') {
      const items = await (await drive(sfs, what)).bin()
      for (const e of items) console.log(`${e.id}\t${e.kind}\t${e.name}\t${e.by.name || e.by.identity || '?'}\t${new Date(e.binned).toISOString()}`)
      if (!items.length) console.log('the bin is empty')
      return
    }
    const d = await drive(sfs, space)
    console.log(`delete ${(await d.bin()).length} entries for good (yours; all if you are an admin)? (yes/no)`)
    if ((await nextLine())?.trim() !== 'yes') return console.log('kept')
    const { removed, kept } = await d.emptyBin()
    console.log(`deleted ${removed} entries${kept ? `, kept ${kept} (other people's)` : ''}`)
  },

  restore: async (sfs, space, id, version) => {
    const d = await drive(sfs, space)
    console.log(line(await d.restore(/** @type {string} */ (await entry(d, id)), version === undefined ? undefined : Number(version))))
  },

  history: async (sfs, space, typed, ...words) => {
    const d = await drive(sfs, space)
    const who = flag(words, '--author')
    const limit = Number(flag(words, '--limit') || 100)
    const { items } = await d.history(/** @type {string} */ (await entry(d, typed)), { limit, author: who ? (await member(d, who)).identity : undefined })
    for (const c of items) console.log(`${new Date(c.time).toISOString()}\t${c.by.name || c.by.identity?.slice(0, 8) || '-'}\t${c.changes.join(',')}\t${c.name}\tv${c.version}\t${c.id}`)
  },

  rule: async (sfs, space, typed, ...words) => {
    const d = await drive(sfs, space)
    const folder = /** @type {string} */ (await entry(d, typed))
    const min = flag(words, '--min')
    const members = []
    for (const [option, write] of /** @type {const} */ ([['--allow', true], ['--deny', false]])) {
      for (let who; (who = flag(words, option));) members.push({ identity: (await member(d, who)).identity, write })
    }
    if (words.includes('--clear')) await d.setFolderRule(folder, {})
    else if (min || members.length) await d.setFolderRule(folder, { minRole: min, members })
    const { rule, effective } = await d.folderRule(folder)
    /** @param {{ minRole?: string | null, members?: Array<{ identity: string, write: boolean }> }} r */
    const show = (r) => `${r.minRole ? `${r.minRole} and above` : 'roles'}${(r.members || []).map((m) => `, ${m.write ? '+' : '-'}${m.identity.slice(0, 8)}`).join('')}`
    console.log(`rule: ${rule ? show(rule) : '(none)'}`)
    console.log(`applies: ${effective ? `${show(effective)} (set on ${await d.pathOf(effective.folder)})` : "the space's roles"}`)
  },

  keep: async (sfs, space, days) => {
    const d = await drive(sfs, space)
    if (days !== undefined) await d.setKeepVersions(Number(days))
    console.log(`keep versions: ${await d.keepVersions()} days`)
  },

  'show-holdings': async (sfs, space, on) => {
    if (on !== 'on' && on !== 'off') throw Object.assign(new Error('show-holdings <space> on|off'), { code: 'USAGE' })
    await (await drive(sfs, space)).showHoldings(on === 'on')
    console.log(`show-holdings: ${on}`)
  },

  add: async (sfs, space, file) => console.log(line(await (await drive(sfs, space)).add(file))),

  ls: async (sfs, space, /** @type {string | undefined} */ folder) => {
    const d = await drive(sfs, space)
    await online(sfs, d)
    folder = await entry(d, folder)
    /** @type {Awaited<ReturnType<Drive['list']>>} */
    let page = { items: [], complete: true } // `complete` read only once a page came
    do {
      const last = page.items.at(-1)
      page = await d.list(folder, { after: last, timeout: inShell ? 0 : WAIT }) // one-shot: waits for the other devices' entries
      for (const e of page.items) console.log(line(e))
    } while (page.items.length === 100)
    if (!page.complete) console.log('(incomplete: a device holding more of this space is not online)')
  },

  get: async (sfs, space, id, file) => {
    const d = await drive(sfs, space)
    await online(sfs, d)
    const { path, bytes } = await d.fetch(/** @type {string} */ (await entry(d, id)), file) // an id typed: one back
    console.log(`${path}\t${bytes} bytes`)
  },

  rescan: (sfs) => sfs.rescan(),

  link: async (sfs, space, folder, local) => {
    const d = await drive(sfs, space)
    await d.link(/** @type {string} */ (await entry(d, folder)), local) // a folder typed: an id back
    console.log(`linked ${path.resolve(local)}`)
  },

  unlink: async (sfs, local) => {
    await sfs.unlink(local)
    console.log(`unlinked ${path.resolve(local)}`)
  },

  links: async (sfs) => {
    const names = new Map(sfs.spaces().map((s) => [s.key, s.name]))
    for (const l of await sfs.links()) console.log(`${l.path}\t${names.get(l.space) || l.space}${l.paused ? `\tpaused (${l.paused})` : ''}${l.blocked.length ? `\t${l.blocked.length} blocked by folder rules` : ''}`)
  },

  confirm: async (sfs, local) => {
    await sfs.confirm(local)
    console.log(`removed what was deleted in ${path.resolve(local)}`)
  },

  trash: async (sfs, what) => {
    const items = await sfs.trash()
    if (what !== 'empty') {
      for (const i of items) console.log(`${i.folder}\t${i.path}\t${i.size}\t${new Date(i.trashed).toISOString()}`)
      if (!items.length) console.log('the trash is empty')
      return
    }
    const bytes = items.reduce((n, i) => n + i.size, 0)
    console.log(`delete ${items.length} files (${mb(bytes)}) for good? (yes/no)`)
    if ((await nextLine())?.trim() !== 'yes') return console.log('kept')
    const done = await sfs.emptyTrash()
    console.log(`deleted ${done.files} files (${mb(done.bytes)})`)
  },

  devices: async (sfs) => {
    for (const d of await sfs.devices()) {
      console.log(`${d.publicKey}\t${d.name}\t${d.online ? 'online' : 'offline'}${d.current ? '\t(this device)' : ''}`)
    }
  },

  pair: async (sfs) => {
    pass ??= await password('the one this device was made with')
    const { code, added } = await sfs.addDevice({ password: pass }).catch((err) => { pass = null; throw err })
    console.log(code)
    console.log('waiting for the new device to join (10 min)...')
    const joined = added.then((device) => console.log(device ? `added ${device.name}` : 'pairing code expired'))
    if (!inShell) await joined
  }
}

if (!inShell && !Object.hasOwn(commands, command)) {
  console.log(USAGE)
  process.exitCode = 1
} else {
  const [host, port] = node ? node.split(':') : []
  let sfs = null
  try {
    const fresh = !(await fs.promises.readdir(dir).catch(() => [])).length
    const makes = command === 'init' || command === 'join'
    if (fresh && !makes) throw Object.assign(new Error(`no device in ${dir} yet: swarmfs init, or swarmfs join <code>`), { code: 'NO_DEVICE' })
    if (fresh) pass = await password('to keep the recovery phrase', { twice: true })
    sfs = await SwarmFS.open(dir, {
      password: pass ?? undefined,
      deviceName: name,
      joinCode: command === 'join' ? rest[0] : undefined,
      minFree: process.env.SWARMFS_MIN_FREE ? Number(process.env.SWARMFS_MIN_FREE) : undefined,
      bootstrap: node ? [{ host, port: Number(port) }] : undefined
    })
    if (inShell) await shell(sfs)
    else await commands[command](sfs, ...rest)
  } catch (err) {
    fail(/** @type {Failure} */ (err))
    process.exitCode = 1
  } finally {
    if (sfs) await sfs.close()
    if (input) process.stdin.destroy() // else Bare waits on it
  }
}

// In a terminal, "> " starts the line typed on; piped (scripts, tests), a `>` line follows each
// command's output, since on Bare process.stdout.write never reaches a piped stdout.
function prompt () {
  if (terminal) process.stdout.write('> ')
  else console.log('>')
  waiting = true
}

// A line printed while the shell waits for a command: over the prompt, which is shown again after it.
/** @param {string} text */
function event (text) {
  if (!terminal || !waiting) return console.log(text)
  process.stdout.write(`\r\x1b[K${text}\n> `)
}

/** @param {SwarmFS} sfs */
async function shell (sfs) {
  const self = (await sfs.devices()).find((d) => d.current)
  console.log(`device ${sfs.device} (${self?.name || name}), online; "help" lists the commands`)
  sfs.on('sync', (e) => event(syncLine(e, sfs)))
  /** @param {Array<{ identity: string, name: string | null }>} people */
  const who = (people) => people.map((p) => p.name || p.identity.slice(0, 8)).join(', ')
  sfs.on('members', (e) => {
    if (e.joined.length) event(`joined    ${spaceName(sfs, e.space)}: ${who(e.joined)}`)
    if (e.left.length) event(`left      ${spaceName(sfs, e.space)}: ${who(e.left)}`)
  })
  await sfs.sync() // linked folders kept in sync while the shell runs
  process.once('SIGINT', () => push('quit'))
  for (;;) {
    prompt()
    const typed = await nextLine()
    if (typed === null) break // end of input
    const [cmd, ...words] = (typed.match(/"[^"]*"|\S+/g) || []).map((w) => w.replace(/^"(.*)"$/, '$1'))
    if (cmd === 'quit') break
    if (!cmd) continue
    if (!Object.hasOwn(commands, cmd) || cmd === 'init' || cmd === 'join') {
      console.log(cmd === 'help' ? USAGE : `${cmd}: not a shell command ("help" lists them; init and join are one-shot)`)
      continue
    }
    try {
      await commands[cmd](sfs, ...words)
    } catch (err) {
      fail(/** @type {Failure} */ (err))
    }
  }
}

/**
 * Typed in a terminal, it isn't shown (raw mode); `twice` catches a typo in a new one.
 * @param {string} why
 * @param {{ twice?: boolean }} [opts]
 * @returns {Promise<string>}
 */
async function password (why, { twice = false } = {}) {
  if (process.env.SWARMFS_PASSWORD) return process.env.SWARMFS_PASSWORD
  const tty = !!process.stdin.isTTY
  /** @param {string} prompt */
  const ask = async (prompt) => {
    console.log(prompt)
    if (tty) process.stdin.setRawMode(true)
    try {
      return await nextLine()
    } finally {
      if (tty) process.stdin.setRawMode(false)
    }
  }
  const typed = await ask(`password (${why}):`)
  if (!typed) throw Object.assign(new Error('a password is needed (or SWARMFS_PASSWORD)'), { code: 'NO_PASSWORD' })
  if (twice && tty && (await ask('again:')) !== typed) throw Object.assign(new Error('the two passwords differ'), { code: 'NO_PASSWORD' })
  return typed
}

// stdin, line by line, read only once asked for. Raw mode (a password) sends each key:
// Enter is \r, Backspace \x7f, Ctrl+C \x03 (then: nothing typed).
/** @returns {Promise<string | null>} null at the end of input */
function nextLine () {
  if (!input) {
    input = { lines: [], typed: '', cr: false, ended: false, wake: () => {} }
    process.stdin.on('data', (chunk) => {
      for (const c of String(chunk)) {
        if (c === '\n' && input.cr) { input.cr = false; continue } // the \n of \r\n
        input.cr = c === '\r'
        if (c === '\r' || c === '\n') push(input.typed)
        else if (c === '\x7f' || c === '\b') input.typed = input.typed.slice(0, -1)
        else if (c === '\x03') push('')
        else input.typed += c
      }
    })
    process.stdin.on('end', () => {
      if (input.typed) push(input.typed)
      input.ended = true
      input.wake()
    })
  }
  return new Promise(/** @param {(line: string | null) => void} resolve */ function next (resolve) {
    input.wake = () => {} // once per wait: a second line must not go to this one
    if (input.lines.length) return resolve(/** @type {string} */ (input.lines.shift()))
    if (input.ended) return resolve(null)
    input.wake = () => next(resolve)
  })
}

/** @param {string} line */
function push (line) {
  waiting = false
  input.lines.push(line)
  input.typed = ''
  input.wake()
}

/** @param {Failure} err */
function fail (err) {
  // shortcut: hypergraph's lock error has no code yet; match its message until it does.
  if (/could not be locked/.test(err.message)) {
    console.error(`IN_USE: ${dir} is in use by a swarmfs shell (or another swarmfs): type the command there, or quit it first`)
  } else {
    console.error(err.code ? `${err.code}: ${err.message}` : err)
  }
}

// A space by name or key; just joined, its name may arrive a moment after the open
// (one-shot: waits for it; the shell: ask again).
/**
 * @param {SwarmFS} sfs
 * @param {string} nameOrKey
 * @returns {Promise<Drive>}
 */
async function drive (sfs, nameOrKey) {
  const find = () => sfs.spaces().find((s) => s.key === nameOrKey || s.name === nameOrKey)
  if (!inShell) await until(sfs, 'spaces', find)
  const s = find()
  if (!s) throw Object.assign(new Error(`no space ${nameOrKey}`), { code: 'NOT_FOUND' })
  return sfs.space(s.key)
}

// An entry's id from what was typed: an id, the space's name or key (its top), or a path of
// names from the top ("Photos/2024/cat.jpg", / or \).
/**
 * @param {Drive} d
 * @param {string} [typed]
 * @returns {Promise<string | undefined>} undefined when nothing was typed
 */
async function entry (d, typed) {
  if (typed === undefined) return undefined
  if (typed === d.name || typed === d.key) return d.top
  try {
    if ((await d.space.get(typed)).record) return typed
  } catch {} // not an id: a path
  let id = d.top
  for (const part of typed.split(/[/\\]/).filter(Boolean)) {
    /** @type {Entry[]} */
    const found = []
    /** @type {Awaited<ReturnType<Drive['list']>>} */
    let page = { items: [], complete: true } // `complete` not read
    do {
      page = await d.list(id, { after: page.items.at(-1), timeout: inShell ? 0 : WAIT })
      found.push(...page.items.filter((e) => e.name === part))
    } while (page.items.length === 100)
    if (found.length !== 1) throw Object.assign(new Error(found.length ? `${typed}: more than one ${part}; use its id (ls)` : `no entry ${typed}`), { code: found.length ? 'AMBIGUOUS' : 'NOT_FOUND' })
    id = found[0].id
  }
  return id
}

// Holders show online only once connected: one-shot, wait for one of the person's other
// devices, if any. The shell is online all along: holders show as they are now.
/**
 * @param {SwarmFS} sfs
 * @param {Drive} d
 */
async function online (sfs, d) {
  if (!inShell && (await sfs.devices()).length > 1) await until(d.space, 'peers', () => d.space.peers().length > 0)
}

/**
 * @param {{ on (event: string, fn: () => void): unknown, off (event: string, fn: () => void): unknown }} emitter
 * @param {string} event
 * @param {() => unknown} check
 * @returns {Promise<void>}
 */
function until (emitter, event, check) {
  return new Promise((/** @type {() => void} */ resolve) => {
    const finish = () => {
      clearTimeout(timer)
      emitter.off(event, test)
      resolve()
    }
    const test = () => { if (check()) finish() }
    const timer = setTimeout(finish, WAIT)
    emitter.on(event, test)
    test()
  })
}

/**
 * @param {string[]} words
 * @param {string} name
 */
function flag (words, name) {
  const i = words.indexOf(name)
  return i === -1 ? undefined : words.splice(i, 2)[1]
}

/**
 * @param {Drive} d
 * @param {string} who
 */
async function member (d, who) {
  const found = (await d.members()).filter((m) => m.name === who || m.identity.startsWith(who))
  if (found.length === 1) return found[0]
  throw Object.assign(new Error(found.length ? `${who}: more than one member; use the start of a key` : `no member ${who}`), { code: found.length ? 'AMBIGUOUS' : 'NOT_FOUND' })
}

/**
 * @param {SwarmFS} sfs
 * @param {string} key
 */
function spaceName (sfs, key) {
  return sfs.spaces().find((s) => s.key === key)?.name || key
}

// One thing sync did, as a line: never tab-separated, unlike entries.
/**
 * @param {SyncEvent} e
 * @param {SwarmFS} sfs
 */
function syncLine (e, sfs) {
  const word = e.action.padEnd(9)
  if (e.action === 'paused' && e.reason === 'missing') return `${word} ${e.path} (not found: unplugged?)`
  if (e.action === 'paused' && e.reason === 'removed') return `${word} ${e.path} (removed from ${spaceName(sfs, /** @type {string} */ (e.space))})` // a linked folder's event: its space
  if (e.action === 'paused' && e.reason === 'in-bin') return `${word} ${e.path} (in the bin)`
  if (e.action === 'paused') return `${word} ${e.path}: ${e.count} files deleted at once; "confirm ${e.path}" removes them everywhere, or restore them`
  if (e.action === 'low-space') return `${word} ${e.path}: ${gb(/** @type {number} */ (e.free))} free, floor ${gb(/** @type {number} */ (e.floor))}; fetching stopped` // low-space: both set
  if (e.action === 'blocked') return `${word} ${e.path} (a folder rule on ${spaceName(sfs, /** @type {string} */ (e.space))}: ${e.folder === e.space ? 'the space' : e.folder} limits writing there; it stays on this device)`
  if (e.action === 'skipped') return `${word} ${e.path} (name not valid on this disk)`
  if (e.action === 'error') return `${word} ${e.path || ''}: ${e.reason}`
  return e.to ? `${word} ${e.path} -> ${e.to}` : `${word} ${e.path}`
}

// declarations, not consts: the shell runs (top-level await) before the end of this file is reached
/** @param {number} n */
function gb (n) { return `${(n / 1e9).toFixed(1)} GB` }
/** @param {number} n */
function mb (n) { return `${(n / 1e6).toFixed(1)} MB` }

/** @param {Entry} e */
function line (e) {
  const holders = e.holders.map((h) => `${h.name} (${h.online ? 'online' : 'offline'})`).join(', ')
  return e.kind === 'folder' ? `${e.id}\tfolder\t${e.name}` : `${e.id}\tfile\t${e.name}\t${e.size}\t${holders}`
}
