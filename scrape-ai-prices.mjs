#!/usr/bin/env node
/**
 * scrape-ai-prices.mjs
 *
 * Free, zero-dependency snapshot of current AI model prices and benchmark scores,
 * written to CSV so it opens directly in Excel, Google Sheets or Numbers.
 *
 * Data source: OpenRouter's public models API (no key required).
 *   https://openrouter.ai/api/v1/models
 * Besides per-token list prices it embeds independent benchmark scores from
 * Artificial Analysis (0-100 indices) and Design Arena, now intelligence.ai (Elo ratings).
 *
 * Outputs (written to the current directory):
 *   ai-model-prices.csv      every priced model: prices, capabilities, benchmarks
 *   ai-model-shortlist.csv   cost-efficient picks per use case (Pareto frontier)
 *
 * Usage: node scrape-ai-prices.mjs
 */

import { writeFile } from 'node:fs/promises';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const SOURCE_URL = 'https://openrouter.ai/api/v1/models';
const PRICES_FILE = 'ai-model-prices.csv';
const SHORTLIST_FILE = 'ai-model-shortlist.csv';

// Blended price = 75% input + 25% output, i.e. a 3:1 input:output token mix
// (the convention Artificial Analysis uses). Only a reference number.
const BLEND_INPUT_SHARE = 0.75;

// A model is "good enough" for a use case when its score is within 10% of the
// best score available for that use case. The shortlist then keeps only models
// where no cheaper model scores at least as high (the Pareto frontier).
const GOOD_ENOUGH = 0.9;
const MAX_PICKS_PER_USE_CASE = 6;

// Each use case maps to one benchmark score. `where` optionally limits who is
// eligible (e.g. only models that can call tools).
const USE_CASES = [
  { name: 'General reasoning & chat', score: 'aa_intelligence', benchmark: 'Artificial Analysis Intelligence Index' },
  { name: 'Coding agents (tool use)', score: 'aa_coding_agent', benchmark: 'Artificial Analysis Coding Agent Index', where: (r) => r.supports_tools === 'yes' },
  { name: 'Websites & front-end apps', score: 'da_website_elo', benchmark: 'Design Arena Elo (website)' },
  { name: 'Data visualisation & dashboards', score: 'da_dataviz_elo', benchmark: 'Design Arena Elo (dataviz)' },
  { name: 'Game development', score: 'da_gamedev_elo', benchmark: 'Design Arena Elo (gamedev)' },
  { name: 'Long documents (200k+ context)', score: 'aa_intelligence', benchmark: 'Artificial Analysis Intelligence Index', where: (r) => r.context_tokens >= 200_000 },
  { name: 'Image understanding (vision)', score: 'aa_intelligence', benchmark: 'Artificial Analysis Intelligence Index', where: (r) => r.input_modalities.includes('image') },
  { name: 'Healthcare & medicine', score: 'aa_healthcare', benchmark: 'Artificial Analysis Healthcare Index' },
  { name: 'Legal', score: 'aa_legal', benchmark: 'Artificial Analysis Legal Index' },
  { name: 'Finance & accounting', score: 'aa_finance', benchmark: 'Artificial Analysis Finance Index' },
  { name: 'Engineering', score: 'aa_engineering', benchmark: 'Artificial Analysis Engineering Index' },
  { name: 'Economics', score: 'aa_economics', benchmark: 'Artificial Analysis Economics Index' },
  { name: 'Strategy & operations', score: 'aa_strategy', benchmark: 'Artificial Analysis Strategy Index' },
  { name: 'Cybersecurity', score: 'aa_cyber', benchmark: 'Artificial Analysis Cyber Index' },
  { name: 'Multilingual', score: 'aa_multilingual', benchmark: 'Artificial Analysis Multilingual Index' },
];

