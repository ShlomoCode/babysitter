import { describe, expect, it } from "vitest";
import { dropIntroducedNulls, toStrictOutputSchema } from "../strictOutputSchema";

// Built the way process packs build them: optional fields are left out of `required`, and no
// object closes itself with additionalProperties.
const obj = (required: string[], properties: Record<string, unknown>) => ({ type: "object", required, properties });
const str = { type: "string" };
const MISTAKE = obj(["kind", "detail", "ref"], {
  kind: { type: "string", enum: ["missing", "inexact", "invented", "merged"] },
  ruleId: str,
  detail: str,
  ref: str,
});
const COUNTS = obj([], { decisions: { type: "number" }, data: { type: "number" } });
const SELF_PASS = obj(["file"], {
  file: str,
  fixed: { type: "array", items: MISTAKE },
  counts: COUNTS,
  error: str,
});

describe("toStrictOutputSchema", () => {
  it("closes every object, requires every field and makes the optional ones nullable", () => {
    expect(toStrictOutputSchema(SELF_PASS)).toEqual({
      type: "object",
      required: ["file", "fixed", "counts", "error"],
      additionalProperties: false,
      properties: {
        file: str,
        fixed: {
          type: ["array", "null"],
          items: {
            type: "object",
            required: ["kind", "ruleId", "detail", "ref"],
            additionalProperties: false,
            properties: {
              kind: { type: "string", enum: ["missing", "inexact", "invented", "merged"] },
              ruleId: { type: ["string", "null"] },
              detail: str,
              ref: str,
            },
          },
        },
        counts: {
          type: ["object", "null"],
          required: ["decisions", "data"],
          additionalProperties: false,
          properties: { decisions: { type: ["number", "null"] }, data: { type: ["number", "null"] } },
        },
        error: { type: ["string", "null"] },
      },
    });
  });

  it("lets an optional enum and an optional anyOf take null", () => {
    const strict = toStrictOutputSchema(obj([], {
      level: { type: "string", enum: ["a", "b"] },
      either: { anyOf: [str, obj(["x"], { x: str })] },
    }));
    expect(strict?.properties).toEqual({
      level: { type: ["string", "null"], enum: ["a", "b", null] },
      either: { anyOf: [str, { ...obj(["x"], { x: str }), additionalProperties: false }, { type: "null" }] },
    });
  });

  it("gives up on a schema strict mode cannot express", () => {
    expect(toStrictOutputSchema({ type: "object" })).toBeUndefined();
    expect(toStrictOutputSchema(obj([], { meta: { type: "object", additionalProperties: true, properties: { a: str } } }))).toBeUndefined();
    expect(toStrictOutputSchema(obj([], { pick: { oneOf: [str, { type: "number" }] } }))).toBeUndefined();
    // Closing the object would forbid a required key that has no property schema.
    expect(toStrictOutputSchema(obj(["id", "status"], { status: str }))).toBeUndefined();
    // Which object branch an answer took decides which of its nulls were put in.
    expect(toStrictOutputSchema({ anyOf: [obj(["ok"], { ok: str }), obj(["error"], { error: str, detail: str })] })).toBeUndefined();
    expect(toStrictOutputSchema({ anyOf: [{ anyOf: [obj(["ok"], { ok: str }), str] }, obj(["error"], { error: str, detail: str })] })).toBeUndefined();
  });

  it("lets an optional const field be left out", () => {
    const strict = toStrictOutputSchema(obj([], { done: { type: "boolean", const: true } }));
    expect((strict?.properties as Record<string, unknown>).done).toEqual({ anyOf: [{ type: "boolean", const: true }, { type: "null" }] });
  });
});

describe("dropIntroducedNulls", () => {
  it("removes the nulls that stand for left-out optional fields, at every depth", () => {
    const answer = {
      file: "rules.md",
      fixed: [{ kind: "missing", ruleId: null, detail: "d", ref: "a.frm:1" }],
      counts: { decisions: 3, data: null },
      error: null,
    };
    expect(dropIntroducedNulls(answer, SELF_PASS)).toEqual({
      file: "rules.md",
      fixed: [{ kind: "missing", detail: "d", ref: "a.frm:1" }],
      counts: { decisions: 3 },
    });
  });

  it("finds the object branch inside a nested anyOf", () => {
    const schema = { anyOf: [{ anyOf: [obj(["n"], { n: { type: "number" }, note: str }), str] }, { type: "null" }] };
    expect(dropIntroducedNulls({ n: 1, note: null }, schema)).toEqual({ n: 1 });
  });

  it("keeps a null in a field the schema requires", () => {
    const schema = obj(["value"], { value: { type: ["string", "null"] } });
    expect(dropIntroducedNulls({ value: null }, schema)).toEqual({ value: null });
  });

  it("keeps a null in an optional field whose schema already took null", () => {
    const schema = obj([], { clear: { type: ["string", "null"] }, note: str });
    expect(dropIntroducedNulls({ clear: null, note: null }, schema)).toEqual({ clear: null });
  });
});
