// Native branch support (ARCHITECTURE §3.4): when OpenCode forks or reverts a
// message, the Vibe session follows with `session/fork` or `rewind/to` instead
// of a text seed. Every case is driven through the same scripted child as the
// rest of the suite; the fake keeps a real user-message journal for these.

import { describe, expect, test } from "bun:test"
import { conversation, harness, text, waitFor } from "./lib/harness.ts"

type UserItem = string | { readonly id: string; readonly text: string }

function context(...messages: ReadonlyArray<{ readonly id: string; readonly text: string }>) {
  return messages.map((message) => ({
    id: message.id,
    role: "user" as const,
    content: [{ type: "text" as const, text: message.text }],
  }))
}

/** The ids an OpenCode context hook would carry, `m1`, `m2`, ... by position. */
function ctx(...items: ReadonlyArray<UserItem>) {
  return context(
    ...items.map((item, index) => (typeof item === "string" ? { id: `m${index + 1}`, text: item } : item)),
  )
}

function journal(...items: ReadonlyArray<UserItem>) {
  return conversation(...items.map((item) => (typeof item === "string" ? item : item.text)))
}

/** The fake's journal ids are allocated by its own counter: u1, u2, ... */
function received(h: ReturnType<typeof harness>, method: string) {
  return h.entries("recv").filter((entry) => entry.method === method)
}

function scripted(turns: number) {
  return harness({
    history: true,
    loadLeak: true,
    turns: Array.from({ length: turns }, (_, index) => [{ text: String.fromCharCode(97 + index) }]),
  })
}

/** Sends a request without changing the host's visible context. */
async function send(h: ReturnType<typeof harness>, sessionID: string, ...items: ReadonlyArray<UserItem>) {
  return await h.drive({ prompt: journal(...items), sessionID })
}

/** The context hook, then the request that carries it. */
async function say(h: ReturnType<typeof harness>, sessionID: string, ...items: ReadonlyArray<UserItem>) {
  h.sessions.observeContext(sessionID, ctx(...items))
  return await send(h, sessionID, ...items)
}

async function fork(h: ReturnType<typeof harness>, boundary: { readonly type: "before" | "through"; readonly messageID: string }) {
  await h.sessions.forked({ sessionID: "session-2", parentID: "session-1", boundary })
  return await waitFor(() => received(h, "session/fork")[0])
}

function noFreshSession(h: ReturnType<typeof harness>) {
  expect(received(h, "session/new")).toHaveLength(1)
}

/** What both rewind paths must produce: the edit ran in the same Vibe session. */
function editedInPlace(h: ReturnType<typeof harness>, parts: Awaited<ReturnType<typeof send>>) {
  noFreshSession(h)
  expect(h.prompts().at(-1)).toContain("two edited")
  expect(h.prompts().at(-1)).not.toContain("one")
  expect(text(parts)).toBe("c")
}

