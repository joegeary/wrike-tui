import { mkdir, open, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { appDirs } from "../persist/dirs"
import type { Env } from "./config"

/** Runs `section` while no other wrike-tui process on this machine runs one under the same lock. */
export type RefreshLock = <T>(section: () => Promise<T>) => Promise<T>

const DEAD_HOLDER_AFTER_MS = 30_000
const POLL_MS = 50

export const noLock: RefreshLock = (section) => section()

export const refreshLockPath = (env: Env) => join(appDirs(env).config, "oauth-refresh.lock")

/**
 * A lock file made with O_EXCL. Every wrike-tui process renews the same keyring
 * login, and Wrike refuses a refresh token it has already swapped, so two
 * renewals at once leave one of them logged out.
 */
export function fileLock(path: string, now: () => number = Date.now): RefreshLock {
  return async (section) => {
    await acquire(path, now)
    try {
      return await section()
    } finally {
      await rm(path, { force: true })
    }
  }
}

async function acquire(path: string, now: () => number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  for (;;) {
    try {
      const file = await open(path, "wx")
      await file.writeFile(String(process.pid))
      await file.close()
      return
    } catch (thrown) {
      if ((thrown as NodeJS.ErrnoException).code !== "EEXIST") throw thrown
    }
    const held = await stat(path).catch(() => null)
    if (held && now() - held.mtimeMs > DEAD_HOLDER_AFTER_MS) await rm(path, { force: true })
    else await Bun.sleep(POLL_MS)
  }
}
