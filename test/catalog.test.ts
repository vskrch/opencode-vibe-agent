// Discovery (ARCHITECTURE §3.7; A2).
//
// One throwaway session in an empty directory, with the same launcher every other
// child uses and a contained child. Nothing here infers: the ids, names and
// thinking levels are what Vibe advertises, and no prompt is ever sent.

import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { DiscoveryRefused, discover } from "../src/catalog.ts"
import { ContainmentError, stopAll } from "../src/runtime/process.ts"
import { AGENT } from "./lib/harness.ts"

/** Two models with different level sets, so a per-model answer is distinguishable. */
const MODELS = [
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash", thinking: ["none", "low", "high", "max"] },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash", thinking: ["low", "high", "max"] },
]

function fixture(script: unknown): { stateDir: string; args: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "vibe-catalog-"))
  const scriptPath = join(dir, "script.json")
  const logPath = join(dir, "fake.jsonl")
  writeFileSync(scriptPath, JSON.stringify(script), "utf8")
  writeFileSync(logPath, "", "utf8")
  return { stateDir: dir, args: [AGENT, scriptPath, logPath, dir] }
}

function log(stateDir: string): Array<Record<string, unknown>> {
  return readFileSync(join(stateDir, "fake.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** How many `model` writes the fake received: the catalogue load, and any model switched to. */
function modelWrites(stateDir: string): number {
  return log(stateDir).filter((entry) => entry.ev === "config" && entry.configId === "model").length
}

/**
 * Discovery over a fresh scripted fixture, with the first advertised model
 * preselected. The scratch-area cases differ in what they plant around the parent;
 * the run itself is the same one every case here makes.
 */
async function discovered() {
  const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
  const found = await discover({ binary: process.execPath, args: f.args, env: process.env })
  return { stateDir: f.stateDir, found }
}

describe("A2 discovery", () => {
  test("it reports the ids, names and thinking levels Vibe advertises", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const { models: catalog } = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
    })
    expect(catalog.map((model) => model.id)).toEqual(MODELS.map((model) => model.id))
    expect(catalog[0]!.thinking).toEqual(["none", "low", "high", "max"])
    expect(catalog[1]!.name).toBe("GLM 5.3 Flash")
    // The ids are never hardcoded: they came from the fake's advertisement.
    expect(catalog.map((model) => model.id)).not.toContain("test-model")
  })

  // Vibe publishes each model's levels on its own catalogue entry, so the answer for a
  // model is readable without making that model the session's. A runtime that names none
  // there is the fallback: make the model current and read the selector back.
  const levelSources = [
    ["the model's own catalogue entry", { levelMeta: true }, 1],
    ["switching to that model", {}, 2],
  ] as const
  for (const [description, script, writes] of levelSources) {
    test(`levels come from ${description}`, async () => {
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], ...script })
      const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
      expect(catalog.map((model) => model.thinking)).toEqual([
        ["none", "low", "high", "max"],
        ["low", "high", "max"],
      ])
      // The one write every discovery makes loads the remote catalogue; a model write
      // beyond it is a switch, and only an entry without levels needs one.
      expect(modelWrites(f.stateDir)).toBe(writes)
    })
  }

  // `_meta` is another process's input, so an entry that carries something other than
  // levels costs those levels only: the names it does hold are kept, and nothing is thrown.
  const badEntries = [
    ["values that are not names", ["low", null, 7, "", "high"], ["low", "high"]],
    ["no levels at all", [], []],
  ] as const
  for (const [description, entryLevels, expected] of badEntries) {
    test(`an entry with ${description} answers without a switch`, async () => {
      const model = { id: MODELS[1]!.id, name: MODELS[1]!.name, thinking: [...expected], entryLevels }
      const f = fixture({ models: [model], initialModels: [model.id], levelMeta: true })
      const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
      expect(catalog.map((entry) => entry.thinking)).toEqual([[...expected]])
      // The load write only: the entry answered, so nothing was switched to.
      expect(modelWrites(f.stateDir)).toBe(1)
    })
  }

  test("the levels are discovered through the selector's thought_level category", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], levelId: "reasoning_effort" })
    const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(catalog[0]!.thinking).toEqual(["none", "low", "high", "max"])
  })

  test("a model's window comes from the catalogue passed in, and nothing is invented", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const { models: catalog } = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      limits: {
        context: (id) => (id === "zai-glm-5-3-flash" ? 1_048_576 : undefined),
        vision: () => undefined,
      },
    })
    expect(catalog.find((model) => model.id === "zai-glm-5-3-flash")?.context).toBe(1_048_576)
    // ACP publishes no window, so a model the catalogue does not establish carries
    // no `context` at all — the provider default is OpenCode's decision, not this one.
    expect(catalog.find((model) => model.id === "deepseek-v4-1-flash-1017")).not.toHaveProperty("context")
  })

  test("it reports what the runtime accepts in a prompt", async () => {
    const plain = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    expect((await discover({ binary: process.execPath, args: plain.args, env: process.env })).image).toBe(false)

    const vision = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], imageCapability: true })
    expect((await discover({ binary: process.execPath, args: vision.args, env: process.env })).image).toBe(true)
  })

  test("no prompt is ever sent", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(log(f.stateDir).filter((entry) => entry.method === "session/prompt")).toHaveLength(0)
  })

  test("the child is the user's own environment minus MISTRAL_API_KEY", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await discover({
      binary: process.execPath,
      args: f.args,
      env: { ...process.env, MISTRAL_API_KEY: "synthetic-not-a-real-key", VIBE_HOME: "C:\\users\\home\\.vibe" },
    })
    const raw = readFileSync(join(f.stateDir, "child-env.json"), "utf8")
    const env = JSON.parse(raw) as Record<string, string | null>
    expect(env.MISTRAL_API_KEY).toBeNull()
    // The user's own home is kept: this provider writes no configuration.
    expect(env.VIBE_HOME).toBe("set")
    // Nothing else about the environment is ever recorded.
    expect(Object.keys(env).sort()).toEqual(["MISTRAL_API_KEY", "PATH", "VIBE_HOME"])
  })

  test.skipIf(process.platform !== "win32")("a child that cannot be contained is refused", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    await expect(
      discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        seam: { contain: null },
      }),
    ).rejects.toThrow(ContainmentError)
  })

  test("an already-aborted discovery does not run", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      signal: AbortSignal.abort(),
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
    await stopAll()
  })

  test.skipIf(process.platform !== "win32")(
    "a discovery failure keeps its own error and carries the cleanup failure",
    async () => {
      // The request failed on its own terms (stopped before it started) and the
      // close cannot prove the tree gone. The caller gets the request's error,
      // with the teardown attached as its cause.
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let active: number | undefined = undefined
      const job = { active: () => active, terminate: () => {}, close: () => {} }
      const error = await discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        signal: AbortSignal.abort(),
        seam: { contain: () => job },
      }).then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expect(error).toBeInstanceOf(DiscoveryRefused)
      expect(String((error as Error).message)).toContain("stopped")
      const cause = (error as { cause?: unknown }).cause
      expect(cause).toBeInstanceOf(DiscoveryRefused)
      expect(String((cause as Error).message)).toContain("could not be confirmed gone")
      active = 0
      await stopAll()
    },
  )

  test("a scratch directory that cannot be removed costs no catalogue", async () => {
    // A Windows background child that inherited the scratch directory as its cwd
    // makes the removal throw EBUSY. The catalogue was already established, so it is
    // served, and the failure travels out as a warning instead of refusing discovery.
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const found = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      discard: () => {
        throw new Error("EBUSY: resource busy or locked")
      },
    })
    expect(found.models.length).toBe(MODELS.length)
    expect(found.warning).toContain("EBUSY")
    await stopAll()
  })

  // Regression cover for the failure path, which the catalog change leaves unchanged:
  // this one also passes against the parent commit. The branch the change adds is the
  // test above, where a catalogue survives the removal. Kept because the injected
  // `discard` path had no test at all before this.
  test("a failed discovery keeps its own error when the removal also fails", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      signal: AbortSignal.abort(),
      discard: () => {
        throw new Error("EBUSY: resource busy or locked")
      },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("stopped")
    expect(String((error as { cause?: unknown }).cause)).toContain("EBUSY")
    await stopAll()
  })

  describe("the discovery scratch area", () => {
    test("the directory lives under one parent, and is removed again", async () => {
      const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
      let created: string | undefined
      const found = await discover({
        binary: process.execPath,
        args: f.args,
        env: process.env,
        discard: (path) => {
          created = path
          rmSync(path, { recursive: true, force: true })
        },
      })
      expect(found.warning).toBeUndefined()
      expect(created).toBeDefined()
      // One parent for every discovery directory, so a sweep has exactly one place to
      // look and nothing else in the temp directory is ever in reach.
      expect(dirname(created!)).toBe(join(tmpdir(), "opencode-vibe-agent"))
      expect(basename(created!)).toStartWith("discovery-")
      expect(existsSync(created!)).toBe(false)
    })

    test("a directory an earlier host abandoned is swept, a fresh one is kept", async () => {
      const parent = join(tmpdir(), "opencode-vibe-agent")
      mkdirSync(parent, { recursive: true })
      const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
      // What a host killed mid-refresh leaves: an empty directory past the horizon.
      const abandoned = join(parent, "discovery-abandoned")
      mkdirSync(abandoned)
      utimesSync(abandoned, past, past)
      // A refresh running right now is fresh, and must never be swept out from under it.
      const running = join(parent, "discovery-running")
      mkdirSync(running)
      // The same age somewhere else is not discovery's to remove.
      const elsewhere = join(tmpdir(), "vibe-not-a-discovery")
      mkdirSync(elsewhere)
      utimesSync(elsewhere, past, past)

      try {
        const { found } = await discovered()
        expect(found.models.length).toBe(MODELS.length)

        expect(existsSync(abandoned)).toBe(false)
        expect(existsSync(running)).toBe(true)
        expect(existsSync(elsewhere)).toBe(true)
      } finally {
        rmSync(abandoned, { recursive: true, force: true })
        rmSync(running, { recursive: true, force: true })
        rmSync(elsewhere, { recursive: true, force: true })
      }
    })

    test("a link at that parent costs no catalogue, and its target is untouched", async () => {
      // A fixed path under the temp directory is the one thing something else can
      // pre-create. On a shared `/tmp` a link there would otherwise aim the sweep at
      // another user's tree; discovery refuses the parent and still discovers.
      const parent = join(tmpdir(), "opencode-vibe-agent")
      const target = join(tmpdir(), "vibe-link-target")
      const project = join(target, "a-real-project")
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, "main.ts"), "export const x = 1", "utf8")
      const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
      utimesSync(project, past, past)
      rmSync(parent, { recursive: true, force: true })
      symlinkSync(target, parent, process.platform === "win32" ? "junction" : "dir")

      try {
        const { found } = await discovered()
        expect(found.models.length).toBe(MODELS.length)
        expect(found.warning).toContain("link")
        expect(existsSync(join(project, "main.ts"))).toBe(true)
      } finally {
        rmSync(parent, { recursive: true, force: true })
        rmSync(target, { recursive: true, force: true })
      }
    })
  })

  test("it passes sessionOnly metadata during discovery when sessionOnlyConfig is advertised", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id], sessionOnlyConfig: true })
    const { models: catalog } = await discover({ binary: process.execPath, args: f.args, env: process.env })
    expect(catalog).toHaveLength(MODELS.length)
    const cfgWrites = log(f.stateDir).filter((entry) => entry.ev === "config" && entry.configId === "model")
    expect(cfgWrites.length).toBeGreaterThan(0)
    expect(cfgWrites.every((entry) => (entry.meta as { sessionOnly?: boolean } | undefined)?.sessionOnly === true)).toBe(true)
  })

  // Last in the file: an unprovable teardown deliberately keeps its registration,
  // so it must not colour another test's process accounting.
  test.skipIf(process.platform !== "win32")("a child whose tree cannot be proven gone is an error", async () => {
    const f = fixture({ models: MODELS, initialModels: [MODELS[0]!.id] })
    let active: number | undefined = undefined
    const job = { active: () => active, terminate: () => {}, close: () => {} }
    const error = await discover({
      binary: process.execPath,
      args: f.args,
      env: process.env,
      seam: { contain: () => job },
    }).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(DiscoveryRefused)
    expect(String((error as Error).message)).toContain("could not be confirmed gone")
    // Once the job reports itself empty, the retained registration is released.
    active = 0
    await stopAll()
  })
})
