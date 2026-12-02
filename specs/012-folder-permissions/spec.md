# Spec 012: folder permissions, history and restore (files spaces)

**Created**: 2026-12-02 · **From**: HyperBrowser "per-folder permissions" · **Status**: draft, to review ·
**Builds on**: hypergraph 037 (scoped rules, record history), [003](../003-shared-workspaces/spec.md) (roles),
[010](../010-files-client/spec.md) · **Next**: HyperBrowser Files UI

## Why

A files space's roles apply to the whole space. Teams need "only admins write in /Policies" and "Alice edits only
/Projects/A", and an admin needs to undo a bad change to a file or a folder.

## Settled design (do not reopen)

- **Write only**, inherited down the tree, nearest folder wins, `minRole` and per-member overrides; owner and
  admins always write everywhere; only owner and admins set rules (hypergraph 037 has the full semantics; this
  spec uses it, it doesn't redefine it).
- **A revert is a new write** that restores earlier content or state. History stays; a revert shows in the history
  as a restore and can itself be reverted. Nothing is rewound.
- **Who restores**: anyone with write in a folder may restore a file there to an earlier version (an ordinary
  write). Reverting changes made by others across a folder, or a folder as of a point in time, needs owner or
  admin.
- **Old bytes**: history metadata (who, when, what) is kept. Old content survives only while a holder keeps it.
- **Linked folders** (a device-local mirror of a space folder, 010) stay private to the device; they must not break.

## Requirements

- **FR-001** The `file` and `folder` types are declared scoped on `parent` (037 FR-002). It is a new type version
  that only appends (`docs/data-model.md`); a space on the old version keeps working, unscoped.
- **FR-002** API on a files space: `drive.folderRule(folder)` (the rule set on it, and the effective one with the
  folder it comes from), `drive.setFolderRule(folder, { minRole?, members? })` (admin; an empty rule removes it),
  `drive.canWrite(folder)` for the caller (037 FR-004). Folder `'/'` or the top: the space's roles, as today.
  Errors: `NOT_ALLOWED` (a write the rules forbid: add, change, delete, move, mkdir, import), with the folder the
  rule comes from in the error, so an app can say "only admins write in /Policies".
- **FR-003** Every write path checks first and fails the same way: add, put, edit, mkdir, rename, move, delete/bin,
  restore from the bin, and sync of a linked folder. In a linked folder a local change the rules forbid stays on
  the device, is not uploaded, and is listed as `blocked` (path and the rule's folder) in the sync status. It is
  never silently dropped and never overwrites the space.
- **FR-004** `drive.members()` unchanged; `drive.members(folder)` returns, per member, the effective write right
  there and where it comes from (a role, the folder's `minRole`, an override).
- **FR-005** History: `drive.history(entry)` (newest first: version, author, time, size, what changed: edited,
  renamed, moved, binned, restored), built from 037 FR-005 and the entry's `base` list. For a folder, the changes in
  its subtree (paged), with a filter by author (the list a "revert these" works on later).
- **FR-006** `drive.restore(entry, version)`: writes the old content back as the newest version (a new edit with
  `base` including the current one), or brings a binned or deleted entry back to where it was (`from`) or to a
  given folder. Needs write there (FR-002); fails with `CONTENT_UNAVAILABLE` if no holder has the bytes (fetch
  them first, as `fetch` does, and cancel with a signal).
- **FR-007** `drive.revertFolder(folder, asOf, { signal })` (owner or admin): puts every entry under it back as it
  stood at `asOf` (content, name, parent), restoring deleted and binned ones and binning the ones that didn't exist
  yet. One report: restored / failed with `CONTENT_UNAVAILABLE` / skipped (already the same). Idempotent. A change
  made after `asOf` by anyone is reverted, including the admin's own: say so in the report.
- **FR-008** Retention. A setting `keepVersions` (default 30 days) on a space: devices of owner and admins pin the
  content of versions newer than that (an interaction with the seed policy 011: a pinned version counts as wanted
  by an admin device, up to a quota, the oldest first dropped). Setting it needs admin. A space that hides its
  history has no versions: restore and history say so.
- **FR-009** Docs (`docs/sharing.md`, `data-model.md`, `sync.md`, the API doc), the CLI (`swarmfs rule`,
  `swarmfs history`, `swarmfs restore`), tests, a `CHANGELOG.md` entry. HyperBrowser's contract mock mirrors this
  later, in its own spec.

## Tests

Unit/integration on two and three devices: a forbidden write fails locally with the folder named and is rejected by
an honest peer when a modified client forces it; inheritance and override; moves; bin; linked-folder sync with a
blocked change (not uploaded, listed, nothing lost); history of a file through edits, rename, move, bin; restore of
a version, of a binned and of a purged entry (`CONTENT_UNAVAILABLE`); a restore by an editor of their own file
and refusal to revert others' folder changes; `revertFolder` over a folder with adds, edits, deletes and moves
since `asOf`, idempotent on rerun; retention keeps the pinned versions on an admin device.

## Out of scope

Read restriction, folder-admins, invites scoped to a folder, revert by author (the filter exists, the action
comes later), UI (HyperBrowser), previews.

## Notes from the build

**State**: everything but the type declaration is built. `file` and `folder` are not yet declared scoped: hypergraph
refuses `scoped` on a type a space has, and wants a *link* parent (request H27, being handled; new spaces declare it
from the start, no migration). Until then `folderRule`, `setFolderRule`, `canWrite`, `members(folder)` and the checks work
for what hypergraph can judge without it (a write into a folder with a rule); `test/folder-rules.test.js` is written
for the rest and fails on rename, move and remove of entries inside a ruled folder until the declaration is added.

**Built**: `lib/drive.js` (rule API, `_denied` / `_need` before every write path: add, addPhoto, mkdir, rename, move,
remove, restore), `lib/history.js` (history, restore of a version, revertFolder, keepVersions), `lib/retention.js` (FR-008),
`lib/sync.js` (blocked changes of linked folders), CLI, docs, `CHANGELOG.md`.

**Decided beyond the spec**
- A write is checked with `canWrite` *before* it is made (hypergraph's own gate would refuse it too, from inside a put),
  so a refused write leaves nothing behind and the error can carry `folder`, the folder the rule is set on.
- History: one list shape for entries and folders, `{ items, next }`. A "restore" in the list is content an earlier version
  had, or out of the bin (derived, no new field). A version's `counts: false` (refused by the rules) is listed, not in force.
- `restore(id)` keeps its meaning (bin); `restore(id, version, { folder, signal })` is the new form.
- A deleted entry (erased for good, not binned) has no history left (hypergraph wipes its bytes): not restorable, not seen
  by `revertFolder`. In a shared space `remove` bins, so only `emptyBin` and unshared spaces erase.
- `revertFolder`: entries moved into the folder since `asOf` stay; those that did not exist go through `remove` (bin when
  shared); a failed entry is reported, the rest go on; `own` counts the admin's own changes undone.
- Linked folders: a blocked deletion leaves the entry held and the file missing locally (listed); a local edit that would
  have become an unuploadable conflict copy goes to the trash instead.
- **FR-008**: a record type `retention` (`days`, put by `decide`) for `keepVersions`, default 30. On owner and admin devices
  each seed round (`_round`) pins old versions newer than that into `app-storage/kept/` (a personal `retained` record per
  root), outside the caps, 1 GiB per space, oldest dropped first. It does **not** use the seed policy's wanted seeders, health or
  `status()` totals, and no other device fetches for it: 011 treats `kept/` as the person's choice outside the caps, so a
  separate sweep was simpler than a new kind of "wanted" in `lib/seed.js` / `lib/partial.js` (which are untouched).

**Not verified / not covered**: a modified client forcing a forbidden write (hypergraph 037's tests cover the honest peer's
rejection; no SwarmFS test forces it); the rule gate on rename/move/remove until the declaration lands; big files held in
part (011 phase 2) are not retained in part; `revertFolder` is not in the CLI; revert by author is out of scope as specced.