const PRICE_COLUMNS = [
  'snapshot_date', 'model_id', 'model_name', 'provider', 'variant', 'open_weights',
  'context_tokens', 'max_output_tokens', 'input_modalities', 'output_modalities',
  'supports_tools', 'supports_reasoning',
  'input_usd_per_1m', 'output_usd_per_1m', 'cache_read_usd_per_1m', 'blended_usd_per_1m',
  'long_context_pricing', 'intelligence_per_usd',
  'aa_intelligence', 'aa_coding_agent', 'aa_healthcare', 'aa_legal', 'aa_finance',
  'aa_engineering', 'aa_economics', 'aa_strategy', 'aa_cyber', 'aa_multilingual',
  'da_website_elo', 'da_dataviz_elo', 'da_gamedev_elo',
  'knowledge_cutoff', 'released', 'expires',
];

const PICK_COLUMNS = [
  'snapshot_date', 'use_case', 'benchmark', 'pick', 'model_id', 'model_name', 'provider',
  'score', 'score_vs_best_pct', 'blended_usd_per_1m', 'input_usd_per_1m', 'output_usd_per_1m',
  'price_vs_cheapest_pick', 'score_per_usd', 'context_tokens', 'supports_tools', 'open_weights',
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const round = (value, digits = 5) => Number(value.toFixed(digits));
const per1m = (pricePerToken) => Number(pricePerToken) * 1e6;
const numberOrBlank = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : '');
const money = (usd) => `$${usd.toFixed(4).replace(/\.?0+$/, '')}`;

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

