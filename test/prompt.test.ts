// What a later turn's prompt says (ARCHITECTURE §3.2).
//
// Vibe runs a command only when the prompt opens with one: `execute()` strips the text,
// takes the first whitespace-separated token, requires it to start with `/` and looks the
// name up in its own registry (vibe/acp/commands/controller.py:123-135). Every user
// message renders as `<user>…</user>`, so a registered command that travelled that way was
// answered as chat. A lone user message that *is* one of those commands therefore travels
// as the command line alone, and everything else keeps the wrapped render the lineage keys
// and the replay check hash.
//
// These call `transcript` and `followUp` directly: both are pure functions of the prompt,
// so no fake runtime is needed to pin what a follow-up sends.

import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { followUp, systemInstructions, transcript } from "../src/model/prompt.ts"

/** A request of plain user messages, as OpenCode sends one. */
function users(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user", content: [{ type: "text", text }] }))
}

/** The rendered blocks `followUp` is handed for a request: one per user message. */
function delivered(prompt: LanguageModelV3Prompt): ReadonlyArray<string> {
  return transcript(prompt).users
}

describe("a follow-up that is one of Vibe's commands", () => {
  test.each([
    [["/usage"], "/usage"],
    // Vibe lowercases the name before it looks it up, so the user's own case travels.
    [["/MCP status"], "/MCP status"],
    [["/reload"], "/reload"],
    // The message's own padding is not part of the command: Vibe strips it either way.
    [["  /log  "], "/log"],
    // A label the render added is not something the user typed: it goes with the wrapper,
    // and the command line is all that travels.
    [["/mcp status\n[attachment: text/markdown]"], "/mcp status"],
    // Nor is a blank line below it: nothing on it is lost with the wrapper.
    [["/log\n"], "/log"],
  ])("%p is sent as %p", (texts, sent) => {
    expect(followUp(delivered(users(...texts)))).toBe(sent)
  })

  test("an attachment label under a command is dropped, not read as an argument", () => {
    // `/mcp status [attachment: text/markdown]` would be an argument no command handler
    // reads, and the label is a render artefact rather than something the user typed.
    const attached: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "/mcp status" },
          { type: "file", mediaType: "text/markdown", data: "" },
        ],
      },
    ]
    const blocks = delivered(attached)
    expect(blocks[0]).toContain("[attachment: text/markdown]")
    expect(followUp(blocks)).toBe("/mcp status")
  })
})

describe("a follow-up that is not a command Vibe runs", () => {
  test.each([
    // OpenCode runs this one itself, so its text must stay text.
    ["/compact", ["/compact"], "<user>\n/compact\n</user>"],
    // A name that only starts with a registered one is a different name.
    ["/usage-notes", ["/usage-notes"], "<user>\n/usage-notes\n</user>"],
    ["hello /usage", ["hello /usage"], "<user>\nhello /usage\n</user>"],
    ["hello\n/usage", ["hello\n/usage"], "<user>\nhello\n/usage\n</user>"],
    // Two messages delivered together are one prompt, so no single line opens it.
    ["/usage then hello", ["/usage", "hello"], "<user>\n/usage\n</user>\n<user>\nhello\n</user>"],
    // A second line the user typed is not an argument any command handler reads, so
    // sending the command alone would answer the first line and drop the rest.
    ["/log\nexplain this", ["/log\nexplain this"], "<user>\n/log\nexplain this\n</user>"],
  ])("%s stays inside the render it belongs to", (_why, texts, wrapped) => {
    expect(followUp(delivered(users(...texts)))).toBe(wrapped)
  })
})

describe("the note a seed opens with", () => {
  // The note is the plugin's own words, not something the user typed: it opens the system
  // block and never a user block, so what the lineage check hashes — the rendered user
  // messages — is byte for byte the same with and without it (§3.4, §4.6). The text itself
  // is asserted where a seed is sent, against the exact prompt the fake receives.
  const NOTE = "You are a model inside a host."

  const prompt: LanguageModelV3Prompt = [
    { role: "system", content: "You are OpenCode." },
    { role: "user", content: [{ type: "text", text: "hello" }] },
    { role: "user", content: [{ type: "text", text: "again" }] },
  ]

  test.each([
    ["a note", NOTE],
    ["a note of several lines", "ONE LINE\nANOTHER LINE"],
  ])("%s leaves the lineage keys and user blocks untouched", (_what, note) => {
    const bare = transcript(prompt)
    const noted = transcript(prompt, undefined, note)
    expect(noted.keys).toEqual(bare.keys)
    expect(noted.users).toEqual(bare.users)
    expect(noted.userImages).toEqual(bare.userImages)
    // It is inside the system block, ahead of what OpenCode forwarded.
    expect(noted.seed.startsWith(`<opencode-transcript>\n<opencode-system>\n${note}\nYou are OpenCode.\n`)).toBe(true)
  })

  test("an empty system message still gets a block, and the note is all it holds", () => {
    // 0.1.1 rendered that block with an empty body and this keeps its shape: the tags, and
    // now the note where the body was. Dropping the block would drop the only words that
    // say where the model runs.
    const rendered = transcript(
      [
        { role: "system", content: "" },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      undefined,
      NOTE,
    )
    expect(rendered.seed).toBe(
      ["<opencode-transcript>", "<opencode-system>", NOTE, "</opencode-system>", "<user>", "hello", "</user>", "</opencode-transcript>"].join(
        "\n",
      ),
    )
  })

  test("systemInstructions extracts system text and includeSystem: false keeps user blocks and lineage keys intact", () => {
    const extracted = systemInstructions(prompt, undefined, NOTE)
    expect(extracted).toBe(`${NOTE}\nYou are OpenCode.`)
    expect(systemInstructions([{ role: "user", content: [{ type: "text", text: "hi" }] }], undefined, NOTE)).toBeUndefined()
    expect(systemInstructions([{ role: "system", content: "" }], undefined, NOTE)).toBe(NOTE)
    const bare = transcript(prompt)
    const stripped = transcript(prompt, undefined, undefined, { includeSystem: false })
    expect(stripped.keys).toEqual(bare.keys)
    expect(stripped.users).toEqual(bare.users)
    expect(stripped.seed).not.toContain("<opencode-system>")
    expect(stripped.seed).toContain("<user>\nhello\n</user>")
  })
})
