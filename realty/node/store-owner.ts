import { chownSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The hosted app user (fly.bop-1on1.toml). Apply scripts that run as root via `flyctl machine exec`
 * must chown files back to this user, or the app can no longer write them (EACCES, 30 Nov 2026).
 */
export const STORE_OWNER_UID = 10001;
export const STORE_OWNER_GID = 10001;

/** Prefer the directory's owner when it is not root; otherwise the hosted app user. */
export function storeOwnerIds(root: string): { uid: number; gid: number } {
  try {
    const d = statSync(root);
    if (d.uid !== 0) return { uid: d.uid, gid: d.gid };
  } catch {
    /* new dir, or unreadable */
  }
  return { uid: STORE_OWNER_UID, gid: STORE_OWNER_GID };
}

/** chown `file` to the store owner. No-op when already correct, or when this process cannot chown. */
export function chownToStoreOwner(file: string, root?: string): void {
  try {
    const { uid, gid } = storeOwnerIds(root ?? dirname(file));
    const st = statSync(file);
    if (st.uid === uid && st.gid === gid) return;
    chownSync(file, uid, gid);
  } catch {
    /* unprivileged process cannot chown to another user */
  }
}

/** After a root apply, chown every regular file in the store root back to the app user. Never throws. */
export function repairStoreOwnership(root: string): void {
  try {
    for (const name of readdirSync(root)) {
      const file = join(root, name);
      try {
        if (statSync(file).isFile()) chownToStoreOwner(file, root);
      } catch {
        /* skip one file, keep going */
      }
    }
  } catch {
    /* missing root */
  }
}
