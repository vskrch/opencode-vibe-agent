// What Vibe receives: role instructions and the inputs not yet delivered
// (ARCHITECTURE §3.2, §3.4).
//
// Vibe keeps its own history, so a turn normally sends only the user inputs
// admitted since the last delivered one. The first prompt of a Vibe session
// carries the OpenCode system/role instructions as well, and the one fallback —
// a request that no longer extends the delivered messages — renders the whole
// visible conversation as plain text instead (the seed below). The project and
// user `AGENTS.md` files Vibe loads itself are removed from that system message,
// because Vibe composes them into its own prompt (`instructions.ts`).
//
// Nothing is ever sent as a tool RPC; an earlier tool result is text like any
// other. The render is deterministic per message, which is what the lineage
// check hashes.

import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { VIBE_COMMANDS } from "../config.ts"
import { stripLoadedInstructions, type InstructionSources } from "./instructions.ts"

const SYSTEM_OPEN = "<opencode-system>"
const SYSTEM_CLOSE = "</opencode-system>"
const TRANSCRIPT_OPEN = "<opencode-transcript>"
const TRANSCRIPT_CLOSE = "</opencode-transcript>"

interface Rendered {
  /** The whole visible prompt as one text block: the seed of a new session. */
  readonly seed: string
  /** Every user message, rendered in order; a later turn sends the tail. */
  readonly users: ReadonlyArray<string>
  /** The images each user message carries, parallel to `users` (empty when none). */
  readonly userImages: ReadonlyArray<ReadonlyArray<ImageBlock>>
  /**
   * The lineage key of each user message, parallel to `users`. For a message with no
   * images the key *is* the rendered text, so every count and hash stored before
   * images were forwarded still matches; a message carrying an image adds that
   * image's fingerprint, so swapping it for another of the same media type changes
   * the key even though the text is byte-identical (ARCHITECTURE §3.4).
   */
  readonly keys: ReadonlyArray<string>
}

/**
 * One image Vibe can take, in ACP's own block shape: base64 payload plus the
 * media type. Only built for media Vibe advertised it accepts (ARCHITECTURE §3.2).
 */
export type ImageBlock = {
  readonly type: "image"
  readonly data: string
  readonly mimeType: string
} & Record<string, unknown>

function json(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return "unprintable"
  }
}

function textOf(content: unknown): string[] {
  const lines: string[] = []
  if (typeof content === "string") return content.length === 0 ? [] : [content]
  if (!Array.isArray(content)) return []
  for (const part of content as ReadonlyArray<{ readonly type?: string } & Record<string, unknown>>) {
    if (part.type === "text" && typeof part.text === "string") {
      lines.push(part.text)
      continue
    }
    if (part.type === "reasoning") continue
    if (part.type === "file") {
      // A label for the attachment. When the runtime accepts the media type, the
      // payload travels beside this text as its own block (ARCHITECTURE §3.2); the
      // label stays either way, so the render — and the lineage hash over it — do
      // not depend on what the installed runtime happens to support.
      lines.push(`[attachment: ${String(part.mediaType ?? "unknown")}]`)
      continue
    }
    if (part.type === "tool-call") {
      const id = String(part.toolCallId ?? "")
      lines.push(`<tool-call id="${id}" name="${String(part.toolName ?? "")}">`, json(part.input), "</tool-call>")
      continue
    }
    if (part.type === "tool-result") {
      const id = String(part.toolCallId ?? "")
      lines.push(`<tool-result id="${id}" name="${String(part.toolName ?? "")}">`, json(part.output), "</tool-result>")
      continue
    }
    if (part.type === "tool-approval-response") {
      lines.push(`<tool-approval id="${String(part.approvalId ?? "")}" approved="${part.approved === true}">`, "</tool-approval>")
    }
  }
  return lines
}

function block(role: string, lines: ReadonlyArray<string>): string {
  return [`<${role}>`, ...lines, `</${role}>`].join("\n")
}

