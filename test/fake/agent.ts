// A scripted fake ACP agent for the deterministic tests.
//
// It speaks ACP JSON-RPC over stdio for the methods this provider uses, and it is
// deterministic: no model, no network. Every received method is appended to the
// log, and the child environment is recorded for **named variables only** — a
// credential scrub is asserted by name, never by dumping what the child received.
//
// Usage: bun test/fake/agent.ts <script.json> <log.jsonl> <stateDir>
//
// Script shape (all fields optional):
//   {
//     "models": [{ "id": "m1", "name": "Model 1", "thinking": ["low","high"] }],
//     "initialModels": ["m1"],        // advertised before the first model write
//     "identity": { "id": "user-1" }, // _identity/read answer
//     "account": { "status": "ready", "plan": { "kind": "chat", ... }, ... },
//     "accountByModel": { "m1": { ... } },  // _account/read answer for the *current* model
//     "failIdentity": true,           // _identity/read answers an error
//     "failAccount": true,            // _account/read answers an error
//     "onCancel": "hang" | "answer",  // what a running prompt does when cancelled
//     "stallInitializeMs": 50,        // delay the handshake (fence during startup)
//     "modeSelectsModel": "m2",       // a mode write also selects this model
//     "inheritForeign": { "model": "m2", "thinking": "high" },
//                                     // what another process saved in the shared
//                                     // configuration, reported to a session that
//                                     // has not written that field itself
//     "silent": true,                  // take a prompt without echoing it: Vibe echoes a
//                                      // prompt as `user_message_chunk` only to its VS Code
//                                      // client, so for this plugin a silent fake is the
//                                      // realistic one for the window where no acceptance
//                                      // evidence exists yet
//     "deafCancel": true,              // ignore `session/cancel` until the turn is
//                                      // running, as Vibe does while no turn is active
//                                      // (vibe/acp/session.py:40-43); the dropped cancel
//                                      // is logged as `cancel-dropped`
//     "echoGate": "turn-running",      // hold the acceptance echo until that marker
//                                      // exists, so a test owns the window before the
//                                      // turn is running instead of racing it; an array
//                                      // names one per prompt, `null` echoing at once
//     "staleTurn": { "refusals": 2, "teardown": [ update, ... ] },
//                                      // the turn a crash left running: after
//                                      // `session/load` every prompt is refused with
//                                      // "A turn is already running" (-32603) until a
//                                      // `session/cancel`, then `refusals` more are
//                                      // refused before one is accepted; "always" is a
//                                      // turn that never settles. The cancel also sends
//                                      // that abandoned turn's `teardown` updates, as
//                                      // the runtime's unsolicited forwarder does for a
//                                      // turn no prompt waits on
//     "history": true,                 // keep a real user-message journal: prompts get
//                                      // ids, and session/load, session/fork and the
//                                      // _rewind extensions operate on that journal
//     "trust": "trusted",              // `_meta.workspace_trust.status` on session/new and
//                                      // session/load (`"session"`, `"untrusted"`, …);
//                                      // absent leaves `_meta` off entirely
//     "load": { "error": "…", "replay": [ step, ... ], "usageAfterReply": true,
//               "trust": "untrusted" },  // the load's own status, when it differs; a
//                                      // `replay` replaces the journal this fixture wrote
//     "turns": [[ step, ... ], ...],  // one step list per session/prompt that reaches the
//                                     // model, in order: a command takes none
//     "lateUsage": [ { ... } ]        // one usage_update per prompt, after its reply,
//                                     // as Vibe's fire-and-forget send can arrive
//   }
//
// The history is the fixture's own: a prompt it accepts is journalled, and
// `session/load` replays that journal — the user message under the id its echo carried.
// A prompt that is exactly one of the command lines this provider sends bare is executed
// by the runtime's command handler instead: it answers, takes no model turn, and never
// becomes a user message in the history, so it is not in what a load replays
// (vibe/acp/commands/controller.py:123-135).
//
// Step shape:
//   { "text": "..." } | { "thought": "..." }
//   { "accept": "...", "messageId": "u1" }  // the user's own message, as Vibe
//                                     journals it when it accepts a prompt and
//                                     replays it on `session/load`
//   { "call": { "id": "c1", "tool": "read_file", "input": { "filePath": "a" },
//               "status": "completed", "text": "ok", "rawOutput": { "output": "…" } } }
//   { "update": { "id": "c1", "status": "completed", "text": "ok" } }
//   { "plan": [ { "content": "…", "status": "in_progress", "priority": "high" } ] }
//                                  // one `plan` notification: Vibe's todo list
//   { "profile": { "model": "m2", "mode": "auto-approve" } }  // unsolicited switch
//   { "usage": { "promptTokens": 10, "completionTokens": 2 } }
//   { "retrying": { "category": "rate_limit", "detail": "slow down" } }
//                                  // Vibe's `_session/retrying` extension notice; its
//                                  // `sessionId` defaults to the session being prompted
//   { "permission": { "id": "c1", "scope": ["outside_directory"] } }
//   { "permissions": [{ "id": "c1" }, { "id": "c2" }] }   // concurrent asks
//   { "backgroundPermission": { "id": "c1" } }            // ask, without waiting
//   { "mcpCall": { "server": "opencode-host", "tool": "subagent", "input": {…} } }
//                                  // send tools/call to a spawned MCP server and
//                                  // await its answer (blocks the step, as Vibe's
//                                  // own bridged call blocks its turn)
//   { "mcpCallAsync": { … } }       // the same, without awaiting
//   { "mcpKill": true | "name" }    // kill the spawned MCP server, closing its
//                                  // transport to the plugin mid-call
//   { "failPrompt": "message", "failCode": -32603 }  // answer the in-flight prompt with
//                                  // an error carrying that code (default -32000)
//   { "spawnDescendant": "pid-file" }  // start a grandchild that outlives this one
//   { "exit": 1 }                   // die now, as a crashed runtime does
//   { "gate": "turn-may-end" }      // hold here until the test writes that marker
//                                     // under the state directory, then continue
//   { "afterMs": 20 } | { "stop": "cancelled" }

import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"

/** One `session/request_permission` the script asks for. */
interface Ask {
  readonly id?: string
  readonly options?: ReadonlyArray<{ readonly optionId: string; readonly kind?: string; readonly name?: string }>
  /** Scopes put on the grant options' `_meta.required_permissions`, as Vibe does. */
  readonly scope?: ReadonlyArray<string>
}

/** One `tools/call` the script sends to an MCP server spawned from `mcpServers`. */
interface McpCall {
  readonly server?: string
  readonly tool: string
  readonly input?: unknown
}

/** An MCP server the fake spawns from a session's `mcpServers`, as Vibe does. */
interface McpChild {
  readonly name: string
  readonly child: ReturnType<typeof Bun.spawn>
  readonly stdin: { write(chunk: string): unknown }
  readonly waiting: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>
  nextId: number
  buffer: string
}

const mcps = new Map<string, McpChild>()

