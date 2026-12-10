// Session storage. Upstash Redis in production (shared by every Vercel instance),
// an in-process map for local development and tests.
import { Redis } from "@upstash/redis";
import type { PendingEntry, SessionCfg, SessionState, StoredReply } from "./types";

export interface QueueView {
  next: number;
  gapSince: number | null;
  pending: Record<number, PendingEntry>;
}

export interface Commit {
  state?: SessionState;
  next: number;
  gapSince: number | null;
  replies: Record<number, StoredReply>;
  donePending: number[];
}

export interface Peek {
  cfg: SessionCfg | null;
  next: number;
  reply: StoredReply | null;
}

export interface Store {
  getCfg(sid: string): Promise<SessionCfg | null>;
  /** cfg, next and the stored reply for seq in one round trip (next read before the reply). */
  peek(sid: string, seq: number): Promise<Peek>;
  /** Atomically create a session. Returns false if it already exists. */
  createSession(sid: string, cfg: SessionCfg, state: SessionState, reply1: StoredReply): Promise<boolean>;
  getReply(sid: string, seq: number): Promise<StoredReply | null>;
  getNext(sid: string): Promise<number>;
  /** Adds the entry if the seq has none yet; returns the existing entry otherwise. */
  addPending(sid: string, seq: number, entry: PendingEntry): Promise<PendingEntry | null>;
  setPending(sid: string, seq: number, entry: PendingEntry): Promise<void>;
  tryLock(sid: string, token: string, ttlMs: number): Promise<boolean>;
  unlock(sid: string, token: string): Promise<void>;
  loadQueue(sid: string): Promise<QueueView>;
  getState(sid: string): Promise<SessionState | null>;
  commit(sid: string, c: Commit): Promise<void>;
  getCompiled(key: string): Promise<string | null>;
  setCompiled(key: string, value: string): Promise<void>;
}

const TTL_S = 5 * 24 * 3600; // keep sessions through the 48 h evaluation window
const k = (sid: string, part: string) => `nw:${sid}:${part}`;

class RedisStore implements Store {
  constructor(private r: Redis) {}

  async getCfg(sid: string) {
    const v = await this.r.get<string>(k(sid, "cfg"));
    return v ? (JSON.parse(v) as SessionCfg) : null;
  }

  async createSession(sid: string, cfg: SessionCfg, state: SessionState, reply1: StoredReply) {
    // Lock-free creation: the cfg key is the existence marker, written last via SET NX.
    const ok = await this.r.set(k(sid, "init"), "1", { nx: true, ex: TTL_S });
    if (ok !== "OK") return false;
    const tx = this.r.multi();
    tx.set(k(sid, "state"), JSON.stringify(state), { ex: TTL_S });
    tx.set(k(sid, "next"), "2", { ex: TTL_S });
    tx.hset(k(sid, "resp"), { "1": JSON.stringify(reply1) });
    tx.expire(k(sid, "resp"), TTL_S);
    tx.set(k(sid, "cfg"), JSON.stringify(cfg), { ex: TTL_S });
    await tx.exec();
    return true;
  }

  async peek(sid: string, seq: number): Promise<Peek> {
    const p = this.r.pipeline();
    p.get(k(sid, "cfg"));
    p.get(k(sid, "next"));
    p.hget(k(sid, "resp"), String(seq));
    const [cfg, next, reply] = (await p.exec()) as [string | null, string | null, string | null];
    return {
      cfg: cfg ? (JSON.parse(cfg) as SessionCfg) : null,
      next: next ? Number(next) : 1,
      reply: reply ? (JSON.parse(reply) as StoredReply) : null,
    };
  }

  async getReply(sid: string, seq: number) {
    const v = await this.r.hget<string>(k(sid, "resp"), String(seq));
    return v ? (JSON.parse(v) as StoredReply) : null;
  }

  async getNext(sid: string) {
    const v = await this.r.get<string>(k(sid, "next"));
    return v ? Number(v) : 1;
  }

  async addPending(sid: string, seq: number, entry: PendingEntry) {
    const p = this.r.pipeline();
    p.hsetnx(k(sid, "pend"), String(seq), JSON.stringify(entry));
    p.expire(k(sid, "pend"), TTL_S);
    const [added] = (await p.exec()) as [number, number];
    if (added === 1) return null;
    const v = await this.r.hget<string>(k(sid, "pend"), String(seq));
    return v ? (JSON.parse(v) as PendingEntry) : null;
  }

  async setPending(sid: string, seq: number, entry: PendingEntry) {
    await this.r.hset(k(sid, "pend"), { [String(seq)]: JSON.stringify(entry) });
  }

  async tryLock(sid: string, token: string, ttlMs: number) {
    const ok = await this.r.set(k(sid, "lock"), token, { nx: true, px: ttlMs });
    return ok === "OK";
  }

