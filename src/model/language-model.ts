// `LanguageModelV3` for vibe-agent (ARCHITECTURE §3.2, §3.3, §3.8).
//
// Streaming only, like claude-agent. `doStream` reads the provider-scoped headers
// the plugin's `model.request` hook wrote — the request kind, the effective agent
// and the live generation — plus the session id core sets on every request itself,
// and runs one turn on the runtime that generation owns. A request without them,
// with a kind this adapter does not serve, or with a generation no live plugin backs
// fails closed: no child is started.
//
// The generation is why this model holds no runtime of its own: OpenCode caches one
// of these per location and reuses it after a plugin reload, so a captured runtime
// would be a disposed one. It is resolved per request instead.

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import {
  AGENT_HEADER,
  KIND_HEADER,
  PLACEHOLDER_TEXT,
  PROVIDER_ID,
  ROUTE_HEADER,
  SESSION_HEADER,
  UTILITY_SETTING,
  WAKE_CHANNEL,
  parseKind,
  parseMode,
  type PlaceholderID,
} from "../config.ts"
import type { BridgeTool } from "../acp/bridge.ts"
import type { RunInput, Sessions } from "../acp/sessions.ts"
import { resolve } from "../runtime/router.ts"
import { make as converter } from "./convert.ts"

/**
 * Why a request cannot run although its headers are complete: the plugin that
 * served the model has been reloaded and the cached model outlived it.
 */
const NO_GENERATION =
  "vibe-agent: no live plugin generation backs this request, because OpenCode keeps a cached Vibe model after the " +
  "plugin that served it was reloaded, and nothing was sent to Vibe: reload the location or restart OpenCode to " +
  "recover it."

export class VibeLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = PROVIDER_ID
  readonly supportedUrls: Record<string, RegExp[]> = {}
  readonly modelId: string

  constructor(modelId: string) {
    this.modelId = modelId
  }

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error(
      "vibe-agent: this provider streams only, so a non-streaming request is refused. Vibe keeps its own " +
        `title and compaction, and OpenCode runs both on a model of its own: point ${UTILITY_SETTING.title} and ` +
        `${UTILITY_SETTING.compaction} in your OpenCode configuration. Nothing was sent to Vibe.`,
    )
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // A resolution failure still registers a model, so a user can select something and
    // read the fix in both surfaces (D8). Nothing is spawned: the answer is the command.
    // SAFETY: `doStream` only refuses with a placeholder model id, which is a key here.
    const answer = PLACEHOLDER_TEXT[this.modelId as PlaceholderID]
    if (answer !== undefined) return { stream: placeholderAnswer(answer) }
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const routed = route(options.headers ?? {})
    if ("refusal" in routed) return { stream: refused(routed.refusal) }
    return { stream: this.stream(options, routed.sessions, signal, abort) }
  }

  /** One turn on the runtime the request routed to. */
  private stream(
    options: LanguageModelV3CallOptions,
    sessions: Sessions,
    signal: AbortSignal,
    abort: AbortController,
  ): ReadableStream<LanguageModelV3StreamPart> {
    const headers = options.headers ?? {}
    const settings = providerOptions(options.providerOptions?.[PROVIDER_ID])
    const controller = new StreamController()
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (start) => {
        start.enqueue({ type: "stream-start", warnings: [] })
        const convert = converter()
        // The one stream hand-off: a parked bridged call ends this request's
        // stream at once, at its `tool-calls` finish — the only finish reason
        // the park injects, `finishReason` never maps to it — so the host ends
        // the step and issues the continuation. The turn itself keeps running:
        // its later emissions are dropped here until `continueTurn` rebinds the
        // turn's sink to the continuation request's stream, and its completion
        // closes the stream only while this one is still open.
        const close = () => {
          if (controller.closed) return
          controller.closed = true
          start.close()
        }
        const input: RunInput = {
          sessionID: headers[SESSION_HEADER]!,
          agent: headers[AGENT_HEADER]!,
          kind: parseKind(headers[KIND_HEADER])!,
          model: this.modelId,
          ...(settings.thinking === undefined ? {} : { thinking: settings.thinking }),
          mode: parseMode(settings.mode),
          prompt: options.prompt,
          tools: toolSpecs(options.tools),
          signal,
          ...(settings.wakes === undefined ? {} : { wakes: settings.wakes }),
          emit: (event) => {
            if (controller.cancelled || controller.closed) return
            for (const part of convert(event)) start.enqueue(part)
            if (event.type === "finish" && event.reason === "tool-calls") close()
          },
        }
        controller.task = sessions.run(input).then(
          () => {
            if (!controller.cancelled) close()
          },
          (error) => {
            if (controller.cancelled || controller.closed) return
            start.enqueue({ type: "error", error })
            close()
          },
        )
      },
      cancel: () => {
        controller.cancelled = true
        abort.abort()
        return controller.task
      },
    })
    return stream
  }
}