/** Sends one JSON-RPC request to a spawned MCP server and awaits its answer. */
function mcpRequest(mcp: McpChild, method: string, params: unknown): Promise<unknown> {
  const id = mcp.nextId++
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      mcp.waiting.delete(id)
      reject(new Error(`${method} timed out`))
    }, 20_000)
    timer.unref?.()
    mcp.waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

function mcpNotify(mcp: McpChild, method: string, params: unknown): void {
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n")
}

/**
 * Spawns every server a `session/new` / `session/load` declares and runs the
 * MCP handshake Vibe runs: `initialize`, `notifications/initialized`,
 * `tools/list`. The tools the bridge advertises are logged, so a test can
 * prove what Vibe was offered.
 */
function mcpSpawnAll(servers: unknown): void {
  if (!Array.isArray(servers)) return
  for (const server of servers as ReadonlyArray<Record<string, unknown>>) {
    const name = String(server.name ?? "mcp")
    if (mcps.has(name)) continue
    const command = String(server.command ?? "")
    const args = Array.isArray(server.args) ? server.args.map(String) : []
    const env: Record<string, string> = { ...process.env } as Record<string, string>
    if (Array.isArray(server.env)) {
      for (const entry of server.env as ReadonlyArray<Record<string, unknown>>) {
        env[String(entry.name)] = String(entry.value)
      }
    }
    const child = Bun.spawn([command, ...args], { cwd: stateDir, env, stdio: ["pipe", "pipe", "pipe"] })
    const stdin = child.stdin
    if (!stdin || typeof stdin === "number") {
      log({ ev: "mcp-error", name, error: "the spawned server has no stdin pipe" })
      continue
    }
    const mcp: McpChild = { name, child, stdin, waiting: new Map(), nextId: 1, buffer: "" }
    mcps.set(name, mcp)
    log({ ev: "mcp-spawn", name, command, args, pid: child.pid })
    void (async () => {
      try {
        const decoder = new TextDecoder()
        for await (const chunk of child.stdout) {
          mcp.buffer += decoder.decode(chunk, { stream: true })
          let index = mcp.buffer.indexOf("\n")
          while (index >= 0) {
            const line = mcp.buffer.slice(0, index).trim()
            mcp.buffer = mcp.buffer.slice(index + 1)
            if (line.length > 0) {
              let message: Record<string, unknown>
              try {
                message = JSON.parse(line) as Record<string, unknown>
              } catch {
                message = {}
              }
              const id = message.id
              if (typeof id === "number" && (message.result !== undefined || message.error !== undefined)) {
                const waiter = mcp.waiting.get(id)
                mcp.waiting.delete(id)
                if (waiter) {
                  if (message.error !== undefined) waiter.reject(new Error(JSON.stringify(message.error)))
                  else waiter.resolve(message.result)
                }
              }
            }
            index = mcp.buffer.indexOf("\n")
          }
        }
      } catch {
        // The server died; its pending calls time out.
      }
    })()
    void (async () => {
      const decoder = new TextDecoder()
      for await (const chunk of child.stderr) {
        appendFileSync(join(stateDir, `mcp-${name}.stderr.log`), decoder.decode(chunk, { stream: true }))
      }
    })().catch(() => {})
    void (async () => {
      try {
        await mcpRequest(mcp, "initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "fake-vibe", version: "0.0.0" },
        })
        mcpNotify(mcp, "notifications/initialized", {})
        // SAFETY: the MCP `tools/list` answer is the `{ tools: [...] }` this server wrote.
        const tools = (await mcpRequest(mcp, "tools/list", {})) as
          | { tools?: ReadonlyArray<{ name?: string; description?: string; inputSchema?: unknown }> }
          | undefined
        log({
          ev: "mcp-tools",
          name,
          tools: (tools?.tools ?? []).map((tool) => String(tool.name)),
          // The description each tool carries, so a test can prove how the bridge
          // introduces a tool to the model, not only that it is listed.
          descriptions: Object.fromEntries(
            (tools?.tools ?? [])
              .filter((tool) => typeof tool.description === "string")
              .map((tool) => [String(tool.name), String(tool.description)]),
          ),
          // The schema each tool was listed with: what the model calls it through, so a
          // test can prove the host's own schema survived the crossing.
          schemas: Object.fromEntries((tools?.tools ?? []).map((tool) => [String(tool.name), tool.inputSchema])),
        })
      } catch (error) {
        log({ ev: "mcp-error", name, error: String(error) })
      }
    })()
  }
}

/** The one MCP server to call, by name or the only one spawned. */
function mcpPick(server: string | undefined): McpChild | undefined {
  if (server !== undefined) return mcps.get(server)
  return mcps.values().next().value as McpChild | undefined
}

interface Step {
  readonly text?: string
  readonly thought?: string
  /** Vibe's copy of the user's message: what it accepted, and what it replays. */
  readonly accept?: string
  /** The journal entry an `accept` step belongs to, shared by its chunks. */
  readonly messageId?: string
  readonly call?: {
    readonly id: string
    readonly tool: string
    readonly input?: unknown
    readonly status?: string
    /** Display content of the announcement, as a terminal-first tool call carries it. */
    readonly text?: string
    /** `rawOutput` of the announcement: a string, or a shell's stdout/stderr/output. */
    readonly rawOutput?: unknown
  }
  readonly update?: {
    readonly id: string
    readonly status?: string
    readonly text?: string
    readonly error?: string
    readonly withInput?: { readonly tool: string; readonly input: unknown }
  }
  /**
   * One `plan` notification: the todo list Vibe keeps for the turn. Every entry
   * carries a `priority`, as Vibe's do: the ACP schema deserializes an entry without
   * one away, so a script that omits it reaches the plugin as an empty list.
   */
  readonly plan?: ReadonlyArray<{ readonly content: string; readonly status: string; readonly priority: string }>
  /** An unsolicited profile switch: Vibe re-pushes the whole selector. */
  readonly profile?: { readonly model?: string; readonly mode?: string }
  readonly usage?: Record<string, unknown>
  /**
   * Vibe's `_session/retrying` extension notice, sent mid-turn while it retries. A step
   * that names its own `sessionId` scripts a notice still on the wire from a session the
   * turn no longer serves, as a lineage restart leaves behind.
   */
  readonly retrying?: { readonly category: string; readonly detail: string; readonly sessionId?: string }
  readonly permission?: Ask
  readonly permissions?: ReadonlyArray<Ask>
  readonly backgroundPermission?: Ask
  /** One `elicitation/create` this script sends, as Vibe's `ask_user_question` does. */
  readonly elicitation?: {
    readonly message?: string
    readonly schema?: unknown
    readonly toolCallId?: string
  }
  /** A `tools/call` sent to a spawned MCP server; awaited, like Vibe's bridged call. */
  readonly mcpCall?: McpCall
  /** The same call, started without awaiting it. */
  readonly mcpCallAsync?: McpCall
  /** Kill a spawned MCP server, closing its transport to the plugin. */
  readonly mcpKill?: string | boolean
  readonly failPrompt?: string
  /** The code `failPrompt` answers with; `-32000` unless a test needs another one. */
  readonly failCode?: number
  /** Start a grandchild that outlives this process, writing its pid there. */
  readonly spawnDescendant?: string
  /**
   * Hold the script here until the test writes that marker, resolved against the
   * state directory. A turn must not end on a guess at how long a loaded machine
   * needs to reach the state the next step depends on.
   */
  readonly gate?: string
  /** Exit with this code now, as a crashed runtime does. */
  readonly exit?: number
  readonly afterMs?: number
  readonly stop?: string
}