/**
 * What `vibe-acp` accepts as an image attachment, and how much of it — its own
 * `image_blocks.py` and `utils/images.py`. Sending anything outside these raises
 * `-31007` while Vibe is preparing the prompt, before any turn runs, and that
 * error is indistinguishable from the in-turn one with the same code — so the
 * session would stay uncertain over an attachment that provably never arrived.
 * Not sending it is the only fix that cannot guess wrong.
 *
 * Exported because a tool result crosses the MCP boundary as the same blocks: an
 * image Vibe would reject is not offered as one (ARCHITECTURE §4.6).
 */
export const ACP_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
/** Vibe counts image blocks per prompt, and this provider sends one prompt per turn. */
export const MAX_IMAGES_PER_PROMPT = 8

/**
 * Whether a payload is base64 that Vibe's strict decoder accepts: the standard
 * alphabet, whole quanta, and padding only at the end. Vibe validates and answers a
 * non-canonical payload with the same pre-turn code as an out-of-bounds one, so a
 * decoder failure there has the same cost as a wrong media type here.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
export function canonicalBase64(data: string): boolean {
  return data.length % 4 === 0 && BASE64.test(data)
}

/** The bytes a base64 payload decodes to, without decoding it. */
export function decodedBytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return Math.floor((data.length * 3) / 4) - padding
}

/**
 * The image blocks one message's file parts carry, in order.
 *
 * The text render keeps a placeholder for every attachment (§3.2), so a message
 * whose only part is an image still counts as a delivered user message. This is
 * the payload that travels beside that text when the runtime accepts images. A
 * URL is not fetched here: it stays a placeholder rather than a silent download,
 * and so does anything Vibe would reject outright — the placeholder already says
 * what the attachment is, so nothing is silently lost from the conversation.
 */
function imagesOf(content: unknown): ImageBlock[] {
  if (!Array.isArray(content)) return []
  const images: ImageBlock[] = []
  for (const part of content as ReadonlyArray<Record<string, unknown>>) {
    if (part.type !== "file") continue
    const mediaType = typeof part.mediaType === "string" ? part.mediaType : undefined
    if (mediaType === undefined || !ACP_IMAGE_TYPES.has(mediaType)) continue
    const data = part.data
    if (typeof data === "string") {
      if (!canonicalBase64(data) || decodedBytes(data) > MAX_IMAGE_BYTES) continue
      images.push({ type: "image", data, mimeType: mediaType })
      continue
    }
    if (data instanceof Uint8Array && data.byteLength <= MAX_IMAGE_BYTES) {
      images.push({ type: "image", data: Buffer.from(data).toString("base64"), mimeType: mediaType })
    }
  }
  return images
}

/**
 * One user message's lineage key: its rendered text, and a fingerprint per image it
 * carries.
 *
 * The text render can only say `[attachment: image/png]`, so two different PNGs
 * render exactly alike. Without the fingerprint the lineage check reads the second
 * message as the first one already delivered and never sends it. With no images the
 * key is the text itself, which is what keeps a record written before this existed
 * valid — and a record that does carry one now fails the check instead, so a session
 * restarts rather than silently dropping the new payload.
 */
/**
 * Bounded LRU cache of base64 image SHA-256 digests so follow-up turns in a session with
 * image attachments do not re-hash payloads on every request while capping memory retention.
 */
const IMAGE_HASH_CACHE_MAX = 128
const IMAGE_HASH_CACHE_MAX_CHARS = 16 * 1024 * 1024
const IMAGE_HASH_MAX_ITEM_CHARS = 4 * 1024 * 1024
const imageHashCache = new Map<string, string>()
let imageHashCacheChars = 0

function sha256Cached(data: string): string {
  const cached = imageHashCache.get(data)
  if (cached !== undefined) {
    // Refresh recency for LRU eviction.
    imageHashCache.delete(data)
    imageHashCache.set(data, cached)
    return cached
  }
  const digest = createHash("sha256").update(data).digest("hex")
  if (data.length > IMAGE_HASH_MAX_ITEM_CHARS) return digest
  while (
    imageHashCache.size > 0 &&
    (imageHashCache.size >= IMAGE_HASH_CACHE_MAX || imageHashCacheChars + data.length > IMAGE_HASH_CACHE_MAX_CHARS)
  ) {
    const oldest = imageHashCache.keys().next().value
    if (oldest === undefined) break
    imageHashCache.delete(oldest)
    imageHashCacheChars -= oldest.length
  }
  imageHashCache.set(data, digest)
  imageHashCacheChars += data.length
  return digest
}

