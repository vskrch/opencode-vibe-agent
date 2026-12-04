// Bounded, sanitising text for anything that crosses to the user (ARCHITECTURE §5).
//
// The bridge's diagnostic sink is gone. What stays is the boundary: child stderr
// and error messages can carry a path, a tool argument or a credential the child
// printed, so they are capped, stripped of control sequences and redacted before
// they reach a message the host shows.

const DEFAULT_LIMIT = 2_000

/** Long opaque tokens are the shape of a key; short words are not. */
const TOKEN = /[A-Za-z0-9_\-+/=]{32,}/g
/**
 * A value named as a secret, with its name kept: `bearer abc`, and any
 * identifier that ends in one of these words, so `MISTRAL_API_KEY=…` is caught
 * even though the underscore is not a word boundary.
 */
const BEARER = /\b([A-Za-z0-9_]*(?:bearer|token|key|secret|password))(\s*[:=]\s*|\s+)[^\s,;]+/gi
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * Caps and redacts `value`. A limit of zero or less means "the default": an
 * unbounded message is not an option at this boundary.
 */
export function sanitize(value: unknown, limit = DEFAULT_LIMIT): string {
  const size = limit > 0 ? limit : DEFAULT_LIMIT
  let text: string
  try {
    text = typeof value === "string" ? value : value instanceof Error ? value.message : String(value)
  } catch {
    text = "unprintable value"
  }
  text = text.replace(CONTROL, "").replace(BEARER, "$1$2[redacted]").replace(TOKEN, "[redacted]")
  return text.length > size ? `${text.slice(0, size)}…` : text
}

/** Keeps the tail of a stream so a long-running child cannot grow it. */
export class Tail {
  private text = ""
  private readonly limit: number
  constructor(limit = 8 * 1024) {
    this.limit = limit
  }

  push(chunk: string): void {
    this.text += chunk
    if (this.text.length > this.limit) this.text = this.text.slice(this.text.length - this.limit)
  }

  /** The retained tail, sanitised, or `""` when nothing was written. */
  read(cap = DEFAULT_LIMIT): string {
    const trimmed = this.text.trim()
    return trimmed.length === 0 ? "" : sanitize(trimmed, cap)
  }
}
