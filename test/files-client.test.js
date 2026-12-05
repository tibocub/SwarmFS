import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { device, sharedPair, eventually, writeTree, tmpDir, filesOnPC, syncEvents, bytes, codeOf, linkedPair } from './helpers.js'

// Bare has no AbortController: fetch only needs `aborted` and add/removeEventListener from a signal.
function controller () {
  if (globalThis.AbortController) return new AbortController()
  const signal = { aborted: false, fns: new Set(), addEventListener (_, fn) { this.fns.add(fn) }, removeEventListener (_, fn) { this.fns.delete(fn) } }
  return { signal, abort () { signal.aborted = true; for (const fn of signal.fns) fn() } }
}

test('an entry carries the content mtime and who last changed it', async (t) => {
  const sfs = await device(t)
  await sfs.setName('Ann')
  const disk = writeTree(tmpDir(t, 'disk'), { 'a.txt': 'aaa', 'dir/b.txt': 'bbb' })
  const when = new Date('2020-05-06T07:08:09.500Z') // half a second is exact as a double: .123 reaches the disk as 122.9999 ms on a file system with nanoseconds
  fs.utimesSync(path.join(disk, 'a.txt'), when, when)
  const drive = await sfs.createSpace('mine')
  const a = await drive.add(path.join(disk, 'a.txt'))
  t.is(a.mtime, when.getTime(), 'the file\'s own modified time, in ms')
  t.alike(a.by, { identity: sfs.hg.identity.publicKey, name: 'Ann' })
  const dir = await drive.add(path.join(disk, 'dir'))
  t.is(dir.mtime, null, 'a folder has none')
  t.is((await drive.list(dir.id)).items[0].mtime > 0, true, 'list carries it')
  t.is((await drive.get(a.id)).mtime, when.getTime(), 'get too')
  t.alike((await drive.get(a.id)).by, a.by)
})

test('by follows the last writer; the bin entry says the same', async (t) => {
  const { alice, bob, drive, bd, docs } = await sharedPair(t, { 'docs/a.txt': 'aaa' })
  const [a] = (await drive.list(docs.id)).items
  t.is(a.by.name, 'Alice')
  await bd.rename(a.id, 'b.txt')
  t.ok(await eventually(async () => (await drive.get(a.id)).by?.name === 'Bob'), 'Alice sees Bob changed it')
  t.is((await drive.get(a.id)).mtime, a.mtime, 'the content did not change')
  await bd.remove(a.id)
  const binned = await eventually(async () => (await drive.bin())[0])
  t.is(binned.by.name, 'Bob')
  t.ok(alice && bob)
})

test('a fetch reports bytes done, rate-bounded, then fetched', async (t) => {
  const size = 32 * 1024 * 1024
  const { phone, pd, byName, out } = await filesOnPC(t, { 'big.bin': bytes(size, 7) }, { fetchTimeout: 5000 })
  const { id } = byName['big.bin']
  const events = syncEvents(phone)
  const target = path.join(out, 'big.bin')
  const started = Date.now()
  await pd.fetch(id, target)
  const took = Date.now() - started
  const mine = events.filter((e) => e.id === id)
  const fetching = mine.filter((e) => e.action === 'fetching')
  t.alike(fetching[0], { space: pd.key, action: 'fetching', id, path: target, done: 0, size }, 'said at the start')
  t.ok(fetching.every((e, i) => i === 0 || e.done >= fetching[i - 1].done) && fetching.every((e) => e.done <= size), 'never backwards, never past the size')
  t.ok(fetching.length <= took / 250 + 2, `${fetching.length} events in ${took} ms: not per block`)
  t.alike(mine.at(-1), { space: pd.key, action: 'fetched', id, path: target }, 'ends with fetched')
})