function keyOf(text: string, images: ReadonlyArray<ImageBlock>): string {
  if (images.length === 0) return text
  const prints = images.map((image) => sha256Cached(image.data))
  return [text, ...prints].join("\u0000")
}

export interface TranscriptOptions {
  /** Whether to include `<opencode-system>` blocks in the rendered seed (default `true`). */
  readonly includeSystem?: boolean
}

/**
 * Extracts and renders the system instructions for ACP `systemPrompt` delivery when the
 * runtime advertises `sessionCapabilities.systemPrompt`, stripping files Vibe already
 * loads (`AGENTS.md`). Returns `undefined` when nothing remains to send.
 */
export function systemInstructions(
  prompt: LanguageModelV3Prompt,
  sources?: InstructionSources,
  note?: string,
): string | undefined {
  const parts: string[] = []
  let hasSystem = false
  for (const message of prompt) {
    if (message.role !== "system") continue
    hasSystem = true
    const text = typeof message.content === "string" ? message.content : textOf(message.content).join("\n")
    const forwarded = sources === undefined ? text : stripLoadedInstructions(text, sources)
    const body = note === undefined ? forwarded : forwarded.length === 0 ? note : `${note}\n${forwarded}`
    if (body.length === 0 && text.length !== 0) continue
    if (body.length > 0) parts.push(body)
  }
  if (!hasSystem) return undefined
  return parts.length === 0 ? undefined : parts.join("\n\n")
}

/**
 * Renders the whole visible prompt. Roles become tags even for a single message,
 * so the shape of a one-message request is the shape of every later turn.
 *
 * `note` is the plugin's own paragraph, opened in the system block ahead of whatever
 * OpenCode forwarded (`VIBE_IDENTITY`, then `bridgeNote` while the bridge is on). It is
 * not an instruction file, so it survives the strip: a system message that carried
 * nothing but files Vibe already has, or nothing at all, still says where the model runs.
 * It never reaches a user block, so the lineage keys are the same with or without it.
 */
/**
 * One user message rendered exactly as `transcript` renders it. The context hook
 * reads OpenCode's own stored messages, whose content is a different shape from
 * the provider prompt, so this is the one place both can share: a stored message
 * that renders empty carries no user text and is not a branch anchor.
 */
export function renderUser(content: unknown): string | undefined {
  const lines = textOf(content)
  return lines.length === 0 ? undefined : block("user", lines)
}

export function transcript(
  prompt: LanguageModelV3Prompt,
  sources?: InstructionSources,
  note?: string,
  options?: TranscriptOptions,
): Rendered {
  const includeSystem = options?.includeSystem !== false
  const blocks: string[] = []
  const users: string[] = []
  const userImages: Array<ReadonlyArray<ImageBlock>> = []
  const keys: string[] = []
  for (const message of prompt) {
    if (message.role === "system") {
      if (!includeSystem) continue
      const text = typeof message.content === "string" ? message.content : textOf(message.content).join("\n")
      const forwarded = sources === undefined ? text : stripLoadedInstructions(text, sources)
      const body = note === undefined ? forwarded : forwarded.length === 0 ? note : `${note}\n${forwarded}`
      // Everything Vibe already holds: there is nothing left to say. A system message that
      // was empty to begin with is still forwarded, exactly as 0.1.1 rendered it — nothing
      // was stripped from it, so nothing about it is this module's to drop.
      if (body.length === 0 && text.length !== 0) continue
      blocks.push([SYSTEM_OPEN, body, SYSTEM_CLOSE].join("\n"))
      continue
    }
    const lines = textOf(message.content)
    if (lines.length === 0) continue
    const rendered = block(message.role, lines)
    blocks.push(rendered)
    if (message.role === "user") {
      const images = imagesOf(message.content)
      users.push(rendered)
      userImages.push(images)
      keys.push(keyOf(rendered, images))
    }
  }
  return { seed: [TRANSCRIPT_OPEN, ...blocks, TRANSCRIPT_CLOSE].join("\n"), users, userImages, keys }
}

