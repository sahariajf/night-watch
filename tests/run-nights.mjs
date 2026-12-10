#!/usr/bin/env node
// Replays Night Watch night files against a running service and reports every failed check.
//
//   node tests/run-nights.mjs <baseUrl> <file-or-dir> [--parallel N] [--verbose] [--stagger MS]
//
// Night file format = problem/problem_set/Night_Watch_Night_0.json:
//   { night, waves: [{kind:"ooo", order:[seq,...]}], deliveries: [{event, wave:"seq"|"ooo", block?, status, body}] }
// "seq" deliveries are sent one at a time; each "ooo" block is sent concurrently in waves[block].order.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dns from "node:dns";

dns.setDefaultResultOrder("ipv4first"); // this PC's IPv6 route is broken (adds ~21 s per connection)

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const bool = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const parallel = Number(flag("--parallel", "1"));
const stagger = Number(flag("--stagger", "40"));
bool("--verbose"); // kept for compatibility: every case is printed by default
const quiet = bool("--quiet");
const ALIASES = { live: "https://nightwatch0f1.vercel.app", local: "http://localhost:3000" };
const [urlArg = "live", target = path.join(path.dirname(fileURLToPath(import.meta.url)), "nights")] = args;
const baseUrl = ALIASES[urlArg] ?? urlArg;
if (!baseUrl || !target) {
  console.log("usage: node run-nights.mjs [live|local|<url>] [file-or-dir] [--parallel N] [--quiet]");
  process.exit(1);
}
const base = baseUrl.replace(/\/$/, "");
const runId = Date.now().toString(36);

const files = fs.statSync(target).isDirectory()
  ? fs.readdirSync(target).filter((f) => f.endsWith(".json")).map((f) => path.join(target, f))
  : [target];

