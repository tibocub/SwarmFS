import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { device, sharedPair, eventually, writeTree, tmpDir, filesOnPC, syncEvents, bytes, codeOf, linkedPair } from './helpers.js'

test('an entry carries the content mtime and who last changed it', async (t) => {
  const sfs = await device(t)
  await sfs.setName('Ann')
  const disk = writeTree(tmpDir(t, 'disk'), { 'a.txt': 'aaa', 'dir/b.txt': 'bbb' })
  const when = new Date('2020-05-06T07:08:09.123Z')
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
  const ctl = new AbortController()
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