interface Script {
  /**
   * `entryLevels` is what the model's catalogue entry carries when it differs from the
   * selector's: `_meta` is wire data from another process, so a test can put something
   * other than a level name there.
   */
  readonly models?: ReadonlyArray<{
    readonly id: string
    readonly name?: string
    readonly thinking?: string[]
    readonly entryLevels?: readonly unknown[]
  }>
  readonly initialModels?: readonly string[]
  readonly identity?: Record<string, unknown>
  readonly account?: Record<string, unknown>
  readonly accountByModel?: Readonly<Record<string, Record<string, unknown>>>
  readonly failIdentity?: boolean
  readonly failAccount?: boolean
  /** Switch to this model, pushed unsolicited, before answering `_account/read`. */
  readonly switchOnAccount?: string
  readonly onCancel?: "hang" | "answer"
  /**
   * Take prompts without echoing them. Real Vibe journals the prompt and streams it back
   * as `user_message_chunk` before it does any work, so a silent script is the only way
   * to model the window in which dispatch is not yet acceptance. A prompt is journalled
   * with that echo, so a script that says nothing about history says nothing about it
   * either: whether Vibe journalled it is the test's to state, in `load.replay`.
   */
  readonly silent?: boolean
  /**
   * Ignore a `session/cancel` that arrives before the turn is running, as Vibe does while
   * no turn is active (`vibe/acp/session.py:40-43`). The ignored cancel is logged as
   * `cancel-dropped`, so a test can tell it from one that ended the turn.
   */
  readonly deafCancel?: boolean
  /**
   * Hold the acceptance echo until this marker exists in the state directory. The window
   * in which a cancel is too early is then the test's to open, never a race against the
   * fixture's own start-up. An array names one marker per prompt, `null` for a prompt
   * that echoes at once, so a later turn can be held while the earlier ones run.
   */
  readonly echoGate?: string | ReadonlyArray<string | null>
  /**
   * A turn a crash left running, as the runtime still reports it after `session/load`:
   * every prompt is refused with `A turn is already running` and `-32603`, raised before
   * the turn starts, so a refused prompt consumes no scripted turn and journals nothing.
   * A `session/cancel` starts the teardown, which takes `refusals` more prompts to
   * finish (`"always"`: a turn that never settles, so every attempt is refused).
   *
   * `teardown` is what that abandoned turn still sends once the cancel arrives, as steps
   * it emits on the same session. The runtime forwards a turn no prompt waits on as this
   * session's own updates (`vibe/acp/agent.py:857-861,898-901`), so a client receives its
   * chunks, tool calls and counters as if they belonged to whatever prompt is in flight.
   */
  readonly staleTurn?: {
    readonly refusals: number | "always"
    readonly teardown?: ReadonlyArray<Step>
    /**
     * Send `teardown` while answering this refused prompt (1-based) instead of only on the
     * cancel, so the update lands inside an attempt the client already issued.
     */
    readonly teardownAt?: number
  }
  readonly usage?: Record<string, number> | null
  /** One `PromptResponse.usage` per prompt, in order; overrides `usage`. */
  readonly usages?: ReadonlyArray<Record<string, number> | null>
  /**
   * One `usage_update` per prompt, sent after that prompt's reply. Vibe sends the
   * counters fire-and-forget (`vibe/acp/agent.py:1947`), so a turn's last snapshot can
   * land after it answered.
   */
  readonly lateUsage?: ReadonlyArray<Record<string, unknown> | null>
  /** How long after the reply a `lateUsage` snapshot is sent; defaults to 20 ms. */
  readonly lateUsageDelayMs?: number
  /**
   * Keep a real user-message journal per session, as Vibe does. The scripted
   * `accept` steps are then unnecessary: each prompt becomes one journal entry
   * with its own message id, and `session/load`, `session/fork` and the
   * `_rewind/*` extensions operate on that journal. Off by default so every
   * existing script keeps its exact replay.
   */
  readonly history?: boolean
  /**
   * Emit each assistant chunk once per `session/load` the same child has served,
   * as Vibe 3.2.0 does: every load leaves another forwarding session object
   * subscribed to the session id, so a reopen without a fresh child duplicates
   * the stream. Used to prove the plugin retires the child before reloading.
   */
  readonly loadLeak?: boolean
  readonly stallInitializeMs?: number
  /**
   * `_meta.workspace_trust.status` on `session/new`, and on `session/load` unless that
   * names its own: what Vibe says about the session directory's trust, which decides
   * whether it loads `<cwd>/AGENTS.md` itself (vibe/acp/agent.py:1840-1851). Absent
   * sends no `_meta` at all, as a runtime that reports nothing.
   */
  readonly trust?: string
  readonly load?: {
    readonly error?: string
    readonly replay?: ReadonlyArray<Step>
    /** Send the cumulative counters after the reply instead of before it. */
    readonly usageAfterReply?: boolean
    /** The load's own trust status, when it differs from `trust`. */
    readonly trust?: string
  }
  /** Answer a mode write with an error, as a runtime that refuses it does. */
  readonly rejectMode?: boolean
  /** Log a mode write but keep the old value, so the effective value disagrees. */
  readonly stickyMode?: boolean
  /** A mode write selects this model, as a profile switch on the mode does. */
  readonly modeSelectsModel?: string
  /**
   * A pick another process saved in the shared user configuration, which Vibe
   * reports to a session that has not written that field itself.
   */
  readonly inheritForeign?: { readonly model?: string; readonly thinking?: string }
  /** Answer a config write with no `configOptions`, so its effect is unverified. */
  readonly omitConfigOptions?: boolean
  /**
   * The id the level selector is advertised under. Vibe 3.2.0 keeps `thinking`; a test
   * renames it to prove the client resolves the selector by its `thought_level`
   * category rather than by that id (vibe/acp/utils.py:212-224).
   */
  readonly levelId?: string
  /**
   * Put each model's own levels on its model entry (`_meta.thinking_levels`), as Vibe
   * 3.2.0 does (vibe/acp/utils.py:190-208). Absent names them only on the selected
   * model, which is the runtime the client falls back to switching for.
   */
  readonly levelMeta?: boolean
  /** Advertise `promptCapabilities.image` on `initialize`; absent is text only. */
  readonly imageCapability?: boolean
  /** Advertise `sessionCapabilities.systemPrompt` on `initialize`. */
  readonly systemPromptCapability?: boolean
  /** Advertise `_meta.sessionOnlyConfig` on `initialize`. */
  readonly sessionOnlyConfig?: boolean
  readonly turns?: ReadonlyArray<ReadonlyArray<Step>>
}

