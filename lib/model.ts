// The token launch radar's model: one sealed snapshot in, one ranked board out, every term fitted.
//
// The board ranks every pre-token protocol the snapshot carries (the watchlist is the floor, never the
// ceiling). Implied value is the snapshot's own record read two ways and multiplied:
//
//   multiple  = exp(fitted log(cap/tvl))   — fitted on the 129 token-bearing protocols' own record:
//              ln TVL, 7-day growth, age, chain count and a ridge-shrunken category effect, each term
//              kept only when it lowers the held-out miss in BOTH a leave-one-out test and a
//              walk-forward test ordered by listing date.
//   odds      = the chance a protocol like this one records a token, fitted by ridge logistic on the
//              whole cohort of 758, tested by Brier score under the same two held-out rules.
//   implied   = tvl x multiple x odds, with P25-P75 from 200 seeded bootstrap refits.
//
// Nothing is hardcoded per protocol: the same function scores every row, and the page recomputes the
// farm verdicts from the snapshot's figures when a reader moves the deposit, drop share or horizon.
// The program runs twice and must write the same bytes: the bootstrap is seeded, never Date.now().

import { ridgeFit, ridgePredict, logisticFit, logisticPredict, brier, rng, type FitRow, type OddsRow } from './fit.ts';

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'radar-x1';

/** The farm-economics scenario the board is priced under; the page can re-run it with other values. */
export const SCENARIO = { deposit: 10_000, drop_share: 0.07, weeks: 12, tbill_apy: 0.04, wage_per_hour: 25 };

/** Gas and bridge cost per chain, whole dollars, the plan's cost lines are priced from. */
const CHAIN_FEE: Record<string, number> = {
  Ethereum: 14, Solana: 1, Arbitrum: 1, Base: 1, Optimism: 1, Polygon: 1, BSC: 1, Avalanche: 2,
  Sui: 1, Aptos: 1, Hyperliquid: 2, TON: 1, Tron: 3, Stellar: 1, Algorand: 1, Cardano: 2, Sei: 1,
  Berachain: 2, Monad: 2, Plasma: 1, Sonic: 1, Mantle: 1, Linea: 1, Scroll: 1, zkSync: 2, Celo: 1,
};
const DEFAULT_FEE = 3;
const WEEKLY_TOUCH_FEE = 2;

export function chainFee(chains: string[]): number {
  return Math.min(...chains.map((c) => CHAIN_FEE[c] ?? DEFAULT_FEE), 14);
}

const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Categories that are a wrapped, staked or bridged product of something that already trades. */
const PRODUCT_CATS = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
const PRODUCT_WORDS = /\b(wrapped|staked|staking)\b/i;

