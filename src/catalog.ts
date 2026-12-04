// Dynamic model and thinking discovery (ARCHITECTURE §3.7).
//
// One throwaway session in an empty directory: `session/new`, one
// `set_config_option(model)` to make Vibe load the remote catalog, then each model's
// thinking levels and its approval modes. A model's levels come from its own catalogue
// entry; only a runtime that names none there is made current to have them read back.
// Model ids are never hardcoded here, and no inference happens: the catalogue is what
// the install offers.
//
// The child is the launcher every other child uses — the user's own Vibe home and
// environment, contained in a Job Object or a process group. The catalogue leaves
// only with a positive teardown: a close that throws or cannot prove the tree gone
// fails the request, and when the request had already failed its own error is what
// propagates, with the cleanup attached as the cause.

import { AcpClient, levelId, type ConfigOption } from "./acp/client.ts"
import type { Limits } from "./model/limits.ts"
import type { SpawnSeam, Teardown } from "./runtime/process.ts"
import { createScratch, message, rmWithRetryAsync } from "./temp.ts"

export interface CatalogModel {
  readonly id: string
  readonly name: string
  /** The thinking levels Vibe advertises for this model, in its own ascending order. */
  readonly thinking: string[]
  /**
   * The model's context window in tokens, when the catalogue establishes it
   * (`./model/limits.ts`). ACP publishes none, so an absent value means "not
   * established", never a guess.
   */
  readonly context?: number
  /**
   * Whether this model itself takes image input, when the catalogue says. The
   * runtime's own `promptCapabilities.image` answers for all its models at once, so
   * an absent value means "the catalogue is silent", never "assume it does" and
   * never "assume it does not" (ARCHITECTURE §3.2).
   */
  readonly vision?: boolean
}

/**
 * A catalogue entry while it is being built. Its readers get `CatalogModel`, where every
 * field is readonly; here the two optional answers are added after the fact, so an
 * absent one stays absent instead of being written as `undefined`.
 */
interface CatalogEntry {
  readonly id: string
  readonly name: string
  readonly thinking: string[]
  context?: number
  vision?: boolean
}

/** What one discovery child established: the models, and what a prompt may carry. */
export interface Discovery {
  readonly models: ReadonlyArray<CatalogModel>
  /** `promptCapabilities.image` from this runtime's own `initialize` (ARCHITECTURE §3.2). */
  readonly image: boolean
  /** A teardown failure that cost no catalogue; the caller logs it. */
  readonly warning?: string
}

export interface DiscoverInput {
  readonly binary: string
  /** The catalogue's windows, by model id; `undefined` publishes none. */
  readonly limits?: Limits
  readonly args?: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly seam?: SpawnSeam
  /** Teardown: a starting discovery child is closed instead of awaited. */
  readonly signal?: AbortSignal
  /**
   * How the scratch directory is discarded; the real one removes it. Injectable so
   * a removal that throws can be exercised, exactly as `seam` injects containment.
   */
  readonly discard?: (path: string) => void | Promise<void>
}

export class DiscoveryRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DiscoveryRefused"
  }
}

export async function discover(input: DiscoverInput): Promise<Discovery> {
  // The scratch area lives under one parent, and it is used only when it is provably
  // this plugin's own (`./temp.ts`): a parent that is a link, a file or another user's is
  // neither swept nor entered, and the directory becomes 0.1.1's plain one instead. The
  // sweep is best effort either way and never withholds this catalogue.
  const scratch = createScratch()
  const cwd = scratch.dir
  const discard = input.discard ?? rmWithRetryAsync
  let failure: unknown
  let discovered: Discovery | undefined
  try {
    discovered = await session(input, cwd)
  } catch (error) {
    failure = error
  }
  // The scratch directory is removed on every exit, and a removal that throws must
  // not replace a failure the request already had: both facts are kept.
  let removal: unknown
  try {
    await discard(cwd)
  } catch (error) {
    removal = error
  }
  if (removal !== undefined) {
    // A scratch directory that cannot be removed is a hygiene failure, not a reason
    // to withhold a catalogue this discovery already produced: on Windows a
    // background child that inherited the directory as its cwd makes the removal
    // throw `EBUSY`, and withholding would turn that into no provider and no route.
    // The directory is left in place either way, so the catalogue is served and the
    // failure travels out as a warning instead.
    const cleanup =
      `vibe-agent: the discovery scratch directory could not be removed (${message(removal)}), ` +
      "so it is left in place."
    if (failure === undefined && discovered !== undefined) {
      return withWarning(discovered, oneLine(cleanup, scratch.note))
    }
    throw withCleanup(failure, new DiscoveryRefused(cleanup))
  }
  if (failure !== undefined) throw failure
  return withWarning(discovered ?? { models: [], image: false }, scratch.note)
}

