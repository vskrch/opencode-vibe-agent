// The ACP client: one `vibe-acp` child, one ACP connection (ARCHITECTURE §3.1).
//
// Thin on purpose. It knows how to start a contained child, speak the ACP
// methods this adapter uses plus Vibe's `_identity/read` and `_account/read`
// extensions, hear its `_session/retrying` one, and answer
// `session/request_permission` and `elicitation/create` through callbacks the
// session owns. It decides nothing: no tool is enabled here, no permission is
// granted here, and no capability is advertised that would let Vibe act through
// the client (no fs, no terminal; elicitation is a question form only, §4.7).
//
// The extensions are wire names, not Vibe method names: an ACP extension request
// must begin with `_`, and the router strips it before Vibe's handler matches the
// bare name (`vibe/acp/agent.py:1259,1337`). Vibe builds the retry notice the
// same way from the bare `session/retrying` (`vibe/acp/agent.py:478-481`). The
// SDK adds no prefix of its own — `request` sends the string it is given — so it
// is written here.
//
// The client identity is honest: Vibe reports it upstream, so it is never spoofed.

import type { ChildProcess } from "node:child_process"
import type { CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk"
import { client as acpClient, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import { CLIENT_INFO } from "../config.ts"
import { Tail, sanitize } from "../redact.ts"
import { killUncontainedTree, spawn, stop, type SpawnSeam, type Teardown } from "../runtime/process.ts"
import type { McpServerEntry } from "./bridge.ts"

/** What `initialize` said this runtime can take in a prompt (ARCHITECTURE §3.2). */
export interface RuntimeCapabilities {
  /** `agentCapabilities.promptCapabilities.image`: image blocks are accepted. */
  readonly image: boolean
  /** `agentCapabilities.sessionCapabilities.fork`: `session/fork` is served. */
  readonly fork: boolean
  /** `agentCapabilities.sessionCapabilities.systemPrompt`: `systemPrompt` is accepted on session creation/load. */
  readonly systemPrompt: boolean
  /** Runtime supports session-scoped model/thinking writes via `_meta.sessionOnly`. */
  readonly sessionOnlyConfig: boolean
}

/** Nothing is assumed: a runtime that says nothing about images takes text only. */
const TEXT_ONLY: RuntimeCapabilities = {
  image: false,
  fork: false,
  systemPrompt: false,
  sessionOnlyConfig: false,
}

function capabilitiesOf(answer: unknown): RuntimeCapabilities {
  // SAFETY: `initialize` returns an ACP `InitializeResponse` object; optional fields are narrowed below.
  const agent = (answer as {
    agentCapabilities?: {
      promptCapabilities?: { image?: unknown }
      sessionCapabilities?: {
        fork?: unknown
        systemPrompt?: unknown
        sessionOnlyConfig?: unknown
        _meta?: { systemPrompt?: unknown; sessionOnlyConfig?: unknown }
      }
      _meta?: { sessionOnlyConfig?: unknown }
    }
  } | undefined)?.agentCapabilities
  const sys = agent?.sessionCapabilities?.systemPrompt ?? agent?.sessionCapabilities?._meta?.systemPrompt
  return {
    image: agent?.promptCapabilities?.image === true,
    // ACP says the capability is an object when it is served. The object is
    // reserved for future fork options, so its presence — not a field in it — is
    // the answer this build reads.
    fork: agent?.sessionCapabilities?.fork !== undefined && agent.sessionCapabilities.fork !== null,
    systemPrompt: sys !== undefined && sys !== null,
    sessionOnlyConfig:
      agent?._meta?.sessionOnlyConfig === true ||
      agent?.sessionCapabilities?.sessionOnlyConfig === true ||
      agent?.sessionCapabilities?._meta?.sessionOnlyConfig === true,
  }
}

export interface SessionUpdateNotification {
  readonly sessionId: string
  readonly update: Record<string, unknown> & { sessionUpdate?: string }
}

/**
 * Vibe's `_session/retrying` extension notification (`vibe/acp/agent.py:478-481,905-914`):
 * the reason it is retrying this turn's model call.
 */
export interface RetryingNotification {
  readonly sessionId: string
  readonly category: string
  readonly detail: string
}

/** What the client tells Vibe about one permission request. */
export type PermissionAnswer = { readonly optionId: string } | "cancelled"

export interface AcpClientInput {
  readonly binary: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly onUpdate: (notification: SessionUpdateNotification) => void
  /**
   * Vibe's own retry notice, while it is retrying this turn's model call. It is an
   * extension notification, so it is not a `session/update` and carries no update kind.
   */
  readonly onRetrying?: (notification: RetryingNotification) => void
  /** Every `session/request_permission`; the answer is an option id or a cancel. */
  readonly onPermission: (params: PermissionRequest) => Promise<PermissionAnswer>
  /**
   * Every `elicitation/create` this child sends. Present only when the plugin
   * has a form surface to show it in; absent means the capability is not
   * advertised and the request is refused.
   */
  readonly onElicitation?: (request: CreateElicitationRequest, signal: AbortSignal) => Promise<CreateElicitationResponse>
  /** Whether `initialize` advertises form elicitation (`elicitation.form`). */
  readonly elicitation?: boolean
  readonly seam?: SpawnSeam
  /** The instance that owns this child; `process.stopAll(owner)` stops only its own. */
  readonly owner?: symbol
}

/** The parts of `session/request_permission` this adapter reads. */
export interface PermissionRequest {
  readonly sessionId: string
  readonly toolCall: {
    readonly toolCallId?: string
    readonly _meta?: Record<string, unknown>
  }
  readonly options: ReadonlyArray<PermissionOption>
}

/**
 * One option of a permission request. `_meta.required_permissions` is carried on
 * the grant options only (`vibe/acp/utils.py:41-60`: `field_meta=session_meta`
 * on `allow_always`, `allow_always_permanent` and the path-scope options), which
 * is where an `outside_directory` scope is found (ARCHITECTURE §4.2).
 */
export interface PermissionOption {
  readonly optionId?: string
  readonly _meta?: { readonly required_permissions?: ReadonlyArray<RequiredPermission> } & Record<string, unknown>
}

/** A required permission as Vibe serialises it: snake_case, no alias (`utils.py:44-47`). */
export interface RequiredPermission {
  readonly scope?: string
  readonly invocation_pattern?: string
  readonly session_pattern?: string
  readonly label?: string
}

class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AuthError"
  }
}

