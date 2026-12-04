// The OpenCode V2 plugin entry (ARCHITECTURE §3.7, §3.8, §5).
//
// Authored against the public *Effect* plugin entry, because that is where the
// interruptible permission assertion lives: `ctx.permission.assert` returns an
// Effect, and the session runs it as a fiber it can interrupt on abort, fencing,
// disposal and session deletion (ARCHITECTURE §4.1).
//
// What it registers: the provider and its discovered models and variants, the
// `aisdk` language model, the `model.request` hook that marks the request kind and
// the effective agent, the retry veto, `session.deleted`, and a dispose that
// terminates everything this plugin started.
//
// Authorization is OpenCode's own (ARCHITECTURE §4.1): every relayed ask goes through
// `ctx.permission.assert` against the host's effective policy, which may publish
// OpenCode's own approval prompt. The plugin neither suppresses that prompt nor
// evaluates rules itself.

import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Model, Plugin, Provider } from "@opencode/plugin/effect"
import { Effect, Stream, type Scope } from "effect"
import {
  AGENT_HEADER,
  commandText,
  DEFAULT_APPROVAL_MODE,
  decideHostTools,
  INBOX_EVENTS,
  KIND_HEADER,
  PACKAGE_NAME,
  PLUGIN_ID,
  PROVIDER_ID,
  PROVIDER_NAME,
  PROVIDER_PACKAGE,
  ROUTE_HEADER,
  STORAGE_CATALOG,
  VIBE_COMMANDS,
  VIBE_NOT_INSTALLED,
  VIBE_OUTDATED,
  WAKE_CHANNEL,
  PRESTART_REFUSAL,
  isPrestart,
  type HostToolsDecision,
} from "./config.ts"
import {
  Sessions,
  type DirectorySource,
  type ForkBoundary,
  type HistorySource,
  type SessionStore,
} from "./acp/sessions.ts"
import type { BridgeOptions } from "./acp/bridge.ts"
import { connectOpenCodeForms, type FormsConnection } from "./acp/forms.ts"
import { discover, strongest, type CatalogModel } from "./catalog.ts"
import { VibeLanguageModel } from "./model/language-model.ts"
import { readLimits } from "./model/limits.ts"
import { sanitize } from "./redact.ts"
import { bundledSkill, registerSkill } from "./skill.ts"
import {
  canonicalPath,
  locateNode,
  resolveRuntime,
  type RuntimeFailure,
} from "./runtime/locate.ts"
import { register, retire } from "./runtime/router.ts"

const PROVIDER = Provider.ID.make(PROVIDER_ID)

interface CatalogCache {
  readonly models: readonly CatalogModel[]
  readonly fetched: number
  /** What the installed runtime accepts in a prompt; absent in an old cache. */
  readonly image?: boolean
  /** The shape this plugin wrote; a cache from another shape is re-discovered. */
  readonly v?: number
}

/** How long a cached catalogue is trusted before discovery runs again. */
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Bumped whenever what a catalogue entry holds changes. A cache written by an
 * older plugin carries no limits and no default effort, and serving it would keep
 * publishing the old values for six hours.
 */
const CATALOG_VERSION = 4

