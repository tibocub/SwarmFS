import test from 'brittle'
import fs from 'fs'
import path from 'path'
import { person, invited, tmpDir, writeTree, eventually, codeOf, syncEvents } from './helpers.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Alice owns the space, Bob is an editor; /Policies is for admins, /Policies/Notes lets members write again.
async function setup (t) {
  const alice = await person(t, 'alice')
  const bob = await person(t, 'bob')
  const drive = await alice.createSpace('Team')
  const bd = await invited(t, drive, bob)
  const policies = await drive.mkdir('Policies')
  const notes = await drive.mkdir('Notes', { parent: policies.id })
  const open = await drive.mkdir('Open')
  await drive.setFolderRule(policies.id, { minRole: 'admin' })
  await drive.setFolderRule(notes.id, { minRole: 'member' })
  const bobId = (await drive.members()).find((m) => !m.you).identity
  const seen = await eventually(async () => (await bd.get(notes.id).catch(() => null)) && (await bd.folderRule(notes.id)).rule, 30000)
  if (!seen) throw new Error('Bob never saw the rules')
  const disk = tmpDir(t, 'disk')
  const put = async (name, text, parent) => {
    writeTree(disk, { [name]: text })
    const e = await drive.add(path.join(disk, name), { parent })
    await eventually(() => bd.get(e.id).catch(() => null), 30000)
    return e
  }
  return { alice, bob, drive, bd, policies, notes, open, bobId, put, disk }
}

test('a forbidden write fails with the folder named; inheritance and override; moves; bin', { timeout: 120000 }, async (t) => {
  const { drive, bd, policies, notes, open, put, disk } = await setup(t)
  const inside = await put('rules.txt', 'no jaywalking', policies.id)
  const mine = await put('mine.txt', 'mine', open.id)

  t.is(await bd.canWrite(policies.id), false, 'canWrite says so (grey the UI out)')
  t.is(await bd.canWrite(notes.id), true, 'the nearest rule wins: Notes lets members write')
  t.is(await bd.canWrite(open.id), true, 'no rule: the space\'s roles')
  t.is(await drive.canWrite(policies.id), true, 'the owner writes everywhere')

  writeTree(disk, { 'bob.txt': 'b' })
  const forbidden = async (fn) => {
    try { await fn() } catch (err) { return err }
    return null
  }
  for (const [what, fn] of [
    ['add', () => bd.add(path.join(disk, 'bob.txt'), { parent: policies.id })],
    ['mkdir', () => bd.mkdir('x', { parent: policies.id })],
    ['rename', () => bd.rename(inside.id, 'other.txt')],
    ['move out', () => bd.move(inside.id, open.id)],
    ['move in', () => bd.move(mine.id, policies.id)],
    ['remove', () => bd.remove(inside.id)]
  ]) {
    const err = await forbidden(fn)
    t.is(err?.code, 'NOT_ALLOWED', `${what}: NOT_ALLOWED`)
    t.is(err?.folder, policies.id, `${what}: names the folder the rule is set on`)
  }
  t.ok((await forbidden(() => bd.mkdir('x', { parent: policies.id })))?.message.includes('/Policies'), 'the message says where')
  t.is((await bd.get(inside.id)).name, 'rules.txt', 'nothing changed')

  t.ok(await bd.mkdir('ok', { parent: notes.id }), 'Bob writes in Notes, below the rule')
  t.ok(await bd.add(path.join(disk, 'bob.txt'), { parent: open.id }), 'and where no rule is')

  // per-member override beats minRole, both ways
  const bobId = (await drive.members()).find((m) => !m.you).identity
  await drive.setFolderRule(policies.id, { minRole: 'admin', members: [{ identity: bobId, write: true }] })
  t.ok(await eventually(() => bd.canWrite(policies.id), 30000), 'an override lets Bob write there')
  await drive.setFolderRule(policies.id, { members: [{ identity: bobId, write: false }] })
  t.ok(await eventually(async () => !(await bd.canWrite(policies.id)), 30000), 'a no-override stops him')
  await drive.setFolderRule(policies.id, {})
  t.ok(await eventually(() => bd.canWrite(policies.id), 30000), 'an empty rule removes it: the roles decide')
  t.is((await drive.folderRule(policies.id)).rule, null)
  t.is(await codeOf(bd.setFolderRule(policies.id, { minRole: 'admin' })), 'NOT_ALLOWED', 'only admins set rules')
  await drive.setFolderRule(policies.id, { minRole: 'admin' })
  await eventually(async () => !(await bd.canWrite(policies.id)), 30000)

  const { rule, effective } = await drive.folderRule(notes.id)
  t.alike(rule?.minRole, 'member')
  t.is(effective.folder, notes.id)
  const below = await drive.mkdir('Deep', { parent: policies.id })
  t.is((await drive.folderRule(below.id)).effective.folder, policies.id, 'inherited: says where from')
  t.is((await drive.folderRule(open.id)).effective, null)

  // members(folder): the right and where it comes from
  const people = await drive.members(policies.id)
  const bobAt = people.find((m) => !m.you)
  const aliceAt = people.find((m) => m.you)
  t.alike(bobAt.write, { allowed: false, from: 'minRole', folder: policies.id })
  t.alike(aliceAt.write, { allowed: true, from: 'role', folder: null }, 'owner: always, by role')
  t.is((await drive.members()).find((m) => m.you).write, undefined, 'members() unchanged')

  // bin: Alice bins in Policies; Bob cannot bring it back there either, nor restore a version
  await drive.remove(inside.id)
  await eventually(() => bd.bin().then((b) => b.some((e) => e.id === inside.id)), 30000)
  t.is(await codeOf(bd.restore(inside.id)), 'NOT_ALLOWED', 'restore from the bin needs write at the destination')
  t.is(await codeOf(bd.restore(inside.id, 1)), 'NOT_ALLOWED')
  await drive.restore(inside.id)
  t.is(await codeOf(bd.revertFolder(policies.id, Date.now())), 'NOT_ALLOWED', 'reverting a folder is for admins')
})