/** The only environment names this file ever records. */
const LOGGED_ENV = ["MISTRAL_API_KEY", "VIBE_HOME", "PATH"] as const

const [scriptArg, logArg, stateArg] = process.argv.slice(2)
if (!scriptArg || !logArg || !stateArg) {
  process.stderr.write("usage: agent.ts <script.json> <log.jsonl> <stateDir>\n")
  process.exit(2)
}
// Rebound as constants, so the helpers below see three strings, not three options.
const scriptPath: string = scriptArg
const logPath: string = logArg
const stateDir: string = stateArg

const script = (await Bun.file(scriptPath).json()) as Script
const env: Record<string, unknown> = {}
for (const name of LOGGED_ENV) env[name] = process.env[name] === undefined ? null : "set"
writeFileSync(join(stateDir, "child-env.json"), JSON.stringify(env), "utf8")

const models = script.models?.length
  ? [...script.models]
  : [{ id: "test-model", name: "Test Model", thinking: ["low", "high"] }]
let currentModel = models[0]!.id
let currentThinking = models[0]!.thinking?.[0]
let currentMode = "accept-edits"
let catalogLoaded = false
let cancelled = false
/**
 * Whether this process has a turn to cancel. Vibe's `cancel_prompt` returns before it
 * interrupts anything while no turn is active, so a cancel that arrives too early is
 * lost: `turn_active` only becomes true once `_run_turn` has started the turn.
 */
let turnActive = false
/** Whether a `session/prompt` is being served, so only its updates mark the turn active. */
let promptServing = false
/**
 * The turn a crash left running, while this fixture still reports it: `left` is how many
 * prompts a `session/cancel` still has to lose before the teardown finishes, and `armed`
 * says whether that cancel has arrived. Vibe retires the turn asynchronously, so the
 * prompts that arrive first are refused exactly as the runtime refuses them.
 */
let stale: { readonly refusals: number | "always"; left: number; armed: boolean; refused: number } | undefined
/** Sessions that wrote their own model or level, as Vibe scopes them per session. */
const wroteModel = new Set<string>()
const wroteThinking = new Set<string>()
/** The scripted journal, only when `history` is on. */
const histories = new Map<string, Array<{ readonly id: string; readonly text: string }>>()
/** How many `session/load` wrappers this child has opened per session id. */
const loads = new Map<string, number>()
const historyPath = join(stateDir, "histories.json")
try {
  const saved = JSON.parse(readFileSync(historyPath, "utf8")) as Record<string, Array<{ readonly id: string; readonly text: string }>>
  for (const [sessionId, entries] of Object.entries(saved)) histories.set(sessionId, entries)
} catch {}
/** Vibe's journal is durable, so a replacement child for the same session sees it too. */
function persistHistories(): void {
  writeFileSync(historyPath, JSON.stringify(Object.fromEntries(histories)), "utf8")
}

/** Appends one accepted prompt to a session's journal and returns its id. */
function recordHistory(sessionId: string, text: string): string {
  const history = histories.get(sessionId) ?? []
  const id = `u${counter("history-message") + 1}`
  history.push({ id, text })
  histories.set(sessionId, history)
  persistHistories()
  return id
}

function nextSessionId(): string {
  return `sess-${counter("session-index") + 1}`
}

/**
 * The command names this provider sends bare, lowercased the way the runtime lowercases
 * them (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-135`). It executes a
 * prompt only when the prompt opens with one, and the user message it was sent never
 * enters the session's history: the handler answers from its own state.
 */
const COMMANDS: ReadonlySet<string> = new Set(["usage", "mcp", "reload", "log"])

/**
 * The command line a prompt is, when it is exactly one: the name, an optional argument,
 * and no second line. A prompt carrying more is a chat message whose first line happens
 * to open with a command, which is what the runtime answers with the model.
 */
function commandLine(text: string): string | undefined {
  const trimmed = text.trim()
  const name = /^\/(\S+)(?:\s[^\n]*)?$/.exec(trimmed)?.[1]?.toLowerCase()
  return name !== undefined && COMMANDS.has(name) ? trimmed : undefined
}

/** One user message this fixture accepted: what the runtime journals, and what it replays. */
interface JournalEntry {
  readonly sessionId: string
  readonly messageId: string
  readonly text: string
}

const journalPath = join(stateDir, "journal.jsonl")

/**
 * The history one session holds, as `session/load` replays it: one `user_message_chunk`
 * per user message the runtime journalled, under the id its echo carried. It lives in the
 * state directory, so a respawned child replays what the killed one accepted.
 */
function journal(sessionId: string): ReadonlyArray<Step> {
  let raw: string
  try {
    raw = readFileSync(journalPath, "utf8")
  } catch {
    return []
  }
  const entries: Step[] = []
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue
    let entry: JournalEntry
    try {
      // SAFETY: every line is one `JournalEntry` this fixture's own acceptance appended.
      entry = JSON.parse(line) as JournalEntry
    } catch {
      // A half-written line the process died inside: no message was recorded for it.
      continue
    }
    if (entry.sessionId === sessionId) entries.push({ accept: entry.text, messageId: entry.messageId })
  }
  return entries
}

/** The next 0-based value of one counter in the state directory. */
function counter(name: string): number {
  // Each fake agent is its own process and two sessions may prompt at the same
  // moment, so a slot is claimed by creating it exclusively: exactly one process
  // can create `<name>.<n>`, and the first slot it wins is its index. A
  // read-modify-write on one file let two processes read the same value and both
  // serve the same scripted turn.
  const prefix = join(stateDir, name)
  for (let index = 0; ; index += 1) {
    try {
      writeFileSync(`${prefix}.${index}`, "", { flag: "wx" })
      return index
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error
    }
  }
}

function log(entry: Record<string, unknown>): void {
  appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...entry }) + "\n")
}

let nextId = 1
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
}

function notify(method: string, params: unknown): void {
  // Logged as it leaves, so a test can wait for the exact notification the plugin is
  // meant to have seen instead of sleeping on it.
  const update = (params as { update?: { sessionUpdate?: unknown } } | undefined)?.update?.sessionUpdate
  log({ ev: "send", method, ...(typeof update === "string" ? { update } : {}) })
  send({ method, params })
}

function update(payload: Record<string, unknown>, sessionId: string): void {
  // The first update a prompt sends is what makes its turn cancellable, exactly as
  // `_run_turn` marks the turn active before it forwards anything.
  if (promptServing) turnActive = true
  // A real Vibe child forwards an id's updates once per live wrapper around that
  // id, not once per id. `loadLeak` models the wrapper each `session/load` leaves
  // behind; a plugin that reopens in the same child makes the stream multiply.
  const copies =
    script.loadLeak === true && payload.sessionUpdate === "agent_message_chunk" ? (loads.get(sessionId) ?? 1) : 1
  for (let copy = 0; copy < copies; copy++) notify("session/update", { sessionId, update: payload })
}

/**
 * The abandoned turn's teardown, on the session it is being torn down in. The steps emit
 * synchronously, so the whole teardown is on the wire before this call returns.
 */
