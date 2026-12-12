# Strata Code + Local Inference — Optimization Audit
**Date:** 2026-09-10 · **Scope:** `D:\AntiGravity\strata`, `D:\AntiGravity\local-code-studio`, `C:\AI_dev\llama.cpp`

Backups of every file touched are in `backup-2026-09-10\` next to the originals.

---

## Part 1 — Applied

### Local inference (`C:\AI_dev\llama.cpp`)

| Change | Why |
|---|---|
| `--jinja` added to both launch scripts | llama-server needs the model's native Jinja template to render OpenAI-style `tools` into the prompt and parse tool calls back out. Without it, Strata's 5-tool schema was being handled by the generic fallback template. |
| `-c 32768` → `-c 65536` (param: `-Ctx`) | Qwen3-30B-A3B has 4 KV heads × 128 dim × 48 layers → **~51 KB/token** at q8_0. 64K KV = ~3.3 GB. Weights (~22 GB) + KV + compute lands near 26 GB of 32 GB. Doubles usable history. |
| `-b 4096 -ub 1024` | Default ubatch is 512. Prefill, not generation, is the bottleneck for an agent that resends a long history every turn. |
| `--cache-reuse 256` | History compaction rewrites *middle* messages, which invalidates the KV prefix cache and forces a full reprocess of ~20K tokens every turn. This lets the server salvage blocks after the edit point. |
| `--temp 0.7 --top-p 0.8 --top-k 20 --repeat-penalty 1.05` | Qwen3-Coder model-card values. |
| `--metrics` | Enables `/metrics` for real throughput monitoring. |
| Port-in-use guard on launch | Prevents two servers silently fighting over the same 32 GB. |
| **8081:** `--flash-attn` → `--flash-attn on` | Current llama.cpp builds require the explicit value; bare `--flash-attn` fails to parse. The 8081 script could not start. Also added q8_0 KV cache to match 8080. |
| **stop-server:** `taskkill /F /IM llama-server.exe` → kill by port | The old script killed **every** llama-server, including the 8081 reasoning server. New `stop-server.ps1 -Port N` targets only the listener on that port. |
| **benchmark:** rewritten | Two bugs: `$res` was assigned *inside* a `Measure-Command` block, which runs in a child scope — so `$res` was always `$null` afterward and the whole results section was dead. And wall-clock timing counted prefill as generation. Now reads llama.cpp's own `timings` block, which separates `prompt_per_second` from `predicted_per_second`. |

> The reported **237 tok/s** came from the old script's `completion_tokens / wall_clock`, so it *understates* real generation speed. Re-run `benchmark-8080.ps1` for the true split.

### Agent engine (`electron/agent.ts`)

1. **Token IPC coalescing.** `send('agent:token')` fired once per token — ~237 IPC messages/sec, each carrying 5 constant metadata fields, each triggering a React commit. Tokens are now merged into one message per 40 ms window (~25/sec). Any non-token event flushes the buffer first, so ordering is exact and no token is lost. *Verified: lossless reassembly + preserved event ordering across speaker changes.*
2. **Token estimator counted only `content`.** A `write_file` call carries the entire file body in `tool_calls[].function.arguments` — scored as **zero tokens**. The context guard could report "under budget" right up to the moment the request overflowed. Now counts tool-call arguments and image payloads, at 3 chars/token (was 3.5, optimistic for source code).
3. **Orphaned tool messages after the emergency sliding window.** Pass 4 kept "system + first user + last 6", which routinely cut an assistant `tool_calls` message away from its `tool` results. OpenAI-compatible servers reject that with **HTTP 400** — which the auto-heal path then misread as a context overflow, pruned harder, and hit again. A long session could fail permanently. Added a repair pass that drops dangling results and strips unanswered calls. *Verified against 4 sequence shapes.*
4. **Pass 1 compacted the current turn's own tool results.** Only the single last tool message was kept pristine; a turn with parallel tool calls had the rest compacted before the model ever read them. Now every tool result after the last user message is preserved.
5. **Context budget is now read from the server.** `getLocalContextBudget()` queries `/props` once, reads the real `n_ctx`, and reserves 65% for history. Raising `-c` on the launch script now widens usable history automatically instead of leaving it pinned at the hardcoded 22,000.
6. **Sampling for port 8080** set to model-card values (was `temperature: 0.2`, no `top_k`). Running an MoE coder that cold is a classic repetition-loop trigger — plausibly part of what the architect-directive sanitizer was working around. Plus `max_tokens: 8192` so one runaway generation can't eat the window.
7. **Ollama `num_ctx` pinned to 16384.** It was flipping between 8192 and 16384 based on prompt size — and **Ollama reloads the model from scratch whenever `num_ctx` changes**, costing a full reload mid-conversation. Added `num_predict: 4096`.
8. **`writeLiveDialogue` was `fs.appendFileSync`** on the main process — a blocking disk write per worker turn and per tool execution, stalling all IPC. Now async and serialized through a promise queue.
9. **Auto-heal narrowed.** Any HTTP 400 was retried as if it were a context error, masking real failures (bad tool schema, malformed sequence). Now inspects the error text and also covers 413/500.

### Tools (`electron/tools.ts`)

1. **`edit_file` silently corrupted content.** `normOld.replace(normTarget, normReplacement)` — with a *string* replacement, JS interprets `$&`, `$1`, `` $` `` and `$'` as capture patterns. Any generated code containing those (regex literals, PowerShell/shell variables, sed scripts) was mangled on write. Now uses a function replacer. **This is the highest-severity bug found.**
2. `edit_file` now warns when the target block appears more than once — only the first was ever replaced, silently editing the wrong site.
3. **`run_command` switched to `execFile` with `-NoProfile -NonInteractive`.** Loading your PowerShell profile cost ~0.3–1 s on *every* agent tool call. `-NonInteractive` makes input-waiting commands fail fast instead of hanging to the 60 s timeout.
4. `list_files` capped at 600 entries and given a wider ignore set (`.next`, `venv`, `__pycache__`, `target`, `coverage`, …). An unbounded scan was the easiest way to blow the context in a single call.

### Electron shell (`electron/main.ts`)