export default Plugin.define({
  id: PLUGIN_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const options = ctx.options as Record<string, unknown>
      // The `--version` probe runs inside Effect.promise: awaited, never blocking the
      // host's event loop while the runtime answers.
      const resolved = yield* Effect.promise(() => resolveRuntime({ binary: stringOption(options.binary) }))
      // One line per activation, before anything else can fail: which runtime this
      // process runs on, or why there is none. A support report starts with this line.
      console.error(
        resolved.runtime === undefined
          ? `[vibe-agent] runtime.placeholder ${resolved.error}`
          : `[vibe-agent] runtime.resolved ${resolved.runtime.binary}` +
              (resolved.runtime.version === undefined ? " (version unparsed)" : ` v${resolved.runtime.version}`),
      )
      // Soft on purpose (D8): a missing or too-old runtime is a model that explains the
      // fix, never a failed activation. Only a broken option fails activation.
      const binary = resolved.runtime?.binary
      const args = argsOption(options.args)
      const env = process.env
      // The spare is on unless the option says otherwise; a value that is neither absent
      // nor a boolean fails activation here, before any child is started on its strength.
      const raw = options.prestart
      if (!isPrestart(raw)) throw new Error(PRESTART_REFUSAL)
      const prestart = raw ?? true

      // The host's storage domain is Effect-based; the session registry is plain
      // promises, so this is the one adapter between them.
      const store: SessionStore = {
        get: (key) => Effect.runPromise(ctx.storage.get(key)),
        set: (key, value) => Effect.runPromise(ctx.storage.set(key, value as never)),
        remove: (key) => Effect.runPromise(ctx.storage.remove(key)),
      }
      const directory: DirectorySource = (sessionID) =>
        Effect.runPromise(
          ctx.session
            .get({ sessionID } as unknown as Parameters<typeof ctx.session.get>[0])
            .pipe(Effect.map((session) => sessionDirectory(session, sessionID))),
        )
      // The visible history, as the host projects it for a request. Lineage reads the
      // assistant messages' producing provider from it (§3.4): a prompt's user keys
      // cannot say that an answer or tool round came from another provider.
      const history: HistorySource = (sessionID) =>
        Effect.runPromise(
          ctx.session.context({
            sessionID,
          } as unknown as Parameters<typeof ctx.session.context>[0]),
        )
      // This activation's identity. It is what the `model.request` hook writes, so
      // a cached language model resolves this runtime and never a disposed one.
      const generation = randomUUID()
      // The host-tool bridge (ARCHITECTURE §4.6): on by default, off for `null` and `[]`.
      // An explicit array is an allowlist; absent is automatic, and automatic means the
      // empty array — the session advertises what each request actually carried.
      const decision = decideHostTools(options.hostTools)
      const wiring = wireBridge(
        decision,
        decision.mode === "off" ? undefined : bridgeBinaryOption(options.bridgeBinary, env),
        fileURLToPath(new URL("./bridge.mjs", import.meta.url)),
      )
      if (wiring.disabled !== undefined) console.error(wiring.disabled)
      const bridge = wiring.bridge
      const hostTools =
        bridge === undefined ? undefined : decision.mode === "allow" ? [...decision.tools] : []
      // The question surface (§4.7). It is this host's own form API, not a second
      // server: the pid check keeps a form from being created in another process's
      // database. A failure is a logged disable, and `question` stays bridged.
      const forms = yield* Effect.promise(() =>
        connectOpenCodeForms({ hostPID: process.pid }).catch(
          (error: unknown): FormsConnection => ({
            disabled: error instanceof Error ? error.message : String(error),
          }),
        ),
      )
      if (forms.disabled !== undefined) {
        console.error(`[vibe-agent] elicitation.disabled ${forms.disabled}`)
      } else {
        console.error("[vibe-agent] elicitation.ready host form surface")
      }
      const sessions = new Sessions({
        launcher: { binary, args, env },
        store,
        // Opt-in diagnostics: lifecycle notes (ids, reasons, outcomes; never content)
        // on stderr, which OpenCode's server log captures.
        ...(env.VIBE_AGENT_DEBUG
          ? { note: (event: string, data?: Record<string, unknown>) => console.error(`[vibe-agent] ${event} ${JSON.stringify(data ?? {})}`) }
          : {}),
        directory,
        history,
        // The public Effect assertion: the session owns the fiber that runs it.
        assert: (input) =>
          ctx.permission.assert(input as unknown as Parameters<typeof ctx.permission.assert>[0]),
        ...(hostTools === undefined ? {} : { hostTools }),
        ...(bridge === undefined ? {} : { bridge }),
        ...(forms.forms === undefined ? {} : { forms: forms.forms }),
        // The permission surface, used only to reject the one request an unattended ask
        // for a bridged tool published, as soon as it is published.
        ...(bridge === undefined
          ? {}
          : {
              permissionWatch: {
                reply: async (sessionID: string, requestID: string, decision: "reject", message?: string) => {
                  await Effect.runPromise(
                    ctx.permission.reply({
                      sessionID,
                      requestID,
                      decision,
                      ...(message === undefined ? {} : { message }),
                    } as unknown as Parameters<typeof ctx.permission.reply>[0]),
                  )
                },
              },
            }),
      })
      // The listener binds before anything is registered. A bridge that cannot bind is a
      // logged disable, exactly like a missing JavaScript runtime (§2.4): the provider
      // keeps serving, and no session declares a server nothing is listening on.
      let hostBridge = bridge !== undefined
      if (bridge !== undefined) {
        const failure = yield* Effect.promise(() => sessions.ready())
        if (failure !== undefined) {
          console.error(`[vibe-agent] hostTools.disabled ${failure}`)
          hostBridge = false
        }
      }
      // The skill this package ships (§4.6): registered on the host's own registry, so
      // every session this activation hosts can load it with `skill`, and disposed when
      // the activation is. A host whose skill domain has no `transform`, or a package
      // that lost the file, is one logged line and nothing else (§2.4).
      const bundled = bundledSkill()
      if ("failure" in bundled) {
        console.error(`[vibe-agent] skill.disabled ${bundled.failure}`)
      } else {
        const registration = yield* registerSkill(ctx.skill, bundled.skill)
        if (registration === undefined) {
          console.error("[vibe-agent] skill.disabled the host's skill registry publishes no `transform`")
        } else {
          yield* Effect.addFinalizer(() => registration.dispose)
          // The seed's bridge note names this skill, so the sessions know it is servable
          // before the first turn renders one (§4.6).
          sessions.skillRegistered(bundled.skill.id)
          console.error(`[vibe-agent] skill.registered ${bundled.skill.id}`)
        }
      }
      register(generation, sessions)
      // Registered here, before anything else can fail: an activation that dies
      // during the rest of setup must not leave its runtime in the router.
      const discovery = new AbortController()
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          discovery.abort()
          // Before the runtime goes: a request that arrives between these two lines
          // must route nowhere rather than to a runtime that is being disposed.
          retire(generation, sessions)
          await sessions.dispose()
        }),
      )

      // A placeholder catalogue is never read from the cache and never written to it:
      // the cache belongs to a runtime that exists, and a failed resolution must not
      // overwrite what a working install discovered.
      const cached = resolved.runtime === undefined ? undefined : yield* Effect.promise(() => readCache(ctx))
      let catalog: CatalogModel[] = resolved.runtime === undefined ? placeholders(resolved) : [...(cached?.models ?? [])]
      // What this runtime accepts, as its own `initialize` reported it. A cache
      // written before the flag existed is text-only until discovery runs again.
      let image = cached?.image === true
      yield* ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(PROVIDER),
            name: PROVIDER_NAME,
            activation: "auto",
            package: PROVIDER_PACKAGE,
          } as unknown as Provider.Info,
          models: catalog.map((model) => modelInfo(model, image)) as unknown as Model.Info[],
        })
      })

      // Vibe's commands, listed as `/vibe-<name>` beside OpenCode's own (README).
      yield* registerCommands(ctx.command, {
        // SAFETY: the command submits the session id it was invoked with, unchanged; the
        // host brands that id itself, and nothing here invents one.
        prompt: (input) =>
          ctx.session.prompt(input as unknown as Parameters<typeof ctx.session.prompt>[0]).pipe(Effect.asVoid),
      })

      yield* ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE_NAME) return Effect.void
          event.sdk = { languageModel: (modelID: string) => new VibeLanguageModel(modelID) }
          return Effect.void
        },
        { providerID: PROVIDER_ID },
      )

      // The public handoff: the kind, the effective agent and this generation's id
      // travel as provider-scoped headers. The session id is core's own (§3.3).
      yield* ctx.session.hook("model.request", modelRequest(generation), { providerID: PROVIDER_ID })

      // Vibe's own runtime owns retries; replaying a whole turn here could repeat
      // an effect whose result never arrived (§3.5).
      yield* ctx.session.hook("retry", vetRetry(), { providerID: PROVIDER_ID })

      // OpenCode's own user-message ids, for native fork/rewind. This runs with
      // or without the host-tool bridge: a branch anchor is not a tool.
      yield* ctx.session.hook(
        "context",
        (event) =>
          Effect.sync(() => {
            sessions.observeContext(event.sessionID, event.messages)
            if (!hostBridge) return
            const ids = sessions.wakeIdsFor(
              event.sessionID,
              event.messages.map((message) => message.id),
            )
            if (ids.length > 0) event.options[WAKE_CHANNEL] = { notifications: ids }
          }),
        { providerID: PROVIDER_ID },
      )

      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: ["session.deleted"] })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as { data?: { sessionID?: string } }).data
                if (!data?.sessionID) return
                await sessions.stop(data.sessionID, "session deleted")
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // OpenCode's own branch events carry the boundary message id the provider
      // request cannot carry. The registry turns them into Vibe's native
      // `session/fork` / `rewind/to` when it can name the journal entry, and
      // leaves the lineage fallback in place when it cannot.
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.forked",
              "session.revert.staged",
              "session.revert.cleared",
              "session.revert.committed",
            ],
          })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as {
                  type?: string
                  data?: {
                    sessionID?: string
                    parentID?: string
                    boundary?: { type?: unknown; messageID?: unknown }
                    to?: unknown
                    revert?: { messageID?: unknown }
                  }
                }).data
                const type = (event as { type?: string }).type
                if (data?.sessionID === undefined) return
                if (type === "session.forked") {
                  if (
                    data.parentID === undefined ||
                    (data.boundary?.type !== "before" && data.boundary?.type !== "through") ||
                    typeof data.boundary.messageID !== "string"
                  ) {
                    return
                  }
                  const boundary: ForkBoundary = {
                    type: data.boundary.type,
                    messageID: data.boundary.messageID,
                  }
                  await sessions.forked({ sessionID: data.sessionID, parentID: data.parentID, boundary })
                  return
                }
                if (type === "session.revert.staged") {
                  const messageID = data.revert?.messageID
                  if (typeof messageID === "string") {
                    sessions.revertStaged({ sessionID: data.sessionID, to: messageID })
                  }
                  return
                }
                if (type === "session.revert.cleared") {
                  sessions.revertCleared(data.sessionID)
                  return
                }
                if (type === "session.revert.committed" && typeof data.to === "string") {
                  await sessions.reverted({ sessionID: data.sessionID, to: data.to })
                }
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // With the bridge up, a `permission.asked` for one of our bridged calls is
      // unattended by definition (a Vibe-hosted session has no OpenCode UI), so
      // it is rejected as soon as it is published and the park fails with the
      // diagnostic (ARCHITECTURE §4.6). With the bridge off — the option off, no
      // runtime, or a listener that could not bind — nothing subscribes and no
      // ask is ever touched.
      if (hostBridge) {
        yield* Effect.forkScoped(
          ctx.event
            .subscribe({ types: ["permission.asked"] })
            .pipe(
              Stream.runForEach((event) =>
                Effect.promise(async () => {
                  // The request's own id and the tool call it belongs to: the plugin rejects
                  // exactly that request, and only when the call is a park it injected.
                  const data = (event as {
                    data?: {
                      id?: string
                      sessionID?: string
                      action?: string
                      resources?: ReadonlyArray<string>
                      source?: { id?: string }
                    }
                  }).data
                  if (data?.sessionID === undefined || data.action === undefined) return
                  await sessions.permissionAsked({
                    sessionID: data.sessionID,
                    action: data.action,
                    resources: data.resources,
                    requestID: data.id,
                    toolCallId: data.source?.id,
                  })
                }),
              ),
              Effect.catchCause(() => Effect.void),
            ),
        )
      }

      // The `context` hook is not the bridge's: the request's message ids keep a
      // steer from cancelling the turn its own message starts, user-message ids anchor
      // native fork/rewind, and with the bridge on it publishes pending wakes (§3.5,
      // §3.9).
      yield* ctx.session.hook(
        "context",
        (event) =>
          Effect.sync(() => {
            sessions.observeContext(event.sessionID, event.messages)
            const ids = event.messages.map((message) => message.id)
            sessions.requestIds(
              event.sessionID,
              ids.filter((id): id is string => id !== undefined),
            )
            if (!hostBridge) return
            const wakes = sessions.wakeIdsFor(event.sessionID, ids)
            if (wakes.length > 0) event.options[WAKE_CHANNEL] = { notifications: wakes }
          }),
        { providerID: PROVIDER_ID },
      )
      // Every inbox event decides something for a running turn: an enqueue is a steer or a
      // wake, a delivery change can promote a queued message into a steer, and a
      // cancellation withdraws both a steer the turn recorded before Vibe started it and a
      // notification id no request carried yet (§3.5, §3.9).
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({ types: INBOX_EVENTS })
          .pipe(
            Stream.runForEach((event) =>
              Effect.promise(async () => {
                const data = (event as { data?: unknown }).data
                if (data !== undefined) sessions.inboxEvent(event.type, data)
              }),
            ),
            Effect.catchCause(() => Effect.void),
          ),
      )

      // The pre-started spare (§3.1): one idle child warmed for this location's directory,
      // so a session's first turn is not the one that pays the runtime's boot. A session in
      // another directory, as a worktree session is, simply spawns its own.
      const warm = () => {
        if (prestart) sessions.warm(ctx.location.directory)
      }

      // A refresh that starts after teardown must not spawn a child, so the
      // controller is aborted by the finalizer above (which also joins it).
      const refresh = Effect.gen(function* () {
        if (!binary) return
        const discovered = yield* Effect.promise(() =>
          discover({
            binary,
            ...(args ? { args } : {}),
            env,
            limits: readLimits({ env }),
            signal: discovery.signal,
          })
            // A refresh that fails publishes no provider and therefore no route, and
            // the catch below is silent by design, so these two lines are the only
            // trace such an activation leaves (ARCHITECTURE §3.7).
            .then((found) => {
              if (found.warning) console.error(`[vibe-agent] discovery.cleanup ${sanitize(found.warning)}`)
              return found
            })
            .catch((error: unknown) => {
              const line = discoveryFailureLine(error, discovery.signal.aborted)
              if (line) console.error(line)
              throw error
            }),
        )
        if (discovered.models.length === 0) return
        if (JSON.stringify([discovered.models, discovered.image]) === JSON.stringify([catalog, image])) return
        catalog = [...discovered.models]
        image = discovered.image
        yield* ctx.storage.set(
          STORAGE_CATALOG,
          { models: discovered.models, image: discovered.image, fetched: Date.now(), v: CATALOG_VERSION } as never,
        )
        yield* ctx.provider.reload()
      }).pipe(Effect.catchCause(() => Effect.void))
      // Only a missing or stale cache is refreshed; a fresh one is served as is. The spare
      // starts after that fiber finishes rather than beside it: discovery boots a runtime of
      // its own, and two Python cold starts at once only make each other slower (§3.1).
      if (!cached || Date.now() - cached.fetched > CATALOG_TTL_MS) {
        yield* Effect.forkScoped(warmAfterRefresh(refresh, warm))
      } else {
        warm()
      }

    }).pipe(Effect.orDie),
})

