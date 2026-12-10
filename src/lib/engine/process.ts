// Bank mechanics (Problem Statement §10): the decision pipeline, ledger, holds, verdicts, freeze.
import {
  ACK,
  MONEY_IN,
  MONEY_OUT,
  type CompiledRule,
  type Decision,
  type HistEvent,
  type Json,
  type Obj,
  type PendingEntry,
  type Reply,
  type Ruleset,
  type SessionState,
} from "../types";
import { dhakaHourKey, isObj, tsMs } from "../util";
import { evaluate, factsRead } from "./evaluate";
import { FactContext, isGradedFact } from "./features";

export function initState(config: Obj, ruleset: Ruleset | null): SessionState {
  const balances: Record<string, number> = {};
  for (const a of config.accounts as Obj[]) balances[a.account_id as string] = a.balance as number;
  return {
    hold_capacity_per_hour: config.hold_capacity_per_hour as number,
    gap_timeout_ms: config.gap_timeout_ms as number,
    balances,
    frozen: {},
    ruleset,
    holds: {},
    transfer_payees: {},
    capacity: {},
    fraud_payees: {},
    history: [],
  };
}

export const RULE_RETRIES = 2;

/**
 * Records whether the ruleset the desk sent is fully in force. If translation failed for all of it
 * (compiled = null) or for some rules, keep the English so it can be translated again before a later payment.
 */
export function noteRules(state: SessionState, source: Obj, compiled: Ruleset | null) {
  if (compiled && !compiled.incomplete) delete state.rules_retry;
  else state.rules_retry = { source, left: RULE_RETRIES };
}

/** Ruleset with no rules: what is in force after a failed SESSION_START compile. */
export function emptyRuleset(rules: Obj): Ruleset {
  const def = rules.default as Obj;
  return { version: String(rules.version), default: { decision: def.decision as Decision, reason: def.reason as string }, rules: [] };
}

function toHistory(ev: Obj): HistEvent {
  const h: Obj = { ...ev };
  delete h.received_at;
  delete h.session_id;
  if (isObj(ev.customer)) h.customer = { id: ev.customer.id, home_geo: ev.customer.home_geo };
  return { ...h, seq: ev.seq as number, type: ev.type as string, _t: tsMs(ev.ts as string) };
}

const SEVERITY: Record<Decision, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

/** Process one valid event whose seq has come up. Mutates state. */
export function processEvent(state: SessionState, entry: PendingEntry): Reply {
  const ev = entry.ev;
  const type = ev.type as string;

  if (type === "RULES_UPDATE") {
    if (entry.compileFailed || !entry.ruleset) {
      // The previous ruleset stays in force (Rule Language 1.8); the new one is tried again later.
      noteRules(state, ev.rules as Obj, null);
      return { status: 422, body: { error: "COMPILATION_FAILED" } };
    }
    state.ruleset = entry.ruleset;
    noteRules(state, ev.rules as Obj, entry.ruleset);
    return { status: 200, body: { ...ACK } };
  }

  let reply: Reply;
  if (MONEY_IN.includes(type)) reply = moneyIn(state, ev);
  else if (MONEY_OUT.includes(type)) reply = moneyOut(state, ev);
  else {
    if (type === "ANALYST_VERDICT") verdict(state, ev);
    reply = { status: 200, body: { ...ACK } };
  }
  if (type !== "SESSION_START" && type !== "SESSION_END") state.history.push(toHistory(ev));
  return reply;
}

function moneyIn(state: SessionState, ev: Obj): Reply {
  const acct = ev.account_id as string;
  state.balances[acct] = (state.balances[acct] ?? 0) + (ev.amount as number);
  return {
    status: 200,
    body: {
      decision: "APPROVE",
      reason_codes: ["NONE"],
      matched_rules: [],
      actions: [],
      balance_after: state.balances[acct],
      explanation: `APPROVE: incoming ${ev.type} of ${ev.amount} credited to ${acct}; no rules apply to money coming in.`,
    },
  };
}