1. **`backgroundThrottling: false`.** Chromium throttles timers and rAF to ~1 Hz in unfocused windows — alt-tabbing away during a long agent run froze the token stream and elapsed counter.
2. **`sandbox: true`.** `preload.cjs` only requires `electron`, so the OS sandbox costs nothing here.
3. **`terminal:run-command` had no timeout.** A command waiting on input left the promise pending forever and the terminal drawer stuck. Now 120 s with a clear `[TIMEOUT]` marker, and `-NoProfile`.

### Frontend (`src/components/ChatPanel.tsx`)

1. `FormattedContent` re-ran its full code-fence regex over the whole message body **on every token, for every message on screen** — O(n²) as a response grows. Memoized on `content`.
2. `CodeBlock` wrapped in `React.memo` — every code block in the transcript was re-rendering per token.
3. Autoscroll read `scrollHeight` then wrote `scrollTop` per token: a forced synchronous layout ~237×/sec. Now coalesced into a single `requestAnimationFrame`.

---

## Part 2 — Not applied (needs your call)

### 1. `ToolExecutor.resolvePath` has no workspace containment — **security**
```ts
resolvePath(t) { if (path.isAbsolute(t)) return t; return path.join(this.workspaceDir, t); }
```
Any absolute path is accepted, and relative paths can `..` out. In auto-mode the agent can write anywhere on the drive. I left it alone because your mirror workflow may deliberately write across `strata` ↔ `local-code-studio`. The fix is a `path.relative` check against an allow-list of roots rather than a single workspace.

### 2. Ollama and llama-server both fully offload to the same 32 GB
`qwen3.8:27b` dense (~17 GB) + Qwen3-Coder Q6_K (~22 GB) cannot co-reside. In hybrid mode a quota fallback switches `activeProvider` to `'ollama'` mid-run, so both can end up loaded. Consider `OLLAMA_KEEP_ALIVE=30s` (env var, or `setx`) so Ollama releases VRAM promptly, or move the general model onto port 8081 and drop Ollama from the hot path entirely.

### 3. `preload.ts` and `preload.cjs` have drifted
`preload.cjs` is what actually ships (the build script copies it over the compiled output). `preload.ts` is missing `gemini:calibrate-quota` and is dead weight compiled on every build. Pick one — deleting `preload.ts` and dropping it from `vite.config.ts` is the smaller change.

### 4. `disable-gpu-shader-disk-cache`
This forces a full shader recompile on every launch. If it was added to work around a cache-corruption crash, a better fix is a versioned `app.setPath('userData', …)`.

### 5. `MAX_TURNS = 25` with no token ceiling
A runaway loop can burn 25 full-context turns. Consider a cumulative token budget per run alongside the turn count.

### 6. `C:\AI_dev\projects\strata` backup archive not synced
I only had access to `C:\AI_dev\llama.cpp`, so that mirror still holds the pre-audit code. `D:\AntiGravity\local-code-studio` **was** synced (it was byte-identical).

---

## Next step

```powershell
cd D:\AntiGravity\strata
npm run build
```
The changes typecheck clean against a baseline diff of the originals, but `tsc` in your tree is the real gate. Then restart the server:

```powershell
C:\AI_dev\llama.cpp\stop-server-8080.bat
C:\AI_dev\llama.cpp\launch-server-8080.bat
C:\AI_dev\llama.cpp\benchmark-8080.ps1
```
If 64K context OOMs, dial back without editing anything:
```powershell
.\launch-server-8080.ps1 -Ctx 49152
```

---

## Part 3 — Round 2 (applied 2026-09-10)

Synced to all three trees: `D:\AntiGravity\strata`, `D:\AntiGravity\local-code-studio`, `C:\AI_dev\projects\strata`.

### VRAM contention — the local engine arbiter (`agent.ts`)

The failure mode is worse than an OOM. llama-server (~22 GB) and an Ollama 27B/32B (~17–20 GB) cannot co-reside in 32 GB, but on Windows the driver does **not** refuse — it spills the overflow into shared system memory over PCIe and generation collapses from ~200 tok/s to low single digits, with no error raised anywhere. It just looks like a hang, and nothing in the app could detect it.

Hybrid mode reached this constantly: after the architect turn, `activeProvider` was set to `'ollama'` unconditionally, and the default worker (`qwen2.5-coder:32b` / `qwen3.8:27b`) does not match `isPort8080Model`, so every hybrid run tried to force a second model onto a card llama-server was already holding.

Added:

- **`probeLocalEngines()`** — llama-server `/props`, Ollama `/api/ps`, and real free VRAM from `nvidia-smi`. Cached 10 s, single-flight.
- **`resolveLocalWorker()`** — runs before every local turn. If llama-server is resident and the requested Ollama model isn't loaded and won't fit, the turn is routed to the **already-resident** model instead, with a visible notice naming both models and the actual free/needed GB. Cloud providers are never re-routed.
- **`releaseOllamaVram()`** — evicts Ollama models (`keep_alive: 0`) when llama-server needs the card and Ollama is squatting on it.
- **`keep_alive: '30s'`** on every Ollama request when llama-server is up (`5m` otherwise). This is per-request, so it needs no system configuration.
- `isPort8080Model()` now also matches the server's **live alias** from `/props`, so renaming the model no longer breaks routing.
- Opt-out: `disableVramArbiter: true` in provider config.

> For Ollama's *own* background daemon behaviour outside Strata, also set the env var — the per-request `keep_alive` above only governs calls Strata makes:
> ```powershell
> setx OLLAMA_KEEP_ALIVE 30s
> ```
> Then restart the Ollama service. Per-request `keep_alive` overrides it either way.

### Workspace containment (`tools.ts`)

`resolvePath` returned any absolute path unchanged and relative paths could `..` out — an autonomous run could write anywhere the Electron process had rights.

Now enforced against an allow-list (`DEFAULT_ALLOWED_ROOTS = ['D:\AntiGravity', 'C:\AI_dev']`), plus whatever workspace is currently open, so opening a project elsewhere still works. Containment uses `path.relative`, not `startsWith` — `C:\AI_dev_evil` and `D:\AntiGravityOther` are correctly **blocked** as prefix-collision siblings, while all three mirror paths stay writable. Violations return a normal failed `ToolResult` the model can read and correct, rather than throwing. `run_command` is not path-contained: the allow-list governs the file tools only. (A guard that refused `run_command` when the workspace drifted outside the roots was removed: the open workspace is always a root, so it could never fire.)

*Verified: 13 path cases, including traversal, absolute system paths, normalized `..` escapes, and prefix collisions.*