test('an editor restores a version of their own file; nobody else\'s folder is theirs to revert', { timeout: 120000 }, async (t) => {
  const { drive, bd, open, disk } = await setup(t)
  const file = path.join(disk, 'own.txt')
  writeTree(disk, { 'own.txt': 'v1' })
  const e = await bd.add(file, { parent: open.id })
  await eventually(() => drive.get(e.id).catch(() => null), 30000)
  await drive.fetch(e.id, path.join(tmpDir(t, 'alice-out'), 'own.txt')) // the first version is held by Alice once Bob edits
  await sleep(20)
  fs.writeFileSync(file, 'v2')
  await bd.sfs.rescan()
  const first = (await bd.history(e.id)).items.find((c) => c.version === 1)
  const back = await bd.restore(e.id, 1)
  t.is(back.hash, first.hash, 'an ordinary write')
  t.is(await codeOf(bd.revertFolder(open.id, Date.now())), 'NOT_ALLOWED')
  await eventually(() => drive.history(e.id).then((h) => h.items.length === 3), 30000)
})

test('a linked folder: a change a rule forbids stays on the device, is not uploaded, is listed', { timeout: 120000 }, async (t) => {
  const { drive, bd, bob, policies, open } = await setup(t)
  const there = tmpDir(t, 'bob-disk')
  const events = syncEvents(bob)
  await bd.link(drive.top, there)
  await bob.sync()
  await eventually(async () => fs.existsSync(path.join(there, 'Policies')) && fs.existsSync(path.join(there, 'Open')), 30000)

  writeTree(there, { 'Policies/mine.txt': 'a local change', 'Open/fine.txt': 'allowed' })
  const blocked = await events.wait((e) => e.action === 'blocked' && e.path.endsWith('mine.txt'), 30000)
  t.ok(blocked, 'a blocked event')
  t.is(blocked?.folder, policies.id, 'with the folder the rule is set on')
  t.ok(await eventually(async () => (await drive.list(open.id)).items.some((i) => i.name === 'fine.txt'), 30000), 'the allowed one went up')
  await sleep(500)
  t.absent((await drive.list(policies.id)).items.some((i) => i.name === 'mine.txt'), 'not uploaded')
  t.is(fs.readFileSync(path.join(there, 'Policies', 'mine.txt')).toString(), 'a local change', 'never dropped: still on the device')
  const link = (await bob.links()).find((l) => l.path === there)
  t.alike(link.blocked.map((b) => [path.relative(there, b.path), b.folder]), [[path.join('Policies', 'mine.txt'), policies.id]], 'listed')

  // an edit of a file the space holds there: the space's version stays
  const inside = await drive.add(writeTree(tmpDir(t, 'a'), { 'rules.txt': 'official' }) + '/rules.txt', { parent: policies.id })
  const placed = path.join(there, 'Policies', 'rules.txt')
  t.ok(await eventually(() => fs.existsSync(placed), 30000))
  await sleep(50)
  fs.writeFileSync(placed, 'bob\'s edit')
  await sleep(1500)
  t.is((await drive.get(inside.id)).hash, (await drive.history(inside.id)).items[0].hash, 'the space\'s version is untouched')
  t.is((await drive.history(inside.id)).items.length, 1, 'no new version')
  t.is(fs.readFileSync(placed).toString(), 'bob\'s edit', 'and the local edit is still there')
})