/**
 * The names Vibe runs a prompt's opening command for, lowercased the way it lowercases
 * them (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:127`). Only the four this
 * plugin registers are here: `/compact` must stay text, because OpenCode runs its own.
 */
const COMMAND_NAMES: ReadonlySet<string> = new Set(VIBE_COMMANDS.map((command) => command.name.toLowerCase()))

/** One line holding `/<name>`, then whatever arguments follow it. */
const COMMAND_LINE = /^\/(\S+)(?:\s[\s\S]*)?$/

/** The label `textOf` renders for one attachment part; the user typed none of it. */
const ATTACHMENT_LABEL = /^\[attachment: [^\]\n]*\]$/

/**
 * The lines a rendered `<user>` block holds: the message's own text, and a label for each
 * attachment it carried. Absent for anything that is not one of those blocks.
 */
function blockLines(rendered: string): ReadonlyArray<string> | undefined {
  const lines = rendered.split("\n")
  if (lines[0] !== "<user>" || lines[lines.length - 1] !== "</user>") return undefined
  return lines.slice(1, -1)
}

/**
 * The command line a lone user block opens with, when Vibe will run it (ARCHITECTURE §3.2).
 *
 * Vibe executes a command only when the prompt opens with one: it strips the text, takes
 * the first whitespace-separated token, requires the `/` and looks the name up
 * (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-135`). A rendered `<user>`
 * block never passes that test, so the one prompt shape that is a command travels as the
 * bare command line instead.
 *
 * Everything else that block rendered to goes with its wrapper. An `[attachment: …]` label
 * is not an argument any command handler reads, and a second line of text is neither: a
 * command that took it would be answered with the first line alone and the rest of what
 * the user typed dropped. Two or more messages delivered together stay wrapped, because
 * that prompt opens with the first of them and no single line is the whole prompt.
 */
export function commandPrompt(users: ReadonlyArray<string>): string | undefined {
  if (users.length !== 1) return undefined
  const [line, ...extra] = blockLines(users[0] ?? "") ?? []
  const command = line?.trim()
  if (command === undefined) return undefined
  const name = COMMAND_LINE.exec(command)?.[1]?.toLowerCase()
  if (name === undefined || !COMMAND_NAMES.has(name)) return undefined
  // Only what the render added may follow the command: an attachment label is not an
  // argument a handler reads, and a blank line carries nothing to lose. Anything the user
  // typed below it would be dropped with the wrapper, so that block stays chat.
  return extra.every((rest) => rest.trim().length === 0 || ATTACHMENT_LABEL.test(rest.trim())) ? command : undefined
}

/**
 * A later turn: every newly admitted user input, in order, as one text block — except a
 * lone one that is one of Vibe's commands, which is the command line alone, because that
 * is the only shape Vibe reads as one (`commandPrompt`).
 */
export function followUp(users: ReadonlyArray<string>): string {
  return commandPrompt(users) ?? users.join("\n")
}

/**
 * Whether a replayed message is the tail of a seed that carries `lastUser` (§3.1).
 * The seed closes with its last block and the transcript tag, so a replay that ends
 * with both is that seed's own final message.
 */
export function seedEndsWith(replay: string, lastUser: string): boolean {
  return replay.endsWith(`${lastUser}\n${TRANSCRIPT_CLOSE}`)
}

/**
 * The visible notice a restarted session begins with (ARCHITECTURE §3.4). It is a real
 * text part, so the user sees why the next request is not cache-warm.
 */
export const NOTICE =
  "<opencode-notice>\n" +
  "The Vibe session was restarted because the conversation no longer extends the messages already " +
  "delivered to it, so the visible history was re-sent as plain text. The next request is not cached.\n" +
  "</opencode-notice>"

/**
 * The ACP `session/prompt` content for one turn: the rendered text, then the
 * images the runtime accepts, in one user message. ACP carries a prompt as an
 * array of blocks, so an image needs no marker, no path and no round trip.
 */
export function content(
  text: string,
  images: ReadonlyArray<ImageBlock> = [],
): Array<{ readonly type: "text"; readonly text: string } | ImageBlock> {
  return [{ type: "text", text }, ...images]
}
