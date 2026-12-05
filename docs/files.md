# Spaces, entries and bytes

## Spaces and drives

A **space** is hypergraph's unit of sharing: a set of signed records replicated between its
members' devices. SwarmFS uses three kinds:

- the **personal space** (`sfs.hg.personal`), shared only by one person's devices: what each
  device holds, which folders it links, which sites it keeps;
- **files spaces**, made by `sfs.createSpace`: private (only members read them), one folder tree;
- **sites** (see [sites.md](sites.md)).

A `Drive` wraps one space. Its tree is made of `folder` and `file` records, each with a `parent`:
another folder's id, or the space key for the top (`drive.top`). Every member sees the whole tree,
including files no device online holds right now.

## Adding in place

`drive.add(path)` hashes each file where it lies (BLAKE3, the hash swarmwire verifies with) and
writes:

- a `file` record in the space: name, parent, `content` (a swarmwire ref: the root and the size);
- a `held` record in the personal space: this device has that root at that path, with the size and
  mtime it had when hashed.

Nothing is copied or written to disk. A folder becomes a **linked folder** of this device (an
`added` record), kept in sync both ways while `sfs.sync()` runs ([sync.md](sync.md)).

A file is one hash with possibly many local paths. A hash held here is never downloaded again:
fetching it returns the existing path, and syncing copies it locally instead.

### When a file counts as held

A `held` record counts only while the file still has the size and mtime recorded with it
(`localPath` in `lib/holdings.js`). A file edited since it was hashed is not served until a rescan
hashes it again: a peer can never be sent bytes that don't match the hash it asked for. If a file
keeps changing while it is hashed, it is hashed up to three times; the last values won't match
the file, so it waits for the next rescan.

## Listing

`drive.list(folder, { limit, after, timeout })` returns one page (100 by default): folders first,
then files, each by name. `complete` is false while a device holding more of the space is offline:
what is listed is true, but more may exist. `timeout` waits that long for records other devices
know of.

