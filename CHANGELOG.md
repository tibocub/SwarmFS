# Changelog

## Unreleased

- Folder permissions (spec 012): `drive.setFolderRule`, `folderRule`, `canWrite` and `members(folder)`; every write path
  checks first and fails with `NOT_ALLOWED` naming the folder the rule is set on; a linked folder's local change a rule
  forbids stays on the device and is listed (`blocked` event, `sfs.links()[].blocked`). Needs hypergraph's folder rules
  (037) and a files space made with scoped types.
- History and restore: `drive.history` (a file's versions, or everything under a folder, paged, by author),
  `drive.restore(id, version)` (a new write; `CONTENT_UNAVAILABLE` when no holder has the bytes) and
  `drive.revertFolder(folder, asOf)` (owner, admins; one report). `keepVersions` (default 30 days): owner and admin devices
  keep old versions' content. CLI: `swarmfs rule`, `history`, `restore <space> <entry> [<version>]`, `keep`,
  `members <space> [folder]`.
