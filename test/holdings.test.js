import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { person, invited, eventually, writeTree, tmpDir, codeOf } from './helpers.js'

test('off by default: Bob sees only "not here" and still fetches; on: "Alice, online"; off again: gone', { timeout: 120000 }, async (t) => {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Family')
  const bd = await invited(t, drive, bob)
  const disk = writeTree(tmpDir(t, 'disk'), { 'film.mp4': 'film' })
  const film = await drive.add(path.join(disk, 'film.mp4'))
  const other = await alice.createSpace('Other')
  await other.add(path.join(writeTree(tmpDir(t, 'disk2'), { 'x.txt': 'x' }), 'x.txt'))

  const seen = await eventually(() => bd.get(film.id).catch(() => null), 20000)
  t.alike(seen.holders, [], 'off: no holder shown to Bob')
  t.is((await drive.space.query('has').latest(10)).items.length, 0, 'no `has` record at all')
  const out = path.join(tmpDir(t, 'out'), 'film.mp4')
  t.ok(await eventually(() => bd.fetch(film.id, out).catch(() => null), 20000), 'fetched anyway while Alice is online')
  t.is(fs.readFileSync(out, 'utf8'), 'film')

  await drive.showHoldings(true)
  const shown = await eventually(async () => (await bd.get(film.id)).holders.find((h) => h.name === 'Alice'), 20000)
  t.ok(shown, 'on: Alice shown as a holder')
  t.ok(shown && shown.online && shown.path === null, 'online, never a path')
  t.is((await other.space.query('has').latest(10)).items.length, 0, 'her other space unaffected')

  await drive.showHoldings(false)
  t.ok(await eventually(async () => !(await bd.get(film.id)).holders.some((h) => h.name === 'Alice'), 20000), 'off again: gone')
})

test('add with a name: the entry has that name, the file on disk keeps its own and is served in place', async (t) => {
  const alice = await person(t, 'alice')
  const drive = await alice.createSpace('Named')
  const disk = writeTree(tmpDir(t, 'disk'), { 'film.mp4': 'film' })
  const file = path.join(disk, 'film.mp4')
  const entry = await drive.add(file, { name: 'film 2.mp4' })
  t.is(entry.name, 'film 2.mp4')
  t.is((await drive.get(entry.id)).holders.find((h) => h.path)?.path, file, 'held where it lies')
  t.alike(fs.readdirSync(disk), ['film.mp4'], 'nothing written beside it')
  await t.exception(drive.add(file, { name: 'a/b' }), /not a valid name/)
  await t.exception(drive.add(disk, { name: 'x' }), /name is for a file/)
})

test('add with a signal: stopped before it starts, or in the middle of a big file, nothing is added', async (t) => {
  const alice = await person(t, 'alice')
  const drive = await alice.createSpace('Cancelled')
  const disk = writeTree(tmpDir(t, 'disk'), { 'small.txt': 'small' })
  t.is(await codeOf(drive.add(path.join(disk, 'small.txt'), { signal: { aborted: true } })), 'CANCELLED', 'already stopped')

  const big = path.join(disk, 'big.bin')
  const fd = fs.openSync(big, 'w')
  const chunk = Buffer.alloc(1024 * 1024, 5)
  for (let i = 0; i < 100; i++) fs.writeSync(fd, chunk) // two batches of 64 MiB
  fs.closeSync(fd)
  let looks = 0
  const later = { get aborted () { return ++looks > 3 } }
  t.is(await codeOf(drive.add(big, { signal: later })), 'CANCELLED', 'in the middle of the file')
  t.alike((await drive.list(drive.top)).items.map((e) => e.name), [], 'no entry for what was not hashed')
  t.is((await drive.add(big, { signal: { aborted: false } })).name, 'big.bin', 'and the same file adds when it is not stopped')
})
