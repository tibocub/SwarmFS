# Feature Specification: 011 — Seed policy

**Status**: Draft · asked by HyperBrowser (its requests F14–F18; design: HyperBrowser `specs/032-seed-handler`)

A device can serve only so much (disk, announce slots, upload). This spends what it is willing to give on what the
network needs most: the rarest data first, the most important first. Phase 1 here; phase 2 (ranges of big files)
after it.

## Terms

- **Seeders of a file**: other devices seen holding it in the last 7 days. Never this device.
- **Wanted seeders** of a space: 3 by default; by the priority of the file: critical 5, normal 3, low 1. A file with
  fewer seeders than wanted is **rare**.
- **Mode** of a space, on this device: `mirror` (hold everything), `rare` (hold what was asked for, plus rare files
  up to the budget) or `browse` (only what was opened or pinned). Default `browse`.

## Requirements

- **FR-001 Modes.** `sfs.seed.setMode(space, mode)` / `getMode(space)`. `rare` is refused (`NEEDS_CAP`) for a space with no cap and no
  device cap: turning it on takes a cap (the app suggests the smaller of 5 GB and 10% of free disk). Stored as a setting of this device, not of
  the person (their other devices choose their own). `mirror` is also what a linked folder in mode `all` does today.
- **FR-002 Caps.** One optional cap per device, which generalises `appStorageMax`, and one optional cap per space,
  in bytes. Each one set is enforced, so the lowest wins; an unset one limits nothing. `minFree` is always a floor.
  `sfs.seed.setCap(space | null, bytes | null)`. Circle copies handed to this device are hypergraph's and draw on the
  device cap through an input it gives (asked in the hypergraph spec).
- **FR-003 Priority.** A record type `priority` in a files space, `{ target, level }`, `target` a folder, a file or
  the space, `level` `critical | normal | low`; written by editors and above; the closest target wins; default
  `normal`. `sfs.seed.setPriority(space, id, level)`. A hint: this device weighs it under its own caps, so no space can
  take more than its cap.
- **FR-004 Pins.** `sfs.seed.pin(space, id)` / `unpin`: local to this device. A pinned file is fetched, kept in
  `app-storage/kept/` (as `site.keep` does), never evicted, and placed in a linked folder of this space (mode
  `chosen`, FR-008). A folder pins what is under it, now and later.
- **FR-005 Holdings and seeders.** On connect and on change (at most once per second per peer), each device sends the
  members connected in a space one bitmap over the space's file list (an order both sides compute from the records)
  saying which files it holds, over the member streams `transfer.js` already uses. Each device remembers locally when
  it last saw a peer holding a file; nothing is written to the space; `showHoldings` is unrelated. `drive.list()`
  entries carry `seeders` (a number, or null when unknown). Stored compactly (below).
- **FR-006 Rare fetching.** In mode `rare`, a loop picks the files of the space with fewer seeders than wanted, in
  the order priority, then fewest seeders, then random (so devices starting together spread out), and fetches them
  into app storage until the space's cap, the device cap or `minFree` stops it. It is paused while the host says so
  (`seed.pause(true)`: battery or metered network) and runs again at once on `seed.pause(false)`. A rare file nobody
  online holds stays due and is tried again when a peer connects (sync's retries).
- **FR-007 Eviction.** Replaces `_evict`'s read-recency rule. Never pinned data. Then low before normal before critical;
  inside a level the file with the most seeders first, then the least recently read. **Last copy**: a file no other
  device was seen holding in 7 days is never dropped to make room; fetching stops instead and a `low-space`-style
  event says so (the person decides).
- **FR-008 Link mode.** `drive.link(top, path, { mode: 'all' | 'chosen' })`, default `all` (today). `chosen`: only
  pinned files and files opened are placed; the rest is listed, not on the disk.
- **FR-009 Health.** Per space `health` = the share of its bytes, weighted by priority (critical 3, normal 2,
  low 1), that have at least the wanted seeders; and `atRisk`: files with 0 or 1 seeders. An estimate (connected
  peers and last-seen only), named so.
- **FR-010 Status and events.** `sfs.seed.status()` per space: mode, cap, bytes used split into `pinned`,
  `requested`, `helping` (rare fetches for others) and `cache`; `health`; `atRisk`; the fetch queue with bytes done;
  per file `pinned`, `held`, `partial`, `seeders`, `priority`. Events `seed` for changes, bounded in rate.
- **FR-011 Upload cap.** `SwarmFS.open({ uploadLimit })` bytes per second for serving, if swarmwire can; swarmwire has no
  such limit today (S12 in `requests-to-swarmwire.md`). Without it the option is refused with `NOT_SUPPORTED`.
- **FR-012** Docs (`docs/files.md`, `sync.md`, `api.md`), a regression test per item, `perf` scenarios, and the full
  suite. One commit each.

## Memory

The rarity state is the cost to watch (a helper may have 1 GB of RAM). A model, not the real engine (a Map of file id
to a last-seen array, plus one bitmap per device, Node 22): about **320 bytes per file with 5 devices** (3 MB for
10,000 files; 31 MB for 100,000; 300 MB for 1,000,000) and about 675 bytes per file with 50 devices (64 MB for
100,000). So 100,000 tracked files fit a small helper; a million do not. Store it as dense arrays indexed by the
file's place in the space's list, one `Uint16Array` of days since an epoch per device (2 bytes per file per device:
10 MB for a million files and 5 devices), and a helper tracks only spaces in `mirror` or `rare`. swarmwire's per-root holdings
(`want`/`have` for every file) cost about 330 bytes per file and peer, 159 MB for 100,000 files and 5 peers, so they are used
only for the big files of phase 2. Measure the real engine in a `perf` scenario (FR-012).

## Perf scenarios

A device tracking N spaces and M files (memory, CPU); bitmap bytes per connect and per change; the time for a newcomer
to take a file from 1 to 3 seeders; rare fetching with 50 peers.

## Tests

Seeders (a holder unseen for 7 days stops counting; this device is never counted); fetch order; eviction order,
pins untouched, last copy and its exception; caps (lowest wins, `minFree` floor, unset limits nothing); modes
(`browse` fetches nothing unasked, `rare` stops at the budget, `mirror` holds all, `pause` stops `rare` only); a
space marking all critical can't pass its cap; link mode `chosen`; nothing about seeding written to the space.

## Not covered

Phase 2: holding only the rarest groups of big files (F18: swarmwire's per-group `have` and a download that keeps
seeding after a restart); erasure coding; placeholders; announce slots for all spaces (hypergraph).
