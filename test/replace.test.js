import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { person, invited, eventually, writeTree, tmpDir, codeOf } from './helpers.js'

test('replace: the entry takes the content of a file, its history keeps the old, and this device holds it there', async (t) => {
  const alice = await person(t, 'alice')
  const drive = await alice.createSpace('Docs')
  const disk = writeTree(tmpDir(t, 'disk'), { 'note.txt': 'first' })
  const entry = await drive.add(path.join(disk, 'note.txt'))

  const edited = path.join(tmpDir(t, 'edited'), 'note.txt')
  fs.writeFileSync(edited, 'second version')
  const after = await drive.replace(entry.id, edited, { base: entry.hash })
  t.alike([after.id, after.name, after.size, after.hash === entry.hash], [entry.id, 'note.txt', 14, false], 'the same entry, new content')
  const got = await drive.get(entry.id)
  t.is(got.holders.find((h) => h.path)?.path, edited, 'held where it was made, and only there')
  t.is(got.holders.filter((h) => h.path).length, 1)
  t.ok((await drive.history(entry.id)).items.length >= 2, 'the history has both versions')
  t.is(fs.readFileSync(path.join(disk, 'note.txt'), 'utf8'), 'first', 'the original file is not touched')

  // the same content again: nothing to record
  const again = await drive.replace(entry.id, edited, { base: after.hash })
  t.is(again.hash, after.hash)
  t.is(await codeOf(drive.replace(entry.id, path.join(disk, 'nope.txt'))), 'NOT_FOUND', 'no such file')
  t.is(await codeOf(drive.replace('nothing', edited)), 'NOT_FOUND', 'no such entry')
})

test('replace: another edit since the version it started from is a conflict, and changes nothing', async (t) => {
  const alice = await person(t, 'alice')
  const drive = await alice.createSpace('Docs')
  const disk = writeTree(tmpDir(t, 'disk'), { 'note.txt': 'first' })
  const entry = await drive.add(path.join(disk, 'note.txt'))
  const out = tmpDir(t, 'out')
  const mine = path.join(out, 'mine.txt')
  const theirs = path.join(out, 'theirs.txt')
  fs.writeFileSync(theirs, 'their edit')
  fs.writeFileSync(mine, 'my edit')

  await drive.replace(entry.id, theirs, { base: entry.hash }) // they got there first
  t.is(await codeOf(drive.replace(entry.id, mine, { base: entry.hash })), 'CONFLICT', 'mine started from the old version')
  t.is((await drive.get(entry.id)).size, 'their edit'.length, 'nothing changed')
  const forced = await drive.replace(entry.id, mine) // no base: the caller chose to overwrite; the history keeps theirs
  t.is(forced.size, 'my edit'.length)
  t.ok((await drive.history(entry.id)).items.length >= 3)
})

test('replace: another member sees the new content, and can fetch it', async (t) => {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Shared')
  const bd = await invited(t, drive, bob)
  const disk = writeTree(tmpDir(t, 'disk'), { 'note.txt': 'first' })
  const entry = await drive.add(path.join(disk, 'note.txt'))
  const edited = path.join(tmpDir(t, 'edited'), 'note.txt')
  fs.writeFileSync(edited, 'second, for everyone')
  const after = await drive.replace(entry.id, edited, { base: entry.hash })
  const seen = await eventually(async () => { const e = await bd.get(entry.id).catch(() => null); return e && e.hash === after.hash && e }, 30000)
  t.ok(seen, 'bob sees the new version')
  const out = path.join(tmpDir(t, 'bob-out'), 'note.txt')
  t.ok(await eventually(() => bd.fetch(entry.id, out).catch(() => null), 30000), 'and fetches it')
  t.is(fs.readFileSync(out, 'utf8'), 'second, for everyone')
})

test('replace: with holdings shown, the others see this device hold the new content at once', async (t) => {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Shown')
  const bd = await invited(t, drive, bob)
  await drive.showHoldings(true)
  const disk = writeTree(tmpDir(t, 'disk'), { 'note.txt': 'first' })
  const entry = await drive.add(path.join(disk, 'note.txt'))
  const edited = path.join(tmpDir(t, 'edited'), 'note.txt')
  fs.writeFileSync(edited, 'second, for everyone')
  const after = await drive.replace(entry.id, edited, { base: entry.hash })
  const seen = await eventually(async () => { const e = await bd.get(entry.id).catch(() => null); return e && e.hash === after.hash && e.holders.some((h) => h.name === 'Alice' && h.online) }, 30000)
  t.ok(seen, 'Alice is a holder of the new version, not "unavailable" until she opens it again')
})
