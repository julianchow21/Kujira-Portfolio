// Sectors core tests. Run: node Sectors/tests/test-sectors.js
const assert = require("assert");
const C = require("../sectors-core.js");

let pass = 0;
function t(name, fn) { fn(); pass++; }
const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// Build a Yahoo-shaped payload from bar tuples [o,h,l,c,v].
function yahoo(sym, tuples, extra = {}) {
  const t0 = 1700000000;
  return { chart: { result: [{
    meta: { symbol: sym, longName: sym + " ETF", regularMarketPrice: tuples[tuples.length - 1][3], ...extra },
    timestamp: tuples.map((_, i) => t0 + i * 86400),
    indicators: { quote: [{
      open: tuples.map(x => x[0]), high: tuples.map(x => x[1]), low: tuples.map(x => x[2]),
      close: tuples.map(x => x[3]), volume: tuples.map(x => x[4]),
    }] },
  }] } };
}
const flat = (n, c = 100, v = 1000) => Array.from({ length: n }, () => [c, c + 1, c - 1, c, v]);

t("universe has 11 sectors, SPY first, no duplicate tickers", () => {
  assert.strictEqual(C.SECTORS.length, 11);
  const all = C.allSymbols();
  assert.strictEqual(all[0], "SPY");
  assert.strictEqual(new Set(all).size, all.length);
});

t("parseChart drops null and broken bars", () => {
  const p = yahoo("XLK", [[1, 2, 0.5, 1.5, 10], [null, 2, 1, 1.5, 10], [1, 2, 1, 1.8, 10], [1, 1, 2, 1, 10]]);
  const s = C.parseChart(p);
  assert.strictEqual(s.bars.length, 2);
  assert.strictEqual(s.sym, "XLK");
});

t("parseChart throws on empty or error payloads", () => {
  assert.throws(() => C.parseChart({ chart: { result: null, error: { description: "x" } } }));
  assert.throws(() => C.parseChart(yahoo("X", [[1, 2, 0.5, 1.5, 10]])));
});

t("clv is +1 at the high, -1 at the low, 0 mid or on a zero range", () => {
  assert.strictEqual(C.clv({ h: 10, l: 0, c: 10 }), 1);
  assert.strictEqual(C.clv({ h: 10, l: 0, c: 0 }), -1);
  assert.strictEqual(C.clv({ h: 10, l: 0, c: 5 }), 0);
  assert.strictEqual(C.clv({ h: 5, l: 5, c: 5 }), 0);
});

t("closing at the high on a rising week is strong inflow", () => {
  const bench = C.parseChart(yahoo("SPY", flat(30)));
  const up = flat(25).concat([[100, 102, 100, 102, 2000], [102, 104, 102, 104, 2000], [104, 106, 104, 106, 2000], [106, 108, 106, 108, 2000], [108, 110, 108, 110, 2000]]);
  const m = C.metrics(C.parseChart(yahoo("XLE", up)), bench, "1W", 0);
  assert.ok(close(m.ratio, 1));
  assert.ok(m.rel > 0);
  assert.strictEqual(m.group, "strong-in");
  assert.ok(m.flow > 0);
});

t("closing at the low on a falling week is strong outflow", () => {
  const bench = C.parseChart(yahoo("SPY", flat(30)));
  const dn = flat(25).concat([[100, 100, 98, 98, 2000], [98, 98, 96, 96, 2000], [96, 96, 94, 94, 2000], [94, 94, 92, 92, 2000], [92, 92, 90, 90, 2000]]);
  const m = C.metrics(C.parseChart(yahoo("XLU", dn)), bench, "1W", 0);
  assert.strictEqual(m.group, "strong-out");
  assert.ok(m.flow < 0);
});

t("buying pressure while lagging the market is mixed", () => {
  assert.strictEqual(C.groupOf(0.2, -0.01), "mixed");
  assert.strictEqual(C.groupOf(-0.2, 0.01), "mixed");
  assert.strictEqual(C.groupOf(0.2, null), "mixed");
  assert.strictEqual(C.groupOf(0.05, 0.01), "in");
  assert.strictEqual(C.groupOf(-0.05, -0.01), "out");
});

t("rvol compares the last session with the 20 before it", () => {
  const bars = flat(20, 100, 1000).concat([[100, 101, 99, 100, 3000]]);
  const m = C.metrics(C.parseChart(yahoo("XLF", bars)), null, "1D", 0);
  assert.ok(close(m.rvol, 3));
  assert.strictEqual(m.rel, null);
  assert.strictEqual(m.group, "mixed");
});

t("mid-session rvol is scaled by the elapsed share of the session", () => {
  const bars = flat(20, 100, 1000).concat([[100, 101, 99, 100, 500]]);
  const p = yahoo("XLF", bars);
  const lastT = p.chart.result[0].timestamp[20];
  p.chart.result[0].meta.currentTradingPeriod = { regular: { start: lastT - 100, end: lastT + 100 } };
  const s = C.parseChart(p);
  const m = C.metrics(s, null, "1D", lastT); // half way through
  assert.ok(close(m.rvol, 1));
  assert.strictEqual(m.live, true);
  assert.strictEqual(C.metrics(s, null, "1D", lastT + 500).live, false);
});

t("a window longer than the history is flagged short, return is null", () => {
  const m = C.metrics(C.parseChart(yahoo("XLB", flat(10))), null, "3M", 0);
  assert.strictEqual(m.short, true);
  assert.strictEqual(m.ret, null);
});

t("risk appetite needs both sides and labels the gap", () => {
  assert.strictEqual(C.riskAppetite({ XLK: { flow: 1, dollarVol: 10 } }), null);
  const r = C.riskAppetite({ XLK: { flow: 3, dollarVol: 10 }, XLU: { flow: -1, dollarVol: 10 } });
  assert.strictEqual(r.label, "Risk-on");
  assert.strictEqual(C.riskAppetite({ XLK: { flow: -3, dollarVol: 10 }, XLU: { flow: 1, dollarVol: 10 } }).label, "Risk-off");
});

t("headline names the top two in and out", () => {
  const it = (name, group, ratio) => ({ name, m: { group, ratio } });
  const h = C.headline([it("Energy", "strong-in", 0.3), it("Tech", "in", 0.05), it("Banks", "in", 0.1), it("Utilities", "out", -0.08), it("Staples", "mixed", 0)], "this week");
  assert.strictEqual(h, "Money is moving into Energy and Banks, and out of Utilities this week.");
  assert.ok(C.headline([it("A", "mixed", 0)], "today").startsWith("No clear rotation"));
});

console.log("test-sectors: " + pass + " passed");
