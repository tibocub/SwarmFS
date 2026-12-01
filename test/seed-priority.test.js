import test from 'brittle'
import path from 'path'
import { person, invited, tmpDir, writeTree, eventually, codeOf } from './helpers.js'

test('priority: the closest hint wins, normal by default, members see it and write it', { timeout: 90000 }, async (t) => {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Family')
  const bd = await invited(t, drive, bob)
  const disk = writeTree(tmpDir(t, 'disk'), { 'docs/a.txt': 'aaaa', 'docs/b.txt': 'bbbb', 'c.txt': 'cccc' })
  const docs = await drive.add(path.join(disk, 'docs'))
  const [a, b] = (await drive.list(docs.id)).items
  const c = await drive.add(path.join(disk, 'c.txt'))
  const level = (id) => alice.seed.priorityOf(drive.key, id)

  t.is(await level(a.id), 'normal', 'normal by default')
  await alice.seed.setPriority(drive.key, docs.id, 'critical')
  t.is(await level(a.id), 'critical', 'a folder: what is under it')
  t.is(await level(c.id), 'normal', 'what is not')
  await alice.seed.setPriority(drive.key, b.id, 'low')
  t.is(await level(b.id), 'low', 'the file itself beats its folder')
  t.is(await level(a.id), 'critical')
  await alice.seed.setPriority(drive.key, drive.key, 'low')
  t.is(await level(c.id), 'low', 'the space itself')
  t.is(await level(docs.id), 'critical', 'a nearer one still wins')
  await alice.seed.setPriority(drive.key, docs.id, 'normal')
  t.is(await level(a.id), 'normal', 'set again: the latest wins')
  t.is((await drive.space.query('priority').where({ target: docs.id }).latest(10)).items.length, 1, 'one record kept per author and target')

  t.ok(await eventually(async () => (await bob.seed.priorityOf(drive.key, c.id).catch(() => null)) === 'low', 15000), 'Bob (an editor) sees the hint')
  await bob.seed.setPriority(bd.key, c.id, 'critical')
  t.ok(await eventually(async () => (await alice.seed.priorityOf(drive.key, c.id)) === 'critical', 15000), 'and writes one Alice sees')

  t.is(await codeOf(alice.seed.setPriority(drive.key, c.id, 'urgent')), 'INVALID_PARAMS')
  t.is(await codeOf(alice.seed.setPriority(drive.key, 'nope', 'low')), 'NOT_FOUND')
  t.is(await codeOf(alice.seed.setPriority('nope', 'x', 'low')), 'NOT_FOUND')
})
