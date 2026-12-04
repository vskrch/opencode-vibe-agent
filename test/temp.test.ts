// Temp hygiene (ARCHITECTURE §3.7): the discovery scratch area lives under one parent,
// one an earlier host abandoned is swept, and the parent is used only when it is provably
// this plugin's own.
//
// The parent is a fixed path under the temp directory, so it is the one thing here that
// something else could pre-create: a link that redirects the sweep into someone else's
// tree, another user's world-writable directory on a shared `/tmp`, or a stray file. A
// refused parent costs a plain directory beside it (what 0.1.1 created), never a
// catalogue, and nothing in it is ever swept.
//
// `fs.rmSync`'s own `maxRetries`/`retryDelay` is not this: under Bun 1.3.14 both are
// ignored — a directory a live child held as its cwd still threw `EBUSY` after 1 ms
// with `maxRetries: 20` — so the retry loop is written out and is this file's subject.

import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  createScratch,
  LEGACY_SCRATCH,
  rmWithRetry,
  rmWithRetryAsync,
  SCRATCH_PARENT,
  SCRATCH_TTL_MS,
  scratchParent,
  SWEEP_LIMIT,
} from "../src/temp.ts"
import { waitFor } from "./lib/harness.ts"

const WINDOWS = process.platform === "win32"

/** `src/temp.ts` itself, for the subprocess that must resolve the parent from its env. */
const TEMP_SOURCE = join(import.meta.dir, "..", "src", "temp.ts").replaceAll("\\", "/")

/** A directory of this test's own, for fixtures no sweep is meant to reach. */
function own(): string {
  return mkdtempSync(join(tmpdir(), "vibe-scratch-"))
}

/** An entry an earlier host left behind: older than the sweep's horizon. */
function abandoned(path: string): string {
  mkdirSync(path)
  const past = new Date(Date.now() - SCRATCH_TTL_MS - 60_000)
  utimesSync(path, past, past)
  return path
}

/** The managed parent inside a temp directory of this test's own, owned by this user. */
function managed(temp: string): string {
  const parent = join(temp, SCRATCH_PARENT)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  return parent
}

/** A link at `path`: a junction on Windows, a directory symlink elsewhere. */
function linkTo(target: string, path: string): void {
  symlinkSync(target, path, WINDOWS ? "junction" : "dir")
}

/**
 * A temp directory of this test's own whose managed parent is a link to another tree,
 * with a real project inside that tree old enough for a sweep. Both cases that plant
 * this are about the link: the parent is refused, and what it points at is untouched.
 */
function linkedParent(base: string) {
  const temp = join(base, "temp")
  const victim = join(base, "victim")
  mkdirSync(temp)
  mkdirSync(victim)
  const project = abandoned(join(victim, "a-real-project"))
  writeFileSync(join(project, "main.ts"), "export const x = 1\n", "utf8")
  linkTo(victim, join(temp, SCRATCH_PARENT))
  return { temp, project }
}

