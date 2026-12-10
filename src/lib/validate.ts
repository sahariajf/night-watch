// Request validation (Problem Statement §7, §8.4). Pure: needs no session state.
import type { Obj } from "./types";
import { isDate, isObj, isTimestamp } from "./util";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

const miss = () => new ApiError(400, "MISSING_FIELD");
const bad = () => new ApiError(400, "INVALID_FIELD");

type Check = (v: unknown) => boolean;

const str: Check = (v) => typeof v === "string";
const int: Check = (v) => typeof v === "number" && Number.isInteger(v);
const nonNegInt: Check = (v) => int(v) && (v as number) >= 0;
const posInt: Check = (v) => int(v) && (v as number) > 0;
const bool: Check = (v) => typeof v === "boolean";
const ts: Check = (v) => isTimestamp(v);
const oneOf =
  (...vals: string[]): Check =>
  (v) =>
    typeof v === "string" && vals.includes(v);

const SEGMENTS = ["STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"];
const AGE_BANDS = ["18-25", "26-35", "36-45", "46-59", "60+"];
const RAILS = ["NPSB", "BEFTN", "RTGS", "INTERNAL"];
const DECISIONS = ["APPROVE", "HOLD", "DECLINE"];

/** Required field: absent or null -> MISSING_FIELD, wrong type -> INVALID_FIELD. */
function req(o: Obj, k: string, check: Check) {
  if (!(k in o) || o[k] === null || o[k] === undefined) throw miss();
  if (!check(o[k])) throw bad();
}

function reqObj(o: Obj, k: string, fields: [string, Check][]) {
  if (!(k in o) || o[k] === null || o[k] === undefined) throw miss();
  const sub = o[k];
  if (!isObj(sub)) throw bad();
  for (const [f, c] of fields) req(sub, f, c);
  return sub;
}

const CUSTOMER: [string, Check][] = [
  ["id", str],
  ["segment", oneOf(...SEGMENTS)],
  ["age_band", oneOf(...AGE_BANDS)],
  ["account_age_days", nonNegInt],
  ["last_active_days", nonNegInt],
  ["avg_monthly_out", nonNegInt],
  ["home_geo", str],
];

function customer(o: Obj) {
  reqObj(o, "customer", CUSTOMER);
}

function ruleset(o: Obj, k: string) {
  if (!(k in o) || o[k] === null || o[k] === undefined) throw miss();
  const rs = o[k];
  if (!isObj(rs)) throw bad();
  req(rs, "version", str);
  const def = reqObj(rs, "default", [
    ["decision", oneOf(...DECISIONS)],
    ["reason", str],
  ]);
  void def;
  if (!("rules" in rs) || rs.rules === null) throw miss();
  if (!Array.isArray(rs.rules)) throw bad();
  for (const r of rs.rules) {
    if (!isObj(r)) throw bad();
    req(r, "id", str);
    req(r, "priority", int);
    req(r, "enabled", bool);
    req(r, "text", str);
  }
}

const TYPES: Record<string, (o: Obj) => void> = {
  SESSION_START: (o) => {
    const cfg = reqObj(o, "config", [
      ["night_start", ts],
      ["night_end", ts],
      ["hold_capacity_per_hour", nonNegInt],
      ["gap_timeout_ms", nonNegInt],
    ]);
    if (!("accounts" in cfg) || cfg.accounts === null) throw miss();
    if (!Array.isArray(cfg.accounts)) throw bad();
    for (const a of cfg.accounts) {
      if (!isObj(a)) throw bad();
      req(a, "account_id", str);
      req(a, "customer_id", str);
      req(a, "balance", int);
    }
    ruleset(cfg, "rules");
  },
  SESSION_END: () => {},
  RULES_UPDATE: (o) => ruleset(o, "rules"),
  ANALYST_VERDICT: (o) => {
    req(o, "ref_seq", int);
    req(o, "verdict", oneOf("FRAUD", "LEGIT"));
  },
  BENEFICIARY_ADD: (o) => {
    customer(o);
    reqObj(o, "beneficiary", [
      ["account_id", str],
      ["bank", str],
      ["name", str],
    ]);
  },
  BILL_PAY: (o) => {
    customer(o);
    req(o, "account_id", str);
    req(o, "amount", posInt);
    req(o, "biller_category", str);
  },
  CARD_TXN: (o) => {
    customer(o);
    req(o, "account_id", str);
    req(o, "amount", posInt);
    req(o, "card_id", str);
    reqObj(o, "merchant", [
      ["id", str],
      ["category", str],
      ["country", str],
    ]);
    req(o, "entry_mode", oneOf("ONLINE", "POS"));
  },
  DEVICE_CHANGE: (o) => {
    customer(o);
    req(o, "old_device_id", str);
    req(o, "new_device_id", str);
  },
  LOGIN: (o) => {
    customer(o);
    req(o, "device_id", str);
    req(o, "geo", str);
    req(o, "success", bool);
  },
  MFS_CASHOUT: (o) => {
    customer(o);
    req(o, "account_id", str);
    req(o, "amount", posInt);
    req(o, "agent_id", str);
    req(o, "geo", str);
    memo(o);
  },
  PASSWORD_RESET: (o) => {
    customer(o);
    req(o, "device_id", str);
    req(o, "method", str);
  },
  REMITTANCE_IN: (o) => {
    customer(o);
    req(o, "account_id", str);
    req(o, "amount", posInt);
    req(o, "source_country", str);
  },
  SALARY_CREDIT: (o) => {
    customer(o);
    req(o, "account_id", str);
    req(o, "amount", posInt);
    req(o, "source", str);
  },
  SIM_SWAP: (o) => customer(o),
  TRANSFER: (o) => {
    customer(o);
    req(o, "account_id", str);
    req(o, "amount", posInt);
    req(o, "rail", oneOf(...RAILS));
    req(o, "device_id", str);
    req(o, "geo", str);
    // counterparty.first_seen: key required, value is a date or null.
    if (!("counterparty" in o) || o.counterparty === null) throw miss();
    const cp = o.counterparty;
    if (!isObj(cp)) throw bad();
    req(cp, "account_id", str);
    req(cp, "bank", str);
    req(cp, "name", str);
    if (!("first_seen" in cp)) throw miss();
    if (cp.first_seen !== null && !isDate(cp.first_seen)) throw bad();
    memo(o);
  },
};

function memo(o: Obj) {
  if ("memo" in o && o.memo !== null && typeof o.memo !== "string") throw bad();
}

export const EVENT_TYPES = Object.keys(TYPES);

/** Parse the raw body and validate everything that needs no session state. */
export function parseAndValidate(raw: string): Obj {
  let ev: unknown;
  try {
    ev = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "MALFORMED_JSON");
  }
  if (!isObj(ev)) throw new ApiError(400, "MALFORMED_JSON");

  // Envelope presence first, then the type, then field types.
  for (const k of ["session_id", "seq", "type", "ts", "received_at"]) {
    if (!(k in ev) || ev[k] === null || ev[k] === undefined) throw miss();
  }
  if (typeof ev.type !== "string" || !Object.hasOwn(TYPES, ev.type)) throw new ApiError(400, "UNKNOWN_TYPE");
  if (typeof ev.session_id !== "string") throw bad();
  if (!int(ev.seq) || (ev.seq as number) < 1) throw bad();
  if (!isTimestamp(ev.ts) || !isTimestamp(ev.received_at)) throw bad();

  TYPES[ev.type](ev);
  return ev;
}