/** Rankable: pre-token, not an exchange, not a versioned pool or a wrapped/staked/bridged product. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !PRODUCT_CATS.has(p.category ?? '') && !VERSIONED.test(p.name) && !PRODUCT_WORDS.test(p.name)
    && !EXCHANGES.some((e) => p.name.startsWith(e + ' '));
}

/** Which house rule put a protocol outside the ranked board, for the ledger strip. */
export function outReason(p: SnapshotProtocol): string {
  if (!isPreToken(p)) return 'token trades';
  if (p.category === 'Bridge' || p.category === 'Canonical Bridge') return 'out: bridge product';
  if (p.category === 'Liquid Staking' || p.category === 'Liquid Restaking' || p.category === 'Restaked BTC') return 'out: liquid staking product';
  if (p.category === 'CEX' || EXCHANGES.some((e) => p.name.startsWith(e + ' '))) return 'out: exchange';
  if (VERSIONED.test(p.name) || PRODUCT_WORDS.test(p.name)) return 'out: versioned or wrapped';
  return 'out: house list rule';
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

const clampG = (g: number | null): number => Math.min(120, Math.max(-60, g ?? 0));
const lnSafe = (n: number): number => Math.log(Math.max(n, 1e-9));

// ---------------------------------------------------------------- the fitted terms

/** One term of the value model: its name, its feature transform, whether it is the category block. */
interface ValueTerm {
  name: string;
  feature: (p: SnapshotProtocol, age: number) => number;
  group?: boolean;
}

const AGE_FALLBACK = 365;
const VALUE_TERMS: ValueTerm[] = [
  { name: 'flat median multiple' },
  { name: 'size curve, ln TVL', feature: (p) => lnSafe(p.tvl_usd) },
  { name: '7-day TVL growth', feature: (p) => clampG(p.change_7d) / 100 },
  { name: 'age, ln years listed', feature: (_p, age) => lnSafe((age ?? AGE_FALLBACK) / 365) },
  { name: 'chain count, ln', feature: (p) => lnSafe(p.chains.length) },
  { name: 'category effect', group: true, feature: () => 0 },
];

/** A term set held in one fit: which VALUE_TERMS indexes are active, and the fitted coefficients. */
interface ValueFit { active: number[]; fit: ReturnType<typeof ridgeFit> | null; median: number }

/** The flat-median baseline fit: no terms, the median multiple of the training set. */
function medianOf(rows: FitRow[]): number { const ys = rows.map((r) => r.y).sort((a, b) => a - b); return Math.exp(ys[Math.floor(ys.length / 2)]!); }

function valuePredict(f: ValueFit, p: SnapshotProtocol, age: number, group: number): number {
  if (f.fit === null) return f.median;
  const row: FitRow = { x: f.active.filter((i) => !VALUE_TERMS[i]!.group).map((i) => VALUE_TERMS[i]!.feature!(p, age)), group, y: 0 };
  return Math.exp(ridgePredict(f.fit, row));
}

/** Mean absolute log error, printed as a multiplicative miss: exp(mean |err|). */
function missLog(rows: { p: SnapshotProtocol; age: number; group: number }[], truth: number[], predict: (i: number) => number): number {
  let s = 0;
  for (let i = 0; i < rows.length; i++) s += Math.abs(Math.log(predict(i)) - truth[i]!);
  return Math.exp(s / rows.length);
}

/**
 * Held-out term selection: leave-one-out and a 5-fold walk-forward ordered by listing date. A term is
 * kept only when BOTH tests improve, so a term that only helps in sample never reaches the board.
 */
function fitValue(train: { p: SnapshotProtocol; age: number; group: number }[], truth: number[], groups: number, catNames: string[]): { fit: ValueFit; evidence: ValueEvidence } {
  const rowsFor = (active: number[]): FitRow[] =>
    train.map((t, i) => ({
      x: active.filter((j) => !VALUE_TERMS[j]!.group).map((j) => VALUE_TERMS[j]!.feature!(t.p, t.age)),
      group: VALUE_TERMS.some((_, j) => active.includes(j) && VALUE_TERMS[j]!.group) ? t.group : -1,
      y: truth[i]!,
    }));

  // Walk-forward folds: order by listed_at (unknown last), 5 expanding windows.
  const order = train.map((t, i) => ({ i, at: t.p.listed_at ?? '9999-99-99' })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.i - b.i)).map((o) => o.i);
  const folds = 5;

  function scores(active: number[]): { loo: number; wf: number } {
    // leave-one-out
    let s = 0;
    for (let i = 0; i < train.length; i++) {
      const idx = train.map((_, j) => j).filter((j) => j !== i);
      const rows = idx.map((j) => rowsFor(active)[j]!);
      const f: ValueFit = active.length === 0
        ? { active, fit: null, median: medianOf(rows) }
        : { active, fit: ridgeFit(rows, 16, 64, groups), median: 1 };
      const r = rowsFor(active)[i]!;
      s += Math.abs(Math.log(f.fit === null ? f.median : Math.exp(ridgePredict(f.fit, r))) - truth[i]!);
    }
    const loo = Math.exp(s / train.length);
    // walk-forward
    let w = 0;
    let wn = 0;
    for (let f = 1; f < folds; f++) {
      const cut = Math.floor((train.length * f) / folds);
      const trIdx = order.slice(0, cut);
      const teIdx = order.slice(cut);
      const trRows = trIdx.map((j) => rowsFor(active)[j]!);
      const fit: ValueFit = active.length === 0
        ? { active, fit: null, median: medianOf(trRows) }
        : { active, fit: ridgeFit(trRows, 16, 64, groups), median: 1 };
      for (const j of teIdx) {
        const r = rowsFor(active)[j]!;
        w += Math.abs(Math.log(fit.fit === null ? fit.median : Math.exp(ridgePredict(fit.fit, r))) - truth[j]!);
        wn++;
      }
    }
    return { loo, wf: Math.exp(w / wn) };
  }

  // Greedy selection in the stated order, baseline first.
  const active: number[] = [];
  const kept: string[] = [];
  const dropped: string[] = [];
  let best = scores(active);
  for (let t = 1; t < VALUE_TERMS.length; t++) {
    const trial = [...active, t];
    const s = scores(trial);
    if (s.loo < best.loo && s.wf < best.wf) { active.push(t); best = s; kept.push(VALUE_TERMS[t]!.name); }
    else dropped.push(VALUE_TERMS[t]!.name);
  }
  const rows = rowsFor(active);
  const fit: ValueFit = active.length === 0 ? { active, fit: null, median: medianOf(rows) } : { active, fit: ridgeFit(rows, 16, 64, groups), median: 1 };
  return { fit, evidence: { kept, dropped, loo: best.loo, wf: best.wf, baseline_loo: scores([]).loo, baseline_wf: scores([]).wf, active, coefficients: valueCoefficients(fit, catNames, VALUE_TERMS) } };
}

