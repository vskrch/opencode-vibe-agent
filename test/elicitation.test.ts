// ACP elicitation -> OpenCode form (ARCHITECTURE §4.7).
//
// The mapper is pure, so its cases are asserted directly. The roundtrip uses
// the same fake ACP agent as the rest of the suite: it sends `elicitation/create`
// exactly as Vibe 3.2.0 does from `ask_user_question`, the harness answers with
// a scripted form, and the response travels back as ACP content.

import { describe, expect, test } from "bun:test"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk"

import { answerOf, mapElicitation } from "../src/acp/elicitation.ts"
import type { FormBridge, FormCreateInput, FormOutcome } from "../src/acp/forms.ts"
import { PASSED_TOOLS, harness, userPrompt, waitFor } from "./lib/harness.ts"

const QUESTION_TOOL: LanguageModelV3FunctionTool = {
  type: "function",
  name: "question",
  description: "Ask the user a question.",
  inputSchema: { type: "object", properties: {} },
}

/** A form surface a test controls: no network, no OpenCode, explicit outcomes. */
class MemoryForms implements FormBridge {
  readonly created: Array<{ readonly id: string; readonly input: FormCreateInput }> = []
  readonly cancelled: string[] = []
  private readonly waiting = new Map<string, (outcome: FormOutcome) => void>()
  private readonly settled = new Map<string, FormOutcome>()
  private next = 1

  async create(input: FormCreateInput): Promise<{ readonly id: string }> {
    const id = `form-${this.next++}`
    this.created.push({ id, input })
    return { id }
  }

  wait(input: {
    readonly sessionID: string
    readonly formID: string
    readonly signal: AbortSignal
  }): Promise<FormOutcome> {
    const already = this.settled.get(input.formID)
    if (already !== undefined) return Promise.resolve(already)
    return new Promise((resolve) => {
      if (input.signal.aborted) {
        resolve({ status: "aborted" })
        return
      }
      this.waiting.set(input.formID, resolve)
      input.signal.addEventListener("abort", () => resolve({ status: "aborted" }), { once: true })
    })
  }

  async cancel(input: { readonly sessionID: string; readonly formID: string; readonly message?: string }): Promise<void> {
    this.cancelled.push(input.formID)
  }

  answer(formID: string, answer: Record<string, string | number | boolean | string[]>): void {
    this.settle(formID, { status: "answered", answer })
  }

  dismiss(formID: string): void {
    this.settle(formID, { status: "cancelled" })
  }

  private settle(formID: string, outcome: FormOutcome): void {
    this.settled.set(formID, outcome)
    this.waiting.get(formID)?.(outcome)
    this.waiting.delete(formID)
  }
}

function formRequest(schema: unknown, message = "User input required"): CreateElicitationRequest {
  return {
    sessionId: "session-1",
    mode: "form",
    message,
    requestedSchema: schema,
  } as CreateElicitationRequest
}

function formOf(mapped: ReturnType<typeof mapElicitation>) {
  if (mapped.kind !== "form") throw new Error(`expected a form, got ${mapped.kind}`)
  return mapped.form
}

describe("mapElicitation", () => {
  test("maps a single choice to an OpenCode question field", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "string",
              title: "Ship?",
              description: "Ship this build?",
              oneOf: [
                { const: "yes", title: "Yes" },
                { const: "no", title: "No" },
              ],
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.metadata).toEqual({ kind: "question" })
    expect(form.fields).toEqual([
      {
        key: "q0",
        type: "string",
        title: "Ship?",
        description: "Ship this build?",
        required: true,
        options: [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" },
        ],
        custom: true,
      },
    ])
  })

  test("maps a multi choice to a multiselect field", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "array",
              title: "Pick",
              description: "Pick any",
              items: {
                anyOf: [
                  { const: "A", title: "A" },
                  { const: "B", title: "B" },
                ],
              },
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({
      key: "q0",
      type: "multiselect",
      title: "Pick",
      description: "Pick any",
      required: true,
      custom: true,
      minItems: 1,
      options: [
        { value: "A", label: "A" },
        { value: "B", label: "B" },
      ],
    })
  })

  test("maps free text to a string field with the dock's own answer", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: { q0: { type: "string", title: "Name", description: "Your name", maxLength: 200 } },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({ type: "string", custom: true })
    expect(form.fields[0]).not.toHaveProperty("options")
  })

  test("refuses a free-text secret", () => {
    const mapped = mapElicitation(
      formRequest({
        type: "object",
        properties: { q0: { type: "string", title: "API key", description: "Paste the key", format: "password" } },
        required: ["q0"],
      }),
    )
    expect(mapped.kind).toBe("refuse")
  })

  test("keeps a secret-like choice but removes its free-text escape", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: {
              type: "string",
              title: "Token",
              description: "Which token?",
              oneOf: [
                { const: "a", title: "Token A" },
                { const: "b", title: "Token B" },
              ],
            },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(form.fields[0]).toMatchObject({ type: "string", custom: false })
  })

  test("maps numbers and booleans to the generic dock", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            count: { type: "integer", title: "Count", minimum: 1 },
            ok: { type: "boolean", title: "OK", default: true },
          },
          required: ["count"],
        }),
      ),
    )
    expect(form.metadata).toEqual({ kind: "mcp-elicitation" })
    expect(form.fields[0]).toMatchObject({ type: "integer", minimum: 1 })
    expect(form.fields[1]).toMatchObject({ type: "boolean", default: true })
  })

  test("refuses URL elicitation", () => {
    const mapped = mapElicitation({
      sessionId: "session-1",
      mode: "url",
      message: "Open this",
      elicitationId: "e1",
      url: "https://example.invalid",
    } as unknown as CreateElicitationRequest)
    expect(mapped.kind).toBe("refuse")
  })

  test("turns a form answer into ACP content and requires required keys", () => {
    const form = formOf(
      mapElicitation(
        formRequest({
          type: "object",
          properties: {
            q0: { type: "string", title: "Pick", oneOf: [{ const: "A", title: "A" }] },
          },
          required: ["q0"],
        }),
      ),
    )
    expect(answerOf(form.fields, { q0: "A" })).toEqual({ q0: "A" })
    expect(answerOf(form.fields, {})).toBeUndefined()
  })
})

