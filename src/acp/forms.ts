// The OpenCode form surface, as the ACP client needs it (ARCHITECTURE §4.7).
//
// Vibe's `ask_user_question` is enabled only when the client advertises
// `elicitation.form` (`vibe/acp/agent.py:808`). OpenCode 2.4.x already owns the
// UI those answers belong to: its own `question` tool creates a `Form` and the
// desktop/TUI render it. This module reaches that same API over the local
// service, so the plugin can show the question without adding a second UI.
//
// The bridge is deliberately boring: create a form, wait for its state, cancel
// it when the turn ends. It never runs a tool and never reads a file. The
// service is the one this process is registered as (`server.info().pid`), not
// merely whichever local service exists first: a form created in another
// server's database would never reach this session's dock.

import { OpenCode } from "@opencode/client"
import type { FormDetail, FormMetadata } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { Form } from "@opencode/schema/form"

/** How often a pending form is read while the turn waits for the user. */
const POLL_MS = 400

/** A form this bridge asked OpenCode to show. */
export interface FormCreateInput {
  readonly sessionID: string
  readonly title: string
  readonly metadata?: FormMetadata
  readonly fields: readonly Form.Field[]
}

/** What became of a form: an answer, a dismissal, an abort, or a failed read. */
export type FormOutcome =
  | { readonly status: "answered"; readonly answer: Form.Answer }
  | { readonly status: "cancelled"; readonly message?: string }
  | { readonly status: "aborted" }
  | { readonly status: "failed"; readonly message: string }

/** The slice of OpenCode's form API the ACP client uses. */
export interface FormBridge {
  create(input: FormCreateInput): Promise<{ readonly id: string }>
  wait(input: { readonly sessionID: string; readonly formID: string; readonly signal: AbortSignal }): Promise<FormOutcome>
  cancel(input: { readonly sessionID: string; readonly formID: string; readonly message?: string }): Promise<void>
}

/** What connecting found: a bridge, or the one line that says why there is none. */
export interface FormsConnection {
  readonly forms?: FormBridge
  readonly disabled?: string
}

export interface ConnectFormsOptions {
  /**
   * When set, the discovered service must be this process. The plugin passes
   * `process.pid`; a test that drives the registry from outside the host omits
   * it, because there it deliberately uses the host's own service.
   */
  readonly hostPID?: number
}

type Client = ReturnType<typeof OpenCode.make>

class ClientForms implements FormBridge {
  private readonly client: Client

  constructor(client: Client) {
    this.client = client
  }

  async create(input: FormCreateInput): Promise<{ readonly id: string }> {
    const form = await withTimeout(
      this.client.session.form.create({
        sessionID: input.sessionID,
        title: input.title,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        // SAFETY: the mapper never returns an empty list; the cast only drops the
        // non-empty brand, which the server checks again.
        fields: input.fields as unknown as Form.Fields,
      }),
      5_000,
    )
    return { id: form.id }
  }

  async wait(input: {
    readonly sessionID: string
    readonly formID: string
    readonly signal: AbortSignal
  }): Promise<FormOutcome> {
    for (;;) {
      if (input.signal.aborted) return { status: "aborted" }
      let detail: FormDetail
      try {
        detail = await withTimeout(
          this.client.session.form.get({
            sessionID: input.sessionID,
            formID: input.formID,
          }),
          5_000,
        )
      } catch (error) {
        return { status: "failed", message: messageOf(error) }
      }
      if (detail.state.status === "answered") {
        // SAFETY: the mapper only creates fields whose values are the ACP
        // primitive set (string, number, boolean, string[]), and the server
        // validates the form answer against those fields before settling it.
        return { status: "answered", answer: detail.state.answer as unknown as Form.Answer }
      }
      if (detail.state.status === "cancelled") {
        return {
          status: "cancelled",
          ...(detail.state.message === undefined ? {} : { message: detail.state.message }),
        }
      }
      await sleep(POLL_MS, input.signal)
    }
  }

  async cancel(input: {
    readonly sessionID: string
    readonly formID: string
    readonly message?: string
  }): Promise<void> {
    try {
      await withTimeout(
        this.client.session.form.cancel({
          sessionID: input.sessionID,
          formID: input.formID,
          ...(input.message === undefined ? {} : { message: input.message }),
        }),
        2_000,
      )
    } catch {
      // The form may have been answered or dismissed between the last read and
      // this cancel. Settled is exactly the state this call wanted.
    }
  }
}

/**
 * Finds the local OpenCode service and turns it into a form bridge. A missing
 * or foreign service is a logged disable, not an activation failure: the
 * plugin keeps serving, and `question` stays on the host-tool bridge.
 */
export async function connectOpenCodeForms(options: ConnectFormsOptions = {}): Promise<FormsConnection> {
  let last: FormsConnection = { disabled: "no local OpenCode service is registered" }
  // Activation can race the host's own service registration by a few hundred
  // milliseconds on a cold start. Retrying that narrow window is cheaper than a
  // restart, and a foreign service is never retried: its pid will not change.
  for (let attempt = 0; attempt < 3; attempt++) {
    last = await attemptConnect(options)
    if (last.forms !== undefined || last.disabled?.startsWith("the registered service is process")) {
      return last
    }
    if (attempt < 2) await delay(200)
  }
  return last
}

async function attemptConnect(options: ConnectFormsOptions): Promise<FormsConnection> {
  let endpoint: Awaited<ReturnType<typeof Service.discover>>
  try {
    endpoint = await Service.discover()
  } catch (error) {
    return { disabled: `the local OpenCode service could not be discovered (${messageOf(error)})` }
  }
  if (endpoint === undefined) return { disabled: "no local OpenCode service is registered" }

  const client = OpenCode.make({
    baseUrl: loopback(endpoint.url),
    headers: Service.headers(endpoint),
  })

  let info: Awaited<ReturnType<typeof client.server.info>>
  try {
    info = await withTimeout(client.server.info(), 2_000)
  } catch (error) {
    return { disabled: `the local OpenCode service did not answer (${messageOf(error)})` }
  }
  if (options.hostPID !== undefined && info.pid !== options.hostPID) {
    return {
      disabled: `the registered service is process ${info.pid}, not this host (${options.hostPID})`,
    }
  }
  return { forms: new ClientForms(client) }
}

/** A wildcard bind is not an address a client can connect to; the loopback is. */
function loopback(value: string): string {
  try {
    const url = new URL(value)
    if (url.hostname === "0.0.0.0" || url.hostname === "::" || url.hostname === "[::]") {
      url.hostname = "127.0.0.1"
    }
    return url.origin
  } catch {
    return value
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