export interface ValueEvidence {
  kept: string[];
  dropped: string[];
  loo: number;
  wf: number;
  baseline_loo: number;
  baseline_wf: number;
  active: number[];
  coefficients: { name: string; value: number }[];
}

/** The fitted coefficients in printable form: multiples for the log terms, effects for the category. */
function valueCoefficients(f: ValueFit, catNames: string[], terms: ValueTerm[]): { name: string; value: number }[] {
  if (f.fit === null) return [{ name: 'median multiple', value: round3(f.median) }];
  const out: { name: string; value: number }[] = [];
  const numeric = f.active.filter((i) => !terms[i]!.group);
  for (let k = 0; k < numeric.length; k++) out.push({ name: terms[numeric[k]!]!.name, value: round3(f.fit.beta[k + 1]!) });
  const gOff = 1 + numeric.length;
  const top = catNames.map((name, g) => ({ name, e: Math.exp(f.fit!.beta[gOff + g]!) })).sort((a, b) => b.e - a.e).slice(0, 3);
  for (const t of top) out.push({ name: `category ${t.name}`, value: round3(t.e) });
  return out;
}

const round3 = (n: number): number => Math.round(n * 1e3) / 1e3;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

// ---------------------------------------------------------------- the odds model

interface OddsTerm { name: string; feature: (p: SnapshotProtocol, age: number, familySize: number) => number }
const ODDS_TERMS: OddsTerm[] = [
  { name: 'base rate of peers' },
  { name: 'age, ln years listed', feature: (_p, age) => lnSafe((age ?? AGE_FALLBACK) / 365) },
  { name: 'family: cohort size, ln', feature: (_p, _a, fam) => lnSafe(fam) },
  { name: 'size curve, ln TVL', feature: (p) => lnSafe(p.tvl_usd) },
  { name: '7-day TVL growth', feature: (p) => clampG(p.change_7d) / 100 },
  { name: 'chain count, ln', feature: (p) => lnSafe(p.chains.length) },
];

export interface OddsEvidence {
  base_rate: number;
  kept: string[];
  dropped: string[];
  brier_base: number;
  brier_loo: number;
  brier_wf: number;
  active: number[];
  coefficients: { name: string; value: number }[];
}

