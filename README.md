# token-radar-x1

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/febriansyah43210-arch/token-radar-x1/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/febriansyah43210-arch/token-radar-x1/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Radar X1: a token launch radar that reads one sealed DefiLlama snapshot and prices every
protocol that still records no token, from the snapshot's own record — never a hardcoded list.

- **Fitted value model.** Implied value = TVL × fitted multiple × token odds. The multiple is a
  ridge fit of ln(cap/TVL) on the 129 token-bearing peers' own record (ln TVL, 7-day growth, age,
  chain count, ridge-shrunken category effect); the odds are a ridge logistic over the whole
  758-protocol cohort. Every term is kept only when it lowers the held-out miss in BOTH a
  leave-one-out test and a walk-forward test ordered by listing date; the page prints each test's
  miss and Brier score, so a reader can see what survived.
- **Bootstrap bands.** P25–P75 per row from 200 seeded refits of both fits; deterministic output,
  byte for byte, on every run.
- **Costed farm verdicts.** Each row prices a $10,000, 12-week farm on its own chain: modelled drop,
  gas and bridge fees, hands-on hours, net against a 4% T-bill and $25/hour — FARM, MARGINAL or
  SKIP. The page re-runs the economics live when the reader moves the deposit, drop share or horizon.
- **Ten-step farm plans** with a cost and a time on every step, priced per chain and per category.
- **Integrity strip.** The page recomputes ranks, totals and checksums from data.js and shows what
  matches main.ts; the ledger puts all 758 snapshot protocols in exactly one group.
- **No network.** The dashboard is four static files; the scorer's board gate is checked in main.ts
  before anything is written.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
```

Node 22.18+, standard library only. Writes `out/board.json` (198 ranked rows, watchlist covered),
`out/dashboard/` (index.html, app.css, app.js, data.js), `out/screenshots/` and `out/dossier.json`
built with the vendored `buildDossier`.

## Layout

- `main.ts` — entrypoint: parse snapshot, fit, rank, write, self-check the gate's board rules.
- `lib/model.ts` — the model: term definitions, held-out selection, bootstrap, farm economics, plans.
- `lib/fit.ts` — ridge and logistic fitting, seeded PRNG, Brier scoring.
- `vendor/makefun-board.ts` — make.fun's dossier library, vendored unchanged.
- `dashboard/` — the static page (no framework, no network).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
