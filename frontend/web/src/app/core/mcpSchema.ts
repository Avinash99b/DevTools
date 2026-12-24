/**
 * Helpers for turning an MCP tool's JSON Schema `inputSchema` into form fields
 * and back into a JSON argument object. Kept free of React so the logic can be
 * unit tested against a plain Node runner.
 */

export type JsonObject = Record<string, unknown>;

export type SchemaFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "enum"
  | "unknown";

export interface SchemaField {
  name: string;
  type: SchemaFieldType;
  required: boolean;
  description: string;
  enumValues: unknown[];
  hasDefault: boolean;
  defaultValue: unknown;
  schema: JsonObject;
}

export interface BuildArgumentsResult {
  args: JsonObject;
  error: string | null;
}

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaTypeOf(schema: JsonObject): SchemaFieldType {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return "enum";
  const rawType = schema.type;
  const candidates = Array.isArray(rawType) ? rawType : [rawType];
  for (const candidate of candidates) {
    if (candidate === "string") return "string";
    if (candidate === "number") return "number";
    if (candidate === "integer") return "integer";
    if (candidate === "boolean") return "boolean";
    if (candidate === "object") return "object";
    if (candidate === "array") return "array";
  }
  if (isPlainObject(schema.properties)) return "object";
  if (schema.items !== undefined) return "array";
  return "unknown";
}

/** Turns a JSON Schema object into an ordered list of top-level fields. */
export function getSchemaFields(inputSchema: unknown): SchemaField[] {
  if (!isPlainObject(inputSchema)) return [];
  const properties = inputSchema.properties;
  if (!isPlainObject(properties)) return [];
  const requiredRaw = inputSchema.required;
  const required = new Set<string>(
    Array.isArray(requiredRaw) ? requiredRaw.filter((item): item is string => typeof item === "string") : [],
  );
  const fields: SchemaField[] = [];
  for (const [name, value] of Object.entries(properties)) {
    if (!isPlainObject(value)) continue;
    const type = schemaTypeOf(value);
    const enumValues = Array.isArray(value.enum) ? value.enum : [];
    fields.push({
      name,
      type,
      required: required.has(name),
      description: typeof value.description === "string" ? value.description : "",
      enumValues,
      hasDefault: Object.prototype.hasOwnProperty.call(value, "default"),
      defaultValue: value.default,
      schema: value,
    });
  }
  return fields;
}

/** Serializes an enum option so strings, numbers, booleans and null stay distinct. */
export function enumToken(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? String(value) : encoded;
}

export function formatEnumLabel(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Initial form values. Defaults are pre-filled; everything else starts unset. */
export function initialFormValues(fields: SchemaField[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (!field.hasDefault || field.defaultValue === undefined) {
      values[field.name] = "";
      continue;
    }
    const value = field.defaultValue;
    if (field.type === "boolean") {
      values[field.name] = value === true ? "true" : value === false ? "false" : "";
    } else if (field.type === "number" || field.type === "integer") {
      values[field.name] = typeof value === "number" && Number.isFinite(value) ? String(value) : "";
    } else if (field.type === "enum") {
      values[field.name] = enumToken(value);
    } else if (field.type === "string") {
      values[field.name] = typeof value === "string" ? value : String(value);
    } else {
      try {
        values[field.name] = JSON.stringify(value, null, 2);
      } catch {
        values[field.name] = "";
      }
    }
  }
  return values;
}

/**
 * Builds a JSON argument object from form values.
 * Empty fields are omitted unless they are required (which is an error), so
 * optional schema properties are never sent as accidental empty strings.
 */
export function buildArgumentsFromForm(
  fields: SchemaField[],
  values: Record<string, string>,
): BuildArgumentsResult {
  const args: JsonObject = {};
  for (const field of fields) {
    const raw = values[field.name] ?? "";
    if (field.type === "boolean") {
      if (raw === "true") {
        args[field.name] = true;
      } else if (raw === "false") {
        args[field.name] = false;
      } else if (field.required) {
        return { args: {}, error: `"${field.name}" is required.` };
      }
      continue;
    }
    if (raw.trim() === "") {
      if (field.required) {
        return { args: {}, error: `"${field.name}" is required.` };
      }
      continue;
    }
    if (field.type === "enum") {
      try {
        args[field.name] = JSON.parse(raw);
      } catch {
        return { args: {}, error: `"${field.name}" has an invalid enum selection.` };
      }
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      const numberValue = Number(raw);
      if (!Number.isFinite(numberValue)) {
        return { args: {}, error: `"${field.name}" must be a valid number.` };
      }
      if (field.type === "integer" && !Number.isInteger(numberValue)) {
        return { args: {}, error: `"${field.name}" must be an integer.` };
      }
      args[field.name] = numberValue;
      continue;
    }
    if (field.type === "string") {
      args[field.name] = raw;
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (field.type === "object" && !isPlainObject(parsed)) {
        return { args: {}, error: `"${field.name}" must be a JSON object.` };
      }
      if (field.type === "array" && !Array.isArray(parsed)) {
        return { args: {}, error: `"${field.name}" must be a JSON array.` };
      }
      args[field.name] = parsed;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid JSON";
      return { args: {}, error: `"${field.name}" must be valid JSON (${detail}).` };
    }
  }
  return { args, error: null };
}

/** Splits a JSON arguments object back into form values plus any extra keys. */
export function formValuesFromArguments(
  fields: SchemaField[],
  args: JsonObject,
): { values: Record<string, string>; extraArgs: JsonObject } {
  const values: Record<string, string> = {};
  const known = new Set<string>();
  for (const field of fields) {
    known.add(field.name);
    if (!Object.prototype.hasOwnProperty.call(args, field.name)) {
      values[field.name] = "";
      continue;
    }
    const value = args[field.name];
    if (field.type === "boolean") {
      values[field.name] = typeof value === "boolean" ? String(value) : "";
    } else if (field.type === "enum") {
      values[field.name] = value === undefined ? "" : enumToken(value);
    } else if (field.type === "number" || field.type === "integer") {
      values[field.name] = typeof value === "number" && Number.isFinite(value) ? String(value) : "";
    } else if (field.type === "string") {
      values[field.name] = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    } else {
      try {
        values[field.name] = JSON.stringify(value, null, 2);
      } catch {
        values[field.name] = "";
      }
    }
  }
  const extraArgs: JsonObject = {};
  for (const [key, value] of Object.entries(args)) {
    if (!known.has(key)) extraArgs[key] = value;
  }
  return { values, extraArgs };
}

/** Parses the raw JSON arguments editor; an empty editor means `{}`. */
export function parseArgumentsJson(text: string): JsonObject {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    throw new Error(`Tool arguments must be valid JSON (${detail}).`, { cause: error });
  }
  if (!isPlainObject(parsed)) {
    throw new Error("Tool arguments must be a JSON object (for example {}).");
  }
  return parsed;
}