/** Fit the odds model with the same two held-out tests, scored by Brier. */
function fitOdds(cohort: { p: SnapshotProtocol; age: number; familySize: number }[], catNames: string[]): { beta: number[]; active: number[]; evidence: OddsEvidence } {
  const rowsFor = (active: number[]): OddsRow[] =>
    cohort.map((c) => ({
      x: active.map((j) => ODDS_TERMS[j]!.feature(c.p, c.age, c.familySize)),
      y: isPreToken(c.p) ? 0 : 1,
    }));

  const order = cohort.map((c, i) => ({ i, at: c.p.listed_at ?? '9999-99-99' })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.i - b.i)).map((o) => o.i);
  const folds = 5;

  function briers(active: number[]): { loo: number; wf: number; base: number } {
    const rows = rowsFor(active);
    const base = brier([logitSafe(cohort.filter((c) => !isPreToken(c.p)).length / cohort.length)], rowsFor([]).map((r) => ({ x: [], y: r.y })));
    let s = 0;
    for (let i = 0; i < rows.length; i++) {
      const idx = rows.map((_, j) => j).filter((j) => j !== i);
      const beta = logisticFit(idx.map((j) => rows[j]!), 8);
      s += (logisticPredict(beta, rows[i]!.x) - rows[i]!.y) ** 2;
    }
    const loo = s / rows.length;
    let w = 0;
    let wn = 0;
    for (let f = 1; f < folds; f++) {
      const cut = Math.floor((rows.length * f) / folds);
      const trIdx = order.slice(0, cut);
      const teIdx = order.slice(cut);
      const beta = logisticFit(trIdx.map((j) => rows[j]!), 8);
      for (const j of teIdx) { w += (logisticPredict(beta, rows[j]!.x) - rows[j]!.y) ** 2; wn++; }
    }
    return { loo, wf: w / wn, base };
  }

  const active: number[] = [];
  const kept: string[] = [];
  const dropped: string[] = [];
  let best = briers(active);
  for (let t = 1; t < ODDS_TERMS.length; t++) {
    const trial = [...active, t];
    const s = briers(trial);
    if (s.loo < best.loo && s.wf < best.wf) { active.push(t); best = s; kept.push(ODDS_TERMS[t]!.name); }
    else dropped.push(ODDS_TERMS[t]!.name);
  }
  const beta = logisticFit(rowsFor(active), 8);
  const coefficients = [{ name: 'base rate', value: round3(best.base) }, ...active.map((j, k) => ({ name: ODDS_TERMS[j]!.name, value: round3(beta[k + 1]!) }))];
  return { beta, active, evidence: { base_rate: round3(best.base), kept, dropped, brier_base: round3(best.base), brier_loo: round3(best.loo), brier_wf: round3(best.wf), active, coefficients } };
}

function logitSafe(p: number): number { return Math.log(p / (1 - p)); }

function oddsPredict(beta: number[], active: number[], p: SnapshotProtocol, age: number, familySize: number): number {
  const x = active.map((j) => ODDS_TERMS[j]!.feature(p, age, familySize));
  return Math.min(0.98, Math.max(0.02, logisticPredict(beta, x)));
}

// ---------------------------------------------------------------- the farm verdict

export interface FarmScenario { deposit: number; drop_share: number; weeks: number; tbill_apy: number; wage_per_hour: number }

export interface FarmVerdict { drop: number; fees: number; net: number; tbill: number; hands_hours: number; net_per_hour: number; verdict: 'farm' | 'marginal' | 'skip'; modelled_drop: number }