test('cancel: the promise says CANCELLED, no .part is left, cancelled is emitted; a later fetch works', async (t) => {
  const { phone, pd, byName, out } = await filesOnPC(t, { 'big.bin': bytes(64 * 1024 * 1024, 7) }, { fetchTimeout: 5000 })
  const { id } = byName['big.bin']
  const events = syncEvents(phone)
  const target = path.join(out, 'big.bin')
  const ctl = controller()
  const result = codeOf(pd.fetch(id, target, { signal: ctl.signal }))
  await events.wait((e) => e.action === 'fetching' && e.done > 0)
  ctl.abort()
  t.is(await result, 'CANCELLED')
  t.absent(fs.existsSync(target + '.part'), 'no .part')
  t.absent(fs.existsSync(target), 'no file')
  t.ok(events.find((e) => e.action === 'cancelled' && e.id === id && e.path === target), 'cancelled')
  t.absent(events.find((e) => e.action === 'error'), 'not an error')
  t.is(await codeOf(pd.fetch(id, target, { signal: ctl.signal })), 'CANCELLED', 'an aborted signal fails at once')
  t.absent(fs.existsSync(target + '.part'))
  t.alike((await pd.fetch(id, target)).bytes, 64 * 1024 * 1024, 'fetched again from the start')
})

test('a linked folder fetch reports too', async (t) => {
  const size = 16 * 1024 * 1024
  const { laptop, laptopDocs, laptopEvents } = await linkedPair(t, { 'docs/big.bin': bytes(size, 3) })
  const target = path.join(laptopDocs, 'big.bin')
  const fetched = await laptopEvents.wait((e) => e.action === 'fetched' && e.path === target, 60000)
  t.ok(fetched?.id, 'fetched names the entry')
  const fetching = laptopEvents.filter((e) => e.action === 'fetching' && e.id === fetched.id)
  t.alike(fetching[0], { space: fetched.space, action: 'fetching', id: fetched.id, path: target, done: 0, size })
  t.ok(laptop)
})

test('mkdir: an empty folder; EXISTS, INVALID_NAME, NOT_FOUND as for add and rename', async (t) => {
  const sfs = await device(t)
  const drive = await sfs.createSpace('mine')
  const a = await drive.mkdir('Photos')
  t.alike([a.kind, a.name, a.parent, a.size, a.hash, a.mtime], ['folder', 'Photos', drive.top, null, null, null])
  t.is(a.by.identity, sfs.hg.identity.publicKey)
  const b = await drive.mkdir('2024', { parent: a.id })
  t.alike((await drive.list(a.id)).items.map((e) => e.id), [b.id], 'inside it')
  t.is(await codeOf(drive.mkdir('Photos')), 'EXISTS')
  t.is(await codeOf(drive.mkdir('a/b')), 'INVALID_NAME')
  t.is(await codeOf(drive.mkdir('')), 'INVALID_NAME')
  t.is(await codeOf(drive.mkdir('x', { parent: 'nope' })), 'NOT_FOUND')
  t.is((await drive.list()).items.length, 1, 'nothing made by the failures')
})

test('mkdir in a linked folder makes the directory on disk, once; an empty directory made on disk becomes a folder', async (t) => {
  const sfs = await device(t, 'dev', { minFree: 0 })
  const disk = writeTree(tmpDir(t, 'disk'), { 'docs/a.txt': 'aaa' })
  const drive = await sfs.createSpace('mine')
  const docs = await drive.add(path.join(disk, 'docs'))
  const events = syncEvents(sfs)
  await sfs.sync()

  const sub = await drive.mkdir('New', { parent: docs.id })
  t.ok(fs.statSync(path.join(disk, 'docs', 'New')).isDirectory(), 'on disk')
  const deep = await drive.mkdir('Deeper', { parent: sub.id })
  t.ok(fs.statSync(path.join(disk, 'docs', 'New', 'Deeper')).isDirectory(), 'and under it')
  t.is(await codeOf(drive.mkdir('New', { parent: docs.id })), 'EXISTS', 'its record is there')
  fs.mkdirSync(path.join(disk, 'docs', 'ondisk'))
  t.is(await codeOf(drive.mkdir('ondisk', { parent: docs.id })), 'EXISTS', 'so is its directory')

  fs.mkdirSync(path.join(disk, 'docs', 'Empty', 'Inner'), { recursive: true })
  const names = async (id) => (await drive.list(id)).items.map((e) => e.name)
  t.ok(await eventually(async () => (await names(docs.id)).includes('Empty') && (await names(docs.id)).includes('ondisk'), 15000), 'empty directories on disk become folders')
  t.is((await names(docs.id)).filter((n) => n === 'New').length, 1, 'no second New')
  t.is((await names(sub.id)).join(), 'Deeper', 'nor a second Deeper')
  t.ok(deep && events)
})