const C = { red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", dim: "\x1b[2m", reset: "\x1b[0m" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (v) => (v === undefined ? "<absent>" : JSON.stringify(v));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

async function send(event) {
  const t0 = Date.now();
  try {
    const res = await fetch(base + "/decide", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof event === "string" ? event : JSON.stringify(event),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { __raw: text.slice(0, 300) };
    }
    return { status: res.status, body, ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, body: { __error: String(e) }, ms: Date.now() - t0 };
  }
}

/** Compare one reply with the expected one, field by field like the grader. */
function compare(exp, got) {
  const diffs = [];
  let checks = 0;
  const check = (name, e, g) => {
    checks++;
    if (!eq(e, g)) diffs.push({ field: name, expected: e, got: g });
  };
  check("status", exp.status, got.status);
  if (exp.status !== 200) {
    check("error", exp.body?.error, got.body?.error);
    return { checks, diffs };
  }
  const eb = exp.body ?? {};
  const gb = got.body ?? {};
  for (const f of ["decision", "reason_codes", "matched_rules", "actions"]) check(f, eb[f], gb[f]);
  if ("balance_after" in eb && eb.balance_after !== null) check("balance_after", eb.balance_after, gb.balance_after);
  for (const [k, v] of Object.entries(eb.facts ?? {})) check(`facts.${k}`, v, (gb.facts ?? {})[k]);
  return { checks, diffs };
}

async function runNight({ file, night, idx }) {
  const name = night.night ?? path.basename(file);
  const results = [];
  const rename = (ev) => {
    if (typeof ev !== "object" || ev === null) return ev;
    const copy = structuredClone(ev);
    if (typeof copy.session_id === "string") copy.session_id = `${copy.session_id}-${runId}-${idx}`;
    return copy;
  };

  const ds = night.deliveries;
  for (let i = 0; i < ds.length; ) {
    const d = ds[i];
    if (d.wave !== "ooo") {
      const got = await send(rename(d.event));
      results.push({ d, got });
      i++;
      continue;
    }
    // Collect this out-of-order block.
    const block = [];
    let j = i;
    while (j < ds.length && ds[j].wave === "ooo" && ds[j].block === d.block) block.push(ds[j++]);
    const order = night.waves?.[d.block]?.order;
    if (order) block.sort((a, b) => order.indexOf(a.event?.seq) - order.indexOf(b.event?.seq));
    const pending = block.map(async (bd, k) => {
      await sleep(k * stagger);
      return { d: bd, got: await send(rename(bd.event)) };
    });
    results.push(...(await Promise.all(pending)));
    i = j;
  }

  let checks = 0;
  let failedChecks = 0;
  const failures = [];
  const cases = [];
  let maxMs = 0;
  for (const { d, got } of results) {
    const { checks: c, diffs } = compare(d, got);
    checks += c;
    failedChecks += diffs.length;
    maxMs = Math.max(maxMs, got.ms);
    const seq = d.event?.seq;
    const tag = `${name} seq=${seq} ${d.event?.type ?? "?"} [${d.wave}${d.block !== undefined ? ":" + d.block : ""}] ${got.ms}ms`;
    cases.push({ note: d.note, seq, type: d.event?.type, wave: d.wave, block: d.block, ms: got.ms, pass: diffs.length === 0, checks: c,
      diffs, request: d.event, expected: { status: d.status, body: d.body }, got: { status: got.status, body: got.body } });
    if (diffs.length) {
      failures.push({ seq, type: d.event?.type, wave: d.wave, ms: got.ms, diffs, got: got.body });
      console.log(`${C.red}FAIL${C.reset} ${tag}`);
      for (const df of diffs) console.log(`     ${df.field}: expected ${show(df.expected)}  got ${show(df.got)}`);
      if (d.note) console.log(`     ${C.dim}test note: ${d.note}${C.reset}`);
      if (got.body?.explanation) console.log(`     ${C.dim}explanation: ${got.body.explanation}${C.reset}`);
    } else if (!quiet) {
      console.log(`${C.green}PASS${C.reset} ${tag}`);
    }
    if (got.ms > 8000) console.log(`${C.yellow}SLOW${C.reset} ${tag} exceeded the 8 s limit`);
  }
  return { night: name, file, deliveries: results.length, checks, failedChecks, maxMs, failures, cases };
}

// A file holds one night object or an array of nights.
const jobs = [];
for (const file of files) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const night of Array.isArray(j) ? j : [j]) jobs.push({ file, night, idx: jobs.length });
}
const summary = [];
for (let i = 0; i < jobs.length; i += parallel) {
  const batch = jobs.slice(i, i + parallel);
  summary.push(...(await Promise.all(batch.map(runNight))));
}

let totalChecks = 0;
let totalFailed = 0;
const totalCases = summary.reduce((n, s) => n + s.cases.length, 0);
const passedCases = summary.reduce((n, s) => n + s.cases.filter((c) => c.pass).length, 0);
console.log("\n=== Summary ===");
for (const s of summary) {
  totalChecks += s.checks;
  totalFailed += s.failedChecks;
  const ok = s.failedChecks === 0;
  console.log(
    `${ok ? C.green + "PASS" : C.red + "FAIL"}${C.reset} ${s.night}: ${s.checks - s.failedChecks}/${s.checks} checks, ` +
      `${s.failures.length} bad deliveries, slowest ${s.maxMs}ms`,
  );
}
console.log(`Total: ${summary.length} nights, ${passedCases}/${totalCases} test cases passed, ${totalChecks - totalFailed}/${totalChecks} checks passed`);

const reportDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "reports");
fs.mkdirSync(reportDir, { recursive: true });
const data = { baseUrl: base, runId, at: new Date().toISOString(), totalCases, passedCases, totalChecks, totalFailed, summary };
const reportFile = path.join(reportDir, `nights-${runId}.json`);
fs.writeFileSync(reportFile, JSON.stringify(data, null, 2));
const html = renderHtml(data);
fs.writeFileSync(path.join(reportDir, `nights-${runId}.html`), html);
fs.writeFileSync(path.join(reportDir, "latest.html"), html);
console.log(`Report: ${path.join(reportDir, "latest.html")}`);
process.exit(totalFailed ? 1 : 0);