export function farmVerdict(tvl: number, implied: number, chains: string[], s: FarmScenario = SCENARIO): FarmVerdict {
  const fee = chainFee(chains);
  const drop = implied * s.drop_share * (s.deposit / (tvl + s.deposit));
  const fees = fee + WEEKLY_TOUCH_FEE * s.weeks;
  const net = drop - fees;
  const tbill = s.deposit * s.tbill_apy * (s.weeks / 52);
  const hands = 0.6 + 0.17 * s.weeks + 0.5;
  const perHour = net / hands;
  const verdict = net > tbill && perHour >= s.wage_per_hour ? 'farm' : net > 0 ? 'marginal' : 'skip';
  return { drop: Math.round(drop), fees: Math.round(fees), net: Math.round(net), tbill: Math.round(tbill), hands_hours: round3(hands), net_per_hour: Math.round(perHour), verdict, modelled_drop: Math.round(drop) };
}

// ---------------------------------------------------------------- the board

export type Tier = 'watchlist' | 'early' | 'off-list';

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  token_status: 'pre-token';
  tier: Tier;
  multiple: number;
  odds: number;
  implied_value_usd: number;
  p25_usd: number;
  p75_usd: number;
  farm: FarmVerdict;
  farm_steps: string[];
}

export interface RadarStats {
  checksum_implied: number;
  checksum_rows: number;
  farm_count: number;
  marginal_count: number;
  watchlist_ranked: number;
  board_size: number;
  ledger_total: number;
  value_evidence: ValueEvidence;
  odds_evidence: OddsEvidence;
  bootstrap_refits: number;
  cohort_token: number;
  cohort_all: number;
  ledger: { label: string; count: number }[];
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  scenario: FarmScenario;
  stats: RadarStats;
  cats: string[];
  chains: string[];
  watch: string[];
  peers: (string | number)[][];
  rows: (string | number)[][];
  header: string[];
}

