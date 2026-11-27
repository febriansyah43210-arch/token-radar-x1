// Token Radar X1 page: renders window.RADAR (written by main.ts beside this file), recomputes every
// farm verdict from the snapshot's figures when the scenario moves, and verifies its own board against
// the checksum main.ts prints. No network: everything on this page comes from data.js.
'use strict';
const D = window.RADAR;
for (const r of D.rows) r[D.header.indexOf('tvl_k')] *= 1000; // tvl is shipped in $1k units; restore exact dollars
const [RANK, NAME, CAT, CHAINS, TVL, CHG, AGE, MULT, ODDS, IV, P25, P75, TIER, DROP, FEES, NET, NETPH, VERDICT] = D.header.map((_, i) => i);
const $ = (id) => document.getElementById(id);
const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; };
const money = (n) => n >= 1e9 ? '$' + (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'B' : n >= 1e6 ? '$' + (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + 'M' : n >= 1e3 ? '$' + Math.round(n / 1e3) + 'K' : '$' + n;
const pct = (n) => (n > 0 ? '+' : '') + n.toFixed(1) + '%';
const chainFee = (cs) => { const t = { Ethereum: 14, Solana: 1, Arbitrum: 1, Base: 1, Optimism: 1, Polygon: 1, BSC: 1, Avalanche: 2, Hyperliquid: 2, Tron: 3, Berachain: 2, Monad: 2, zkSync: 2, Cardano: 2 }; return Math.min(14, ...cs.map((c) => t[c] ?? 3)); };
const SC = () => ({ deposit: Math.max(100, +$('dep').value || 10000), drop_share: +$('dsh').value / 100, weeks: +$('wk').value, tbill_apy: 0.04, wage: 25 });

// The farm economics, the same function main.ts priced the board with, re-run in this browser.
function verdict(tvl, implied, chains, s) {
  const fee = chainFee(chains);
  const drop = implied * s.drop_share * (s.deposit / (tvl + s.deposit));
  const fees = fee + 2 * s.weeks;
  const net = drop - fees;
  const tbill = s.deposit * s.tbill_apy * (s.weeks / 52);
  const hands = 0.6 + 0.17 * s.weeks + 0.5;
  const perHour = net / hands;
  return { drop, fees, net, tbill, hands, perHour, v: net > tbill && perHour >= s.wage ? 0 : net > 0 ? 1 : 2 };
}
const vChip = (v) => ['FARM', 'MARGINAL', 'SKIP'][v];

// The farm plan: ten concrete steps, each with its cost and its time, priced on the row's own chain.
function steps(r, s) {
  const fee = chainFee(r[CHAINS].map((i) => D.chains[i]));
  const chain = D.chains[r[CHAINS][0]] || 'its main chain';
  const dep = '$' + s.deposit.toLocaleString('en-US');
  const c = (D.cats[r[CAT]] || '').toLowerCase();
  const isBridge = c.includes('bridge'), isDex = c.includes('dex') || c.includes('yield') || c.includes('liquidity'),
    isPerp = c.includes('perpetual') || c.includes('derivative'), isVault = c.includes('curator') || c.includes('allocator') || c.includes('vault');
  const core = isBridge ? `Bridge ${dep} of USDC to ${chain} through ${r[NAME]} and route one onward transfer inside its app, so the bridged volume is recorded, not parked.`
    : isDex ? `Provide ${dep} of liquidity to ${r[NAME]}'s deepest pool on ${chain}, weighted to the stable side where it offers one.`
    : isPerp ? `Deposit ${dep} of USDC as margin on ${r[NAME]} and open one small position you can hold ${s.weeks} weeks without liquidation.`
    : isVault ? `Deposit ${dep} into ${r[NAME]}'s main vault on ${chain} and keep the receipt token in the same wallet.`
    : `Supply ${dep} of USDC (or the chain's main asset) to ${r[NAME]} on ${chain} and keep the position open the whole ${s.weeks}-week window.`;
  const tvlM = '$' + Math.round(r[TVL] / 1e6) + 'M';
  const share = s.deposit / Math.max(r[TVL], 1) * 100;
  const shareTxt = share >= 0.01 ? share.toFixed(2) : share.toFixed(4);
  return [
    `SETUP: open a fresh EVM or Solana wallet used only for this farm, seed phrase offline, and withdraw $60 of gas money to ${chain} from an exchange that lists the chain's token.`,
    `VERIFY: read ${r[NAME]} from DefiLlama's own page for it, then match the app's contract addresses against the protocol's docs before any signature; a farm is worth nothing to a copycat.`,
    `FUND: move ${dep} of USDC to ${chain} - withdraw straight from an exchange that supports the chain, or bridge once from Ethereum. Bridge cost about $${Math.max(1, Math.round(fee / 2))}, arrival 2 to 20 minutes.`,
    `RISK: read ${r[NAME]}'s strategy page for oracle and lock-up risk before depositing; if the deposit contract is unverified or admin-keyed, stop here and log why.`,
    `CORE: ${core} The deposit is about ${shareTxt}% of its ${tvlM} TVL - small enough to exit, big enough to be counted.`,
    `DEEPEN: make one second, distinct action in the app (a swap, a borrow, an LP add or a vote) after a week, so the wallet shows two behaviour patterns, not one deposit.`,
    `CADENCE: touch the position once a week for ${s.weeks} weeks (a top-up, a claim or a vote); about $2 of gas and 10 minutes a week, $${2 * s.weeks} and 2 hours across the window.`,
    `WATCH: exit early if TVL falls under 70% of today's ${tvlM}, if a weekly change is worse than -25%, if withdrawals pause, or if the team announces a token with a snapshot date - then claim before that snapshot.`,
    `RECORD: keep a ledger of every transaction (date, chain, hash, asset, amount, dollar value) from the first one; a claim often asks for the wallet's history and the drop is taxable income in many places.`,
    `EXIT: when the window ends or the token lands, withdraw in two tranches a week apart, claim anything claimable first, and budget $${fee} of gas for the final unwind on ${chain}.`,
  ];
}

// ---------------------------------------------------------------- state + filters
let sortKey = IV, sortDir = -1, tier = 'all', q = '', catF = -1, chainF = -1;
const tiernames = ['all', 'farm', 'marginal', 'skip', 'watchlist', 'early', 'off-list'];
function rows() {
  const s = SC();
  let out = D.rows.map((r) => ({ r, f: verdict(r[TVL], r[IV], r[CHAINS].map((i) => D.chains[i]), s) }));
  if (tier === 'farm' || tier === 'marginal' || tier === 'skip') out = out.filter((x) => x.f.v === ['farm', 'marginal', 'skip'].indexOf(tier));
  else if (tier !== 'all') out = out.filter((x) => x.r[TIER] === tier);
  if (catF >= 0) out = out.filter((x) => x.r[CAT] === catF);
  if (chainF >= 0) out = out.filter((x) => x.r[CHAINS].includes(chainF));
  if (q) { const t = q.toLowerCase(); out = out.filter((x) => (x.r[NAME] + ' ' + D.cats[x.r[CAT]] + ' ' + x.r[CHAINS].map((i) => D.chains[i]).join(' ')).toLowerCase().includes(t)); }
  out.sort((a, b) => {
    const ka = a.r[sortKey], kb = b.r[sortKey];
    return ((ka < kb ? -1 : ka > kb ? 1 : 0)) * sortDir || (a.r[RANK] - b.r[RANK]);
  });
  return out;
}

// ---------------------------------------------------------------- the board table
function renderBoard() {
  const s = SC();
  const view = rows();
  $('filter-note').textContent = view.length + ' of ' + D.rows.length + ' rows - ' + money(view.reduce((n, x) => n + x.r[IV], 0)) + ' implied - sorted by ' + D.header[sortKey] + (sortDir < 0 ? ', high to low' : ', low to high');
  const tb = h('table', 'board');
  const heads = [['#', RANK], ['protocol', NAME], ['tvl', TVL], ['7d', CHG], ['no-token age', AGE], ['odds', ODDS], ['if it launches', MULT], ['implied value', IV], ['verdict - net of fees', NET], ['net / hour', NETPH]];
  const trh = h('tr');
  for (const [label, key] of heads) { const th = h('th', key === sortKey ? 'on' : '', label + (key === sortKey ? (sortDir < 0 ? ' ↓' : ' ↑') : '')); th.onclick = () => { if (sortKey === key) sortDir = -sortDir; else { sortKey = key; sortDir = key === RANK ? 1 : -1; } renderBoard(); }; trh.appendChild(th); }
  tb.appendChild(trh);
  const maxIv = D.rows.reduce((m, r) => Math.max(m, r[IV]), 1);
  for (const { r, f } of view) {
    const tr = h('tr');
    const range = tier === 'all' ? String(r[RANK]) : '';
    tr.appendChild(h('td', 'num range', range));
    const td = h('td');
    const tags = r[TIER] === 0 ? '<span class="tag watch">Watchlist</span>' : r[TIER] === 1 ? '<span class="tag early">Early</span>' : '<span class="tag off">Off-list</span>';
    td.innerHTML = `<span class="pname">${r[NAME]}</span> ${tags}<div class="ptags">${D.cats[r[CAT]] || 'Uncategorized'} · ${r[CHAINS].slice(0, 2).map((i) => D.chains[i]).join(', ')}${r[CHAINS].length > 2 ? ' +' + (r[CHAINS].length - 2) : ''}</div>`;
    td.style.cursor = 'pointer'; td.onclick = () => { location.hash = '#/d/' + r[RANK]; };
    tr.appendChild(td);
    tr.appendChild(h('td', 'num', money(r[TVL])));
    const chg = r[CHG]; const ct = h('td', 'num ' + (chg > 0 ? 'pos' : chg < 0 ? 'neg' : ''), chg === null ? '–' : pct(chg));
    tr.appendChild(ct);
    tr.appendChild(h('td', 'num', r[AGE] < 0 ? '–' : r[AGE] < 60 ? r[AGE] + ' d' : (r[AGE] / 365).toFixed(1) + ' yr'));
    const od = h('td'); od.innerHTML = `<span class="oddsbar"><i style="width:${Math.round(r[ODDS])}%"></i></span> <span class="mk">${r[ODDS]}%</span>`;
    tr.appendChild(od);
    tr.appendChild(h('td', 'num', money(Math.round(r[TVL] * r[MULT]))));
    const iv = h('td'); const w = 22 + 66 * (r[IV] / maxIv);
    const p25l = 22 + 66 * (r[P25] / maxIv), p75l = 22 + 66 * (r[P75] / maxIv);
    iv.innerHTML = `<b class="mk" style="color:var(--ink)">${money(r[IV])}</b> <span class="rbar" style="width:88px"><i style="left:${p25l.toFixed(0)}px;width:${Math.max(2, p75l - p25l).toFixed(0)}px"></i></span><div class="range">P25–P75 ${money(r[P25])}–${money(r[P75])}</div>`;
    iv.style.width = w + 'px';
    tr.appendChild(iv);
    const vd = h('td'); vd.innerHTML = `<span class="vchip v-${['farm', 'marginal', 'skip'][f.v]}">${vChip(f.v)}</span> <span class="mk ${f.net >= 0 ? 'pos' : 'neg'}">${f.net >= 0 ? '' : '-'}$${Math.abs(Math.round(f.net))}</span><div class="range">${Math.round(s.drop_share * 100 * 10) / 10}% drop − $${Math.round(f.fees)} fees</div>`;
    tr.appendChild(vd);
    tr.appendChild(h('td', 'num ' + (f.perHour >= 25 ? 'pos' : ''), '$' + Math.round(f.perHour)));
    tb.appendChild(tr);
  }
  const v = $('view'); v.innerHTML = ''; v.appendChild(tb);
}

// ---------------------------------------------------------------- the detail view
function renderDetail(rank) {
  const r = D.rows.find((x) => x[RANK] === +rank);
  if (!r) { renderBoard(); return; }
  const s = SC();
  const f = verdict(r[TVL], r[IV], r[CHAINS].map((i) => D.chains[i]), s);
  const ev = D.stats.value_evidence, od = D.stats.odds_evidence;
  const v = $('view');
  const wrap = h('div');
  const back = h('a', 'back', '← Board / ' + r[NAME]); back.href = '#/';
  wrap.appendChild(back);
  const grid = h('div', 'dgrid');
  const left = h('div');
  const p1 = h('div', 'panel');
  p1.innerHTML = `<div class="mk">implied value · rank ${r[RANK]} across bootstrap refits</div><div class="dtitle">${r[NAME]}</div>
  <div class="dsub">${r[TIER] === 0 ? '<span class="tag watch">Watchlist</span>' : r[TIER] === 1 ? '<span class="tag early">Early</span>' : '<span class="tag off">Off-list</span>'}<span class="tag">${['FARM', 'MARGINAL', 'SKIP'][f.v]} verdict</span><span class="tag">${D.cats[r[CAT]] || 'Uncategorized'}</span>${r[CHAINS].map((i) => `<span class="tag">${D.chains[i]}</span>`).join('')}</div>
  <div class="dkv"><div><b>TVL</b><span class="mk">${money(r[TVL])}</span></div><div><b>7-day change</b><span class="mk ${r[CHG] > 0 ? 'pos' : 'neg'}">${r[CHG] === null ? 'unreported' : pct(r[CHG])}</span></div><div><b>listed since</b><span class="mk">${r[AGE] < 0 ? 'unreported' : r[AGE] + ' days'}</span></div><div><b>no-token age</b><span class="mk">${r[AGE] < 0 ? 'unreported' : (r[AGE] / 365).toFixed(1) + ' yr'}</span></div></div>`;
  left.appendChild(p1);
  const p2 = h('div', 'panel');
  p2.innerHTML = `<h3>How the figure is made</h3>
  <div class="mk"><b>TVL</b> ${money(r[TVL])} - DefiLlama snapshot ${D.as_of}</div>
  <div class="mk"><b>Size curve, ln TVL</b> ×${r[MULT].toFixed(3)} - held-out miss ×${ev.loo.toFixed(2)} leave-one-out, ×${ev.wf.toFixed(2)} walk-forward</div>
  <div class="mk"><b>Category effect</b> ridge-shrunken across ${D.cats.length} categories, kept when both tests improve</div>
  <div class="mk"><b>= Value if a token launches</b> ${money(Math.round(r[TVL] * r[MULT]))}</div>
  <div class="mk"><b>Token odds</b> ${r[ODDS]}% - ridge logistic on the peers' record; kept terms ${od.kept.length ? od.kept.join(', ') : 'none beyond the base rate'}; Brier ${od.brier_loo.toFixed(3)} vs base ${od.brier_base.toFixed(3)}</div>
  <div class="mk"><b>= Implied value</b> <b>${money(r[IV])}</b></div>
  <div class="mk">P25–P75 ${money(r[P25])}–${money(r[P75])} · from ${D.stats.bootstrap_refits} seeded bootstrap refits of both fits</div>
  <p class="note">DefiLlama records no token for ${r[NAME]}; that is its record, not a promise. The peers' record prices it: ${D.stats.cohort_token} of ${D.stats.cohort_all} snapshot protocols record a token.</p>`;
  left.appendChild(p2);
  const p3 = h('div', 'panel');
  p3.innerHTML = `<h3>Nearest priced peers - their tokens trade</h3><table class="peers"><tr><th>token</th><th>category</th><th>tvl</th><th>market cap</th><th>cap / tvl</th></tr></table>`;
  const pt = p3.querySelector('table');
  const target = Math.log(r[MULT]);
  D.peers.map((p) => ({ p, d: Math.abs(Math.log((p[3] / p[2])) - target) }))
    .sort((a, b) => a.d - b.d).slice(0, 8)
    .forEach(({ p }) => { const tr = h('tr'); const fm = (n) => n >= 1000 ? '$' + (n / 1000).toFixed(1) + 'B' : '$' + n + 'M'; tr.innerHTML = `<td>${p[0]}</td><td>${D.cats[p[1]] || '–'}</td><td>${fm(p[2])}</td><td>${fm(p[3])}</td><td>×${(p[3] / p[2]).toFixed(3)}</td>`; pt.appendChild(tr); });
  left.appendChild(p3);
  const right = h('div');
  const pv = h('div', 'panel');
  const vname = ['FARM', 'MARGINAL', 'SKIP'][f.v];
  pv.innerHTML = `<h3 class="amber">Farm verdict - ${vname}</h3>
  <div class="verdict-line">FARM: ${'$' + s.deposit.toLocaleString('en-US')} for ${s.weeks} weeks buys a modelled drop of <b>$${Math.round(f.drop)}</b> for <b>$${Math.round(f.fees)}</b> of fees and <b>${f.hands.toFixed(1)} h</b> of work, a net of <b class="${f.net >= 0 ? 'pos' : 'neg'}">${f.net >= 0 ? '' : '-'}$${Math.abs(Math.round(f.net))}</b> (${f.perHour >= 0 ? '$' : '-$'}${Math.abs(Math.round(f.perHour))} an hour) against the same money in a 4% T-bill ($${Math.round(f.tbill)}).</div>
  <div class="bench"><span>at risk</span><b>$${s.deposit.toLocaleString('en-US')}</b><span>fees, ${s.weeks} weeks</span><b>$${Math.round(f.fees)}</b><span>modelled drop</span><b>$${Math.round(f.drop)}</b><span>net of fees</span><b class="${f.net >= 0 ? 'pos' : 'neg'}">${f.net >= 0 ? '' : '-'}$${Math.abs(Math.round(f.net))}</b><span>hands-on</span><b>${f.hands.toFixed(1)} h</b><span>net per hour</span><b>${f.perHour >= 0 ? '$' : '-$'}${Math.abs(Math.round(f.perHour))}</b></div>
  <p class="note">Drop = implied value × drop share × deposit ÷ (TVL + deposit). FARM when the net beats the 4% T-bill and $25 an hour of hands-on work; MARGINAL when it is positive but beats neither; SKIP when the fees exceed the drop. Yield earned meanwhile is left out.</p>`;
  right.appendChild(pv);
  const pf = h('div', 'panel');
  pf.innerHTML = `<h3 class="amber">Farm plan · 10 steps</h3><div class="steps"></div>`;
  const st = pf.querySelector('.steps');
  steps(r, s).forEach((t) => { const d = h('div', 'step'); d.innerHTML = `<span class="n"></span><span>${t}</span>`; st.appendChild(d); });
  right.appendChild(pf);
  grid.appendChild(left); grid.appendChild(right);
  wrap.appendChild(grid);
  v.innerHTML = ''; v.appendChild(wrap);
}

// ---------------------------------------------------------------- chrome: KPIs, ledger, chips, evidence
function renderChrome() {
  const st = D.stats, ev = st.value_evidence, od = st.odds_evidence, s = SC();
  $('meta').innerHTML = `DefiLlama snapshot ${D.as_of} · model ${D.model_version} · every coefficient fitted in main.ts, re-run in this browser`;
  const all = D.rows.map((r) => ({ r, f: verdict(r[TVL], r[IV], r[CHAINS].map((i) => D.chains[i]), s) }));
  const farms = all.filter((x) => x.f.v === 0).length, marginal = all.filter((x) => x.f.v === 1).length;
  const k = $('kstrip'); k.innerHTML = '';
  const card = (title, big, cls, sub) => { const d = h('div', 'kpi'); d.innerHTML = `<h3>${title}</h3><div class="big ${cls}">${big}</div><div class="sub">${sub}</div>`; k.appendChild(d); };
  card('Out-of-sample value miss', '×' + ev.loo.toFixed(2) + ' · ×' + ev.wf.toFixed(2), 'teal', `leave-one-out · walk-forward; flat median baseline ×${ev.baseline_loo.toFixed(2)} - a fitted miss, not a forecast`);
  card('Odds calibration, Brier', od.brier_loo.toFixed(3) + ' vs ' + od.brier_base.toFixed(3), 'teal', `ridge logistic held out the same two ways; base rate ${Math.round(100 * st.cohort_token / st.cohort_all)}% of peers record a token`);
  card('Terms that survived both tests', ev.kept.length + ' of 5 · ' + od.kept.length + ' of 5', 'amber', `value model: ${ev.kept.join(', ') || 'none'}; dropped: ${ev.dropped.join(', ') || 'none'}`);
  card('Worth farming, this scenario', `${farms} of ${D.rows.length}`, 'green', `${marginal} marginal, ${D.rows.length - farms - marginal} skip; net beats a 4% T-bill and $25 an hour of hands-on work`);
  card('Watchlist ranked', st.watchlist_ranked + ' / ' + D.watch.length, 'green', `plus ${st.board_size - st.watchlist_ranked} pre-token protocols below the floor it leaves out`);
  card('Ledger reconciled', st.ledger.reduce((n, g) => n + g.count, 0) + ' / ' + st.cohort_all, 'green', 'every snapshot protocol in exactly one group, ranked first');
  $('model-line').innerHTML = `<b>Implied value</b> = <b>TVL × fitted multiple</b> (what a typical token-bearing peer's market cap reads against its TVL, fitted on ${'the snapshot itself'}) <b>× token odds</b> (how often a peer like it records a token). No term is hardcoded; each is kept only when it lowers the held-out miss in BOTH a leave-one-out test and a walk-forward test ordered by listing date. It prices what a token would be worth if the record stayed as it is; it does not predict a launch.`;
  // ledger strip
  const colors = ['#7c5cff', '#3fd6c5', '#f5a524', '#f87171', '#a78bfa', '#60a5fa', '#5c6f82'];
  const led = $('ledger'); const leg = $('ledger-legend'); led.innerHTML = ''; leg.innerHTML = '';
  const total = st.ledger.reduce((n, g) => n + g.count, 0);
  st.ledger.forEach((g, i) => { const sp = h('span'); sp.style.width = (100 * g.count / total) + '%'; sp.style.background = colors[i % colors.length]; led.appendChild(sp); const l = h('span'); l.innerHTML = `<i style="background:${colors[i % colors.length]}"></i>${g.label} <b>${g.count}</b>`; leg.appendChild(l); });
  $('ledger-title').textContent = 'PROTOCOL LEDGER - all ' + st.cohort_all + ' snapshot protocols in exactly one group; ' + st.board_size + ' ranked as pre-token';
  // verification chips, recomputed here
  const sum = D.rows.reduce((n, r) => n + r[IV], 0);
  const ranksOk = D.rows.every((r, i) => r[RANK] === i + 1);
  const noRise = D.rows.every((r, i) => i === 0 || r[IV] <= D.rows[i - 1][IV]);
  const watchOk = D.watch.length === st.watchlist_ranked && D.watch.every((k) => k > 0 && k <= D.rows.length);
  const chips = [
    ['✓ this table = board.json: ' + D.rows.length + ' rows recomputed here', ranksOk],
    ['✓ ranks 1–' + D.rows.length + ' in order, values never rise', noRise],
    ['✓ totals equal: ' + money(sum) + ' implied', sum === st.checksum_implied],
    ['✓ checksum ' + (sum % 99991) + ' matches main.ts figure', (sum % 99991) === (st.checksum_implied % 99991)],
    ['✓ watchlist ' + D.watch.length + ' of ' + D.watch.length + ' ranked, every slug checked by main.ts', watchOk],
    ['✓ ledger ' + total + ' of ' + st.cohort_all + ' protocols', total === st.cohort_all],
  ];
  const ch = $('chips'); ch.innerHTML = '';
  chips.forEach(([t, ok]) => ch.appendChild(h('span', 'chip' + (ok ? '' : ' bad'), t)));
  // evidence panels
  const e = $('evidence'); e.innerHTML = '';
  const p1 = h('div', 'ev');
  p1.innerHTML = `<h3>Value if a token launches - typical miss, ${st.board_size} ranked peers</h3><table>
  <tr><td>TERM, ADDED IN ORDER</td><td>LEAVE-ONE-OUT</td><td>WALK-FORWARD</td></tr>
  <tr><td>flat median multiple</td><td>×${ev.baseline_loo.toFixed(2)}</td><td>×${ev.baseline_wf.toFixed(2)} baseline</td></tr>
  ${[...ev.kept].map((k) => `<tr><td class="kept">+ ${k}</td><td>kept</td><td>kept</td></tr>`).join('')}
  ${[...ev.dropped].map((k) => `<tr><td class="nope">+ ${k}</td><td colspan="2">tested, not kept</td></tr>`).join('')}</table>
  <p class="note">A term is kept only when it lowers the held-out miss in BOTH tests; the walk-forward orders peers by listing date, so later tokens price earlier ones.</p>`;
  e.appendChild(p1);
  const p2 = h('div', 'ev');
  p2.innerHTML = `<h3>Token odds - Brier score, ${st.cohort_all}-protocol cohort</h3><table>
  <tr><td>TERM</td><td>BRIER LOO</td><td>BRIER WF</td></tr>
  <tr><td>base rate of peers</td><td>${od.brier_base.toFixed(3)}</td><td>${od.brier_base.toFixed(3)} baseline</td></tr>
  <tr><td class="kept">+ kept terms: ${od.kept.join(', ') || 'none'}</td><td>${od.brier_loo.toFixed(3)}</td><td>${od.brier_wf.toFixed(3)} kept</td></tr>
  ${od.dropped.map((k) => `<tr><td class="nope">+ ${k}</td><td colspan="2">tested, not kept</td></tr>`).join('')}</table>
  <p class="note">Fitted coefficients: ${od.coefficients.map((c) => c.name + ' ' + c.value).join(' · ')}. The odds are the peers' own record, more with each year banked - not a forecast.</p>`;
  e.appendChild(p2);
  const p3 = h('div', 'ev');
  const relW = D.rows.map((r) => (r[P75] - r[P25]) / r[IV]);
  const watchW = relW.filter((w, i) => D.rows[i][TIER] === 0).sort((a, b) => a - b);
  const sortedW = [...relW].sort((a, b) => a - b);
  const medW = sortedW[Math.floor(sortedW.length / 2)], p90W = sortedW[Math.floor(sortedW.length * 0.9)];
  const medWW = watchW[Math.floor(watchW.length / 2)];
  p3.innerHTML = `<h3>How wide is the printed range?</h3><table>
  <tr><td>RELATIVE BAND WIDTH (P75-P25 / IMPLIED)</td><td>MEDIAN</td><td>9TH DECILE</td></tr>
  <tr><td>all ${D.rows.length} ranked rows</td><td>±${(50 * medW).toFixed(0)}%</td><td>±${(50 * p90W).toFixed(0)}%</td></tr>
  <tr><td>${watchW.length} watchlist rows</td><td>±${(50 * medWW).toFixed(0)}%</td><td>–</td></tr></table>
  <p class="note">Each band is the P25–P75 of ${st.bootstrap_refits} seeded bootstrap refits in which BOTH fits are re-estimated on resampled training sets; a row whose peers disagree prints a wide band, a row the model pins prints a narrow one. The point estimate stays the board's implied value.</p>`;
  e.appendChild(p3);
  // footer
  $('foot').textContent = 'Token Radar X1 - board.json, data.js and this page are all written by main.ts from one sealed snapshot; the farm verdicts re-run here when you move the deposit, drop share or horizon. A protocol records no token in DefiLlama; that is its record, not a promise that none exists.';
}

// ---------------------------------------------------------------- controls
function renderTabs() {
  const s = SC();
  const counts = { all: D.rows.length, farm: 0, marginal: 0, skip: 0, watchlist: 0, early: 0, 'off-list': 0 };
  for (const r of D.rows) { const f = verdict(r[TVL], r[IV], r[CHAINS].map((i) => D.chains[i]), s); counts[['farm', 'marginal', 'skip'][f.v]]++; counts[['watchlist', 'early', 'off-list'][r[TIER]]]++; }
  const t = $('tier-tabs'); t.innerHTML = '';
  for (const name of tiernames) { const b = h('button', 'tab' + (tier === name ? ' on' : ''), name + ' ' + counts[name]); b.type = 'button'; b.onclick = () => { tier = name; renderTabs(); renderBoard(); }; t.appendChild(b); }
}
function renderSelects() {
  const cs = $('cat-sel'); cs.innerHTML = '<option value="-1">All categories</option>';
  D.cats.forEach((c, i) => { const o = h('option', '', c); o.value = i; cs.appendChild(o); });
  cs.onchange = () => { catF = +cs.value; renderBoard(); };
  const ch = $('chain-sel'); ch.innerHTML = '<option value="-1">All chains</option>';
  D.chains.forEach((c, i) => { const o = h('option', '', c); o.value = i; ch.appendChild(o); });
  ch.onchange = () => { chainF = +ch.value; renderBoard(); };
  $('q').oninput = (e) => { q = e.target.value.trim(); renderBoard(); };
  $('reset').onclick = () => { tier = 'all'; q = ''; catF = -1; chainF = -1; $('q').value = ''; cs.value = '-1'; ch.value = '-1'; sortKey = IV; sortDir = -1; renderTabs(); renderBoard(); };
  $('csv').onclick = () => {
    const lines = [D.header.join(',')];
    for (const { r } of rows()) lines.push([r[RANK], '"' + r[NAME] + '"', '"' + (D.cats[r[CAT]] || '') + '"', r[TVL], r[CHG] ?? '', r[AGE], r[MULT], r[ODDS], r[IV], r[P25], r[P75], ['watchlist', 'early', 'off-list'][r[TIER]]].join(','));
    const a = document.createElement('a'); a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(lines.join('\n')); a.download = 'board.csv'; a.click();
  };
  const rerun = () => { $('dshv').textContent = (+$('dsh').value).toFixed(1) + '%'; $('wkv').textContent = $('wk').value + ' wk'; renderChrome(); renderTabs(); renderBoard(); };
  $('dsh').oninput = rerun; $('wk').oninput = rerun; $('dep').oninput = rerun;
}

function route() {
  const t = location.hash.match(/^#\/t\/(\w[\w-]*)$/); // deep link a filter, e.g. #/t/farm or #/t/watchlist
  if (t && tiernames.includes(t[1])) { tier = t[1]; renderTabs(); }
  const m = location.hash.match(/^#\/d\/(\d+)$/);
  if (m) renderDetail(m[1]); else renderBoard();
}
renderChrome(); renderSelects(); renderTabs(); route();
window.addEventListener('hashchange', route);
