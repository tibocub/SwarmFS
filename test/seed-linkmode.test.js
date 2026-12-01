import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { device, writeTree, tmpDir, eventually, codeOf, bytes } from './helpers.js'

test('link mode chosen: the rest is listed, not on the disk; a pinned file and an opened one are placed', { timeout: 120000 }, async (t) => {
  const pc = await device(t, 'pc', { minFree: 0 })
  const disk = writeTree(tmpDir(t, 'pc-disk'), { 'docs/a.txt': 'aaaa', 'docs/b.txt': 'bbbb', 'docs/c.txt': 'cccc', 'docs/big.bin': bytes(80000, 5) })
  const drive = await pc.createSpace('My files')
  const { code, added } = await pc.addDevice()
  const laptop = await device(t, 'laptop', { joinCode: code, minFree: 0 })
  await added
  const ld = await eventually(() => laptop.spaces().find((s) => s.key === drive.key) && laptop.space(drive.key), 15000)
  const docs = await drive.add(path.join(disk, 'docs'))
  await pc.sync()
  await laptop.sync()
  t.ok(await eventually(async () => (await ld.get(docs.id).catch(() => null)) && (await ld.list(docs.id, { timeout: 500 })).items.length === 4, 60000), 'the laptop lists four files')
  const there = path.join(tmpDir(t, 'laptop-disk'), 'docs')
  t.is(await codeOf(ld.link(docs.id, there, { mode: 'some' })), 'INVALID_PARAMS')
  await ld.link(docs.id, there, { mode: 'chosen' })
  t.is((await laptop.links())[0].mode, 'chosen', 'links() says the mode')
  await new Promise((resolve) => setTimeout(resolve, 3000))
  t.alike(fs.readdirSync(there).filter((n) => !n.startsWith('.')), [], 'chosen: nothing placed, yet all listed')
  const items = (await ld.list(docs.id)).items
  t.is(items.length, 4, 'listed')

  await laptop.seed.pin(ld.key, items.find((i) => i.name === 'a.txt').id)
  t.ok(await eventually(() => fs.existsSync(path.join(there, 'a.txt')), 30000), 'a pinned file is placed')
  const b = items.find((i) => i.name === 'b.txt')
  await ld.fetch(b.id, path.join(tmpDir(t, 'out'), 'b.txt'))
  t.ok(await eventually(() => fs.existsSync(path.join(there, 'b.txt')), 30000), 'an opened file is placed')
  t.absent(fs.existsSync(path.join(there, 'c.txt')) || fs.existsSync(path.join(there, 'big.bin')), 'the rest is not')

  t.is((await pc.links())[0].mode, 'all', 'the default, and what add() makes, is all')
})
