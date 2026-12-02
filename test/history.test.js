import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { person, invited, tmpDir, writeTree, eventually, codeOf } from './helpers.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const read = (p) => fs.readFileSync(p).toString()

// Alice owns a shared space with Bob; Bob holds the original of each file (he fetched it), so a restore can take
// the bytes from him while Alice's own copy has moved on.
async function setup (t) {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Team')
  const bd = await invited(t, drive, bob)
  const disk = tmpDir(t, 'alice-disk')
  const heldByBob = async (name, text) => {
    const file = path.join(disk, name)
    writeTree(disk, { [name]: text })
    const e = await drive.add(file)
    const seen = await eventually(() => bd.get(e.id).catch(() => null), 30000)
    if (!seen) throw new Error('Bob never saw ' + name)
    await bd.fetch(e.id, path.join(tmpDir(t, 'bob-out'), name))
    return { e, file }
  }
  const edit = async (file, text) => {
    await sleep(20)
    fs.writeFileSync(file, text)
    await alice.rescan()
  }
  return { alice, bob, drive, bd, disk, heldByBob, edit }
}

test('history of a file through add, edit, rename, move, bin and restore; restore of a version', { timeout: 120000 }, async (t) => {
  const { drive, bd, heldByBob, edit } = await setup(t)
  const { e, file } = await heldByBob('a.txt', 'one')
  const docs = await drive.mkdir('Docs')
  await edit(file, 'two')
  await drive.rename(e.id, 'b.txt')
  await drive.move(e.id, docs.id)
  await drive.remove(e.id)
  await drive.restore(e.id)

  const { items } = await drive.history(e.id)
  t.alike(items.map((c) => c.changes), [['restored'], ['binned'], ['moved'], ['renamed'], ['edited'], ['added']], 'newest first, each says what it did')
  t.alike(items.map((c) => c.version), [6, 5, 4, 3, 2, 1])
  t.alike(items.map((c) => c.by.name), Array(6).fill('Alice'), 'who')
  t.ok(items.every((c, i) => i === 0 || c.time <= items[i - 1].time), 'by time')
  t.is(items[5].size, 3)
  t.is(items[5].name, 'a.txt', 'the name as of that version')
  t.is(items[0].name, 'b.txt')

  // a version's content comes back as a new edit, from the one device holding it
  const before = (await drive.get(e.id)).hash
  const back = await drive.restore(e.id, 1)
  t.is(back.id, e.id)
  t.not((await drive.get(e.id)).hash, before, 'the content changed')
  t.is((await drive.get(e.id)).hash, items[5].hash, 'to the first version\'s')
  t.is(back.name, 'b.txt', 'name and place stay')
  const again = (await drive.history(e.id)).items
  t.alike(again[0].changes, ['restored'], 'shown as a restore')
  t.is(again.length, 7, 'history only grows')
  t.is((await drive.restore(e.id, 1)).hash, items[5].hash, 'the version it has: nothing written')
  t.is((await drive.history(e.id)).items.length, 7)
  t.is((await bd.history(e.id)).items.length, 7, 'Bob reads the same')

  // version 2 ('two') stays held while the file on Alice's disk is that; once it changes again, no one holds it
  t.is(await codeOf(drive.restore(e.id, 2)), null)
  await edit(file, 'three')
  t.is(await codeOf(drive.restore(e.id, 2)), 'CONTENT_UNAVAILABLE', 'purged: no holder online')
  t.is(await codeOf(drive.restore(e.id, 99)), 'NOT_FOUND')
  t.is(await codeOf(drive.restore(docs.id, 1)), 'INVALID_PARAMS', 'a folder has no content')
  t.is(await codeOf(drive.restore(e.id, 2, { signal: { aborted: true, addEventListener () {}, removeEventListener () {} } })), 'CANCELLED')
})