/** The one warning a caller logs, or none: a clean discovery reports nothing. */
function withWarning(found: Discovery, warning: string | undefined): Discovery {
  return warning === undefined ? found : { ...found, warning }
}

/** Two facts about the scratch area, as the single line the host logs. */
function oneLine(...lines: Array<string | undefined>): string | undefined {
  const kept = lines.filter((line): line is string => line !== undefined)
  return kept.length === 0 ? undefined : kept.join(" ")
}

/**
 * Failing and cleaning up are two facts. The request's own failure is what the
 * caller propagates — its type and message decide the host's behaviour — so the
 * cleanup is attached as its `cause`; an error that cannot carry one becomes an
 * aggregate that holds both.
 */
function withCleanup(failure: unknown, cleanup: Error): unknown {
  if (failure === undefined) return cleanup
  if (failure instanceof Error) {
    try {
      Object.defineProperty(failure, "cause", { value: cleanup, configurable: true, writable: true })
      return failure
    } catch {
      // A frozen error cannot carry a cause.
    }
  }
  return new AggregateError([failure, cleanup], "vibe-agent: the request failed and its teardown also failed")
}

/** Discovery owns its child itself: no `Sessions` disposal may stop it. */
const OWNER = Symbol("vibe-agent.discovery")

async function session(input: DiscoverInput, cwd: string): Promise<Discovery> {
  const client = AcpClient.start({
    binary: input.binary,
    args: input.args,
    seam: input.seam,
    cwd,
    env: input.env,
    owner: OWNER,
    onUpdate: () => {},
    // Discovery never prompts, so nothing may ever be approved here.
    onPermission: async () => "cancelled",
  })
  const onAbort = () => {
    client.terminate()
    void client.close().catch(() => {})
  }
  input.signal?.addEventListener("abort", onAbort, { once: true })
  let failure: unknown
  try {
    if (input.signal?.aborted) throw new DiscoveryRefused("vibe-agent: discovery was stopped")
    const capabilities = await client.initialize()
    const opened = await client.newSession(cwd)
    let options = opened.configOptions ?? []
    let models = selectValues(options, "model")
    const sessionOnly = capabilities.sessionOnlyConfig ? { sessionOnly: true } : undefined
    // The first advertisement can predate the remote catalog; one write loads it.
    const loaded =
      models.length === 0 ? undefined : await client.setConfigOption(opened.sessionId, "model", models[0]!, sessionOnly)
    if (loaded) {
      options = loaded.configOptions ?? options
      const refreshed = selectValues(options, "model")
      if (refreshed.length > 0) models = refreshed
    }

    const catalog: CatalogModel[] = []
    let current = options
    for (const id of models) {
      // A model entry that carries its own levels answers without being selected;
      // switching is what is left for a runtime that names them nowhere else.
      const levels = levelsOf(current, id)
      if (levels === undefined && id !== currentModel(current)) {
        const response = await client.setConfigOption(opened.sessionId, "model", id, sessionOnly)
        current = response.configOptions ?? current
      }
      const name = optionValueName(current, "model", id) ?? id
      const context = input.limits?.context(id)
      const vision = input.limits?.vision(id)
      // An absent window or image answer stays absent, so `context` is only there when
      // the catalogue established it.
      const entry: CatalogEntry = {
        id,
        name,
        thinking: levels ?? selectValues(current, levelId(current)),
      }
      if (context !== undefined) entry.context = context
      if (vision !== undefined) entry.vision = vision
      catalog.push(entry)
    }
    // The catalogue leaves only through the close below: a `throw` in the `finally`
    // overrides this return, so an unproven teardown can never hand one back.
    return { models: catalog, image: capabilities.image }
  } catch (error) {
    failure = error
    throw error
  } finally {
    input.signal?.removeEventListener("abort", onAbort)
    const cleanup = await closed(client)
    if (cleanup !== undefined) throw withCleanup(failure, cleanup)
  }
}

