// The fitting layer: ridge regression, logistic regression, held-out term selection and bootstrap
// intervals, all hand-rolled on the snapshot's own figures. Nothing here is hardcoded per protocol:
// every coefficient is fitted from the 129 token-bearing protocols' own record and tested twice
// (leave-one-out and walk-forward by listing date); a term survives only when it lowers the held-out
// miss in BOTH tests, so the board never rides a term the snapshot's own record does not support.

/** A deterministic PRNG (mulberry32): the bootstrap refits must reproduce byte for byte. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One fitted design row: the numeric features plus the categorical group's id. */
export interface FitRow {
  x: number[];          // numeric features, already transformed (logs, clamped growth)
  group: number;        // categorical group index (category id), -1 when unknown
  y: number;            // target: ln(cap / tvl)
}

/** The ridge fit of y on [1, x..., onehot(group)] with a larger penalty on the categorical block. */
export interface RidgeFit {
  beta: number[];       // intercept then numeric coefficients then group effects
  groups: number;       // how many group columns
}

/** Solve (X'X + D) b = X'y by Gaussian elimination; k is small (<= 12 columns). */
function solve(A: number[][], b: number[]): number[] {
  const k = b.length;
  const M: number[][] = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < k; col++) {
    let piv = col;
    for (let r = col + 1; r < k; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (Math.abs(M[piv]![col]!) < 1e-12) { M[col]![col] = 1e-12; piv = col; }
    const t = M[col]!; M[col] = M[piv]!; M[piv] = t;
    const d = M[col]![col]!;
    for (let c = col; c <= k; c++) M[col]![c] /= d;
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const f = M[r]![col]!;
      if (f === 0) continue;
      for (let c = col; c <= k; c++) M[r]![c] -= f * M[col]![c]!;
    }
  }
  return M.map((row) => row[k]!);
}

/** Fit ridge on `rows`: penalty lambda on numeric terms, lambdaGroup on each group column. */
export function ridgeFit(rows: FitRow[], lambda: number, lambdaGroup: number, groups: number): RidgeFit {
  const k = 1 + rows[0]!.x.length + groups;
  const XtX: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const Xty: number[] = new Array<number>(k).fill(0);
  for (const r of rows) {
    const row = design(r, groups);
    for (let i = 0; i < k; i++) {
      Xty[i]! += row[i]! * r.y;
      for (let j = 0; j < k; j++) XtX[i]![j]! += row[i]! * row[j]!;
    }
  }
  for (let i = 1; i < k; i++) XtX[i]![i]! += i - 1 < rows[0]!.x.length ? lambda : lambdaGroup;
  return { beta: solve(XtX, Xty), groups };
}

/** One protocol's design row: intercept, numeric features, its group's one-hot. */
function design(r: FitRow, groups: number): number[] {
  const row: number[] = [1, ...r.x];
  for (let g = 0; g < groups; g++) row.push(r.group === g ? 1 : 0);
  return row;
}

/** The fitted value for one row under `fit`. */
export function ridgePredict(fit: RidgeFit, r: FitRow): number {
  const row = design(r, fit.groups);
  let v = 0;
  for (let i = 0; i < row.length; i++) v += row[i]! * fit.beta[i]!;
  return v;
}

// ---------------------------------------------------------------- logistic

/** One odds row: features (no group block) and whether the protocol records a token. */
export interface OddsRow { x: number[]; y: 0 | 1 }

/** Fit a ridge logistic by Newton's method (a handful of features converges in ~8 steps). */
export function logisticFit(rows: OddsRow[], lambda: number): number[] {
  const k = rows[0]!.x.length + 1;
  let beta = new Array<number>(k).fill(0);
  for (let it = 0; it < 40; it++) {
    const H: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    const g: number[] = new Array<number>(k).fill(0);
    for (let i = 0; i < k; i++) H[i]![i]! += i === 0 ? 0 : lambda;
    for (const r of rows) {
      const f = [1, ...r.x];
      const p = sigmoid(dot(f, beta));
      for (let i = 0; i < k; i++) {
        g[i]! += f[i]! * (p - r.y);
        for (let j = 0; j < k; j++) H[i]![j]! += f[i]! * f[j]! * p * (1 - p);
      }
    }
    const step = solve(H, g);
    for (let i = 0; i < k; i++) beta[i]! -= step[i]!;
    if (step.every((s) => Math.abs(s) < 1e-9)) break;
  }
  return beta;
}

function dot(f: number[], beta: number[]): number{ let v = 0; for (let i = 0; i < beta.length; i++) v += f[i]! * beta[i]!; return v; }
export function sigmoid(z: number): number { return 1 / (1 + Math.exp(-z)); }
export function logisticPredict(beta: number[], x: number[]): number { return sigmoid(dot([1, ...x], beta)); }

/** The Brier score of an odds fit on `rows`: the calibration figure the dashboard prints. */
export function brier(beta: number[], rows: OddsRow[]): number {
  let s = 0;
  for (const r of rows) { const p = logisticPredict(beta, r.x); s += (p - r.y) * (p - r.y); }
  return s / rows.length;
}
