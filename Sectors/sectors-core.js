/* Sectors core: pure maths for the sector money-flow board.
   No DOM, no fetch, no storage. Loaded as a global <script> by index.html and
   require()-d by tests/test-sectors.js, so it must stay side-effect free. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.SectorsCore = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // The benchmark every return is measured against.
  const BENCH = "SPY";

  // The 11 S&P 500 sectors (SPDR Select Sector ETFs), each with the liquid industry ETFs that sit inside it.
  // cyc marks cyclical (risk-on) sectors, the rest are defensive (risk-off).
  const SECTORS = [
    { sym: "XLK",  name: "Technology",             cyc: true,  subs: [["SMH", "Semiconductors"], ["IGV", "Software"], ["CIBR", "Cybersecurity"]] },
    { sym: "XLC",  name: "Communication Services", cyc: true,  subs: [["SOCL", "Social media"]] },
    { sym: "XLY",  name: "Consumer Discretionary", cyc: true,  subs: [["XRT", "Retail"], ["XHB", "Homebuilders"]] },
    { sym: "XLF",  name: "Financials",             cyc: true,  subs: [["KBE", "Banks"], ["KRE", "Regional banks"], ["KIE", "Insurance"]] },
    { sym: "XLI",  name: "Industrials",            cyc: true,  subs: [["ITA", "Aerospace and defence"], ["IYT", "Transports"], ["JETS", "Airlines"]] },
    { sym: "XLB",  name: "Materials",              cyc: true,  subs: [["GDX", "Gold miners"], ["XME", "Metals and mining"], ["COPX", "Copper miners"]] },
    { sym: "XLE",  name: "Energy",                 cyc: true,  subs: [["XOP", "Oil and gas producers"], ["OIH", "Oil services"], ["URA", "Uranium"]] },
    { sym: "XLV",  name: "Health Care",            cyc: false, subs: [["XBI", "Biotech"], ["IHI", "Medical devices"]] },
    { sym: "XLP",  name: "Consumer Staples",       cyc: false, subs: [["PBJ", "Food and beverage"]] },
    { sym: "XLU",  name: "Utilities",              cyc: false, subs: [] },
    { sym: "XLRE", name: "Real Estate",            cyc: false, subs: [["REM", "Mortgage REITs"]] },
  ];

  // Windows in trading sessions. 1D is today (or the last session) alone.
  const WINDOWS = { "1D": 1, "1W": 5, "1M": 21, "3M": 63 };

  // Group thresholds on the flow ratio (Chaikin money flow over the window, -1 to +1).
  const STRONG = 0.10;
  const GROUPS = [
    { id: "strong-in",  label: "Strong inflow",  hint: "Heavy buying and beating the S&P 500" },
    { id: "in",         label: "Inflow",         hint: "Buying and beating the S&P 500" },
    { id: "mixed",      label: "Mixed",          hint: "Buying and price disagree" },
    { id: "out",        label: "Outflow",        hint: "Selling and lagging the S&P 500" },
    { id: "strong-out", label: "Strong outflow", hint: "Heavy selling and lagging the S&P 500" },
  ];

  function allSymbols() {
    const out = [BENCH];
    for (const s of SECTORS) { out.push(s.sym); for (const [sym] of s.subs) out.push(sym); }
    return out;
  }

  // Yahoo chart JSON to clean daily bars. Drops bars with any missing field (Yahoo pads holidays and halts with nulls).
  function parseChart(json) {
    const r = json && json.chart && json.chart.result && json.chart.result[0];
    if (!r || !Array.isArray(r.timestamp)) throw new Error("no chart data");
    const q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
    const bars = [];
    for (let i = 0; i < r.timestamp.length; i++) {
      const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i], v = q.volume && q.volume[i];
      if ([o, h, l, c, v].some(x => typeof x !== "number" || !isFinite(x))) continue;
      if (c <= 0 || h < l) continue;
      bars.push({ t: r.timestamp[i], o, h, l, c, v });
    }
    if (bars.length < 2) throw new Error("too few bars");
    const m = r.meta || {};
    const reg = m.currentTradingPeriod && m.currentTradingPeriod.regular;
    return {
      sym: String(m.symbol || "").toUpperCase(),
      name: m.longName || m.shortName || "",
      price: typeof m.regularMarketPrice === "number" ? m.regularMarketPrice : bars[bars.length - 1].c,
      session: reg ? { start: reg.start, end: reg.end } : null,
      bars,
    };
  }

  // Close location value: where the close sits in the day's range, -1 (at the low) to +1 (at the high).
  function clv(b) { return b.h === b.l ? 0 : ((b.c - b.l) - (b.h - b.c)) / (b.h - b.l); }

  // Share of the regular session elapsed, or 1 when the last bar is a finished session.
  function sessionPace(series, nowSec) {
    const s = series.session, last = series.bars[series.bars.length - 1];
    if (!s || !(nowSec > s.start && nowSec < s.end) || last.t < s.start) return 1;
    return Math.min(1, Math.max(0.05, (nowSec - s.start) / (s.end - s.start)));
  }

  function ret(bars, w) {
    const n = bars.length;
    if (n <= w) return null;
    return bars[n - 1].c / bars[n - 1 - w].c - 1;
  }

  // All the numbers one ETF needs, for one window.
  function metrics(series, bench, win, nowSec) {
    const w = WINDOWS[win] || 5;
    const bars = series.bars, n = bars.length;
    const take = Math.min(w, n);
    let mfv = 0, dv = 0;
    for (let i = n - take; i < n; i++) { const d = bars[i].c * bars[i].v; dv += d; mfv += clv(bars[i]) * d; }
    const ratio = dv > 0 ? mfv / dv : 0;

    // Volume against the 20 sessions before the last one. Mid-session, today's volume is scaled up by the elapsed share.
    const pace = sessionPace(series, nowSec);
    const prior = bars.slice(Math.max(0, n - 21), n - 1);
    const avgVol = prior.length ? prior.reduce((a, b) => a + b.v, 0) / prior.length : 0;
    const rvol = avgVol > 0 ? (bars[n - 1].v / pace) / avgVol : null;

    const r = ret(bars, w);
    const rb = bench ? ret(bench.bars, w) : null;
    const rel = r != null && rb != null ? r - rb : null;

    const rets = {};
    for (const k of Object.keys(WINDOWS)) rets[k] = ret(bars, WINDOWS[k]);

    // Daily flow ratio for the last 10 sessions (the heat strip).
    const daily = bars.slice(-10).map(b => ({ t: b.t, v: clv(b) }));

    return {
      sym: series.sym, price: series.price, flow: mfv, dollarVol: dv, ratio, rvol,
      ret: r, rel, rets, daily, live: pace < 1, short: n <= w,
      group: groupOf(ratio, rel),
    };
  }

  // Inflow needs both buying pressure and outperformance, outflow needs both selling and underperformance.
  function groupOf(ratio, rel) {
    if (rel == null || !isFinite(ratio)) return "mixed";
    if (ratio > 0 && rel > 0) return ratio >= STRONG ? "strong-in" : "in";
    if (ratio < 0 && rel < 0) return ratio <= -STRONG ? "strong-out" : "out";
    return "mixed";
  }

  // Cyclicals against defensives on pooled flow ratio. Needs at least one of each.
  function riskAppetite(rows) {
    let cm = 0, cd = 0, dm = 0, dd = 0;
    for (const s of SECTORS) {
      const m = rows[s.sym];
      if (!m) continue;
      if (s.cyc) { cm += m.flow; cd += m.dollarVol; } else { dm += m.flow; dd += m.dollarVol; }
    }
    if (!(cd > 0) || !(dd > 0)) return null;
    const cyc = cm / cd, def = dm / dd, gap = cyc - def;
    return { cyc, def, gap, label: gap > 0.05 ? "Risk-on" : gap < -0.05 ? "Risk-off" : "Balanced" };
  }

  // One plain sentence for the top of the page.
  function headline(items, winLabel) {
    const ins = items.filter(x => x.m.group === "strong-in" || x.m.group === "in").sort((a, b) => b.m.ratio - a.m.ratio);
    const outs = items.filter(x => x.m.group === "strong-out" || x.m.group === "out").sort((a, b) => a.m.ratio - b.m.ratio);
    const names = arr => arr.slice(0, 2).map(x => x.name);
    const join = a => a.length === 2 ? a[0] + " and " + a[1] : a[0];
    if (!ins.length && !outs.length) return "No clear rotation " + winLabel + ", flows and price disagree across sectors.";
    const parts = [];
    if (ins.length) parts.push("into " + join(names(ins)));
    if (outs.length) parts.push("out of " + join(names(outs)));
    return "Money is moving " + parts.join(", and ") + " " + winLabel + ".";
  }

  return { BENCH, SECTORS, WINDOWS, GROUPS, STRONG, allSymbols, parseChart, clv, sessionPace, metrics, groupOf, riskAppetite, headline };
});