function option(options: readonly ConfigOption[], id: string): ConfigOption | undefined {
  return options.find((candidate) => candidate.id === id)
}

/**
 * Closes the discovery child and reports why its tree is not proven gone, or
 * `undefined` when it is: the catalogue would otherwise describe a session whose
 * orphan is still running, so a throwing close and an absent teardown are errors
 * too, not notes.
 */
async function closed(client: AcpClient): Promise<DiscoveryRefused | undefined> {
  let teardown: Teardown | undefined
  try {
    teardown = await client.close()
  } catch (error) {
    return new DiscoveryRefused(
      `vibe-agent: the discovery child could not be closed (${message(error)}), so its tree is not proven gone. ` +
        "The Job Object's kill-on-close remains in effect.",
    )
  }
  if (teardown?.confirmed === true) return undefined
  return new DiscoveryRefused(
    `vibe-agent: the discovery process tree could not be confirmed gone (${teardown?.note ?? "no teardown report"}). ` +
      "The Job Object's kill-on-close remains in effect.",
  )
}



/**
 * The strongest level a model advertises, which is what OpenCode's `Default`
 * variant resolves to. Vibe advertises its levels in ascending intensity — the
 * runtime's order, not an alphabetical one — so the last is the strongest. A model
 * that advertises none yields `undefined`, and no default is published.
 */
export function strongest(thinking: readonly string[]): string | undefined {
  return thinking.length === 0 ? undefined : thinking[thinking.length - 1]
}

function selectValues(options: readonly ConfigOption[], id: string): string[] {
  const found = option(options, id)
  if (!found || !Array.isArray(found.options)) return []
  const values: string[] = []
  for (const entry of found.options) {
    if (typeof entry?.value === "string" && entry.value.length > 0) values.push(entry.value)
  }
  return values
}

/**
 * The levels a model's own catalogue entry carries, or `undefined` when it names none
 * (ARCHITECTURE §3.7). Vibe 3.2.0 attaches them to the `model` option's values
 * (`_meta.thinking_levels`, vibe/acp/utils.py:190-208) so a client can show a model's
 * levels before switching to it; `undefined` is the runtime that does not, where the
 * caller's only route is to make the model current and read the selector back.
 */
function levelsOf(options: readonly ConfigOption[], id: string): string[] | undefined {
  const entry = option(options, "model")?.options?.find((candidate) => candidate.value === id)
  const levels = entry?._meta?.thinking_levels
  // ACP's `_meta` is another process's input, so an entry that is not an array is a
  // runtime that named no levels, and a value that is not a name is dropped: a malformed
  // bag costs its own levels, never the catalogue (§2.4).
  if (!Array.isArray(levels)) return undefined
  return levels.filter((level): level is string => typeof level === "string" && level.length > 0)
}

function optionValueName(options: readonly ConfigOption[], id: string, value: string): string | undefined {
  const found = option(options, id)
  return found?.options?.find((entry) => entry.value === value)?.name
}

function currentModel(options: readonly ConfigOption[]): string | undefined {
  const found = option(options, "model")
  return typeof found?.currentValue === "string" ? found.currentValue : undefined
}
