// Turn events → AI SDK v3 stream parts, and Vibe's cumulative usage → one turn's
// usage (ARCHITECTURE §3.6).
//
// Text and reasoning stream as they arrive. A Vibe tool call becomes one
// provider-executed `tool-call` part the first time its id and input are known,
// and one `tool-result` or error when it reaches a terminal state; the call
// tracker in `acp/sessions.ts` owns that bookkeeping. A bridged host tool is
// different: its `host-call` part leaves `providerExecuted` unset and the turn
// finishes with `tool-calls`, so OpenCode executes the native tool itself.
//
// The `usage_update` `_meta` counters are **cumulative for the session** (P2:
// `used: 28237` for a 3-token reply), so a turn's output is the difference from the
// baseline taken at `session/new` or `session/load`. `PromptResponse.usage` is not a
// second view of that state: it is the turn's own delta, because Vibe subtracts the
// turn's `at_start` before answering (`vibe/acp/agent.py:1906-1914`). Counters that
// are absent stay absent rather than becoming zero, and a counter that went backwards
// is a reset, not a negative delta.
//
// Input is not a difference of the same kind. OpenCode shows context occupancy
// from one message's token sum and compacts on that number, so its own Claude
// Agent provider reports the **final** call's input there and sums only the
// output (`packages/core/src/plugin/provider/claude-agent/language-model/usage.ts`;
// ARCHITECTURE §3.6). Vibe's cumulative prompt counter counts every call's prompt, so its
// turn delta would present a whole turn of consumption as one context — the
// 9.5M-of-1M reading. The final call's prompt therefore comes from the two
// snapshots that bracket it, and only when Vibe's own `used` measurement
// confirms the bracket is exactly one call.
//
// Both ACP sources carry the same counters in different frames. `PromptResponse.usage`
// is Vibe's `runtime.stats.token_usage` for that turn (`usage.inputTokens =
// input_tokens`, `cachedReadTokens = cached_input_tokens`), and the `_meta` of a
// `usage_update` carries them cumulatively per step; a fresh session's first turn ends
// at exactly the same numbers in both (recorded acceptance runs, e.g. response
// `inputTokens 172295 / outputTokens 300 / cachedReadTokens 107136` against
// `_meta promptTokens 172295 / completionTokens 300 / cachedTokens 107136`).
//
// A cache read is a **part of** the input on both sides: Vibe's per-reply counts
// say so ("the cached and cache-written input are part of the input",
// `vibe/completion_profile/formats.py:160-176`), its usage model refuses
// `cached_input_tokens > input_tokens` (`protocol.py:914-932`), and the Anthropic
// format even adds cache reads and cache writes into `input_tokens` through
// `extra_input` (`formats.py:105-114,196-216`). This is why a live row can show a
// cache read larger than the input OpenCode displays: OpenCode stores the
// **non-cached** part as `tokens.input` (`core/src/session/usage.ts:11-20`,
// `input: safe(usage?.nonCachedInputTokens)`) and the cached part as
// `tokens.cache.read`, so `input 69519 / cache.read 499712` in one turn means a
// prompt of 569231 tokens, not a counter that exceeds its own total.

import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"
import { PROVIDER_ID } from "../config.ts"

export type FinishReason = "stop" | "length" | "tool-calls" | "other"

export type TurnEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool-call"; readonly id: string; readonly tool: string; readonly input: unknown }
  | {
      readonly type: "host-call"
      readonly id: string
      readonly tool: string
      readonly input: unknown
    }
  | {
      readonly type: "tool-result"
      readonly id: string
      readonly tool: string
      readonly text: string
      readonly isError: boolean
    }
  | { readonly type: "usage"; readonly usage: LanguageModelV3Usage; readonly contextTokens?: number }
  | {
      readonly type: "finish"
      readonly reason: FinishReason
      readonly raw: string | undefined
      readonly contextTokens?: number
    }

export const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
}

/** The counters Vibe reports, cumulative per session when unmodified. */
export interface Counts {
  readonly input?: number
  readonly cached?: number
  readonly output?: number
}

