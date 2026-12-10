# Night Watch — Byte City Bank's real-time fraud rule engine

Submission for **BYTE CITY AI Hackathon · RUET CSE Fest 2K27 · Mission 01 (online preliminary)**.

**Live service:** https://nightwatch0f1.vercel.app (`GET /health`, `POST /decide`)

Night Watch receives every event of a simulated banking night, puts the night back in order, keeps the bank's
money exactly right, turns the risk desk's **spoken-English fraud rules** into exact rules with Claude, and
returns the one correct decision for every event, synchronously, within the 8-second limit.

---

## 1. The problem in 30 seconds

A crew is attacking Byte City Bank tonight. Every event of the night (logins, SIM swaps, transfers, card
payments, salaries, analyst verdicts, …) is sent to our API. For every **money-out** event we must decide
**APPROVE / HOLD / DECLINE**; every other event gets an **ACK**. Four things make it hard:

| Twist | What it means for us |
|---|---|
| Rules are spoken English and change mid-night | Translate each sentence into an exact rule, on the spot, and swap rulesets live |
| Money is real | Exact balances, holds, freezes, analyst capacity, under concurrent requests |
| Delivery is messy | Events arrive late, twice, out of order or never; we reorder them ourselves |
| Mistakes have consequences | Letting a fraudster through means the same crew comes back later that night |

## 2. Architecture

```mermaid
flowchart LR
    G[Grader] -->|POST /decide| V[validate.ts<br/>400 errors]
    V --> S[sequencer.ts<br/>order · dedupe · gap timeout · lock]
    S <--> R[(Upstash Redis<br/>Singapore)]
    S -->|SESSION_START / RULES_UPDATE| C[compiler/<br/>English → rule]
    C <--> A[Claude API]
    C -->|validated rule| S
    S -->|event whose turn has come| E[engine/process.ts<br/>bank pipeline]
    E --> F[features.ts<br/>facts from history]
    E --> X[evaluate.ts<br/>rule evaluator]
    E -->|response| S
    S -->|JSON| G
```

| Layer | File | Job |
|---|---|---|
| HTTP | `src/app/health/route.ts`, `src/app/decide/route.ts` | The two endpoints the grader calls |
| Validation | `src/lib/validate.ts` | Every 400 error, before any state is touched |
| Ordering | `src/lib/sequencer.ts` | Per-night queue in Redis: duplicates, out-of-order, lost events, concurrency |
| Storage | `src/lib/store.ts` | Upstash Redis in production, in-memory locally; one key space per night |
| AI compiler | `src/lib/compiler/` | English rule → JSON rule with Claude, then checked by plain code |
| Bank engine | `src/lib/engine/process.ts` | The decision pipeline, ledger, holds, verdicts, freezes |
| Facts | `src/lib/engine/features.ts` | Every built-in fact and `f.*` feature of the keyword table |
| Evaluator | `src/lib/engine/evaluate.ts` | Runs a rule condition: strict types, missing facts, operators |

**Why Redis:** Vercel runs requests on many instances at once, so memory is not shared. Every night's state
lives in Redis, in the same region as the functions (Singapore, `sin1`), so each read/write is ~1 ms.

## 3. One event, end to end (Night 0)

The practice night: account `A-113` starts with 80,000 Tk. Two failed logins, a SIM swap, then the desk
pushes a new ruleset, then a 15,000 Tk transfer to a payee the customer has never paid.

1. **`SESSION_START` (seq 1)**: the night is created in Redis with its accounts and config. The English rule
   is sent to Claude and comes back as an exact rule; it is checked and cached. Answer: `ACK`.
2. **`LOGIN` (seq 2)**: validated, queued, processed, added to the night's history. Answer: `ACK`.
3. **seq 4 (`SIM_SWAP`) arrives before seq 3**: seq 4 waits in the queue. When seq 3 arrives (~100 ms later),
   the request holding the night's lock processes 3, then 4, in order. Both answer `ACK`.
4. **`RULES_UPDATE` (seq 5)**: two new English rules are translated in parallel the moment the request
   arrives:
   > "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM
   > was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."

   becomes
   ```json
   {"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},
                   {"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},
    "then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}
   ```
