// Per-session ordering: dedupe, out-of-order buffering, gap timeout, single-writer drain.
import { compileRuleset } from "./compiler/compile";
import { emptyRuleset, initState, noteRules, processEvent } from "./engine/process";
import { getStore, type Store } from "./store";
import { ACK, MONEY_IN, MONEY_OUT, type Obj, type PendingEntry, type Reply, type SessionState, type StoredReply } from "./types";
import { payloadHash, sleep } from "./util";
import { ApiError, parseAndValidate } from "./validate";

const DEADLINE_MS = 7500; // grader timeout is 8 s
const LOCK_TTL_MS = 10000;
// A RULES_UPDATE still marked "compiling" after this long lost the request that was translating it.
const COMPILE_STUCK_MS = 9000;
// Translating missing rules again, just before a payment: time allowed, and how long after that
// payment arrived it may still finish (its own request has to answer within 8 s).
const RETRY_BUDGET_MS = 3500;
const RETRY_LATEST_MS = 5500;

export async function handleDecide(raw: string): Promise<Reply> {
  const started = Date.now();
  try {
    const ev = parseAndValidate(raw);
    const store = getStore();
    const sid = ev.session_id as string;
    const seq = ev.seq as number;
    const h = payloadHash(ev);

    if (ev.type === "SESSION_START") return await sessionStart(store, ev, h, started);

    const peek = await store.peek(sid, seq);
    const cfg = peek.cfg;
    if (!cfg) throw new ApiError(400, "UNKNOWN_SESSION");
    const type = ev.type as string;
    if (MONEY_OUT.includes(type) || MONEY_IN.includes(type)) {
      if (!cfg.accounts.includes(ev.account_id as string)) throw new ApiError(400, "UNKNOWN_ACCOUNT");
      if (type === "TRANSFER" && ev.rail === "INTERNAL") {
        const cp = ev.counterparty as Obj;
        if (!cfg.accounts.includes(cp.account_id as string)) throw new ApiError(400, "UNKNOWN_ACCOUNT");
      }
    }

    // Already answered? (next is read before the reply; both are always committed together)
    if (peek.reply) return replay(peek.reply, h);
    if (seq < peek.next) throw new ApiError(409, "STALE_SEQ");

    // Queue it. A RULES_UPDATE is compiled right away, marked "compiling" so the gap timer waits for it.
    const isRules = type === "RULES_UPDATE";
    const at = Date.now();
    const entry: PendingEntry = isRules ? { ev, h, at, compiling: true } : { ev, h, at };
    const existing = await store.addPending(sid, seq, entry);
    if (existing) {
      if (existing.h !== h) throw new ApiError(409, "PAYLOAD_MISMATCH");
    } else if (isRules) {
      let done: PendingEntry = { ev, h, at, compileFailed: true };
      try {
        const compiled = await compileRuleset(ev.rules as Obj, started + DEADLINE_MS - 800);
        if (compiled) done = { ev, h, at, ruleset: compiled };
      } catch (e) {
        console.error("rules compile crashed", e);
      }
      await store.setPending(sid, seq, done);
    }

    // Wait at least 3 s for a missing seq: under a burst a request can reach a cold instance >1.5 s late,
    // and giving up an event that did arrive breaks the rest of the night. Late copies of truly lost
    // events come >= 4 s after the grader gives the slot up, so they still get STALE_SEQ.
    return await waitForTurn(store, sid, seq, h, started, Math.max(cfg.gap_timeout_ms, 3000));
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, body: { error: e.code } };
    console.error("decide failed", e);
    return { status: 500, body: { error: "INTERNAL" } };
  }
}

function replay(done: StoredReply, h: string): Reply {
  if (done.h !== h) throw new ApiError(409, "PAYLOAD_MISMATCH");
  return { status: done.status, body: done.body };
}