interface Connection {
  readonly agent: {
    request<Response = unknown, Params = unknown>(method: string, params?: Params): Promise<Response>
    notify<Params = unknown>(method: string, params?: Params): Promise<void>
  }
  close(error?: unknown): void
  readonly closed: Promise<void>
}

export class AcpClient {
  private readonly errors = new Tail()
  /** Set synchronously by `start`, before the first request can be awaited. */
  private connection!: Connection
  /** The one handler for this child's own exit, registered by the owner. */
  private exitHandler?: () => void
  /** What this runtime said it takes; text only until `initialize` says otherwise. */
  private runtime: RuntimeCapabilities = TEXT_ONLY
  private readonly child: ChildProcess
  private readonly job?: { active(): number | undefined; terminate(): void }
  private readonly elicitation: boolean

  private constructor(
    child: ChildProcess,
    job: { active(): number | undefined; terminate(): void } | undefined,
    elicitation: boolean,
  ) {
    this.child = child
    this.job = job
    this.elicitation = elicitation
  }

  /**
   * Starts the child and connects. The child is already contained when this
   * returns, so the caller can await a handshake without owning the fence: a
   * close ends the child.
   */
  static start(input: AcpClientInput): AcpClient {
    const spawned = spawn(
      {
        binary: input.binary,
        ...(input.args ? { args: input.args } : {}),
        cwd: input.cwd,
        env: input.env,
        ...(input.owner === undefined ? {} : { owner: input.owner }),
      },
      input.seam ?? {},
    )
    const child = spawned.child
    const client = new AcpClient(child, spawned.job, input.elicitation === true)
    child.stdin?.on("error", () => {})
    child.stderr?.on("data", (chunk: Buffer) => client.errors.push(chunk.toString("utf8")))

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        child.stdout?.on("data", (chunk: Buffer) => {
          try {
            controller.enqueue(new Uint8Array(chunk))
          } catch {
            // The stream was already closed by a teardown or an exit.
          }
        })
        child.stdout?.on("end", () => {
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        })
        child.stdout?.on("error", (error) => {
          try {
            controller.error(error)
          } catch {
            // Already closed.
          }
        })
      },
    })
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        child.stdin?.write(chunk)
      },
      close() {
        child.stdin?.end()
      },
    })

    const app = acpClient({ name: CLIENT_INFO.name })
      .onRequest("session/request_permission", async ({ params }) => {
        const answer = await input.onPermission(params as unknown as PermissionRequest)
        if (answer === "cancelled") return { outcome: { outcome: "cancelled" as const } }
        return { outcome: { outcome: "selected" as const, optionId: answer.optionId } }
      })
      .onRequest("elicitation/create", async ({ params, signal }) => {
        if (input.onElicitation === undefined) return { action: "decline" as const }
        return input.onElicitation(params, signal)
      })
      .onNotification("session/update", ({ params }) => {
        input.onUpdate(params as unknown as SessionUpdateNotification)
      })
      // Vibe's retry notice is an extension method, not one the protocol defines, so the
      // SDK has no spec for it: it dispatches by exact wire name and needs the parser a
      // custom method is registered with, or the notification is dropped unread.
      .onNotification(
        "_session/retrying",
        (params) => {
          // SAFETY: Vibe sends this notice as three strings (`vibe/acp/agent.py:905-914`),
          // and the SDK hands an unregistered method's params through unread, so this is
          // the boundary that names the shape they have.
          return params as RetryingNotification
        },
        ({ params }) => input.onRetrying?.(params),
      )

    client.connection = app.connect(ndJsonStream(writable, readable)) as unknown as Connection
    child.once("exit", () => {
      // The owner hears about the exit first: its retirement kills whatever the
      // child left behind, and it is guarded by client identity there.
      client.exitHandler?.()
      client.connection.close(new Error("vibe-acp exited"))
    })
    return client
  }

  /** Registers the one handler for this child's own exit. */
  onExit(handler: () => void): void {
    this.exitHandler = handler
  }

  /** The retained stderr tail, sanitised; part of every user-facing error. */
  stderr(cap = 400): string {
    return this.errors.read(cap)
  }

  async initialize(): Promise<RuntimeCapabilities> {
    const answer = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      // No fs and no terminal: Vibe reaches the workspace only through its own
      // contained tools (ARCHITECTURE §3.1). Form elicitation is advertised only
      // when this activation has OpenCode's own form surface to show it in
      // (§4.7), so Vibe's `ask_user_question` is enabled without a second UI.
      clientCapabilities: this.elicitation ? { elicitation: { form: {} } } : {},
      clientInfo: CLIENT_INFO,
    })
    // The runtime's own answer decides what a prompt may carry (ARCHITECTURE §3.2).
    this.runtime = capabilitiesOf(answer)
    return this.runtime
  }

  /** What this child advertises; `initialize` must have run first. */
  get capabilities(): RuntimeCapabilities {
    return this.runtime
  }

  async newSession(
    cwd: string,
    mcpServers: readonly McpServerEntry[] = [],
    systemPrompt?: { readonly append: string },
  ): Promise<SessionResponse> {
    const params: Record<string, unknown> = { cwd, mcpServers }
    if (systemPrompt !== undefined) {
      params.systemPrompt = systemPrompt
      params._meta = { systemPrompt }
    }
    return this.request("session/new", params)
  }

  /**
   * `session/load` (ARCHITECTURE §3.1): the same Vibe session reopened after a restart.
   * Vibe replays its history during this request, which is why the caller has to
   * suppress updates while it is in flight. The same `mcpServers` are declared
   * again, so a reloaded session gets the host tools back too.
   */
  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: readonly McpServerEntry[] = [],
    systemPrompt?: { readonly append: string },
  ): Promise<SessionResponse> {
    const params: Record<string, unknown> = { sessionId, cwd, mcpServers }
    if (systemPrompt !== undefined) {
      params.systemPrompt = systemPrompt
      params._meta = { systemPrompt }
    }
    return this.request("session/load", params)
  }

  /**
   * `session/fork` (ACP's unstable fork method, served by Vibe 3.2.0). The
   * optional message id is Vibe's own journal id for the user message to fork
   * through; omitting it copies the whole session.
   *
   * The boundary has to travel in `_meta`: ACP's `ForkSessionRequest` declares
   * only `sessionId`, `cwd`, the roots and the MCP servers, and Vibe's router
   * calls the handler with the model's own fields plus `field_meta` — an
   * unknown top-level `messageId` is dropped before `fork_session` can read it.
   * Vibe's `ForkSessionParams` does accept `messageId`, so the reserved
   * `_meta` bag is the one path that reaches `**kwargs` (acp/router.py
   * `_make_func`; vibe/acp/agent.py `ForkSessionParams`). Keep the top-level
   * field too for a runtime whose ACP schema starts carrying it.
   *
   * The child is active when the request returns, so its first turn can prompt
   * without another load.
   */
  async forkSession(
    sessionId: string,
    cwd: string,
    messageId?: string,
    mcpServers: readonly McpServerEntry[] = [],
  ): Promise<SessionResponse> {
    return this.request("session/fork", {
      sessionId,
      cwd,
      ...(messageId === undefined ? {} : { messageId, _meta: { messageId } }),
      mcpServers,
    })
  }

  /**
   * Vibe's `rewind/to` extension: drop `messageId` and everything after it in
   * place, returning the removed user message. The wire name carries ACP's
   * extension prefix; Vibe's router strips it before matching `rewind/to`
   * (vibe/acp/agent.py:1259,1694). `restoreFiles` is false because OpenCode owns
   * the workspace snapshot and restores it itself; doing both would apply two
   * different checkpoints to one tree.
   */
  async rewindTo(sessionId: string, messageId: string, restoreFiles = false): Promise<RewindResponse> {
    return this.request("_rewind/to", { sessionId, messageId, restoreFiles })
  }

  /**
   * Releases a session from this child without deleting its journal. A forked
   * session belongs to the parent's connection until it is closed; the child
   * session's own `vibe-acp` then loads it by id. Vibe reports "Session is
   * already open" if that release is skipped.
   */
  async closeSession(sessionId: string): Promise<void> {
    await this.request("session/close", { sessionId })
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    options?: { readonly sessionOnly?: boolean },
  ): Promise<SetConfigResponse> {
    const params: Record<string, unknown> = { sessionId, configId, value }
    if (options?.sessionOnly === true) params._meta = { sessionOnly: true }
    return this.request("session/set_config_option", params)
  }

  async prompt(sessionId: string, content: ReadonlyArray<Record<string, unknown>>): Promise<PromptResponse> {
    return this.request("session/prompt", { sessionId, prompt: content })
  }

  /**
   * `_identity/read`: the official extension, called before the first prompt (§5).
   * The `_` is ACP's extension prefix, not part of the name Vibe matches.
   */
  async readIdentity(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("_identity/read", { sessionId })
  }

  /** `_account/read`: the official extension, called before the first prompt (§5). */
  async readAccount(sessionId: string): Promise<Record<string, unknown>> {
    return this.request("_account/read", { sessionId })
  }

  async cancel(sessionId: string): Promise<void> {
    if (!sessionId) return
    try {
      await this.connection.agent.notify("session/cancel", { sessionId })
    } catch {
      // A cancelled turn is already being torn down; a failed notice changes
      // nothing about the teardown that follows.
    }
  }

  /**
   * Processes this child's tree still holds, or `undefined` when that cannot be
   * read — on POSIX, where there is no Job Object, and on Windows when the query
   * fails. `vibe-acp` itself is a member, so a settled cancel is clean only when
   * this is exactly `1` (ARCHITECTURE §3.5).
   */
  members(): number | undefined {
    return this.job?.active()
  }

  /**
   * Terminates the whole tree now, without the stdin grace. Used when a cancel
   * leaves the child unsettled or a foreign member in its job; the next turn
   * respawns and `session/load`s.
   */
  terminate(): void {
    if (this.job) {
      this.job.terminate()
      return
    }
    const pid = this.child.pid
    if (pid === undefined) return
    killUncontainedTree(pid, this.child)
  }

  /** Closes the connection and the child's whole tree. Bounded by `stop`. */
  async close(): Promise<Teardown> {
    try {
      this.connection.close()
    } catch {
      // Already closed.
    }
    return stop(this.child)
  }

  private async request<Response = unknown, Params = unknown>(method: string, params: Params): Promise<Response> {
    try {
      return await this.connection.agent.request<Response, Params>(method, params)
    } catch (error) {
      throw translate(method, error, this.stderr())
    }
  }
}