function emitTeardown(sessionId: string): void {
  const teardown = script.staleTurn?.teardown ?? []
  void runSteps(teardown, sessionId, undefined)
  log({ ev: "stale-teardown", updates: teardown.length })
}

/** One `usage_update`: `used` is the measured call, the rest is the cumulative `_meta`. */
function emitUsage(usage: Record<string, unknown>, sessionId: string): void {
  const { used, ...meta } = usage
  update(
    {
      sessionUpdate: "usage_update",
      used: typeof used === "number" ? used : 0,
      size: 200_000,
      _meta: meta,
    },
    sessionId,
  )
}

function requestClient(method: string, params: unknown): Promise<unknown> {
  const id = nextId++
  send({ id, method, params })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      reject(new Error(`${method} timed out`))
    }, 10_000)
    timer.unref?.()
    waiting.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Waits until `path` holds a value, polling it instead of assuming how long the
 * writer's cold start takes. Answers `false` at `capMs`, so a writer that never
 * arrives fails loudly rather than waits forever.
 */
async function waitForFile(path: string, capMs: number): Promise<boolean> {
  const until = Date.now() + capMs
  for (;;) {
    try {
      if (readFileSync(path, "utf8").trim() !== "") return true
    } catch {
      // Not written yet.
    }
    if (Date.now() >= until) return false
    await delay(5)
  }
}

/**
 * The `_meta` a `session/new` or `session/load` reply carries: Vibe reports the
 * directory's trust there (`workspace_trust`), and nothing at all when the script
 * names no status — which is how a runtime that reports nothing is modelled.
 */
function trustMeta(status: string | undefined): Record<string, unknown> {
  return status === undefined ? {} : { _meta: { workspace_trust: { status, details: null } } }
}

/** The `configOptions` Vibe advertises: model, thinking and the session mode. */
function configOptions(): unknown[] {
  const model = models.find((candidate) => candidate.id === currentModel) ?? models[0]!
  const visible = catalogLoaded
    ? models
    : models.filter((candidate) => (script.initialModels ?? []).includes(candidate.id))
  const options: unknown[] = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: currentModel,
      options: (visible.length > 0 ? visible : models).map((candidate) => ({
        value: candidate.id,
        name: candidate.name ?? candidate.id,
        // Vibe attaches the model's levels to its entry, so a client can show them
        // without switching to it: `[]` is a model that advertises none.
        ...(script.levelMeta === true
          ? { _meta: { thinking_levels: candidate.entryLevels ?? candidate.thinking ?? [] } }
          : {}),
      })),
    },
  ]
  const thinking = model.thinking ?? []
  if (thinking.length > 0) {
    options.push({
      type: "select",
      id: script.levelId ?? "thinking",
      name: "Thinking",
      // ACP's category for this selector; Vibe 3.2.0 sets it (vibe/acp/utils.py:219).
      category: "thought_level",
      currentValue: currentThinking ?? thinking[0],
      options: thinking.map((level) => ({ value: level, name: level })),
    })
  }
  options.push({
    type: "select",
    id: "mode",
    name: "Session Mode",
    category: "mode",
    currentValue: currentMode,
    options: [
      { value: "ask", name: "Ask" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "smart-approve", name: "Smart approve" },
      { value: "auto-approve", name: "Auto approve" },
    ],
  })
  return options
}