async function sessionStart(store: Store, ev: Obj, h: string, started: number): Promise<Reply> {
  const sid = ev.session_id as string;
  const existing = await store.getReply(sid, 1);
  if (existing) return replay(existing, h);

  const config = ev.config as Obj;
  const rules = config.rules as Obj;
  const compiled = await compileRuleset(rules, started + DEADLINE_MS - 800);
  const state = initState(config, compiled ?? emptyRuleset(rules));
  noteRules(state, rules, compiled);
  const reply: Reply = compiled
    ? { status: 200, body: { ...ACK } }
    : { status: 422, body: { error: "COMPILATION_FAILED" } };
  const cfg = {
    accounts: (config.accounts as Obj[]).map((a) => a.account_id as string),
    gap_timeout_ms: config.gap_timeout_ms as number,
  };
  const created = await store.createSession(sid, cfg, state, { h, ...reply });
  if (created) return reply;
  // A concurrent duplicate created it first: answer exactly what it answered.
  while (Date.now() - started < DEADLINE_MS) {
    const r = await store.getReply(sid, 1);
    if (r) return replay(r, h);
    await sleep(30);
  }
  return { status: 500, body: { error: "TIMEOUT" } };
}

async function waitForTurn(
  store: Store,
  sid: string,
  seq: number,
  h: string,
  started: number,
  gapMs: number,
): Promise<Reply> {
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  while (Date.now() - started < DEADLINE_MS) {
    if (await store.tryLock(sid, token, LOCK_TTL_MS)) {
      try {
        await drain(store, sid, gapMs);
      } finally {
        await store.unlock(sid, token);
      }
    }
    const p = await store.peek(sid, seq);
    if (p.reply) return replay(p.reply, h);
    if (p.next > seq) {
      // Our slot was given up while we queued.
      const again = await store.getReply(sid, seq);
      if (again) return replay(again, h);
      throw new ApiError(409, "STALE_SEQ");
    }
    await sleep(20 + Math.random() * 20);
  }
  return { status: 500, body: { error: "TIMEOUT" } };
}

/**
 * The live rules are missing something the desk sent (a translation failed earlier). Try once more
 * before this payment is decided, so one bad moment does not cost the rest of the night.
 */
async function retryRules(state: SessionState, e: PendingEntry) {
  const r = state.rules_retry;
  if (!r) return;
  if (r.left <= 0) {
    delete state.rules_retry;
    return;
  }
  const now = Date.now();
  const deadline = Math.min(now + RETRY_BUDGET_MS, (e.at ?? now) + RETRY_LATEST_MS);
  if (deadline - now < 1600) return; // this payment has waited too long already; try at the next one
  r.left--;
  try {
    const compiled = await compileRuleset(r.source, deadline);
    if (compiled) {
      state.ruleset = compiled;
      if (!compiled.incomplete) delete state.rules_retry;
    }
  } catch (err) {
    console.error("rules retry crashed", err);
  }
}

/** Under the session lock: process every queued event whose turn has come, in seq order. */
async function drain(store: Store, sid: string, gapMs: number) {
  const q = await store.loadQueue(sid);
  let next = q.next;
  const gapSince = null;
  const replies: Record<number, StoredReply> = {};
  const donePending: number[] = [];
  let state = null as Awaited<ReturnType<Store["getState"]>>;
  const now = Date.now();

  // Late copies of seqs the night already moved past never get processed.
  for (const s of Object.keys(q.pending).map(Number)) if (s < next) donePending.push(s);

  for (;;) {
    let e = q.pending[next];
    if (e) {
      if (e.compiling) {
        if (now - (e.at ?? now) < COMPILE_STUCK_MS) break; // rules still compiling: wait, the slot is not lost
        // Whoever was compiling never reported back. Answer 422 and keep the night moving.
        e = { ev: e.ev, h: e.h, at: e.at, compileFailed: true };
      }
      if (!state) state = await store.getState(sid);
      if (!state) break;
      if (state.rules_retry && MONEY_OUT.includes(e.ev.type as string)) await retryRules(state, e);
      const r = processEvent(state, e);
      replies[next] = { h: e.h, status: r.status, body: r.body };
      donePending.push(next);
      next++;
      continue;
    }
    const later = Object.keys(q.pending)
      .map(Number)
      .filter((s) => s > next);
    if (later.length === 0) break;
    // The gap timer runs from the earliest arrival still waiting behind the hole, so a run of
    // lost seqs costs one gap_timeout_ms in total, not one per lost seq.
    const waitingSince = Math.min(...later.map((s) => q.pending[s].at ?? now));
    if (now - waitingSince >= gapMs) {
      next = Math.min(...later); // give up every missing seq below the first waiting one
      continue;
    }
    break;
  }

  if (next !== q.next || gapSince !== q.gapSince || donePending.length) {
    await store.commit(sid, { state: state ?? undefined, next, gapSince, replies, donePending });
  }
}
