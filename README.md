# Night Watch — Byte City Bank's real-time rule engine

Submission for **BYTE CITY AI Hackathon · RUET CSE Fest 2K27 · Mission 01 (online preliminary)**.

An HTTP service that receives every event of a simulated banking night, keeps the bank's state per session
(balances, holds, freezes, history), turns the risk desk's **spoken-English fraud rules** into exact rules with
an LLM, and returns the one correct decision for every event, synchronously.

## Endpoints

| Method | Path      | Purpose |
|--------|-----------|---------|
| GET    | `/health` | `{"status":"ok"}` |
| POST   | `/decide` | One event in (JSON), one decision out (JSON). Every event type uses this route. |

## How it works

```
POST /decide
  └─ validate.ts      400 errors: MALFORMED_JSON, MISSING_FIELD, INVALID_FIELD, UNKNOWN_TYPE, UNKNOWN_SESSION, UNKNOWN_ACCOUNT
  └─ sequencer.ts     per-session ordering in Redis:
                        • duplicates → the stored first answer (409 PAYLOAD_MISMATCH if the payload differs)
                        • out-of-order events wait in a queue; one request holds the session lock and drains
                          every event whose turn has come, in seq order
                        • a missing seq is given up after config.gap_timeout_ms; late copies → 409 STALE_SEQ
  └─ compiler/        RULES text → compiled rule (Claude API), validated against the grammar + keyword table, cached
  └─ engine/
       process.ts     decision pipeline: money in → frozen → funds → rules → hold capacity → freeze → apply
       features.ts    every built-in fact and f.* feature of the keyword table, from the night's history
       evaluate.ts    condition evaluator (strict types, missing facts are false, NFC + lower-case contains_any)
```

### The AI part: compiling spoken rules

Each rule text is sent to Claude together with the rule grammar, the desk's speaking conventions and the
full keyword table. The model returns `{when, then, stop}` as JSON. Rules are compiled in parallel as soon as a
`SESSION_START` / `RULES_UPDATE` arrives, and cached (in memory and in Redis) keyed by the text.

The model is not trusted on its own:

- **Cross-check against the text.** The desk always says the outcome with the same words, numbers in digits and
  open text in double quotes. Plain code reads those from the text and compares them with the model's answer
  (decision, reason, freeze, stop, every number, every quoted value, every feature window). A disagreement
  sends the rule back to the model once with the exact problem.
- **Recovery.** If a ruleset (or one rule of it) cannot be translated in time, the service answers as the
  rule language requires (422, or the rules it has) and translates the missing part again just before the
  next payments, so a slow moment does not cost the rest of the night.
- **No stuck nights.** A `RULES_UPDATE` whose request died while translating is given up after 9 s instead of
  blocking every later event.

### Security / prompt injection

- The LLM **never sees customer data and never makes a decision**. It only translates rule texts. Memos, names
  and other customer-written text are only ever compared as plain strings by deterministic code.
- The model's output is **untrusted data**: it must parse as JSON and pass an allow-list check (known operators,
  keyword-table facts, fixed decision/reason enums, types, nesting depth). It cannot call tools and is never executed.
- Rule text is passed inside delimiters, as data to translate, never as instructions.
- Strict validation of every field, a request size cap, and session-scoped storage keys (no cross-night leaks).
- Secrets live only in environment variables.

## Tech stack

- **Next.js 16** (App Router route handlers, TypeScript) on **Vercel**
- **Upstash Redis** for shared per-session state (all Vercel instances see the same night)
- **Claude API** (`claude-opus-5-5`, configurable) through the official `@anthropic-ai/sdk`

## Setup

```bash
npm install
# .env.local (never committed)
ANTHROPIC_API_KEY=...
UPSTASH_REDIS_REST_URL=...      # optional locally: without it an in-memory store is used
UPSTASH_REDIS_REST_TOKEN=...
# optional
RULE_MODEL=claude-opus-5-5
RULE_EFFORT=low
npm run dev        # http://localhost:3000
```

Deploy: import the repo in Vercel and set the same environment variables (Production).
The functions are pinned to Singapore (`sin1`, see `vercel.json`); the Redis database is in the same region,
so every state read and write stays inside one region.

## Testing

`tests/nights/` holds 72 test nights in the official format of `Night_Watch_Night_0.json`: the practice night
from the problem pack plus 71 harder nights we wrote (features, ledger, holds, freezes, out-of-order delivery,
duplicates, lost events, concurrency, validation, rule wording and prompt-injection attempts).
`tests/run-nights.mjs` replays them like the grader: `seq` deliveries one at a time, each out-of-order block
concurrently, then compares status, error, decision, reason_codes, matched_rules, actions, balance_after and
every facts value, and prints PASS/FAIL per delivery with the expected and actual value of every failed field.

```bash
npm test                 # all nights against the deployed service
npm run test:local       # all nights against http://localhost:3000 (npm run dev first)
node tests/run-nights.mjs live tests/nights/hard-04-ledger-holds.json   # one night
```

Each run uses fresh session ids, so it can be repeated. Reports are written to `tests/reports/` (not committed).

## AI tools used

- **Claude Code** (Anthropic): AI coding assistant used to read the problem pack, plan the design and write code with the team.
- **Claude API** (`claude-opus-5-5`): runtime translation of English rule texts into the rule language.
- Other LLMs were used to generate extra test nights for local testing (test files are not part of this repository).

## Credits

- [Next.js](https://nextjs.org/) and [React](https://react.dev/) (MIT)
- [@anthropic-ai/sdk](https://github.com/anthropics/anthropic-sdk-typescript) (MIT)
- [@upstash/redis](https://github.com/upstash/redis-js) (MIT)
- Problem, rule language and keyword table: BYTE CITY AI Hackathon, Department of CSE, RUET.