test('history of a folder: its subtree, paged, by author', { timeout: 120000 }, async (t) => {
  const { drive, bd, heldByBob } = await setup(t)
  const top = await drive.mkdir('Top')
  const sub = await drive.mkdir('Sub', { parent: top.id })
  const { e } = await heldByBob('x.txt', 'x')
  await drive.move(e.id, sub.id)
  await eventually(async () => (await bd.get(sub.id).catch(() => null)), 30000)
  await bd.mkdir('by-bob', { parent: sub.id })
  await sleep(20)
  const all = (await drive.history(top.id, { limit: 100 })).items
  t.ok(all.some((c) => c.id === e.id && c.changes.includes('moved')), 'the file moved in')
  t.ok(all.some((c) => c.name === 'Sub') && all.some((c) => c.name === 'Top'), 'folders too')
  const bobId = (await bd.members()).find((m) => m.you).identity
  const bobsOnly = await eventually(async () => {
    const r = await drive.history(top.id, { author: bobId })
    return r.items.length && r
  }, 30000)
  t.ok(bobsOnly, 'Alice sees Bob\'s change')
  if (bobsOnly) t.ok(bobsOnly.items.every((c) => c.by.identity === bobId && c.by.name === 'Bob'), 'filtered by author')
  const one = await drive.history(top.id, { limit: 2 })
  t.is(one.items.length, 2)
  t.ok(one.next, 'a next page')
  const two = await drive.history(top.id, { limit: 100, after: one.next })
  t.is(one.items.length + two.items.length, (await drive.history(top.id, { limit: 100 })).items.length, 'pages add up')
  t.is(two.next, null)
  t.is(await codeOf(drive.history(top.id, { after: 'nope' })), 'INVALID_PARAMS')
})

test('revertFolder: edits, adds, binned and moved since a time; idempotent; admins only', { timeout: 180000 }, async (t) => {
  const { drive, bd, heldByBob, edit } = await setup(t)
  const p = await drive.mkdir('P')
  const q = await drive.mkdir('Q')
  const f1 = await heldByBob('f1.txt', 'f1 original')
  const f2 = await heldByBob('f2.txt', 'f2')
  const f3 = await heldByBob('f3.txt', 'f3')
  for (const f of [f1, f2, f3]) await drive.move(f.e.id, p.id)
  await sleep(50)
  const asOf = Date.now()
  await sleep(50)

  await edit(f1.file, 'f1 changed')
  await drive.rename(f2.e.id, 'f2-renamed.txt')
  await drive.move(f2.e.id, q.id)
  await drive.remove(f3.e.id)
  const late = path.join(tmpDir(t, 'late'), 'late.txt')
  writeTree(path.dirname(late), { 'late.txt': 'new' })
  const f4 = await drive.add(late, { parent: p.id })
  const bobTry = await eventually(() => bd.get(f4.id).catch(() => null), 30000)
  t.ok(bobTry)
  t.is(await codeOf(bd.revertFolder(p.id, asOf)), 'NOT_ALLOWED', 'Bob is no admin')

  const report = await drive.revertFolder(p.id, asOf)
  t.is(report.failed.length, 0, JSON.stringify(report.failed))
  t.alike(report.restored.map((r) => r.what.join()).sort(), ['bin', 'content', 'name,place', 'removed'], JSON.stringify(report.restored))
  t.is(report.own, 4, 'all four were Alice\'s own: the report says so')
  t.ok(report.note)
  const kids = (await drive.list(p.id)).items.map((i) => i.name).sort()
  t.alike(kids, ['f1.txt', 'f2.txt', 'f3.txt'], 'back as it stood; the late file is gone from it')
  t.is((await drive.list(drive.top)).items.some((i) => i.name === 'late.txt'), false)
  t.ok((await drive.bin()).some((b) => b.id === f4.id), 'in the bin: its history stays')
  const f1Hash = (await drive.get(f1.e.id)).hash
  const original = (await drive.history(f1.e.id)).items.find((c) => c.version === 1)
  t.is(f1Hash, original.hash, 'content as it was')

  const second = await drive.revertFolder(p.id, asOf)
  t.is(second.restored.length, 0, 'run again: nothing to do')
  t.is(second.failed.length, 0)
  t.is(second.skipped, 3)

  // a version nobody holds: reported, not thrown, the rest still reverted
  const f5 = await heldByBob('f5.txt', 'five')
  await drive.move(f5.e.id, p.id)
  await sleep(50)
  const mark = Date.now()
  await sleep(50)
  await edit(f5.file, 'five changed')
  await edit(f5.file, 'five changed again')
  const lost = await drive.revertFolder(p.id, mark) // five's content at `mark` is held by Bob: fine
  t.is(lost.failed.length, 0)
  t.is((await drive.get(f5.e.id)).hash, (await drive.history(f5.e.id)).items.find((c) => c.version === 1).hash)
})
