import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { authorizeUrl, oauthProvider } from "../../src/auth/oauth"
import { fileLock } from "../../src/auth/refresh-lock"
import { decodeLogin, encodeLogin, type OAuthLogin, type TokenStore } from "../../src/auth/token"
import type { Fetch } from "../../src/wrike/transport"

test("the browser is sent to Wrike asking for the scopes the REST API and the MCP server need, with a PKCE challenge", () => {
  const url = new URL(authorizeUrl("client-1", "http://localhost:8765/callback", "state-1", "challenge-1"))
  expect(`${url.origin}${url.pathname}`).toBe("https://login.wrike.com/oauth2/authorize/v4")
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: "client-1",
    response_type: "code",
    redirect_uri: "http://localhost:8765/callback",
    state: "state-1",
    scope: "Default,wsReadWrite",
    code_challenge: "challenge-1",
    code_challenge_method: "S256",
  })
})

describe("renewing one login from several wrike-tui processes", () => {
  const SLOW_ANSWER_MS = 20
  const expired: OAuthLogin = {
    kind: "oauth",
    app: "shared",
    accessToken: "token-1",
    refreshToken: "refresh-1",
    expiresAt: "2020-01-01T00:00:00.000Z",
    host: "www.wrike.com",
  }
  const app = async () => ({ clientId: "shared-id", clientSecret: "shared-secret" })
  let dir: string
  let stored: string | null
  let posts: string[]
  let swapped: Set<string>
  const keyring: TokenStore = {
    get: async () => stored,
    set: async (value) => void (stored = value),
    delete: async () => void (stored = null),
  }

  const rotatingTokenEndpoint: Fetch = async (_input, init) => {
    const used = new URLSearchParams(String(init?.body)).get("refresh_token")!
    posts.push(used)
    await Bun.sleep(SLOW_ANSWER_MS)
    const n = Number(used.split("-")[1])
    if (swapped.has(used)) return Response.json({ error: "invalid_grant" }, { status: 400 })
    swapped.add(used)
    return Response.json({ access_token: `token-${n + 1}`, refresh_token: `refresh-${n + 1}`, expires_in: 3600 })
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wrike-tui-lock-"))
    stored = encodeLogin(expired)
    posts = []
    swapped = new Set()
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  test("two processes whose token ran out renew it once, and both get the new token", async () => {
    const lock = fileLock(join(dir, "oauth-refresh.lock"))
    const a = oauthProvider({ login: expired, store: keyring, app, fetch: rotatingTokenEndpoint, lock })
    const b = oauthProvider({ login: expired, store: keyring, app, fetch: rotatingTokenEndpoint, lock })
    expect(await Promise.all([a.current(), b.current()])).toEqual(["token-2", "token-2"])
    expect(posts).toEqual(["refresh-1"])
    expect(decodeLogin(stored!)?.refreshToken).toBe("refresh-2")
  })

  test("a refused refresh takes the login another process stored while it was posting", async () => {
    const a = oauthProvider({ login: expired, store: keyring, app, fetch: rotatingTokenEndpoint })
    const b = oauthProvider({ login: expired, store: keyring, app, fetch: rotatingTokenEndpoint })
    expect(await Promise.all([a.current(), b.current()])).toEqual(["token-2", "token-2"])
    expect(posts).toEqual(["refresh-1", "refresh-1"])
  })

  test("a refused refresh with nothing newer stored ends the login", async () => {
    swapped.add("refresh-1")
    const a = oauthProvider({ login: expired, store: keyring, app, fetch: rotatingTokenEndpoint })
    await expect(a.current()).rejects.toMatchObject({ error: { kind: "expired" } })
  })
})

describe("the refresh lock", () => {
  let dir: string
  beforeEach(async () => (dir = await mkdtemp(join(tmpdir(), "wrike-tui-lock-"))))
  afterEach(() => rm(dir, { recursive: true, force: true }))

  test("runs one section at a time and removes the file after", async () => {
    const path = join(dir, "nested", "oauth-refresh.lock")
    const lock = fileLock(path)
    const order: string[] = []
    const section = (name: string) => lock(async () => (order.push(`${name} in`), await Bun.sleep(20), order.push(`${name} out`)))
    await Promise.all([section("a"), section("b")])
    const [first, second] = order[0] === "a in" ? ["a", "b"] : ["b", "a"]
    expect(order).toEqual([`${first} in`, `${first} out`, `${second} in`, `${second} out`])
    expect(await Bun.file(path).exists()).toBe(false)
  })

  test("takes over a lock left by a process that died", async () => {
    const path = join(dir, "oauth-refresh.lock")
    await Bun.write(path, "99999")
    const later = () => Date.now() + 60_000
    expect(await fileLock(path, later)(async () => "ran")).toBe("ran")
  })
})