/**
 * The trust statuses Vibe 3.2.0 reports for a session directory
 * (vibe/core/trusted_folders.py:33-36). A status outside this set is not one of them and
 * is read as no answer.
 */
export type WorkspaceTrust = "trusted" | "session" | "untrusted"

/** ACP's `_meta` bag as this plugin reads it: Vibe reports the directory's trust there. */
interface SessionMeta {
  readonly workspace_trust?: { readonly status?: unknown }
}

export interface SessionResponse {
  readonly sessionId: string
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
  /** ACP's extension bag, unvalidated: `workspaceTrust` is what makes it speak (§3.2). */
  readonly _meta?: unknown
}

/** `rewind/to`'s answer: the user message it removed and the files it restored. */
export interface RewindResponse {
  readonly messageContent?: string
  readonly restoreErrors?: ReadonlyArray<string>
  readonly restoredPaths?: ReadonlyArray<string>
}

/**
 * `_meta.workspace_trust.status` from a `session/new` or `session/load` answer, when it is
 * one of the three Vibe reports, or `undefined` (ARCHITECTURE §3.2). Vibe builds the project
 * layer from a `trusted` cwd alone, so this is the only evidence the plugin can have that
 * Vibe read `<cwd>/AGENTS.md` itself; anything else — another status, a malformed bag, no
 * `_meta` at all — is not evidence, and the caller keeps the block.
 */