### Cumulative token budget (`agent.ts`)

`MAX_TURNS = 25` bounded turns, not cost — one turn can carry a 48K-token prompt. Added `MAX_RUN_TOKENS = 120000`, checked at the top of each turn, and the per-turn prompt cost now counts toward it (the history is resent in full every turn, so it dominates). Exhaustion produces a distinct message reporting tokens used and turns taken, instead of the generic step-limit text.

### Preload standardization

`preload.ts` removed from the `vite.config.ts` build and replaced with a documented no-op stub (`export {}`) — safe to delete outright. `preload.cjs` is now unambiguously the single source. Added `npm run typecheck`.

### Shader cache → versioned userData (`main.ts`)

Dropped `disable-gpu-shader-disk-cache`, which forced a full shader recompile on every launch to work around what is normally a one-off corrupt-cache problem. Replaced with `CACHE_SCHEMA_VERSION` on the userData root (`%APPDATA%\StrataCode-v1`); bumping it abandons stale caches wholesale. **`provider-config.json` is migrated automatically** from the legacy path on first launch, so API keys and quota stats are not lost.

### Also fixed

An unterminated `/**` block above `isPort8080Model` had been silently swallowing the doc comment beneath it. Harmless before — but it began eating real declarations as soon as code was added there, and would have done the same to anyone editing that region.

---

## Part 4 — Hybrid Intelligence Layer (applied 2026-09-10)

Hybrid mode previously made four decisions by hardcoding them. All four are now decided per-run, entirely from local heuristics — classification itself costs nothing.

### 1. Task classifier — `classifyTask()`

Scores a request 0–100 from the prompt and editor state alone: mechanical-edit and explanatory verbs pull down; architectural scope, subsystem nouns, enumerated steps, multi-file references, stack traces and open-ended judgment pull up. Bands: `trivial <22`, `moderate 22–45`, `complex 46–72`, `deep >72`.

### 2. Router — `planHybridRun()`

Produces `{ useArchitect, tier, escalateOnStall }`. `trivial` runs local-only with a badge in the collaborate step and **no cloud call at all**. Your configured `hybridTier` acts as a **ceiling** — the router may spend less than you asked for, never more.

### 3. Grounded blueprints — `buildWorkspaceGrounding()`

Before the architect turn, the workspace tree (depth 2) plus a declaration-only outline of the active file and the open tab list are read locally and injected as `[WORKSPACE GROUND TRUTH]`. Costs zero cloud tokens. The architect previously planned blind and invented plausible file paths that the worker then burned turns discovering were wrong.

### 4. Stall escalation

`consecutiveRepeatCount >= 3` already detected the worker looping on an identical tool call — and then discarded the signal, halting with "summarize your findings." It now hands the failure back to the architect (max 2× per run, skipped above 95% quota) with a pruned history and fresh grounding, asking it to diagnose the loop and issue a corrected next step. The re-plan is injected as a user directive and the repeat counter resets.

### Quota awareness

`fiveHourPercent` / `weeklyPercent` were tracked and displayed but never consulted. Now: ≥85% 5-hour or ≥90% weekly **lowers the tier**; only ≥95% / ≥97% removes the architect entirely.

### Verification

The classifier was extracted from the shipped source, compiled, and run against a 14-prompt corpus plus quota and tier-ceiling matrices. That caught three real bugs before they shipped:

| Bug | Symptom |
|---|---|
| Bare `format` in the mechanical-edit regex | "implement a new plugin **system** with a manifest **format**" scored 15 → classified trivial → a genuine subsystem build would have run local-only with no architect. |
| Quota demotion walked the *band* ladder | One demotion step took `moderate` → `trivial`, so at 87% quota a real refactor silently lost its architect. Tier demotion and architect-skipping are now separate decisions. |
| Band thresholds miscalibrated | Real architectural prompts topped out at 54, just under the old `complex` floor of 56 — so almost nothing ever reached medium tier. |

All 14 corpus cases now classify correctly.

---

## Part 5 — Selectable Cloud Architect: Claude or Gemini (applied 2026-09-10)

The hybrid architect was hardwired to Gemini in four separate places — blueprint, verification, stall re-plan, and direct chat — each with its own inline `isRealGoogleApiKey` check. It is now a single abstraction, so the architect can be Claude or Gemini interchangeably.

### Backend (`agent.ts`)

| Piece | Behaviour |
|---|---|
| `architectProviderFor(id)` | Infers the vendor from the model id (`claude-*` → Anthropic, `gemini-*` → Google); `hybridArchitectProvider` breaks ties for unrecognized ids. |
| `callArchitect()` | One entry point for every architect call; dispatches to `callAnthropic` or `callGemini` and returns a uniform `{content, promptTokens, candidateTokens, provider}`. |
| `hasArchitectKey()` | Checks the key for *that* architect's provider, replacing four inline Gemini-only checks. |
| `architectLabel()` | Transcript now says "Anthropic Claude (claude-opus-5)" or "Google Antigravity (gemini-3.8-flash)" instead of always the latter. |
| `listArchitectModels()` | Fetches the real catalogue from `api.anthropic.com/v1/models` and Google's `v1beta/models` for whichever providers have keys, so newly released models appear without an app update. Static list is the offline fallback. |
| `recordArchitectUsage()` | Anthropic usage is tracked per-model but **does not advance the Google 5-hour / weekly meters** — those measure a different subscription. `callAnthropic` now returns `usage.input_tokens` / `output_tokens`, which it previously discarded. |

Quota-based tier demotion (Part 4) now only fires when the architect actually *is* Gemini — otherwise a busy Google afternoon would have downgraded a Claude architect that has no relationship to those meters.

**Fable models are excluded** from both the static list and the live fetch (`EXCLUDED_ARCHITECT_MODELS`).

### Bug found while wiring this

`handleSelectAntigravityModel` wrote the chosen id into **both** `geminiModel` and `hybridArchitectModel`, and the backend resolved `geminiModel || hybridArchitectModel`. Selecting a Claude architect therefore left a Claude id sitting in the Gemini slot and got silently ignored. Selection now writes to the architect slot plus the correct vendor slot, and resolution reads the architect slot first.

### UI (`AntigravityModelModal.tsx`)

Vendor filter chips (**All / Claude / Gemini**) with live counts, a refresh button that re-queries the provider APIs, and Claude Opus 5 / Sonnet 5 / Haiku 4.5 in the catalogue. The list is populated live when a key is present and falls back to the static entries otherwise.

