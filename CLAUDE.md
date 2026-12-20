# Portfolio monorepo

Monorepo of 4 static SPAs hosted on GitHub Pages. No framework, no bundler, no build step. Open any `.html` directly or serve from repo root. The site root `index.html` is a static launcher (Launcher v1.x, no script) with one card per app. Adding an app means adding its card, `tests/check-launcher.js` (in `npm test`) fails otherwise.

Backlog: Jira project FINANCE (https://julianchow21.atlassian.net/jira/software/projects/FINANCE/boards). Open work lives there, not in todo.md.

> Master rules also apply from `~/.assistant-control/AGENTS.md` (Julian's identity, formatting, workflow, skills, GitHub push, file naming, files and hygiene, version badge, UI quality standard). That file loads separately and is not duplicated here. This file covers repo-specific architecture, commands, constraints, and gotchas no agent could infer from filenames alone.

## Commands

- **Dev server:** `npx serve -l 3807 .` (launch config: `kjr-portfolio` in `.claude/launch.json`)
- **Node unit tests (core logic):** `node Portfolio/tests/test-core.js`
- **Release consistency check:** `node Portfolio/tests/check-release.js`, run before every ship. Asserts index.html script tags match sw.js CORE_ASSETS exactly (including `?v=` strings), sw.js CACHE_NAME equals `kjr-portfolio-` + APP_VERSION, and APP_VERSION agrees with APP_DISPLAY_VERSION
- **Browser unit tests (sortable):** open `Portfolio/tests/tests.html` in a browser
- `npm test` from `Portfolio/` chains 14 scripts in `Portfolio/package.json`, `tests/test-core.js` first and `tests/check-release.js` last, and the full order is in `Portfolio/CLAUDE.md`.
- No lint/typecheck/format scripts. `Portfolio/.eslintrc.json` exists but is not wired to any command.

## App boundaries

| App | Entrypoint | Key sources | Backend |
|-----|-----------|-------------|---------|
| **Portfolio/** | `index.html` | `Worker/app.js` (app logic), `Worker/kjr-core.js` (pure), `Worker/kjr-sortable.js` (drag sort) | Google Apps Script (`Worker/apps-script.gs`) |
| **Trading/** | `index.html` (all in one) | - | Cloudflare Worker (`Trading/Worker/`) for Yahoo proxy |
| **Forex/** | `index.html` (all in one) | `lib/kjr-format.js`, `lib/kjr-calendar.js` (vendored shared engines), `schema.sql` (Supabase) | Supabase (Phase 2) |
| **Sectors/** | `index.html` | `sectors-core.js` (pure maths, tested in Node) | Trading's Cloudflare Worker for Yahoo daily bars |

Every app has its own `CLAUDE.md` with architecture notes, gotchas, and design tokens. **Read the app's CLAUDE.md before modifying it.**

## Cross-app linkage

Since Portfolio v2.72, Trading v3.14 and Forex v0.15, all four apps share one navigation shell instead of the old `tb-tabs` pill switcher:

- Above 768 px, a 224 px sticky left sidebar (`.shell` grid of 224 px and 1fr) on a per-app `--sidebar` surface, with `--sidebar-dim` for small text on it (each app picks values that keep 4.5:1)
- At the top of the sidebar, a workspace switcher (`.ws-btn`, whale `../Portfolio/Worker/whale-icon.png`, "Kujira", app name ▾) opens `.ws-menu`. It lists Trading, Forex, Portfolio, Sectors in that fixed order as real anchors. The current app uses `href="./"` with `aria-current="page"`, the others use `../Trading/`, `../Forex/`, `../Portfolio/` or `../Sectors/`
- Each app's own nav sits below (Portfolio pages, Trading page sections with scroll-spy, Forex views), with Settings, a status line in words and the version badge in the sidebar footer
- At 768 px and below the sidebar hides and the top bar carries a second workspace button (`ws-btn-m`, `ws-menu-m`)
- Menus share one keyboard model: `aria-haspopup`, `aria-expanded`, arrow keys, Home and End, Esc returns focus, outside click closes

Each app keeps its own tokens, font, theme rules and CSP. If you change the shell in one app, update all four.

## Critical constraints

### kjr-core.js purity (Portfolio)
- **NEVER add DOM, localStorage, fetch, or any browser API call** to `Portfolio/Worker/kjr-core.js`.
- It is loaded as a global `<script src>` in `index.html` AND `require()`-d by Node tests. Side effects break either path.
- All app logic that touches the browser goes in `Worker/app.js` or `index.html`.

### apps-script.gs deployment (Portfolio)
- After **every** change to `Portfolio/Worker/apps-script.gs`, the Apps Script must be **re-deployed manually** at script.google.com (Deploy, Manage deployments, pencil, New version, Deploy).
- Skipping this step silently ships stale backend code.

### CSP (Portfolio)
- `index.html` meta CSP restricts `connect-src` to `script.google.com` and subdomains. Any new external fetch (new API, new CDN) needs a CSP update in `index.html:11`.

### kjrEscape for innerHTML (all data-storing apps)
- Every `innerHTML` interpolation of user or sheet data must use `kjrEscape`. Audit with: `grep -nE 'onclick="[^"]*\${' index.html`. Consult `SECURITY.md` audit checklist.

### Static HTML audit before release (SECURITY.md)
- SRI: Chart.js `<script>` tag must have `integrity` and `crossorigin="anonymous"`.
- No hardcoded Apps Script URL (`grep -i 'AKfycb' index.html` returns nothing).
- CSP meta tag present and match against live URL.

## Data safety rules (Portfolio & Forex)

These are hard-learned loss classes; every data-storing app must uphold them:

1. **Preview guard at the TOP of the flush.** Bail immediately on `localhost` or `file://`. Never clear dirty flags under the guard.
2. **Snapshot dirty-row IDs before any `await`.** Do not re-derive mid-sync; an in-flight user edit will drop rows.
3. **Sync by timestamp (server's), never by count.** Echo the server's own timestamp for optimistic concurrency.
4. **Never sync a local preview.** They carry fake timestamps and will overwrite real data.
5. **Backup before destructive bulk actions** (tag merge, CSV import overwrite), before the action runs.

## Portfolio app specifics

- `APP_VERSION` and `APP_DISPLAY_VERSION` live in `Portfolio/Worker/app.js:14-15`. Bump both on every deploy.
- `PHASE_2_TABS` hides locked tabs from the nav but their DOM markup remains intact; code is preserved, not deleted.
- Portfolio uses dark theme **default** with warm light opt-in. Forex has both dark and light themes with a toggle. Trading uses dark only. Don't apply one app's theme default to another.

## Trading app specifics

- `fitContent()` must be called inside `requestAnimationFrame` after `setData`, or it fits against the previous timeframe's layout.
- Multi-day intraday axis: check `tickMarkType`. `<=2` (Year/Month/DayOfMonth) shows date; `>=3` (Time) shows clock. Crosshair also shows date+time.
- `.topbar` has `z-index:100`; settings drawer is `z-index:201`.
- Trading's current price, header, and indicators are always driven by the 1m session (`lastCore`). The timeframe selector only changes the chart (`lastChart`). Do not wire header or alerts to `curTf`.
- Prefer `onclick =` over `addEventListener` for idempotent handler assignment (fixes listener stacking from `renderToggles` re-entrancy).

## Forex app specifics

- `currentUser()` is the only place that asks "who is this". It returns `{id:null}` today (local owner), a Supabase Auth user in Phase 2.
- `entitlement(feature)` is the paywall gate. It returns `true` for everything while single-user. Every paid-only feature must call it.
- `user_id` is a column on every table, but `sbBatchUpsert` only stamps it when `currentUser().id` exists, so **every Phase 1 row is written with `user_id` NULL**. Do not read this line as "rows carry a user id", they do not yet. Enabling the `own trades` RLS policies before backfilling would hide the entire journal. Run `Forex/migrations/phase2-user-id-backfill.sql` as the owner first, see `Forex/CLAUDE.md` for the cutover order. Phase 2 also swaps the anon key for the user JWT in `SB_HDR` (one line, marked in the file).
- `lib/kjr-format.js` and `lib/kjr-calendar.js` are vendored shared engines; configured, not forked.

## Insurance

- Merged into the Portfolio app as a live tab at v2.43 (03/07/2026). The old standalone `Insurance Module/` folder is retired, git holds its history. Policy register, premiums, renewals, protection adequacy, and a cash-value net-worth seam all live in `Portfolio/Worker/app.js`.

## Repo-specific workflow rules

These extend or override the master `CLAUDE.md` rules for this repo.

### Files and hygiene

- **No Backups/ folders.** Master rules forbid backup snapshots. If `Backups/` directories appear in this repo, delete them to Trash. Git history is the archive.
- **Point-in-time docs are disposable.** QA reports, gap reviews, and implementation specs get this footer when created: `*Disposable point-in-time doc. Delete once fully actioned (see CLAUDE.md).*` Delete them once actioned. Living docs (runbooks, SOPs, CLAUDE.md, AGENTS.md) stay.
- **Superseded Worker versions.** When vN+1 of a script or worker lands, delete vN.

### File naming

- Name every new file with a proper Title Case name, a version, and a short date in brackets: `Allocated Dog v1 (25 May).ext`.
- **Runtime files keep their exact name**, never rename them: `index.html`, `sw.js`, `manifest.webmanifest`, `whale-icon.png`, `kjr-core.js`, `apps-script.gs`, `CLAUDE.md`.

### Version badge

- Bump the version badge on every deploy. Each app has its own: Portfolio (`APP_DISPLAY_VERSION` in `Worker/app.js:15`), Trading (inline in `index.html`), Forex (inline in `index.html`). Match the badge version to the commit message version.

### GitHub push

- Confirm once per session, then push freely. Direct to `main`, no feature branches.
- Commit message format: `Portfolio v1.5 fix mobile sell grid overflow` (sub-project name + version + imperative description).
- End every commit with the attribution line for whichever model is running: `Co-Authored-By: <current model name> <noreply@anthropic.com>`

### Verify before done

- Open `.html` files in browser, check golden path plus edge cases. Cache-bust JS/CSS includes with `?v=<timestamp>` before verifying. Check browser console for zero errors.

## Files you should know about

- **Feature backlog:** `~/.assistant-control/tasks/todo.md` (private ignored path, **never** in a local file)
- Each app's `CLAUDE.md` (architecture, tabs, data layer, gotchas, design tokens)
- `Portfolio/Docs/QA SOP.md` (QA runbook, seed data instructions, invariants)
- `SECURITY.md` (threat model, audit checklist; run before each release)
- `README.md` (user-facing setup walkthrough)
- `.claude/` and `.wrangler/` are **gitignored**; don't rely on them being committed

## Conventions

- All apps use the Kujira design token system: `--bg/bg2/bg3/bg4`, `--text/text2/text3`, `--red/green/blue/amber`, `--accent`, `--radius`, `--glass*` (Portfolio, floating elements only since v2.39), `--surface-solid` (Portfolio dense tables)
- Portfolio dark theme default (`--accent:#2dd4bf` teal); warm light opt-in (`--bg:#F6F4EE`, `--accent:#0F6E56` deep teal). Trading uses dark only with `--accent:#2962FF` and `--accent2:#1565C0` (TradingView blue convention), `--radius:6px/--radius-lg:8px`. Forex has dark and light themes both with `--accent:#2dd4bf` (dark) and `--accent:#0d9488` (light).