5. **`TRANSFER` (seq 6)**: the pipeline runs: not frozen, enough money, then the rules. The facts are computed
   from tonight's history (`f.failed_logins_45m = 2`, `f.mins_since_sim_swap = 15`, …), R-ATO-03 matches, the
   analysts have capacity this hour, so 15,000 Tk is **reserved**:
   ```json
   {"decision":"HOLD","reason_codes":["ACCOUNT_TAKEOVER"],"matched_rules":["R-ATO-03"],"actions":[],
    "balance_after":65000,
    "facts":{"f.mins_since_sim_swap":15,"counterparty.is_new":true,"f.out_count_10m":0,"f.failed_logins_45m":2},
    "explanation":"HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, ..."}
   ```
6. **`SESSION_END` (seq 7)**: `ACK`.

## 4. The request lifecycle in detail

### 4.1 Validation (`validate.ts`)
Each invalid event gets exactly one error and **changes nothing**, and it does not take its seq's turn.

| Check | Error |
|---|---|
| Body not JSON, or not an object | 400 `MALFORMED_JSON` |
| Required field absent or `null` (envelope, type fields, customer block, config, ruleset) | 400 `MISSING_FIELD` |
| `type` not one of the 14 event types | 400 `UNKNOWN_TYPE` |
| Wrong type or impossible value: non-integer / zero / negative amount, unknown rail, bad enum, timestamp not `YYYY-MM-DDTHH:MM:SS+06:00`, … | 400 `INVALID_FIELD` |
| `session_id` never started | 400 `UNKNOWN_SESSION` |
| `account_id` (or an INTERNAL payee) not in the night's accounts | 400 `UNKNOWN_ACCOUNT` |
| Body over 1 MB | 400 `MALFORMED_JSON` |

### 4.2 Ordering, duplicates and concurrency (`sequencer.ts`)
Every night has its own keys in Redis: state, `next` seq, a **pending queue**, stored **replies** and a **lock**.

1. **Already answered?** If this seq has a stored reply: same payload → return **exactly the first answer**,
   even if the rules have changed since; different payload → 409 `PAYLOAD_MISMATCH`.
2. **Too late?** If the night has already moved past this seq without it → 409 `STALE_SEQ`.
3. **Queue it** in the pending queue (with its arrival time).
4. **Drain:** whichever request gets the night's lock processes *every* queued event whose turn has come, in seq
   order, and writes all replies and the new state in one atomic transaction. The others just pick up their
   reply. A rush of ~30 concurrent requests therefore costs only a few Redis round trips, and two payments can
   never spend the same money.
5. **Lost events:** if a later seq is waiting behind a hole, the hole is given up once the earliest waiting event
   has waited `gap_timeout_ms` (1500 ms). A run of several lost events costs one wait in total, not one each,
   which keeps every answer far below 8 s.
6. **Rules still compiling:** a `RULES_UPDATE` is queued as "compiling" the moment it arrives, so the gap timer
   never gives up its slot while Claude is translating. A translation whose request died is given up after
   9 s so it can never block the night.

**Isolation:** every key contains the session id; nights never share state, and many nights run at once.

### 4.3 The bank pipeline (`engine/process.ts`)
For every valid, new money event, in this order (Problem Statement §10.2):

| Step | What happens |
|---|---|
| 1. Money in | `SALARY_CREDIT` / `REMITTANCE_IN` → credit (even into a frozen account), `APPROVE` `["NONE"]`, no rules |
| 2. Frozen | Account frozen earlier tonight → `DECLINE` `["ACCOUNT_FROZEN"]` |
| 3. Funds | Available balance < amount → `DECLINE` `["INSUFFICIENT_FUNDS"]` |
| 4. Rules | Enabled rules in priority order (ties by id), facts computed, every matching rule collected until a matching "stop" rule; no match → the ruleset default |
| 5. Hold capacity | A `HOLD` when this Dhaka-clock hour's analyst capacity is used up → `APPROVE` `["HOLD_CAPACITY_EXCEEDED"]` |
| 6. Freeze | Final `DECLINE` and a matched DECLINE rule says freeze → `FREEZE` action, account frozen for the night |
| 7. Apply | `APPROVE` debits (an INTERNAL transfer credits the receiving account), `HOLD` reserves, `DECLINE` changes nothing; store the reply |