/**
 * What a refresh reports when discovery fails (ARCHITECTURE §3.7). A refresh aborted
 * by teardown is rejected with the same shape as a broken child — the finalizer aborts
 * the signal and discovery throws "stopped" — so a stopped discovery reports nothing:
 * an expected shutdown must never read as a failure in the host's log. Anything else
 * is reported with its cleanup cause, because a failed refresh publishes no provider
 * and therefore leaves no other trace.
 */
export function discoveryFailureLine(error: unknown, stopped: boolean): string | undefined {
  if (stopped) return undefined
  const reason = error instanceof Error ? error.message : String(error)
  const cause = (error as { cause?: { message?: string } }).cause?.message
  return `[vibe-agent] discovery.failed ${sanitize(cause ? `${reason} <- ${cause}` : reason)}`
}

/**
 * Warms the spare once the refresh has finished, and only then (ARCHITECTURE §3.1).
 *
 * It is `andThen`, not a finalizer on the refresh: a scope's finalizers run in reverse
 * order, so the fork's interrupt arrives at teardown while the discovery child is still
 * being waited on. A finalizer would start a spare at that moment — beside the process it
 * exists not to compete with, and at shutdown, where nothing would adopt it.
 */
export function warmAfterRefresh(refresh: Effect.Effect<void>, warm: () => void): Effect.Effect<void> {
  return refresh.pipe(Effect.andThen(Effect.sync(warm)))
}