/** The protocols the board ranks, strongest first, ranks 1..N, watchlist always covered. */
export function buildBoard(snapshot: Snapshot): { board: BoardRow[]; stats: RadarStats } {
  const watch = new Set(snapshot.watchlist);
  const rankable = snapshot.protocols.filter(isRankable);
  const catNames = [...new Set(snapshot.protocols.map((p) => p.category ?? 'Uncategorized'))].sort();
  const catIdx = (p: SnapshotProtocol): number => catNames.indexOf(p.category ?? 'Uncategorized');

  // value training set: token-bearing protocols with a market cap and a sane multiple
  const train = snapshot.protocols
    .filter((p) => p.mcap_usd !== null && p.tvl_usd > 0 && p.mcap_usd / p.tvl_usd >= 0.01 && p.mcap_usd / p.tvl_usd <= 60)
    .map((p) => ({ p, age: ageDays(snapshot.as_of, p.listed_at) ?? AGE_FALLBACK, group: catIdx(p) }));
  const truth = train.map((t) => Math.min(3.9, Math.max(-4.6, Math.log(t.p.mcap_usd! / t.p.tvl_usd))));
  const { fit: vfit, evidence: vEv } = fitValue(train, truth, catNames.length, catNames);

  // odds cohort: every protocol in the snapshot, family = its category's size
  const fam = new Map<string, number>();
  for (const p of snapshot.protocols) {
    const c = p.category ?? 'Uncategorized';
    fam.set(c, (fam.get(c) ?? 0) + 1);
  }
  const cohort = snapshot.protocols.map((p) => ({ p, age: ageDays(snapshot.as_of, p.listed_at) ?? AGE_FALLBACK, familySize: fam.get(p.category ?? 'Uncategorized') ?? 1 }));
  const { beta: oddsBeta, active: oddsActive, evidence: oEv } = fitOdds(cohort, catNames);

  // score every rankable protocol
  const scored = rankable.map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const mult = valuePredict(vfit, p, age ?? AGE_FALLBACK, catIdx(p));
    const odds = oddsPredict(oddsBeta, oddsActive, p, age ?? AGE_FALLBACK, fam.get(p.category ?? 'Uncategorized') ?? 1);
    return { p, age, mult, odds };
  });

  // 200 seeded bootstrap refits for the P25-P75 band
  const rand = rng(20261113);
  const bands = scored.map(() => [] as number[]);
  for (let b = 0; b < 200; b++) {
    // resample the training indices once and reuse them for both fits
    const idx: number[] = [];
    for (let i = 0; i < train.length; i++) idx.push(Math.floor(rand() * train.length));
    const rows = idx.map((i) => rowFor(vfit, train[i]!.p, truth[i]!));
    const bf: ValueFit = vfit.fit === null
      ? { active: vfit.active, fit: null, median: medianOf(rows) }
      : { active: vfit.active, fit: ridgeFit(rows, 16, 64, catNames.length), median: 1 };
    const orows = idx.map((i) => oddsRowFor(oddsActive, cohort[i]!));
    const obeta = logisticFit(orows, 8);
    for (let i = 0; i < scored.length; i++) {
      const s = scored[i]!;
      const m = bf.fit === null ? bf.median : Math.exp(ridgePredict(bf.fit, rowFor(bf, s.p, 0)));
      const o = oddsPredict(obeta, oddsActive, s.p, s.age ?? AGE_FALLBACK, fam.get(s.p.category ?? 'Uncategorized') ?? 1);
      const v = Math.max(1, Math.round(s.p.tvl_usd * m * o));
      if (Number.isFinite(v)) bands[i]!.push(v); // a degenerate refit contributes no sample, never NaN
    }
  }

  const rows: BoardRow[] = scored.map((s) => {
    const band = bands[scored.indexOf(s)]!.sort((a, b) => a - b);
    const implied = Math.max(1, Math.round(s.p.tvl_usd * s.mult * s.odds));
    const tier: Tier = watch.has(s.p.slug) ? 'watchlist' : s.p.tvl_usd >= snapshot.floor_usd ? 'off-list' : 'early';
    return {
      rank: 0, slug: s.p.slug, name: s.p.name, category: s.p.category, chains: s.p.chains,
      tvl_usd: s.p.tvl_usd, change_7d: s.p.change_7d, listed_at: s.p.listed_at, age_days: s.age,
      token_status: 'pre-token', tier, multiple: round4(s.mult), odds: round4(s.odds),
      implied_value_usd: implied, p25_usd: band[Math.floor(band.length * 0.25)] === undefined ? implied : Math.round((band[Math.floor(band.length * 0.25)]!) / 1e4) * 1e4, p75_usd: band[Math.floor(band.length * 0.75)] === undefined ? implied : Math.round((band[Math.floor(band.length * 0.75)]!) / 1e4) * 1e4,
      farm: farmVerdict(s.p.tvl_usd, implied, s.p.chains), farm_steps: [],
    };
  });
  rows.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  rows.forEach((r, i) => { r.rank = i + 1; r.farm_steps = farmSteps(r); });
  const stats: RadarStats = {
    checksum_implied: rows.reduce((n, r) => n + r.implied_value_usd, 0),
    checksum_rows: rows.length,
    farm_count: rows.filter((r) => r.farm.verdict === 'farm').length,
    marginal_count: rows.filter((r) => r.farm.verdict === 'marginal').length,
    watchlist_ranked: rows.filter((r) => r.tier === 'watchlist').length,
    board_size: rows.length,
    ledger_total: snapshot.protocols.length,
    value_evidence: vEv,
    odds_evidence: oEv,
    bootstrap_refits: 200,
    cohort_token: snapshot.protocols.filter((p) => !isPreToken(p)).length,
    cohort_all: snapshot.protocols.length,
    ledger: ledgerGroups(snapshot),
  };
  return { board: rows, stats };
}

/** Every snapshot protocol in exactly one ledger group, ranked first. */
function ledgerGroups(snapshot: Snapshot): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const p of snapshot.protocols) {
    const label = isRankable(p) ? 'ranked as pre-token' : outReason(p);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const out: { label: string; count: number }[] = [];
  const order = ['ranked as pre-token', 'token trades', 'out: bridge product', 'out: liquid staking product', 'out: exchange', 'out: versioned or wrapped', 'out: house list rule'];
  for (const label of order) if (counts.has(label)) out.push({ label, count: counts.get(label)! });
  for (const [label, count] of [...counts].sort()) if (!order.includes(label)) out.push({ label, count });
  return out;
}

