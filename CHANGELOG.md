# Changelog

## Unreleased

- **A view and a fetch of one file at once no longer end each other:** a second download of a root ended the one going, so a fetch failed with "not fetched" (an `error` event, the Files app's notification) and a view's reads with "download stopped". `stream` now reads from the fetch going, and a view whose part a fetch replaced reads from the fetch. A fetch with no progress says `NOT_AVAILABLE` "could not fetch", not "not fetched".

- **`drive.replace` publishes the holdings** (`has` records) at once when they are shown: the others saw the new content as held by nobody ("unavailable") until a later pass.

- **`drive.stream(id)`:** a reader `{ size, read(offset, length, { signal }) }` of a file this device does not hold, for looking at it (a player): only the ranges read, and 2 MiB after them, are fetched, into a partial that is served to others and evicted by the seed like any other. No file is made and nothing else is downloaded. Null when the file is held or small enough to be in its record.

- **`drive.replace(id, localPath, { base })`:** an entry takes the content of a local file, as an editor saving it does, with a check
  that nobody edited the entry since the version the editor started from (`CONFLICT`, nothing changed).
- **`drive.add(path, { signal })`:** stops the hashing even in the middle of a big file (`CANCELLED`, looked at between batches of 64 MiB); nothing is
  added for the file being hashed. Needs swarmwire's `hashFile(path, { signal })`.

- **`drive.fetch(..., { onstart })`:** called once when a transfer starts with `{ size, read(offset, length, { signal }) }`: verified
  bytes of a range while the fetch goes on (its groups first, then the file in order from there), for playing a file as it
  arrives. Needs swarmwire's `download.read`.

- **Stars:** `sfs.star(space, id, on)` and `sfs.starred()`: a mark of the person's on an entry, kept in the personal space so
  every device of theirs shows it, never seen by the space's other members.

- **Fetches are no longer flushed to disk file by file** (100 ms each on a hard disk). Each fetch lists its root in a
  journal (`<instance>/unflushed`, one flush for the fetches that finish together; `sfs.prepareFetch(roots)` lists many in
  one), and when an instance opens it hashes again the held files under those roots before anything rescans: a file a
  crash left damaged is put aside as `<name>.damaged` and no longer held, so its entry is fetched again; a file changed
  since is the person's edit, left alone. `sfs.recovered` says what was put aside. 60 small files from another device
  to a hard disk: 2.3 s flushing each, 0.7 s now.

- Folder permissions (spec 012): `drive.setFolderRule`, `folderRule`, `canWrite` and `members(folder)`; every write path
  checks first and fails with `NOT_ALLOWED` naming the folder the rule is set on; a linked folder's local change a rule
  forbids stays on the device and is listed (`blocked` event, `sfs.links()[].blocked`). Needs hypergraph's folder rules
  (037) and a files space made with scoped types.
- History and restore: `drive.history` (a file's versions, or everything under a folder, paged, by author),
  `drive.restore(id, version)` (a new write; `CONTENT_UNAVAILABLE` when no holder has the bytes) and
  `drive.revertFolder(folder, asOf)` (owner, admins; one report). `keepVersions` (default 30 days): owner and admin devices
  keep old versions' content. CLI: `swarmfs rule`, `history`, `restore <space> <entry> [<version>]`, `keep`,
  `members <space> [folder]`.
