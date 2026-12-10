// Shared types for the Night Watch engine.

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Obj = { [k: string]: Json };

export type Decision = "APPROVE" | "HOLD" | "DECLINE";

/** A compiled rule condition (Rule Language §1.1). */
export type Cond =
  | { fact: string; op: string; value?: Json }
  | { all: Cond[] }
  | { any: Cond[] }
  | { not: Cond };

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: Cond;
  then: { decision: Decision; reason: string; freeze: boolean };
  stop: boolean;
}

export interface Ruleset {
  version: string;
  default: { decision: Decision; reason: string };
  rules: CompiledRule[]; // already sorted by priority, then id (code point)
  incomplete?: boolean; // an enabled rule could not be translated and is not in `rules`
}

/** A processed event kept in the night's history (customer block trimmed to id + home_geo). */
export type HistEvent = Obj & { seq: number; type: string; _t: number };

export interface Hold {
  account_id: string;
  amount: number;
  internal_to: string | null;
  open: boolean;
}

export interface SessionState {
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  balances: Record<string, number>; // available balance per A- account
  frozen: Record<string, true>;
  ruleset: Ruleset | null;
  holds: Record<string, Hold>; // by seq
  transfer_payees: Record<string, string>; // seq -> counterparty.account_id of processed transfers
  capacity: Record<string, number>; // Dhaka hour bucket -> holds used
  fraud_payees: Record<string, true>;
  history: HistEvent[];
  /** Set while the live rules are not the full ruleset the desk sent: its English, and retries left. */
  rules_retry?: { source: Obj; left: number };
}

export interface SessionCfg {
  accounts: string[];
  gap_timeout_ms: number;
}

export interface Reply {
  status: number;
  body: Obj;
}

/** What waits in the per-session queue until its seq's turn. */
export interface PendingEntry {
  ev: Obj;
  h: string; // payload hash (without received_at)
  at?: number; // arrival time (ms) - the gap timer runs from the earliest waiting arrival
  compiling?: boolean;
  ruleset?: Ruleset | null; // compiled ruleset for RULES_UPDATE
  compileFailed?: boolean;
}

export interface StoredReply {
  h: string;
  status: number;
  body: Obj;
}

export const ACK: Obj = { decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] };

export const MONEY_OUT = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];
export const MONEY_IN = ["SALARY_CREDIT", "REMITTANCE_IN"];
export const REASONS = [
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
];