/** A training row in the ACTIVE term set's coordinates. */
function rowFor(f: ValueFit, p: SnapshotProtocol, y: number): FitRow {
  const active = f.active;
  return { x: active.filter((i) => !VALUE_TERMS[i]!.group).map((i) => VALUE_TERMS[i]!.feature!(p, AGE_FALLBACK)), group: -1, y };
}
function oddsRowFor(active: number[], c: { p: SnapshotProtocol; age: number; familySize: number }): OddsRow {
  return { x: active.map((j) => ODDS_TERMS[j]!.feature(c.p, c.age, c.familySize)), y: isPreToken(c.p) ? 0 : 1 };
}

// ---------------------------------------------------------------- the farm plan

const usd = (n: number): string => `$${n.toLocaleString('en-US')}`;

/** The ten concrete steps, each with what it costs and how long it takes, priced on the row's own chain. */
export function farmSteps(r: BoardRow, s: FarmScenario = SCENARIO): string[] {
  const fee = chainFee(r.chains);
  const chain = r.chains[0] ?? 'its main chain';
  const c = (r.category ?? '').toLowerCase();
  const dep = usd(s.deposit);
  const isLend = c.includes('lend') || c.includes('cdp') || c.includes('collateral') || c.includes('stable');
  const isDex = c.includes('dex') || c.includes('yield') || c.includes('liquidity');
  const isBridge = c.includes('bridge');
  const isPerp = c.includes('perpetual') || c.includes('derivative');
  const isVault = c.includes('curator') || c.includes('allocator') || c.includes('vault');
  const share = (s.deposit / Math.max(r.tvl_usd, 1)) * 100;
  const shareTxt = share >= 0.01 ? share.toFixed(2) : share.toFixed(4);
  const core = isBridge
    ? `Bridge ${dep} of USDC to ${chain} through ${r.name} and route one onward transfer inside its app, so the bridged volume is recorded, not parked.`
    : isDex
      ? `Provide ${dep} of liquidity to ${r.name}'s deepest pool on ${chain}, weighted to the stable side where it offers one.`
      : isPerp
        ? `Deposit ${dep} of USDC as margin on ${r.name} and open one small position you can hold ${s.weeks} weeks without liquidation.`
        : isVault
          ? `Deposit ${dep} into ${r.name}'s main vault on ${chain} and keep the receipt token in the same wallet.`
          : `Supply ${dep} of USDC (or the chain's main asset) to ${r.name} on ${chain} and keep the position open the whole ${s.weeks}-week window.`;
  return [
    `SETUP: open a fresh EVM or Solana wallet used only for this farm, seed phrase offline, and withdraw ${usd(60)} of gas money to ${chain} from an exchange that lists the chain's token.`,
    `VERIFY: read ${r.name} from DefiLlama's own page for it, then match the app's contract addresses against the protocol's docs before any signature; a farm is worth nothing to a copycat.`,
    `FUND: move ${dep} of USDC to ${chain} - withdraw straight from an exchange that supports the chain, or bridge once from Ethereum. Bridge cost about ${usd(Math.max(1, Math.round(fee / 2)))}, arrival 2 to 20 minutes.`,
    `RISK: read ${r.name}'s strategy page for oracle and lock-up risk before depositing; if the deposit contract is unverified or admin-keyed, stop here and log why.`,
    `CORE: ${core} The deposit is about ${shareTxt}% of its ${usd(Math.round(r.tvl_usd / 1e6))}M TVL - small enough to exit, big enough to be counted.`,
    `DEEPEN: make one second, distinct action in the app (a swap, a borrow, an LP add or a vote) after a week, so the wallet shows two behaviour patterns, not one deposit.`,
    `CADENCE: touch the position once a week for ${s.weeks} weeks (a top-up, a claim or a vote); about ${usd(WEEKLY_TOUCH_FEE)} of gas and 10 minutes a week, ${usd(WEEKLY_TOUCH_FEE * s.weeks)} and 2 hours across the window.`,
    `WATCH: exit early if TVL falls under 70% of today's ${usd(Math.round(r.tvl_usd / 1e6))}M, if a weekly change is worse than -25%, if withdrawals pause, or if the team announces a token with a snapshot date - then claim before that snapshot.`,
    `RECORD: keep a ledger of every transaction (date, chain, hash, asset, amount, dollar value) from the first one; a claim often asks for the wallet's history and the drop is taxable income in many places.`,
    `EXIT: when the window ends or the token lands, withdraw in two tranches a week apart, claim anything claimable first, and budget ${usd(fee)} of gas for the final unwind on ${chain}.`,
  ];
}

