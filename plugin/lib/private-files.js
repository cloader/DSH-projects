/** "Held by the current user and open to nobody else" for private files and folders, and what Windows makes of it. */
import { constants, openSync, fsyncSync, closeSync } from 'node:fs'

// Owner and permission bits exist only on POSIX systems. Windows has neither (a stat there reports uid 0 and mode
// 0o666 for everything) and no process.getuid at all, so there the owner's ACLs stand in for these two checks; the
// rest of each check (kind of object, symbolic link, canonical path, size) holds on every system.
// The Linux device bridge keeps process.getuid itself: it needs a real uid, which Windows cannot give.
export const POSIX = process.platform !== 'win32'
/** Flush a folder's entries after a rename. Windows refuses to fsync a folder (EPERM), so there this step has no counterpart. */
export const fsyncDirectory = fd => { if (POSIX) fsyncSync(fd) }
/** The same for a folder handle already open. */
export const syncDirectoryHandle = async handle => { if (POSIX) await handle.sync() }
/** Flush a file's bytes: open, fsync, close. Windows fsyncs a handle only when it may write, so there the file is opened r+. */
export const fsyncFile = (path, flags = constants.O_RDONLY) => { const fd = openSync(path, POSIX ? flags : 'r+');try { fsyncSync(fd) } finally { closeSync(fd) } }
/** False when the object is not the current user's. */
export const ownedByUser = info => !POSIX || info.uid === process.getuid()
/** False when group or others can read, write or execute the object. */
export const privatePerms = info => !POSIX || !(info.mode & 0o077)