describe("the discovery scratch parent", () => {
  test("it is one directory under the temp directory", () => {
    expect(scratchParent()).toBe(join(tmpdir(), SCRATCH_PARENT))
  })

  test("it is created 0700, and the directory lands under it", () => {
    const temp = own()
    const parent = join(temp, SCRATCH_PARENT)
    try {
      const scratch = createScratch(temp)
      expect(dirname(scratch.dir)).toBe(parent)
      expect(basename(scratch.dir)).toStartWith("discovery-")
      expect(scratch.note).toBeUndefined()
      // Nothing but this user may write there: another account must not be able to plant
      // an entry the next activation would look at.
      if (!WINDOWS) expect(statSync(parent).mode & 0o777).toBe(0o700)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})

describe("a scratch parent that is not provably ours", () => {
  test("a link at the parent path is refused, and its target is never swept", () => {
    const base = own()
    try {
      const { temp, project } = linkedParent(base)

      const scratch = createScratch(temp)

      // The link is neither used nor swept, and the tree it reaches is untouched.
      expect(existsSync(join(project, "main.ts"))).toBe(true)
      expect(scratch.note).toContain("link")
      // The directory still exists, beside the link rather than through it.
      expect(dirname(scratch.dir)).toBe(temp)
      expect(basename(scratch.dir)).toStartWith(LEGACY_SCRATCH)
      expect(existsSync(join(temp, SCRATCH_PARENT))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("a file at the parent path is refused and left alone", () => {
    const temp = own()
    const stray = join(temp, SCRATCH_PARENT)
    try {
      writeFileSync(stray, "not a directory", "utf8")

      const scratch = createScratch(temp)

      expect(scratch.note).toContain("not a directory")
      expect(dirname(scratch.dir)).toBe(temp)
      expect(basename(scratch.dir)).toStartWith(LEGACY_SCRATCH)
      expect(statSync(stray).isFile()).toBe(true)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test("a link inside the parent is not followed", () => {
    const base = own()
    const temp = join(base, "temp")
    mkdirSync(temp)
    try {
      const parent = managed(temp)
      const victim = join(base, "victim")
      mkdirSync(victim)
      const project = abandoned(join(victim, "a-real-project"))
      writeFileSync(join(project, "main.ts"), "export const x = 1\n", "utf8")
      // Old and named like discovery's own, so only `lstat` keeps it out of the sweep.
      const planted = join(parent, "discovery-planted")
      linkTo(project, planted)
      const past = new Date(Date.now() - SCRATCH_TTL_MS - 60_000)
      utimesSync(planted, past, past)

      const scratch = createScratch(temp)

      expect(existsSync(join(project, "main.ts"))).toBe(true)
      expect(existsSync(planted)).toBe(true)
      expect(scratch.note).toBeUndefined()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test.skipIf(WINDOWS)("a parent other users can write is refused", () => {
    const temp = own()
    try {
      const parent = managed(temp)
      // `mkdir`'s own mode can only be narrowed by the umask, so widen it on purpose:
      // this is the shared-`/tmp` case where a co-tenant could plant entries.
      chmodSync(parent, 0o777)

      const scratch = createScratch(temp)

      expect(scratch.note).toContain("writable by other users")
      expect(basename(scratch.dir)).toStartWith(LEGACY_SCRATCH)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})

describe("sweeping an abandoned scratch directory", () => {
  test("an entry older than the horizon goes and a fresh one stays", () => {
    const temp = own()
    try {
      const parent = managed(temp)
      const stale = abandoned(join(parent, "discovery-stale"))
      const fresh = join(parent, "discovery-fresh")
      mkdirSync(fresh)

      createScratch(temp)

      expect(existsSync(stale)).toBe(false)
      expect(existsSync(fresh)).toBe(true)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test("nothing outside the parent is in reach", () => {
    const base = own()
    try {
      // The sweep is handed one parent; a directory of the same age beside it is not its
      // business, whatever its name looks like.
      const temp = join(base, "temp")
      mkdirSync(temp)
      const neighbour = abandoned(join(base, "discovery-neighbour"))
      abandoned(join(managed(temp), "discovery-stale"))

      createScratch(temp)

      expect(existsSync(neighbour)).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("an old file and an old entry that is not discovery's are both kept", () => {
    const temp = own()
    try {
      const parent = managed(temp)
      const past = new Date(Date.now() - SCRATCH_TTL_MS - 60_000)
      const file = join(parent, "discovery-a-file")
      writeFileSync(file, "x", "utf8")
      utimesSync(file, past, past)
      const foreign = abandoned(join(parent, "somebody-elses"))

      createScratch(temp)

      expect(existsSync(file)).toBe(true)
      expect(existsSync(foreign)).toBe(true)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test("the sweep stops at its limit", () => {
    const temp = own()
    try {
      const parent = managed(temp)
      const total = SWEEP_LIMIT + 3
      const past = new Date(Date.now() - SCRATCH_TTL_MS - 60_000)
      for (let index = 0; index < total; index += 1) {
        const path = join(parent, `discovery-${index}`)
        mkdirSync(path)
        utimesSync(path, past, past)
      }

      createScratch(temp)

      // Only the fixtures are counted: the directory `createScratch` created is its own.
      const remaining = readdirSync(parent).filter((name) => /^discovery-\d+$/.test(name)).length
      // One activation is bounded: the rest waits for the next one rather than stalling
      // the host's loop over an unbounded pile.
      expect(remaining).toBe(total - SWEEP_LIMIT)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test("an entry that cannot be removed is a note, and the rest are still swept", () => {
    const temp = own()
    try {
      const parent = managed(temp)
      const locked = abandoned(join(parent, "discovery-locked"))
      const stale = abandoned(join(parent, "discovery-stale"))
      const { note } = createScratch(temp, (path) => {
        if (path === locked) throw new Error("EBUSY: resource busy or locked")
        rmSync(path, { recursive: true, force: true })
      })

      // A locked entry gets one try and is skipped: no sleep, no retry, no throw.
      expect(note).toContain("EBUSY")
      expect(existsSync(locked)).toBe(true)
      expect(existsSync(stale)).toBe(false)
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
})

describe("the parent the plugin resolves for itself", () => {
  test("a link at that exact path is refused, and discovery keeps its directory", () => {
    const base = own()
    try {
      const { temp, project } = linkedParent(base)
      const probe = join(base, "probe.ts")
      writeFileSync(
        probe,
        [
          `import { createScratch, scratchParent } from ${JSON.stringify(TEMP_SOURCE)}`,
          "const scratch = createScratch()",
          "process.stdout.write(JSON.stringify({ parent: scratchParent(), dir: scratch.dir, note: scratch.note ?? null }))",
          "",
        ].join("\n"),
        "utf8",
      )

      // A subprocess, because the path in question is the one resolved from the
      // environment: this is the sweep the plugin really runs, not a parameter.
      const child = spawnSync(process.execPath, [probe], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
      })

      expect(child.status).toBe(0)
      const result = JSON.parse(child.stdout) as { parent: string; dir: string; note: string | null }
      expect(result.parent).toBe(join(temp, SCRATCH_PARENT))
      expect(result.note).toContain("link")
      expect(result.dir.startsWith(temp)).toBe(true)
      expect(existsSync(join(project, "main.ts"))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("removing a directory a child still holds", () => {
  // A Windows directory that is a live process's cwd cannot be deleted: the first
  // attempt throws EBUSY. The retry is what turns that into a removal once the child
  // is gone, which is why the loop exists at all.
  test.skipIf(!WINDOWS)("the retry outlives the child holding it", async () => {
    const base = own()
    const dir = join(base, "held")
    mkdirSync(dir)
    const child = spawn(
      process.execPath,
      ["-e", 'require("node:fs").writeFileSync("ready", "1"); setTimeout(() => {}, 500)'],
      { cwd: dir, stdio: "ignore" },
    )
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()))
    try {
      // `ready` proves the child has the directory as its cwd and is holding it.
      await waitFor(() => (existsSync(join(dir, "ready")) ? true : undefined))
      expect(() => rmWithRetry(dir)).not.toThrow()
      expect(existsSync(dir)).toBe(false)
    } finally {
      await exited
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("rmWithRetryAsync removes directories asynchronously without blocking", async () => {
    const base = own()
    const dir = join(base, "async-clean")
    mkdirSync(dir)
    writeFileSync(join(dir, "file.txt"), "ok", "utf8")
    try {
      await rmWithRetryAsync(dir)
      expect(existsSync(dir)).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
