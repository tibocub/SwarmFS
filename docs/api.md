# API

```js
import { SwarmFS, SwarmFSError } from 'swarmfs'
```

Everything is async unless marked *sync*. Keys and ids are hypergraph's z32 strings. Hashes are
BLAKE3 roots in hex.

## Opening

```js
const sfs = await SwarmFS.open(dir, {
  password,        // seals the recovery phrase when the folder is made (new, or with joinCode);
                   //   not needed at later opens; addDevice asks for it again
  joinCode,        // open as a new device of an existing person (a code from addDevice)
  joinTimeout,     // ms a joinCode is tried (hypergraph's default)
  mnemonic,        // a 24-word recovery phrase: restore that identity into a new folder
                   //   (NOT_ALLOWED if the folder holds another identity)
  deviceName,      // this device's name when made, e.g. 'phone'
  bootstrap,       // [{ host, port }]: DHT nodes (a private DHT, in tests)
  transport,       // hypergraph's: 'normal' (default), 'dual' (I2P too), 'i2p' (I2P only: an anonymous identity)
  sam,             // { port, bootstrap }: the local I2P router, for 'dual' and 'i2p'
  fetchTimeout,    // ms without progress before a fetch gives up (default 30000)
  minFree,         // bytes a fetch into a linked folder leaves free (default max(5 GB, 5 % of the disk))
  appStorageMax,   // bytes: the device's cap when none was set with seed.setCap (default 1 GiB)
  uploadLimit,     // bytes per second for serving, all peers together (wins over seed.setUploadLimit)
  partialMin,      // bytes: in mode 'rare' a file this big is held in part, its rarest groups (default 256 MB)
  offline,         // true: read the folder as it is: no rescan, no name published, never online
  waitOnline       // false: open returns while the swarm is still being joined (default true)
})
```

`open` rescans the disk once, then connects (and waits for the swarm to be joined, unless `waitOnline` is false).