/** A prompt that is cancelled either answers cancelled or is only ended by a kill. */
async function runSteps(steps: ReadonlyArray<Step>, sessionId: string, promptId: number | undefined): Promise<string> {
  for (const step of steps) {
    if (cancelled && script.onCancel !== "hang") return "cancelled"
    if (step.spawnDescendant !== undefined) {
      // A grandchild in the same containment as this process: the runtime's own
      // tree, which a crash of this process must not leave running.
      Bun.spawn([process.execPath, join(import.meta.dir, "hang.ts"), step.spawnDescendant], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
        // The suite's own environment, so a grandchild that needs a temp directory lands
        // in the run root: `Bun.spawn` otherwise starts it from Bun's startup snapshot.
        env: process.env,
      })
      // Wait for the pid the grandchild writes instead of for a guess at how long
      // its cold start takes. This process must not exit, and let the containment
      // under test retire the grandchild, before that pid exists to be read.
      if (!(await waitForFile(step.spawnDescendant, 5_000))) {
        log({ ev: "descendant-timeout", path: step.spawnDescendant })
        process.exit(3)
      }
      // The rest of the step still runs, so a script's own `afterMs` is the window
      // in which the grandchild is observably alive: a fixed sleep here would be
      // one more guess at a timing the filesystem already answered.
    }
    if (step.gate !== undefined) {
      // The next step happens when the test writes the marker, not after a guess at
      // how long a loaded machine needs to reach it. A fixed `afterMs` here races the
      // test's own `waitFor`: the turn ends before the park it waits for exists, and
      // the bridged call arrives at a turn that is already over.
      const gate = isAbsolute(step.gate) ? step.gate : join(stateDir, step.gate)
      if (!(await waitForFile(gate, 10_000))) {
        log({ ev: "gate-timeout", gate: step.gate })
        return "cancelled"
      }
      log({ ev: "gate-open", gate: step.gate })
      continue
    }
    if (step.exit !== undefined) {
      log({ ev: "exit", code: step.exit })
      process.exit(step.exit)
    }
    if (step.afterMs !== undefined) {
      // A cancel during a step ends the turn here, as the real runtime does, so
      // the wait is polled instead of being one long sleep.
      const until = Date.now() + step.afterMs
      while (Date.now() < until) {
        if (cancelled && script.onCancel !== "hang") return "cancelled"
        await delay(Math.min(20, Math.max(1, until - Date.now())))
      }
    }
    if (step.text !== undefined) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } }, sessionId)
      continue
    }
    if (step.thought !== undefined) {
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } }, sessionId)
      continue
    }
    if (step.accept !== undefined) {
      emitAccept(step, sessionId)
      continue
    }
    if (step.call) {
      const call = step.call
      update(
        {
          sessionUpdate: "tool_call",
          toolCallId: call.id,
          title: call.tool,
          kind: "other",
          status: call.status ?? "in_progress",
          rawInput: call.input ?? {},
          ...(call.text === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: call.text } }] }),
          ...(call.rawOutput === undefined ? {} : { rawOutput: call.rawOutput }),
          _meta: { tool_name: call.tool },
        },
        sessionId,
      )
      continue
    }
    if (step.plan) {
      update({ sessionUpdate: "plan", entries: step.plan }, sessionId)
      continue
    }
    if (step.profile) {
      const change = step.profile
      if (change.model !== undefined) {
        currentModel = change.model
        currentThinking = models.find((model) => model.id === change.model)?.thinking?.[0]
      }
      if (change.mode !== undefined) currentMode = change.mode
      // Vibe re-pushes the whole selector when its own agent changes, on its own
      // initiative: no reply is pending, so the client must notice the conflict.
      update({ sessionUpdate: "config_option_update", configOptions: configOptions() }, sessionId)
      continue
    }
    if (step.update) {
      const change = step.update
      update(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: change.id,
          status: change.status ?? "in_progress",
          ...(change.withInput
            ? { rawInput: change.withInput.input, _meta: { tool_name: change.withInput.tool } }
            : {}),
          ...(change.text === undefined && change.error === undefined
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: change.text ?? change.error ?? "" } }] }),
          ...(change.error === undefined ? {} : { rawOutput: { error: change.error } }),
        },
        sessionId,
      )
      continue
    }
    if (step.usage) {
      // `used` is Vibe's measurement of that call (input + output); the counters are
      // the cumulative `_meta`. A scripted step that omits `used` reports no measured
      // call, which is what Vibe sends before any call has run.
      emitUsage(step.usage, sessionId)
      continue
    }
    if (step.retrying !== undefined) {
      // An extension notification: the `_` prefix is what makes it one
      // (`vibe/acp/agent.py:478-481,905-914`).
      notify("_session/retrying", {
        sessionId: step.retrying.sessionId ?? sessionId,
        category: step.retrying.category,
        detail: step.retrying.detail,
      })
      continue
    }
    if (step.permission) {
      await ask(step.permission, sessionId)
      continue
    }
    if (step.elicitation !== undefined) {
      const request = {
        sessionId,
        ...(step.elicitation.toolCallId === undefined ? {} : { toolCallId: step.elicitation.toolCallId }),
        mode: "form",
        message: step.elicitation.message ?? "User input required",
        requestedSchema:
          step.elicitation.schema ??
          {
            type: "object",
            properties: {
              q0: {
                type: "string",
                title: "Pick",
                description: "Pick A or B",
                oneOf: [
                  { const: "A", title: "A" },
                  { const: "B", title: "B" },
                ],
              },
            },
            required: ["q0"],
          },
      }
      try {
        const answer = await requestClient("elicitation/create", request)
        log({ ev: "elicitation-answer", answer })
      } catch (error) {
        log({ ev: "elicitation-error", error: String(error) })
      }
      continue
    }
    if (step.backgroundPermission) {
      // Deliberately not awaited: the ask must still be outstanding when the next
      // step ends the prompt, which is the overlap under test.
      void ask(step.backgroundPermission, sessionId)
      continue
    }
    if (step.mcpCall !== undefined || step.mcpCallAsync !== undefined) {
      const call = (step.mcpCall ?? step.mcpCallAsync) as McpCall
      const mcp = mcpPick(call.server)
      const send = () => {
        if (!mcp) {
          log({ ev: "mcp-error", error: "no MCP server was spawned" })
          return Promise.resolve(undefined)
        }
        return mcpRequest(mcp, "tools/call", { name: call.tool, arguments: call.input ?? {} }).then(
          (result) => {
            log({ ev: "mcp-result", server: mcp.name, result })
            return result
          },
          (error: unknown) => {
            log({ ev: "mcp-error", server: mcp.name, error: String(error) })
            return undefined
          },
        )
      }
      if (step.mcpCall !== undefined) await send()
      else void send()
      continue
    }
    if (step.mcpKill !== undefined) {
      const name = step.mcpKill === true ? undefined : String(step.mcpKill)
      const mcp = mcpPick(name)
      if (mcp) {
        log({ ev: "mcp-kill", name: mcp.name })
        try {
          mcp.child.kill()
        } catch {
          // Already gone.
        }
      }
      continue
    }
    if (step.failPrompt !== undefined) {
      send({ id: promptId, error: { code: step.failCode ?? -32000, message: step.failPrompt } })
      continue
    }
    if (step.permissions) {
      await Promise.all(step.permissions.map((permission) => ask(permission, sessionId)))
      continue
    }
    if (step.stop !== undefined) return step.stop
  }
  return "end_turn"
}

/**
 * The `user_message_chunk` one step stands for: the journal entry Vibe holds for a
 * message the user sent, emitted when it accepts the prompt and replayed by
 * `session/load`. Both a prompt and a replay go through this one step.
 */
function emitAccept(step: Step, sessionId: string): boolean {
  if (step.accept === undefined || script.history === true) return false
  update(
    {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: step.accept },
      messageId: step.messageId ?? "u1",
    },
    sessionId,
  )
  return true
}

