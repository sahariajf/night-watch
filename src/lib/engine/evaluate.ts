// Condition evaluator (Rule Language §1.3–1.4). Never throws; every condition is true or false.
import type { Cond, Json } from "../types";
import type { FactContext } from "./features";

const norm = (s: string) => s.normalize("NFC").toLowerCase();

function sameType(a: Json, b: Json): boolean {
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) return false;
  if (typeof a === "object" || typeof b === "object") return false;
  return typeof a === typeof b;
}

function leaf(fact: Json | undefined, op: string, value: Json | undefined): boolean {
  if (op === "is_missing") return fact === undefined || fact === null;
  if (fact === undefined || fact === null) return false;
  const v = value === undefined ? null : value;
  switch (op) {
    case "eq":
      return sameType(fact, v) && fact === v;
    case "neq":
      return sameType(fact, v) && fact !== v;
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof fact !== "number" || typeof v !== "number") return false;
      if (op === "gt") return fact > v;
      if (op === "gte") return fact >= v;
      if (op === "lt") return fact < v;
      return fact <= v;
    }
    case "in":
    case "not_in": {
      if (!Array.isArray(v)) return false;
      if (typeof fact === "object") return false;
      const found = v.some((x) => sameType(x, fact) && x === fact);
      return op === "in" ? found : !found;
    }
    case "contains_any": {
      if (typeof fact !== "string" || !Array.isArray(v)) return false;
      const f = norm(fact);
      return v.some((x) => typeof x === "string" && f.includes(norm(x)));
    }
    default:
      return false;
  }
}

export function evaluate(c: Cond, ctx: FactContext): boolean {
  if ("all" in c) return c.all.every((x) => evaluate(x, ctx));
  if ("any" in c) return c.any.some((x) => evaluate(x, ctx));
  if ("not" in c) return !evaluate(c.not, ctx);
  return leaf(ctx.get(c.fact), c.op, c.value);
}

/** Every fact a condition reads, in first-appearance order. */
export function factsRead(c: Cond, out: string[] = []): string[] {
  if ("all" in c) c.all.forEach((x) => factsRead(x, out));
  else if ("any" in c) c.any.forEach((x) => factsRead(x, out));
  else if ("not" in c) factsRead(c.not, out);
  else if (!out.includes(c.fact)) out.push(c.fact);
  return out;
}