/**
 * The tools the host offered, as the bridge advertises them. Provider tools are not
 * callable through MCP and are skipped; nothing else is interpreted, because the
 * schemas are the host's own.
 */
export function toolSpecs(tools: LanguageModelV3CallOptions["tools"]): BridgeTool[] {
  const specs: BridgeTool[] = []
  for (const tool of tools ?? []) {
    if (tool.type !== "function" || tool.name.length === 0) continue
    specs.push({
      name: tool.name,
      ...(typeof tool.description === "string" && tool.description.length > 0 ? { description: tool.description } : {}),
      ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
    })
  }
  return specs
}

/** What one request runs on, or the reason it cannot run at all. */
type Routed = { readonly sessions: Sessions } | { readonly refusal: string }

/** The ingress decision: complete headers of a live generation, or a refusal. */
function route(headers: Record<string, string | undefined>): Routed {
  const refusal = refuse(headers)
  if (refusal !== undefined) return { refusal }
  const sessions = resolve(headers[ROUTE_HEADER])
  if (sessions === undefined) return { refusal: NO_GENERATION }
  return { sessions }
}

/** Why a request carries no usable ingress, or `undefined` when it does. */
function refuse(headers: Record<string, string | undefined>): string | undefined {
  if (!headers[SESSION_HEADER]) return "vibe-agent: the request carries no OpenCode session id, so it is refused"
  if (!parseKind(headers[KIND_HEADER])) {
    return "vibe-agent: the request carries no valid request kind, so it is refused"
  }
  if (!headers[AGENT_HEADER]) return "vibe-agent: the request carries no agent binding, so it is refused"
  return undefined
}

/** A request that never runs: one error part and one finish, then the end. */
function refused(message: string): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start: (start) => {
      start.enqueue({ type: "error", error: new Error(message) })
      start.enqueue(finishQuietly())
      start.close()
    },
  })
}

/**
 * The answer a placeholder model streams (D8): one text block and a clean `stop`, so the
 * host renders it as the assistant's reply in the TUI and the GUI alike. Deliberately not
 * `refused()`: an `error` part fails the step, and a failure shows no sentence to copy.
 */
function placeholderAnswer(text: string): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start: (start) => {
      start.enqueue({ type: "stream-start", warnings: [] })
      start.enqueue({ type: "text-start", id: "placeholder" })
      start.enqueue({ type: "text-delta", id: "placeholder", delta: text })
      start.enqueue({ type: "text-end", id: "placeholder" })
      start.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
      })
      start.close()
    },
  })
}

/**
 * The model options this provider reads, out of `providerOptions["vibe-agent"]`:
 * `thinking` is the model variant OpenCode selected (`Model.VariantID` with
 * `settings: { thinking }`) and `mode` is the approval policy of §4.4, so both
 * are settable per OMO agent through OpenCode's model options. `wakes` is the
 * wake channel (§3.9): the background-notification ids the `context` hook
 * attached to this very request, which only exist when `hostTools` is on.
 */
export function providerOptions(value: unknown): { thinking?: string; mode?: string; wakes?: string[] } {
  if (!value || typeof value !== "object") return {}
  const record = value as Record<string, unknown>
  const channel = record[WAKE_CHANNEL] as { notifications?: unknown } | undefined
  const notifications = Array.isArray(channel?.notifications)
    ? channel.notifications.filter((id): id is string => typeof id === "string" && id.length > 0)
    : []
  return {
    ...(typeof record.thinking === "string" && record.thinking.length > 0 ? { thinking: record.thinking } : {}),
    ...(typeof record.mode === "string" && record.mode.length > 0 ? { mode: record.mode } : {}),
    ...(notifications.length > 0 ? { wakes: notifications } : {}),
  }
}

class StreamController {
  cancelled = false
  /** Set once the stream has been closed, so a late close never throws. */
  closed = false
  task: Promise<void> = Promise.resolve()
}

function finishQuietly(): LanguageModelV3StreamPart {
  return {
    type: "finish",
    finishReason: { unified: "error", raw: "refused" },
    usage: {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    },
  }
}