describe("native branch", () => {
  test("fork through a boundary starts from Vibe's own forked session", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    const forkRequest = await fork(h, { type: "through", messageID: "m2" })
    expect(forkRequest.messageId).toBe("u2")
    // Vibe 3.2.0 reads the boundary from the ACP `_meta` bag: its typed
    // `ForkSessionRequest` has no `messageId`, and an unknown top-level field
    // never reaches the handler.
    expect(forkRequest._meta).toEqual({ messageId: "u2" })
    // The forked session is released from the parent connection before the
    // child's own `vibe-acp` loads it.
    expect(received(h, "session/close")).toHaveLength(1)

    const parts = await say(h, "session-2", "one", "two", "three")

    // The child never created a fresh Vibe session: it loaded the fork and sent
    // only the message after the boundary.
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("three")
    expect(h.prompts().at(-1)).not.toContain("one")
    expect(h.prompts().at(-1)).not.toContain("two")
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("fork before a boundary starts after the previous journal entry", async () => {
    const h = scripted(4)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")
    await say(h, "session-1", "one", "two", "three")

    // Forking before m3 drops m3 and everything after it: Vibe has to copy
    // through m2, the journal entry before the boundary.
    const forkRequest = await fork(h, { type: "before", messageID: "m3" })
    expect(forkRequest.messageId).toBe("u2")
    expect(forkRequest._meta).toEqual({ messageId: "u2" })

    const parts = await say(h, "session-2", "one", "two", { id: "m4", text: "four" })
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("four")
    expect(h.prompts().at(-1)).not.toContain("one")
    expect(h.prompts().at(-1)).not.toContain("two")
    expect(text(parts)).toBe("d")
    await h.dispose()
  })

  test("fork through the first seeded message includes only that seed entry", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    const forkRequest = await fork(h, { type: "through", messageID: "m1" })
    expect(forkRequest.messageId).toBe("u1")

    await say(h, "session-2", "one", "two", "three")
    noFreshSession(h)
    expect(h.prompts().at(-1)).toContain("two")
    expect(h.prompts().at(-1)).toContain("three")
    expect(h.prompts().at(-1)).not.toContain("one")
    await h.dispose()
  })

  test("rewind removes the target message in place and keeps the Vibe session", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    await h.sessions.reverted({ sessionID: "session-1", to: "m2" })
    const rewind = await waitFor(() => received(h, "_rewind/to")[0])
    expect(rewind.messageId).toBe("u2")

    const parts = await say(h, "session-1", "one", { id: "m2b", text: "two edited" })

    // No new session and no replay seed: the same Vibe session accepted the
    // replacement after the removed message.
    editedInPlace(h, parts)
    await h.dispose()
  })

  test("rewind the first message and resend the identical text", async () => {
    const h = scripted(2)
    await say(h, "session-1", "alo")

    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })
    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u1")

    const parts = await say(h, "session-1", "alo")
    expect(text(parts)).toBe("b")
    noFreshSession(h)
    await h.dispose()
  })

  test("a staged revert is applied by the next prompt before it plans", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    // OpenCode's desktop stages a rewind and commits it in the same send that
    // builds the next request. The context hook already reports the shorter
    // history by then, so the staged snapshot is what keeps the boundary alive.
    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    const parts = await say(h, "session-1", "one", { id: "m2b", text: "two edited" })

    expect(received(h, "_rewind/to")[0]?.messageId).toBe("u2")
    editedInPlace(h, parts)
    await h.dispose()
  })

  test("a cleared staged revert does not rewind the Vibe session", async () => {
    const h = scripted(3)
    await say(h, "session-1", "one")
    await say(h, "session-1", "one", "two")

    h.sessions.revertStaged({ sessionID: "session-1", to: "m2" })
    h.sessions.revertCleared("session-1")
    const parts = await send(h, "session-1", "one", "two", "three")

    expect(received(h, "_rewind/to")).toHaveLength(0)
    noFreshSession(h)
    expect(text(parts)).toBe("c")
    await h.dispose()
  })

  test("a rewind the journal cannot name still forces the lineage seed", async () => {
    const h = scripted(2)
    await say(h, "session-1", "alo")

    // The event is real but the plugin has no OpenCode id to map it to, as after
    // a plugin restart. It must still make the next identical request a new one.
    h.sessions.observeContext("session-1", [])
    await h.sessions.reverted({ sessionID: "session-1", to: "m1" })

    const parts = await say(h, "session-1", "alo")
    expect(text(parts)).toContain("b")
    expect(text(parts)).toContain("was restarted")
    expect(received(h, "session/new")).toHaveLength(2)
    await h.dispose()
  })

  test("a boundary Vibe cannot name falls back to the lineage seed", async () => {
    const h = scripted(2)
    await say(h, "session-1", "one")
    h.sessions.observeContext("session-1", ctx("one", "two"))

    // `before` the first message is an empty fork, which Vibe does not serve.
    await h.sessions.forked({
      sessionID: "session-2",
      parentID: "session-1",
      boundary: { type: "before", messageID: "m1" },
    })
    expect(received(h, "session/fork")).toHaveLength(0)

    await say(h, "session-2", "one")
    // The ordinary path: a new Vibe session seeded with the visible history.
    expect(received(h, "session/new")).toHaveLength(2)
    expect(h.prompts().at(-1)).toContain("one")
    await h.dispose()
  })
})