export function workspaceTrust(response: SessionResponse): WorkspaceTrust | undefined {
  // SAFETY: `_meta` is an untyped extension bag. A value that is not an object carries no
  // `workspace_trust`, and a property read on a primitive answers `undefined` rather than
  // throwing, so the narrow shape below is a claim about names alone — `status` stays
  // `unknown` and is narrowed by the comparison.
  const meta = response._meta as SessionMeta | null | undefined
  const status = meta?.workspace_trust?.status
  return status === "trusted" || status === "session" || status === "untrusted" ? status : undefined
}

export interface SetConfigResponse {
  readonly configOptions?: ReadonlyArray<ConfigOption> | null
}

export interface PromptResponse {
  readonly stopReason?: string
  readonly usage?: unknown
}

export interface ConfigOption {
  readonly id?: string
  readonly name?: string
  /** ACP's `thought_level`, `model`, `mode`, … (`@agentclientprotocol/sdk` v1 schema). */
  readonly category?: string
  readonly currentValue?: unknown
  readonly options?: ReadonlyArray<{
    readonly value?: string
    readonly name?: string
    /**
     * ACP's per-value extension bag, unvalidated: Vibe puts a model's own thinking levels
     * here (`thinking_levels`), so they are readable without switching to it
     * (vibe/acp/utils.py:190-208). The names are another process's input, so a reader
     * tells a name from whatever else arrives.
     */
    readonly _meta?: { readonly thinking_levels?: readonly unknown[] }
  }>
}