// ---------------------------------------------------------------- the compact page data

/** The compact board the page renders: one array per row, columns named in `header`. */
export function buildRadar(snapshot: Snapshot, board: BoardRow[], statsArg: RadarStats): RadarData {
  const cats = [...new Set(snapshot.protocols.map((p) => p.category ?? 'Uncategorized'))].sort();
  const chains = [...new Set(snapshot.protocols.flatMap((p) => p.chains))].sort();
  const stats = statsArg;
  const rankOf = new Map(board.map((r) => [r.slug, r.rank]));
  const rows = board.map((r) => [
    r.rank, r.name, cats.indexOf(r.category ?? 'Uncategorized'),
    r.chains.map((c) => chains.indexOf(c)), Math.round(r.tvl_usd / 1e3), r.change_7d, r.age_days ?? -1,
    r.multiple, Math.round(r.odds * 100), r.implied_value_usd, r.p25_usd, r.p75_usd,
    tierCode(r.tier), r.farm.drop, r.farm.fees, r.farm.net, r.farm.net_per_hour, verdictCode(r.farm.verdict),
  ]);
  return {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    scenario: SCENARIO,
    stats,
    cats,
    chains,
    watch: snapshot.watchlist.map((s) => rankOf.get(s) ?? 0),
    peers: snapshot.protocols
      .filter((p) => !isPreToken(p) && (p.mcap_usd ?? 0) > 0 && p.tvl_usd > 0)
      .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
      .slice(0, 40)
      .map((p) => [p.name, cats.indexOf(p.category ?? 'Uncategorized'), Math.round(p.tvl_usd / 1e5) / 10, Math.round((p.mcap_usd ?? 0) / 1e5) / 10]),
    rows,
    header: ['rank', 'name', 'cat', 'chains', 'tvl_k', 'chg7d', 'age', 'mult', 'odds%', 'implied', 'p25', 'p75', 'tier', 'drop', 'fees', 'net', 'netph', 'verdict'],
  };
}

function tierCode(t: Tier): number { return t === 'watchlist' ? 0 : t === 'early' ? 1 : 2; }
function verdictCode(v: string): number { return v === 'farm' ? 0 : v === 'marginal' ? 1 : 2; }

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error('snapshot.json is not JSON'); }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !Array.isArray(o.protocols) || !Array.isArray(o.watchlist)) throw new Error('snapshot.json lacks as_of, protocols or watchlist');
  const protocols = (o.protocols as Record<string, unknown>[]).map((p) => ({
    slug: p.slug as string,
    name: p.name as string,
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? (p.chains as string[]) : [],
    tvl_usd: p.tvl_usd as number,
    change_7d: typeof p.change_7d === 'number' ? p.change_7d : null,
    mcap_usd: typeof p.mcap_usd === 'number' ? p.mcap_usd : null,
    listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
    gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
    symbol: typeof p.symbol === 'string' ? p.symbol : null,
  }));
  return { as_of: o.as_of as string, source: (o.source as string) ?? '', floor_usd: o.floor_usd as number, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i}`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return 'all rows share one implied value';
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) return `${r.slug} implied value out of range`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