### Note on the llama-server startup banner

`n_slots = 4, kv_unified = 'true'` means the four slots share one 65536-token KV allocation rather than reserving 65536 each — the VRAM sizing in Part 1 holds. The "server default port will be changed to :9931" warning is harmless: the launch scripts pin `--port` explicitly.

Worth knowing: llama-server logs `CORS is set to allow all origins ('*') and no API key is set`. It only binds `127.0.0.1`, so it is not exposed to the network, but any page open in a browser on that machine can reach it. Adding `--api-key <secret>` to the launch script and the matching key in Strata's provider config would close that. Not applied — it needs both sides changed together.

---

## Part 6 — Zero-Cost Architecture (applied 2026-09-10)

### What hybrid mode was actually doing

With no Gemini key configured, `isRealGoogleApiKey()` returned false and every "cloud architect" turn fell through to `callLocalModel(...)` — with a system prompt instructing the local model to present itself as *"Google Antigravity, Google's premier agentic AI system."* Locally-generated blueprints then appeared in the transcript under a cloud vendor's name, and `recordGeminiUsage()` advanced a percentage afterwards.

Nothing was ever sent to Google or Anthropic. Nothing was ever billed. But the app said otherwise in three places, all now fixed:

1. **The persona no longer impersonates a vendor.** Both architect system prompts now read *"You are the Local Lead Architect (model) running on the user's own RTX 5090. You are NOT a cloud service."*
2. **The fabricated quota figures are gone.** `getGeminiQuota()` seeded `fiveHourPercent: 87` / `weeklyPercent: 51` with hardcoded reset timestamps. Removed, along with the back-fill that re-applied them.
3. **The default architect is local.** `architectModelId()` returned `'gemini-3.8-flash'` even with no key, so a keyless machine announced a cloud architect it could never call. It now returns `'local'` unless a real cloud key exists.

Worth recording: **the 5-hour and weekly percentages were never rendered anywhere.** `geminiQuota` was passed into `ChatPanel` and destructured but never used in any JSX; `fiveHourPercent` appeared only in `types.ts` and the backend. There was no toolbar ticker — it was dead state that fed the Part 4 router. The unused prop is now removed from both sides.

### API key ≠ subscription

An `anthropicApiKey` or Gemini API key draws on prepaid, per-token credits. A Claude Pro/Max or Google subscription is a separate product. **No third-party app can spend subscription quota through an API key.** That is a vendor boundary, not a Strata limitation — so "use my subscription quota" is not achievable through Strata's API-key config fields at all.

### The Free Cloud Ladder (opt-in, default OFF)

Subscription quota *is* reachable through the vendors' own CLIs, which authenticate against the account rather than API credits:

| Rung | Auth | Budget | Bills per token? |
|---|---|---|---|
| `gemini` CLI | Sign in with Google (OAuth) | 60 req/min, 1,000 req/day | No |
| `claude` CLI | Claude Pro/Max subscription | ~10–40 Claude Code prompts / 5h on Pro (Sonnet only; shared with claude.ai usage) | No |
| Local | — | Unlimited | No |

Ordered abundant-first: Gemini's 1,000/day is spent before Claude's scarcer subscription window. A rung that reports exhaustion goes on cooldown and the next takes over, ending at the local architect, which always works.

Selected via **Free Cloud Ladder** in the model picker. Prompts go over STDIN, not argv — Windows caps a command line near 32k characters, and an architect prompt carrying a 48k-token history would be truncated as an argument.

**Trade-off, stated plainly:** the ladder is free but *not* offline — it sends prompt content to the vendor. Local Dual-Brain remains the default for exactly that reason.

`claude` is not installed on this machine (`~/.claude` is absent). That rung self-detects via `ENOENT`, marks itself unavailable, and is skipped silently. To enable it: `npm i -g @anthropic-ai/claude-code`, then run `claude` once to sign in.

### Verification

20 ladder cases: exhaustion detection, JSON/plain output parsing, rung walking, cooldowns, and missing-CLI handling. The test caught a real defect — the first exhaustion regex matched a bare `quota`, so a failed run whose output mentioned *"a plan for the quota tracker module"* would have been misread as spent quota and cooled a healthy rung. The pattern now requires an actual exhaustion phrase (`quota exceeded|reached|exhausted`, `429`, `rate-limit`, `usage limit reached`), and is only consulted when the process actually failed.

---

## Part 7 — Execution Algorithm: making local / hybrid mode not feel dumb (applied 2026-09-10)

Full write-up in `HYBRID-ALGORITHM.md`. Summary of what changed and why.

### The loop was the problem, not the models

