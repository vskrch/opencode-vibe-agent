// The test harness: a scripted fake Vibe, a real contained child, and helpers to
// drive one turn without OpenCode.
//
// Everything is deterministic: the fake agent answers from its script, the
// permission assertion is a fake Effect, and no model or network is involved.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { Effect } from "effect"
import {
  Sessions,
  type DirectorySource,
  type HistorySource,
  type PermissionWatch,
  type RunInput,
  type SessionStore,
} from "../../src/acp/sessions.ts"
import type { Assert, AssertRequest } from "../../src/acp/permission.ts"
import type { FormBridge } from "../../src/acp/forms.ts"
import { toolSpecs } from "../../src/model/language-model.ts"
import { make as converter, type TurnEvent } from "../../src/model/convert.ts"
import type { SessionKind } from "../../src/config.ts"
import type { SpawnSeam } from "../../src/runtime/process.ts"

export const AGENT = join(import.meta.dir, "..", "fake", "agent.ts")

/**
 * The tool set every test request carries unless it says otherwise. `subagent` is the
 * real OpenCode 2.4.x tool name for delegation, so this is the shape a live request has.
 */
export const PASSED_TOOLS: readonly LanguageModelV3FunctionTool[] = [
  {
    type: "function",
    name: "subagent",
    description: "Spawns an agent in a child session to work on the specified task.",
    inputSchema: { type: "object", properties: { agent: { type: "string" }, prompt: { type: "string" } } },
  },
]

/** The private bridge script the harness points `mcpServers` at. */
export const BRIDGE_SCRIPT = join(import.meta.dir, "..", "..", "src", "bridge.mjs")

export interface LogEntry {
  readonly t: number
  readonly ev: string
  readonly [key: string]: unknown
}

export class MemoryStorage implements SessionStore {
  readonly values = new Map<string, unknown>()
  /** Set to make every write fail, as a storage domain that rejects writes does. */
  failWrites = false
  /** Fail every write after this many succeeded, as a domain that dies mid-turn. */
  failWritesAfter?: number
  /** Set to make the invalidation of a write that failed fail as well. */
  failRemoves = false
  /** A gate a test holds to keep a write pending, as a slow storage domain does. */
  holdSet?: () => Promise<void>
  private writes = 0
  async get(key: string): Promise<unknown> {
    return this.values.get(key)
  }
  async set(key: string, value: unknown): Promise<void> {
    if (this.holdSet) await this.holdSet()
    if (this.failWrites || (this.failWritesAfter !== undefined && this.writes >= this.failWritesAfter)) {
      throw new Error("the storage domain is unavailable")
    }
    this.writes += 1
    this.values.set(key, value)
  }
  async remove(key: string): Promise<void> {
    if (this.failRemoves) throw new Error("the storage domain is unavailable")
    this.values.delete(key)
  }
}

/**
 * A Job Object stand-in with a chosen membership. `terminate` empties it, so a
 * teardown that follows a retirement still confirms.
 */
export function fakeJob(initial: number | undefined) {
  let state = initial
  return {
    get active() {
      return state
    },
    instance: {
      active: () => state,
      terminate: () => {
        state = 0
      },
      close: () => {
        state = 0
      },
    },
  }
}

/** A fixture pid is alive when `kill(pid, 0)` says so. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code === "EPERM"
  }
}

/** What one assertion saw, so a test can inspect the exact host request. */
export interface Assertion {
  readonly input: AssertRequest
}

/** An assertion that allows, denies (typed failure) or is a plain rejection. */
export function allowing(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.sync(() => {
      seen.push({ input })
    })
}

/** An assertion that is registered as asked and then never answers. */
export function asking(seen: Assertion[] = []): Assert {
  return (input) =>
    Effect.suspend(() => {
      seen.push({ input })
      return Effect.never
    })
}

export const denying: Assert = () => Effect.fail(new Error("denied by a rule"))
export const rejecting: Assert = () => Effect.die(new Error("the user rejected the request"))
export const hanging: Assert = () => Effect.never