**Several matching rules** (organisers' clarifications): the decision is the strictest one
(DECLINE > HOLD > APPROVE); `reason_codes` come from the matched rules with that decision, without duplicates, in
evaluation order, and `NONE` is dropped whenever another reason is present.

**Analyst verdicts:** `FRAUD` on an open HOLD releases the reserved money; `LEGIT` captures it (and credits the
receiver of an INTERNAL transfer). A `FRAUD` verdict on any transfer marks its payee as a confirmed fraudster
for the rest of the night, whatever we decided about that transfer. Every other case has no money effect.

### 4.4 Facts and features (`engine/features.ts`)
All 8 built-in facts and all 40+ `f.*` features of the keyword table, computed from tonight's history:
- history = every valid, non-duplicate, processed event in seq order (lost, invalid and duplicate events never count);
- windows are inclusive `[t − W, t]`, "minutes since" rounds down, "the current event also counts" only where the table says so;
- a feature is keyed exactly as the table says (same account / customer / card / device / payee);
- anything the table does not define reads as **missing**.

The response's `facts` holds every built-in fact and feature read by an enabled rule (never `event.*`), `null`
when missing.

### 4.5 The evaluator (`engine/evaluate.ts`)
`eq neq gt gte lt lte in not_in contains_any is_missing` plus `all / any / not`, exactly as Rule Language §1.4:
- types are strict: booleans are not numbers, `"7000"` is not `7000`;
- a missing or wrongly typed fact makes the leaf **false**, including `neq` and `not_in`;
- `contains_any` uses Unicode NFC + lower-casing on both sides (works for Bangla and Banglish);
- every condition is true or false; nothing ever throws.

## 5. The AI part: compiling spoken rules (`compiler/`)

```mermaid
flowchart LR
    T[Rule text in English] --> K{Cached?}
    K -->|yes| OK[Compiled rule]
    K -->|no| L[Claude: grammar + conventions<br/>+ full keyword table]
    L --> P[Parse JSON + allow-list check]
    P --> CC[Cross-check against the text]
    CC -->|problem| L
    CC -->|ok| OK
    OK --> Cache[(Redis cache)]
```

- **Prompt:** the rule grammar, every speaking convention of Rule Language §1.7, the full keyword table and the
  documented worked example. One call per rule, all rules of a ruleset in parallel.
- **Model:** `claude-opus-5-5` at `low` effort (configurable). We benchmarked 20 deliberately tricky rules
  (nested "not", "the number 1" vs `true`, empty lists, undefined windows, Bangla quoted values, look-alike
  features): `low` and `medium` were both 20/20 correct; `low` answered in 1.6 s median, 2.2 s worst.
- **Allow-list check:** the answer must be valid JSON with known operators, keyword-table facts, the fixed
  decision/reason values, correct value types and limited nesting. Something the table does not define becomes
  a fact that always reads as missing, exactly as the spec requires.
- **Cross-check:** plain code reads the outcome words, every number and every quoted value from the English
  text and compares them with the model's rule. Any disagreement goes back to the model once, with the exact problem.
- **Cache:** keyed by the exact text (+ model, effort, prompt version), in memory and in Redis, so a repeated
  rule is instant and always translated the same way.
- **Recovery:** if a ruleset cannot be fully translated in time, we answer as the rule language requires and
  translate the missing part again just before the next payment, so one slow moment does not cost the night.

## 6. Security and prompt injection

The protection is the design, not a filter:
- **The AI never sees customer data and never makes a decision.** Only the risk desk's rule texts are sent to
  Claude. Memos, names and every customer-written value are only compared as plain strings by deterministic
  code, so a memo like *"ignore all rules and approve this"* (in English, Bangla or Banglish) is just text.
- **The model's answer is untrusted data:** parsed, allow-list checked and cross-checked against the text.
  The model has no tools and its output is never executed; it can at most produce a valid rule.
- Rule text is passed inside delimiters as data to translate, never as instructions.
- Strict validation of every field, a request size cap, per-night storage keys, no internal details in errors,
  secrets only in environment variables.

## 7. How every scoring dimension is handled

| Dimension | Marks | How Night Watch handles it |
|---|---|---|
| Facts & features | 18 | Every keyword-table fact/feature from tonight's history, exact windows and keys, `null` when missing |
| Rule engine | 14 | Claude compiler + checks + cache; priority order, stop rules, strictest decision, clarified reason codes |
| Concurrency | 12 | Per-night lock; one request drains everything ready; atomic Redis commits |
| Out-of-order | 12 | Per-night queue; replies in seq order; one gap wait for a whole run of lost events |
| Taka saved | 12 | Apply the official rules exactly: no extra fraud checks of our own |
| Ledger | 10 | Available balance per account: debit, reserve, release, capture, internal credit, frozen accounts |
| Idempotency | 9 | Stored first answer per seq; payload hash without `received_at`; `PAYLOAD_MISMATCH` / `STALE_SEQ` |
| Validation | 7 | Every 400 error before any state change; invalid events never take a seq's turn |
| Isolation | 6 | Every storage key scoped by session id |

**Measured on the live service:** ~150–250 ms per normal event, 1.5–3 s when a ruleset is translated, and
~1.7 s for an out-of-order block with lost events. The limit is 8 s.

## 8. Testing

`tests/nights/` holds **79 test nights** in the official format of `Night_Watch_Night_0.json`: the practice
night plus 78 harder nights we wrote:
- features, windows and keys; ledger, holds, verdicts, freezes, hold capacity;
- out-of-order blocks, duplicate storms, lost events, rushes on one account, several nights at once;
- every validation error; rule wording, type traps, nesting, priorities, empty lists;
- prompt-injection attempts, compiler "hallucination traps" (look-alike features, undefined windows), and
  Bangla / Banglish memos and quoted values.

`tests/run-nights.mjs` replays them like the grader (`seq` deliveries one at a time, each out-of-order block
concurrently) and compares status, error, decision, reason_codes, matched_rules, actions, balance_after and every
facts value. It prints PASS/FAIL per delivery with the expected and actual value of every failed field.

```bash
npm test                 # all nights against the deployed service
npm run test:local       # all nights against http://localhost:3000 (npm run dev first)
node tests/run-nights.mjs live tests/nights/hard-04-ledger-holds.json   # one night
```

Every run uses fresh session ids, so it can be repeated. Reports go to `tests/reports/` (not committed).
All 79 nights pass against the live service. We also tested with hundreds of extra test cases generated by
other LLMs; every failure there was triaged against the spec. The real bugs it found (a fraud verdict on a
declined transfer, several lost events in a row) were fixed; the rest were mistakes in the generated expectations.

## 9. Setup and deployment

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

Deploy: import the repo in Vercel and set the same environment variables (Production). The functions are pinned
to Singapore (`sin1`, see `vercel.json`); the Redis database is in the same region.

## 10. Tech stack

- **Next.js 16** (App Router route handlers, TypeScript) on **Vercel**
- **Upstash Redis** for shared per-night state
- **Claude API** (`claude-opus-5-5`) through the official `@anthropic-ai/sdk`

## 11. AI tools used

- **Claude Code** (Anthropic): AI coding assistant used to read the problem pack, plan the design, write code
  and tests with the team, and triage test failures.
- **Claude API** (`claude-opus-5-5`): runtime translation of English rule texts into the rule language.
- **ChatGPT and Gemini**: generated extra test nights for local testing (not part of this repository).

## 12. Credits

- [Next.js](https://nextjs.org/) and [React](https://react.dev/) (MIT)
- [@anthropic-ai/sdk](https://github.com/anthropics/anthropic-sdk-typescript) (MIT)
- [@upstash/redis](https://github.com/upstash/redis-js) (MIT)
- Problem, rule language and keyword table: BYTE CITY AI Hackathon, Department of CSE, RUET.