Each entry carries `mtime` (files: the content's modified time, ms, kept in the record) and `by` (who wrote its
current version: the person of the record's device, with their profile name), `null` when unknown.

Each file entry carries its `holders`: one per device, from the `held` records of this person's
devices, plus other people's devices that chose to show their holdings ([sharing.md](sharing.md)).
`path` is set only for this device.

## Empty folders

`drive.mkdir(name, { parent })` makes a folder record with nothing in it. Under a folder linked on this device it
also makes the directory on disk (the record first, so the watcher finds it); an empty directory made on disk
in a linked folder becomes a record by the same pass that adds files. `EXISTS`: `parent` holds that name, or the
directory is already on disk.

## Fetching

`drive.fetch(id, localFile)`:

1. Held here already (still as hashed): returns that path, `bytes: 0`.
2. `localFile` exists: `EXISTS` (a fetch never overwrites).
3. A small file inside its record (sites only): written from the record, no transfer.
4. Otherwise a swarmwire download into `<localFile>.part`, verified piece by piece, renamed when
   complete. It stops, resumable later, when every peer says it doesn't hold the file or when no
   progress comes for `fetchTimeout` (30 s by default): `NOT_AVAILABLE`.

The transfer reports its bytes in `fetching` sync events ([sync.md](sync.md#events)). `drive.fetch(id, localFile,
{ signal })` cancels when `signal` aborts: the download stops, the `.part` file is removed, a `cancelled` event is
emitted and the call fails with `CANCELLED`. Cancelling never touches a file already complete.

Before starting, it needs an online holder among this person's devices, or any connected device of
another person (their holdings may be private, so they are asked). Then a `held` record is written.

### Fetches and a crash

A fetched file is renamed into place without being flushed to disk (a flush costs about 100 ms on a hard disk, which is
most of the time of many small files). A power cut shortly after could leave a file of the right size and time with wrong
bytes, and a rescan trusts a held file by its size and time. So each fetch first lists its root in a journal,
`<instance>/unflushed` (flushed, once for the fetches finishing together; `sfs.prepareFetch(roots)` lists many at once).
When an instance opens, before anything rescans, the held files under the journaled roots are hashed again: one that no
longer has its root, and whose time is not later than the one it was held with (a later one is the person's edit), is put
aside as `<name>.damaged` and no longer held, so its entry is fetched again when asked. `sfs.recovered` lists them. The
journal starts over after that check.

## Who serves whom

Bytes move only over the member connections of spaces (`lib/transfer.js`): nothing is announced or
looked up on the DHT for a file, so who holds what stays inside each space. A peer is served a file
only if this device holds it for a space that peer's device is a member of; while a download runs,
the parts already verified may be served to members of the space it is for. A peer that is no
longer a member of any space here stops being served.

## Rescans

`sfs.rescan()` (also run by `open`) follows the disk once:

- linked folders get a local pass ([sync.md](sync.md#local-pass));
- files held outside linked folders (added on their own, or fetched to a path): an edited file is
  hashed again and its entry gets the new content; a deleted one stops being held (its entry stays);
  a file whose folder was removed by another device is moved to the top. Rescans never touch a file.

While `sync()` runs, files added on their own are also watched, so their edits are recorded without
a rescan.

## Renaming, moving, removing

`rename`, `move` and `remove` change entries only, never a local file. A folder can't move into
itself or its subtree (`MOVE_INTO_SELF`). `remove` deletes the entry and its subtree, deepest first;
in a shared space it goes to the bin instead ([sharing.md](sharing.md#the-bin)). Linked folders on
other devices follow these changes ([sync.md](sync.md#remote-pass)).

## History and restore

Every version of an entry stays in the space's logs: who, when, and what it changed. `drive.history(entry)`
lists them newest first (`version` 1 is the oldest), saying per version what it did: `added`, `edited`, `renamed`,
`moved`, `binned` or `restored` (content an earlier version had, or out of the bin). For a folder, the changes of
everything under it in one list, paged (`limit`, `after`), filtered by `author`. A space that hides its history has
none (`NOT_ALLOWED`); an entry deleted for good has none either, and a binned one keeps its.

A **restore is a new write**, never a rewind: history only grows, a restore shows as `restored` and can itself be
undone.

- `drive.restore(id, version)` writes that version's content back as the newest one (a new edit, with `base`
  naming the version it replaced). Name and place stay. It needs write there. The bytes must be reachable: held here,
  inline, or fetched first from an online holder, as `fetch` does (`signal` cancels); no holder: `CONTENT_UNAVAILABLE`,
  nothing written. Old content survives only while some device keeps it.
- `drive.revertFolder(folder, asOf)` (owner, admins): every entry under `folder` as it stood at `asOf`: content, name,
  parent. Entries binned since come back, entries that did not exist yet go to the bin (deleted in a space nobody else
  joined). One report: `restored` (what changed), `failed` (e.g. `CONTENT_UNAVAILABLE`), `skipped` (already so). Run
  again, everything is skipped. A change after `asOf` by anyone is undone, the admin's own included (`own` counts
  them, `note` says so). Entries moved *into* the folder since stay where they are.

### Keeping old versions

`drive.setKeepVersions(days)` (owner, admins; default 30; stored in the space) makes the devices of owner and admins
keep the content of versions newer than that in `app-storage/kept/`, a pin like `seed.pin`'s: never evicted, outside the
device and space caps, and served to others like any held file. At most 1 GiB of old versions per space; beyond it
the oldest go first. This is separate from the seed policy ([011](../specs/011-seed-policy/spec.md)): it does not
count in `wanted` seeders, `health` or `status()`'s `pinned` total, and other devices do not fetch it. Others' devices
keep whatever they happen to hold. Each round of the policy checks, so a version whose only holder was offline is
taken when it is back.

## Seed policy

A device can serve only so much, so what it holds for the network is chosen: the rarest and the most important
data first, within caps. All of it is this device's own choice (records of the personal space written by this
device only, never read by the person's other devices, and nothing about seeding is written to a files space but
the `priority` hints). `sfs.seed` holds the calls; the table is in [api.md](api.md#seed-policy).

- **Mode** of a space, `seed.setMode(space, mode)` / `seed.getMode(space)`: `browse` (default: only what was opened
  or pinned), `rare` (what was asked for, plus the files with fewer seeders than wanted, up to the budget) or
  `mirror` (everything of the space). `rare` takes a cap, on the space or the device: `NEEDS_CAP` without one (an
  app suggests the smaller of 5 GB and 10 % of the free disk), and a cap can't be removed from under a `rare` space.
- **Caps**, `seed.setCap(space | null, bytes | null)`: one optional cap per device and one per space, in bytes.
  Every cap set is enforced, so the lowest wins; one unset limits nothing. A device with no cap is held to
  `appStorageMax` (1 GiB unless the instance was opened with another; `Infinity` for none), which is how the cache
  of site files was capped before. `minFree` is always a floor.
- **Priority**, `seed.setPriority(space, id, level)` / `seed.priorityOf(space, id)`: a `priority` record in the space,
  `{ target, level }`, `target` a folder, a file or the space (its key); `level` `critical`, `normal` (default) or
  `low`. Written by anyone who may write in the space; the closest target up the tree wins, and for one target the
  latest record. It is a hint: each device weighs it under its own caps, so a member marking everything critical
  can't make a device hold more than its cap. It moves the number of seeders wanted: critical 5, normal 3, low 1.
- **Pins**, `seed.pin(space, id)` / `seed.unpin(space, id)`: local to this device (a `pin` record of the personal
  space). A pinned file is fetched into `app-storage/kept/` (as `site.keep` does) and never evicted; a folder (or the
  space) pins what is under it, now and later. A file already held in a linked folder stays there (it is never
  evicted either); one in the cache moves to `kept/`. A file nobody online holds is tried again when a peer
  connects. Unpinned, a file goes back to the cache. In a linked folder in mode `chosen`, pinned files are placed.
- **Holdings and seeders.** On connect, and when what a device holds or the file list changes (at most once a
  second per space), each device sends the members connected in a space one bitmap over the space's file list
  (its files' ids sorted, files in the bin and inside their records left out) saying which it holds, on a channel
  (`swarmfs-seed/0`) beside swarmwire's on the member streams `lib/transfer.js` uses. The bitmap carries the file
  count and a check of the list, so one made over another list (records still arriving) is ignored and asked for
  again when ours changes. A device in mode `rare` or `mirror` for the space remembers, per other device, the day it
  last saw it holding each file: `Uint16Array`s indexed by the file's place in the list (2 bytes per file and
  device), kept in `<instance>/seed/<space>.json` across restarts. Nothing is written to the space, and `showHoldings`
  is unrelated. **Seeders of a file**: other devices seen holding it in the last 7 days (a connected one counts as
  it last said); never this device. `drive.list()` and `drive.get()` entries carry `seeders`: a number, or `null`
  when unknown (mode `browse`, or no peer has told yet, and for a folder). Only spaces in `rare` or `mirror` are tracked,
  so a small helper's memory stays bounded (docs/performance.md has the numbers).
- **Eviction** replaces the old read-recency rule. When what a device holds for the network (app storage, but not
  `kept/`: pins and installed sites are the person's choice) is over its cap or a space's, or near `minFree`, files
  go in this order, never a pinned one: low priority before normal before critical; inside a level the file with
  the most seeders first, then the least recently read. **The last copy** (a file no other device was seen holding
  in 7 days, in a space that is tracked) is never dropped to make room: the file stays, fetching stops, and a
  `seed` event `{ action: 'last-copy', space }` says so, so the person decides. A file whose seeders are unknown
  (mode `browse`, no peer has told) is a cache and goes only while another device is connected in its space; with nobody
  there it may be the last copy, so it stays (the cap is passed) and the same event is sent. Files of a space in mode `mirror` are not evicted either (they count toward the caps).
- **Rare fetching.** In mode `rare` a round (after a change, a peer connecting or bitmap arriving, `pause(false)`,
  and every 10 s) picks the files of the space with fewer seeders than wanted (critical 5, normal 3, low 1; only once
  some peer has said what it holds) in the order priority, then fewest seeders, then random (so devices starting
  together spread out), and fetches them into `app-storage/rare/` until the space's cap, the device cap or `minFree`
  stops it (making room only by dropping what is worth less, see Eviction). `seed.pause(true)` (battery, a metered
  network) stops `rare` only: pins, reads and a `mirror` space go on, and `pause(false)` runs a round at once. A rare file
  nobody online holds stays due and is tried again next round. Mode `mirror` takes every file of the space the same way
  into `app-storage/mirror/`, in the same order, under the same caps. Files never go into a person's linked folder.
- **Health and status**, `seed.status({ files })`: `{ cap, limit, used, paused, spaces }` (the device) and per
  space `{ key, name, kind, mode, cap, used, health, atRisk, atRiskCount, queue, files? }`. `used` splits the bytes
  held into `pinned` (`kept/`), `requested` (read, or mirrored), `helping` (rare fetches for others) and `cache`
  (site files read). `health` is the share of the space's bytes, weighted by priority (critical 3, normal 2, low 1), that
  have at least the wanted seeders (5, 3, 1): 90 % and up is good, 50 to 90 % watch, under 50 % at risk. `atRisk`
  lists the files with 0 or 1 seeders (100 at most, the fewest first). Both are **estimates**, named so: they know
  connected peers and last-seen only, and are `null` for a space not in `rare` or `mirror` or before any peer has told.
  `queue` is the files due, the ones being fetched first with `done` bytes; with `{ files: true }` each file carries
  `pinned`, `held`, `partial`, `seeders` and `priority`. `sfs.on('seed', fn)` gets `{ action: 'changed' }` (at most
  one per 250 ms: ask `status()`), `'last-copy'`, `'paused'` and `'resumed'`.
- **Upload limit.** `SwarmFS.open(dir, { uploadLimit })` or `sfs.seed.setUploadLimit(bytes)` (remembered): bytes per second
  sent to all peers together, in the order they asked (swarmwire's `uploadLimit`).
- **Wanted seeders.** 3 by default, per space with `seed.setWanted`: critical files want 2 more, low ones 2 fewer (at
  least 1). Health and what `rare` fetches follow it.
- **Circle copies.** With a device cap set, what this device holds for its circles (`hg.holding().used`) counts in it and
  comes first: the cache, `rare` and `mirror` get what is left. Hypergraph keeps its own `share` for the copies.
- **Several files at once.** `rare` and `mirror` fetch up to 3 files of a space at a time; the bytes of the files
  being fetched count in the caps, so the cap is not passed.
- **Unknown seeders.** For eviction a file whose seeders are not known weighs as the wanted number, and is kept as a
  possible last copy while no other device is connected in its space.
- **Big files in part.** In mode `rare` a file of `partialMin` bytes (256 MB) or more is not fetched whole. It is split
  in at least four blocks (64 MiB at most), and the device takes the blocks fewest connected peers hold, while it is
  under the caps, into `rare/<root>` with swarmwire's part file (`<root>.swarmwire-part`) beside it. It serves them to the
  members like a download in progress, is not a seeder of the file (bitmaps, `seeders` and health count whole files)
  and keeps no `held` record. What is held is `<instance>/seed/partial.json` and the part file, reopened at start. It
  counts as `helping`; eviction drops it whole, as a file (never as a last copy); a whole fetch of the file (an open,
  a pin, a linked folder) drops it first and starts over. A block someone else holds enough is not taken. Erasure coding
  stays out of scope.
- **The same content in several places.** A hash is held once on disk, but bytes are served only through a `held`
  record of a space the peer is in, so every entry of a space with that hash that this device reuses gets its own
  record at the same path (a fetch of a held hash, rare or mirror fetching, pinning), at no transfer. The bitmap
  for a space is made from that space's records only, so a device never says it holds a file it would refuse to
  serve there. Eviction groups the records of a path: the bytes count once and every record goes with the file;
  pinning and unpinning move the file with all its records, and a file pinned in two spaces stays kept until both let go.