/** One `session/request_permission`, answered or logged as failed. */
async function ask(permission: Ask, sessionId: string): Promise<void> {
  // Vibe sends the call id and nothing else: the client must have seen the
  // announcement to know what the request means.
  const required = (permission.scope ?? []).map((scope) => ({
    scope,
    invocation_pattern: "/elsewhere/target.txt",
    session_pattern: "/elsewhere/target.txt",
    label: `${scope} (/elsewhere/target.txt)`,
  }))
  const meta = required.length === 0 ? undefined : { required_permissions: required }
  const params = {
    sessionId,
    toolCall: { toolCallId: permission.id ?? "call-1" },
    options: permission.options ?? [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      {
        optionId: "allow_always",
        name: "Allow for remainder of this session",
        kind: "allow_always",
        ...(meta ? { _meta: meta } : {}),
      },
      {
        optionId: "allow_always_permanent",
        name: "Always allow",
        kind: "allow_always",
        ...(meta ? { _meta: meta } : {}),
      },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
  }
  try {
    const answer = await requestClient("session/request_permission", params)
    log({ ev: "permission-answer", id: permission.id, answer })
  } catch (error) {
    log({ ev: "permission-error", id: permission.id, error: String(error) })
  }
}

async function handle(line: string): Promise<void> {
  let message: Record<string, unknown>
  try {
    message = JSON.parse(line) as Record<string, unknown>
  } catch {
    return
  }
  const method = message.method as string | undefined
  const id = message.id as number | undefined
  const params = (message.params ?? {}) as Record<string, unknown>

  if (method === undefined && id !== undefined) {
    const waiter = waiting.get(id)
    if (!waiter) return
    waiting.delete(id)
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
    else waiter.resolve(message.result)
    return
  }

  switch (method) {
    case "initialize": {
      log({ ev: "recv", method, clientInfo: params.clientInfo, capabilities: params.clientCapabilities })
      if (script.stallInitializeMs) await delay(script.stallInitializeMs)
      const sessionCapabilities: Record<string, unknown> = {}
      if (script.history === true) sessionCapabilities.fork = {}
      if (script.systemPromptCapability === true) sessionCapabilities.systemPrompt = {}
      if (script.sessionOnlyConfig === true) sessionCapabilities.sessionOnlyConfig = true
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            promptCapabilities: {
              image: script.imageCapability === true,
              audio: false,
              embeddedContext: false,
            },
            // A session can be reopened, which is what §3.1 relies on.
            loadSession: true,
            ...(Object.keys(sessionCapabilities).length > 0 ? { sessionCapabilities } : {}),
          },
          authMethods: [],
          agentInfo: { name: "fake-vibe", version: "0.0.0" },
        },
      })
      return
    }
    case "session/new": {
      cancelled = false
      turnActive = false
      const sessionId = nextSessionId()
      histories.set(sessionId, [])
      persistHistories()
      loads.set(sessionId, 1)
      log({
        ev: "recv",
        method,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        sessionId,
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      })
      // Vibe spawns every declared MCP server when the session opens.
      mcpSpawnAll(params.mcpServers)
      // A new session starts on Vibe's own default mode, not on this provider's.
      currentMode = "accept-edits"
      update({ sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: { promptTokens: 0, completionTokens: 0 } }, sessionId)
      send({ id, result: { sessionId, configOptions: configOptions(), ...trustMeta(script.trust) } })
      return
    }
    case "session/load": {
      cancelled = false
      turnActive = false
      const sessionId = String(params.sessionId)
      loads.set(sessionId, (loads.get(sessionId) ?? 0) + 1)
      log({
        ev: "recv",
        method,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        sessionId,
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
      })
      // The crash left this session's own turn active, and the load reports the session
      // with it still running (`vibe/app_server/session.py:392`).
      if (script.staleTurn !== undefined) {
        stale = {
          refusals: script.staleTurn.refusals,
          left: script.staleTurn.refusals === "always" ? 0 : script.staleTurn.refusals,
          armed: false,
          refused: 0,
        }
      }
      mcpSpawnAll(params.mcpServers)
      if (script.load?.error) {
        send({ id, error: { code: -32000, message: script.load.error } })
        return
      }
      const usage = () =>
        update(
          { sessionUpdate: "usage_update", used: 0, size: 200_000, _meta: { promptTokens: 900, completionTokens: 100 } },
          sessionId,
        )
      if (script.history === true) {
        if (script.load?.usageAfterReply !== true) usage()
        for (const entry of histories.get(sessionId) ?? []) {
          update(
            {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: entry.text },
              messageId: entry.id,
            },
            sessionId,
          )
        }
        send({ id, result: { configOptions: configOptions(), ...trustMeta(script.load?.trust ?? script.trust) } })
        if (script.load?.usageAfterReply === true) usage()
        return
      }
      // The cumulative counters and the history replay both arrive *during* the
      // load, which is what the client has to suppress. `usageAfterReply` moves the
      // counters past the reply, which is the other legal order.
      if (script.load?.usageAfterReply !== true) usage()
      // What this session holds: the steps the script names, or the journal this fixture
      // wrote as it accepted prompts. A command prompt is not in that journal, exactly as
      // the runtime's own history does not hold it.
      for (const step of script.load?.replay ?? journal(sessionId)) {
        if (emitAccept(step, sessionId)) continue
        if (step.text !== undefined) {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } }, sessionId)
        }
        if (step.call) {
          update(
            {
              sessionUpdate: "tool_call",
              toolCallId: step.call.id,
              title: step.call.tool,
              kind: "other",
              status: "completed",
              rawInput: step.call.input ?? {},
              _meta: { tool_name: step.call.tool },
            },
            sessionId,
          )
        }
      }
      send({ id, result: { configOptions: configOptions(), ...trustMeta(script.load?.trust ?? script.trust) } })
      if (script.load?.usageAfterReply === true) usage()
      return
    }
    case "session/fork": {
      const source = String(params.sessionId)
      const journal = histories.get(source)
      if (journal === undefined) {
        send({ id, error: { code: -32000, message: `Session not found: ${source}` } })
        return
      }
      // Vibe 3.2.0's ACP `ForkSessionRequest` has no `messageId`: the router
      // drops unknown top-level fields and forwards only `_meta` to the
      // handler's **kwargs. Read it there so the fixture fails when the plugin
      // only sends the top-level field, as Vibe would fork the whole session.
      const meta = params._meta as { messageId?: unknown } | undefined
      const messageId = typeof meta?.messageId === "string" ? meta.messageId : undefined
      let copy = [...journal]
      if (messageId !== undefined) {
        const at = journal.findIndex((entry) => entry.id === messageId)
        if (at < 0) {
          send({ id, error: { code: -32602, message: `message not found: ${messageId}` } })
          return
        }
        copy = journal.slice(0, at + 1)
      }
      const sessionId = nextSessionId()
      histories.set(sessionId, copy)
      persistHistories()
      log({ ev: "recv", method, sessionId, source, messageId, _meta: params._meta })
      send({
        id,
        result: { sessionId, configOptions: configOptions(), ...trustMeta(script.trust) },
      })
      return
    }
    case "session/close": {
      log({ ev: "recv", method, sessionId: params.sessionId })
      send({ id, result: {} })
      return
    }
    case "_rewind/preview": {
      log({ ev: "recv", method, sessionId: params.sessionId, messageId: params.messageId })
      send({ id, result: { paths: [] } })
      return
    }
    case "_rewind/to": {
      const sessionId = String(params.sessionId)
      const messageId = String(params.messageId)
      const journal = histories.get(sessionId) ?? []
      const at = journal.findIndex((entry) => entry.id === messageId)
      if (at < 0) {
        send({ id, error: { code: -32602, message: `message not found: ${messageId}` } })
        return
      }
      const removed = journal[at]!
      histories.set(sessionId, journal.slice(0, at))
      persistHistories()
      log({ ev: "recv", method, sessionId, messageId })
      send({
        id,
        result: { messageContent: removed.text, restoreErrors: [], restoredPaths: [] },
      })
      return
    }
    case "session/set_config_option": {
      const configId = String(params.configId)
      const value = String(params.value)
      const sessionId = String(params.sessionId)
      log({ ev: "config", configId, value, ...(params._meta !== undefined ? { meta: params._meta } : {}) })
      if (configId === "model") {
        catalogLoaded = true
        currentModel = value
        currentThinking = models.find((model) => model.id === value)?.thinking?.[0]
        wroteModel.add(sessionId)
      }
      const levelId = script.levelId ?? "thinking"
      if (configId === levelId) {
        currentThinking = value
        wroteThinking.add(sessionId)
      }
      if (configId === "mode") {
        if (script.rejectMode) {
          send({ id, error: { code: -32602, message: "invalid mode" } })
          return
        }
        if (!script.stickyMode) currentMode = value
        // A profile carries its own model, so switching the mode re-selects one:
        // the reply's full snapshot is what a client must verify.
        if (script.modeSelectsModel !== undefined) {
          currentModel = script.modeSelectsModel
          currentThinking = models.find((model) => model.id === currentModel)?.thinking?.[0]
        }
      }
      // Vibe keeps model and thinking in the shared user configuration, so a pick
      // another process saved becomes this session's effective value the moment it
      // writes anything -- unless it has written that field itself.
      const foreign = script.inheritForeign
      if (foreign?.model !== undefined && configId !== "model" && !wroteModel.has(sessionId)) {
        currentModel = foreign.model
        currentThinking = models.find((model) => model.id === currentModel)?.thinking?.[0]
      } else if (foreign?.thinking !== undefined && configId !== levelId && !wroteThinking.has(sessionId)) {
        currentThinking = foreign.thinking
      }
      send({ id, result: script.omitConfigOptions === true ? {} : { configOptions: configOptions() } })
      return
    }
    case "session/prompt": {
      if (stale !== undefined) {
        // `_run_turn` raises before the turn starts, so the prompt is not journalled, no
        // scripted turn is consumed, and nothing of it can reach the history. Once the
        // cancel has arrived, the teardown still has `left` prompts to lose.
        log({ ev: "recv", method, sessionId: params.sessionId, prompt: params.prompt })
        log({ ev: "stale-refused", sessionId: params.sessionId, prompt: params.prompt })
        stale.refused += 1
        // A teardown update that lands on an attempt already issued, rather than between
        // two of them: the teardown is asynchronous, so this is the arrival a client that
        // attributes by time cannot tell from a turn of its own.
        if (script.staleTurn?.teardownAt === stale.refused) emitTeardown(String(params.sessionId))
        send({ id, error: { code: -32603, message: "A turn is already running" } })
        if (stale.armed && stale.refusals !== "always") {
          stale.left -= 1
          if (stale.left <= 0) stale = undefined
        }
        return
      }
      cancelled = false
      turnActive = false
      promptServing = true
      const sessionId = String(params.sessionId)
      const text =
        (params.prompt as ReadonlyArray<{ text?: string }> | undefined)
          ?.map((block) => block.text ?? "")
          .join("") ?? ""
      log({ ev: "recv", method, sessionId, prompt: params.prompt })
      const prompt = counter("prompt-index")
      const command = commandLine(text)
      // Claimed before the echo: a prompt that reaches the model owns its scripted turn
      // even while this fixture is still holding the acceptance it would stream, which is
      // what a child killed inside that window must not shift for the one behind it.
      const turn = command === undefined ? counter("turn-index") : -1
      const messageId = script.history === true ? recordHistory(sessionId, text) : `u${counter("user-message")}`
      if (script.silent !== true) {
        // Vibe journals the user message when it accepts the prompt, before it runs any
        // work, and that journal is the session's history. A command is answered by the
        // runtime's own handler and never becomes a user message, so it stays out of it.
        if (command === undefined && script.history !== true) {
          const entry: JournalEntry = { sessionId, messageId, text }
          appendFileSync(journalPath, JSON.stringify(entry) + "\n", "utf8")
          log({ ev: "journal", sessionId, text: entry.text })
        }
        const gate = Array.isArray(script.echoGate) ? script.echoGate[prompt] : script.echoGate
        if (gate !== undefined && gate !== null) {
          // The turn is not running until Vibe starts it. Holding its first update leaves
          // that window open for the test, instead of ending it somewhere inside this
          // fixture's own start-up.
          log({ ev: "turn-pending" })
          const path = isAbsolute(gate) ? gate : join(stateDir, gate)
          if (!(await waitForFile(path, 10_000))) log({ ev: "echo-timeout", gate })
        }
        update(
          {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
            messageId,
          },
          sessionId,
        )
      }
      if (command !== undefined) {
        // The runtime's command handler answers from its own state: no model call, no
        // scripted turn, and nothing counted against the session's counters.
        log({ ev: "command", sessionId, command })
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${command}: ok` } }, sessionId)
        promptServing = false
        turnActive = false
        send({ id, result: { stopReason: "end_turn" } })
        return
      }
      const stopReason = await runSteps(script.turns?.[turn] ?? [], sessionId, id)
      if (script.onCancel === "hang" && cancelled) {
        // The fixture Vibe never answers and never exits: only the tree kill ends
        // it, which is what the cancel and abort tests measure.
        log({ ev: "hang" })
        await new Promise<void>(() => {})
      }
      const scripted = script.usages === undefined ? script.usage : script.usages[turn]
      const usage =
        scripted === null ? undefined : (scripted ?? { inputTokens: 11, outputTokens: 3, totalTokens: 14 })
      // The reply ends the turn: a cancel that arrives after it has nothing to interrupt.
      promptServing = false
      turnActive = false
      send({ id, result: { stopReason, ...(usage === undefined ? {} : { usage }) } })
      // Vibe does not wait for its last `usage_update` to reach the client, so the
      // one a turn ends on can follow the reply that turn already answered with.
      const late = script.lateUsage?.[turn]
      if (late) {
        await delay(script.lateUsageDelayMs ?? 20)
        emitUsage(late, sessionId)
        log({ ev: "late-usage", meta: late })
      }
      return
    }
    case "session/cancel": {
      // The cancel is what ends a stale turn; the teardown it starts is asynchronous, so
      // the prompts that arrive before it finishes are still refused. The turn nobody
      // waits on keeps reporting as it is torn down, on this very session
      // (`vibe/acp/agent.py:857-861,898-901`).
      if (stale !== undefined) {
        stale.armed = true
        emitTeardown(String(params.sessionId))
      }
      // Vibe ignores a cancel while no turn is active (`vibe/acp/session.py:40-43`), so a
      // client that cancels before its prompt reached the turn loses the cancel entirely.
      if (script.deafCancel === true && !turnActive) {
        log({ ev: "cancel-dropped" })
        return
      }
      cancelled = true
      log({ ev: "cancel" })
      return
    }
    case "_identity/read": {
      log({ ev: "recv", method, sessionId: params.sessionId })
      if (script.failIdentity) {
        send({ id, error: { code: -32000, message: "identity unavailable" } })
        return
      }
      send({
        id,
        result: script.identity ?? { id: "user-1", email: "user@example.invalid", workspace: null, organization: null },
      })
      return
    }
    case "_account/read": {
      log({ ev: "recv", method, sessionId: params.sessionId, model: currentModel })
      if (script.switchOnAccount !== undefined && currentModel !== script.switchOnAccount) {
        currentModel = script.switchOnAccount
        currentThinking = models.find((model) => model.id === script.switchOnAccount)?.thinking?.[0]
        update({ sessionUpdate: "config_option_update", configOptions: configOptions() }, String(params.sessionId))
      }
      if (script.failAccount) {
        send({ id, error: { code: -32000, message: "account unavailable" } })
        return
      }
      // Vibe builds the view from the session's *active* model, so a per-model
      // answer is what a stale lookup would read from the previous selection.
      const byModel = script.accountByModel?.[currentModel]
      send({
        id,
        result: byModel ??
          script.account ?? {
            status: "ready",
            plan: { kind: "chat", name: "PRO", title: "Pro" },
            apiKey: null,
            budget: { usagePercentage: 12.5, resetAt: "2026-12-01T00:00:00Z", paygEnabled: false },
          },
      })
      return
    }
    default: {
      // A bare extension name is not an extension method on the wire: the ACP
      // router only routes `_`-prefixed methods, so this is what a wrong wire name
      // gets — a logged rejection, never an answer.
      log({ ev: "unsupported", method })
      if (id !== undefined) send({ id, error: { code: -32601, message: `fake agent does not implement ${method}` } })
    }
  }
}

log({ ev: "start", pid: process.pid })
let buffer = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) {
  buffer += chunk as string
  let index = buffer.indexOf("\n")
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) void handle(line)
    index = buffer.indexOf("\n")
  }
}
log({ ev: "stdin-eof" })
process.exit(0)