async function fetchModels() {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(SOURCE_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json?.data)) throw new Error('unexpected response shape');
      return json.data;
    } catch (err) {
      if (attempt >= 2) throw new Error(`Could not fetch ${SOURCE_URL}: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
}

// ---------------------------------------------------------------------------
// One API model -> one flat spreadsheet row (or a skip reason)
// ---------------------------------------------------------------------------

function toRow(model, snapshotDate) {
  const pricing = model.pricing ?? {};
  const inputTokens = Number(pricing.prompt);
  const outputTokens = Number(pricing.completion);

  // -1 means "variable" pricing (routers such as openrouter/auto): no usable list price.
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) {
    return 'variable';
  }
  // Billed per request instead of per token (e.g. music generation): not comparable.
  if (Number(pricing.request) > 0 && inputTokens === 0 && outputTokens === 0) {
    return 'per-request';
  }

  const inputUsd = round(per1m(inputTokens));
  const outputUsd = round(per1m(outputTokens));
  const blendedUsd = round(per1m(inputTokens * BLEND_INPUT_SHARE + outputTokens * (1 - BLEND_INPUT_SHARE)));
  const cacheReadTokens = Number(pricing.input_cache_read);

  // Surcharges for very long prompts, e.g. ">272k tokens: $0.08 in / $0.30 out per 1M".
  const longContextPricing = (pricing.overrides ?? [])
    .map((o) => {
      const from = Number(o.min_prompt_tokens);
      const label = from >= 1000 ? `${round(from / 1000, 0)}k` : String(from);
      return `>${label} tokens: ${money(per1m(o.prompt))} in / ${money(per1m(o.completion))} out per 1M`;
    })
    .join(' | ');

  // "author/model:batch" -> variant "batch"; "~author/model" -> floating alias.
  const suffix = model.id.split(':')[1];
  const variant = model.id.startsWith('~') ? 'alias' : (suffix ?? 'standard');
  const author = model.id.split('/')[0];

  const aa = model.benchmarks?.artificial_analysis ?? {};
  const arena = model.benchmarks?.design_arena ?? [];
  const elo = (category) => numberOrBlank(arena.find((entry) => entry.category === category)?.elo);
  const intelligence = numberOrBlank(aa.intelligence_index);

  return {
    snapshot_date: snapshotDate,
    model_id: model.id,
    model_name: model.name,
    provider: model.name.includes(': ') ? model.name.split(': ')[0] : author,
    variant,
    open_weights: model.is_open_weight ? 'yes' : 'no',
    context_tokens: model.context_length ?? '',
    max_output_tokens: model.top_provider?.max_completion_tokens ?? '',
    input_modalities: (model.architecture?.input_modalities ?? []).join(', '),
    output_modalities: (model.architecture?.output_modalities ?? []).join(', '),
    supports_tools: (model.supported_parameters ?? []).includes('tools') ? 'yes' : 'no',
    supports_reasoning: (model.supported_parameters ?? []).includes('reasoning') ? 'yes' : 'no',
    input_usd_per_1m: inputUsd,
    output_usd_per_1m: outputUsd,
    cache_read_usd_per_1m: Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? round(per1m(cacheReadTokens)) : '',
    blended_usd_per_1m: blendedUsd,
    long_context_pricing: longContextPricing,
    intelligence_per_usd: intelligence !== '' && blendedUsd > 0 ? round(intelligence / blendedUsd, 2) : '',
    aa_intelligence: intelligence,
    aa_coding_agent: numberOrBlank(aa.coding_agent_index),
    aa_healthcare: numberOrBlank(aa.healthcare_and_medical_index),
    aa_legal: numberOrBlank(aa.legal_index),
    aa_finance: numberOrBlank(aa.finance_and_accounting_index),
    aa_engineering: numberOrBlank(aa.engineering_index),
    aa_economics: numberOrBlank(aa.economics_index),
    aa_strategy: numberOrBlank(aa.strategy_and_ops_index),
    aa_cyber: numberOrBlank(aa.cyber_index),
    aa_multilingual: numberOrBlank(aa.multilingual_index),
    da_website_elo: elo('website'),
    da_dataviz_elo: elo('dataviz'),
    da_gamedev_elo: elo('gamedev'),
    knowledge_cutoff: model.knowledge_cutoff ?? '',
    released: model.created ? new Date(model.created * 1000).toISOString().slice(0, 10) : '',
    expires: model.expiration_date ?? '',
  };
}

// ---------------------------------------------------------------------------
// Shortlist: for each use case, the cheapest "good enough" options
// ---------------------------------------------------------------------------

function thin(list, max) {
  if (list.length <= max) return list;
  const keep = new Set([0, list.length - 1]);
  for (let i = 1; i < max - 1; i++) {
    keep.add(Math.round((i * (list.length - 1)) / (max - 1)));
  }
  return list.filter((_, index) => keep.has(index));
}

function buildShortlist(rows) {
  const picks = [];

  for (const useCase of USE_CASES) {
    // Only regular models: :batch, :free, :tee and alias variants have different
    // terms (latency, rate limits, hardware) so comparing them on price is unfair.
    const candidates = rows.filter((r) =>
      r.variant === 'standard' &&
      typeof r[useCase.score] === 'number' &&
      r[useCase.score] > 0 &&
      (!useCase.where || useCase.where(r)));

    if (candidates.length === 0) continue;

    const best = Math.max(...candidates.map((r) => r[useCase.score]));
    const goodEnough = candidates
      .filter((r) => r[useCase.score] >= best * GOOD_ENOUGH)
      .sort((a, b) => a.blended_usd_per_1m - b.blended_usd_per_1m || b[useCase.score] - a[useCase.score]);

    // Pareto frontier: walking cheapest -> most expensive, keep a model only if
    // it beats the score of every cheaper model kept so far.
    const frontier = [];
    for (const row of goodEnough) {
      if (frontier.length === 0 || row[useCase.score] > frontier.at(-1)[useCase.score]) frontier.push(row);
    }

    const cheapest = frontier[0].blended_usd_per_1m;
    for (const row of thin(frontier, MAX_PICKS_PER_USE_CASE)) {
      const price = row.blended_usd_per_1m;
      const isLeader = row[useCase.score] === best;
      const isCheapest = row === frontier[0];
      picks.push({
        snapshot_date: row.snapshot_date,
        use_case: useCase.name,
        benchmark: useCase.benchmark,
        pick: isLeader && isCheapest ? 'best quality (also cheapest)' : isLeader ? 'best quality' : isCheapest ? 'cheapest good enough' : 'balanced',
        model_id: row.model_id,
        model_name: row.model_name,
        provider: row.provider,
        score: row[useCase.score],
        score_vs_best_pct: round((row[useCase.score] / best) * 100, 1),
        blended_usd_per_1m: price,
        input_usd_per_1m: row.input_usd_per_1m,
        output_usd_per_1m: row.output_usd_per_1m,
        price_vs_cheapest_pick: cheapest > 0 ? round(price / cheapest, 2) : '',
        score_per_usd: price > 0 ? round(row[useCase.score] / price, 2) : '',
        context_tokens: row.context_tokens,
        supports_tools: row.supports_tools,
        open_weights: row.open_weights,
      });
    }
  }
  return picks;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

function toCsv(columns, rows) {
  const escape = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.join(','), ...rows.map((row) => columns.map((column) => escape(row[column])).join(','))];
  return `\uFEFF${lines.join('\r\n')}\r\n`; // BOM so Excel reads UTF-8 correctly
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const snapshotDate = new Date().toISOString().slice(0, 10);
  const models = await fetchModels();

  const rows = [];
  const skipped = { variable: 0, 'per-request': 0 };
  for (const model of models) {
    const result = toRow(model, snapshotDate);
    if (typeof result === 'string') skipped[result] += 1;
    else rows.push(result);
  }
  if (rows.length === 0) throw new Error('No usable models in the API response.');

  // Best benchmarked models first, then cheapest.
  const intelligenceOf = (row) => (typeof row.aa_intelligence === 'number' ? row.aa_intelligence : -Infinity);
  rows.sort((a, b) => intelligenceOf(b) - intelligenceOf(a) || a.blended_usd_per_1m - b.blended_usd_per_1m || a.model_id.localeCompare(b.model_id));

  const picks = buildShortlist(rows);

  await writeFile(PRICES_FILE, toCsv(PRICE_COLUMNS, rows));
  await writeFile(SHORTLIST_FILE, toCsv(PICK_COLUMNS, picks));

  console.log(`Source: ${SOURCE_URL}`);
  console.log(`${models.length} models listed | ${rows.length} included | ${skipped.variable} skipped (variable -1 pricing) | ${skipped['per-request']} skipped (per-request pricing)`);
  console.log(`Wrote ${PRICES_FILE} (${rows.length} rows, ${PRICE_COLUMNS.length} columns)`);
  console.log(`Wrote ${SHORTLIST_FILE} (${picks.length} picks, ${USE_CASES.length} use cases)`);
  console.log('Prices are USD per 1M tokens. Column definitions and method: README.md\n');

  const byUseCase = new Map(USE_CASES.map((useCase) => [useCase.name, []]));
  for (const pick of picks) byUseCase.get(pick.use_case).push(pick);

  const clip = (text, width) => (text.length <= width ? text.padEnd(width) : `${text.slice(0, width - 1)}…`);
  const shortName = (name) => name.replace(/^[^:]+: /, '');
  const describe = (pick) => `${shortName(pick.model_name)} (${pick.score}, ${money(pick.blended_usd_per_1m)}/1M)`;

  console.log(`${clip('Use case', 34)} ${clip('Best quality', 36)} Cheapest good enough`);
  for (const useCase of USE_CASES) {
    const list = byUseCase.get(useCase.name);
    if (list.length === 0) {
      console.log(`${clip(useCase.name, 34)} no benchmarked models in the feed yet`);
      continue;
    }
    // Picks are ordered cheapest first, so list[0] is the cheapest "good enough" option.
    const best = list.find((pick) => pick.pick.startsWith('best quality'));
    const cheapest = list[0];
    const cheapestText = cheapest === best ? '(same model)' : describe(cheapest);
    console.log(`${clip(useCase.name, 34)} ${clip(describe(best), 36)} ${cheapestText}`);
  }
}

main().catch((err) => {
  console.error(`Failed: ${err.message}`);
  process.exitCode = 1;
});