| Failure you saw | Cause | Fix |
|---|---|---|
| Generic blueprints | Architect saw a bare directory tree | **Grounding**: project profile + grep-ranked relevant files with line numbers, injected before any model call (`grounding.ts`) |
| Run ends after "Let me read the file…" | Loop stopped on any response without a tool call | **Continuation controller**: narrated-intent detection, checklist accounting, bounded nudges |
| Reads whole files repeatedly | No grep tool | **`search_codebase`** tool + loop guard on repeated reads |
| Edits leave the project broken | Nothing ran the typecheck | **Verification gate**: runs `npm run typecheck` (or the project's equivalent) after edits, feeds compacted errors back, 2 rounds |
| Architect always approves | It reviewed the worker's prose | **Evidence-based review**: diffs, gate results, checklist state; `VERDICT: REVISE` sends the worker back once |
| `edit_file` fails, model re-reads the whole file | Failure message said only "not found" | Closest-region hint with line numbers (token similarity), `NN: ` prefix stripping, indentation-tolerant re-indent, edited region echoed on success |
| Silent 30–60 s stalls on Ollama | Thinking models think by default; `message.thinking` was never read | `think:false` on worker turns, `think:true` for high-tier architect / re-plans, thinking surfaced |
| Hybrid crawls at 3 tok/s with llama-server up | Architect bypassed the VRAM arbiter | Architect now routed through `resolveLocalWorker()` — with the coder resident, both brains run on it |
| "⚠️ Error" bubbles mid-run and status flips to idle | Notices were sent on `agent:error` | New `notice()` → its own "Strata Engine" bubble; `agent:error` is for errors again |

### Structural changes

- The architect's blueprint is parsed into a **checklist** (`plan.ts`) the engine tracks; the directive is pushed to history as a **user** message. The old flow stored it as an assistant turn and re-roled it by string-matching "Local Architect" — which also caught the *verification* message and turned it into a new directive on the next run.
- The worker loop is now a re-enterable closure (`workerLoop(maxTurns)`) so the review phase can run one bounded revision round.
- Text-embedded tool calls (`<tool_call>` XML, JSON fences) are recovered on both llama-server and Ollama paths.
- Older `[WORKSPACE CONTEXT]` blocks are the first thing compaction removes.

### New config keys

`verificationGate` (default true), `architectThinking` (`off|auto|on`, default auto), `maxReviewRounds` (default 1). Not yet exposed in the settings UI.

### Verification

`npm run typecheck` clean. 29 unit tests (`scratchpad/unit.test.js`) covering the blueprint parser, progress inference, intent detection, embedded-call recovery, verdict parsing, term extraction, project profiling, retrieval on this workspace, diff summary, and every `edit_file` tier — two defects caught and fixed before shipping (retrieval cap overshoot; closest-region hint required an exact line). End-to-end run of the real engine against a fixture project with both brains on `qwen3.8:27b` — results appended below.

### End-to-end run 1 (hybrid, both brains `qwen3.8:27b` on Ollama, medium tier)

Fixture: a 2-file TypeScript project with a planted divisor bug in `average()` and an `index.ts` that imports a `clamp()` that does not exist yet. Prompt: *"Add an exported clamp(value, min, max) function to src/mathUtils.ts, and fix the bug in average() which divides by the wrong count. Make sure the project typechecks."*

| Phase | What happened | Time |
|---|---|---|
| Grounding | Ranked `src/mathUtils.ts` and `src/index.ts` from terms `mathUtils.ts, clamp, average, divides`; router scored it *moderate (42)* | <1 s |
| Blueprint | 2 tasks with real paths and observable done-when criteria, `## Verify` = `npm run typecheck`, two correct risks (export needed; empty-array case) | ~15 s |
| Worker | `read_file` → one `edit_file` fixing both issues → `run_command npm run typecheck` → `DONE:` summary. Task 1 auto-closed on the edit. | 4 turns |
| Gate | `npm run typecheck` passed | ~3 s |
| Continuation | Task 2 was still open (both changes landed in one edit, which the inference credits to task 1). Worker verified with `search_codebase` and answered `TASK 2 DONE: … src/mathUtils.ts:13` | 3 turns |
| Review | **False `REVISE`**: the evidence diff was a bare `-`/`+` line list; the reviewer read `+ }` / `+ export function` as a broken file and invented an `index.ts` requirement | ~20 s |
| Revision | Worker re-read both files, re-ran typecheck, `DONE:` again; final gate passed | 3 turns |
| Result | Final file correct; independent `tsc --noEmit` exit 0 | **109 s total** |

Fixes from this run: diff evidence is now a real contextual unified hunk (prefix/suffix trim + LCS on the changed middle), small changed files are shown whole, and the review protocol states that a passed gate is authoritative (no syntax claims) and that `[x]` tasks with evidence are done. A second run follows.

### End-to-end run 2 (same fixture and prompt, after the evidence fix)

| Phase | What happened | Time |
|---|---|---|
| Blueprint | 3 tasks (fix, add, verify) with real paths; risks correct | ~8 s |
| Worker | `read_file` → one `edit_file` for both changes → `npm run typecheck` → `DONE:`. Tasks 1 and 3 auto-closed. | 2 turns |
| Gate | passed | ~3 s |
| Continuation | Task 2 still open → worker confirmed it with `search_codebase` + a 3-line `read_file(startLine)` and replied `TASK 2 DONE` / `TASK 3 DONE` | 2 turns |
| Review | **`VERDICT: APPROVE`**, issues: none, summary accurate | ~5 s |
| Result | Final file correct; independent `tsc --noEmit` exit 0 | **22 s total** (model warm) |

Two refinements applied after this run, both visible as waste in the transcript above:
- A successful worker `run_command` that matches the project's verify command now *is* the gate (`editsSinceVerify` resets, a passed report is recorded). The engine no longer re-runs the same typecheck seconds later.
- When the worker declares completion (`DONE:`), pending **edit** tasks whose files were all written during the run are closed (`closeTasksClaimedDone`). Two tasks satisfied by one edit no longer trigger a continuation nudge.

Unit tests at that point: 31 passing. Mirrors **not** synced.

### End-to-end runs 3 and 4 (after the refinements)

- **Run 3 (12 s):** the worker's own `npm run typecheck` was recognized as the gate (no duplicate run). The task-2 nudge still fired: the parser had pulled `src/index.ts` out of the task's *done-when* clause into its file list, so "all files edited" failed. Fixed: an explicit `files:` segment is now authoritative, and completion claims close a task when *one* of its files was written (the review checks the result anyway). Also caught: the completion detector did not match `DONE:` with a colon - the exact format the system prompt requests.
- **Run 4 (11 s):** blueprint → `read_file` → one `edit_file` → `npm run typecheck` → `DONE:` → `VERDICT: APPROVE`. No nudges, no duplicate commands, independent typecheck exit 0.

Final state: 32 unit tests passing, `npm run typecheck` clean, `npm run build` clean.

---

## Part 8 — Startup hang and blank window (applied 2026-09-10)

> **Superseded in part (Part 10 and later):** the coder llama-server is no longer started through a `cmd /c start ... powershell` wrapper; `electron/main.ts` spawns `llama-server` directly as a child process (see its CODER SERVER LIFECYCLE comment). It is also no longer started 3 s after `did-finish-load` by default: it starts on the first coding prompt, and the launch-time start happens only with `coderAutoStart: true` in provider-config.json.

Reported after the Part 7 build: *"the app doesn't open, it's hanged"*, then *"it loads but it's a blank window"*. Three separate causes, all in startup code, two of them latent from the previous session's status-bar and render-performance work that had never been built until now.

| Symptom | Cause | Fix |
|---|---|---|
| No window for several seconds | `getSystemHardwareInfo()` ran `execSync('nvidia-smi')` (3 s timeout) and a PowerShell CIM fallback (4 s) at module load, before the window existed. `nvidia-smi` stalls while CUDA is loading a model - and the launcher had just started that load. | Detection is async (`detectHardwareInfo()`), runs after `createWindow()`, and never blocks; `system:get-info` awaits it. |
| System sluggish for ~40 s around launch | `run-strata-code.bat` started llama-server (26 GB load: disk + PCIe + GPU saturated) *before* Electron; `main.ts` started it again 1.2 s after window creation. | Launcher starts Electron first and no longer starts the coder server; the app starts it once, 3 s after the renderer's `did-finish-load`. |
| Blank window after the splash | React error #310. Fifteen `useEventCallback` hooks were declared **after** `if (!isReady) return <Splash/>`, so they were skipped on the first render and executed on the next. | Block moved above the early return, with a comment saying why it must stay there. |
| In-app coder auto-start never produced a server | The script was spawned with `stdio: 'ignore'`; llama-server logs to stdout and exited immediately on Windows without one. The launcher's visible console window is why *its* start worked. | Spawned via `cmd /c start "Llama Server - Port 8080" powershell ...` - its own console window, same as the launcher. |

Verified: window visible 1.6 s after launch, all four Electron processes responding, zero renderer console errors on the production bundle, coder server auto-started after the UI loaded.

---

## Part 9 — Architect that narrates instead of planning; a loading coder server is "resident" (applied 2026-09-10)

### What the user's transcript showed

Prompt: *"Help me design an architecture for a modular local desktop application"* in hybrid mode with the coder server just started.

1. The architect (configured as `local`, resolved to the coder model) answered **"Let me inspect the key existing files to understand the current architecture before designing a modular one."** - it has no tools, so that is the whole blueprint. The parser found no task list and synthesized the generic *"implement the requested change"* checklist.
2. The worker made ten inspection calls (reads, listings, searches) and stopped without writing anything. For a design request the deliverable is a document, and nothing had told it so.
3. The review correctly returned `VERDICT: REVISE` with concrete next steps. The revision round then ended **three seconds later** with "✅ Revision round complete": the worker answered in text, and the continuation nudges were suppressed because their de-duplication keys were still set from the first pass.
4. The transcript labelled the architect **"(local)"** - the configured id, not the model that answered.
5. Underneath all of it: llama-server had been started by the app and was still loading when the run began. The arbiter probed `/props`, got no answer, concluded nothing was resident, and let the architect turn load `qwen3.8:27b` (17 GB) through Ollama. The coder server then could not get onto the card, spilled ~10 GB into system RAM, and sat wedged for twelve minutes. **That is the freeze.**

### Fixes

| Problem | Change |
|---|---|
| Narrated blueprint | `parseBlueprint` accepts plain `-` bullets inside a Tasks section; when it still finds no tasks the engine **retries the architect once** with a firm "you have no tools, plan from the facts you have" message; the tier protocol says so up front. |
| Generic fallback | `synthesizePlan()` is request-aware: a design/plan/spec/document request yields *survey (≤3 calls) → write `docs/<slug>.md` with write_file → DONE*, with the file named so the checklist can hold the worker to it. The synthesized checklist is shown in the transcript. |
| Inspection-only worker | Worker rules and the system prompt now state that inspection is preparation, not the result, and that a document request is complete only when the file exists. |
| Dead revision round | Nudge keys/counters reset when the revision round starts; the directive says a text-only reply counts as no progress; the sign-off says **"Revision round ended without any tool calls"** when that happens instead of a green tick. |
| "(local)" label | Headers are built from the model that actually answered. |
| Loading server treated as absent | `probeLocalEngines` marks `llamaServer.loading` when the process exists but `/props` does not answer. The arbiter then **waits up to 90 s** for it instead of loading anything else, routes Ollama-bound turns to it once up, and the pre-flight guard evicts Ollama in the loading case too. A server still silent after 90 s produces a clear error naming `stop-server-8080.bat`. |

Recovery performed on the machine during this session: evicted `qwen3.8:27b` from Ollama (GPU fell from 21.7 GB to 2.4 GB, proving the coder never got on the card), the wedged server then exited by itself, and it was relaunched in a console window.

### Replay of the user's request after the fixes (coder server resident, both brains routed to it)

Same prompt, fixture workspace. Arbiter notice: *"Routed to the already-loaded Qwen3-Coder-30B-A3B-Instruct instead of qwen3.8:27b (needs ~18.4 GB, only 2.1 GB free)."* Ollama stayed empty for the whole run.

| Phase | Result |
|---|---|
| Blueprint | 5 structured tasks on the first attempt; task 1 = *"Create a comprehensive architecture design document — docs/architecture.md"*. No retry needed. |
| Worker | `list_files`, two reads, then `write_file docs/architecture.md` (98 lines) → task 1 closed; then implemented the remaining tasks, ran `npm run typecheck`, fixed the errors it reported (installed `@types/node`, corrected two edits), typecheck clean. |
| Continuation | one nudge for the open task; the worker accounted for it |
| Review | `VERDICT: APPROVE`, 6 changed files, 1 verification round |

The architect over-scoped a *design* request into implementation modules (config, services, logger). The protocol now says a design request is complete when the document is written and not to add unrequested implementation tasks. Arbiter notices are de-duplicated ignoring the GB figures, which had made the same decision print once per phase.

### Round 3 from the user's transcript (design request against the real workspace)

The engine mechanics held (structured 5-task plan, tasks auto-closed on writes, evidence review, budget stop), but three defects showed:

| Problem | Fix |
|---|---|
| The architect planned to **rewrite five existing project docs** and the worker overwrote them (`ARCHITECTURE.md`, `UI-REDESIGN-PLAN.md`, `PROJECT_OVERVIEW.md`, `PERFORMANCE_IMPLEMENTATION_PLAN.md`, setup guide). Restored from git. | Protocol: a document request yields ONE NEW file; never plan to overwrite files the user did not name. Engine: `write_file` refuses to replace an existing file of more than 30 lines that was not read in this run (new files and files read this run pass). |
| After all five tasks closed, the worker ran ~20 recursive directory listings until the 120K budget was gone. | Post-completion guard: once every edit/run task is closed, 4 more tool calls trigger a wrap-up instruction and 10 end the run with an engine summary. Inspection-command streaks (3+ `Get-ChildItem`/`cat`/… in a row) get a loop-guard note; verification of documents is a line count, not `cat`. |
| The blueprint was emitted twice (model repetition). | `dedupeRepeatedBlueprint` keeps the first copy before parsing. |

Both roles ran on Qwen3-Coder in that run: the task-mode toggle was General (worker = general model by design) and the coder server was resident, so the arbiter routed both roles to it. With the 30 GB card, the two-model split only exists when the coder server is down and both models live in Ollama (swapped per phase).

### Round 4 — advisory requests and a looping architect (applied 2026-09-10)

Transcript: *"Inspect the workspace files and suggest code improvements"*, coder server resident, 27 s end to end. Routing, arbiter, checklist and review all worked. Two defects:

- **Advisory requests were treated as edit jobs.** The architect turned "suggest improvements" into "update SUGGESTED_IMPROVEMENTS.md" and the worker replaced the first 24 lines of the user's real document with a generic list (restored from git). `isAdvisoryRequest()` now recognises suggest / review / audit / analyze / inspect / explain requests with no edit verb: they bypass the architect, the prompt carries an engine note asking for an answer in chat with file:line findings, and `edit_file` / `write_file` are refused for that run.
- **The architect looped.** Planning without tools, the coder wrote a fake `python` tool call and re-emitted the whole blueprint seven times. `callArchitectStreaming` now aborts the generation at the first repeated `## Goal` or the first fake tool call after the task list and keeps the first copy; planning/review calls are capped at 3,072 tokens.

Left untouched in the workspace, created by earlier agent runs tonight and not part of this work: `IMPLEMENTATION_PLAN.md`, `IMPROVEMENT_SUGGESTIONS.md`, `src/components/CodeEditorImproved.tsx`, `src/components/FileTreeImproved.tsx`, `src/utils/`.

### Round 5 — advisory runs that never answer (applied 2026-09-10)

Transcript: the same "inspect and suggest" prompt in the new advisory mode. The edit refusal held (nothing was modified), but the worker read and searched for 46 turns until the 120K budget was gone and never wrote its findings; the read-loop note at read #3 was ignored seven times over on one file.

| Fix | Detail |
|---|---|
| Inspection budget | After 10 tool calls in an advisory run (18 otherwise) with nothing written, the engine posts "write your answer now" and runs the next model turn **with tools disabled**, so the answer has to come. |
| Re-read cap | A fourth `read_file` of the same unchanged file is refused, not annotated. |
| Search hygiene | `search_codebase`, retrieval and the path suggester skip `*-live-session.md`, `*.log`, `*.bak*`, `backup-*/` and `agent-leftovers-*/`. The 439 KB session transcript in the workspace root had been matching every query. |
| Labels | Direct runs are titled by their kind (analysis / question / mechanical) and no longer claim an "architect directive". |

Replay on the fixture with the coder resident: direct mode, 10 inspection calls, budget tripped, tools-off turn produced six concrete file:line findings (the planted `average()` divisor bug first), 8 s total, zero edits.

Note for the user: the app's workspace is `D:\AntiGravity`, which contains the `local-code-studio` mirror, so every search sees two copies of the project. Opening `D:\AntiGravity\strata` as the workspace halves the noise.

---

## Part 10 — Coder server lifecycle and the Ollama runner mix-up (applied 2026-09-12)

Reported: *"sometimes the server launches after a minute or so, not very stable; Ctrl+C doesn't close it; it should close when the app closes."*

### What was actually happening

| Evidence | Meaning |
|---|---|
| `tasklist` showed `llama-server.exe` with 81 MB RSS, 91 min uptime, never answering | It was **Ollama's own runner** (`%LOCALAPPDATA%\Programs\Ollama\lib\ollama\llama-server.exe --port 52437`) serving `qwen3-vl:30b-a3b-instruct` (22 GB) for the photo project. The engine matched llama-server by image name, concluded "our coder is loading", refused to start a real one, and every turn waited 90 s for it. The coder only started once Ollama's runner exited - "after a minute or so". |
| Windows fault event 22:04, `0xc0000409` in `ucrtbase.dll` | A crash - of **Ollama's** runner, loading the 22 GB vision model beside the resident coder. Same root: two apps, one 30 GB card, 31 GB of system RAM to spill into. |
| Pre-flight guard + auto-start both called `releaseOllamaVram()` | Strata evicted the photo app's model at every start; that app reloaded it on next use beside the coder; repeat. The ping-pong is the instability. |
| Coder launched via `cmd /c start` into a console | The app had no handle on it: it outlived the app, Ctrl+C in that console did nothing useful, a relaunch could not tell it from Ollama's runner. |

### Changes

- **Identification by command line.** `findCoderServerPids()` matches `--port 8080` on the process command line (PowerShell CIM, ~170 ms, cached with the 10 s probe). Ollama's runners are excluded by construction.
- **The app owns the coder server.** `startCoderServer()` spawns the launch script as a child (`powershell -NonInteractive -File …`) with stdout/stderr in `%APPDATA%\StrataCode-v1\coder-server.log`, records the PID in `coder-server.pid`, and `before-quit` kills the process tree synchronously. A server found already running on the port (from the `.bat`, or a crashed previous instance) is adopted and stopped on quit too.
- **Foreign tenants are never evicted automatically.** `isOurModel()` compares Ollama's resident models with Strata's configured slots; anything else is `foreignOllama`. `releaseOllamaVram()` skips those unless called with `includeForeign` - which only the user-initiated **Free GPU** action does. When a foreign model leaves less than the coder needs (`coderServerNeedMiB` = GGUF size + 4 GB ≈ 28 GB), the status shows **coder blocked** and a run is refused with a clear message instead of a 90 s wait or a spill.
- **Status bar**: coder up / loading / blocked / offline with tooltips (log path, who holds the GPU), **Free GPU** when blocked, **stop** when up; Ollama segment marks "other app" tenants.
- **Arbiter wait is visible**: a notice every 15 s while a genuinely loading coder is awaited.

### Verified live

| Scenario | Result |
|---|---|
| Launch with `qwen3-vl:30b-a3b-instruct` resident (13 GB free, 28 GB needed) | Window up, no coder spawned, log: *"Not started: … (another app) holds the GPU"*. No hang. |
| GPU freed, relaunch | App spawned the coder as its child (pid file written, log receiving llama-server output), `/health` 503 "Loading model" then healthy at 64K context in ~45 s. Exactly one start marker in the log. |
| Close the window normally | Coder process gone **669 ms** after close, port released, VRAM back to 2.4 GB baseline, pid file removed, Electron fully exited. |

Not verified by clicking: the **Free GPU** and **stop** buttons themselves (their IPC handlers and the eviction/start path they call were exercised directly).

### Facts worth keeping in mind

- This machine has **31 GB of system RAM**. A VRAM spill has nowhere to go; the coder's 23 GB GGUF cannot even stay in the page cache beside a 22 GB Ollama model, so each coder start re-reads it from disk (~40 s).
- Strata Code (coder, ~28 GB) and Strata Photo (`qwen3-vl`, 22 GB) cannot both hold a model. Whichever app takes the GPU, the other reloads on next use. The cleanest way to make that automatic is to serve the coder through Ollama as well (`ollama pull` of a Qwen3-Coder GGUF, ~19 GB), so one runtime swaps models on demand; the cost is the 64K-context / 237 tok/s tuning of the dedicated server.

---

## Part 11 — Tester package (applied 2026-09-12)

`installer\package.ps1` builds `release\Strata-Code-Windows-x64.zip` (737 MB): the Electron-packaged app (`@electron/packager`, no `node_modules` - `main.js` is fully bundled), the llama.cpp runtime (`llama-server.exe` + 26 DLLs incl. CUDA 12 cuBLAS, 1.1 GB raw), an empty `models\`, `Install.bat`/`Install.ps1`, `README.md`, `LICENSES\`. Models are downloaded by the installer: GitHub caps release assets at 2 GB and the two models total 43 GB.

### Making the app relocatable (`electron/paths.ts`)

Six machine-specific paths were hard-coded (`C:\AI_dev\llama.cpp`, `C:\AI_dev\models\qwen3-coder` ×3, `D:\AntiGravity` ×2). All now resolve env override → `<install root>\runtime|models` → the developer fallbacks, so `npm start` on the workstation is unchanged. The last-opened workspace is persisted in userData; the renderer no longer assumes a folder exists. The coder is launched with `-Model <gguf> -Ctx <n>` from `runtime\coder-config.json`, which the installer writes according to VRAM (≥ 28 GB → Q6_K/64K; 22–28 GB → Q4_K_M/32K; less → Q4_K_M/16K with a warning).

### Installer (`Install.ps1`)

Console, idempotent, resumable: system check (GPU/driver/RAM/disk) → Ollama via winget or `OllamaSetup.exe /silent` → `ollama pull qwen3.8:27b` → coder GGUF from `unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF` with `curl -C -` and size verification (the Q6_K file is byte-identical to the workstation's) → `coder-config.json` → `Unblock-File` → shortcuts → launch. `-DryRun` checks everything and downloads nothing.

### Verified

| Check | Result |
|---|---|
| Zip extracted to `D:\StrataTest`, `Install.ps1 -DryRun` | Correct GPU/VRAM/RAM/disk, Ollama found, both model URLs reachable, would write Q6_K/65536 |
| Packaged app launched from the test folder (models junctioned to the existing GGUF) | Window in ~2 s, no renderer errors, coder spawned from `D:\StrataTest\…\runtime\llama.cpp\llama-server.exe` with the test folder's model path |
| Completion through the bundled runtime | `"bundled runtime ok"` at 64K context |
| Close window | Coder killed with the app, VRAM released |
| Defect found and fixed | `coder-config.json` written by PowerShell 5.1 carries a UTF-8 BOM; `JSON.parse` rejected it and the installer's context size was silently ignored. BOM is now stripped on read. |

Not verified: a real end-to-end install on a machine without Ollama or the models (no such machine available); the download and winget paths were exercised only by URL/HEAD checks.

### Addendum — Tester License Agreement (2026-09-12)

`EULA.md` (repo root, shipped in the package root and inside `resources\app`) is enforced in two places: `Install.ps1` step 0 prints it and requires typing `I AGREE` (exit 2 otherwise; `-AcceptAgreement` for automation), recording `%APPDATA%\StrataCode-v1\agreement.json` keyed to a SHA-256 of the text; the app shows `AgreementModal` on first launch when no matching record exists (scroll-to-end → checkbox → Accept; Decline quits) and `agent:start` is refused in the main process until accepted.

Verified: installer decline/accept/re-run against a throwaway AppData (correct exit codes, record written with the same hash the app computes, prompt skipped on re-run); in the app, the dialog appeared on a fresh launch and `agent:start` returned `started:false` before acceptance. The accept path was exercised by the user clicking Accept in the live app (record `acceptedIn: "app"`); during the same minutes the user also used **Free GPU** (evicted the photo app's vision model, coder started) and closed the app (coder killed) - the first real-world exercise of both. The scripted click-through was disturbed by that concurrent use and was not completed.

### Addendum — free public release with voluntary donations (2026-09-12)

- `EULA.md` v1.1: free of charge for any lawful use; may share the unmodified official download; no selling or modified redistribution; new section 7 **Donations** (voluntary, a gift not a purchase, non-refundable except by law, processed by third-party platforms, not tax-deductible); "pre-release / tester" labelling removed at the user's request while the defects and no-warranty language stays. Because acceptance is keyed to the text hash, the new version was shown again on next launch - verified.
- `support.json` (repo root) holds `donateUrl`, `projectUrl`, `issuesUrl`, `donateLabel`; `src/support.ts` validates them (https only). About dialog gets a **Support development** button plus "Project page" / "Report a problem" links and a one-line "free, donations voluntary" note; the status bar gets a small **donate** link. All hidden while the URL is empty. `.github/FUNDING.yml` template for GitHub's Sponsor button.
- Verified with test URLs over CDP: both controls render with the configured label/link; clicking calls the real `shell:open-external` handler (the preload bridge is frozen, so the click could not be intercepted - it opened the test URL in the browser). Shipped build has empty URLs → no buttons until `support.json` is filled and the app rebuilt.
- RELEASE.md: public repository required for public downloads; platform comparison (Ko-fi 0 %, GitHub Sponsors 0 % with approval, Buy Me a Coffee 5 %, PayPal.me); tax note.

### Addendum — donations removed (2026-09-15)

At the user's request Strata Code is simply free: no donate button (About, status bar, Help menu), no `support.json` donate fields, no `.github/FUNDING.yml`, EULA v1.2 without the Donations section (renumbered 7–13), README/RELEASE wording changed to "free to use and share". About keeps the project-page and report-a-problem links. Package rebuilt and the v1.0.0 release asset and notes replaced on GitHub.