/**
 * The id the reasoning-level selector has in this snapshot (ARCHITECTURE §3.2). ACP
 * names the category `thought_level`, and Vibe 3.2.0 advertises it under a `thinking`
 * id (vibe/acp/utils.py:212-224); this build writes whatever id the snapshot actually
 * holds, so a rename cannot silently drop the selector — and a level the session
 * cannot write is refused by `verify`, never assumed.
 */
export function levelId(options: ReadonlyArray<ConfigOption>): string {
  const found = options.find((candidate) => candidate.category === "thought_level")
  return found?.id ?? "thinking"
}

/**
 * Every failure that reaches the user carries the method, a sanitised message and
 * (for setup problems) the one action that fixes it. Raw child output stays in the
 * bounded tail and never becomes the message itself.
 */
function translate(method: string, error: unknown, stderr = ""): Error {
  const value = error as { code?: number; message?: string; data?: unknown }
  const text = sanitize(value?.message ?? error, 600)
  if (/missing api key|not signed in|unauthorized|credential/i.test(text)) {
    return new AuthError(
      `Mistral Vibe is not signed in (${text}). Run the official setup once, then retry: ` +
        "`vibe --setup` (or `vibe` and /login). This provider never reads or copies credentials.",
    )
  }
  const suffix = text.length === 0 ? "" : `: ${text}`
  const detail = stderr.length === 0 ? "" : ` [stderr: ${stderr}]`
  const wrapped = new Error(sanitize(`vibe-acp ${method} failed${suffix}${detail}`, 1_200))
  if (value?.code !== undefined) Object.assign(wrapped, { code: value.code, data: value.data })
  return wrapped
}