export interface HarnessOptions {
  /** The assertion the session runs; defaults to allow. */
  readonly assert?: Assert
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly storage?: MemoryStorage
  /** A containment factory, for the teardown cases. */
  readonly contain?: SpawnSeam["contain"]
  /** The session directory OpenCode reports; defaults to the harness cwd. */
  readonly directory?: DirectorySource
  /** The visible history OpenCode reports; defaults to none, as a first turn's would be. */
  readonly history?: HistorySource
  /** How long a cancel gets before the tree is retired. */
  readonly cancelSettleMs?: number
  /**
   * The host tools to bridge: absent leaves the bridge unattached, `[]` attaches it
   * automatic (whatever the request carried, minus Vibe's native equivalents), and a
   * non-empty array is an allowlist.
   */
  readonly hostTools?: readonly string[]
  /** The runtime that runs the bridge script; defaults to this process's own. */
  readonly bridgeBinary?: string
  /** A fixed endpoint name, so a test can occupy the path first. Absent means random. */
  readonly bridgeName?: string
  /** The host's pending-permission surface, for the unattended-ask path. */
  readonly permissionWatch?: PermissionWatch
  /** OpenCode's form surface; absent leaves elicitation off and `question` bridged. */
  readonly forms?: FormBridge
  /** How long a question waits; tests set a short bound where they need one. */
  readonly elicitationTimeoutMs?: number
}

export interface Harness {
  readonly dir: string
  readonly cwd: string
  readonly storage: MemoryStorage
  readonly sessions: Sessions
  readonly assertions: Assertion[]
  /** Session decisions, as the plugin's diagnostic sink would record them. */
  readonly events: Array<{ event: string; data?: Record<string, unknown> }>
  log(): LogEntry[]
  entries(event: string): LogEntry[]
  /** The ACP prompt text of every `session/prompt` the fake received. */
  prompts(): string[]
  /** The environment the child received, for the named variables only. */
  childEnv(): Record<string, string | null>
  /** Binds the bridge listener, when the harness has one, and reports a failed bind. */
  ready(): Promise<string | undefined>
  /** Opens a script `gate` step: the marker the fake holds on. */
  open(gate: string): void
  drive(options: DriveOptions): Promise<LanguageModelV3StreamPart[]>
  /** Runs one turn and returns the parts it emitted, even when the turn throws. */
  settle(options: DriveOptions): Promise<Settled>
  /** Runs one turn while exposing its parts as they arrive. */
  driveLive(options: DriveOptions): LiveTurn
  dispose(): Promise<void>
}

export interface DriveOptions {
  readonly prompt: LanguageModelV3Prompt
  readonly sessionID?: string
  readonly kind?: SessionKind
  readonly agent?: string
  readonly directory?: string
  readonly model?: string
  readonly thinking?: string
  readonly mode?: "ask" | "accept-edits" | "smart-approve" | "auto-approve"
  readonly signal?: AbortSignal
  /** The background-notification ids this request carries (§3.9). */
  readonly wakes?: readonly string[]
  /** The tools the host passes this request, as OpenCode's `options.tools` does. */
  readonly tools?: LanguageModelV3CallOptions["tools"]
}

/** One turn driven live: its parts so far, and its settled result. */
export interface LiveTurn {
  readonly parts: LanguageModelV3StreamPart[]
  readonly done: Promise<Settled>
}

/** A permission surface a test controls, as `ctx.permission` would be. */
export class MemoryPermissionWatch implements PermissionWatch {
  readonly replies: Array<{ sessionID: string; requestID: string; decision: string; message?: string }> = []
  async reply(sessionID: string, requestID: string, decision: "reject", message?: string): Promise<void> {
    this.replies.push({ sessionID, requestID, decision, ...(message === undefined ? {} : { message }) })
  }
}

