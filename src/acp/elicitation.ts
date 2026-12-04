// The ACP elicitation -> OpenCode form mapping (ARCHITECTURE §4.7).
//
// Vibe 3.2.0 builds a form elicitation from `ask_user_question` as one string
// property per question: a single choice carries `oneOf`, a multi choice an
// array whose items carry `anyOf`, and every property is required. OpenCode's
// form schema has the same primitives, so the mapping is direct. The one thing
// the wire does not carry is Vibe's `hideOther` hint: OpenCode's question dock
// always offers its own free-text answer, and Vibe accepts a value outside the
// labels as `is_other`, so that is a presentation difference, not a lost answer.
//
// Nothing here executes a tool or reads a workspace file. The only output is a
// form for the user, and the only input is the answer they type or pick.

import type {
  CreateElicitationRequest,
  ElicitationPropertySchema,
  ElicitationSchema,
  EnumOption,
} from "@agentclientprotocol/sdk"
import type { FormMetadata } from "@opencode/client"
import type { Form } from "@opencode/schema/form"

/** A form the bridge can create: the title, its dock metadata and its fields. */
export interface FormRequest {
  readonly title: string
  readonly metadata: FormMetadata
  readonly fields: readonly Form.Field[]
}

/** The mapping's answer: a form to show, or the reason this elicitation is refused. */
export type MappedElicitation =
  | { readonly kind: "form"; readonly form: FormRequest }
  | { readonly kind: "refuse"; readonly reason: string }

/**
 * A free-text answer is the one shape that can carry a secret. OpenCode's own
 * ACP elicitation refuses those rather than turning a question dock into a
 * credential prompt; this mapper does the same. A choice with a secret-like
 * label is still shown, but without the free-text option, because selecting a
 * label cannot disclose a secret.
 */
const CREDENTIAL = /password|passphrase|secret|token|api[_ -]?key|credential|private[_ -]?key/i

export function mapElicitation(request: CreateElicitationRequest): MappedElicitation {
  if (request.mode !== "form") {
    return { kind: "refuse", reason: `the ${String(request.mode)} elicitation mode is not supported` }
  }
  const schema = (request as { readonly requestedSchema?: ElicitationSchema }).requestedSchema
  if (schema === undefined || schema === null) {
    return { kind: "refuse", reason: "the form elicitation carries no schema" }
  }
  if (schema.type !== undefined && schema.type !== "object") {
    return { kind: "refuse", reason: `the elicitation schema type ${String(schema.type)} is not an object` }
  }
  const properties = schema.properties
  if (properties === undefined || Object.keys(properties).length === 0) {
    return { kind: "refuse", reason: "the elicitation schema has no properties" }
  }

  const required = new Set(schema.required ?? [])
  const fields: Form.Field[] = []
  for (const [key, property] of Object.entries(properties)) {
    const field = mapField(key, property, required.has(key))
    if (field === undefined) {
      return { kind: "refuse", reason: `the property ${JSON.stringify(key)} has no form field` }
    }
    fields.push(withoutSecretCustom(field))
  }
  if (fields.some(collectsSecret)) {
    return { kind: "refuse", reason: "the elicitation asks for a secret in a free-text field" }
  }

  const question = fields.every((field) => field.type === "string" || field.type === "multiselect")
  const metadata: FormMetadata = { kind: question ? "question" : "mcp-elicitation" }
  if (typeof schema.description === "string" && schema.description.length > 0) {
    metadata.message = schema.description
  }
  return {
    kind: "form",
    form: {
      title: request.message.trim().length > 0 ? request.message : "Vibe needs your input",
      metadata,
      // Vibe's `ask_user_question` accepts a typed answer beside its labels; a
      // generic elicitation schema does not promise that, so only the question
      // dock keeps the free-text option (OpenCode's own MCP mapping does the same).
      fields: question ? fields : fields.map(withoutCustom),
    },
  }
}

/** The answer OpenCode stored, or `undefined` when a required field is absent. */
export function answerOf(
  fields: readonly Form.Field[],
  answer: Form.Answer,
): Record<string, Form.Value> | undefined {
  const content: Record<string, Form.Value> = {}
  for (const field of fields) {
    const value = answer[field.key]
    if (value === undefined) {
      if (field.type !== "external" && field.required === true) return undefined
      continue
    }
    content[field.key] = value
  }
  return content
}

