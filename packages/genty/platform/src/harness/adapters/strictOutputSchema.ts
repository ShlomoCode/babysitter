/**
 * Codex sends an output schema in OpenAI strict mode, which rejects any object that is not closed
 * (`additionalProperties: false`) or leaves a property out of `required`. Process schemas mark
 * fields optional by leaving them out of `required`, so they are rewritten into the strict form,
 * where an optional field becomes required but nullable, and the nulls that stand for "left out"
 * are removed from the answer again so it matches the schema the task declared.
 *
 * @module harness/adapters/strictOutputSchema
 */

type Schema = Record<string, unknown>;

// Keywords whose meaning the strict form cannot keep, or that strict mode does not accept.
const UNCONVERTIBLE = ["oneOf", "allOf", "not", "$ref", "if", "then", "else", "patternProperties", "dependentSchemas"];

class Unconvertible extends Error {}

function isSchema(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nullable(schema: Schema): Schema {
  const type = schema.type;
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.some((branch) => isSchema(branch) && branch.type === "null")
      ? schema
      : { ...schema, anyOf: [...schema.anyOf, { type: "null" }] };
  }
  if (typeof type === "string" || Array.isArray(type)) {
    const types = Array.isArray(type) ? type : [type];
    const withNull: Schema = { ...schema, type: types.includes("null") ? types : [...types, "null"] };
    if (Array.isArray(schema.enum) && !schema.enum.includes(null)) withNull.enum = [...schema.enum, null];
    return withNull;
  }
  return { anyOf: [schema, { type: "null" }] };
}

function strictify(schema: unknown): Schema {
  if (!isSchema(schema)) throw new Unconvertible();
  if (UNCONVERTIBLE.some((keyword) => keyword in schema)) throw new Unconvertible();
  const result: Schema = { ...schema };
  if (Array.isArray(schema.anyOf)) {
    result.anyOf = schema.anyOf.map(strictify);
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("object") || "properties" in schema) {
    // A closed object with no properties could hold nothing, unlike the open one it came from.
    if (!isSchema(schema.properties) || Object.keys(schema.properties).length === 0) throw new Unconvertible();
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) throw new Unconvertible();
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    result.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, property]) => {
      const strict = strictify(property);
      return [key, required.has(key) ? strict : nullable(strict)];
    }));
    result.required = Object.keys(schema.properties);
    result.additionalProperties = false;
  }
  if (types.includes("array") || "items" in schema) {
    if (!isSchema(schema.items)) throw new Unconvertible();
    result.items = strictify(schema.items);
  }
  if (!("type" in schema) && !("anyOf" in schema) && !("enum" in schema) && !("const" in schema)) {
    throw new Unconvertible();
  }
  return result;
}

/** The strict form of `schema`, or undefined when strict mode cannot express it. */
export function toStrictOutputSchema(schema: Schema): Schema | undefined {
  try {
    return strictify(schema);
  } catch (error) {
    if (error instanceof Unconvertible) return undefined;
    throw error;
  }
}

/**
 * Removes the nulls the strict form put in place of optional fields the answer left out. A field
 * the original schema requires keeps its null.
 */
export function dropIntroducedNulls(value: unknown, schema: unknown): unknown {
  if (!isSchema(schema)) return value;
  if (Array.isArray(value)) {
    const items = schema.items ?? branchFor(schema, "array")?.items;
    return value.map((item) => dropIntroducedNulls(item, items));
  }
  if (!isSchema(value)) return value;
  const objectSchema = isSchema(schema.properties) ? schema : branchFor(schema, "object");
  if (!objectSchema || !isSchema(objectSchema.properties)) return value;
  const properties = objectSchema.properties;
  const required = new Set(Array.isArray(objectSchema.required) ? objectSchema.required : []);
  return Object.fromEntries(Object.entries(value)
    .filter(([key, field]) => !(field === null && key in properties && !required.has(key)))
    .map(([key, field]) => [key, dropIntroducedNulls(field, properties[key])]));
}

function branchFor(schema: Schema, kind: "object" | "array"): Schema | undefined {
  if (!Array.isArray(schema.anyOf)) return undefined;
  return schema.anyOf.find((branch): branch is Schema => isSchema(branch) &&
    (branch.type === kind || (Array.isArray(branch.type) && branch.type.includes(kind)) ||
      (kind === "object" ? "properties" in branch : "items" in branch)));
}