export function make(): (event: TurnEvent) => LanguageModelV3StreamPart[] {
  let block: { kind: "text" | "reasoning"; id: string } | undefined
  let counter = 0
  let usage: LanguageModelV3Usage = EMPTY_USAGE
  let contextTokens: number | undefined
  let finished = false

  function close(): LanguageModelV3StreamPart[] {
    if (!block) return []
    const closed: LanguageModelV3StreamPart = { type: `${block.kind}-end`, id: block.id }
    block = undefined
    return [closed]
  }

  function open(kind: "text" | "reasoning"): LanguageModelV3StreamPart[] {
    if (block?.kind === kind) return []
    const parts = close()
    block = { kind, id: `${kind}-${++counter}` }
    parts.push({ type: `${kind}-start`, id: block.id })
    return parts
  }

  return (event) => {
    if (finished) return []
    switch (event.type) {
      case "text": {
        if (event.text.length === 0) return []
        const parts = open("text")
        parts.push({ type: "text-delta", id: block!.id, delta: event.text })
        return parts
      }
      case "reasoning": {
        if (event.text.length === 0) return []
        const parts = open("reasoning")
        parts.push({ type: "reasoning-delta", id: block!.id, delta: event.text })
        return parts
      }
      case "tool-call": {
        // The host must not execute this: Vibe did, under OpenCode's approval.
        return [
          ...close(),
          {
            type: "tool-call",
            toolCallId: event.id,
            toolName: event.tool,
            input: JSON.stringify(event.input ?? {}),
            providerExecuted: true,
          },
        ]
      }
      case "host-call": {
        // A bridged host tool: `providerExecuted` stays unset, so OpenCode's
        // own dispatch runs the native tool (the runner's filter is
        // origin-agnostic), and the turn ends with `tool-calls` so the host
        // executes it before the next request (ARCHITECTURE §4.6).
        return [
          ...close(),
          {
            type: "tool-call",
            toolCallId: event.id,
            toolName: event.tool,
            input: JSON.stringify(event.input ?? {}),
          },
        ]
      }
      case "tool-result": {
        return [
          ...close(),
          {
            type: "tool-result",
            toolCallId: event.id,
            toolName: event.tool,
            result: event.text,
            isError: event.isError,
          },
        ]
      }
      case "usage": {
        usage = event.usage
        if (event.contextTokens !== undefined) contextTokens = event.contextTokens
        return []
      }
      case "finish": {
        finished = true
        const ctx = event.contextTokens ?? contextTokens
        const part: LanguageModelV3StreamPart =
          ctx === undefined
            ? { type: "finish", finishReason: { unified: event.reason, raw: event.raw }, usage }
            : {
                type: "finish",
                finishReason: { unified: event.reason, raw: event.raw },
                usage,
                providerMetadata: { [PROVIDER_ID]: { contextTokens: ctx } },
              }
        return [...close(), part]
      }
    }
  }
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function counted(...values: Array<readonly [keyof Counts, unknown]>): Counts {
  const counts: Record<string, number> = {}
  for (const [key, value] of values) {
    const parsed = number(value)
    if (parsed !== undefined) counts[key] = parsed
  }
  return counts as Counts
}

/**
 * `PromptResponse.usage` (P2: `{inputTokens, outputTokens, totalTokens}`, with
 * `cachedReadTokens` absent when zero). It is the turn's own delta, not a session
 * snapshot: the same turn's `usage_update` carries the counters it was taken from.
 * `undefined` when nothing was reported.
 */
export function countsFromResponse(value: unknown): Counts | undefined {
  if (!value || typeof value !== "object") return undefined
  const usage = value as Record<string, unknown>
  const counts = counted(
    ["input", usage.inputTokens],
    ["cached", usage.cachedReadTokens],
    ["output", usage.outputTokens],
  )
  return counts.input === undefined && counts.output === undefined && counts.cached === undefined
    ? undefined
    : counts
}

/** A `usage_update` notification, whose `_meta` carries the cumulative counters (P2). */
export function countsFromUpdate(update: Record<string, unknown>): Counts | undefined {
  const meta = (update._meta ?? {}) as Record<string, unknown>
  const counts = counted(
    ["input", meta.promptTokens],
    ["cached", meta.cachedTokens],
    ["output", meta.completionTokens],
  )
  return counts.input === undefined && counts.output === undefined ? undefined : counts
}

/**
 * `usage_update.used`: Vibe's own measurement of its newest model call, which is
 * that call's input plus its output
 * (`vibe/app_server/_unified_harness_backend_adapter.py:19252-19261`). Vibe
 * states there that the cumulative counters are not a substitute, because they
 * "count every call's prompt and climb past the window on its own".
 *
 * `0` is Vibe reporting no measured call — `_snapshot_stats` maps an unmeasured
 * context to zero — so it is not an empty context and never anchors a split.
 */
export function contextFromUpdate(update: Record<string, unknown>): number | undefined {
  const used = number(update.used)
  return used === undefined || used === 0 ? undefined : used
}

/** Whether two snapshots carry the same counters, so a repeat says nothing new. */
export function sameCounts(left: Counts, right: Counts): boolean {
  return left.input === right.input && left.cached === right.cached && left.output === right.output
}

/** A counter's increase, or `undefined` when absent or backwards (a reset, not a delta). */
function forward(cumulative: number | undefined, previous: number | undefined): number | undefined {
  if (cumulative === undefined || previous === undefined) return undefined
  return cumulative >= previous ? cumulative - previous : undefined
}

/**
 * The final inference call's prompt, from the two snapshots that bracket it.
 *
 * Vibe does not promise one `usage_update` per model call, so a delta between
 * two snapshots is only that call's when it reproduces `used`, which measures
 * exactly that call. A coalesced or missing snapshot then fails the check and
 * the split stays unknown instead of being guessed. `used` anchors the check;
 * the split itself always comes from the counters, never from `used`.
 */
function finalCall(
  cumulative: Counts,
  previous: Counts,
  context: number | undefined,
): { readonly prompt: number; readonly cached?: number } | undefined {
  if (context === undefined) return undefined
  const prompt = forward(cumulative.input, previous.input)
  const output = forward(cumulative.output, previous.output)
  if (prompt === undefined || output === undefined || prompt + output !== context) return undefined
  return { prompt, cached: forward(cumulative.cached, previous.cached) }
}

/** The AI SDK's shape for one set of counters. */
function usageOf(counts: Counts): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: counts.input,
      // A cache read is part of the prompt. A `cached` above `input` would
      // contradict a counter Vibe itself refuses to produce, so the split stays
      // unknown instead of being clamped to a zero nobody reported.
      noCache:
        counts.input === undefined || counts.cached === undefined || counts.cached > counts.input
          ? undefined
          : counts.input - counts.cached,
      cacheRead: counts.cached,
      cacheWrite: undefined,
    },
    // Vibe reports one output count. Labelling all of it `text` would be a claim
    // about a split it never made, so only the total is reported.
    outputTokens: { total: counts.output, text: undefined, reasoning: undefined },
  }
}

