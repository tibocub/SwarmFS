import test from 'brittle'
import path from 'path'
import { person, pair, tmpDir, writeTree, eventually, codeOf } from './helpers.js'

test('star: a mark of the person, on every device of theirs, newest first; unstar; gone entries and spaces left out', async (t) => {
  const { pc, phone } = await pair(t)
  const drive = await pc.createSpace('Mine')
  const disk = writeTree(tmpDir(t, 'disk'), { 'a.txt': 'aaa', 'b.txt': 'bbb' })
  const a = await drive.add(path.join(disk, 'a.txt'))
  const b = await drive.add(path.join(disk, 'b.txt'))

  t.alike(await pc.starred(), [], 'none at first')
  await pc.star(drive.key, a.id)
  await pc.star(drive.key, a.id) // twice: still one
  await pc.star(drive.key, b.id)
  t.alike((await pc.starred()).map((s) => s.entry.name), ['b.txt', 'a.txt'], 'newest mark first, once each')
  t.is(await codeOf(pc.star(drive.key, 'nope')), 'NOT_FOUND')

  const there = await eventually(async () => { const s = await phone.starred().catch(() => []); return s.length === 2 && s }, 30000)
  t.ok(there, 'the phone shows them too: the mark is the person\'s, not the device\'s')

  await phone.star(drive.key, a.id, false)
  t.ok(await eventually(async () => (await pc.starred()).map((s) => s.entry.name).join() === 'b.txt', 30000), 'unstarred from the other device')

  await drive.remove(b.id)
  t.alike(await pc.starred(), [], 'a removed entry is not listed')
})

test('a star is private to the person: another member of the space never sees it', async (t) => {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Shared')
  const code = await drive.invite()
  const bd = await bob.join(code)
  const disk = writeTree(tmpDir(t, 'disk'), { 'a.txt': 'aaa' })
  const a = await drive.add(path.join(disk, 'a.txt'))
  await eventually(async () => bd.get(a.id).catch(() => null), 30000)
  await alice.star(drive.key, a.id)
  t.is((await bob.starred()).length, 0)
  t.is((await alice.starred()).length, 1)
})