  async unlock(sid: string, token: string) {
    await this.r.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      [k(sid, "lock")],
      [token],
    );
  }

  async loadQueue(sid: string): Promise<QueueView> {
    const p = this.r.pipeline();
    p.get(k(sid, "next"));
    p.get(k(sid, "gap"));
    p.hgetall(k(sid, "pend"));
    const [next, gap, pend] = (await p.exec()) as [
      string | null,
      string | null,
      string[] | Record<string, string> | null,
    ];
    // Without automatic deserialization Upstash returns HGETALL as a flat [field, value, ...] array.
    const pairs: [string, string][] = Array.isArray(pend)
      ? Array.from({ length: pend.length / 2 }, (_, i) => [pend[2 * i], pend[2 * i + 1]])
      : Object.entries(pend ?? {});
    const pending: Record<number, PendingEntry> = {};
    for (const [seq, v] of pairs) pending[Number(seq)] = typeof v === "string" ? JSON.parse(v) : v;
    return { next: next ? Number(next) : 1, gapSince: gap ? Number(gap) : null, pending };
  }

  async getState(sid: string) {
    const v = await this.r.get<string>(k(sid, "state"));
    return v ? (JSON.parse(v) as SessionState) : null;
  }

  async commit(sid: string, c: Commit) {
    const tx = this.r.multi();
    if (c.state) tx.set(k(sid, "state"), JSON.stringify(c.state), { ex: TTL_S });
    const replies = Object.entries(c.replies);
    if (replies.length) {
      tx.hset(k(sid, "resp"), Object.fromEntries(replies.map(([s, r]) => [s, JSON.stringify(r)])));
    }
    if (c.donePending.length) tx.hdel(k(sid, "pend"), ...c.donePending.map(String));
    tx.set(k(sid, "next"), String(c.next), { ex: TTL_S });
    if (c.gapSince === null) tx.del(k(sid, "gap"));
    else tx.set(k(sid, "gap"), String(c.gapSince), { ex: TTL_S });
    await tx.exec();
  }

  async getCompiled(key: string) {
    return (await this.r.get<string>(`nw:compiled:${key}`)) ?? null;
  }

  async setCompiled(key: string, value: string) {
    await this.r.set(`nw:compiled:${key}`, value, { ex: 30 * 24 * 3600 });
  }
}

interface MemSession {
  cfg?: SessionCfg;
  state?: SessionState;
  next: number;
  gap: number | null;
  resp: Map<number, StoredReply>;
  pend: Map<number, PendingEntry>;
  lock?: { token: string; until: number };
}

class MemoryStore implements Store {
  private s = new Map<string, MemSession>();
  private compiled = new Map<string, string>();
  private sess(sid: string): MemSession {
    let m = this.s.get(sid);
    if (!m) {
      m = { next: 1, gap: null, resp: new Map(), pend: new Map() };
      this.s.set(sid, m);
    }
    return m;
  }
  private clone<T>(v: T): T {
    return JSON.parse(JSON.stringify(v)) as T;
  }
  async getCfg(sid: string) {
    return this.s.get(sid)?.cfg ?? null;
  }
  async createSession(sid: string, cfg: SessionCfg, state: SessionState, reply1: StoredReply) {
    const m = this.sess(sid);
    if (m.cfg) return false;
    m.cfg = cfg;
    m.state = this.clone(state);
    m.next = 2;
    m.resp.set(1, reply1);
    return true;
  }
  async peek(sid: string, seq: number): Promise<Peek> {
    const m = this.s.get(sid);
    return { cfg: m?.cfg ?? null, next: m?.next ?? 1, reply: m?.resp.get(seq) ?? null };
  }
  async getReply(sid: string, seq: number) {
    return this.s.get(sid)?.resp.get(seq) ?? null;
  }
  async getNext(sid: string) {
    return this.s.get(sid)?.next ?? 1;
  }
  async addPending(sid: string, seq: number, entry: PendingEntry) {
    const m = this.sess(sid);
    const cur = m.pend.get(seq);
    if (cur) return cur;
    m.pend.set(seq, this.clone(entry));
    return null;
  }
  async setPending(sid: string, seq: number, entry: PendingEntry) {
    this.sess(sid).pend.set(seq, this.clone(entry));
  }
  async tryLock(sid: string, token: string, ttlMs: number) {
    const m = this.sess(sid);
    const now = Date.now();
    if (m.lock && m.lock.until > now) return false;
    m.lock = { token, until: now + ttlMs };
    return true;
  }
  async unlock(sid: string, token: string) {
    const m = this.sess(sid);
    if (m.lock?.token === token) m.lock = undefined;
  }
  async loadQueue(sid: string) {
    const m = this.sess(sid);
    return { next: m.next, gapSince: m.gap, pending: this.clone(Object.fromEntries(m.pend)) };
  }
  async getState(sid: string) {
    const st = this.s.get(sid)?.state;
    return st ? this.clone(st) : null;
  }
  async commit(sid: string, c: Commit) {
    const m = this.sess(sid);
    if (c.state) m.state = this.clone(c.state);
    for (const [s, r] of Object.entries(c.replies)) m.resp.set(Number(s), r);
    for (const s of c.donePending) m.pend.delete(s);
    m.next = c.next;
    m.gap = c.gapSince;
  }
  async getCompiled(key: string) {
    return this.compiled.get(key) ?? null;
  }
  async setCompiled(key: string, value: string) {
    this.compiled.set(key, value);
  }
}

const g = globalThis as unknown as { __nwStore?: Store };

export function getStore(): Store {
  if (g.__nwStore) return g.__nwStore;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  if (!(url && token) && process.env.VERCEL) console.error("NO REDIS CONFIGURED: using per-instance memory, nights will not be shared");
  g.__nwStore =
    url && token ? new RedisStore(new Redis({ url, token, automaticDeserialization: false })) : new MemoryStore();
  return g.__nwStore;
}