describe("elicitation roundtrip", () => {
  test("advertises form elicitation and returns the answered content", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "answered" }]] }, { forms })
    const turn = h.drive({ prompt: userPrompt("ask me") })
    const created = await waitFor(() => forms.created[0])
    expect(created.input.metadata).toEqual({ kind: "question" })
    forms.answer(created.id, { q0: "A" })
    await turn

    const init = h.entries("recv").find((entry) => entry.method === "initialize")
    expect((init?.capabilities as { elicitation?: unknown } | undefined)?.elicitation).toEqual({ form: {} })
    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "accept", content: { q0: "A" } })
    await h.dispose()
  })

  test("does not advertise elicitation without a form surface", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] })
    await h.drive({ prompt: userPrompt("hello") })
    const init = h.entries("recv").find((entry) => entry.method === "initialize")
    expect((init?.capabilities as { elicitation?: unknown } | undefined)?.elicitation).toBeUndefined()
    await h.dispose()
  })

  test("a dismissed form cancels the ACP request and the OpenCode form", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ elicitation: {} }, { text: "done" }]] }, { forms })
    const turn = h.drive({ prompt: userPrompt("ask me") })
    const created = await waitFor(() => forms.created[0])
    forms.dismiss(created.id)
    await turn

    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "cancel" })
    expect(forms.cancelled).toContain(created.id)
    await h.dispose()
  })

  test("a form that outlives its bound is cancelled and answered as cancel", async () => {
    const forms = new MemoryForms()
    const h = harness(
      { turns: [[{ elicitation: {} }, { text: "done" }]] },
      { forms, elicitationTimeoutMs: 120 },
    )
    await h.drive({ prompt: userPrompt("ask me") })
    const form = forms.created[0]
    if (form === undefined) throw new Error("the elicitation created no form")
    expect(h.entries("elicitation-answer")[0]?.answer).toEqual({ action: "cancel" })
    expect(forms.cancelled).toContain(form.id)
    await h.dispose()
  })

  test("with a form surface the host question tool is not bridged", async () => {
    const forms = new MemoryForms()
    const h = harness({ turns: [[{ text: "ok" }]] }, { hostTools: [], forms })
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const tools = await waitFor(() => h.entries("mcp-tools")[0]?.tools as string[] | undefined)
    expect(tools).toContain("subagent")
    expect(tools).not.toContain("question")
    await h.dispose()
  })

  test("a session stopped while forms.create is in flight cancels the created form instead of stalling", async () => {
    const inner = new MemoryForms()
    let createEntered: (() => void) | undefined
    let finishCreate: (() => void) | undefined
    const forms: FormBridge = {
      async create(input) {
        createEntered?.()
        await new Promise<void>((resolve) => {
          finishCreate = resolve
        })
        return inner.create(input)
      },
      wait: (input) => inner.wait(input),
      cancel: (input) => inner.cancel(input),
    }
    const h = harness(
      { turns: [[{ elicitation: {} }, { text: "done" }]] },
      { forms, elicitationTimeoutMs: 5_000 },
    )
    const entered = new Promise<void>((resolve) => {
      createEntered = resolve
    })
    const turn = h.settle({ prompt: userPrompt("ask me") })
    await entered
    const stopping = h.sessions.stop("session-1", "deleted")
    finishCreate?.()
    await stopping
    await turn
    expect(inner.created).toHaveLength(1)
    expect(inner.cancelled).toContain(inner.created[0]!.id)
    await h.dispose()
  })

  test("without a form surface the host question tool stays bridged", async () => {
    const h = harness({ turns: [[{ text: "ok" }]] }, { hostTools: [] })
    await h.ready()
    await h.drive({ prompt: userPrompt("hello"), tools: [QUESTION_TOOL, ...PASSED_TOOLS] })
    const tools = await waitFor(() => h.entries("mcp-tools")[0]?.tools as string[] | undefined)
    expect(tools).toContain("question")
    await h.dispose()
  })
})