function mapField(
  key: string,
  property: ElicitationPropertySchema,
  required: boolean,
): Form.Field | undefined {
  const title = typeof property.title === "string" && property.title.length > 0 ? property.title : key
  const description = typeof property.description === "string" ? property.description : undefined
  const base = {
    key,
    title,
    ...(description === undefined ? {} : { description }),
    ...(required ? { required: true } : {}),
  }
  switch (property.type) {
    case "string": {
      const string = propertyOf(property, "string")
      const options = optionsOf(string)
      const format = formatOf(string.format)
      const constraints = {
        ...(format === undefined ? {} : { format }),
        ...(string.minLength === null || string.minLength === undefined ? {} : { minLength: string.minLength }),
        ...(string.maxLength === null || string.maxLength === undefined ? {} : { maxLength: string.maxLength }),
        ...(string.pattern === null || string.pattern === undefined ? {} : { pattern: string.pattern }),
      }
      if (options !== undefined && options.length > 0) {
        return { ...base, ...constraints, type: "string", options, custom: true }
      }
      return {
        ...base,
        ...constraints,
        type: "string",
        custom: true,
        ...(string.default === null || string.default === undefined ? {} : { default: string.default }),
      }
    }
    case "array": {
      const array = propertyOf(property, "array")
      const options = optionsOfItems(array.items)
      if (options === undefined || options.length === 0) return undefined
      return {
        ...base,
        type: "multiselect",
        options,
        custom: true,
        minItems: required ? Math.max(1, array.minItems ?? 0) : (array.minItems ?? undefined),
        ...(array.maxItems === null || array.maxItems === undefined ? {} : { maxItems: array.maxItems }),
        ...(array.default === null || array.default === undefined ? {} : { default: array.default }),
      }
    }
    case "number": {
      const number = propertyOf(property, "number")
      return {
        ...base,
        type: "number",
        ...(number.minimum === null || number.minimum === undefined ? {} : { minimum: number.minimum }),
        ...(number.maximum === null || number.maximum === undefined ? {} : { maximum: number.maximum }),
        ...(number.default === null || number.default === undefined ? {} : { default: number.default }),
      }
    }
    case "integer": {
      const integer = propertyOf(property, "integer")
      return {
        ...base,
        type: "integer",
        ...(integer.minimum === null || integer.minimum === undefined ? {} : { minimum: integer.minimum }),
        ...(integer.maximum === null || integer.maximum === undefined ? {} : { maximum: integer.maximum }),
        ...(integer.default === null || integer.default === undefined ? {} : { default: integer.default }),
      }
    }
    case "boolean": {
      const boolean = propertyOf(property, "boolean")
      return {
        ...base,
        type: "boolean",
        ...(boolean.default === null || boolean.default === undefined ? {} : { default: boolean.default }),
      }
    }
    default:
      return undefined
  }
}

function formatOf(value: string | null | undefined): "email" | "uri" | "date" | "date-time" | undefined {
  return value === "email" || value === "uri" || value === "date" || value === "date-time" ? value : undefined
}

function propertyOf<T extends ElicitationPropertySchema["type"]>(
  property: ElicitationPropertySchema,
  type: T,
): Extract<ElicitationPropertySchema, { type: T }> {
  // SAFETY: the caller switches on the same discriminant, so the variant is the one named.
  return property as Extract<ElicitationPropertySchema, { type: T }>
}

function optionsOf(property: {
  readonly oneOf?: readonly EnumOption[] | null
  readonly enum?: readonly string[] | null
}): Form.Option[] | undefined {
  if (Array.isArray(property.oneOf)) {
    return property.oneOf.map((option: EnumOption) => ({ value: option.const, label: option.title }))
  }
  if (Array.isArray(property.enum)) {
    return property.enum.map((value: string) => ({ value, label: value }))
  }
  return undefined
}

function optionsOfItems(items: unknown): Form.Option[] | undefined {
  if (typeof items !== "object" || items === null) return undefined
  const record = items as { readonly anyOf?: readonly EnumOption[] | null; readonly enum?: readonly string[] | null }
  if (Array.isArray(record.anyOf)) {
    return record.anyOf.map((option: EnumOption) => ({ value: option.const, label: option.title }))
  }
  if (Array.isArray(record.enum)) {
    return record.enum.map((value: string) => ({ value, label: value }))
  }
  return undefined
}

/** A generic elicitation has no promise that a value outside its options is accepted. */
function withoutCustom(field: Form.Field): Form.Field {
  if (field.type === "string" || field.type === "multiselect") {
    return { ...field, custom: false }
  }
  return field
}

/**
 * A secret-like choice keeps its labels but loses the free-text escape hatch.
 * A free-text string has no labels to choose from, so removing `custom` would
 * not remove the text box; that shape is refused in `collectsSecret` instead.
 */
function withoutSecretCustom(field: Form.Field): Form.Field {
  const select =
    field.type === "multiselect" ||
    (field.type === "string" && field.options !== undefined && field.options.length > 0)
  if (select && field.custom === true && credentialLike(field)) {
    return { ...field, custom: false }
  }
  return field
}

function collectsSecret(field: Form.Field): boolean {
  if (field.type === "boolean") return false
  if ((field.type === "string" || field.type === "multiselect") && field.custom !== true) return false
  return credentialLike(field)
}

function credentialLike(field: Form.Field): boolean {
  const labels =
    field.type === "string" || field.type === "multiselect"
      ? (field.options ?? []).map((option) => option.label)
      : []
  return [field.key, field.title, field.description, ...labels].some(
    (text) => typeof text === "string" && CREDENTIAL.test(text),
  )
}
