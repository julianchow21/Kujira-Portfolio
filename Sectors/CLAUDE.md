# Sectors

Daily board of where money is moving across US stock market sectors. Static SPA, no build, dark only, installed as a Dock app (Safari, File, Add to Dock) from GitHub Pages.

## Files

- `index.html`, the whole app (shell, views, data layer, settings)
- `sectors-core.js`, pure maths (universe, parsing, metrics, groups, headline). UMD: global `SectorsCore` in the page, `require()` in tests. Never add DOM, fetch or storage to it
- `sw.js`, caches the shell for offline opens. `CACHE_NAME` must equal `kjr-sectors-` + `APP_VERSION`, and `CORE_ASSETS` must carry the same `?v=` string as the script tag in `index.html`
- `tests/test-sectors.js`, run `node Sectors/tests/test-sectors.js` (also in the root `npm test`)

## Data

- Yahoo daily bars (`interval=1d&range=6mo`) for 34 ETFs: SPY, the 11 SPDR sector ETFs, 22 industry ETFs. The universe lives in `SECTORS` in `sectors-core.js`
- Source order: own `proxyUrl` in Settings, else Trading's `mu_cfg.proxyUrl` (same origin), else public proxies. The Worker is Trading's `Trading/Worker/Yahoo Worker.js`, its `ALLOWED_ORIGINS` already covers GitHub Pages and `localhost:3807`. Its rate limit is per IP and symbol, so 34 symbols at 6 in parallel is fine
- The Worker URL is deliberately not hard-coded (public repo, its quota would serve any visitor)
- Public proxies are probed once with SPY, then only the first that answers is used. Expect them to be down
- Last good snapshot is kept in `kjr_sectors_snap`. A symbol that fails keeps its previous figures and is named in the notice, never silently dropped. Settings live in `kjr_sectors_cfg`

## Method (keep the How it works card in step)

- Flow score = Chaikin money flow over the window: sum(CLV x close x volume) / sum(close x volume), shown x100
- Net flow = the numerator in dollars. An estimate, not actual creations or redemptions
- Groups: inflow needs flow > 0 and beating SPY, outflow needs flow < 0 and lagging SPY, strong at |flow| >= 0.10, else mixed
- Rel vol = last session volume over the prior 20 sessions' average, divided by the elapsed share of the session while the market is open
- Risk appetite = pooled flow of cyclical sectors minus defensive ones, plus or minus 0.05 for Risk-on or Risk-off

## UI notes

- Tokens copied from Trading (dark only, `--accent:#2962FF`). Shell matches the other three apps, the workspace menu lists Sectors last
- Green and red diverging pair validated on `--bg2` (dataviz validator, worst CVD Delta E 11.6). Every coloured value also carries a sign and text
- Heat cells use white text: worst measured contrast 6.46:1 (`--text` failed at 4.35:1)
- Times in Singapore time, heat strip dates in New York session dates
- Version badge `APP_DISPLAY_VERSION` in `index.html`, bump with `APP_VERSION`, `CACHE_NAME` and the `?v=` strings together
