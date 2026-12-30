# AI model price & benchmark tracker

A single zero-dependency Node script that snapshots **current AI model prices** together with **reliable independent benchmark scores**, and writes two CSV spreadsheets that open directly in Excel, Google Sheets or Numbers:

| File | What it is |
| --- | --- |
| `ai-model-prices.csv` | One row per priced model: USD prices per 1M tokens, context, capabilities, benchmark scores and a value ratio. |
| `ai-model-shortlist.csv` | For 15 use cases: the cheapest models that are still within 10% of the best score ("good enough"), reduced to the Pareto frontier. |

No API keys, no `npm install`, no dependencies — just Node.js 18+ (uses the built-in `fetch`).

## Run

```bash
node scrape-ai-prices.mjs     # or: npm start
```

It fetches one URL and rewrites both CSVs in the current directory. Run it again (e.g. daily via cron or Task Scheduler) to refresh prices.

## Where the data comes from

- **Prices, context, capabilities** — [OpenRouter's public models API](https://openrouter.ai/api/v1/models), the live feed behind openrouter.ai/models (~490 models, 60+ providers). Every model reports list prices in USD per token, which the script converts to USD per 1M tokens.
- **General and domain benchmarks** — [Artificial Analysis](https://artificialanalysis.ai) indices (0–100), embedded in the same feed: Intelligence, Coding Agent, Healthcare, Legal, Finance, Engineering, Economics, Strategy & Ops, Cyber, Multilingual.
- **Design / front-end benchmark** — Design Arena Elo ratings (Design Arena is now [intelligence.ai](https://intelligence.ai)) for the website, dataviz and gamedev categories, also embedded in the same feed.

Because prices and benchmarks arrive in the same request, the snapshot is internally consistent — no fuzzy name-matching between separate scrapers.

## What the script does

1. Fetches the feed (one retry on network error).
2. Skips models without a usable token price: variable-price routers (`-1`, e.g. `openrouter/auto`) and the handful of per-request-priced media models.
3. Flattens each remaining model into one row; missing values are left blank.
4. Ranks each use case (see `USE_CASES` in the script):
   - only **standard** models are eligible — `:batch`, `:free`, `:tee` and `~` alias variants are excluded because their terms (latency, rate limits, privacy, moving target) differ;
   - use-case filters apply (e.g. tools required for coding agents, ≥200k context for long documents, image input for vision);
   - the best score is found and models scoring at least **90% of it** (`GOOD_ENOUGH = 0.9`) count as "good enough";
   - among those, only the **Pareto frontier** is kept: walking from cheapest to priciest, a model survives only if it beats the score of every cheaper one, so no listed model is dominated on both price and quality.
5. Writes both CSVs (UTF-8 with BOM and CRLF line endings, so Excel opens them cleanly) and prints a one-line-per-use-case summary.

## Columns — `ai-model-prices.csv`

**Identity and freshness**

| Column | Meaning |
| --- | --- |
| `snapshot_date` | UTC date the snapshot was taken. |
| `model_id` | OpenRouter model slug — use this exact string in API calls. |
| `model_name`, `provider` | Human-readable name and provider. |
| `variant` | `standard`, `batch` (async batch API, usually cheaper), `free` (rate-limited free tier), `tee` (confidential computing), `alias` (`~` slug that floats to the latest version). |
| `open_weights` | `yes` / `no`. |
| `released`, `knowledge_cutoff`, `expires` | Release date, training-data cutoff and retirement date, where published. |

**Limits and capabilities**

| Column | Meaning |
| --- | --- |
| `context_tokens`, `max_output_tokens` | Context window and maximum completion size. |
| `input_modalities`, `output_modalities` | Accepted / produced content types, e.g. `text, image, file`. |
| `supports_tools`, `supports_reasoning` | Function calling / reasoning mode. |

**Prices** (USD per 1M tokens, standard pay-as-you-go list prices)

| Column | Meaning |
| --- | --- |
| `input_usd_per_1m`, `output_usd_per_1m` | Headline prompt and completion prices (`0` = free). |
| `cache_read_usd_per_1m` | Price for cached prompt tokens (blank if not offered). |
| `blended_usd_per_1m` | Reference price for a 3:1 input:output token mix: `(3 × input + output) / 4`. Used for every comparison in the shortlist. |
| `long_context_pricing` | Surcharge tiers for very long prompts, e.g. `>272k tokens: $16 in / $60 out per 1M`. |

**Benchmarks** (higher is better; blank = the model is not scored there)

| Column | Meaning |
| --- | --- |
| `aa_intelligence`, `aa_coding_agent`, `aa_healthcare`, `aa_legal`, `aa_finance`, `aa_engineering`, `aa_economics`, `aa_strategy`, `aa_cyber`, `aa_multilingual` | Artificial Analysis indices, 0–100. |
| `da_website_elo`, `da_dataviz_elo`, `da_gamedev_elo` | Design Arena Elo ratings from head-to-head arena tasks. |
| `intelligence_per_usd` | `aa_intelligence / blended_usd_per_1m` — rough capability per dollar. Blank if a score or a positive price is missing. |

## Columns — `ai-model-shortlist.csv`

| Column | Meaning |
| --- | --- |
| `use_case`, `benchmark` | The use case and the single benchmark used to rank it. |
| `pick` | `cheapest good enough`, `balanced`, or `best quality` (or `best quality (also cheapest)`). |
| `model_id`, `model_name`, `provider` | The model. |
| `score` | Its score on that benchmark. |
| `score_vs_best_pct` | Score as a percentage of the best score in that use case (e.g. `95.0`). |
| `blended_usd_per_1m`, `input_usd_per_1m`, `output_usd_per_1m` | Prices. |
| `price_vs_cheapest_pick` | How many times pricier than the cheapest good-enough pick (`1` = cheapest). |
| `score_per_usd` | `score / blended_usd_per_1m` — in benchmark points (or Elo) per USD per 1M tokens, so only comparable within one use case. |
| `context_tokens`, `supports_tools`, `open_weights` | Quick capability checks. |

**Reading the shortlist:** rows for a use case are ordered cheapest → most capable. Start from `cheapest good enough` (within 10% of the top score); each extra dollar buys more benchmark score up to `best quality`. Use the full catalogue when you want to look beyond the 10% band or need a specific capability.

## Caveats worth reading before deciding

- **List prices only.** Enterprise discounts, provisioned throughput, regional pricing and credits are not included.
- **The blend is a reference, not a bill.** Compute `input price × your input tokens + output price × your output tokens`; reasoning models bill thinking tokens as output.
- **Long prompts can cost more** on some models — check `long_context_pricing` before sending large documents.
- **Blank benchmark cells mean "not scored here", not "bad model".** A model absent from a shortlist can still be the best fit for your specific task — validate finalists on your own evaluations.
- **The same model is often cheaper in another variant** (`:batch` ~50% off but asynchronous, `:free` rate-limited, `:tee` pricier, `~alias` auto-updating). All variants stay in `ai-model-prices.csv` with their own prices so you can see the trade-off.
- **Snapshot, not a live feed.** `snapshot_date` tells you when it was generated; re-run to refresh.
- **Free models** (`blended_usd_per_1m = 0`) usually have rate limits and data-use terms; check the provider before depending on them.

## Customising

Every knob is a constant at the top of `scrape-ai-prices.mjs`:

- `USE_CASES` — add, remove or re-rank use cases. Usable score columns: `aa_intelligence`, `aa_coding_agent`, `aa_healthcare`, `aa_legal`, `aa_finance`, `aa_engineering`, `aa_economics`, `aa_strategy`, `aa_cyber`, `aa_multilingual`, `da_website_elo`, `da_dataviz_elo`, `da_gamedev_elo`.
- `GOOD_ENOUGH` — quality floor as a fraction of the best score (default `0.9` = within 10%).
- `MAX_PICKS_PER_USE_CASE` — cap on shortlist rows per use case (default `6`).
- `BLEND_INPUT_SHARE` — input share of the blended price (default `0.75`, i.e. 3:1).

To refresh automatically, run `node scrape-ai-prices.mjs` on a schedule (cron example: `0 7 * * * cd /path/to/project && node scrape-ai-prices.mjs`).

## Requires

Node.js 18 or newer. No npm dependencies.
