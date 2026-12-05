import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { device, filesOnPC, bytes, tmpDir, eventually } from './helpers.js'
import { Journal } from '../lib/unflushed.js'

test('the journal: roots added together share a flush, and a torn last line is not a root', async (t) => {
  const file = path.join(tmpDir(t, 'journal'), 'unflushed')
  const journal = new Journal(file)
  t.teardown(() => journal.close())
  let writes = 0
  const write = journal._write.bind(journal)
  journal._write = (batch) => { writes++; return write(batch) }

  const roots = Array.from({ length: 10 }, (_, i) => String(i).repeat(64).slice(0, 64))
  await Promise.all(roots.map((r) => journal.add(r)))
  t.ok(writes <= 2, `${writes} flushes for 10 roots`)
  t.alike([...await journal.roots()].sort(), roots.sort())

  fs.appendFileSync(file, 'abc') // a crash in the middle of a line
  t.is((await journal.roots()).size, 10)
  await journal.clear()
  t.is((await journal.roots()).size, 0, 'cleared')
})

test('prepareFetch lists many roots in one flush, and a fetch of one of them waits for nothing more', async (t) => {
  const { phone, pd, byName, out } = await filesOnPC(t, { 'a.bin': bytes(50000, 1), 'b.bin': bytes(40000, 2) }, { fetchTimeout: 5000 })
  let writes = 0
  const write = phone._unflushed._write.bind(phone._unflushed)
  phone._unflushed._write = (batch) => { writes++; return write(batch) }
  await phone.prepareFetch([byName['a.bin'].hash, byName['b.bin'].hash])
  t.is(writes, 1, 'one flush for both')
  await pd.fetch(byName['a.bin'].id, path.join(out, 'a.bin'))
  await pd.fetch(byName['b.bin'].id, path.join(out, 'b.bin'))
  t.is(writes, 1, 'the fetches added nothing')
  t.is((await phone._unflushed.roots()).size, 2)
})

test('after a crash a fetched file the crash damaged is taken away and fetched again; an edited one is left', async (t) => {
  const { phone, pd, byName, out } = await filesOnPC(t, { 'a.bin': bytes(50000, 1), 'b.txt': 'bee', 'c.bin': bytes(30000, 3) }, { fetchTimeout: 5000 })
  const at = (n) => path.join(out, n)
  for (const n of ['a.bin', 'b.txt', 'c.bin']) await pd.fetch(byName[n].id, at(n))
  t.is((await phone._unflushed.roots()).size, 3, 'each fetch journaled its root before it was renamed into place')

  const dir = phone.dir
  await phone.close()

  // what a power cut leaves: the right size and time, the wrong bytes (a.bin); an edit made later is just an edit (b.txt)
  const before = fs.statSync(at('a.bin'))
  fs.writeFileSync(at('a.bin'), Buffer.alloc(before.size))
  fs.utimesSync(at('a.bin'), before.atime, before.mtime)
  const later = new Date(Date.now() + 5000)
  fs.writeFileSync(at('b.txt'), 'edited by the person')
  fs.utimesSync(at('b.txt'), later, later)

  const again = await device(t, 'phone', { dir, fetchTimeout: 5000 })
  t.alike(again.recovered.map((r) => path.basename(r.path)), ['a.bin'], 'only the damaged file')
  t.absent(fs.existsSync(at('a.bin')), 'taken away')
  t.ok(fs.existsSync(at('a.bin.damaged')), 'put aside, not deleted')
  t.is(fs.readFileSync(at('b.txt'), 'utf8'), 'edited by the person', 'an edit is left alone')
  t.alike(fs.readFileSync(at('c.bin')), bytes(30000, 3), 'an intact file stays')
  t.is((await again._unflushed.roots()).size, 0, 'checked: the journal starts over')

  const space = await eventually(() => again.space(pd.key))
  const entry = await eventually(async () => (await space.get(byName['a.bin'].id).catch(() => null)))
  t.ok(entry && !entry.holders.some((h) => h.device === again.device && h.path), 'no longer held here')
  t.alike((await space.fetch(byName['a.bin'].id, at('a.bin'))).bytes, 50000, 'fetched again')
  t.alike(fs.readFileSync(at('a.bin')), bytes(50000, 1), 'the right bytes')
})
