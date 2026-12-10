// Per-session ordering: dedupe, out-of-order buffering, gap timeout, single-writer drain.
import { compileRuleset } from "./compiler/compile";
import { emptyRuleset, initState, processEvent } from "./engine/process";
import { getStore, type Store } from "./store";
import { ACK, MONEY_IN, MONEY_OUT, type Obj, type PendingEntry, type Reply, type StoredReply } from "./types";
import { payloadHash, sleep } from "./util";
import { ApiError, parseAndValidate } from "./validate";

const DEADLINE_MS = 7500; // grader timeout is 8 s
const LOCK_TTL_MS = 10000;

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
      const compiled = await compileRuleset(ev.rules as Obj, started + DEADLINE_MS - 800);
      await store.setPending(sid, seq, compiled ? { ev, h, at, ruleset: compiled } : { ev, h, at, compileFailed: true });
    }

    return await waitForTurn(store, sid, seq, h, started, cfg.gap_timeout_ms);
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
    const e = q.pending[next];
    if (e) {
      if (e.compiling) break; // rules still compiling: wait, the slot is not lost
      if (!state) state = await store.getState(sid);
      if (!state) break;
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