/**
 * The `model.request` handoff (ARCHITECTURE §3.3): the request kind, so a title,
 * compaction or generate request can be refused with a clear error, the effective
 * agent, which the permission relay asserts with, and the live generation, which is
 * what a cached language model routes by. Nothing else is carried and nothing is
 * stored: the session id is core's own header.
 */
export function modelRequest(generation: string): (event: ModelRequestEvent) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.headers[KIND_HEADER] = event.kind
      event.headers[AGENT_HEADER] = event.agent
      event.headers[ROUTE_HEADER] = generation
    })
}

/** The retry veto: a Vibe turn is never replayed by the host (ARCHITECTURE §3.5). */
export function vetRetry(): (event: { decision: { retry: boolean; delay?: number } }) => Effect.Effect<void> {
  return (event) =>
    Effect.sync(() => {
      event.decision = { retry: false }
    })
}

/** What the host hands a command when it runs: the arguments typed after it, and how to deliver it. */
export interface CommandInvocation {
  readonly sessionID: string
  readonly prompt: { readonly text: string }
  readonly delivery: unknown
}

/** One command as the host's editor takes it: the name it is listed under, its line, and what it does. */
export interface CommandEntry {
  readonly name: string
  readonly description?: string
  readonly execute: (input: CommandInvocation) => Effect.Effect<void, unknown>
}

