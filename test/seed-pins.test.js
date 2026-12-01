import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { filesOnPC, eventually, writeTree, tmpDir, bytes } from './helpers.js'

const kept = (sfs, root) => path.join(sfs.dir, 'app-storage', 'kept', root)

test('pins: a file is fetched into kept/, a folder pins what is under it now and later, unpin hands it to the cache', { timeout: 120000 }, async (t) => {
  const { pc, phone, drive, pd, disk, byName } = await filesOnPC(t, { 'a.bin': bytes(50000, 1), 'b.bin': bytes(50000, 2) }, { appStorageMax: 10 })
  const a = byName['a.bin']
  t.absent(fs.existsSync(kept(phone, a.hash)), 'nothing fetched unasked')
  await phone.seed.pin(pd.key, a.id)
  t.ok(await eventually(() => fs.existsSync(kept(phone, a.hash)), 40000), 'pinned: fetched into kept/')
  t.alike(fs.readFileSync(kept(phone, a.hash)), bytes(50000, 1), 'whole and verified')
  await phone._evict()
  t.ok(fs.existsSync(kept(phone, a.hash)), 'a cap of 10 bytes does not touch a pin')
  t.absent(fs.existsSync(path.join(phone.dir, 'app-storage', a.hash)), 'not in the cache too')

  const more = writeTree(tmpDir(t, 'more'), { 'docs/c.bin': bytes(30000, 3) })
  const folder = await drive.add(path.join(more, 'docs'))
  await phone.seed.pin(pd.key, folder.id)
  const c = (await drive.list(folder.id)).items[0]
  t.ok(await eventually(() => fs.existsSync(kept(phone, c.hash)), 40000), 'a pinned folder: its files')
  const d = path.join(tmpDir(t, 'late'), 'd.bin')
  fs.writeFileSync(d, bytes(20000, 4))
  const added = await drive.add(d, { parent: folder.id })
  t.ok(await eventually(() => fs.existsSync(kept(phone, added.hash)), 40000), 'and what is added to it later')

  await phone.seed.unpin(pd.key, a.id)
  t.ok(fs.existsSync(path.join(phone.dir, 'app-storage', a.hash)) || !fs.existsSync(kept(phone, a.hash)), 'unpinned: out of kept/')
  t.absent(fs.existsSync(kept(phone, a.hash)), 'no longer kept')
  t.ok(fs.existsSync(kept(phone, c.hash)), 'the folder pin still holds its files')
  t.absent((await pc.seed.getMode(drive.key)) !== 'browse', 'pins are local: the PC did not change')
})
