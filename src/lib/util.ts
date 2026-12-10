import { createHash } from "node:crypto";
import type { Json } from "./types";

/** Canonical JSON: object keys sorted, so equal payloads hash equally. */
export function canonical(v: Json | undefined): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const keys = Object.keys(v).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

export function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Payload identity of an event: everything except received_at (network timing). */
export function payloadHash(ev: { [k: string]: Json }): string {
  const copy: { [k: string]: Json } = { ...ev };
  delete copy.received_at;
  return sha(canonical(copy));
}

export const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
export const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isTimestamp(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = TS_RE.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d &&
    dt.getUTCHours() === h &&
    dt.getUTCMinutes() === mi &&
    dt.getUTCSeconds() === s
  );
}

export function isDate(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const [y, mo, d] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Epoch ms of a "+06:00" timestamp. */
export function tsMs(ts: string): number {
  return Date.parse(ts);
}

/** Calendar date in Dhaka (timestamps are always sent in +06:00). */
export function dhakaDate(ts: string): string {
  return ts.slice(0, 10);
}

/** Hour bucket on the Dhaka clock, e.g. "2026-12-10T23". */
export function dhakaHourKey(ts: string): string {
  return ts.slice(0, 13);
}

export function dhakaHour(ts: string): number {
  return Number(ts.slice(11, 13));
}

export function daysBetween(fromDate: string, toDate: string): number {
  const a = Date.UTC(+fromDate.slice(0, 4), +fromDate.slice(5, 7) - 1, +fromDate.slice(8, 10));
  const b = Date.UTC(+toDate.slice(0, 4), +toDate.slice(5, 7) - 1, +toDate.slice(8, 10));
  return Math.round((b - a) / 86400000);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function isObj(v: unknown): v is { [k: string]: Json } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
