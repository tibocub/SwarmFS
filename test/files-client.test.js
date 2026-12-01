import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { device, sharedPair, eventually, writeTree, tmpDir } from './helpers.js'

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