/** What the editor offered to the callback holds; only `add` is called. */
export interface CommandDraft {
  add(entry: CommandEntry): void
}

/** A registration the plugin never disposes separately: the host's own reload drops it. */
export interface CommandRegistration {
  readonly dispose: Effect.Effect<void>
}

/**
 * The part of the host's command domain this plugin depends on. Structural on purpose,
 * the way `SkillDomain` is: the host's editor carries methods this plugin never calls.
 */
export interface CommandDomain {
  readonly transform: (callback: (draft: CommandDraft) => void) => Effect.Effect<CommandRegistration, never, Scope.Scope>
}

/** What a command submits with: the session it ran in, the command text, and the caller's delivery. */
export interface CommandSubmission {
  readonly sessionID: string
  readonly text: string
  readonly delivery: unknown
}

/** The session prompt a command submits through. */
export interface CommandSubmitter {
  prompt(input: CommandSubmission): Effect.Effect<unknown, unknown>
}

/**
 * Vibe's own slash commands, as the commands OpenCode lists (README "Vibe commands"):
 * each is registered as `vibe-<name>` and submits `/<name> <args>` into the session it
 * ran in. The delivery is the one OpenCode chose, unchanged: a steered command cancels
 * the running turn and a queued one waits, because that is the user's own choice.
 *
 * Vibe runs a command only when the prompt starts with `/name`
 * (`.upstream/mistral-vibe/vibe/acp/commands/controller.py:123-126`), so `followUp` sends a
 * lone command as the bare command line instead of the `<user>` block every other message
 * renders to. Two cases still do not arrive as commands: a command as a session's first
 * message, whose prompt carries the system seed in front of it, and one delivered together
 * with another message, which is wrapped again with it. Both are answered as chat.
 */