function esc(v) {
  return String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function renderHtml(d) {
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 100);
  const nights = d.summary
    .map((s) => {
      const passed = s.cases.filter((c) => c.pass).length;
      const rows = s.cases
        .map((c, i) => {
          const diffRows = c.diffs
            .map((df) => `<tr><td>${esc(df.field)}</td><td><code>${esc(show(df.expected))}</code></td><td><code>${esc(show(df.got))}</code></td></tr>`)
            .join("");
          return `<details class="case ${c.pass ? "ok" : "bad"}"${c.pass ? "" : " open"}>
  <summary><span class="badge">${c.pass ? "PASS" : "FAIL"}</span> #${i + 1} &nbsp; seq ${esc(c.seq)} &nbsp; <b>${esc(c.type)}</b>
    <span class="meta">${esc(c.wave)}${c.block !== undefined ? ":" + esc(c.block) : ""} · ${c.ms} ms · ${c.checks - c.diffs.length}/${c.checks} checks · got ${esc(c.got.status)} ${esc(c.got.body?.decision ?? c.got.body?.error ?? "")}</span></summary>
  ${c.diffs.length ? `<table class="diff"><tr><th>Field</th><th>Expected</th><th>Got</th></tr>${diffRows}</table>` : ""}
  ${c.note ? `<p class="note"><b>Test note:</b> ${esc(c.note)}</p>` : ""}
  ${c.got.body?.explanation ? `<p class="expl"><b>Our explanation:</b> ${esc(c.got.body.explanation)}</p>` : ""}
  <div class="cols">
    <div><h4>Request</h4><pre>${esc(JSON.stringify(c.request, null, 2))}</pre></div>
    <div><h4>Expected (${esc(c.expected.status)})</h4><pre>${esc(JSON.stringify(c.expected.body, null, 2))}</pre></div>
    <div><h4>Got (${esc(c.got.status)})</h4><pre>${esc(JSON.stringify(c.got.body, null, 2))}</pre></div>
  </div>
</details>`;
        })
        .join("\n");
      return `<section><h2>${s.failedChecks ? "❌" : "✅"} ${esc(s.night)} <span class="meta">${passed}/${s.cases.length} cases · ${s.checks - s.failedChecks}/${s.checks} checks · slowest ${s.maxMs} ms · ${esc(path.basename(s.file))}</span></h2>${rows}</section>`;
    })
    .join("\n");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Night Watch test report</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#1d1d1f;background:#fafafa}
h1{margin:0 0 4px} .meta{color:#666;font-weight:normal;font-size:13px}
.stats{display:flex;gap:12px;margin:16px 0}.stat{background:#fff;border:1px solid #ddd;border-radius:8px;padding:10px 16px}
.stat b{font-size:22px;display:block} section{margin-top:24px}
.case{background:#fff;border:1px solid #ddd;border-left:5px solid #2e7d32;border-radius:6px;margin:6px 0;padding:6px 10px}
.case.bad{border-left-color:#c62828;background:#fff8f8} summary{cursor:pointer}
.badge{display:inline-block;width:42px;font-weight:700;color:#2e7d32}.bad .badge{color:#c62828}
.cols{display:grid;grid-template-columns:repeat(3,1fr);gap:8px} pre{background:#f4f4f4;padding:8px;border-radius:4px;overflow:auto;max-height:340px;font-size:12px}
.diff{border-collapse:collapse;margin:8px 0}.diff td,.diff th{border:1px solid #ddd;padding:4px 8px;text-align:left}
.expl{color:#444;font-style:italic}.note{color:#5b3d00;background:#fff6dc;padding:4px 8px;border-radius:4px} .filters{margin:8px 0}
</style></head><body>
<h1>Night Watch — test report</h1>
<div class="meta">${esc(d.baseUrl)} · run ${esc(d.runId)} · ${esc(d.at)}</div>
<div class="stats">
<div class="stat"><b>${d.summary.length}</b>nights</div>
<div class="stat"><b>${d.passedCases}/${d.totalCases}</b>test cases passed (${pct(d.passedCases, d.totalCases)}%)</div>
<div class="stat"><b>${d.totalChecks - d.totalFailed}/${d.totalChecks}</b>checks passed (${pct(d.totalChecks - d.totalFailed, d.totalChecks)}%)</div>
</div>
<div class="filters"><label><input type="checkbox" id="onlyFail"> show failures only</label></div>
${nights}
<script>document.getElementById('onlyFail').onchange=e=>document.querySelectorAll('.case.ok').forEach(x=>x.style.display=e.target.checked?'none':'')</script>
</body></html>`;
}
