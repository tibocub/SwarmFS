# Feature Specification: 010 — What a file manager needs

**Status**: Draft · asked by HyperBrowser (its requests F11–F13)

- **FR-001 Modified time and author.** `Entry` gains `mtime` (ms, of the content) and `by` (`{ identity, name }`, who
  last changed it). Both are stored in the record; entries without them give `null`. `list`, `get` and the bin
  entries carry them.
- **FR-002 Progress and cancel.** Fetches report bytes done and total: a `fetching` sync event with `{ id, done,
  size }` at a bounded rate (not per block), then `fetched` or `error`; `drive.fetch(id, path, { signal })`
  cancels, removes the `*.part` file and emits `cancelled`. Linked-folder fetches report too.
- **FR-003 `mkdir`.** `drive.mkdir(name, { parent })` creates an empty folder record (`EXISTS`, `INVALID_NAME`
  as for `add`); in a linked folder it also creates the directory on disk, and an empty directory on disk becomes
  a record.
- **FR-004** Docs (`docs/api.md`, `files.md`, `sync.md`), a regression test per item, a `perf` scenario for the
  progress event rate, and the full suite. One commit each.