export function registerCommands(
  domain: CommandDomain,
  session: CommandSubmitter,
): Effect.Effect<void, never, Scope.Scope> {
  return domain
    .transform((draft) => {
      for (const command of VIBE_COMMANDS) {
        draft.add({
          name: `vibe-${command.name}`,
          description: command.description,
          execute: (input) =>
            session
              .prompt({
                // The typed text becomes the command; whatever else the invocation carries stays.
                ...input.prompt,
                sessionID: input.sessionID,
                text: commandText(command.name, input.prompt.text),
                delivery: input.delivery,
              })
              .pipe(Effect.asVoid),
        })
      }
    })
    .pipe(Effect.asVoid)
}

/** The fields of the public `model.request` hook this plugin reads. */
export interface ModelRequestEvent {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly headers: Record<string, string>
}

/**
 * The session's own directory: the child's cwd and the resource base for every
 * relayed path (ARCHITECTURE §3.1). Anything else — no location, or not a string — is a
 * refusal, never a fallback to this process's cwd.
 */
export function sessionDirectory(session: unknown, sessionID: string): string {
  const location = (session as { readonly location?: { readonly directory?: unknown } } | undefined)?.location
  const directory = location?.directory
  if (typeof directory !== "string" || directory.length === 0) {
    throw new Error(`vibe-agent: the session ${sessionID} has no location directory, so the request is refused`)
  }
  return directory
}