/**
 * A fresh cumulative snapshot, with every counter it leaves out taken from the
 * previous one. A counter an update does not mention says nothing new about it —
 * `cachedReadTokens` is omitted when it is zero, so reading that omission as "the
 * session now has no cache reads" would drop the baseline for a counter that did
 * not move, and the next turn would report the whole session's cache reads as its
 * own. A counter that is genuinely reset shows up as a smaller number, which the
 * delta already treats as a reset.
 */
export function carryCounters(fresh: Counts | undefined, previous: Counts | undefined): Counts | undefined {
  if (fresh === undefined) return previous
  if (previous === undefined) return fresh
  const carried: Record<string, number> = {}
  for (const key of ["input", "cached", "output"] as const) {
    const value = fresh[key] ?? previous[key]
    if (value !== undefined) carried[key] = value
  }
  return carried as Counts
}

/** One counter's delta, or `undefined` when either side is unknown. */
function delta(cumulative: number | undefined, baseline: number | undefined): number | undefined {
  if (cumulative === undefined) return undefined
  if (baseline === undefined) return cumulative
  // A counter below its baseline is a reset, so the whole count is this turn's.
  return cumulative >= baseline ? cumulative - baseline : cumulative
}

/**
 * One turn's usage in the shape OpenCode reads.
 *
 * OpenCode shows context occupancy from one assistant message's
 * `input + output + reasoning + cache.read + cache.write`
 * (`packages/tui/src/util/session.ts:46-60`, `packages/client/src/solid/usage.ts:8-21`)
 * and compacts on the same anchor
 * (`packages/core/src/session/compaction.ts:1178-1202`). Its own Claude Agent
 * provider reports occupancy the only way that shape allows: the final call's
 * input, with output summed across the turn
 * (`packages/core/src/plugin/provider/claude-agent/language-model/usage.ts:44-55`,
 * "Context occupancy is the last API call's input, not the sum of repeated
 * contexts").
 *
 * This reports the same two things from Vibe's counters: the final inference
 * call's prompt and cache read, and the turn's accumulated output. The prompt is
 * the delta between the two snapshots that bracket that call, accepted only when
 * `used` confirms it; otherwise it stays unknown. `cacheWrite` stays unknown
 * because Vibe reports no cache-write counter, and a counter that is absent or
 * went backwards stays unknown rather than becoming a zero.
 *
 * The consequence is documented, not worked around: input and cache consumption
 * summed over a turn cannot travel alongside occupancy through this interface,
 * so the input side describes the last call. OpenCode's own interface offers one
 * field for both.
 */
export function lastCallUsage(
  cumulative: Counts | undefined,
  previous: Counts | undefined,
  context: number | undefined,
  baseline: Counts | undefined,
): LanguageModelV3Usage | undefined {
  if (cumulative === undefined) return undefined
  const final = previous === undefined ? undefined : finalCall(cumulative, previous, context)
  const counts: Counts = {
    ...(final === undefined
      ? {}
      : { input: final.prompt, ...(final.cached === undefined ? {} : { cached: final.cached }) }),
    // Output does not repeat from call to call, so the turn's growth is its own.
    ...(cumulative.output === undefined ? {} : { output: delta(cumulative.output, baseline?.output) }),
  }
  if (counts.input === undefined && counts.output === undefined) return undefined
  return usageOf(counts)
}

/**
 * The reply's own counters alone: what a turn consumed when it reported no snapshot,
 * so nothing brackets a final call and only the output it measured can be reported.
 */
export function outputUsage(counts: Counts | undefined): LanguageModelV3Usage | undefined {
  return counts?.output === undefined ? undefined : usageOf({ output: counts.output })
}

/**
 * Vibe's `stopReason` in the AI SDK's vocabulary. Every deliberate ending is a
 * `stop` for the host: `other` reads as an unknown reason there and is reported
 * as a provider failure.
 */
export function finishReason(stopReason: string | undefined): FinishReason {
  switch (stopReason) {
    case "end_turn":
    case "cancelled":
    case "refusal":
    case "max_turn_requests":
      return "stop"
    case "max_tokens":
      return "length"
    default:
      return "other"
  }
}