export function harness(script: unknown, options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "vibe-adapter-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  const cwd = options.cwd ?? join(dir, "cwd")
  mkdirSync(cwd, { recursive: true })
  const storage = options.storage ?? new MemoryStorage()
  const assertions: Assertion[] = []
  const events: Array<{ event: string; data?: Record<string, unknown> }> = []
  // The user's own environment, plus the one variable the scrub must drop.
  const env: NodeJS.ProcessEnv = options.env ?? {
    ...process.env,
    MISTRAL_API_KEY: "synthetic-not-a-real-key",
  }
  // `[]` means automatic: a bridge is attached and advertises what the request carried.
  const hostTools = options.hostTools === undefined ? undefined : options.hostTools
  const sessions = new Sessions({
    launcher: {
      binary: process.execPath,
      args: [AGENT, scriptPath, logPath, dir],
      env,
      ...(options.contain === undefined ? {} : { seam: { contain: options.contain } }),
    },
    store: storage,
    assert: options.assert ?? allowing(assertions),
    directory: options.directory ?? (async () => cwd),
    history: options.history ?? (async () => []),
    ...(options.cancelSettleMs === undefined ? {} : { cancelSettleMs: options.cancelSettleMs }),
    ...(hostTools === undefined ? {} : { hostTools }),
    ...(hostTools === undefined
      ? {}
      : {
          bridge: {
            binary: options.bridgeBinary ?? process.execPath,
            script: BRIDGE_SCRIPT,
            ...(options.bridgeName === undefined ? {} : { name: options.bridgeName }),
          },
        }),
    ...(options.permissionWatch === undefined ? {} : { permissionWatch: options.permissionWatch }),
    ...(options.forms === undefined ? {} : { forms: options.forms }),
    ...(options.elicitationTimeoutMs === undefined ? {} : { elicitationTimeoutMs: options.elicitationTimeoutMs }),
    note: (event, data) => events.push(data === undefined ? { event } : { event, data }),
  })

  const log = (): LogEntry[] =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as LogEntry)

  // A host that is alive for the whole turn. The plugin's shutdown paths poll with
  // unref'd timers so a process exit is never delayed, and a test that outlives
  // every other handle would never see those polls advance: this is the handle.
  const host = setInterval(() => {}, 1_000)

  return {
    dir,
    cwd,
    storage,
    sessions,
    assertions,
    events,
    log,
    entries: (event) => log().filter((entry) => entry.ev === event),
    prompts: () =>
      log()
        .filter((entry) => entry.ev === "recv" && entry.method === "session/prompt")
        .map((entry) => promptText(entry.prompt)),
    childEnv: () => {
      const path = join(dir, "child-env.json")
      return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string | null>) : {}
    },
    ready: () => sessions.ready(),
    open: (gate) => writeFileSync(join(dir, gate), "open", "utf8"),
    drive: async (drive) => driveTurn(sessions, { ...drive, directory: drive.directory ?? cwd }),
    settle: (drive) => settleTurn(sessions, { ...drive, directory: drive.directory ?? cwd }),
    driveLive: (drive) => {
      const parts: LanguageModelV3StreamPart[] = []
      const done = settleTurn(sessions, { ...drive, directory: drive.directory ?? cwd }, parts)
      return { parts, done }
    },
    dispose: async () => {
      await sessions.dispose()
      clearInterval(host)
    },
  }
}

/** What one turn settled with: its stream parts and the error, if any. */
export interface Settled {
  readonly parts: LanguageModelV3StreamPart[]
  readonly error: unknown
}

/** Runs one turn and returns the stream parts the converter produced. */
export async function driveTurn(sessions: Sessions, options: DriveOptions): Promise<LanguageModelV3StreamPart[]> {
  const { parts, error } = await settleTurn(sessions, options)
  if (error !== undefined) throw error
  return parts
}

/** Runs one turn without throwing, so a failed turn's stream can be inspected. */
export async function settleTurn(
  sessions: Sessions,
  options: DriveOptions,
  sink?: LanguageModelV3StreamPart[],
): Promise<Settled> {
  const parts: LanguageModelV3StreamPart[] = sink ?? []
  const convert = converter()
  const input: RunInput = {
    sessionID: options.sessionID ?? "session-1",
    kind: options.kind ?? "primary",
    agent: options.agent ?? "build",
    model: options.model ?? "test-model",
    ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    prompt: options.prompt,
    tools: toolSpecs(options.tools ?? [...PASSED_TOOLS]),
    signal: options.signal ?? new AbortController().signal,
    ...(options.wakes === undefined ? {} : { wakes: options.wakes }),
    emit: (event: TurnEvent) => {
      for (const part of convert(event)) parts.push(part)
    },
  }
  let error: unknown
  try {
    await sessions.run(input)
  } catch (cause) {
    error = cause
  }
  return { parts, error }
}

function promptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ""
  return prompt.map((block) => (block as { text?: string }).text ?? "").join("\n")
}

export function userPrompt(text: string): LanguageModelV3Prompt {
  return [{ role: "user", content: [{ type: "text", text }] }]
}

export function systemPrompt(system: string, text: string): LanguageModelV3Prompt {
  return [
    { role: "system", content: system },
    { role: "user", content: [{ type: "text", text }] },
  ]
}

/** A two-turn conversation, as OpenCode would send it on the second request. */
export function conversation(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] }))
}

export function parts<T extends string>(list: readonly LanguageModelV3StreamPart[], type: T) {
  return list.filter((part) => part.type === type) as Array<Extract<LanguageModelV3StreamPart, { type: T }>>
}

export function text(list: readonly LanguageModelV3StreamPart[]): string {
  return parts(list, "text-delta")
    .map((part) => part.delta)
    .join("")
}

export function toolCalls(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-call")
}

export function toolResults(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "tool-result")
}

export function finish(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "finish")[0]
}

export function errors(list: readonly LanguageModelV3StreamPart[]) {
  return parts(list, "error")
}

/** Waits for a condition the fake's file log can prove, or fails the test. */
export async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