export function modelInfo(model: CatalogModel, image = false): Model.Info {
  const defaults = Model.Info.default(PROVIDER, Model.ID.make(model.id))
  const effort = strongest(model.thinking)
  return {
    ...defaults,
    name: model.name,
    // What a prompt may carry is never assumed, and never decided by one answer:
    // the runtime must advertise that it takes image blocks *and* the catalogue must
    // not say this model cannot, which `zai-glm-5-3` does while its runtime does
    // accept them (ARCHITECTURE §3.2). A catalogue silent about the model leaves the
    // runtime's answer standing, because inventing a restriction is as wrong as
    // inventing support. Its native tools are its own, not OpenCode's.
    capabilities: {
      ...defaults.capabilities,
      tools: true,
      input: image && model.vision !== false ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    // ACP publishes no window, so this is either the catalogue's
    // `max_context_length` or OpenCode's own default when it establishes none.
    // `usage_update.size` is Vibe's compaction budget, never used here (§3.6).
    // Vibe publishes no output cap either: generation is its own, and the default
    // stands rather than a zero that would read as "no output at all".
    limit: { context: model.context ?? defaults.limit.context, output: defaults.limit.output },
    variants: model.thinking.map((level) => ({
      id: Model.VariantID.make(level),
      settings: { thinking: level },
    })),
    // The model's own settings are what OpenCode's `Default` variant resolves to
    // (it selects no variant), so the strongest advertised effort goes here: a
    // model that advertises `off`/`low`/`high`/`max` defaults to `max`, and one
    // that stops at `high` defaults to `high`. An explicit variant, an OMO agent's
    // `variant` and the approval policy (§4.4) all override it, because they are
    // merged over these settings.
    settings: {
      mode: DEFAULT_APPROVAL_MODE,
      ...(effort === undefined ? {} : { thinking: effort }),
    },
  } as unknown as Model.Info
}

/**
 * The catalogue a resolution failure registers (D8): exactly one model, whose own name
 * carries the state so the picker says what happened before anything is selected. Its
 * answer comes from `PLACEHOLDER_TEXT` when a request reaches it, so no child, session
 * or discovery is involved — and `refresh` below returns immediately with no `binary`,
 * so nothing is discovered and no cache is written over the user's.
 */
export function placeholders(failure: RuntimeFailure): CatalogModel[] {
  const id = failure.reason === "missing" ? VIBE_NOT_INSTALLED : VIBE_OUTDATED
  const name =
    failure.reason === "missing"
      ? "Vibe not installed — select for the fix"
      : `Vibe ${failure.version ?? "below 3.2.0"} is too old — select for the fix`
  return [{ id, name, thinking: [] }]
}

async function readCache(ctx: Plugin.Context): Promise<CatalogCache | undefined> {
  const value = (await Effect.runPromise(ctx.storage.get(STORAGE_CATALOG))) as CatalogCache | undefined
  if (!value || !Array.isArray(value.models) || value.v !== CATALOG_VERSION) return undefined
  return { models: value.models, fetched: typeof value.fetched === "number" ? value.fetched : 0, image: value.image === true }
}

function stringOption(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function argsOption(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const args = value.filter((entry): entry is string => typeof entry === "string")
  return args.length > 0 ? args : undefined
}

/**
 * What activation does with a `hostTools` decision (ARCHITECTURE §4.6). A default-on
 * option must never fail activation for a user who has no JavaScript runtime: the
 * bridge is a capability, not a precondition, so a missing runtime is a logged
 * disable. An explicit `bridgeBinary` that is not an existing file still throws,
 * before this is called — that is a configuration error, not a missing dependency.
 *
 * The generation decides the endpoint name, which is random and carries no secret;
 * that name travels in the bridge's argv, so Vibe's descriptor cache — which keys on
 * argv and not on env values — always spawns a fresh process instead of attaching a
 * stale one to a new generation. The token that authenticates a session's pipe is
 * derived from that same generation inside `Bridge` and travels only in the entry's
 * environment, where it is not public.
 */
export function wireBridge(
  decision: HostToolsDecision,
  binary: string | undefined,
  script: string,
): { readonly bridge?: BridgeOptions; readonly disabled?: string } {
  if (decision.mode === "off") return {}
  if (binary === undefined) {
    return {
      disabled:
        "[vibe-agent] hostTools.disabled no JavaScript runtime for the private host bridge; " +
        "set the plugin option `bridgeBinary` to node, or put `node` on PATH",
    }
  }
  return { bridge: { binary, script } }
}

/**
 * The `bridgeBinary` plugin option (ARCHITECTURE §4.6): absent means `node` on
 * `PATH`. An explicit value goes through the same `canonicalPath` check as
 * `binary` — a relative or nonexistent path fails this activation loudly, not a
 * spawn deep in a session. The running process's own executable is never a
 * candidate: in a packaged host it is the host binary and cannot run a script.
 */
export function bridgeBinaryOption(value: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = stringOption(value)
  if (explicit === undefined) return locateNode({ env })
  const resolved = canonicalPath(explicit)
  if (resolved === undefined) {
    throw new Error(
      `vibe-agent: the \`bridgeBinary\` plugin option ${JSON.stringify(explicit)} is not an absolute path to an ` +
        "existing file, so activation is refused; point it at a JavaScript runtime (for example node), or leave " +
        "it unset to use `node` on PATH",
    )
  }
  return resolved
}
