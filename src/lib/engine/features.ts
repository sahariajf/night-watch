// Keyword table (Rule Language §2): event fields, built-in facts and features.
import type { HistEvent, Json, Obj, SessionState } from "../types";
import { daysBetween, dhakaDate, dhakaHour, isObj } from "../util";

/** Event-field keywords a rule may read (anything else under event.* is missing). */
export const EVENT_FIELDS = new Set([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

export const BUILTIN_FACTS = new Set([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

const OUT4 = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];

type Key = "account" | "customer" | "card" | "device" | "payee";
type Agg =
  | { kind: "count" }
  | { kind: "sum" }
  | { kind: "max" }
  | { kind: "distinct"; path: string }
  | { kind: "minsSince" }
  | { kind: "latest"; path: string };

interface FeatureSpec {
  types: string[];
  key: Key;
  window?: number; // minutes; undefined = whole night
  inc?: boolean; // the current event also counts if it qualifies
  filter?: (e: Obj) => boolean;
  agg: Agg;
}

const failed = (e: Obj) => e.success === false;
const succeeded = (e: Obj) => e.success === true;
const count = { kind: "count" } as const;
const sum = { kind: "sum" } as const;
const max = { kind: "max" } as const;
const since = { kind: "minsSince" } as const;

const SPECS: Record<string, FeatureSpec> = {
  "f.agents_90m": { types: ["MFS_CASHOUT"], key: "account", window: 90, inc: true, agg: { kind: "distinct", path: "agent_id" } },
  "f.bills_20m": { types: ["BILL_PAY"], key: "account", window: 20, agg: count },
  "f.card_30m": { types: ["CARD_TXN"], key: "card", window: 30, agg: count },
  "f.card_cnt_5m": { types: ["CARD_TXN"], key: "card", window: 5, agg: count },
  "f.card_count_10m": { types: ["CARD_TXN"], key: "card", window: 10, agg: count },
  "f.card_max_120m": { types: ["CARD_TXN"], key: "card", window: 120, inc: true, agg: max },
  "f.card_max_30m": { types: ["CARD_TXN"], key: "card", window: 30, agg: max },
  "f.card_txn_15m": { types: ["CARD_TXN"], key: "card", window: 15, agg: count },
  "f.cash_count_60m": { types: ["MFS_CASHOUT"], key: "customer", window: 60, agg: count },
  "f.cash_max_45m": { types: ["MFS_CASHOUT"], key: "account", window: 45, agg: max },
  "f.cashouts_10m": { types: ["MFS_CASHOUT"], key: "account", window: 10, agg: count },
  "f.cp_senders_30m": { types: ["TRANSFER"], key: "payee", window: 30, inc: true, agg: { kind: "distinct", path: "account_id" } },
  "f.cust_amt_60m": { types: ["TRANSFER", "LOGIN"], key: "customer", window: 60, agg: sum },
  "f.dev_big_60m": {
    types: ["TRANSFER", "MFS_CASHOUT"],
    key: "device",
    window: 60,
    filter: (e) => typeof e.amount === "number" && e.amount >= 10000,
    agg: count,
  },
  "f.dev_fail_30m": { types: ["LOGIN"], key: "device", window: 30, filter: failed, agg: count },
  "f.dev_people_60m": { types: ["LOGIN", "TRANSFER"], key: "device", window: 60, agg: { kind: "distinct", path: "customer.id" } },
  "f.devices_60m": { types: ["LOGIN"], key: "customer", window: 60, agg: { kind: "distinct", path: "device_id" } },
  "f.failed_25m": { types: ["LOGIN"], key: "customer", window: 25, filter: failed, agg: count },
  "f.last_memo": { types: ["TRANSFER"], key: "account", agg: { kind: "latest", path: "memo" } },
  "f.last_out_memo": { types: ["TRANSFER", "MFS_CASHOUT"], key: "account", agg: { kind: "latest", path: "memo" } },
  "f.last_reset_method": { types: ["PASSWORD_RESET"], key: "customer", agg: { kind: "latest", path: "method" } },
  "f.mins_since_device_change": { types: ["DEVICE_CHANGE"], key: "customer", agg: since },
  "f.mins_since_fail": { types: ["LOGIN"], key: "customer", filter: failed, agg: since },
  "f.mins_since_login": { types: ["LOGIN"], key: "customer", filter: succeeded, agg: since },
  "f.mins_since_out": { types: OUT4, key: "account", agg: since },
  "f.mins_since_reset": { types: ["PASSWORD_RESET"], key: "customer", agg: since },
  "f.mins_since_sim_swap": { types: ["SIM_SWAP"], key: "customer", agg: since },
  "f.new_device": { types: ["DEVICE_CHANGE"], key: "customer", agg: { kind: "latest", path: "new_device_id" } },
  "f.out_cnt_60m": { types: OUT4, key: "account", window: 60, agg: count },
  "f.out_new_sum_90m": {
    types: ["TRANSFER"],
    key: "account",
    window: 90,
    filter: (e) => !isObj(e.counterparty) || e.counterparty.first_seen === null || e.counterparty.first_seen === undefined,
    agg: sum,
  },
  "f.out_sum_30m_inc": { types: OUT4, key: "account", window: 30, inc: true, agg: sum },
  "f.payers_60m": { types: ["TRANSFER"], key: "payee", window: 60, agg: { kind: "distinct", path: "account_id" } },
  "f.senders_15m": { types: ["TRANSFER"], key: "payee", window: 15, inc: true, agg: { kind: "distinct", path: "account_id" } },
  "f.senders_to_cp_60m": { types: ["TRANSFER"], key: "payee", window: 60, inc: true, agg: { kind: "distinct", path: "account_id" } },
  "f.small_card_10m": {
    types: ["CARD_TXN"],
    key: "card",
    window: 10,
    filter: (e) => typeof e.amount === "number" && e.amount <= 100,
    agg: count,
  },
  "f.tr_max_60m": { types: ["TRANSFER"], key: "account", window: 60, agg: max },
};
for (const n of [20, 30, 45, 60]) {
  SPECS[`f.failed_logins_${n}m`] = { types: ["LOGIN"], key: "customer", window: n, filter: failed, agg: count };
}
for (const n of [10, 15, 20, 25, 30]) {
  SPECS[`f.out_count_${n}m`] = { types: OUT4, key: "account", window: n, agg: count };
}
for (const n of [15, 30, 60, 90]) {
  SPECS[`f.out_sum_${n}m`] = { types: OUT4, key: "account", window: n, agg: sum };
}

export const FEATURES = new Set(Object.keys(SPECS));

/** Is this a keyword the table defines (and that belongs in `facts`)? */
export function isGradedFact(name: string): boolean {
  return BUILTIN_FACTS.has(name) || FEATURES.has(name);
}

export function isKnownKeyword(name: string): boolean {
  return EVENT_FIELDS.has(name) || isGradedFact(name);
}

function getPath(o: Obj, path: string): Json | undefined {
  let cur: Json | undefined = o;
  for (const p of path.split(".")) {
    if (!isObj(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}

function keyOf(e: Obj, key: Key): Json | undefined {
  switch (key) {
    case "account":
      return e.account_id;
    case "customer":
      return getPath(e, "customer.id");
    case "card":
      return e.card_id;
    case "device":
      return e.device_id;
    case "payee":
      return getPath(e, "counterparty.account_id");
  }
}

const present = (v: Json | undefined): v is Exclude<Json, null> => v !== undefined && v !== null;
const typedKey = (v: Json) => typeof v + ":" + JSON.stringify(v);

function computeFeature(spec: FeatureSpec, ev: Obj, t: number, history: HistEvent[]): Json | undefined {
  const k = keyOf(ev, spec.key);
  if (!present(k)) return undefined; // current event has no value at the key -> missing
  const kk = typedKey(k);
  const lo = spec.window === undefined ? -Infinity : t - spec.window * 60000;

  const qualifies = (e: Obj) => spec.types.includes(e.type as string) && (!spec.filter || spec.filter(e));
  const matches: Obj[] = [];
  let latest: HistEvent | undefined;
  for (const e of history) {
    if (!qualifies(e)) continue;
    const ek = keyOf(e, spec.key);
    if (!present(ek) || typedKey(ek) !== kk) continue;
    if (e._t < lo || e._t > t) {
      continue;
    }
    matches.push(e);
    if (!latest || e.seq > latest.seq) latest = e;
  }
  if (spec.inc && qualifies(ev)) matches.push(ev);

  const agg = spec.agg;
  switch (agg.kind) {
    case "count":
      return matches.length;
    case "sum": {
      let s = 0;
      for (const e of matches) if (typeof e.amount === "number") s += e.amount;
      return s;
    }
    case "max": {
      let m: number | undefined;
      for (const e of matches) if (typeof e.amount === "number" && (m === undefined || e.amount > m)) m = e.amount;
      return m; // undefined -> missing if none
    }
    case "distinct": {
      const seen = new Set<string>();
      for (const e of matches) {
        const v = getPath(e, agg.path);
        if (present(v)) seen.add(typedKey(v));
      }
      return seen.size;
    }
    case "minsSince":
      return latest ? Math.floor((t - latest._t) / 60000) : undefined;
    case "latest": {
      if (!latest) return undefined;
      const v = getPath(latest, agg.path);
      return present(v) ? v : undefined;
    }
  }
}

/**
 * Lazily computes facts for one money-out event that reached the rule engine.
 * Returns undefined for a missing fact.
 */
export class FactContext {
  private cache = new Map<string, Json | undefined>();
  constructor(
    private ev: Obj,
    private t: number,
    private state: SessionState,
  ) {}

  get(name: string): Json | undefined {
    if (this.cache.has(name)) return this.cache.get(name);
    const v = this.compute(name);
    this.cache.set(name, v);
    return v;
  }

  private compute(name: string): Json | undefined {
    const ev = this.ev;
    if (name.startsWith("event.")) {
      if (!EVENT_FIELDS.has(name)) return undefined;
      const v = getPath(ev, name.slice(6));
      return present(v) ? v : undefined;
    }
    const spec = SPECS[name];
    if (spec) return computeFeature(spec, ev, this.t, this.state.history);

    const isTransfer = ev.type === "TRANSFER";
    const cp = isObj(ev.counterparty) ? ev.counterparty : null;
    const cust = isObj(ev.customer) ? ev.customer : null;
    switch (name) {
      case "account.balance":
        return this.state.balances[ev.account_id as string];
      case "txn.hour":
        return dhakaHour(ev.ts as string);
      case "txn.geo_is_home":
        if (typeof ev.geo !== "string" || !cust) return undefined;
        return ev.geo === cust.home_geo;
      case "txn.amount_pct_of_monthly_avg": {
        const avg = cust && typeof cust.avg_monthly_out === "number" ? cust.avg_monthly_out : 0;
        return Math.floor(((ev.amount as number) * 100) / Math.max(1, avg));
      }
      case "counterparty.is_new":
        return isTransfer && cp ? cp.first_seen === null || cp.first_seen === undefined : undefined;
      case "counterparty.first_seen_days":
        if (!isTransfer || !cp || typeof cp.first_seen !== "string") return undefined;
        return daysBetween(cp.first_seen, dhakaDate(ev.ts as string));
      case "counterparty.confirmed_fraud":
        if (!isTransfer || !cp) return undefined;
        return this.state.fraud_payees[cp.account_id as string] === true;
      case "counterparty.mins_since_beneficiary_add": {
        if (!isTransfer || !cp || !cust) return undefined;
        let latest: HistEvent | undefined;
        for (const e of this.state.history) {
          if (e.type !== "BENEFICIARY_ADD") continue;
          if (getPath(e, "customer.id") !== cust.id) continue;
          if (getPath(e, "beneficiary.account_id") !== cp.account_id) continue;
          if (e._t > this.t) continue;
          if (!latest || e.seq > latest.seq) latest = e;
        }
        return latest ? Math.floor((this.t - latest._t) / 60000) : undefined;
      }
    }
    return undefined; // not in the keyword table -> missing
  }
}