**An anonymous identity** (`transport: 'i2p'`, see hypergraph's api.md): a photo (JPEG, PNG, WebP) added or
uploaded loses its metadata (camera, time, GPS position) before it's hashed: SwarmFS serves a stripped copy kept
in the instance folder, and the person's own file stays as it is. Photos stay out of its linked folders (a
stripped copy can't be synced both ways): each one left out comes as a `sync` event `{ action: 'skipped', reason:
'photo', path }`, and `drive.addPhoto(path)` adds it by itself, stripped, into its folder. It pairs no device. Like every identity, it only
ever finds and serves its own files: another identity on the same computer holding the same content is never
used. `sfs.hg` is the underlying `Hypergraph` (recovery
phrase, removing a device...); `sfs.device` (*sync*) is this device's key.

| Call | Returns | Notes |
|---|---|---|
| `sfs.addDevice({ password })` | `{ code, added }` | `added` resolves to the new device, or null when the code expired |
| `sfs.devices()` | `[{ publicKey, name, current, online }]` | |
| `sfs.setName(name)` / `sfs.name()` | | the person's name, the same on every device; `INVALID_NAME` |
| `sfs.close()` | | stops syncing and fetching (partial downloads stay) |

## Spaces and entries ([files.md](files.md))

| Call | Returns | Notes |
|---|---|---|
| `sfs.createSpace(name, { invites })` | `Drive` | a private files space; `invites`: `'everyone'`, `'chosen'`, `'admins'` (default) |
| `sfs.join(code, { timeout })` | `Drive` | hypergraph's `INVITE_*` errors |
| `sfs.leave(key)` | | its linked folders unlinked here (files stay) |
| `sfs.spaces()` *sync* | `[{ key, name }]` | |
| `sfs.space(key)` *sync* | `Drive` | `NOT_FOUND` |
| `drive.key`, `drive.name`, `drive.top` *sync* | | `top`: the top folder's id, the space key |
| `drive.add(localPath, { parent, name, signal })` | entry | in place; a folder becomes linked; `name`: a file's name in the space when not its own (the disk file keeps its name); `NOT_FOUND`, `EXISTS`, `INVALID_NAME`, `INVALID_PARAMS` |
| `drive.list(folder, { limit, after, timeout })` | `{ items, complete }` | folders first, then files, by name; `limit` 100 |
| `drive.get(id)` | entry | `NOT_FOUND` |
| `drive.fetch(id, localFile, { signal, onstart })` | `{ path, bytes }` | `EXISTS`, `NOT_AVAILABLE`, `NOT_FOUND`, `CANCELLED` (abort `signal`: `.part` removed); `bytes` 0 when already held; progress: `sfs.on('sync')` `fetching` `{ id, path, done, size }` |
| `drive.stream(id)` | `StreamReader | null` | `NOT_AVAILABLE`, `NOT_FOUND`; `read(offset, length, { signal })` gives verified bytes of a range, fetching only that and 2 MiB after it into a partial (served, evictable); no file is made. Null: held here, or inline |
| `drive.mkdir(name, { parent })` | entry | an empty folder; in a linked folder the directory is made on disk too; `INVALID_NAME`, `EXISTS`, `NOT_FOUND` (`parent`) |
| `drive.rename(id, name)` | entry | `INVALID_NAME` |
| `drive.move(id, folder)` | entry | `MOVE_INTO_SELF`, `NOT_FOUND` |
| `drive.remove(id)` | | to the bin in a shared space; local files never touched |
| `drive.on(event, fn)` / `off` | | the space's events: `'change'`, `'peers'`, `'members'`... |

An entry: `{ id, kind: 'folder' | 'file', name, parent, size, hash, mtime, by, holders, seeders }`; `seeders`: other devices seen holding the file in 7 days, or null when unknown; `mtime`: ms, the content's
modified time (null for a folder); `by`: `{ identity, name } | null`, who last changed the entry; a holder:
`{ device, identity?, name, online, path }` (`path` only for this device).

## Linked folders and sync ([sync.md](sync.md))

| Call | Returns | Notes |
|---|---|---|
| `drive.link(folder, localPath, { mode })` | | `folder`: an id or `drive.top`; the path is made if missing; `mode`: `'all'` (default) or `'chosen'` (only pinned and opened files are placed); `EXISTS`, `NOT_FOUND`, `INVALID_PARAMS` |
| `sfs.unlink(localPath)` | | no file or entry removed; `NOT_FOUND` |
| `sfs.links()` | `[{ path, space, folder, mode, paused }]` | `paused`: null, `'missing'`, `'mass-delete'`, `'removed'`, `'in-bin'` |
| `sfs.confirm(localPath)` | | applies a mass delete; `NOT_FOUND` if not so paused |
| `sfs.sync()` | | runs until `close()`; resolves after the first pass; calling again returns the same promise |
| `drive.replace(id, localPath, { base })` | entry | gives a file's entry the content of a local file (an edit; the history keeps the old); `base`: the hash the editor started from, another edit since is `CONFLICT` and nothing changes; this device then holds the entry at `localPath`; `NOT_FOUND`, `NOT_ALLOWED` |
| `sfs.rescan()` | | follows the disk once |
| `sfs.star(space, id, on = true)` | | stars or unstars an entry: the person's own mark (personal space, so on every device of theirs), never seen by the space's other members; `NOT_FOUND` |
| `sfs.starred()` | `{ space, entry, starred }[]` | the starred entries, newest mark first; entries whose space is gone from here or that were removed are left out |
| `sfs.prepareFetch(roots)` | | lists the roots of files about to be fetched in the crash journal, in one flush (see [files.md](files.md#fetches-and-a-crash)); only roots not held here |
| `sfs.recovered` | `{ path, space, entry }[]` | the fetched files a crash left damaged, put aside as `<name>.damaged` when this instance opened |
| `sfs.trash()` | `[{ folder, path, size, trashed }]` | |
| `sfs.emptyTrash()` | `{ files, bytes }` | the only call that deletes a person's bytes |

Events: `sfs.on('sync', e)` (shape in [sync.md](sync.md#events)), `sfs.on('spaces', fn)`,
`sfs.on('members', ({ space, joined, left }) => {})` (`joined`, `left`: `[{ identity, name }]`).

## People ([sharing.md](sharing.md))

| Call | Returns | Notes |
|---|---|---|
| `drive.invite({ role, uses, expires })` | code | `role`: `'editor'` (default) or `'reader'`; `uses` 1; `expires` ms timestamp, 0 never; `NOT_ALLOWED`, `NOT_SUPPORTED` |
| `drive.revokeInvite(code)` | | |
| `drive.invites()` / `drive.setInvites(setting)` | setting | `'everyone'`, `'chosen'`, `'admins'` |
| `drive.members(folder?)` | `[{ identity, name, role, you, removed, banned, online }]` | with a folder, each also has `write: { allowed, from: 'role' \| 'minRole' \| 'override', folder }` |
| `drive.setRole(identity, role)` | | `'admin'`, `'trusted'`, `'editor'`, `'reader'` |
| `drive.removeMember(identity, { ban, dropAll })` | | `dropAll` also drops what they added |
| `drive.bin()` | `[entry & { from, binned, by: { identity, name } }]` | latest first |
| `drive.restore(id, version?, { folder, signal }?)` | entry | no `version`: from the bin, back to `from` (or `folder`, or the top if gone). With a `version` from `history`: that content as a new edit; `CONTENT_UNAVAILABLE`, `NOT_ALLOWED`, `NOT_FOUND`, `CANCELLED` |
| `drive.emptyBin()` | `{ removed, kept }` | `kept`: what this person may not delete |
| `drive.showHoldings(on)` | | default off |

## Folder rules, history, restore ([sharing.md](sharing.md#folder-rules), [files.md](files.md#history-and-restore))

| Call | Returns | Notes |
|---|---|---|
| `drive.folderRule(folder?)` | `{ rule, effective }` | the rule set on the folder, and the one that applies (`effective.folder`: where it is set); `rule`, `effective`: `{ minRole, members: [{ identity, write }] }` or null |
| `drive.setFolderRule(folder, { minRole?, members? })` | | owner and admins (`NOT_ALLOWED`); `{}` removes the rule; `drive.top` for the whole space |
| `drive.canWrite(folder?)` | boolean | for this person; also for an entry's id |
| `drive.history(entry, { author, limit, after })` | `{ items: Change[], next }` | newest first; a folder: everything under it; `Change`: `{ id, kind, name, version, by, time, size, hash, changes, counts }` |
| `drive.revertFolder(folder, asOf, { signal })` | `{ restored, failed, skipped, own, note }` | owner and admins; see [files.md](files.md#history-and-restore) |
| `drive.keepVersions()` / `setKeepVersions(days)` | days | how long owner and admin devices keep old versions' content (30); setting: owner and admins |

## Sites ([sites.md](sites.md))

`Site` extends `Drive` (members, roles, invites as above).

| Call | Returns | Notes |
|---|---|---|
| `sfs.createSite(name, { invites, types, app, private })` | `Site` | `INVALID_TYPE`, `INVALID_PARAMS` |
| `sfs.visit(link, { timeout })` | `Site` | an invite or a public link; `timeout` 30000 |
| `sfs.site(key, { timeout })` | `Site` | `NOT_FOUND`; `timeout` 10000 |
| `site.pages` *sync* | `Drive` | the pages sub-space |
| `site.app`, `site.isPublic` *sync* | | |
| `site.publish(localFolder)` | | the folder becomes the pages (linked) |
| `site.read(path, { timeout })` | bytes | `NOT_FOUND`, `NOT_AVAILABLE`; `timeout` 10000 |
| `site.makePublic()` / `site.publicLink()` *sync* | link | for good |
| `site.declareTypes(types)` | | additions only |
| `site.upload(localFile, { name })` | upload | `INVALID_NAME`, `NOT_FOUND` |
| `site.uploads()` | `[upload]` | latest first |
| `site.readUpload(id)` | bytes | |
| `site.renameUpload(id, name)` / `site.removeUpload(id)` | | |
| `site.keep(on, { timeout })` / `site.kept()` | | installed or not, on this device |
| `site.held()` | bytes count | |
| `sfs.exportSites(keys, folder)` | | a pack of public sites |
| `sfs.importSites(folder, { timeout })` | site keys | `IMPORT_INVALID` |

An upload: `{ id, name, size, hash, author }`.

## Errors

`SwarmFSError` has a `code`: `NOT_FOUND`, `EXISTS`, `NOT_AVAILABLE`, `MOVE_INTO_SELF`,
`INVALID_NAME`, `INVALID_PARAMS`, `INVALID_TYPE`, `NOT_SUPPORTED`, `IMPORT_INVALID`, `CONTENT_UNAVAILABLE` (a
restore whose bytes no online device holds). Hypergraph's errors pass through unchanged: `NOT_ALLOWED` (with its
reason; when a folder rule forbids the write, the error's `folder` is the folder the rule is set on, so an app can say
"only admins write in /Policies"), `RULE_REJECTED`,
`INCOMPATIBLE_TYPES`, `INVITE_EXPIRED`, `INVITE_USED_UP`, `INVITE_REVOKED`, `INVITE_INVALID`.
A wrong `invites` setting or invite `role` throws a plain `TypeError`.

## Seed policy ([files.md](files.md#seed-policy))

`sfs.seed`: what this device holds for the network. Everything here is this device's own setting.

| Call | Returns | Notes |
|---|---|---|
| `seed.setMode(space, mode)` / `seed.getMode(space)` | | `'browse'` (default), `'rare'`, `'mirror'`; `NOT_FOUND`, `INVALID_PARAMS`, `NEEDS_CAP` (`rare` with no cap on the space or the device) |
| `seed.setCap(space \| null, bytes \| null)` / `seed.getCap(space \| null)` | | `null` space: the device; the lowest cap wins; `INVALID_PARAMS`, `NEEDS_CAP` (removing the cap of a `rare` space) |
| `seed.setPriority(space, id, level)` / `seed.priorityOf(space, id)` | | `id`: a folder, a file or the space key; `'critical'`, `'normal'`, `'low'`; the closest wins; `NOT_FOUND`, `INVALID_PARAMS`, hypergraph's `NOT_ALLOWED` |
| `seed.setWanted(space, n \| null)` / `seed.wanted(space, level)` *sync* | | how many other seeders a file should have: `n` for normal, `n + 2` critical, `n - 2` low (at least 1); 3 until set; `INVALID_PARAMS` unless 1 to 20 |
| `seed.setUploadLimit(bytes \| null)` / `seed.getUploadLimit()` | | most this device sends to everyone together, bytes per second; remembered; `SwarmFS.open`'s `uploadLimit` wins; `INVALID_PARAMS` |
| `seed.pin(space, id)` / `seed.unpin(space, id)` | | local to this device; a folder pins what is under it; `NOT_FOUND` |
| `seed.pause(on)` *sync* | | holds off `rare` fetching (battery, metered network); `pause(false)` runs a round at once |
| `seed.status({ files })` | `{ cap, limit, used, paused, spaces }` | per space: mode, cap, `used` (pinned, requested, helping, cache), `health` (estimate), `atRisk`, `queue`, and per file with `files`; see [files.md](files.md#seed-policy) |

Events: `sfs.on('seed', e)`: `{ action: 'changed' | 'last-copy' | 'paused' | 'resumed', space? }`, bounded in rate.