function moneyOut(state: SessionState, ev: Obj): Reply {
  const acct = ev.account_id as string;
  const amount = ev.amount as number;
  const seq = ev.seq as number;
  const available = state.balances[acct] ?? 0;
  const cp = isObj(ev.counterparty) ? ev.counterparty : null;
  // A later FRAUD verdict marks this payee whatever we decide now (even frozen / insufficient funds).
  if (ev.type === "TRANSFER" && cp) state.transfer_payees[String(seq)] = cp.account_id as string;

  if (state.frozen[acct]) {
    return sysDecline(available, "ACCOUNT_FROZEN", `DECLINE: account ${acct} is frozen.`);
  }
  if (available < amount) {
    return sysDecline(
      available,
      "INSUFFICIENT_FUNDS",
      `DECLINE: available balance ${available} is lower than the amount ${amount}.`,
    );
  }

  // Step 4: rule engine.
  const ruleset = state.ruleset;
  const ctx = new FactContext(ev, tsMs(ev.ts as string), state);
  const enabled: CompiledRule[] = ruleset ? ruleset.rules.filter((r) => r.enabled) : [];

  const factNames: string[] = [];
  for (const r of enabled) factsRead(r.when, factNames);
  const facts: Obj = {};
  for (const name of factNames) {
    if (!isGradedFact(name)) continue; // never echo event.* or unknown names
    const v = ctx.get(name);
    facts[name] = v === undefined ? null : (v as Json);
  }

  const matched: CompiledRule[] = [];
  for (const r of enabled) {
    if (evaluate(r.when, ctx)) {
      matched.push(r);
      if (r.stop) break;
    }
  }

  let decision: Decision;
  let reasons: string[];
  if (matched.length === 0) {
    decision = ruleset ? ruleset.default.decision : "APPROVE";
    reasons = [ruleset ? ruleset.default.reason : "NONE"];
  } else {
    decision = "APPROVE";
    for (const r of matched) if (SEVERITY[r.then.decision] > SEVERITY[decision]) decision = r.then.decision;
    // Organisers' clarification: reasons come only from the matched rules whose decision is the winning one.
    reasons = [];
    for (const r of matched) {
      if (r.then.decision === decision && r.then.reason !== "NONE" && !reasons.includes(r.then.reason)) reasons.push(r.then.reason);
    }
    if (reasons.length === 0) reasons = ["NONE"];
  }
  const ruleIds = matched.map((r) => r.id);
  let explainHead = matched.length
    ? `${decision} by ${ruleIds.join(", ")} (${reasons.join(", ")})`
    : `${decision} by the ruleset default (${reasons.join(", ")}): no rule matched`;

  // Step 5: analyst capacity for this Dhaka hour.
  if (decision === "HOLD") {
    const hour = dhakaHourKey(ev.ts as string);
    const used = state.capacity[hour] ?? 0;
    if (used >= state.hold_capacity_per_hour) {
      decision = "APPROVE";
      reasons = ["HOLD_CAPACITY_EXCEEDED"];
      explainHead = `APPROVE: ${ruleIds.join(", ") || "rules"} said HOLD but this hour's analyst capacity (${state.hold_capacity_per_hour}) is used up`;
    } else {
      state.capacity[hour] = used + 1;
    }
  }

  // Step 6: freeze.
  const actions: Obj[] = [];
  if (decision === "DECLINE" && matched.some((r) => r.then.decision === "DECLINE" && r.then.freeze)) {
    state.frozen[acct] = true;
    actions.push({ type: "FREEZE", account_id: acct });
  }

  // Step 7: apply the money effect.
  const internalTo = ev.type === "TRANSFER" && ev.rail === "INTERNAL" && cp ? (cp.account_id as string) : null;
  if (decision === "APPROVE") {
    state.balances[acct] = available - amount;
    if (internalTo) state.balances[internalTo] = (state.balances[internalTo] ?? 0) + amount;
  } else if (decision === "HOLD") {
    state.balances[acct] = available - amount;
    state.holds[String(seq)] = { account_id: acct, amount, internal_to: internalTo, open: true };
  }
  const factText = Object.entries(facts)
    .map(([k, v]) => `${k}=${v === null ? "null" : String(v)}`)
    .join(", ");
  return {
    status: 200,
    body: {
      decision,
      reason_codes: reasons,
      matched_rules: ruleIds,
      actions,
      balance_after: state.balances[acct],
      facts,
      explanation: `${explainHead}${actions.length ? "; account frozen" : ""}${factText ? `; facts: ${factText}` : ""}.`,
    },
  };
}

function sysDecline(balance: number, code: string, explanation: string): Reply {
  return {
    status: 200,
    body: { decision: "DECLINE", reason_codes: [code], matched_rules: [], actions: [], balance_after: balance, explanation },
  };
}

function verdict(state: SessionState, ev: Obj) {
  const ref = String(ev.ref_seq);
  const hold = state.holds[ref];
  if (hold && hold.open) {
    if (ev.verdict === "FRAUD") {
      state.balances[hold.account_id] = (state.balances[hold.account_id] ?? 0) + hold.amount; // released
    } else if (hold.internal_to) {
      state.balances[hold.internal_to] = (state.balances[hold.internal_to] ?? 0) + hold.amount; // captured
    }
    hold.open = false;
  }
  if (ev.verdict === "FRAUD") {
    const payee = state.transfer_payees[ref];
    if (payee !== undefined) state.fraud_payees[payee] = true;
  }
}
