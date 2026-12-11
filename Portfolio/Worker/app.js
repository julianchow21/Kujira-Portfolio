/* Kujira Portfolio application logic.
   Extracted from index.html's inline <script> for CSP hardening (script-src
   drops 'unsafe-inline'). Loaded after Worker/kjr-core.js + kjr-sortable.js,
   same execution order as before. Inline event handlers are replaced by the
   delegated dispatcher in installEventDelegation(). */
/* ═══════════════════════════════════════════════════════════════════════
   KUJIRA PORTFOLIO — Finance Tracker
   Phase 1: skeleton, sync handshake, settings.
   Architecture mirrors Kujira Collectibles + Send Ops conventions.
   ═══════════════════════════════════════════════════════════════════════ */

// Keep APP_VERSION's major in step with APP_DISPLAY_VERSION: the first stamps
// backups/diagnostics/_meta, the second is the friendly topbar badge.
const APP_VERSION = 'v2.91';
const APP_DISPLAY_VERSION = 'v2.91 (11 Dec)';
const SCHEMA = 'kujira-portfolio';
/* Payload schema version. Increment when a breaking field rename or removal
   lands; add the migration fn to _MIGRATIONS in the DB section below. */
const SCHEMA_VERSION = 3;

/* Local storage keys */
const LK_DB        = 'kjr-pf-db-v1';
const LK_SYNC_URL  = 'kjr-pf-sync-url-v1';
const LK_SYNC_TS   = 'kjr-pf-sync-ts-v1';
const LK_SYNC_CONFIRMED_TS = 'kjr-pf-sync-confirmed-ts-v1'; // last server timestamp validated by this client
const LK_LAST_PULL = 'kjr-pf-last-pull-v1';
const LK_LAST_PULL_SRC = 'kjr-pf-last-pull-src-v1';  // 'server' if from doGet._savedAt or doPost.savedAt, else 'client'
const LK_RESET_SYNC_BLOCK = 'kjr-pf-reset-sync-block-v1'; // blocks automatic writes after a local-only reset until a pull or explicit push
const LK_LOSSY_SYNC_BLOCK = 'kjr-pf-lossy-sync-block-v1'; // old backend acknowledged a write after stripping/truncating data
const LK_SYNC_DIAGNOSTICS = 'kjr-pf-sync-diagnostics-v1'; // protected, bounded sync failure metadata only
const LK_UNSAVED   = 'kjr-pf-unsaved-v1'; // durable warning that the latest in-memory financial change did not reach protected storage
const LK_CLOUD_DIRTY = 'kjr-pf-cloud-dirty-v1'; // locally durable financial changes that have not reached the configured cloud
const LK_THEME     = 'kjr-pf-theme-v1';
const LK_PRIVACY   = 'kjr-pf-privacy-v1';   // blur all money figures (shoulder-surfing guard)
const LK_HERO_RANGE = 'kjr-pf-hero-range-v1'; // dashboard hero chart range (1M, 3M, YTD, 1Y, ALL), a per-device view preference only
const LK_PRICE_CACHE = 'kjr-pf-price-cache-v1'; // persisted separately so first paint uses last-known prices
const LK_VAULT     = 'kjr-pf-encrypted-vault-v1';
// Backend selection stays in harmless native metadata. NAS configuration,
// user cache, queue and recovery journal remain behind protectedStorage.
const LK_BACKEND_MODE = 'kjr-pf-backend-mode-v1';
const LK_NAS_CONFIG   = 'kjr-pf-nas-config-v1';
const LK_NAS_IMPORT_RECEIPT = 'kjr-pf-nas-import-receipt-v1';
const LK_NAS_PREFIX   = 'kjr-pf-nas-v1:';
const NAS_MODES       = new Set(['legacy', 'nas', 'legacy-readonly']);
/* The NAS candidate stays behind a local release gate until its durable
   reload, preview, and cancellation proofs have been reviewed. Controller
   tests still exercise the integration paths with synthetic doubles. */
const NAS_RELEASE_ENABLED = false;

/* Optional encrypted-at-rest storage. The facade stays synchronous for the
   existing app code by keeping an unlocked in-memory map, while kjr-vault.js
   serialises authenticated AES-GCM snapshots through one ordered async queue.
   Only sensitive values use the facade. Harmless preferences stay in native
   localStorage so the lock screen can retain the chosen theme. */
const _vaultManager = window.KjrVault ? window.KjrVault.createManager({
  storage: window.localStorage,
  crypto: window.crypto,
  envelopeKey: LK_VAULT,
  sensitiveKeys: [LK_DB, LK_SYNC_URL, LK_PRICE_CACHE, LK_NAS_CONFIG, LK_SYNC_DIAGNOSTICS],
  sensitivePrefixes: ['LK_DB_', LK_NAS_PREFIX],
  onError: err => {
    console.error('[vault] encrypted save failed', err);
    _markLocalUnsaved();
    setSyncStatus('failed', 'Encrypted local save failed. Keep this tab open and export a backup.');
    if (document.readyState !== 'loading') {
      showToast('Encrypted local save failed. Keep this tab open and export a backup before retrying.', 'error');
    }
  }
}) : null;
const protectedStorage = _vaultManager ? _vaultManager.storage : window.localStorage;

/* KjrNas refuses an unmarked storage facade. Keep a narrow adapter so the
   controller cannot accidentally be handed native storage. */
const nasProtectedStorage = Object.freeze({
  isProtectedStorage: true,
  getItem: key => protectedStorage.getItem(key),
  setItem: (key, value) => protectedStorage.setItem(key, value),
  removeItem: key => protectedStorage.removeItem(key)
});

/* NAS state is session-only apart from encrypted values written through the
   vault facade. Auth credentials and tokens are never persisted by the app. */
let _nasConfig = null;
let _nasController = null;
let _nasUserId = null;
let _nasReady = false;
let _nasAuthBusy = false;
let _nasAuthStep = 'signin';
let _nasFactorId = null;
let _nasEnrollment = null;
let _nasPendingCount = 0;
let _nasState = 'local';
let _nasLifecycleChain = Promise.resolve();
let _nasAppGeneration = 0;
let _nasSyncTimer = null;
let _nasLegacyReadonlyRaw = null;
let _nasReadonlyRestoring = false;
let _nasImportReceipt = null;
let _nasAuthSessionPresent = false;
let _nasConflictRetryReady = false;

/* Sync constants. PAYLOAD_HARD_CAP is a soft cap now the backend chunks large
   payloads across sheet cells (Worker/apps-script.gs writePayloadRaw_), it no
   longer reflects a single cell's 50,000-char limit. Kept well under Apps
   Script's own request-size ceiling. PAYLOAD_WARN_AT stays at 80% of the cap. */
const SYNC_DEBOUNCE_MS = 800;
const PAYLOAD_HARD_CAP = 400000;
const PAYLOAD_WARN_AT  = Math.round(PAYLOAD_HARD_CAP * 0.8);

/* Auto-refresh: poll prices every 60s while the tab is visible.
   Crypto runs every tick (trades 24/7). Stocks only run Monday-Friday SGT
   (covers SGX local hours + US pre/regular/post hours). FX runs alongside
   stocks since it's the same underlying provider. */
const AUTO_REFRESH_INTERVAL_MS = 60 * 1000;
const LK_AUTO_REFRESH = 'kjr-pf-auto-refresh-v1';   // user can disable in Settings

/* CPF default rates (% p.a.) for Oct-Dec 2026. Future projection rates are
   editable assumptions. Previously saved user rates are preserved. */
const CPF_DEFAULTS = {
  OA: 2.5, SA: 4.0, MA: 4.0, RA: 4.0,
  extraFirst60k: 1.0,       // +1% on first S$60k of combined balances
  extraFirst30kAge55: 1.0   // additional +1% on first S$30k from age 55
};


/* Age (whole years) on a given ISO date, from birthYear. Coarse: uses the
   year difference only, since we store birth year not full DOB. */
function _ageOnYear(year){
  const by = DB.settings && DB.settings.birthYear;
  if (!by) return null;
  return Number(year) - Number(by);
}


/* The set of pay-months to generate for, bounded by the salary start, an
   optional end date, and today (never future). Returns [] when salary is
   not configured. */
function _salaryPayMonths(){
  const sal = DB.settings && DB.settings.salary;
  if (!sal || !sal.grossMonthly || !sal.startDate) return { sal:null, months:[] };
  // QA low-priority: SG-local "today", matching _isoDateSG everywhere else,
  // not the device's own timezone. A payday-gating boundary this far off
  // (whole months) rarely flips on the UTC/SGT offset alone, but staying on
  // one convention avoids a day-boundary edge case for travelling users.
  const todayYM = _isoDateSG(new Date()).slice(0, 7);
  const startYM = sal.startDate.slice(0, 7);
  let endYM = sal.endDate ? sal.endDate.slice(0, 7) : todayYM;
  if (endYM > todayYM) endYM = todayYM;
  if (startYM > endYM) return { sal, months:[] };
  return { sal, months: _monthsBetween(startYM, endYM) };
}

/* ─── Auto-salary income entries ───────────────────────────────────────
   One income row per payday from salary start to today. Idempotent: keyed
   by (auto:'salary', period). Re-runs refresh amounts if the salary config
   changed, but never clobber an entry the user has edited (manualOverride). */
function generateAutoSalaryEntries(){
  const { sal, months } = _salaryPayMonths();
  if (!sal) return 0;
  if (!Array.isArray(DB.income)) DB.income = [];

  const byPeriod = {};
  DB.income.forEach(e => { if (e.auto === 'salary' && e.period) byPeriod[e.period] = e; });

  const today = _isoDateSG(new Date()); // QA low-priority: align with the rest of the app's SG-local convention
  let changed = 0;
  months.forEach(ym => {
    const [y, m] = ym.split('-').map(Number);
    const payday = getPayday(y, m);
    if (payday > today) return; // payday not reached
    const prev = byPeriod[ym];
    if (prev && prev.manualOverride) return; // user owns this row now

    const c = computeCpfContribution(sal.grossMonthly, _ageOnYear(y));
    const fields = {
      date:        payday,
      gross:       _round2(sal.grossMonthly),
      net:         c.net,
      employerCPF: c.employerCPF,
      employeeCPF: c.employeeCPF,
      source:      sal.employer || 'Salary',
      notes:       'Auto-generated from Settings',
      auto:        'salary',
      period:      ym
    };
    if (prev){
      const before = JSON.stringify(prev);
      Object.assign(prev, fields);
      if (JSON.stringify(prev) !== before) changed++;
    } else {
      DB.income.push(Object.assign({ id: uid('income') }, fields));
      changed++;
    }
  });
  return changed;
}

/* ─── Auto-CPF contribution entries ────────────────────────────────────
   For each salary payday, one cpfHistory contribution per account (OA/SA/MA)
   that receives a share. Idempotent: keyed by (auto:'cpf', period, account).
   Only runs below age 55. At 55+, RA/FRS routing is not automated.
   Existing entries and manual overrides are preserved. */
function generateAutoCpfEntries(){
  const { sal, months } = _salaryPayMonths();
  if (!sal) return { changed:0, skippedSenior:false };
  if (!Array.isArray(DB.cpfHistory)) DB.cpfHistory = [];

  const byKey = {};
  DB.cpfHistory.forEach(e => { if (e.auto === 'cpf' && e.period && e.account) byKey[e.period + '|' + e.account] = e; });

  // The typed CPF balance is an opening anchor that already bakes in every
  // contribution up to its date. Accrue only for paydays strictly after it,
  // so net worth grows forward without double-counting the statement figure.
  const anchor = _cpfAnchorDate();

  const today = _isoDateSG(new Date()); // QA low-priority: align with the rest of the app's SG-local convention
  let changed = 0, skippedSenior = false;
  months.forEach(ym => {
    const [y, m] = ym.split('-').map(Number);
    const payday = getPayday(y, m);
    if (payday > today) return;
    if (anchor && payday <= anchor) return;    // already inside the opening figure

    const c = computeCpfContribution(sal.grossMonthly, _ageOnYear(y));
    if (!c.allocated){ skippedSenior = true; return; }

    ['OA', 'SA', 'MA'].forEach(acct => {
      const amt = _round2(c.byAccount[acct] || 0);
      const key = ym + '|' + acct;
      const prev = byKey[key];
      if (prev && prev.manualOverride) return;
      if (amt <= 0){
        // No contribution for this account this month; nothing to create.
        return;
      }
      const fields = {
        date:    payday,
        type:    'contribution',
        account: acct,
        amount:  amt,
        source:  (sal.employer ? sal.employer + ' · ' : '') + _ymLabel(ym),
        notes:   'Auto-generated from salary',
        auto:    'cpf',
        period:  ym
      };
      if (prev){
        const before = JSON.stringify(prev);
        Object.assign(prev, fields);
        if (JSON.stringify(prev) !== before) changed++;
      } else {
        DB.cpfHistory.push(Object.assign({ id: uid('cpfHistory') }, fields));
        changed++;
      }
    });
  });

  // Drop any auto rows on/before the anchor (e.g. after the user re-enters a
  // newer statement). They are regenerable and already inside the typed
  // figure, so this is not user data loss. Manual edits are always kept.
  if (anchor){
    const before = DB.cpfHistory.length;
    DB.cpfHistory = DB.cpfHistory.filter(e => !(e.auto === 'cpf' && !e.manualOverride && String(e.date || '') <= anchor));
    changed += (before - DB.cpfHistory.length);
  }

  return { changed, skippedSenior };
}

/* ─── Auto CPF interest ────────────────────────────────────────────────
   Credits monthly interest on the running balance so the typed opening
   figure keeps growing on its own. Matches how CPF actually works: interest
   is computed MONTHLY on the lowest balance (this month's own contributions
   earn from next month), but credited ONCE A YEAR and compounded annually —
   it does NOT compound month to month. So we accumulate each year's monthly
   interest and post it as a single year-end credit per account, only for
   years that have fully ended. The current year's interest stays invisible
   until 31 Dec, exactly like the CPF statement. Base board rate per account,
   plus +1% on the first $60k of combined balances (OA capped at $20k in the
   pool) and +1% more on the first $30k from age 55; extra interest is paid
   into SA (under 55) or RA (55+), as CPF does. Fully derived — wiped and
   rebuilt each run, so a salary or rate change reactively re-flows. Keyed
   (auto:'cpfInt', period:'YYYY-12', account). Note: for an anchor set
   mid-year, that first part-year's credit only counts months after the
   anchor (pre-anchor monthly balances are unknown); re-anchoring against a
   fresh annual statement self-corrects. */
function _nextYM(ym){ let [y,m] = ym.split('-').map(Number); m++; if (m > 12){ m = 1; y++; } return y + '-' + String(m).padStart(2,'0'); }
function _lastDayOfMonthISO(y, m){ const d = new Date(y, m, 0).getDate(); return y + '-' + String(m).padStart(2,'0') + '-' + String(d).padStart(2,'0'); }

function generateAutoCpfInterest(){
  const anchor = _cpfAnchorDate();
  if (!anchor) return 0;                                   // need an opening anchor
  if (!Array.isArray(DB.cpfHistory)) DB.cpfHistory = [];
  const b = DB.cpfBalances || {};
  const opening = { OA:Number(b.OA)||0, SA:Number(b.SA)||0, MA:Number(b.MA)||0, RA:Number(b.RA)||0 };

  // Wipe prior auto interest after the anchor; rebuilt from scratch below.
  const startLen = DB.cpfHistory.length;
  DB.cpfHistory = DB.cpfHistory.filter(e => !(e.auto === 'cpfInt' && !e.manualOverride && String(e.date || '') > anchor));
  let changed = startLen - DB.cpfHistory.length;

  const anchorYM = anchor.slice(0,7);
  const today    = _isoDateSG(new Date()); // QA low-priority: align with the rest of the app's SG-local convention
  const firstYM  = _nextYM(anchorYM);
  // Whole months that have fully ended; a year is only credited once its
  // December is in this list (i.e. the year is genuinely over).
  const months = _monthsBetween(firstYM, today.slice(0,7))
    .filter(ym => { const [yy, mm] = ym.split('-').map(Number); return _lastDayOfMonthISO(yy, mm) <= today; });
  if (!months.length) return changed;

  const r   = DB.settings.cpfRates || {};
  const mo  = x => ((Number(x)||0) / 100) / 12;            // annual % -> monthly fraction
  const e60 = mo(r.extraFirst60k != null ? r.extraFirst60k : 1);
  const e30 = mo(r.extraFirst30kAge55 != null ? r.extraFirst30kAge55 : 1);

  // External (non-interest) movements per month after the anchor: auto salary
  // contributions and any manual top-ups. These are real principal and feed
  // the interest-earning base immediately (they just earn from next month).
  const ext = {};
  DB.cpfHistory.forEach(h => {
    if (h.auto === 'cpfInt') return;
    const d = String(h.date || '');
    if (d <= anchor) return;
    const ym = d.slice(0,7);
    (ext[ym] = ext[ym] || { OA:0, SA:0, MA:0, RA:0 });
    if (ext[ym][h.account] != null) ext[ym][h.account] += Number(h.amount) || 0;
  });

  // base = interest-earning principal: opening + contributions + interest
  // credited in PRIOR years. It deliberately excludes the current year's
  // accruing interest, so there is no month-to-month compounding within a year.
  const base = Object.assign({}, opening);
  if (ext[anchorYM]) ['OA','SA','MA','RA'].forEach(a => base[a] += ext[anchorYM][a] || 0);

  let yearAcc = { OA:0, SA:0, MA:0, RA:0 };                 // interest building up this calendar year

  months.forEach(ym => {
    const [y, m] = ym.split('-').map(Number);
    const age = _ageOnYear(y);
    // Monthly interest on the carried-in base (≈ lowest balance: excludes this
    // month's own contributions and the current year's accruing interest).
    ['OA','SA','MA','RA'].forEach(a => { yearAcc[a] = _round2(yearAcc[a] + (base[a]||0) * mo(r[a])); });

    // Extra interest (+1% on first $60k, +1% more on first $30k from 55). CPF
    // credits the extra earned on each account into THAT account, except OA's
    // extra which goes to SA (or RA from 55). The pool fills OA first (capped at
    // $20k), then SA, MA, RA. This apportions the extra per account rather than
    // dumping it all into one, so per-account balances track the statement. The
    // additional $30k band (55+) is credited wholly to RA per CPF rules.
    const oaInPool = Math.min(base.OA||0, 20000);
    let room = 60000;
    const takeFromPool = (bal) => { const t = Math.max(0, Math.min(bal||0, room)); room -= t; return t; };
    const poolOA = takeFromPool(oaInPool);
    const poolSA = takeFromPool(base.SA||0);
    const poolMA = takeFromPool(base.MA||0);
    const poolRA = takeFromPool(base.RA||0);
    const senior = (age != null && age >= 55);
    const oaExtraAcct = senior ? 'RA' : 'SA';   // OA's extra is never paid into OA
    yearAcc[oaExtraAcct] = _round2(yearAcc[oaExtraAcct] + poolOA * e60);
    yearAcc.SA = _round2(yearAcc.SA + poolSA * e60);
    yearAcc.MA = _round2(yearAcc.MA + poolMA * e60);
    yearAcc.RA = _round2(yearAcc.RA + poolRA * e60);
    if (senior){
      const pool = oaInPool + (base.SA||0) + (base.MA||0) + (base.RA||0);
      yearAcc.RA = _round2(yearAcc.RA + Math.min(pool, 30000) * e30);
    }

    // This month's contributions join the principal now (earn from next month).
    if (ext[ym]) ['OA','SA','MA','RA'].forEach(a => base[a] = (base[a]||0) + (ext[ym][a]||0));

    // Year-end: post the year's accumulated interest as one credit per account,
    // then fold it into the principal so it compounds into the next year.
    if (m === 12){
      const date = y + '-12-31';
      ['OA','SA','MA','RA'].forEach(a => {
        const amt = _round2(yearAcc[a]);
        if (amt <= 0) return;
        DB.cpfHistory.push({ id: uid('cpfHistory'), date, type:'interest', account:a,
          amount: amt, source:'CPF interest ' + y, notes:'Auto-generated annual interest', auto:'cpfInt', period: y + '-12' });
        changed++;
        base[a] = (base[a]||0) + amt;
      });
      yearAcc = { OA:0, SA:0, MA:0, RA:0 };
    }
  });
  // Any remaining yearAcc is the current, unfinished year — intentionally not
  // posted, so the balance only shows interest at year-end, like the statement.

  return changed;
}

/* ─── Auto salary deposit + discretionary split ────────────────────────
   When a salary account is set, each payday on/after salaryCashEnabledAt:
   deposit the SAVED share of take-home into that account, and log the rest
   as a 'Discretionary' expense (the part spent via an untracked account).
   Net worth grows by exactly the saved amount; the Income & spending savings rate reflects
   the true split. Idempotent: cash keyed (auto:'salaryCash', period+role),
   expense keyed (auto:'salaryCash', period). Never backfills before the
   enable date, so it cannot double-count the typed opening balance. Respects
   manualOverride on any row the user has since edited. */
function generateAutoSalaryCashEntries(){
  const { sal, months } = _salaryPayMonths();
  if (!sal) return 0;
  const s = DB.settings;
  const acctId = s.salaryAccountId;
  if (!acctId) return 0;                                   // automation off
  const acct = (DB.cash || []).find(c => c.id === acctId);
  if (!acct) return 0;                                     // account removed
  const enabledAt = s.salaryCashEnabledAt;
  if (!enabledAt) return 0;
  const savePct = Math.max(0, Math.min(100, Number(s.salarySavePct == null ? 50 : s.salarySavePct)));
  const acctCcy = acct.currency || 'SGD';

  // Optional spending account (e.g. UOB). When set, the FULL take-home lands in
  // the salary account, the non-saved share is transferred to the spending
  // account, then immediately withdrawn (assumed spent) so it nets to zero —
  // the money flow is visible without tracking individual purchases. When
  // unset, only the saved share is deposited.
  let discId = s.salaryDiscretionaryAccountId || '';
  const discAcct = discId ? (DB.cash || []).find(c => c.id === discId) : null;
  if (!discAcct || discId === acctId) discId = '';
  const useUob = !!discId;
  const discCcy = (discAcct && discAcct.currency) || 'SGD';

  if (!Array.isArray(DB.cashTxns)) DB.cashTxns = [];
  if (!Array.isArray(DB.expenses)) DB.expenses = [];
  const cashByKey = {}; DB.cashTxns.forEach(e => { if (e.auto === 'salaryCash' && e.period && e.role) cashByKey[e.period + '|' + e.role] = e; });
  const expByKey  = {}; DB.expenses.forEach(e => { if (e.auto === 'salaryCash' && e.period) expByKey[e.period] = e; });

  const today = _isoDateSG(new Date()); // QA low-priority: align with the rest of the app's SG-local convention
  let changed = 0;
  const keepKeys = {};   // period|role rows we (re)created this run
  const keepExpenses = {};
  const processed = {};

  const upsertCash = (ym, role, fields) => {
    keepKeys[ym + '|' + role] = true;
    const prev = cashByKey[ym + '|' + role];
    if (prev && prev.manualOverride) return;
    if (prev){ const b = JSON.stringify(prev); Object.assign(prev, fields); if (JSON.stringify(prev) !== b) changed++; }
    else { DB.cashTxns.push(Object.assign({ id: uid('cashTxns'), auto:'salaryCash', period:ym, role }, fields)); changed++; }
  };

  months.forEach(ym => {
    const [y, m] = ym.split('-').map(Number);
    const payday = getPayday(y, m);
    if (payday > today) return;        // payday not reached
    if (payday < enabledAt) return;    // before opt-in: leave to the opening balance
    processed[ym] = true;

    const c     = computeCpfContribution(sal.grossMonthly, _ageOnYear(y));
    const net   = _round2(c.net);
    const disc  = _round2(net - _round2(net * savePct / 100));
    const saved = _round2(net - disc);

    if (useUob){
      // 1) Full take-home into the salary account.
      if (net > 0)  upsertCash(ym, 'dep',   { type:'deposit',    cashAccountId:acctId, fromAccountId:'',     date:payday, amount:net,  currency:acctCcy, notes:'Salary take-home (auto)' });
      // 2) Move the spending share across to the spending account.
      if (disc > 0) upsertCash(ym, 'xfer',  { type:'transfer',   cashAccountId:discId, fromAccountId:acctId, date:payday, amount:disc, currency:acctCcy, notes:'To spending account (auto)' });
      // 3) Assume it is spent immediately, so the spending account nets to zero.
      if (disc > 0) upsertCash(ym, 'spend', { type:'withdrawal', cashAccountId:discId, fromAccountId:'',     date:payday, amount:disc, currency:discCcy, notes:'Discretionary — assumed spent (auto)' });
    } else {
      // No spending account: deposit only the saved share into the salary account.
      if (saved > 0) upsertCash(ym, 'save', { type:'deposit', cashAccountId:acctId, fromAccountId:'', date:payday, amount:saved, currency:acctCcy, notes:'Salary — saved ' + savePct + '% (auto)' });
    }

    // Discretionary expense (keeps the savings rate honest) — both modes.
    if (disc > 0){
      keepExpenses[ym] = true;
      const prev = expByKey[ym];
      if (!(prev && prev.manualOverride)){
        const fields = { date:payday, amount:disc, currency:acctCcy, category:'Discretionary', subcategory:'',
          merchant: useUob ? (discAcct.name || 'Spending') : 'Untracked', notes:'Auto: non-saved share of take-home',
          auto:'salaryCash', period:ym, role:'disc' };
        if (prev){ const b = JSON.stringify(prev); Object.assign(prev, fields); if (JSON.stringify(prev) !== b) changed++; }
        else { DB.expenses.push(Object.assign({ id: uid('expenses') }, fields)); changed++; }
      }
    }
  });

  // Prune stale auto cash rows for processed months whose role we didn't recreate
  // (e.g. after switching the spending account on/off). Manual edits are kept.
  const before = DB.cashTxns.length;
  DB.cashTxns = DB.cashTxns.filter(e =>
    !(e.auto === 'salaryCash' && processed[e.period] && !e.manualOverride && !keepKeys[e.period + '|' + e.role]));
  changed += (before - DB.cashTxns.length);
  const expensesBefore = DB.expenses.length;
  DB.expenses = DB.expenses.filter(e =>
    !(e.auto === 'salaryCash' && processed[e.period] && !e.manualOverride && !keepExpenses[e.period]));
  changed += (expensesBefore - DB.expenses.length);

  return changed;
}

/* Run both generators, persist if anything changed, and surface a note if
   55+ CPF was skipped. Safe to call on boot and after a salary save. */
let _seniorCpfNoticeShown = false;
function runSalaryEngine(opts){
  opts = opts || {};
  const incomeChanged = generateAutoSalaryEntries();
  const cpf = generateAutoCpfEntries();
  const cpfIntChanged = generateAutoCpfInterest();   // after contributions: interest compounds on them
  const cashChanged = generateAutoSalaryCashEntries();
  if (incomeChanged || cpf.changed || cpfIntChanged || cashChanged){
    saveData();
    if (opts.rerender) renderAll();
  }
  if (cpf.skippedSenior && opts.notify && !_seniorCpfNoticeShown){
    _seniorCpfNoticeShown = true;
    showToast('Salary income generated. Auto-CPF skipped for age 55+ because RA/FRS routing is not automated. Existing entries are kept, add contributions from your CPF statement.', 'info');
  }
  return { incomeChanged, cpfChanged: cpf.changed };
}

/* ═══════════════════════════════════════════════════════════════════════
   NAV — tab definitions in display order (the sidebar's order, Settings last)
   ═══════════════════════════════════════════════════════════════════════ */
const TABS = [
  { key:'dashboard',   label:'Dashboard',         icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/></svg>' },
  { key:'projections', label:'Projections',       icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1"/></svg>' },
  /* Explore holds the Chart Builder and the saved charts list. It sits in the sidebar's Overview group and in the phone's More sheet. Its own bar-chart icon, distinct from every other tab. */
  { key:'explore',     label:'Explore',           icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4v16h16"/><rect x="8" y="12" width="3" height="5" rx="1"/><rect x="14" y="7" width="3" height="10" rx="1"/></svg>' },
  { key:'stocks',      label:'Stocks',            icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>' },
  { key:'crypto',      label:'Crypto',            icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M9 8h4a2 2 0 1 1 0 4H9zm0 4h4.5a2 2 0 1 1 0 4H9zM10 6v2M10 16v2M13 6v2M13 16v2"/></svg>' },
  { key:'cash',        label:'Cash',              icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 10v4M18 10v4"/></svg>' },
  { key:'cpf',         label:'CPF',               icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l9 4v6c0 5-3.5 9-9 10-5.5-1-9-5-9-10V6z"/><path d="M9 12l2 2 4-4"/></svg>' },
  { key:'realestate',  label:'Real estate',       icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/></svg>' },
  { key:'insurance',   label:'Insurance',         icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l9 4v6c0 5-3.5 9-9 10-5.5-1-9-5-9-10V6z"/></svg>' },
  { key:'cashflow',    label:'Income & spending', icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7h13l-3-3M21 17H8l3 3"/></svg>' },
  { key:'board',       label:'Watchlist',         icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 5h18M3 12h18M3 19h18"/><circle cx="7" cy="5" r="1.6" fill="currentColor" stroke="none"/><circle cx="14" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="10" cy="19" r="1.6" fill="currentColor" stroke="none"/></svg>' },
  { key:'settings',    label:'Settings',          icon:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>' }
];

/* Phase 2 lock — tabs whose UI and renderers are parked while Phase 1 ships.
   Real markup stays in the DOM (preserved underneath), just hidden by the
   .phase2-locked class. To unblock a tab, remove it from this set. */
const PHASE_2_TABS = new Set([]);

/* Navigation groups. Desktop: the sidebar shows three groups, Settings sits in
   its footer. Phone: the bottom bar shows five areas. Overview and Plan go
   straight to a page (goes), Assets, Money and More open a sheet. A key that is
   parked in PHASE_2_TABS is left out at render time, and an area with no live
   page left disappears (More always stays, it also carries the theme switch,
   the guide and the app links). Every TABS key must sit in exactly one
   MOBILE_GROUPS entry, and in one NAV_GROUPS entry unless it is Settings. */
const NAV_GROUPS = [
  { key:'overview', label:'Overview', tabs:['dashboard', 'projections', 'explore'] },
  { key:'assets',   label:'Assets',   tabs:['stocks', 'crypto', 'cash', 'cpf', 'realestate', 'insurance'] },
  { key:'money',    label:'Money',    tabs:['cashflow', 'board'] }
];
const MOBILE_GROUPS = [
  { key:'overview', label:'Overview', icon:'dashboard',   tabs:['dashboard'], goes:'dashboard' },
  { key:'assets',   label:'Assets',   icon:'stocks',      tabs:['stocks', 'crypto', 'cash', 'cpf', 'realestate', 'insurance'] },
  { key:'money',    label:'Money',    icon:'cashflow',    tabs:['cashflow', 'board'] },
  { key:'plan',     label:'Plan',     icon:'projections', tabs:['projections'], goes:'projections' },
  { key:'more',     label:'More',     icon:'',            tabs:['explore', 'settings'], always:true }
];
/* Tabs that show a row count (sidebar and Assets sheet), and the DB list each one counts.
   CPF has no list, so no count. Deleted rows sit in the separate trash store and never count. */
const NAV_COUNT_TABLES = { stocks:'stocks', crypto:'crypto', cash:'cash', realestate:'realestate', insurance:'insurance' };
/* The + Add menu. Each item opens the existing add flow through openEntityModal(table),
   so table is an ENTITY_SCHEMAS key, and tab is the page the flow belongs to. A flow whose
   schema is missing is left out, and so is one whose page is parked in PHASE_2_TABS. */
const ADD_MENU_ITEMS = [
  { table:'stocks',     tab:'stocks',     label:'Add stock',        group:'assets' },
  { table:'stockTxns',  tab:'stocks',     label:'Record trade',     group:'assets' },
  { table:'crypto',     tab:'crypto',     label:'Add coin',         group:'assets' },
  { table:'cash',       tab:'cash',       label:'Add cash account', group:'assets' },
  { table:'realestate', tab:'realestate', label:'Add property',     group:'assets' },
  { table:'insurance',  tab:'insurance',  label:'Add policy',       group:'assets' },
  { table:'income',     tab:'cashflow',   label:'Add income',       group:'money' },
  { table:'expenses',   tab:'cashflow',   label:'Add expense',      group:'money' }
];

/* The live tabs of a group, in the group's order: known to TABS and not parked. */
function _groupTabKeys(group){
  return ((group && group.tabs) || []).filter(key => TABS.some(t => t.key === key) && !PHASE_2_TABS.has(key));
}

/* Which bottom-bar area owns a page. Empty when no area lists it, so nothing is marked active by mistake. */
function _mobileGroupForTab(key){
  const group = MOBILE_GROUPS.find(g => g.tabs.includes(key));
  return group ? group.key : '';
}

/* Row count beside a sidebar or sheet item. 0 for a tab without a counted list. */
function _navCount(key){
  const table = NAV_COUNT_TABLES[key];
  const list = table && DB ? DB[table] : null;
  return Array.isArray(list) ? list.length : 0;
}

/* The count as shown: empty (so the badge is hidden) when there is nothing to count. */
function _navCountLabel(count){
  const n = Math.floor(Number(count));
  return n > 0 ? String(n) : '';
}

/* The + Add menu as data. A flow needs its entity schema and a live page, and a trade needs a stock
   to belong to, so Record trade stays visible but disabled until the first stock exists. */
function _addMenuModel(){
  const hasStock = !!(DB && DB.stocks && DB.stocks.length);
  return ADD_MENU_ITEMS
    .filter(item => ENTITY_SCHEMAS[item.table] && !PHASE_2_TABS.has(item.tab))
    .map(item => ({ table:item.table, label:item.label, group:item.group, disabled:item.table === 'stockTxns' && !hasStock }));
}

function _tabLabel(key){
  const tab = TABS.find(t => t.key === key);
  return tab ? tab.label : key;
}

/* Empty states reuse a tab's own line icon (stroke follows currentColor) rather than an emoji. */
function _emptyIcon(key){
  const tab = TABS.find(t => t.key === key);
  return tab ? tab.icon : '';
}

function ensurePhase2Card(section, key){
  if (section.querySelector('.phase2-card')) return;
  const label = _tabLabel(key);
  const card = document.createElement('div');
  card.className = 'phase2-card';
  card.innerHTML =
    '<div class="page-head"><div class="ph-text">'
    + '<div class="page-title">' + kjrEscape(label) + ' <span class="phase-chip">Phase 2</span></div>'
    + '<div class="page-sub">Parked while Phase 1 ships.</div>'
    + '</div></div>'
    + '<div class="card"><div class="card-body"><div class="empty">'
    + '<div class="empty-icon">' + _emptyIcon(key) + '</div>'
    + '<div class="empty-title">Coming in Phase 2</div>'
    + '<div class="empty-sub">Phase 1 focus is Stocks, Real estate, Cash, CPF, Income &amp; spending, and Settings. The ' + kjrEscape(label) + ' code is preserved underneath and will return in Phase 2.</div>'
    + '</div></div></div>';
  section.insertBefore(card, section.firstChild);
}

/* ═══════════════════════════════════════════════════════════════════════
   DB — single source of truth, mirrors Kujira's pattern
   ═══════════════════════════════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════════════════════════════
   STOCKS COLUMN REGISTRY — drives the holdings table + the column manager.
   Each column: key, label(dc), defVis (default visible), cls, render(r,ctx).
   Symbol (sticky) and the row actions are fixed and live outside this list.
   `backend:true` marks columns that need the widened Apps Script price fields
   (day range, 52w range, volume); they render — until a redeploy populates them.
   ═══════════════════════════════════════════════════════════════════════ */
const STOCK_COLUMNS = [
  { key:'market', label:()=>'Market', cls:'tl', defVis:true,
    render:r => `<span class="tag ${r.s.market==='SGX'?'sgx':'us'}">${kjrEscape(r.s.market)}</span>` },
  { key:'sector', label:()=>'Sector', cls:'tl', defVis:false,
    render:r => {
      if (!r.s.sector) return '—';
      const cl = sectorClass(r.s.sector);
      const chip = cl ? ` <span class="sec-chip sec-${cl}" title="${cl} sector">${cl==='cyclical'?'Cycl':cl==='defensive'?'Def':'Sens'}</span>` : '';
      return kjrEscape(r.s.sector) + chip;
    } },
  { key:'shares', label:()=>'Shares', cls:'num', defVis:true,
    render:r => r.derived
      ? `${kjrEscape(r.shares)}<span class="hint" title="Derived from ${kjrEscape(r.derived.txnCount)} trade${r.derived.txnCount===1?'':'s'}"> ◆</span>`
      : `${kjrEscape(r.shares)}` },
  { key:'avgCost', label:()=>'Avg cost', cls:'num', defVis:true,
    render:r => fmtSgdOrNative(r.avgCost, r.ccy) },
  { key:'price', label:()=>'Price', cls:'num', defVis:true,
    render:r => r.priceSgd!=null
      ? `${fmtSgdOrNative(r.px.price, r.priceCcy || r.ccy)}${r.stale?' <span class="hint">(stale)</span>':''}${r.extLine}`
      : '<span class="price-stale">—</span>' },
  { key:'dayChange', label:dc=>`Day P&L (${dc})`, cls:'num', defVis:false,
    render:r => r.changeSgd!=null ? `<span class="${r.changeSgd>=0?'pos':'neg'}">${fmtSgdOrNative(r.px.change, r.priceCcy || r.ccy,{signed:true})}</span>` : '—' },
  { key:'dayChangePct', label:()=>'Day %', cls:'num pct', defVis:false,
    render:r => (r.px&&r.px.changePct!=null) ? `<span class="${r.px.changePct>=0?'pos':'neg'}">${fmtPct(r.px.changePct)}</span>` : '—' },
  { key:'prevClose', label:()=>'Prev close', cls:'num', defVis:false,
    render:r => r.prevCloseSgd!=null ? fmtSgdOrNative(r.px.previousClose, r.priceCcy || r.ccy) : '—' },
  { key:'dayRange', label:()=>'Day range', cls:'num', defVis:false, backend:true,
    // priceCcy is only set when px.price != null; fall back to the quote's own
    // currency, then the stock's, so ranges never render unconverted.
    render:r => (r.px&&r.px.dayLow!=null&&r.px.dayHigh!=null)
      ? `${fmtSgdOrNative(r.px.dayLow,r.priceCcy||r.px.currency||r.ccy)}–${fmtSgdOrNative(r.px.dayHigh,r.priceCcy||r.px.currency||r.ccy)}` : '—' },
  { key:'week52', label:()=>'52w range', cls:'num', defVis:false, backend:true,
    render:r => (r.px&&r.px.week52Low!=null&&r.px.week52High!=null)
      ? `${fmtSgdOrNative(r.px.week52Low,r.priceCcy||r.px.currency||r.ccy)}–${fmtSgdOrNative(r.px.week52High,r.priceCcy||r.px.currency||r.ccy)}` : '—' },
  { key:'pos52w', label:()=>'52w pos', cls:'num pct', defVis:false, backend:true,
    // Where the price sits in the 52w band: 0% = at the low, 100% = at the high.
    render:r => {
      const v = r.px ? rangePosition(r.px.price, r.px.week52Low, r.px.week52High) : null;
      return v!=null ? `<span title="0% = 52w low, 100% = 52w high">${(v*100).toFixed(0)}%</span>` : '—';
    } },
  { key:'vs200d', label:()=>'vs 200d avg', cls:'num pct', defVis:false, backend:true,
    render:r => {
      const f = r.px && r.px.fund;
      const v = f ? vsBaseline(r.px.price, f.sma200) : null;
      return v!=null ? `<span class="${v>=0?'pos':'neg'}">${v>=0?'▲':'▼'} ${Math.abs(v*100).toFixed(1)}%</span>` : '—';
    } },
  { key:'vs50d', label:()=>'vs 50d avg', cls:'num pct', defVis:false, backend:true,
    render:r => {
      const f = r.px && r.px.fund;
      const v = f ? vsBaseline(r.px.price, f.sma50) : null;
      return v!=null ? `<span class="${v>=0?'pos':'neg'}">${v>=0?'▲':'▼'} ${Math.abs(v*100).toFixed(1)}%</span>` : '—';
    } },
  { key:'volume', label:()=>'Volume', cls:'num', defVis:false, backend:true,
    render:r => (r.px&&r.px.volume!=null) ? Number(r.px.volume).toLocaleString('en-SG') : '—' },
  { key:'mv', label:dc=>`Market value (${dc})`, cls:'num', defVis:true,
    render:r => r.mv!=null ? fmtSgdOrNative(r.mv, 'SGD', {dp:0}) : '—' },
  { key:'cost', label:dc=>`Cost basis (${dc})`, cls:'num', defVis:false,
    render:r => r.cost != null ? fmtSgdOrNative(r.cost, 'SGD', {dp:0}) : '<span class="price-stale">— FX missing</span>' },
  { key:'pl', label:dc=>`P&L (${dc})`, cls:'num', defVis:true,
    render:r => r.pl!=null ? `<span class="${r.pl>=0?'pos':'neg'}">${_plArrow(r.pl)}${fmtSgdOrNative(r.pl, 'SGD', {dp:0,signed:true})}</span>` : '—' },
  { key:'plPct', label:()=>'P&L %', cls:'num pct', defVis:true,
    render:r => r.plPct!=null ? `<span class="${r.pl>=0?'pos':'neg'}">${fmtPct(r.plPct)}</span>` : '—' },
  { key:'realised', label:dc=>`Realised P&L (${dc})`, cls:'num', defVis:false,
    render:r => r.realisedSgd!=null ? `<span class="${r.realisedSgd>=0?'pos':'neg'}">${_plArrow(r.realisedSgd)}${fmtSgdOrNative(r.realisedSgd, 'SGD', {dp:0,signed:true})}</span>` : '—' },
  { key:'weight', label:()=>'Weight %', cls:'num pct', defVis:false,
    render:r => r.weight!=null ? r.weight.toFixed(1)+'%' : '—' },
  { key:'divIncome', label:dc=>`Dividend/yr (${dc})`, cls:'num', defVis:false,
    render:r => r.divAnnualSgd!=null ? fmtSgdOrNative(r.divAnnualSgd, 'SGD', {dp:0}) : '—' },
  { key:'divYoc', label:()=>'Yield on cost', cls:'num pct', defVis:false,
    render:r => r.divYoc!=null ? r.divYoc.toFixed(2)+'%' : '—' },
  { key:'divYield', label:()=>'Div yield', cls:'num pct', defVis:false,
    render:r => r.divYieldCur!=null ? r.divYieldCur.toFixed(2)+'%' : '—' },
  // Fundamentals come from the quoteSummary proxy (px.fund). ETFs and unfetched
  // symbols have no fund object — every cell falls back to the '—' token.
  { key:'peTtm', label:()=>'P/E', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.trailingPE!=null) ? f.trailingPE.toFixed(1) : '—'; } },
  { key:'peFwd', label:()=>'Fwd P/E', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.forwardPE!=null) ? f.forwardPE.toFixed(1) : '—'; } },
  { key:'pb', label:()=>'P/B', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.priceToBook!=null) ? f.priceToBook.toFixed(2) : '—'; } },
  { key:'beta', label:()=>'Beta', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.beta!=null) ? f.beta.toFixed(2) : '—'; } },
  { key:'payout', label:()=>'Payout', cls:'num pct', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.payoutRatio!=null) ? (f.payoutRatio*100).toFixed(0)+'%' : '—'; } },
  { key:'mktCap', label:()=>'Mkt cap', cls:'num', defVis:false, backend:true,
    render:r => {
      const f = r.px && r.px.fund;
      if (!f || f.marketCap == null) return '—';
      const ccy = f.currency || r.px.currency || r.ccy;
      return fmtCompactSgdOrNative(f.marketCap, ccy);
    } },
  { key:'updated', label:()=>'Updated', cls:'num muted', defVis:true,
    render:r => (r.px&&r.px.fetchedAt) ? relTime(r.px.fetchedAt) : '—' }
];
const STOCK_COL_LABEL = {
  market:'Market', sector:'Sector', shares:'Shares', avgCost:'Avg cost', price:'Price',
  dayChange:'Day P&L (position change)', dayChangePct:'Day change %', prevClose:'Prev close',
  dayRange:'Day range', week52:'52-week range', pos52w:'52-week range position',
  vs200d:'Price vs 200-day average', vs50d:'Price vs 50-day average', volume:'Volume',
  mv:'Market value', cost:'Cost basis', pl:'Unrealised P&L', plPct:'P&L %',
  realised:'Realised P&L', weight:'Portfolio weight %', divIncome:'Dividend income / yr',
  divYoc:'Dividend yield on cost', divYield:'Current dividend yield',
  peTtm:'P/E (trailing)', peFwd:'P/E (forward)', pb:'Price / book', beta:'Beta',
  payout:'Dividend payout %', mktCap:'Market cap', updated:'Updated'
};
/* ═══════════════════════════════════════════════════════════════════════
   WATCHLIST+ BOARD COLUMNS — a Yahoo-style customisable view over the same
   watchlist tickers. Cells read the watchlist row (w + px quote + px.fund).
   `backend:true` marks columns that need the widened Apps Script price fields.
   ═══════════════════════════════════════════════════════════════════════ */
const BOARD_COLUMNS = [
  { key:'companyName', label:()=>'Name', cls:'tl', defVis:false,
    render:r => (r.px && r.px.shortName) ? kjrEscape(r.px.shortName) : '—' },
  { key:'market', label:()=>'Market', cls:'tl', defVis:true,
    render:r => `<span class="tag ${r.w.market==='SGX'?'sgx':'us'}">${kjrEscape(r.w.market||'')}</span>` },
  { key:'sector', label:()=>'Sector', cls:'tl', defVis:true,
    render:r => {
      if (!r.w.sector) return '—';
      const cl = sectorClass(r.w.sector);
      const chip = cl ? ` <span class="sec-chip sec-${cl}" title="${cl} sector">${cl==='cyclical'?'Cycl':cl==='defensive'?'Def':'Sens'}</span>` : '';
      return kjrEscape(r.w.sector) + chip;
    } },
  { key:'price', label:()=>'Price', cls:'num', defVis:true,
    render:r => (r.px && r.px.price!=null)
      ? fmtSgdOrNative(r.px.price, r.ccy) + (isStale(r.px.fetchedAt,24)?' <span class="hint">(stale)</span>':'')
      : '<span class="price-stale">—</span>' },
  { key:'change', label:()=>'Change', cls:'num', defVis:true,
    render:r => (r.px && r.px.change!=null)
      ? `<span class="${r.px.change>=0?'pos':'neg'}">${fmtSgdOrNative(r.px.change, r.ccy,{signed:true})}</span>` : '—' },
  { key:'changePct', label:()=>'Change %', cls:'num pct', defVis:true,
    render:r => (r.px && r.px.changePct!=null)
      ? `<span class="${r.px.changePct>=0?'pos':'neg'}">${fmtPct(r.px.changePct)}</span>` : '—' },
  { key:'prevClose', label:()=>'Prev close', cls:'num', defVis:false,
    render:r => (r.px && r.px.previousClose!=null) ? fmtSgdOrNative(r.px.previousClose, r.ccy) : '—' },
  { key:'dayRange', label:()=>'Day range', cls:'num', defVis:true, backend:true,
    render:r => (r.px && r.px.dayLow!=null && r.px.dayHigh!=null)
      ? `${fmtSgdOrNative(r.px.dayLow, r.ccy)}–${fmtSgdOrNative(r.px.dayHigh, r.ccy)}` : '—' },
  { key:'week52', label:()=>'52w range', cls:'num', defVis:true, backend:true,
    render:r => (r.px && r.px.week52Low!=null && r.px.week52High!=null)
      ? `${fmtSgdOrNative(r.px.week52Low, r.ccy)}–${fmtSgdOrNative(r.px.week52High, r.ccy)}` : '—' },
  { key:'pos52w', label:()=>'52w pos', cls:'num pct', defVis:false, backend:true,
    render:r => { const v = r.px ? rangePosition(r.px.price, r.px.week52Low, r.px.week52High) : null;
      return v!=null ? `<span title="0% = 52w low, 100% = 52w high">${(v*100).toFixed(0)}%</span>` : '—'; } },
  { key:'volume', label:()=>'Volume', cls:'num', defVis:true, backend:true,
    render:r => (r.px && r.px.volume!=null) ? Number(r.px.volume).toLocaleString('en-SG') : '—' },
  { key:'mktCap', label:()=>'Mkt cap', cls:'num', defVis:true, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.marketCap!=null) ? fmtCompactSgdOrNative(f.marketCap, f.currency||r.px.currency||r.ccy) : '—'; } },
  { key:'peTtm', label:()=>'P/E', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.trailingPE!=null) ? f.trailingPE.toFixed(1) : '—'; } },
  { key:'peFwd', label:()=>'Fwd P/E', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.forwardPE!=null) ? f.forwardPE.toFixed(1) : '—'; } },
  { key:'pb', label:()=>'P/B', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.priceToBook!=null) ? f.priceToBook.toFixed(2) : '—'; } },
  { key:'beta', label:()=>'Beta', cls:'num', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.beta!=null) ? f.beta.toFixed(2) : '—'; } },
  { key:'payout', label:()=>'Payout', cls:'num pct', defVis:false, backend:true,
    render:r => { const f=r.px&&r.px.fund; return (f&&f.payoutRatio!=null) ? (f.payoutRatio*100).toFixed(0)+'%' : '—'; } },
  { key:'exchange', label:()=>'Exchange', cls:'tl', defVis:false,
    render:r => (r.px && r.px.exchange) ? kjrEscape(r.px.exchange) : '—' },
  { key:'target', label:()=>'Target', cls:'num', defVis:true,
    render:r => {
      const target = _wlTarget(r.w);
      if (target == null) return '—';
      const atTarget = (r.px && r.px.price!=null && r.px.price <= target);
      return fmtSgdOrNative(target, r.ccy) + (atTarget ? ' <span class="wl-hit">✓ At target</span>' : '');
    } },
  { key:'notes', label:()=>'Notes', cls:'tl', defVis:true,
    render:r => r.w.notes ? `<span class="wl-note" title="${kjrEscape(r.w.notes)}">${kjrEscape(r.w.notes)}</span>` : '' },
  { key:'updated', label:()=>'Updated', cls:'num muted', defVis:true,
    render:r => (r.px && r.px.fetchedAt) ? relTime(r.px.fetchedAt) : '—' }
];
const BOARD_COL_LABEL = {
  companyName:'Company name', market:'Market', sector:'Sector', price:'Price', change:'Day change',
  changePct:'Day change %', prevClose:'Prev close', dayRange:'Day range', week52:'52-week range',
  pos52w:'52-week range position', volume:'Volume', mktCap:'Market cap', peTtm:'P/E (trailing)',
  peFwd:'P/E (forward)', pb:'Price / book', beta:'Beta', payout:'Dividend payout %',
  exchange:'Exchange', target:'Target price', notes:'Notes', updated:'Updated'
};

/* ── Generic column manager ──────────────────────────────────────────────
   One tested code path drives both the Holdings table and the Watchlist+
   board. Each surface is a descriptor in COLSETS. Holdings keeps its old
   function names as thin wrappers so renderStocks/mergeDefaults stay intact. */
const COLSETS = {
  stocks: { reg: STOCK_COLUMNS, labels: STOCK_COL_LABEL, key:'stocksColumns',
            body:'stock-cols-body', modal:'stock-cols-modal', rerender:()=>renderStocks() },
  board:  { reg: BOARD_COLUMNS, labels: BOARD_COL_LABEL, key:'boardColumns',
            body:'board-cols-body', modal:'board-cols-modal', rerender:()=>renderBoard() }
};
function defaultCols(reg){ return reg.map(c => ({ key:c.key, visible: !!c.defVis })); }
/* Reconcile a stored column preference against the current registry: keep known
   keys in their saved order + visibility, append any new columns at their default,
   drop unknown keys. Mirrors how mergeDefaults de-risks schema evolution. */
function reconcileCols(stored, reg){
  const valid = new Set(reg.map(c => c.key));
  const out = [], seen = new Set();
  if (Array.isArray(stored)) stored.forEach(e => {
    if (e && valid.has(e.key) && !seen.has(e.key)){ out.push({ key:e.key, visible: e.visible !== false }); seen.add(e.key); }
  });
  reg.forEach(c => { if (!seen.has(c.key)){ out.push({ key:c.key, visible: !!c.defVis }); seen.add(c.key); } });
  return out;
}
/* Registry defs in the user's saved order, each carrying its current visibility. */
function orderedCols(setKey){
  const cs = COLSETS[setKey];
  const pref = reconcileCols(DB.settings && DB.settings[cs.key], cs.reg);
  const byKey = {}; cs.reg.forEach(c => byKey[c.key] = c);
  return pref.map(p => Object.assign({}, byKey[p.key], { visible: p.visible })).filter(c => c.key);
}
/* Holdings wrappers — preserve existing call sites (renderStocks, mergeDefaults, freshDB). */
function defaultStockColumns(){ return defaultCols(STOCK_COLUMNS); }
function reconcileStockColumns(stored){ return reconcileCols(stored, STOCK_COLUMNS); }
function orderedStockCols(){ return orderedCols('stocks'); }

/* Sort accessors, kept separate so the registry stays presentation-only.
   Each returns a raw comparable (number, string, or null). Money values
   compare in SGD so mixed-currency columns sort correctly. Null = no data,
   always sorts last regardless of direction. */
const STOCK_SORT_VALS = {
  symbol:       r => r.s.symbol || '',
  market:       r => r.s.market || '',
  shares:       r => r.shares,
  avgCost:      r => sgdOrNull(r.avgCost, r.ccy),
  price:        r => r.priceSgd,
  dayChange:    r => r.changeSgd,
  dayChangePct: r => (r.px && r.px.changePct != null) ? r.px.changePct : null,
  prevClose:    r => r.prevCloseSgd,
  dayRange:     r => (r.px && r.px.dayHigh != null) ? sgdOrNull(r.px.dayHigh, r.priceCcy || r.px.currency || r.ccy) : null,
  week52:       r => (r.px && r.px.week52High != null) ? sgdOrNull(r.px.week52High, r.priceCcy || r.px.currency || r.ccy) : null,
  volume:       r => (r.px && r.px.volume != null) ? r.px.volume : null,
  mv:           r => r.mv,
  cost:         r => r.cost,
  pl:           r => r.pl,
  plPct:        r => r.plPct,
  realised:     r => r.realisedSgd,
  weight:       r => r.weight,
  divIncome:    r => r.divAnnualSgd,
  divYoc:       r => r.divYoc,
  divYield:     r => r.divYieldCur,
  // Sector groups by cyclical/defensive/sensitive bucket first, then name,
  // so an asc sort clusters the classes together. Untagged sorts last (null).
  sector:       r => r.s.sector ? ((sectorClass(r.s.sector) || 'z') + '·' + r.s.sector) : null,
  pos52w:       r => r.px ? rangePosition(r.px.price, r.px.week52Low, r.px.week52High) : null,
  vs200d:       r => (r.px && r.px.fund) ? vsBaseline(r.px.price, r.px.fund.sma200) : null,
  vs50d:        r => (r.px && r.px.fund) ? vsBaseline(r.px.price, r.px.fund.sma50)  : null,
  peTtm:        r => (r.px && r.px.fund && r.px.fund.trailingPE  != null) ? r.px.fund.trailingPE  : null,
  peFwd:        r => (r.px && r.px.fund && r.px.fund.forwardPE   != null) ? r.px.fund.forwardPE   : null,
  pb:           r => (r.px && r.px.fund && r.px.fund.priceToBook != null) ? r.px.fund.priceToBook : null,
  beta:         r => (r.px && r.px.fund && r.px.fund.beta        != null) ? r.px.fund.beta        : null,
  payout:       r => (r.px && r.px.fund && r.px.fund.payoutRatio != null) ? r.px.fund.payoutRatio : null,
  mktCap:       r => (r.px && r.px.fund && r.px.fund.marketCap   != null)
                       ? sgdOrNull(r.px.fund.marketCap, r.px.fund.currency || r.px.currency || r.ccy) : null,
  updated:      r => (r.px && r.px.fetchedAt) || null
};
/* Header click cycle: asc → desc → clear. Unknown keys are ignored. */
function setStockSort(key){
  if (!STOCK_SORT_VALS[key]) return;
  const cur = DB.settings.stocksSort || {};
  DB.settings.stocksSort = cur.key !== key ? { key, dir:'asc' }
    : cur.dir === 'asc' ? { key, dir:'desc' }
    : { key:null, dir:null };
  _stocksPage = 0; saveData(); renderStocks();
}
function setWatchlistSort(key){
  const cur = DB.settings.watchlistSort || {};
  DB.settings.watchlistSort = cur.key !== key ? { key, dir:'asc' }
    : cur.dir === 'asc' ? { key, dir:'desc' }
    : { key:null, dir:null };
  saveData(); renderWatchlist();
}
function setInsuranceSort(key){
  const cur = DB.settings.insuranceSort || {};
  DB.settings.insuranceSort = cur.key !== key ? { key, dir:'asc' }
    : cur.dir === 'asc' ? { key, dir:'desc' }
    : { key:null, dir:null };
  saveData(); renderInsurance();
}

function freshDB(){
  return {
    stocks:       [],
    stockTxns:    [],
    watchlist:    [],
    crypto:       [],
    realestate:   [],
    cash:         [],
    cashTxns:     [],
    cpfBalances:  { OA:0, SA:0, MA:0, RA:0, updatedAt:null, anchorDate:null },
    cpfHistory:   [],
    income:       [],
    expenses:     [],
    snapshots:    [],
    insurance:    [],
    insuranceRiders: [],
    categories:   {
      income:  ['Salary', 'Bonus', 'Dividends', 'Rental', 'Side income', 'Refund', 'Other'],
      expense: ['Housing', 'Food', 'Transport', 'Utilities', 'Insurance', 'Healthcare', 'Entertainment', 'Shopping', 'Travel', 'Education', 'Personal', 'Tax', 'Other']
    },
    settings:     {
      baseCurrency: 'SGD',
      tabCurrency:  {},   // per-tab display overrides; defaults: stocks=USD, rest=SGD
      stocksColumns: defaultStockColumns(),  // holdings table columns: order + visibility
      stocksSort:    { key:null, dir:null },  // holdings table sort: column + asc|desc
      watchlistSort: { key:null, dir:null },  // watchlist sort: column + asc|desc
      insuranceSort: { key:null, dir:null },  // insurance register sort: column + asc|desc
      boardColumns:  defaultCols(BOARD_COLUMNS), // Watchlist+ board: column order + visibility
      boardSort:     { key:null, dir:null },  // Watchlist+ board sort: column + asc|desc
      fxRates:      { USDSGD: null, lastUpdated: null },
      fxOverrides:  { USDSGD: null },
      birthYear:    null,
      retirementAge: 65,
      expectedReturn: 6.0,
      inflationRate:  3.0,
      fireMultiple:   25,
      fireTarget:     null,
      cpfRates:       Object.assign({}, CPF_DEFAULTS),
      salary:         {
        employer:     '',
        grossMonthly: null,   // SGD, gross before CPF
        startDate:    null,   // 'YYYY-MM-DD'
        endDate:      null,   // 'YYYY-MM-DD' or null = ongoing
        annualBonus:  null,   // SGD lump (config only for now)
        bonusMonth:   null    // 1-12 (config only for now)
      },
      // Target asset allocation (% of net worth) + rebalancing tolerance.
      targets:        { stocks:0, cash:0, cpf:0, realestate:0, crypto:0 },
      rebalanceThreshold: 5,  // flag a class when it drifts > this many points off target
      // Emergency fund: how many SGD of cash you want parked as a safety net.
      efTarget:       null,
      // Salary allocation rules: how each payday's take-home is earmarked.
      // Each: { id, name, pct, dest }. Should sum to 100%.
      salaryRules:    [],
      // Salary auto-deposit: each payday, deposit `salarySavePct`% of take-home
      // into `salaryAccountId` and log the rest as a Discretionary expense.
      // `salaryCashEnabledAt` is stamped when the account is first set so the
      // deposits start from the next payday and never backfill the opening balance.
      salaryAccountId:     '',
      salarySavePct:       50,
      salaryCashEnabledAt: '',
      salaryDiscretionaryAccountId: '',   // optional spending account (e.g. UOB)
      // SG income tax estimate. Annual figure; monthly = annual / 12 (accrual, not PAYE).
      tax: {
        residency:       'resident',  // 'resident' | 'non-resident'
        totalReliefs:    1000,        // SGD. Default = earned income relief ($1,000).
        manualAnnualTax: null         // Override. Null = use computed estimate.
      },
      // Dashboard chart builder + saved charts + arrange order. Device-local
      // until D1; now DB-resident so they ride sync, export and import.
      // savedCharts: null = never seeded yet (seed the 3 defaults once on
      // next render); [] = user deliberately deleted every chart (never
      // re-seed); array = the charts themselves. Null and [] must stay
      // distinct so "delete everything" cannot look like "brand new".
      savedCharts:  null,
      chartBuilder: null,   // live chart-builder config, or null = use the built-in default
      dashLayout:   []      // dashboard card arrange order (widget ids)
    },
    _priceCache:  {},
    _meta:        { createdAt: new Date().toISOString(), appVersion: APP_VERSION }
  };
}

let DB = freshDB();

/* ═══════════════════════════════════════════════════════════════════════
   UTILITIES
   ═══════════════════════════════════════════════════════════════════════ */
function uid(prefix){ return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,8); }

function kjrEscape(s){
  if (s == null) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

/* ─── Sanitisation: defence-in-depth at every boundary ──────────────────
   ids: alnum + underscore + hyphen, 1-64 chars. Anything else is rejected.
   strings: trimmed, control chars stripped, length capped (default 500).
   numbers: coerced to finite float; non-finite returns null.
   These run in three places: on every form save (entityModalSave), on
   every read from the cloud (mergeDefaults), and before any data is
   interpolated into a JS context. Keeps a corrupted sheet from breaking
   the app, and stops an attacker who somehow writes to the sheet from
   landing an XSS via crafted ids or notes. */
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function kjrSafeId(s){
  if (s == null) return null;
  const v = String(s);
  return SAFE_ID_RE.test(v) ? v : null;
}
function kjrSafeString(s, maxLen){
  if (s == null) return '';
  const cap = maxLen || 500;
  let v = String(s);
  // Strip ASCII control chars (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, 0x7F).
  // Preserve tab/newline/CR so multi-line notes survive.
  v = v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  if (v.length > cap) v = v.slice(0, cap);
  return v;
}

/* Ticker/symbol format guard for stocks/watchlist/crypto Symbol fields.
   Letters, digits, dot, hyphen, 1-10 chars: covers plain tickers (AAPL),
   SGX codes (D05), dotted share classes (BRK.B), and common crypto tickers
   (WBTC). kjrEscape on render already neutralises HTML/script injection;
   this is a separate data-quality guard so garbage input never corrupts
   price lookups, CSV exports, or matching logic upstream of render. */
const TICKER_RE = /^[A-Za-z0-9.-]{1,10}$/;
function _isValidTicker(s){
  if (s == null) return false;
  return TICKER_RE.test(String(s));
}


/* Money formatter and the single currency-conversion point for the app.
   Values are stored and computed in SGD; fmt converts to the active display
   currency (the SGD/USD toggle) and labels accordingly. Pass opts.noConvert
   for a figure that is already in the display currency, or opts.currency to
   force a specific label without conversion. */
function fmt(n, opts){
  opts = opts || {};
  let v = Number(n);
  if (!isFinite(v)) return '—';
  let cur;
  if (opts.currency){
    cur = opts.currency;            // explicit label, value already in that ccy
  } else if (opts.noConvert){
    cur = displayCcy();
  } else {
    v = toDisplay(v, 'SGD');        // SGD figure → active display currency
    cur = displayCcy();
  }
  try {
    let s = new Intl.NumberFormat('en-SG', {
      style: 'currency', currency: cur,
      minimumFractionDigits: opts.dp != null ? opts.dp : 2,
      maximumFractionDigits: opts.dp != null ? opts.dp : 2
    }).format(v);
    // en-SG prints the home currency as a bare "$"; every other currency
    // already carries its prefix (US$, HK$, A$). Say S$ so the base is never ambiguous.
    if (cur === 'SGD') s = s.replace('$', 'S$');
    // opts.signed: prepend + on positive deltas so direction never relies on colour
    // alone (negatives already carry a minus). Used by change / P&L / realised cells.
    return (opts.signed && v > 0) ? '+' + s : s;
  } catch(_){ return (cur + ' ' + v.toFixed(2)); }
}

function fmtPct(n, dp){
  const v = Number(n);
  if (!isFinite(v)) return '—';
  // Trend arrow + sign so percentage direction is legible without colour (a11y).
  const arrow = v > 0 ? '▲ ' : v < 0 ? '▼ ' : '';
  return arrow + (v >= 0 ? '+' : '') + v.toFixed(dp != null ? dp : 2) + '%';
}

/* Plain percentage, no arrow and no forced sign (F9): for STATIC values that
   are not a change over time (a rate, an assumption, a target), where
   fmtPct's arrow+sign would misread as a trend delta. Genuine deltas (price
   change, P&L%, savings rate) keep using fmtPct above, untouched. */
function fmtPctPlain(n, dp){
  const v = Number(n);
  if (!isFinite(v)) return '—';
  return v.toFixed(dp != null ? dp : 2) + '%';
}

/* Same arrow-plus-sign-plus-colour rule as fmtPct, for the money-value P&L
   cells (fmt() with signed:true already adds the +, this just prepends the
   matching trend arrow so a colour-blind reader gets the same signal). */
function _plArrow(v){
  const n = Number(v);
  if (!isFinite(n)) return '';
  return n > 0 ? '▲ ' : n < 0 ? '▼ ' : '';
}

/* Compact money for huge figures (market cap): $3.21T, US$310.45B, $48.0M.
   Takes an SGD figure and follows the display-currency toggle like fmt(). */
function fmtCompact(n){
  let v = Number(n);
  if (!isFinite(v) || v <= 0) return '—';
  v = toDisplay(v, 'SGD');
  const cur = displayCcy() === 'USD' ? 'US$' : 'S$';
  if (v >= 1e12) return cur + (v/1e12).toFixed(2) + 'T';
  if (v >= 1e9)  return cur + (v/1e9).toFixed(2) + 'B';
  if (v >= 1e6)  return cur + (v/1e6).toFixed(1) + 'M';
  return cur + Math.round(v).toLocaleString('en-SG');
}

/* QA #Med-4: a bare date-only string ('YYYY-MM-DD', no time component) is
   parsed as UTC midnight by the Date constructor (ISO 8601 spec). Reading
   that back through LOCAL getters (getDate/getMonth/getFullYear, as
   fmtDateSG does below) then renders the PREVIOUS day in any UTC-negative
   timezone, e.g. new Date('2026-03-31') is 30 March local in New York.
   Full timestamps (updatedAt and friends, which carry a real time
   component) are unaffected by that pitfall and keep parsing normally,
   only the bare-date shape needs the manual local-midnight build below. */
function _parseDateOnlyLocal(s){
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(s);
}

function fmtDateSG(d){
  // DD/MM/YYYY per Singapore convention
  if (!d) return '';
  const dt = (d instanceof Date) ? d : _parseDateOnlyLocal(d);
  if (isNaN(dt.getTime())) return String(d);
  const dd = String(dt.getDate()).padStart(2,'0');
  const mm = String(dt.getMonth()+1).padStart(2,'0');
  return dd + '/' + mm + '/' + dt.getFullYear();
}

function relTime(d){
  if (!d) return 'never';
  const t = (d instanceof Date) ? d : new Date(d);
  if (isNaN(t.getTime())) return 'never';
  const s = Math.round((Date.now() - t.getTime()) / 1000);
  if (s < 5)   return 'just now';
  if (s < 60)  return s + 's ago';
  if (s < 3600) return Math.round(s/60) + 'm ago';
  if (s < 86400) return Math.round(s/3600) + 'h ago';
  return Math.round(s/86400) + 'd ago';
}

function showToast(msg, kind, action){
  const host = document.getElementById('toast-host');
  if (!host) return;
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  // Optional inline action (e.g. Undo). Built from nodes, never innerHTML, so
  // the message stays text-safe. An action toast lingers longer (8s) so the
  // affordance is actually reachable. The button is a real <button> (.toast-act
  // in index.html carries its focus ring), so the keyboard reaches it, and the
  // host is a polite live region, so the message is announced.
  const hasAction = !!(action && action.label && typeof action.fn === 'function');
  if (hasAction){
    const span = document.createElement('span'); span.textContent = msg;
    const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = action.label; btn.className = 'toast-act';
    btn.onclick = () => { try{ action.fn(); } finally { el.remove(); } };
    el.append(span, btn);
  } else {
    el.textContent = msg;
  }
  host.appendChild(el);
  let fadeTimer = 0, removeTimer = 0;
  const arm = ms => {
    clearTimeout(fadeTimer); clearTimeout(removeTimer);
    el.style.opacity = '';
    fadeTimer = setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; }, ms);
    removeTimer = setTimeout(() => el.remove(), ms + 400);
  };
  arm((action || kind === 'error') ? 8000 : 5000);
  if (hasAction){
    // A toast with an action holds still while the pointer or the keyboard focus is on it (someone tabbing to Undo
    // must not lose it mid-reach), and goes 3s after both have left.
    const hold = () => { clearTimeout(fadeTimer); clearTimeout(removeTimer); el.style.opacity = ''; };
    el.addEventListener('mouseenter', hold);
    el.addEventListener('focusin', hold);
    el.addEventListener('mouseleave', () => { if (!el.contains(document.activeElement)) arm(3000); });
    el.addEventListener('focusout', () => { if (!el.matches(':hover')) arm(3000); });
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   BACKEND BOUNDARY — legacy Apps Script or authenticated self-hosted NAS
   ═══════════════════════════════════════════════════════════════════════ */
function backendMode(){
  let mode = null;
  try { mode = window.localStorage.getItem(LK_BACKEND_MODE); } catch (_) {}
  return NAS_MODES.has(mode) ? mode : 'legacy';
}
function isNasMode(){ return backendMode() === 'nas'; }
function isLegacyReadonlyMode(){ return backendMode() === 'legacy-readonly'; }
function legacyBackendAllowed(){ return backendMode() === 'legacy'; }
function setBackendMode(mode){
  if (!NAS_MODES.has(mode)) throw new Error('Unsupported backend mode');
  window.localStorage.setItem(LK_BACKEND_MODE, mode);
}

function nasVaultReady(){
  return !!(_vaultManager && _vaultManager.isEnabled() && _vaultManager.isUnlocked()
    && nasProtectedStorage && nasProtectedStorage.isProtectedStorage === true);
}
function requireNasVault(){
  if (!nasVaultReady()) throw new Error('Device encryption must be enabled and unlocked before using NAS.');
}

function _nasBase64UrlDecode(value){
  const raw = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  if (!raw || raw.length > 8192 || /[^A-Za-z0-9+/=]/.test(raw)) throw new Error('Invalid NAS key');
  const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4);
  let binary;
  try {
    if (typeof atob === 'function') binary = atob(padded);
    else if (typeof Buffer !== 'undefined') binary = Buffer.from(padded, 'base64').toString('binary');
    else throw new Error('base64 unavailable');
  } catch (_) { throw new Error('Invalid NAS key'); }
  try {
    const bytes = Array.from(binary, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    return decodeURIComponent(bytes);
  } catch (_) { throw new Error('Invalid NAS key'); }
}

function nasJwtRole(anonKey){
  const parts = String(anonKey || '').split('.');
  if (parts.length !== 3) throw new Error('NAS key must be a JWT');
  let payload;
  try { payload = JSON.parse(_nasBase64UrlDecode(parts[1])); } catch (_) { throw new Error('NAS key must be a JWT'); }
  if (!payload || payload.role !== 'anon') throw new Error('NAS key role must be anon');
  return 'anon';
}

/* Validate before any config write. Only this origin is accepted, and only an
   anon JWT is accepted. In particular, service_role is never usable here.
   The decoded role is only a local misconfiguration guard. Supabase's server
   signature checks, authentication, and the controller's owner/AAL2 RPC
   boundary remain authoritative. */
function validateNasConfig(value){
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('NAS config is invalid');
  const names = Object.keys(value);
  if (names.some(k => k !== 'url' && k !== 'anonKey')) throw new Error('NAS config is invalid');
  const origin = location.origin;
  if (!origin || origin === 'null' || value.url !== origin) throw new Error('NAS URL must be this origin');
  const anonKey = typeof value.anonKey === 'string' ? value.anonKey.trim() : '';
  if (!anonKey || anonKey.length > 4096) throw new Error('NAS anon key is invalid');
  nasJwtRole(anonKey);
  return { url: origin, anonKey };
}

function readNasConfig(){
  requireNasVault();
  const raw = nasProtectedStorage.getItem(LK_NAS_CONFIG);
  if (!raw) return null;
  let value;
  try { value = JSON.parse(raw); } catch (_) { throw new Error('NAS config is invalid'); }
  return validateNasConfig(value);
}

function writeNasConfig(anonKey){
  _assertNasWriteAllowed();
  requireNasVault();
  const config = validateNasConfig({ url: location.origin, anonKey });
  // The anon key is only ever written through the encrypted exact key.
  nasProtectedStorage.setItem(LK_NAS_CONFIG, JSON.stringify(config));
  return config;
}

function createNasClient(config){
  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    throw new Error('The pinned Supabase client did not load');
  }
  // Do not substitute config.url here. The browser origin is the trust
  // boundary, and persistSession:false keeps auth material in memory only.
  // The local JWT role check below is not signature verification. Supabase's
  // server auth and the controller's owner/AAL2 RPC checks are authoritative.
  return window.supabase.createClient(location.origin, config.anonKey, {
    auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false }
  });
}

function createNasController(){
  if (!isNasMode()) throw new Error('NAS backend is not active');
  if (!NAS_RELEASE_ENABLED) throw new Error('NAS candidate is disabled pending local release review');
  requireNasVault();
  if (!window.KjrNas || typeof window.KjrNas.createController !== 'function'
      || !window.KjrMigration || typeof window.KjrMigration.planLegacyImport !== 'function') {
    throw new Error('The NAS support scripts did not load');
  }
  const config = readNasConfig();
  if (!config) throw new Error('NAS is not configured');
  const client = createNasClient(config);
  _nasConfig = config;
  _nasController = window.KjrNas.createController({
    client,
    storage: nasProtectedStorage,
    migration: window.KjrMigration,
    encryption: _vaultManager,
    isLocalPreview
  });
  return _nasController;
}

function nasUserKey(userId, suffix){
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(userId || ''))) {
    throw new Error('NAS identity is invalid');
  }
  if (!/^(app-db|price-cache|queue|recovery|records|cursor)$/.test(String(suffix || ''))) {
    throw new Error('NAS cache key is invalid');
  }
  return LK_NAS_PREFIX + userId + ':' + suffix;
}

function _nasCachePayload(db){
  const source = db || {};
  const { _priceCache, ...rest } = source;
  return rest;
}
function _assertNasWriteAllowed(){
  if (isLocalPreview()) throw new Error('NAS writes are disabled in local preview');
}
function persistNasAppDb(db, state){
  _assertNasWriteAllowed();
  if (!_nasUserId) throw new Error('NAS identity is not ready');
  requireNasVault();
  const cacheState = state === 'pending-stage' || state === 'queued' || state === 'synced'
    ? state : 'pending-stage';
  nasProtectedStorage.setItem(nasUserKey(_nasUserId, 'app-db'), JSON.stringify({
    version: 1,
    state: cacheState,
    db: _nasCachePayload(db)
  }));
  return true;
}
function readNasAppDb(){
  if (!_nasUserId) return null;
  requireNasVault();
  const raw = nasProtectedStorage.getItem(nasUserKey(_nasUserId, 'app-db'));
  if (!raw) return null;
  let value;
  try { value = JSON.parse(raw); } catch (_) { throw new Error('NAS app cache is invalid'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('NAS app cache is invalid');
  if (value.version === 1 && value.db && typeof value.db === 'object' && !Array.isArray(value.db)) {
    return {
      state: value.state === 'pending-stage' || value.state === 'queued' || value.state === 'synced'
        ? value.state : 'pending-stage',
      db: value.db
    };
  }
  /* A pre-envelope cache is read only as a recovery candidate. It is never
     treated as a confirmed server snapshot. */
  return { state: 'pending-stage', db: value };
}
async function _flushNasProtectedStorage(){
  if (!_vaultManager || typeof _vaultManager.flush !== 'function') return true;
  try {
    await _vaultManager.flush();
    return true;
  } catch (error) {
    _markLocalUnsaved();
    console.error('[nas] encrypted cache flush failed', error);
    return false;
  }
}
function persistNasPriceCache(db){
  _assertNasWriteAllowed();
  if (!_nasUserId) throw new Error('NAS identity is not ready');
  requireNasVault();
  nasProtectedStorage.setItem(nasUserKey(_nasUserId, 'price-cache'), JSON.stringify((db && db._priceCache) || {}));
  return true;
}
function readNasPriceCache(){
  if (!_nasUserId) return {};
  requireNasVault();
  const raw = nasProtectedStorage.getItem(nasUserKey(_nasUserId, 'price-cache'));
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return {}; }
}

function _nasErrorCode(error){ return error && typeof error.code === 'string' ? error.code : ''; }
function _nasConflict(error){ return /CAS|CONFLICT|VERSION|USER_CHANGED/.test(_nasErrorCode(error)); }
function _nasStatus(state, detail){
  _nasState = state;
  setSyncStatus(state, detail);
  setNasConflictActions(state === 'conflict');
  renderBackendBanner();
}

/* Every NAS mutation shares one lifecycle queue. A rejected operation is
   consumed on the queue so a later explicit action can continue, while the
   returned promise still lets its caller report the original failure. */
function _nasEnqueue(task){
  const run = _nasLifecycleChain.catch(() => {}).then(() => task());
  _nasLifecycleChain = run.catch(() => {});
  return run;
}

/* Save a recovery cache before staging, then wait for both the encrypted
   cache and the controller queue to become durable. The pending-stage marker
   is what lets the next authenticated boot recover a stage that failed after
   the app-db write. */
function saveNasLocal(){
  const appGeneration = _nasAppGeneration;
  if (isLocalPreview()) {
    _nasStatus('local', 'Preview, NAS writes are disabled');
    _markLocalUnsaved();
    return false;
  }
  if (!_nasReady || !_nasController || !_nasUserId || !nasVaultReady()) {
    _nasStatus('failed', 'NAS is not authenticated or the device vault is locked');
    return false;
  }
  let snapshot;
  let priceCache;
  try {
    snapshot = JSON.parse(JSON.stringify(_nasCachePayload(DB)));
    priceCache = JSON.parse(JSON.stringify(DB._priceCache || {}));
  }
  catch (_) {
    _markLocalUnsaved();
    _nasStatus('failed', 'NAS snapshot could not be prepared safely');
    return false;
  }
  const revision = ++_localSaveRevision;
  _markLocalUnsaved();
  const run = _nasEnqueue(async () => {
    try {
      if (appGeneration !== _nasAppGeneration) return false;
      persistNasAppDb(snapshot, 'pending-stage');
      persistNasPriceCache({ _priceCache: priceCache });
      if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be saved');
      if (appGeneration !== _nasAppGeneration) return false;
      const state = await _nasController.stage(snapshot);
      if (appGeneration !== _nasAppGeneration) return false;
      _nasPendingCount = state && Array.isArray(state.operations) ? state.operations.length : 0;
      persistNasAppDb(snapshot, _nasPendingCount ? 'queued' : 'synced');
      persistNasPriceCache({ _priceCache: priceCache });
      if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
      if (appGeneration !== _nasAppGeneration) return false;
      if (!_clearLocalUnsaved(revision)) return false;
      _nasStatus(_nasPendingCount ? 'queued' : 'synced', _nasPendingCount
        ? _nasPendingCount + ' change' + (_nasPendingCount === 1 ? '' : 's') + ' queued for NAS sync'
        : 'NAS queue is clear');
      return true;
    } catch (error) {
      _markLocalUnsaved();
      if (appGeneration !== _nasAppGeneration) return false;
      _nasStatus(_nasConflict(error) ? 'conflict' : 'failed', _nasConflict(error)
        ? 'NAS conflict, local desired state is still queued'
        : 'NAS stage failed, local desired state is retained for recovery');
      return false;
    }
  });
  _activeLocalSave = run;
  run.finally(() => { if (_activeLocalSave === run) _activeLocalSave = null; }).catch(() => {});
  return run;
}

function scheduleNasFlush(){
  if (_nasSyncTimer) clearTimeout(_nasSyncTimer);
  _nasSyncTimer = setTimeout(() => {
    _nasSyncTimer = null;
    flushNasNow().catch(() => {});
  }, SYNC_DEBOUNCE_MS);
}

async function flushNasNow(){
  if (isLocalPreview()) {
    _nasStatus('local', 'Preview, NAS sync is disabled');
    return false;
  }
  if (!isNasMode() || !_nasReady || !_nasController || !_nasUserId) {
    _nasStatus('failed', 'NAS is not authenticated');
    return false;
  }
  const run = _nasEnqueue(async () => {
    _nasStatus('syncing', 'Syncing encrypted NAS queue');
    const result = await _nasController.flush();
    _nasPendingCount = Number(result && result.queued) || 0;
    if (_nasPendingCount) {
      _nasStatus('queued', _nasPendingCount + ' change' + (_nasPendingCount === 1 ? '' : 's') + ' remain queued');
    } else {
      persistNasAppDb(DB, 'synced');
      persistNasPriceCache(DB);
      if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
      _nasStatus('synced', 'NAS snapshot synced');
    }
    return true;
  });
  try {
    return await run;
  } catch (error) {
    _nasStatus(_nasConflict(error) ? 'conflict' : 'failed', _nasConflict(error)
      ? 'NAS conflict, queued changes were retained'
      : 'NAS sync failed, queued changes were retained');
    return false;
  }
}

function restoreLegacyReadonly(reason){
  if (_nasReadonlyRestoring) return false;
  _nasReadonlyRestoring = true;
  try {
    const raw = _nasLegacyReadonlyRaw;
    if (raw) {
      // Restore the exact bytes captured at read-only boot. This is the only
      // protected legacy key written by this path, and it is not a new value.
      protectedStorage.setItem(LK_DB, raw);
      DB = mergeDefaults(JSON.parse(raw));
      _localBase = _cloneLocalValue(localPersistPayload());
    } else {
      DB = freshDB();
      _localBase = _cloneLocalValue(localPersistPayload());
    }
    renderAll();
    setSyncStatus('local', 'Read-only rollback, edits are not saved');
    showToast((reason || 'Edit') + ' was reverted, this rollback view is read-only.', 'error');
  } catch (_) {
    showToast('Read-only rollback could not restore the saved local snapshot.', 'error');
  } finally {
    _nasReadonlyRestoring = false;
  }
  return false;
}

function denyReadonlyMutation(action){
  if (!isLegacyReadonlyMode()) return false;
  restoreLegacyReadonly(action || 'Edit');
  return true;
}

/* ═══════════════════════════════════════════════════════════════════════
   PERSISTENCE — local storage immediate, cloud debounced
   ═══════════════════════════════════════════════════════════════════════ */
/* Build the canonical financial payload. Quotes are excluded here because
   they are transient and can exhaust the main storage budget, but a capped
   last-known copy is persisted separately under LK_PRICE_CACHE. `_backup` is
   an export envelope marker, never canonical portfolio data. */
let _localUnsavedInMemory = false;
let _cloudDirtyInMemory = false;
function _markLocalUnsaved(){
  _localUnsavedInMemory = true;
  try { localStorage.setItem(LK_UNSAVED, '1'); } catch (_) {}
}
function _clearLocalUnsaved(revision){
  if (revision != null && revision !== _localSaveRevision) return false;
  try {
    localStorage.removeItem(LK_UNSAVED);
    _localUnsavedInMemory = false;
    return true;
  } catch (_) {
    _localUnsavedInMemory = true;
    return false;
  }
}
function _hasLocalUnsaved(){
  if (_localUnsavedInMemory) return true;
  try { return localStorage.getItem(LK_UNSAVED) === '1'; } catch (_) { return true; }
}
function _markCloudDirty(){
  _cloudDirtyInMemory = true;
  try { localStorage.setItem(LK_CLOUD_DIRTY, '1'); } catch (_) {}
}
function _clearCloudDirty(revision){
  if (revision != null && revision !== _localSaveRevision) return false;
  try {
    localStorage.removeItem(LK_CLOUD_DIRTY);
    _cloudDirtyInMemory = false;
    return true;
  } catch (_) {
    _cloudDirtyInMemory = true;
    return false;
  }
}
function _hasCloudDirty(){
  if (_cloudDirtyInMemory) return true;
  try { return localStorage.getItem(LK_CLOUD_DIRTY) === '1'; } catch (_) { return true; }
}
function _stripBackupMetadata(value){
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { _backup, _savedAt, lastSeenRemoteAt, ...canonical } = value;
  return canonical;
}
function localPersistPayload(){
  const { _priceCache, ...rest } = DB;
  return _stripBackupMetadata(rest);
}

/* Three-way local merge. Each tab keeps the last LK_DB value it observed as
   its base. Before a full-blob write, changes made in this tab are merged with
   changes already written by another tab. Arrays of records merge by `id`,
   including deletions. Plain objects merge by key. When both tabs change the
   same value, the later operation wins and the losing value is stashed by
   saveLocal(), so a conflict is recoverable rather than silently erased. */
let _localBase = null;
let _localConflictSeq = 0;
function _cloneLocalValue(value){
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
function _sameLocalValue(a, b){
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (_) { return false; }
}
function _localIdMap(arr){
  if (!Array.isArray(arr)) return null;
  const map = new Map();
  for (const row of arr){
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.id == null || row.id === '') return null;
    const id = String(row.id);
    if (map.has(id)) return null;
    map.set(id, row);
  }
  return map;
}
function _recordLocalConflict(conflicts, path, local, incoming, preferLocal){
  conflicts.push({
    path: path || '(root)',
    winner: preferLocal ? 'later local save' : 'later storage event',
    losingValue: _cloneLocalValue(preferLocal ? incoming : local)
  });
}
function _mergeLocalValue(base, local, incoming, path, preferLocal, conflicts){
  if (_sameLocalValue(local, incoming)) return _cloneLocalValue(local);
  if (_sameLocalValue(local, base)) return _cloneLocalValue(incoming);
  if (_sameLocalValue(incoming, base)) return _cloneLocalValue(local);

  if (Array.isArray(local) && Array.isArray(incoming)){
    const baseArr = Array.isArray(base) ? base : [];
    const bm = _localIdMap(baseArr), lm = _localIdMap(local), im = _localIdMap(incoming);
    // Record arrays merge by stable id. Primitive/config arrays are one value,
    // because inventing element identity would turn reorders into corruption.
    if (lm && im && bm){
      const preferred = preferLocal ? local : incoming;
      const secondary = preferLocal ? incoming : local;
      const ids = [];
      preferred.concat(secondary, baseArr).forEach(row => {
        const id = String(row.id);
        if (!ids.includes(id)) ids.push(id);
      });
      const out = [];
      ids.forEach(id => {
        const hasB = bm.has(id), hasL = lm.has(id), hasI = im.has(id);
        const b = bm.get(id), l = lm.get(id), i = im.get(id);
        const rowPath = (path || '(root)') + '[' + id + ']';
        if (!hasL && !hasI) return;
        if (!hasB){
          if (hasL && hasI){
            if (_sameLocalValue(l, i)) out.push(_cloneLocalValue(l));
            else {
              _recordLocalConflict(conflicts, rowPath, l, i, preferLocal);
              out.push(_cloneLocalValue(preferLocal ? l : i));
            }
          } else out.push(_cloneLocalValue(hasL ? l : i));
          return;
        }
        if (!hasL){
          if (_sameLocalValue(i, b)) return; // local-only deletion
          _recordLocalConflict(conflicts, rowPath, undefined, i, preferLocal);
          if (!preferLocal) out.push(_cloneLocalValue(i));
          return;
        }
        if (!hasI){
          if (_sameLocalValue(l, b)) return; // incoming-only deletion
          _recordLocalConflict(conflicts, rowPath, l, undefined, preferLocal);
          if (preferLocal) out.push(_cloneLocalValue(l));
          return;
        }
        out.push(_mergeLocalValue(b, l, i, rowPath, preferLocal, conflicts));
      });
      return out;
    }
    _recordLocalConflict(conflicts, path, local, incoming, preferLocal);
    return _cloneLocalValue(preferLocal ? local : incoming);
  }

  const baseObj = base && typeof base === 'object' && !Array.isArray(base);
  const localObj = local && typeof local === 'object' && !Array.isArray(local);
  const incomingObj = incoming && typeof incoming === 'object' && !Array.isArray(incoming);
  if (localObj && incomingObj && (baseObj || base == null)){
    const b = baseObj ? base : {};
    const out = {};
    const keys = new Set(Object.keys(b).concat(Object.keys(local), Object.keys(incoming)));
    keys.forEach(key => {
      const merged = _mergeLocalValue(b[key], local[key], incoming[key], path ? path + '.' + key : key, preferLocal, conflicts);
      if (merged !== undefined) out[key] = merged;
    });
    return out;
  }

  _recordLocalConflict(conflicts, path, local, incoming, preferLocal);
  return _cloneLocalValue(preferLocal ? local : incoming);
}
function mergeConcurrentLocalState(base, local, incoming, preferLocal){
  const conflicts = [];
  const value = _mergeLocalValue(base || {}, local || {}, incoming || {}, '', !!preferLocal, conflicts);
  return { value, conflicts };
}
function _readStoredLocalPayload(){
  try {
    const raw = protectedStorage.getItem(LK_DB);
    return raw ? JSON.parse(raw) : null;
  } catch (_) { return null; }
}
function _stashLocalConflicts(conflicts){
  if (!conflicts || !conflicts.length) return null;
  const key = 'LK_DB_CONFLICT_' + Date.now() + '_' + (++_localConflictSeq);
  try {
    protectedStorage.setItem(key, JSON.stringify({ createdAt: new Date().toISOString(), conflicts }));
    showToast('Another tab changed the same entry. The later change won and the earlier value was stashed for recovery.', 'error');
    return key;
  } catch (err) {
    console.error('[local merge] could not stash same-entry conflict', err);
    showToast('Another tab changed the same entry. The later change won, but the recovery copy could not be stored.', 'error');
    return null;
  }
}

/* Resilient local save. If the quota is exceeded we shed disposable data in
   order (snapshot history) and retry, so a full disk can never silently drop
   your holdings, cash, CPF, or trades. */
function _writeLocalPayload(payload, conflicts, opts){
  opts = opts || {};
  if (localStorage.getItem(LK_RESET_SYNC_BLOCK) && !opts.allowResetRestore) return false;
  const attempts = [
    () => JSON.stringify(payload),
    () => { // thin snapshots to the most recent 180 days
      const p = _cloneLocalValue(payload);
      if (Array.isArray(p.snapshots) && p.snapshots.length > 180) p.snapshots = p.snapshots.slice(-180);
      return JSON.stringify(p);
    }
  ];
  for (let i = 0; i < attempts.length; i++){
    try {
      const serialised = attempts[i]();
      protectedStorage.setItem(LK_DB, serialised);
      _localBase = JSON.parse(serialised);
      _stashLocalConflicts(conflicts);
      if (i > 0) showToast('Saved. Trimmed old history to fit local storage.', 'success');
      // Persist price cache separately so the first paint on reload uses last-known prices
      try { protectedStorage.setItem(LK_PRICE_CACHE, JSON.stringify(DB._priceCache || {})); } catch (_) {}
      return true;
    } catch (e) {
      if (e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || '')) && i < attempts.length - 1) {
        continue; // try a leaner payload
      }
      console.error('localStorage write failed', e);
      _markLocalUnsaved();
      setSyncStatus('failed', 'Local save failed. Keep this tab open and export a backup.');
      showToast('Local save failed: ' + (e && e.message ? e.message : e) + '. Keep this tab open and export a backup before retrying.', 'error');
      return false;
    }
  }
  return false;
}

function saveLocal(opts){
  opts = opts || {};
  if (isNasMode()) return saveNasLocal();
  if (isLegacyReadonlyMode()) return restoreLegacyReadonly('Local save');
  // A reset is a local deletion broadcast. Until a valid cloud pull restores
  // the primary blob, no stale tab may recreate LK_DB from its old in-memory
  // copy. The pull path uses the narrow allowResetRestore bypass only after it
  // has validated the remote schema and payload.
  if (localStorage.getItem(LK_RESET_SYNC_BLOCK) && !opts.allowResetRestore) return false;
  const priceCache = DB._priceCache;
  const local = localPersistPayload();
  const stored = _readStoredLocalPayload();
  const merged = stored
    ? mergeConcurrentLocalState(_localBase || stored, local, stored, true)
    : { value: _cloneLocalValue(local), conflicts: [] };
  DB = mergeDefaults(merged.value);
  DB._priceCache = Object.assign({}, priceCache || {}, DB._priceCache || {});
  return _writeLocalPayload(localPersistPayload(), merged.conflicts, { allowResetRestore: !!opts.allowResetRestore });
}

/* Returns true (loaded), false (nothing stored, genuinely empty), or the
   string 'corrupt' (something was stored but JSON.parse failed). Callers
   MUST branch on 'corrupt' separately from false: false is safe to treat as
   "seed an empty DB", but 'corrupt' means there was recoverable data that
   must not be silently overwritten (see boot()). */
function loadLocal(){
  // NAS boot is owner-gated and must not inspect the untouched legacy blob.
  if (isNasMode()) return false;
  let raw;
  try {
    raw = protectedStorage.getItem(LK_DB);
    if (isLegacyReadonlyMode()) _nasLegacyReadonlyRaw = raw || null;
    if (!raw) return false;
    const obj = JSON.parse(raw);
    DB = mergeDefaults(obj);
    _localBase = _cloneLocalValue(localPersistPayload());
    // Restore last-known prices so first paint shows market value, not cost basis
    try {
      const pc = protectedStorage.getItem(LK_PRICE_CACHE);
      if (pc) DB._priceCache = Object.assign({}, JSON.parse(pc), DB._priceCache);
    } catch (_) {}
    return true;
  } catch (e) {
    console.error('localStorage read failed', e);
    // Stash the raw corrupt string under its own key rather than letting the
    // caller overwrite LK_DB with an empty DB. The stashed copy is the only
    // remaining path to recovery (manual inspection, or a future "recover"
    // UI), so keep it even if the stash itself fails for some reason.
    if (raw){
      try {
        const stashKey = 'LK_DB_CORRUPT_' + Date.now();
        protectedStorage.setItem(stashKey, raw);
        console.warn('[loadLocal] corrupt DB stashed at', stashKey);
      } catch (stashErr) {
        console.error('[loadLocal] failed to stash corrupt DB', stashErr);
      }
    }
    return 'corrupt';
  }
}

/* Forward-only schema migrations. Add entries here when a breaking field rename
   or removal ships — key is the version being migrated TO.
   Example (not active): _MIGRATIONS[2] = db => { db.newField = db.oldField; delete db.oldField; return db; }
   Currently at v1 — no migrations needed yet; the infrastructure is the deliverable. */
const _MIGRATIONS = {
  /* v2: one-time reset of display-currency preferences. The per-tab header
     toggle persisted a USD override on whichever tab it was tapped on, so
     non-stock tabs stuck on USD. Clear the overrides and pin the base to SGD
     so the scheme is: SGD everywhere, USD only on Stocks. The toggle still
     works afterwards — this just resets the accumulated overrides once. */
  2: db => {
    const settings = Object.assign({}, db.settings);
    settings.tabCurrency = {};
    settings.baseCurrency = 'SGD';
    return Object.assign({}, db, { settings });
  },
  /* v3: CPF history amounts are now uniformly signed (withdrawals negative,
     contributions/interest positive). Older rows may hold a positive
     "withdrawal" amount from before entityModalSave started normalising the
     sign, flip those once. Already-negative or non-withdrawal rows pass
     through unchanged (-Math.abs is idempotent). */
  3: db => {
    if (!Array.isArray(db.cpfHistory)) return db;
    const cpfHistory = db.cpfHistory.map(h => {
      if (h && h.type === 'withdrawal' && h.amount != null){
        const amt = Number(h.amount);
        if (isFinite(amt)) return Object.assign({}, h, { amount: -Math.abs(amt) });
      }
      return h;
    });
    return Object.assign({}, db, { cpfHistory });
  }
};

function _runMigrations(db){
  const v = Number(db.schemaVersion) || 0;
  if (v >= SCHEMA_VERSION) return db;
  let out = Object.assign({}, db);
  for (let from = v; from < SCHEMA_VERSION; from++){
    const fn = _MIGRATIONS[from + 1];
    if (fn) out = fn(out);
  }
  return out;
}

/* Defensive merge so old payloads pick up new top-level keys when we ship features.
   Also re-validates ids on every list-typed table — a corrupted sheet or hostile
   payload cannot land an id like "x'); evil(); //" that would break event-delegation
   downstream. Items with invalid ids get a fresh uid() so they're still recoverable. */
const _LIST_TABLES = ['stocks','stockTxns','watchlist','crypto','realestate','cash','cashTxns','cpfHistory','income','expenses','snapshots','trash','insurance','insuranceRiders'];

/* Date-typed fields per list table (per ENTITY_SCHEMAS), used to sanitise
   calendar-invalid dates (e.g. 2026-02-30) coming from the cloud or an
   import. The row is kept, only the bad date is nulled, so a corrupted
   sheet or a hostile payload cannot silently misrepresent a date as valid
   downstream (fmtDateSG, sorting, salary/CPF engines). */
const _DATE_FIELDS_BY_TABLE = {
  stocks: ['divExDate', 'divPayDate'],
  stockTxns: ['date'],
  cash: ['asOf'],
  cashTxns: ['date'],
  cpfHistory: ['date'],
  income: ['date'],
  expenses: ['date'],
  insurance: ['premiumDue']
};
let _sanitiseInvalidDateCount = 0;   // recovered-date counter, reset per mergeDefaults() run

function _copySafeOwnObject(source){
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const out = {};
  const descriptors = Object.getOwnPropertyDescriptors(source);
  Object.keys(descriptors).forEach(key => {
    const descriptor = descriptors[key];
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') return;
    if (Object.prototype.hasOwnProperty.call(descriptor, 'value')) out[key] = descriptor.value;
  });
  return out;
}

function _sanitiseList(arr, table){
  if (!Array.isArray(arr)) return [];
  const dateFields = _DATE_FIELDS_BY_TABLE[table];
  // QA #Med-3: number-typed sheet fields were interpolated into innerHTML
  // unescaped (e.g. shares, crypto amount), trusting them to already be
  // numbers. A corrupt sheet or hostile payload could smuggle HTML through
  // one instead. ENTITY_SCHEMAS is the single source of truth for which
  // fields are numeric, coerce every one of them here so nothing downstream
  // (renderers, net worth, snapshots) ever sees an uncoerced value again.
  // Blank/absent stays untouched, several numeric fields are meaningfully
  // optional (e.g. divPerShare "leave blank for non-payers"), only a
  // present-but-invalid value (a string, NaN, Infinity) gets clamped to 0.
  // The one exception is a Watchlist target price: a target of zero or below,
  // blank (also only spaces) or not a number is no target, so it becomes null
  // (as the Edit form saves it and _wlTarget reads it) and can never print as
  // a US$0.00 target. An absent or null target stays as it is.
  const schema = ENTITY_SCHEMAS[table];
  const numericFields = schema ? schema.fields.filter(f => f.type === 'number').map(f => f.key) : null;
  return arr.map(item => {
    const safe = _copySafeOwnObject(item);
    if (!safe) return null;
    if (table === 'trash') safe.data = _copySafeOwnObject(safe.data) || {};
    if (!kjrSafeId(safe.id)) safe.id = uid(table);
    if (dateFields){
      dateFields.forEach(k => {
        if (safe[k] && !kjrValidDate(safe[k])){ safe[k] = null; _sanitiseInvalidDateCount++; }
      });
    }
    if (numericFields){
      numericFields.forEach(k => {
        const v = safe[k];
        if (table === 'watchlist' && k === 'targetPrice'){ if (v !== undefined && v !== null) safe[k] = _wlTarget(safe); return; }
        if (v === null || v === undefined || v === '') return;
        const n = Number(v);
        safe[k] = isFinite(n) ? n : 0;
      });
    }
    return safe;
  }).filter(Boolean);
}

function mergeDefaults(loaded){
  const base = freshDB();
  const canonical = (loaded && typeof loaded === 'object') ? _stripBackupMetadata(loaded) : {};
  const safe = _runMigrations(canonical);
  const out  = Object.assign({}, base, safe);
  out.settings   = Object.assign({}, base.settings, safe.settings || {});
  out.settings.cpfRates    = Object.assign({}, base.settings.cpfRates,    (safe.settings && safe.settings.cpfRates) || {});
  out.settings.fxRates     = Object.assign({}, base.settings.fxRates,     (safe.settings && safe.settings.fxRates)  || {});
  out.settings.fxOverrides = Object.assign({}, base.settings.fxOverrides, (safe.settings && safe.settings.fxOverrides) || {});
  out.settings.salary      = Object.assign({}, base.settings.salary,      (safe.settings && safe.settings.salary)      || {});
  out.settings.tabCurrency = Object.assign({}, base.settings.tabCurrency, (safe.settings && safe.settings.tabCurrency) || {});
  out.settings.stocksColumns = reconcileStockColumns(safe.settings && safe.settings.stocksColumns);
  const _ss = (safe.settings && safe.settings.stocksSort) || {};
  out.settings.stocksSort = {
    key: typeof _ss.key === 'string' ? _ss.key : null,
    dir: (_ss.dir === 'asc' || _ss.dir === 'desc') ? _ss.dir : null
  };
  out.settings.boardColumns = reconcileCols(safe.settings && safe.settings.boardColumns, BOARD_COLUMNS);
  const _bs = (safe.settings && safe.settings.boardSort) || {};
  out.settings.boardSort = {
    key: typeof _bs.key === 'string' ? _bs.key : null,
    dir: (_bs.dir === 'asc' || _bs.dir === 'desc') ? _bs.dir : null
  };
  out.settings.targets     = Object.assign({}, base.settings.targets,     (safe.settings && safe.settings.targets)     || {});
  // salaryRules is an array; keep loaded value if it is one, else default.
  out.settings.salaryRules = Array.isArray(safe.settings && safe.settings.salaryRules)
    ? safe.settings.salaryRules : base.settings.salaryRules.slice();
  out.settings.tax = Object.assign({}, base.settings.tax, (safe.settings && safe.settings.tax) || {});
  // D1: saved charts / chart-builder state / dash layout, now DB-resident.
  // savedCharts and chartBuilder: null is meaningful (see freshDB comment),
  // so only coerce a non-null, non-array/non-object stray value back to null.
  // dashLayout must be an array; anything else falls back to the default.
  const _sc = safe.settings && safe.settings.savedCharts;
  out.settings.savedCharts = (_sc === null || Array.isArray(_sc)) ? _sc : (out.settings.savedCharts ?? null);
  const _cb = safe.settings && safe.settings.chartBuilder;
  out.settings.chartBuilder = (_cb === null || (_cb && typeof _cb === 'object')) ? _cb : (out.settings.chartBuilder ?? null);
  out.settings.dashLayout = Array.isArray(safe.settings && safe.settings.dashLayout)
    ? safe.settings.dashLayout : base.settings.dashLayout.slice();
  out.categories = Object.assign({}, base.categories, safe.categories || {});
  out.cpfBalances = Object.assign({}, base.cpfBalances, safe.cpfBalances || {});
  // Migration: pre-anchor data has updatedAt but no anchorDate. Treat the last
  // save as the anchor so the typed figure stays put and only grows forward.
  if (!out.cpfBalances.anchorDate && out.cpfBalances.updatedAt) out.cpfBalances.anchorDate = String(out.cpfBalances.updatedAt).slice(0,10);
  _sanitiseInvalidDateCount = 0;
  _LIST_TABLES.forEach(t => { out[t] = _sanitiseList(out[t], t); });
  if (_sanitiseInvalidDateCount > 0) console.warn('mergeDefaults: nulled ' + _sanitiseInvalidDateCount + ' calendar-invalid date field(s) from loaded data');
  if (!out._priceCache || typeof out._priceCache !== 'object') out._priceCache = {};
  out.schemaVersion = SCHEMA_VERSION;
  return out;
}

/* Single entry point for "I changed something, persist + sync".
   Mirrors Kujira's saveData() debounce pattern. */
let _syncTimer = null;
let _activeLocalSave = null;
let _localSaveRevision = 0;
function _scheduleCloudAfterLocalSave(revision){
  if (revision != null && revision !== _localSaveRevision) return false;
  if (_syncTimer) clearTimeout(_syncTimer);
  if (!getSyncUrl()) { setSyncStatus('local'); return true; }
  _markCloudDirty();
  if (localStorage.getItem(LK_RESET_SYNC_BLOCK)) {
    setSyncStatus('failed', 'Cloud writes paused after local reset. Pull from cloud to restore, or use explicit Push to cloud.');
    return true;
  }
  if (localStorage.getItem(LK_LOSSY_SYNC_BLOCK)) {
    setSyncStatus('failed', 'Cloud writes paused because the backend may not preserve every submitted field. Export a backup, check the latest Apps Script, review field limits if current, then Push to cloud before Pull.');
    return true;
  }
  // Null the flag the moment the debounce actually fires, not just when a
  // newer saveData() cancels it. Without this, _syncTimer stays truthy
  // forever after the first save in a session (setTimeout doesn't self-clear
  // its own id), which would make any "is a save still pending" check below
  // (see pullFromRemote, #High-1) fire on every pull rather than only while
  // a save is genuinely in flight.
  _syncTimer = setTimeout(() => { _syncTimer = null; pushToRemote(); }, SYNC_DEBOUNCE_MS);
  setSyncStatus('syncing'); // visual feedback before debounce fires
  return true;
}
function saveData(){
  if (_vaultManager && typeof _vaultManager.isBusy === 'function' && _vaultManager.isBusy()) {
    ++_localSaveRevision;
    _markLocalUnsaved();
    if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
    setSyncStatus('failed', 'Encryption is changing. Keep this tab open and save again when it finishes.');
    showToast('Encryption is changing. Your edit is still in this tab, save again when it finishes.', 'error');
    return false;
  }
  if (isNasMode()) {
    const saved = saveLocal();
    if (!saved || typeof saved.then !== 'function') return saved;
    return saved.then(ok => {
      if (ok) scheduleNasFlush();
      return ok;
    });
  }
  if (isLegacyReadonlyMode()) {
    denyReadonlyMutation('Save');
    return false;
  }
  const revision = ++_localSaveRevision;
  _markLocalUnsaved();
  if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
  const savedLocally = saveLocal();
  if (!savedLocally) {
    setSyncStatus('failed', 'Local save failed. Keep this tab open and export a backup.');
    return false;
  }
  if (_vaultManager && _vaultManager.isEnabled()) {
    const pending = _vaultManager.flush()
      .then(() => {
        if (!_clearLocalUnsaved(revision)) return false;
        return _scheduleCloudAfterLocalSave(revision);
      })
      .catch(err => {
        console.error('[saveData] encrypted local save failed', err);
        _markLocalUnsaved();
        setSyncStatus('failed', 'Encrypted local save failed. Keep this tab open and export a backup.');
        return false;
      });
    _activeLocalSave = pending;
    pending.finally(() => { if (_activeLocalSave === pending) _activeLocalSave = null; });
    return pending;
  }
  _clearLocalUnsaved(revision);
  return _scheduleCloudAfterLocalSave(revision);
}

/* Direct local writes outside saveData() still need to join the vault's
   ordered encryption queue. The revision check prevents an older flush from
   clearing the warning for a newer edit. */
async function _awaitVaultFlushForRevision(revision){
  if (!_vaultManager || !_vaultManager.isEnabled()) return true;
  let pending;
  pending = (async () => {
    try {
      await _vaultManager.flush();
      return revision == null || revision === _localSaveRevision;
    } catch (err) {
      console.error('[vault] tracked encrypted write failed', err);
      _markLocalUnsaved();
      return false;
    }
  })();
  _activeLocalSave = pending;
  try { return await pending; }
  finally { if (_activeLocalSave === pending) _activeLocalSave = null; }
}

async function _persistLocalOnly(opts){
  opts = opts || {};
  const revision = opts.revision == null ? _localSaveRevision : opts.revision;
  _markLocalUnsaved();
  const localSaved = saveLocal(opts.saveOptions || {});
  if (!localSaved) return false;
  if (localSaved && typeof localSaved.then === 'function') {
    /* NAS saveLocal is asynchronous because its encrypted app-db recovery
       write and durable controller stage must both settle before success. */
    const result = await localSaved;
    if (result && isNasMode()) scheduleNasFlush();
    return result;
  }
  if (!(await _awaitVaultFlushForRevision(revision))) return false;
  return _clearLocalUnsaved(revision);
}

/* ═══════════════════════════════════════════════════════════════════════
   SYNC — Apps Script JSON blob, optimistic concurrency
   Pattern lifted from Send Ops, schema identifier swapped.
   ═══════════════════════════════════════════════════════════════════════ */
function getSyncUrl(){
  // NAS and rollback views have no Apps Script route. Returning an empty
  // value also closes every existing price/history helper at this boundary.
  if (!legacyBackendAllowed()) return '';
  return (protectedStorage.getItem(LK_SYNC_URL) || '').trim();
}

/* AGENTS.md data-safety rule 1: never let a preview origin push to the cloud.
   Origin isolation (localhost never shares a sync URL with the live site)
   was the only thing stopping this. If a real sync URL is ever pasted into
   a localhost/file: session (e.g. copy-pasted for debugging), this is the
   last line of defence against seeded QA data overwriting a real sheet. */
function isLocalPreview(){
  const h = location.hostname;
  return location.protocol === 'file:' || h === 'localhost' || h === '127.0.0.1';
}

/* The synthetic decision-notes pilot is intentionally discoverable only from
   a loopback HTTP(S) preview. Keep the link out of hosted Settings, and run
   this before the ordinary app storage boot so the pilot boundary is clear. */
function showDecisionNotesPilotLink(){
  const hostname = String(location.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = (location.protocol === 'http:' || location.protocol === 'https:') &&
    (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1');
  const card = document.getElementById('decision-notes-pilot-card');
  if (card) card.hidden = !loopback;
}
function setSyncUrl(u){
  if (!legacyBackendAllowed()) {
    showToast('Apps Script writes are disabled for this backend.', 'error');
    return false;
  }
  if (u) protectedStorage.setItem(LK_SYNC_URL, u.trim());
  else   protectedStorage.removeItem(LK_SYNC_URL);
  updateSyncStatusPill();
  return true;
}

/* _priceCache is stripped, same as localPersistPayload: it is refetchable and
   large (quotes + fundamentals per symbol), and syncing it eats the 49.5KB
   sheet-cell payload cap for no reason. */
function syncPayload(){
  return Object.assign({}, localPersistPayload(), {
    schema: SCHEMA,
    version: 1,
    schemaVersion: SCHEMA_VERSION,
    appVersion: APP_VERSION,
    updatedAt: new Date().toISOString(),
    lastSeenRemoteAt: localStorage.getItem(LK_LAST_PULL) || null
  });
}

let _bloatWarned = false;
let _activeSyncController = null;
const _activeSyncCompletions = new Set();
let _activeSyncLatest = null;
let _syncDiagnosticsMemory = null;
let _syncDiagnosticsStorageFailed = false;

/* Sync diagnostics are deliberately a small, protected record. Never persist
   response bodies, URLs, tokens or arbitrary backend text here. Field paths
   are accepted only when they name a known Portfolio key and field, with a
   bounded array index. */
function _syncDiagPath(value){
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 96) return null;
  const roots = ['stocks','stockTxns','watchlist','crypto','realestate','cash','cashTxns','cpfBalances','cpfHistory','income','expenses','snapshots','categories','settings','trash','insurance','insuranceRiders'];
  const arrayRoots = ['stocks','stockTxns','watchlist','crypto','realestate','cash','cashTxns','cpfHistory','income','expenses','snapshots','trash','insurance','insuranceRiders'];
  const fields = ['id','symbol','market','sector','shares','avgCost','currency','divPerShare','divExDate','divPayDate','notes','stockId','date','side','price','fees','cashAccountId','targetPrice','coingeckoId','amount','name','value','account','asOf','apy','type','fromAccountId','amountIn','source','gross','net','employerCPF','employeeCPF','subcategory','merchant','insurer','plan','policyNo','insured','status','coverDeath','coverTPD','coverCI','coverHosp','coverIncomeMonthly','coverLTCMonthly','premium','premiumFreq','premiumMode','premiumDue','cashValue','maturityValue','beneficiary','docUrl','policyId','benefit','cover','baseCurrency','birthYear','retirementAge','expectedReturn','inflationRate','fireMultiple','fireTarget','savedCharts','chartBuilder','dashLayout','updatedAt'];
  const match = /^([A-Za-z][A-Za-z0-9_]*)(?:\[(\d{1,4})\])?(?:\.([A-Za-z][A-Za-z0-9_]*))?$/.exec(text);
  if (!match || !roots.includes(match[1])) return null;
  if (match[2] != null && !arrayRoots.includes(match[1])) return null;
  if (match[3] && !fields.includes(match[3])) return null;
  const index = match[2] == null ? '' : '[' + String(Math.min(Number(match[2]), 9999)) + ']';
  return match[1] + index + (match[3] ? '.' + match[3] : '');
}

function _syncDiagList(value, paths){
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length && out.length < 8; i++){
    const raw = typeof value[i] === 'string' ? value[i] : '';
    const safe = paths ? _syncDiagPath(raw) : _syncDiagPath(raw && raw.split('.')[0]);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    out.push(safe);
  }
  return out;
}

function _syncDiagLossy(data){
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const strippedRaw = Array.isArray(data.strippedKeys) ? data.strippedKeys : [];
  const pathsRaw = Array.isArray(data.truncatedPaths) ? data.truncatedPaths : [];
  const hasTruncated = !!data.truncated;
  if (!strippedRaw.length && !pathsRaw.length && !hasTruncated) return null;
  const strippedKeys = _syncDiagList(strippedRaw, false);
  const truncatedPaths = _syncDiagList(pathsRaw, true);
  return {
    code: 'lossy_ack',
    at: new Date().toISOString(),
    strippedKeys,
    truncatedPaths,
    truncated: hasTruncated || pathsRaw.length > 0,
    counts: {
      stripped: Math.min(strippedRaw.length, 999),
      truncated: Math.min(pathsRaw.length, 999)
    }
  };
}

function _syncDiagSafeCode(code){
  const allowed = ['lossy_ack','backend_error','non_json','payload_limit','timeout','conflict_unverified','write_failed','read_failed','schema_mismatch','unverified_timestamp','local_persist','reset_blocked','unknown'];
  return allowed.includes(code) ? code : 'unknown';
}

function _syncDiagRecordSafe(record){
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const out = { code: _syncDiagSafeCode(record.code) };
  if (typeof record.at === 'string' && _isCanonicalServerTimestamp(record.at)) out.at = record.at;
  if (Number.isFinite(Number(record.status))){
    const status = Number(record.status);
    if (status >= 100 && status <= 599) out.status = Math.round(status);
  }
  if (out.code === 'lossy_ack'){
    out.strippedKeys = _syncDiagList(record.strippedKeys, false);
    out.truncatedPaths = _syncDiagList(record.truncatedPaths, true);
    out.truncated = !!record.truncated || out.truncatedPaths.length > 0;
    out.counts = {
      stripped: Math.min(Math.max(Number(record.counts && record.counts.stripped) || out.strippedKeys.length, out.strippedKeys.length), 999),
      truncated: Math.min(Math.max(Number(record.counts && record.counts.truncated) || out.truncatedPaths.length, out.truncatedPaths.length), 999)
    };
  }
  return out;
}

function _readSyncDiagnostics(){
  if (_syncDiagnosticsMemory) return _syncDiagnosticsMemory;
  let raw;
  try { raw = protectedStorage.getItem(LK_SYNC_DIAGNOSTICS); }
  catch (err) {
    _syncDiagnosticsStorageFailed = true;
    return { version:1 };
  }
  if (!raw) {
    _syncDiagnosticsStorageFailed = false;
    return { version:1 };
  }
  try {
    const parsed = JSON.parse(raw);
    const out = { version:1 };
    const read = _syncDiagRecordSafe(parsed && parsed.readFailure);
    const write = _syncDiagRecordSafe(parsed && parsed.writeFailure);
    if (read) out.readFailure = read;
    if (write) out.writeFailure = write;
    _syncDiagnosticsMemory = out;
    _syncDiagnosticsStorageFailed = false;
    return out;
  } catch (err) {
    _syncDiagnosticsStorageFailed = true;
    return { version:1 };
  }
}

function _storeSyncDiagnostics(next){
  const safe = { version:1 };
  const read = _syncDiagRecordSafe(next && next.readFailure);
  const write = _syncDiagRecordSafe(next && next.writeFailure);
  if (read) safe.readFailure = read;
  if (write) safe.writeFailure = write;
  // Keep the sanitised record available for this tab even when the protected
  // storage write fails. The failure is surfaced as a diagnostic warning and
  // the record is intentionally not treated as durable across reloads.
  _syncDiagnosticsMemory = safe;
  try {
    if (safe.readFailure || safe.writeFailure) protectedStorage.setItem(LK_SYNC_DIAGNOSTICS, JSON.stringify(safe));
    else protectedStorage.removeItem(LK_SYNC_DIAGNOSTICS);
    _syncDiagnosticsStorageFailed = false;
    return true;
  } catch (err) {
    _syncDiagnosticsStorageFailed = true;
    console.warn('[sync] bounded diagnostics could not be stored');
    return false;
  }
}

function _recordSyncFailure(kind, code, extra){
  const slot = kind === 'read' ? 'readFailure' : 'writeFailure';
  const current = _readSyncDiagnostics();
  const record = { code: _syncDiagSafeCode(code), at: new Date().toISOString() };
  if (extra && Number.isFinite(Number(extra.status))) record.status = Number(extra.status);
  if (record.code === 'lossy_ack' && extra){
    record.strippedKeys = _syncDiagList(extra.strippedKeys, false);
    record.truncatedPaths = _syncDiagList(extra.truncatedPaths, true);
    record.truncated = !!extra.truncated || record.truncatedPaths.length > 0;
    record.counts = {
      stripped: Math.min(Math.max(Number(extra.counts && extra.counts.stripped) || record.strippedKeys.length, record.strippedKeys.length), 999),
      truncated: Math.min(Math.max(Number(extra.counts && extra.counts.truncated) || record.truncatedPaths.length, record.truncatedPaths.length), 999)
    };
  }
  const next = { version:1, readFailure: current.readFailure, writeFailure: current.writeFailure };
  next[slot] = record;
  _storeSyncDiagnostics(next);
  return record;
}

function _clearSyncDiagnostic(kind){
  const slot = kind === 'read' ? 'readFailure' : 'writeFailure';
  const current = _readSyncDiagnostics();
  const storageWasUnavailable = _syncDiagnosticsStorageFailed;
  if (!current[slot]) return !storageWasUnavailable;
  const next = { version:1, readFailure: current.readFailure, writeFailure: current.writeFailure };
  delete next[slot];
  return _storeSyncDiagnostics(next);
}

function _syncDiagReason(record){
  if (!record) return '';
  const labels = {
    lossy_ack: 'The backend reported that some submitted fields may be dropped or shortened. This can happen with an older Apps Script deployment or a submitted field over its limit. The sync guard kept your local copy.',
    backend_error: 'The backend rejected the cloud operation.',
    non_json: 'The backend returned a response the app could not read.',
    payload_limit: 'The submitted data is over the sync limit.',
    timeout: 'The cloud operation timed out.',
    conflict_unverified: 'The app could not verify the cloud copy after a sync conflict.',
    write_failed: 'The cloud write did not complete safely.',
    read_failed: 'The app could not read the cloud copy.',
    schema_mismatch: 'The cloud copy uses an unexpected Portfolio schema.',
    unverified_timestamp: 'The cloud response did not include a confirmed server timestamp.',
    local_persist: 'The local copy could not be stored safely.',
    reset_blocked: 'Cloud writes are paused after a local reset.',
    unknown: 'The last cloud operation did not complete safely.'
  };
  return labels[record.code] || labels.unknown;
}

function _lossyAckReason(data){
  const details = _syncDiagLossy(data);
  if (!details) return '';
  const parts = [];
  if (details.strippedKeys.length) parts.push('stripped keys: ' + details.strippedKeys.join(', '));
  if (details.truncatedPaths.length) parts.push('truncated values: ' + details.truncatedPaths.join(', '));
  else if (details.truncated) parts.push('truncated values (field paths unavailable)');
  if (!parts.length) parts.push('backend reported possible dropped or shortened fields');
  return parts.join('; ');
}

function _rejectLossyAck(data){
  const details = _syncDiagLossy(data);
  if (!details) return false;
  try { localStorage.setItem(LK_LOSSY_SYNC_BLOCK, '1'); } catch (_) {}
  _recordSyncFailure('write', 'lossy_ack', details);
  setSyncStatus('failed', 'Cloud write blocked because the backend could not preserve every submitted field. Export a backup, check the latest Apps Script, review field limits if current, then Push to cloud before Pull.');
  showToast('Some submitted fields may be dropped or shortened. Your local copy was kept by the sync guard. Open Sync details for recovery steps.', 'error');
  return true;
}

/* Tracks whether the stored LK_LAST_PULL came from the server (data._savedAt
   on pull, or data.savedAt on push) or from the client's own updatedAt
   (which is the case when the user is running an outdated backend). When
   the source is 'client', the next push is guaranteed to conflict because
   client timestamps never match server's C1. We auto-resolve in that case
   with a force-push instead of nagging the user.
   Persisted to localStorage so it survives reloads — without persistence
   the flag resets to its default on every page open and we wrongly assume
   the stamp is from the client. */
function lastPullSource(){ return localStorage.getItem(LK_LAST_PULL_SRC) || 'client'; }
function setLastPull(stamp, source){
  if (stamp != null) localStorage.setItem(LK_LAST_PULL, stamp);
  localStorage.setItem(LK_LAST_PULL_SRC, source === 'server' ? 'server' : 'client');
}

function _isCanonicalServerTimestamp(value){
  return typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString() === value;
}
function _validWriteAck(data){
  return !!data && typeof data === 'object' && !Array.isArray(data)
    && data.ok === true && !data.error && !data.conflict
    && _isCanonicalServerTimestamp(data.savedAt);
}
function _setConfirmedCloudTimestamp(value){
  if (!_isCanonicalServerTimestamp(value)) return false;
  try { localStorage.setItem(LK_SYNC_CONFIRMED_TS, value); return true; }
  catch (_) { return false; }
}
function _confirmedCloudTimestamp(){
  try {
    const value = localStorage.getItem(LK_SYNC_CONFIRMED_TS);
    return _isCanonicalServerTimestamp(value) ? value : '';
  } catch (_) { return ''; }
}
function _displaySyncTimestamp(value){
  if (!_isCanonicalServerTimestamp(value)) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-SG', {
      timeZone: 'Asia/Singapore',
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false, hourCycle: 'h23'
    }).formatToParts(new Date(value));
    const get = type => {
      const part = parts.find(item => item.type === type);
      return part ? part.value : '';
    };
    const day = get('day');
    const month = get('month');
    const year = get('year');
    const hour = get('hour');
    const minute = get('minute');
    const second = get('second');
    if (![day, month, year, hour, minute, second].every(Boolean)) return '';
    return day + '/' + month + '/' + year + ' ' + hour + ':' + minute + ':' + second + ' SGT';
  } catch (_) { return ''; }
}

/* Identical cloud data may be retried against its observed server revision.
   A concurrent edit still conflicts, even when one person owns both tabs. */
let _conflictResolvingNow = false;  // prevents recursive recovery loops
let _resyncToastShown = false;      // toast suggestion shown once per session

/* Safely parse a fetch response as JSON. Returns { ok, data, status, text }.
   Apps Script's redirect chain can return HTML (404, login pages, error
   pages) — we surface that as ok:false instead of throwing. */
async function safeJson(resp){
  const status = resp.status;
  const text = await resp.text();
  try {
    return { ok: resp.ok !== false && status >= 200 && status < 300, status, data: JSON.parse(text), text };
  } catch (_) {
    return { ok: false, status, data: null, text };
  }
}

/* Tables compared when deciding whether a sync conflict is genuine divergence
   (two devices with different edits) or just clock/timestamp drift on an
   otherwise identical blob. Deliberately excludes volatile fields that always
   differ between two independent reads of the "same" data: updatedAt,
   lastSeenRemoteAt, _savedAt, _priceCache (never synced), _meta, appVersion,
   schemaVersion, version. */
const _DIVERGENCE_TABLES = ['stocks','stockTxns','watchlist','crypto','realestate','cash','cashTxns',
  'cpfBalances','cpfHistory','income','expenses','snapshots','categories','settings','trash','insurance','insuranceRiders'];
/* A Watchlist row with its target as the load sanitiser holds it. Since v2.79
   _sanitiseList reads a present target through _wlTarget on every load
   (mergeDefaults, so loadLocal, pullFromRemote and the cross-tab merge): zero
   or below, blank, spaces or not a number is null, a numeric string is its
   number, absent stays absent and null stays null. That is the one load-time
   coercion that changes what a stored value IS, not only its type, so a cloud
   blob written before v2.79 still holds 0, '' or -5 where the local copy
   loaded null, and until the first push after the upgrade the raw remote
   looked like a different edit (a false conflict modal, no data at risk).
   _divergenceSnapshot reads both sides through here, the same rule under the
   same guard as _sanitiseList, so two targets compare equal exactly when they
   would be identical after a pull, and a different real target (250 vs 300,
   250 vs none) still differs. Nothing else is touched: every other field and
   table compares exactly as before. Pure: a copy only when the target changes. */
function _wlTargetAsLoaded(row){
  if (!row || typeof row !== 'object') return row;
  const v = row.targetPrice;
  if (v === undefined || v === null) return row;
  const t = _wlTarget(row);
  return t === v ? row : Object.assign({}, row, { targetPrice: t });
}
function _divergenceSnapshot(obj){
  const src = obj || {};
  const out = {};
  _DIVERGENCE_TABLES.forEach(k => { out[k] = src[k] !== undefined ? src[k] : null; });
  // settings.fxRates.lastUpdated is freshness metadata, not user data. Two
  // clients never refresh FX at the same second, so comparing it made every
  // conflict look like genuine divergence and forced the modal. Copies only,
  // never mutate the caller's settings object.
  if (out.settings && out.settings.fxRates){
    out.settings = Object.assign({}, out.settings, {
      fxRates: Object.assign({}, out.settings.fxRates)
    });
    delete out.settings.fxRates.lastUpdated;
  }
  // Watchlist targets as they load (see _wlTargetAsLoaded). A new array, the
  // caller's rows are never written to.
  if (Array.isArray(out.watchlist)) out.watchlist = out.watchlist.map(_wlTargetAsLoaded);
  return JSON.stringify(out);
}
function _isMaterialDivergence(localObj, remoteObj){
  return _divergenceSnapshot(localObj) !== _divergenceSnapshot(remoteObj);
}

function strictConflictsEnabled(){
  return localStorage.getItem('kjr-pf-strict-conflicts-v1') === '1';
}

function setStrictConflicts(on){
  localStorage.setItem('kjr-pf-strict-conflicts-v1', on ? '1' : '0');
  showToast(on ? 'Strict conflict modal enabled' : 'Silent auto-recovery enabled', 'success');
}

async function pushToRemote(opts){
  opts = opts || {};
  if (!legacyBackendAllowed()) {
    _nasStatus(isLegacyReadonlyMode() ? 'local' : 'failed', isLegacyReadonlyMode()
      ? 'Read-only rollback, Apps Script writes are disabled'
      : 'NAS mode never uses Apps Script');
    return false;
  }
  const url = getSyncUrl();
  if (!url) { setSyncStatus('local'); return false; }
  // Preview guard (AGENTS.md data-safety rule 1): never let a localhost/file:
  // session push to a real sheet, even if a live sync URL ends up in
  // localStorage (e.g. pasted for debugging). Timers and dirty state stay
  // untouched here, only the network write is skipped.
  if (isLocalPreview()) { setSyncStatus('local', 'Preview, sync disabled'); return false; }
  if (localStorage.getItem(LK_RESET_SYNC_BLOCK) && !opts.allowResetOverride) {
    _recordSyncFailure('write', 'reset_blocked');
    setSyncStatus('failed', 'Cloud writes paused after local reset. Pull from cloud to restore, or use explicit Push to cloud.');
    return false;
  }
  if (localStorage.getItem(LK_LOSSY_SYNC_BLOCK) && !opts.retryLossyBackend) {
    setSyncStatus('failed', 'Cloud writes paused because the backend may not preserve every submitted field. Export a backup, check the latest Apps Script, review field limits if current, then Push to cloud before Pull.');
    return false;
  }

  if (_activeSyncController) { try { _activeSyncController.abort(); } catch(_){} }
  const controller = new AbortController();
  _activeSyncController = controller;
  let finishCompletion;
  const completion = new Promise(resolve => { finishCompletion = resolve; });
  _activeSyncCompletions.add(completion);
  _activeSyncLatest = completion;
  let completedOk = false;
  const pushRevision = _localSaveRevision;

  setSyncStatus('syncing');
  try {
    const body = JSON.stringify(syncPayload());

    if (body.length > PAYLOAD_WARN_AT && !_bloatWarned) {
      _bloatWarned = true;
      const pct = Math.round((body.length / PAYLOAD_HARD_CAP) * 100);
      showToast('Data size at ' + pct + '% of sync limit. Consider trimming changelog.', 'error');
    }
    if (body.length > PAYLOAD_HARD_CAP) {
      _recordSyncFailure('write', 'payload_limit');
      setSyncStatus('failed', 'Payload exceeds sync limit.');
      return false;
    }

    const pushSignal = (AbortSignal.any && AbortSignal.timeout)
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
      : controller.signal;
    const resp = await fetch(url, {
      method: 'POST', mode: 'cors', redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body, signal: pushSignal
    });
    const parsed = await safeJson(resp);
    if (!parsed.ok) {
      // Apps Script returned HTML (404 from googleusercontent redirect, login
      // page, error page, etc.). Don't crash — log and set failed status.
      console.warn('[sync] unsuccessful push response, status', parsed.status);
      _recordSyncFailure('write', parsed.data ? 'backend_error' : 'non_json', { status: parsed.status });
      setSyncStatus('failed', 'Cloud save was not confirmed (status ' + parsed.status + ')');
      return false;
    }
    const data = parsed.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      _recordSyncFailure('write', 'backend_error');
      setSyncStatus('failed', 'Cloud save returned an invalid acknowledgement. Local changes are still waiting to sync.');
      return false;
    }
    if (_rejectLossyAck(data)) return false;
    if (data.error) {
      // A backend may reject the payload because of its deployed field and
      // size limits. Keep the response text out of the UI and diagnostics.
      if (typeof data.error === 'string' && /Payload too large/i.test(data.error)) {
        _recordSyncFailure('write', 'payload_limit');
        setSyncStatus('failed', 'Backend rejected the payload size. Export a backup, check the latest Apps Script and field limits, then retry Push to cloud.');
        showToast('Cloud rejected the payload size. Export a backup, check the latest Apps Script and field limits, then retry Push to cloud.', 'error');
        return false;
      }
      _recordSyncFailure('write', 'backend_error');
      setSyncStatus('failed', 'Backend rejected the cloud write. Export a backup, check the latest Apps Script and field limits, then retry Push to cloud.');
      return false;
    }
    if (data.conflict) {
      console.info('[sync] conflict — source:', lastPullSource(), 'strict:', strictConflictsEnabled());
      // Strict mode always asks. Default mode can reconcile identical data,
      // but never bypasses the revision guard on its recovery write.
      if (strictConflictsEnabled()) {
        showConflictModal({ remoteAt: data.remoteAt, lastSeenRemoteAt: data.lastSeenRemoteAt, stashedBody: body });
        return false;
      }
      // Read and compare the remote before retrying an identical snapshot.
      let remoteSnapshot;
      try {
        const checkResp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
        const checkParsed = await safeJson(checkResp);
        if (!checkParsed.ok || !checkParsed.data || checkParsed.data.error
            || !_isCanonicalServerTimestamp(checkParsed.data._savedAt)) throw new Error('unreadable remote');
        remoteSnapshot = checkParsed.data;
      } catch (checkErr) {
        // Can't verify, don't force-push blind.
        _recordSyncFailure('write', 'conflict_unverified');
        setSyncStatus('failed', 'Could not verify cloud state, use Settings to Pull or Push');
        showToast('Sync conflict, could not verify the cloud copy. Use Settings to Pull or Push.', 'error');
        return false;
      }
      if (_isMaterialDivergence(JSON.parse(body), remoteSnapshot)) {
        showConflictModal({ remoteAt: data.remoteAt, lastSeenRemoteAt: data.lastSeenRemoteAt, stashedBody: body });
        return false;
      }
      // Retry only against the revision belonging to the compared snapshot.
      // A write arriving after that GET must be preserved by a new conflict.
      const recover = async () => {
        const obj = JSON.parse(body);
        obj.lastSeenRemoteAt = remoteSnapshot._savedAt;
        const r = await fetch(url, {
          method:'POST', mode:'cors', redirect:'follow',
          headers:{ 'Content-Type':'text/plain;charset=utf-8' },
          body: JSON.stringify(obj), signal: pushSignal
        });
        return safeJson(r);
      };
      _conflictResolvingNow = true;
      try {
        let r = await recover();
        if (!r.ok && !(r.data && r.data.conflict)) {
          console.warn('[sync] auto-recovery attempt 1 failed, retrying in 500ms, status', r.status);
          await new Promise(res => setTimeout(res, 500));
          r = await recover();
        }
        if (r.ok && r.data && r.data.conflict) {
          showConflictModal({ remoteAt:r.data.remoteAt, lastSeenRemoteAt:remoteSnapshot._savedAt, stashedBody:body });
          return false;
        }
        if (r.ok && !_rejectLossyAck(r.data) && _validWriteAck(r.data)) {
          const serverStamp2 = r.data.savedAt;
          const stamp2 = serverStamp2;
          localStorage.setItem(LK_SYNC_TS, stamp2);
          setLastPull(stamp2, 'server');
          _setConfirmedCloudTimestamp(serverStamp2);
          const pushedLatest = pushRevision === _localSaveRevision;
          if (pushedLatest) _clearCloudDirty(pushRevision);
          _clearSyncDiagnostic('write');
          setSyncStatus(pushedLatest ? 'synced' : 'syncing', pushedLatest ? '' : 'Newer local changes are waiting to sync');
          localStorage.removeItem(LK_LOSSY_SYNC_BLOCK);
          if (opts.allowResetOverride) localStorage.removeItem(LK_RESET_SYNC_BLOCK);
          if (!_resyncToastShown) {
            _resyncToastShown = true;
            showToast('Sync resynchronised', 'success');
          }
          completedOk = true;
          return true;
        }
        console.warn('[sync] auto-recovery exhausted retries, status', r.status);
        _recordSyncFailure('write', 'write_failed');
        setSyncStatus('failed', 'Auto-recovery failed, try Pull from cloud');
        showToast('Sync failed, Settings → Pull from cloud to recover', 'error');
        return false;
      } catch (recoverErr) {
        console.warn('[sync] auto-recovery threw:', recoverErr.message);
        _recordSyncFailure('write', 'write_failed');
        setSyncStatus('failed', recoverErr.message);
        return false;
      } finally {
        _conflictResolvingNow = false;
      }
    }
    if (!_validWriteAck(data)) {
      _recordSyncFailure('write', 'unverified_timestamp');
      setSyncStatus('failed', 'Cloud save did not include a valid acknowledgement and server revision. Local changes are still waiting to sync.');
      return false;
    }
    const serverStamp = data.savedAt;
    const stamp = serverStamp;
    localStorage.setItem(LK_SYNC_TS, stamp);
    setLastPull(stamp, 'server');  // push response gives us the real server stamp
    _setConfirmedCloudTimestamp(serverStamp);
    const pushedLatest = pushRevision === _localSaveRevision;
    if (pushedLatest) _clearCloudDirty(pushRevision);
    _clearSyncDiagnostic('write');
    setSyncStatus(pushedLatest ? 'synced' : 'syncing', pushedLatest ? '' : 'Newer local changes are waiting to sync');
    localStorage.removeItem(LK_LOSSY_SYNC_BLOCK);
    if (opts.allowResetOverride) localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    completedOk = true;
    return true;
  } catch (err) {
    if (err.name === 'AbortError') return false; // superseded by a newer push
    if (err.name === 'TimeoutError') {
      _recordSyncFailure('write', 'timeout');
      setSyncStatus('failed', 'Push timed out after 30 s');
      showToast('Push timed out. Will retry on next save.', 'error');
    } else {
      _recordSyncFailure('write', 'write_failed');
      setSyncStatus('failed', err.message);
    }
    return false;
  } finally {
    if (_activeSyncController === controller) _activeSyncController = null;
    _activeSyncCompletions.delete(completion);
    if (_activeSyncLatest === completion) _activeSyncLatest = null;
    finishCompletion(completedOk);
  }
}

async function _quiesceSavesBeforePull(opts){
  opts = opts || {};
  if (_activeLocalSave) {
    const localSaved = await _activeLocalSave;
    if (!localSaved) return false;
  }
  if (_hasLocalUnsaved()) return false;
  if (_syncTimer) {
    clearTimeout(_syncTimer);
    _syncTimer = null;
    if (!(await pushToRemote())) return false;
  }
  const active = _activeSyncLatest;
  if (active) {
    const activeOk = await active;
    if (!activeOk && !opts.discardLocalChanges) return false;
  } else if (_activeSyncCompletions.size) {
    const results = await Promise.all(Array.from(_activeSyncCompletions));
    if (!results.every(Boolean) && !opts.discardLocalChanges) return false;
  }
  if (!opts.discardLocalChanges && _hasCloudDirty() && !(await pushToRemote())) return false;
  return true;
}

function _cancelPullForUnsavedChanges(){
  setSyncStatus('failed', 'Could not save pending edits before pulling, try again');
  showToast('You have unsaved local changes that could not be synced yet. Pull cancelled so they are not overwritten, try again shortly.', 'error');
  return false;
}

async function pullFromRemote(opts){
  opts = opts || {};
  if (!legacyBackendAllowed()) {
    _nasStatus(isLegacyReadonlyMode() ? 'local' : 'failed', isLegacyReadonlyMode()
      ? 'Read-only rollback, Apps Script reads are disabled'
      : 'NAS mode never uses Apps Script');
    return false;
  }
  const url = getSyncUrl();
  if (!url) { setSyncStatus('local'); return false; }
  // Preview guard: never let a localhost/file: session pull from a real
  // sheet, even when a live URL is present in localStorage. Keep the local
  // copy and all dirty or lossy safety markers untouched.
  if (isLocalPreview()) {
    let preserveWarning = false;
    try { preserveWarning = !!localStorage.getItem(LK_LOSSY_SYNC_BLOCK); } catch (_) { preserveWarning = true; }
    if (_hasLocalUnsaved()) preserveWarning = true;
    if (preserveWarning) updateSyncStatusPill();
    else setSyncStatus('local', 'Preview, sync disabled');
    return false;
  }
  if (localStorage.getItem(LK_LOSSY_SYNC_BLOCK)) {
    setSyncStatus('failed', 'Pull blocked because the backend may not preserve every submitted field. Export a backup, check the latest Apps Script, review field limits if current, then Push to cloud before Pull.');
    showToast('Pull blocked to protect your local data. Your local copy was kept by the sync guard. Open Sync details for recovery steps.', 'error');
    return false;
  }
  // A pull is destructive to the in-memory working copy. Wait for native or
  // encrypted local persistence, then for the latest queued/active cloud push.
  // Failed writes cancel the pull in both conflict modes. A revision captured
  // before GET also detects an edit that completed during the read.
  if (!(await _quiesceSavesBeforePull(opts))) return _cancelPullForUnsavedChanges();
  const localRevisionAtRead = _localSaveRevision;
  setSyncStatus('syncing');
  try {
    const resp = await fetch(url, {
      method:'GET', mode:'cors', redirect:'follow',
      signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined
    });
    const data = await resp.json();
    if (data.error) {
      _recordSyncFailure('read', 'read_failed');
      throw new Error('Cloud read failed');
    }
    if (_localSaveRevision !== localRevisionAtRead || _activeLocalSave || _syncTimer || _activeSyncLatest) {
      if (opts._retriedAfterLocalEdit) return _cancelPullForUnsavedChanges();
      if (!(await _quiesceSavesBeforePull(opts))) return _cancelPullForUnsavedChanges();
      return pullFromRemote(Object.assign({}, opts, { _retriedAfterLocalEdit:true }));
    }
    if (data.schema !== SCHEMA){
      // Schema mismatch. seedDecision() (kjr-core.js) decides if seeding is
      // safe. Fail SAFE: if the helper didn't load, never auto-overwrite.
      const decision = (typeof seedDecision === 'function')
        ? seedDecision(data, opts, SCHEMA) : 'refuse';
      if (decision === 'seed'){
        await pushToRemote();   // genuinely empty remote → safe first-run seed
        return true;
      }
      if (decision === 'refuse'){
        // Remote holds financial data under an unexpected schema (e.g. a
        // SCHEMA version bump). Never clobber it — #Crit-1.
        _recordSyncFailure('read', 'schema_mismatch');
        setSyncStatus('failed', 'Remote has data under an unexpected schema, not overwriting.');
        showToast('Cloud has data under a different schema. Not overwriting it. To replace the cloud with this device, use Settings → Push to cloud.', 'error');
        return false;
      }
      throw new Error('Sheet has no ' + SCHEMA + ' data yet. Push first.');
    }
    // Remote no longer carries _priceCache (it is never synced, see syncPayload).
    // mergeDefaults would otherwise reset it to {}, blanking every quote on the
    // Stocks/Watchlist tabs on every pull. Carry the in-memory cache forward.
    const prevPriceCache = DB._priceCache;
    DB = mergeDefaults(data);
    DB._priceCache = Object.assign({}, prevPriceCache, DB._priceCache);
    const savedLocally = await _persistLocalOnly({
      revision: localRevisionAtRead,
      saveOptions: { allowResetRestore: true }
    });
    if (!savedLocally) {
      if (_localSaveRevision !== localRevisionAtRead) {
        if (opts._retriedAfterLocalEdit) return _cancelPullForUnsavedChanges();
        if (!(await _quiesceSavesBeforePull(opts))) return _cancelPullForUnsavedChanges();
        return pullFromRemote(Object.assign({}, opts, { _retriedAfterLocalEdit:true }));
      }
      _recordSyncFailure('read', 'local_persist');
      throw new Error('Pulled cloud data but could not confirm local persistence. The cloud copy remains intact.');
    }
    if (opts.discardLocalChanges) _clearCloudDirty();
    // Prefer the server's C1 timestamp (data._savedAt) — that's what doPost
    // compares lastSeenRemoteAt against. Falling back to data.updatedAt
    // (the client's own timestamp) causes false-positive conflicts after
    // every reload, because C1 always differs slightly from the client's
    // updatedAt. We persist the source flag so the push path can detect
    // a stale client-side stamp and auto-recover even after a reload.
    const serverStamp = _isCanonicalServerTimestamp(data._savedAt) ? data._savedAt : '';
    const hasServerStamp = !!data._savedAt;
    const stamp = data._savedAt || data.updatedAt || new Date().toISOString();
    if (!hasServerStamp) {
      console.warn('[sync] pull response missing _savedAt');
      showToast('Cloud response did not include a server timestamp. Check the latest Apps Script before syncing again.', 'error');
    }
    localStorage.setItem(LK_SYNC_TS, stamp);
    setLastPull(stamp, hasServerStamp ? 'server' : 'client');
    _setConfirmedCloudTimestamp(serverStamp);
    _clearSyncDiagnostic('read');
    localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    setSyncStatus('synced');
    renderAll();
    return true;
  } catch (err) {
    if (err.name === 'TimeoutError') {
      _recordSyncFailure('read', 'timeout');
      setSyncStatus('failed', 'Pull timed out after 30 s');
      showToast('Pull timed out. Check your connection and try again.', 'error');
    } else {
      _recordSyncFailure('read', 'read_failed');
      setSyncStatus('failed', err.message);
    }
    return false;
  }
}

/* Best-effort flush on tab close. fetch+keepalive instead of sendBeacon
   to allow larger bodies. Send Ops uses the same pattern. */
window.addEventListener('beforeunload', () => {
  if (!_syncTimer) return;
  clearTimeout(_syncTimer); _syncTimer = null;
  const url = getSyncUrl();
  if (!url) return;
  // Preview guard: same rule as pushToRemote, a localhost/file: tab must
  // never fire a real network write on close.
  if (isLocalPreview()) { setSyncStatus('local', 'Preview, sync disabled'); return; }
  if (localStorage.getItem(LK_RESET_SYNC_BLOCK) || localStorage.getItem(LK_LOSSY_SYNC_BLOCK)) return;
  const payload = JSON.stringify(syncPayload());
  // fetch() only throws synchronously for a handful of pre-flight cases (bad
  // URL, CSP block); a network failure or server error rejects the returned
  // Promise ASYNCHRONOUSLY, after this function has already returned during
  // page unload. A bare try/catch around the call never sees that rejection,
  // so the sendBeacon fallback below was dead code. Attach a real .catch() so
  // a failed keepalive fetch reliably falls back to sendBeacon.
  const beacon = () => { try { navigator.sendBeacon(url, new Blob([payload], { type: 'text/plain' })); } catch (__) {} };
  try {
    fetch(url, { method:'POST', body:payload, keepalive:true, headers:{ 'Content-Type':'text/plain;charset=utf-8' } })
      .catch(beacon);
  } catch (_) {
    beacon();
  }
});

async function _reconcileIncomingLocalStorage(raw){
  // If several events queued before this handler ran, merge against the value
  // actually in storage now, not an older event payload that has already been
  // superseded.
  const incoming = _readStoredLocalPayload() || JSON.parse(raw);
  const before = localPersistPayload();
  const hadPendingCloudWrite = !!(_syncTimer || _activeSyncLatest || _activeSyncCompletions.size);
  const priceCache = DB._priceCache;
  const merged = mergeConcurrentLocalState(_localBase || incoming, localPersistPayload(), incoming, false);
  DB = mergeDefaults(merged.value);
  DB._priceCache = Object.assign({}, priceCache || {}, DB._priceCache || {});
  const reconciled = localPersistPayload();
  const changed = !_sameLocalValue(before, reconciled);
  const revision = changed ? ++_localSaveRevision : _localSaveRevision;
  if (changed && getSyncUrl()) _markCloudDirty();
  let persisted = false;
  if (!_sameLocalValue(reconciled, incoming)) {
    // Persist immediately. Waiting for a later user edit leaves LK_DB holding
    // the incoming one-tab blob, so closing this tab would still lose the
    // distinct edit that the merge preserved only in memory.
    _markLocalUnsaved();
    persisted = _writeLocalPayload(reconciled, merged.conflicts);
    if (!persisted) return { persisted:false, conflicts:merged.conflicts.length, changed };
    const vaultSaved = await _awaitVaultFlushForRevision(revision);
    if (!vaultSaved || !_clearLocalUnsaved(revision)) {
      if (revision === _localSaveRevision) {
        setSyncStatus('failed', 'Encrypted cross-tab merge could not be stored. Keep this tab open and export a backup.');
        showToast('A change from another tab is in memory but could not be stored safely. Keep this tab open and export a backup.', 'error');
      }
      return { persisted:false, conflicts:merged.conflicts.length, changed };
    }
  } else {
    _localBase = _cloneLocalValue(incoming);
    _stashLocalConflicts(merged.conflicts);
  }
  if (changed && hadPendingCloudWrite && getSyncUrl()) _scheduleCloudAfterLocalSave(revision);
  return { persisted, conflicts: merged.conflicts.length, changed };
}

async function _handleRemovedLocalStorage(){
  // A remove event is a cross-tab reset, not an empty update. Stop every
  // queued/active cloud write first and keep the persistent reset block.
  const quiesced = _cancelSyncForReset();
  let recoveryKey = null;
  try {
    recoveryKey = 'LK_DB_PRE_REMOTE_RESET_' + Date.now();
    protectedStorage.setItem(recoveryKey, JSON.stringify(localPersistPayload()));
  } catch (snapshotErr) {
    console.error('[storage reset] support-recovery snapshot failed', snapshotErr);
    try {
      recoveryKey = 'LK_DB_PRE_REMOTE_RESET_SESSION_' + Date.now();
      sessionStorage.setItem(recoveryKey, JSON.stringify(localPersistPayload()));
    } catch (sessionErr) {
      recoveryKey = null;
      console.error('[storage reset] session recovery snapshot also failed', sessionErr);
    }
  }
  await quiesced;
  DB = freshDB();
  _localBase = _cloneLocalValue(localPersistPayload());
  const resetRevision = ++_localSaveRevision;
  const hasCloud = !!getSyncUrl();
  let localResetSaved = true;
  if (!hasCloud) {
    localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    localResetSaved = await _persistLocalOnly({ revision:resetRevision });
  }
  renderAll();
  if (hasCloud) {
    setSyncStatus('failed', 'Another tab reset local data. Cloud writes remain paused until a pull or explicit push.');
    showToast(recoveryKey
      ? 'Another tab reset local data. This tab followed the reset. A technical snapshot was retained for support recovery.'
      : 'Another tab reset local data. This tab followed the reset, but its technical recovery snapshot could not be stored.',
      recoveryKey ? 'success' : 'error');
  } else {
    if (!localResetSaved) {
      setSyncStatus('failed', 'Another tab reset local data, but this browser could not store the empty state.');
      showToast('The reset is visible in memory but could not be stored in this browser. Keep this tab open until storage is available.', 'error');
      return { recoveryKey, persisted:false };
    }
    setSyncStatus('local', 'Another tab reset local data. No cloud sync is configured.');
    showToast(recoveryKey
      ? 'Another tab reset local data. This local-only tab followed the reset. A technical snapshot was retained for support recovery.'
      : 'Another tab reset local data. This local-only tab followed the reset, but its technical recovery snapshot could not be stored.',
      recoveryKey ? 'success' : 'error');
  }
  return { recoveryKey, persisted:true };
}

/* Cross-tab sync (#High-9): the storage event fires only in OTHER tabs. A
   merge writes back only when its canonical value differs from the incoming
   blob. The originating tab then receives that reconciled value, finds it
   identical and does not echo it, which prevents ping-pong loops. */
window.addEventListener('storage', (e) => {
  if (e.key === LK_VAULT && _vaultManager) {
    // Enabling, disabling, or changing the passphrase in another tab changes
    // the storage mode for this whole origin. A locked tab cannot safely
    // interpret that transition, so reload into the unlock gate. An unlocked
    // tab can decrypt a same-passphrase update and run the existing three-way
    // DB merge before persisting the reconciled encrypted snapshot.
    if (!e.newValue || !_vaultManager.isUnlocked()) {
      location.reload();
      return;
    }
    _vaultManager.applyExternalEnvelope(e.newValue).then(entries => {
      const raw = entries[LK_DB] || null;
      if (localStorage.getItem(LK_RESET_SYNC_BLOCK) || !raw) {
        return _handleRemovedLocalStorage();
      }
      return _reconcileIncomingLocalStorage(raw).then(() => { renderAll(); return null; });
    }).catch(err => {
      console.error('[vault] cross-tab update failed', err);
      showToast(err && err.code === 'reunlock-required'
        ? 'The encryption passphrase changed in another tab. Reloading so you can unlock again.'
        : 'Could not apply an encrypted update from another tab. Reloading to protect your data.', 'error');
      setTimeout(() => location.reload(), 500);
    });
    return;
  }
  if (e.key !== LK_DB) return;
  if (_vaultManager && _vaultManager.isEnabled()) return;
  if (_conflictResolvingNow) return;
  if (localStorage.getItem(LK_RESET_SYNC_BLOCK)) {
    // A stale tab can race the reset event and write its old blob after the
    // primary key was removed. Delete that resurrection immediately. The
    // remove event then tells the stale writer to follow the reset too.
    if (e.newValue) protectedStorage.removeItem(LK_DB);
    _handleRemovedLocalStorage().catch(err => console.error('[storage reset] failed', err));
    return;
  }
  if (!e.newValue) {
    _handleRemovedLocalStorage().catch(err => console.error('[storage reset] failed', err));
    return;
  }
  _reconcileIncomingLocalStorage(e.newValue)
    .then(() => renderAll())
    .catch(err => {
      console.error('[storage] cross-tab merge failed', err);
      setSyncStatus('failed', 'Could not safely apply a change from another tab.');
    });
});

/* ── Event-driven router (#Med-8) ────────────────────────────────────────────
   The URL hash is the single source of truth for the visible tab. Nav clicks,
   the back/forward buttons, and the mobile swipe-back gesture all change the
   hash; hashchange (with popstate as a belt-and-braces) re-derives the tab and
   repaints. showPage() is a pure render primitive that never touches history,
   so the DOM and the URL can no longer drift apart. */
function currentRoute(){
  const k = (location.hash || '').replace(/^#/, '');
  return (Array.isArray(TABS) && TABS.some(t => t.key === k)) ? k : 'dashboard';
}
function route(){ showPage(currentRoute()); }
function navigate(key){
  // Setting a new hash fires hashchange → route(). If the hash is unchanged
  // (re-tapping the active tab) hashchange won't fire, so render directly.
  if (currentRoute() === key) showPage(key);
  else location.hash = '#' + key;
}
window.addEventListener('hashchange', route);
window.addEventListener('popstate', route);

/* ═══════════════════════════════════════════════════════════════════════
   CONFLICT MODAL
   ═══════════════════════════════════════════════════════════════════════ */
function showConflictModal(opts){
  document.getElementById('conflict-modal')?.remove();
  const remoteAgo = opts.remoteAt ? relTime(opts.remoteAt) : 'just now';
  const wrap = document.createElement('div');
  wrap.id = 'conflict-modal';
  wrap.className = 'overlay open';
  wrap.innerHTML = `
    <div class="modal" style="max-width:520px" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${WARN_ICON} Sync conflict</h3></div>
      <div class="modal-body">
        <div style="color:var(--text2);line-height:1.6">Someone (or another tab) updated the cloud sheet ${kjrEscape(remoteAgo)}. Your local edits haven't been saved yet.</div>
        <div class="stat-box y" style="margin-top:14px;font-size:12px;color:var(--text2);line-height:1.7">
          local: ${DB.stocks.length} stocks · ${DB.crypto.length} crypto · ${DB.cash.length} cash · ${DB.cpfHistory.length} CPF entries · ${DB.income.length} income · ${DB.expenses.length} expenses
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" data-click="dismissConflict">Keep editing</button>
        <button class="btn" id="cf-pull">Discard local, pull cloud</button>
        <button class="btn btn-danger" id="cf-force">Overwrite cloud with local</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  // Keyboard access: Escape dismisses (same as Keep editing), Tab is trapped
  // so focus cannot escape the modal, and the default action gets initial focus.
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape'){ e.preventDefault(); const b = wrap.querySelector('[data-click="dismissConflict"]'); if (b) b.click(); return; }
    if (e.key !== 'Tab') return;
    const btns = Array.from(wrap.querySelectorAll('button')).filter(el => el.offsetParent !== null);
    if (!btns.length) return;
    const first = btns[0], last = btns[btns.length - 1];
    if (e.shiftKey){ if (document.activeElement === first){ e.preventDefault(); last.focus(); } }
    else if (document.activeElement === last){ e.preventDefault(); first.focus(); }
  });
  const _cfFirst = wrap.querySelector('button'); if (_cfFirst) _cfFirst.focus();
  document.getElementById('cf-pull').onclick = async () => {
    wrap.remove();
    // Same cancellation as cf-force below: a debounced or in-flight push
    // still carries the pre-pull payload and old stamp, and would land
    // right after the pull, conflict again, and reopen this modal in a loop.
    if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
    if (_activeSyncController) { try { _activeSyncController.abort(); } catch(_){} _activeSyncController = null; }
    await pullFromRemote({ discardLocalChanges:true });
  };
  document.getElementById('cf-force').onclick = async () => {
    wrap.remove();
    return overwriteRemoteWithLocal();
  };
}

/* Called only by the conflict modal's explicit overwrite action. Snapshot the
   current local data at the click, not an earlier failed upload. */
async function overwriteRemoteWithLocal(){
  if (!legacyBackendAllowed() || isLocalPreview()) {
    setSyncStatus('local', 'Cloud overwrite is disabled in this mode');
    return false;
  }
  const url = getSyncUrl();
  if (!url) { setSyncStatus('local'); return false; }
  const forceRevision = _localSaveRevision;
  if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
  if (_activeSyncController) { try { _activeSyncController.abort(); } catch(_){} _activeSyncController = null; }
  try {
    const obj = syncPayload();
    delete obj.lastSeenRemoteAt;
    setSyncStatus('syncing');
    const resp = await fetch(url, {
      method:'POST', mode:'cors', redirect:'follow',
      headers:{ 'Content-Type':'text/plain;charset=utf-8' },
      body:JSON.stringify(obj)
    });
    const parsed = await safeJson(resp);
    if (!parsed.ok) {
      _recordSyncFailure('write', parsed.data ? 'backend_error' : 'non_json', {status:parsed.status});
      setSyncStatus('failed', 'Cloud overwrite was not confirmed. Local changes are still waiting to sync.');
      return false;
    }
    if (_rejectLossyAck(parsed.data)) return false;
    if (!_validWriteAck(parsed.data)) {
      _recordSyncFailure('write', 'unverified_timestamp');
      setSyncStatus('failed', 'Cloud overwrite did not include a valid acknowledgement and server revision. Local changes are still waiting to sync.');
      return false;
    }
    const stamp = parsed.data.savedAt;
    localStorage.setItem(LK_SYNC_TS, stamp);
    setLastPull(stamp, 'server');
    _setConfirmedCloudTimestamp(stamp);
    const pushedLatest = forceRevision === _localSaveRevision;
    if (pushedLatest) _clearCloudDirty(forceRevision);
    _clearSyncDiagnostic('write');
    setSyncStatus(pushedLatest ? 'synced' : 'syncing', pushedLatest ? '' : 'Newer local changes are waiting to sync');
    localStorage.removeItem(LK_LOSSY_SYNC_BLOCK);
    showToast('Cloud overwritten with local version', 'success');
    return true;
  } catch (err) {
    _recordSyncFailure('write', 'write_failed');
    setSyncStatus('failed', err.message);
    return false;
  }
}


/* ═══════════════════════════════════════════════════════════════════════
   SYNC PILL — visual state + durable details
   ═══════════════════════════════════════════════════════════════════════ */
let _syncStatusState = 'local';
let _syncStatusDetail = '';

function _syncDetailsModel(){
  const mode = backendMode();
  const diagnostics = _readSyncDiagnostics();
  const writeFailure = diagnostics.writeFailure || null;
  const readFailure = diagnostics.readFailure || null;
  let lossyBlocked = false;
  try { lossyBlocked = mode === 'legacy' && !!localStorage.getItem(LK_LOSSY_SYNC_BLOCK); } catch (_) {}
  let hasUrl = false;
  try { hasUrl = legacyBackendAllowed() && !!getSyncUrl(); } catch (_) {}
  const hasLocalPending = mode === 'legacy' && _hasLocalUnsaved();
  const hasCloudPending = mode === 'legacy' && _hasCloudDirty();
  const lossyRecord = (lossyBlocked || (writeFailure && writeFailure.code === 'lossy_ack'))
    ? ((writeFailure && writeFailure.code === 'lossy_ack') ? writeFailure : { code:'lossy_ack' }) : null;
  let state = _syncStatusState || 'local';
  let reason = '';
  let action = '';
  let failure = null;
  let pending = hasLocalPending ? 'Local save is pending or unconfirmed'
    : (hasCloudPending ? 'Local changes are waiting to reach cloud' : 'No local cloud changes pending');

  if (mode === 'nas') {
    pending = _nasPendingCount ? 'NAS changes are queued' : 'No NAS changes are queued';
    state = _nasState || state;
    if (state === 'conflict') {
      reason = 'NAS reported a conflict, and queued local data was retained.';
      action = 'Use the NAS conflict controls in Settings to choose how to continue.';
    } else if (state === 'failed') {
      reason = 'The NAS operation did not complete safely.';
      action = 'Open Settings and retry only after checking the NAS status.';
    } else if (_nasPendingCount) {
      reason = 'Local data is retained while the NAS queue is pending.';
      action = 'Open Settings to review the queue and retry when ready.';
    } else {
      reason = _nasReady ? 'NAS is authenticated for this tab.' : 'NAS is selected but this tab is not authenticated.';
      action = _nasReady ? 'No action needed.' : 'Open Settings to authenticate before using NAS sync.';
    }
  } else if (mode === 'legacy-readonly') {
    state = 'local';
    pending = 'Read-only rollback, edits are not saved';
    reason = 'This browser is showing a read-only legacy snapshot.';
    action = 'Return to NAS in Settings before making changes.';
  } else if (lossyRecord) {
    state = lossyBlocked ? 'pull-blocked' : 'failed';
    failure = lossyRecord;
    pending = hasLocalPending ? 'Local save is pending or unconfirmed'
      : (hasCloudPending ? 'Local changes are waiting to reach cloud' : 'Local data is retained by the sync guard');
    reason = _syncDiagReason(lossyRecord);
    action = 'Export a backup. Check that the latest Apps Script is deployed. If it is current, review the reported fields and their limits. Use Push to cloud, then Pull only after Push succeeds.';
  } else if (writeFailure) {
    state = 'failed';
    failure = writeFailure;
    pending = hasLocalPending ? 'Local save is pending or unconfirmed' : pending;
    reason = _syncDiagReason(writeFailure);
    action = 'Export a backup if needed, then retry Push to cloud from Settings.';
  } else if (readFailure) {
    state = 'failed';
    failure = readFailure;
    reason = _syncDiagReason(readFailure);
    action = 'Keep the local copy, check the backend, then retry Pull from cloud.';
  } else if (hasLocalPending) {
    state = 'failed';
    pending = 'Local save is pending or unconfirmed';
    reason = 'The latest local change has not been confirmed in protected storage.';
    action = 'Export a backup and keep this tab open until local storage is available.';
  } else if (hasCloudPending) {
    pending = 'Local changes are waiting to reach cloud';
    if (state === 'syncing') {
      reason = 'Local changes are being sent to the cloud.';
      action = 'Wait for the operation to finish.';
    } else {
      state = 'queued';
      reason = 'Local data is saved, but the cloud copy is not confirmed.';
      action = hasUrl ? 'Use Push to cloud before Pull from cloud.' : 'Open Settings and add the Apps Script URL.';
    }
  } else if (!hasUrl) {
    state = 'local';
    reason = 'No Apps Script URL is configured.';
    action = 'Use Settings if you want to connect a cloud copy.';
  } else if (state === 'syncing') {
    reason = 'A cloud operation is in progress.';
    action = 'Wait for the operation to finish.';
  } else if (state === 'failed') {
    reason = 'The last cloud operation did not complete safely.';
    action = 'Open Settings to review the operation and retry.';
  } else if (state === 'synced') {
    reason = 'The latest cloud operation completed.';
    action = 'No action needed.';
  } else {
    reason = 'Cloud sync is ready.';
    action = 'Use Push to cloud or Pull from cloud from Settings.';
  }

  let cloudStamp = '';
  let unconfirmedStamp = '';
  let contactConfirmed = false;
  if (mode === 'legacy') {
    try {
      const stamp = localStorage.getItem(LK_SYNC_TS);
      const confirmed = _confirmedCloudTimestamp();
      if (confirmed) cloudStamp = confirmed;
      if (stamp && stamp !== confirmed) unconfirmedStamp = stamp;
      contactConfirmed = !!stamp && !!confirmed && stamp === confirmed;
    } catch (_) {}
  }
  const technical = [];
  if (failure){
    technical.push('Code: ' + String(failure.code || 'unknown').toUpperCase());
    if (failure.status) technical.push('HTTP status: ' + String(failure.status));
    if (failure.code === 'lossy_ack'){
      if (failure.strippedKeys && failure.strippedKeys.length) technical.push('Stripped keys: ' + failure.strippedKeys.join(', '));
      if (failure.truncatedPaths && failure.truncatedPaths.length) technical.push('Truncated paths: ' + failure.truncatedPaths.join(', '));
      else if (failure.truncated) technical.push('Truncated paths: unavailable');
      if (failure.counts) technical.push('Reported counts: stripped ' + failure.counts.stripped + ', truncated ' + failure.counts.truncated);
    }
  } else {
    technical.push('No unresolved cloud failure recorded.');
  }
  if (_syncDiagnosticsStorageFailed) technical.push('Diagnostic record: could not be saved in this tab');
  if (hasLocalPending && mode === 'legacy' && !reason.includes('latest local change')) {
    reason += ' The latest local change is not confirmed in protected storage.';
    action = 'Export a backup before closing this tab. ' + action;
  }
  return {
    mode, state, reason, action, pending, failure,
    failureAt: failure ? (failure.at || 'Unknown') : 'None recorded',
    confirmedAt: cloudStamp || 'Unknown',
    unconfirmedAt: unconfirmedStamp,
    currentContactConfirmed: contactConfirmed,
    technical: technical.join('\n'),
    hasUrl
  };
}

function renderSyncDetails(){
  const overlay = document.getElementById('sync-details-modal');
  if (!overlay) return;
  const model = _syncDetailsModel();
  const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  const displayTime = value => value === 'Unknown' || value === 'None recorded'
    ? value : (_displaySyncTimestamp(value) || 'Unknown');
  const stateLabels = { local:'Local only', syncing:'Syncing', synced:'Synced', failed:'Sync failed', 'pull-blocked':'Cloud pull blocked', queued:'Queued', conflict:'Conflict' };
  const stateText = stateLabels[model.state] || 'Sync status';
  set('sync-details-state', stateText);
  set('sync-details-summary', stateText + ' · ' + model.pending);
  set('sync-details-reason', model.reason);
  set('sync-details-action', model.action);
  set('sync-details-pending', model.pending);
  set('sync-details-failure-at', displayTime(model.failureAt));
  set('sync-details-cloud-at', displayTime(model.confirmedAt));
  set('sync-details-technical', model.technical);
  const note = document.getElementById('sync-details-cloud-note');
  if (note){
    note.textContent = model.confirmedAt !== 'Unknown' && model.currentContactConfirmed
      ? 'Confirmed by the backend response'
      : (model.confirmedAt !== 'Unknown' && model.unconfirmedAt
        ? 'Latest contact was not confirmed, this is the last confirmed server timestamp'
        : (model.unconfirmedAt ? 'A local contact time exists, but the server timestamp was not confirmed' : 'No confirmed cloud timestamp'));
  }
  const push = document.getElementById('sync-details-push');
  const pull = document.getElementById('sync-details-pull');
  const settings = document.getElementById('sync-details-settings');
  if (push) push.hidden = !model.hasUrl || model.mode !== 'legacy';
  if (pull) pull.hidden = !model.hasUrl || model.mode !== 'legacy';
  if (settings) settings.hidden = model.mode === 'legacy' && model.hasUrl;
  const settingsSummary = document.getElementById('sync-settings-summary');
  if (settingsSummary) settingsSummary.textContent = stateText + ' · ' + model.pending;
}

function openSyncDetails(opener){
  const overlay = document.getElementById('sync-details-modal');
  if (!overlay) return;
  renderSyncDetails();
  overlay.classList.add('open');
  _setSyncExpanded(true);
  openModalFocus(overlay, closeSyncDetails, opener);
}

/* The sync row in the sidebar and the dot in the phone header both open the details modal. */
function _setSyncExpanded(open){
  ['sync-pill', 'sync-dot'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
}

function closeSyncDetails(){
  const overlay = document.getElementById('sync-details-modal');
  if (!overlay) return;
  overlay.classList.remove('open');
  _setSyncExpanded(false);
  closeModalFocus(overlay);
}

function openSyncSettings(){
  closeSyncDetails();
  navigate('settings');
}

function setSyncStatus(state, detail){
  _syncStatusState = state || 'local';
  _syncStatusDetail = typeof detail === 'string' ? detail.slice(0, 300) : '';
  const pill = document.getElementById('sync-pill');
  if (!pill) return;
  const label = document.getElementById('sync-pill-label') || pill;
  pill.classList.remove('s-local','s-syncing','s-synced','s-failed','s-queued','s-conflict');
  const ts = legacyBackendAllowed() ? localStorage.getItem(LK_SYNC_TS) : null;
  const diagnostics = state === 'synced' && legacyBackendAllowed() ? _readSyncDiagnostics() : null;
  const hasUnresolvedDiagnostic = !!(diagnostics && (diagnostics.readFailure || diagnostics.writeFailure));
  const visibleState = state === 'synced' && hasUnresolvedDiagnostic ? 'failed' : state;
  let pullBlocked = false;
  if (visibleState === 'failed' && legacyBackendAllowed()) {
    try { pullBlocked = !!localStorage.getItem(LK_LOSSY_SYNC_BLOCK); } catch (_) {}
  }
  let text = '', cls = '';
  switch (visibleState) {
    case 'local':   cls = 's-local';   text = 'Local only'; break;
    case 'syncing': cls = 's-syncing'; text = 'Syncing'; break;
    case 'synced':  cls = 's-synced';  text = 'Synced'; break;
    case 'failed':  cls = 's-failed';  text = pullBlocked ? 'Pull blocked' : 'Sync failed'; break;
    case 'queued':  cls = 's-queued';  text = 'Queued'; break;
    case 'conflict':cls = 's-conflict'; text = 'Conflict'; break;
  }
  if (cls) pill.classList.add(cls);
  label.textContent = text;
  // "Synced" carries its age ("2m ago") beside it. Both parts are visible text, so the accessible name repeats them.
  const age = visibleState === 'synced' ? _syncAgeText() : '';
  const ageEl = document.getElementById('sync-pill-age');
  if (ageEl) ageEl.textContent = age;
  const spoken = 'Sync status: ' + text + (age ? ', ' + age : '');
  pill.setAttribute('aria-label', spoken);
  const visibleDetail = detail || (visibleState === 'failed' && hasUnresolvedDiagnostic
    ? _syncDiagReason(diagnostics.writeFailure || diagnostics.readFailure)
    : '');
  pill.title = visibleDetail || (visibleState === 'synced'
    ? (isNasMode() ? 'All queued changes are synced to NAS' : 'All changes pushed to the cloud')
    : (visibleState === 'local' ? 'No Apps Script URL set' : ''));
  _paintSyncDot(cls, spoken, pill.title);
  const det = document.getElementById('sync-status-detail');
  const confirmedTs = !isNasMode() ? _confirmedCloudTimestamp() : '';
  if (det) det.textContent = visibleDetail || (ts && confirmedTs && ts === confirmedTs ? 'Last confirmed cloud contact ' + relTime(confirmedTs) : (ts ? 'Cloud contact not confirmed by server' : 'No confirmed cloud contact'));
  // The sidebar row and the phone dot always carry the state in words.
  const details = document.getElementById('sync-details-modal');
  if (details && details.classList.contains('open')) renderSyncDetails();
}

/* How long ago the server last confirmed the cloud copy ("2m ago"), shown beside Synced. Empty in NAS mode and when the time is unknown. */
function _syncAgeText(){
  if (isNasMode()) return '';
  const ts = _confirmedCloudTimestamp();
  return ts ? relTime(ts) : '';
}

/* The phone header's sync dot mirrors the sidebar row: same state class, and its visually hidden label carries the words. */
function _paintSyncDot(cls, spoken, title){
  const dot = document.getElementById('sync-dot');
  if (!dot) return;
  dot.classList.remove('s-local','s-syncing','s-synced','s-failed','s-queued','s-conflict');
  if (cls) dot.classList.add(cls);
  const words = document.getElementById('sync-dot-label');
  if (words) words.textContent = spoken;
  dot.title = title || 'Open sync details';
}

/* Once a minute the age after "Synced" is recomputed. Any other state is left alone, so a failure is never repainted as synced. */
function _refreshSyncAge(){
  const pill = document.getElementById('sync-pill');
  if (!pill || !pill.classList.contains('s-synced')) return;
  const age = _syncAgeText();
  const ageEl = document.getElementById('sync-pill-age');
  if (ageEl) ageEl.textContent = age;
  const spoken = 'Sync status: Synced' + (age ? ', ' + age : '');
  pill.setAttribute('aria-label', spoken);
  const words = document.getElementById('sync-dot-label');
  if (words) words.textContent = spoken;
}

function updateSyncStatusPill(){
  if (isNasMode()) {
    _nasStatus(_nasState === 'synced' && !_nasPendingCount ? 'synced' : (_nasPendingCount ? 'queued' : 'local'),
      _nasPendingCount ? _nasPendingCount + ' change' + (_nasPendingCount === 1 ? '' : 's') + ' queued for NAS sync' : (NAS_RELEASE_ENABLED ? 'Sign in to sync with NAS' : 'NAS sync is held pending local release review'));
    return;
  }
  if (isLegacyReadonlyMode()) {
    setSyncStatus('local', 'Read-only rollback, Apps Script is disabled');
    return;
  }
  const diagnostics = _readSyncDiagnostics();
  let lossyBlocked = false;
  try { lossyBlocked = !!localStorage.getItem(LK_LOSSY_SYNC_BLOCK); } catch (_) {}
  if (_hasLocalUnsaved()) setSyncStatus('failed', 'Unsaved changes remain in this tab. Export a backup before closing it.');
  else if (lossyBlocked || (diagnostics.writeFailure && diagnostics.writeFailure.code === 'lossy_ack')) setSyncStatus('failed', 'Cloud writes are blocked because the backend may not preserve every submitted field. Export a backup, check the latest Apps Script, review field limits if current, then Push to cloud before Pull.');
  else if (diagnostics.writeFailure) setSyncStatus('failed', _syncDiagReason(diagnostics.writeFailure));
  else if (diagnostics.readFailure) setSyncStatus('failed', _syncDiagReason(diagnostics.readFailure));
  else if (_hasCloudDirty()) setSyncStatus('queued', 'Local changes have not reached the cloud. Use Push to cloud before pulling.');
  else if (!getSyncUrl()) setSyncStatus('local');
  else if (localStorage.getItem(LK_SYNC_TS)) setSyncStatus('synced', _confirmedCloudTimestamp() === localStorage.getItem(LK_SYNC_TS) ? '' : 'Last recorded cloud contact, server timestamp not confirmed');
  else setSyncStatus('local', 'URL saved, run a pull or push to sync');
}

async function manualSync(){
  if (isNasMode()) { await flushNasNow(); return; }
  if (isLegacyReadonlyMode()) { denyReadonlyMutation('Sync'); return; }
  if (!getSyncUrl()) { navigate('settings'); showToast('Set the Apps Script URL first'); return; }
  await pushToRemote();
}

async function manualPull(){
  if (!legacyBackendAllowed()) {
    showToast(isLegacyReadonlyMode() ? 'Read-only rollback cannot pull from Apps Script.' : 'NAS mode uses its authenticated controller, not Apps Script.', 'error');
    return false;
  }
  if (!getSyncUrl()) { showToast('Set the Apps Script URL first', 'error'); return; }
  const ok = await pullFromRemote({ allowSeed: true });
  if (ok) showToast('Pulled from cloud', 'success');
}

async function manualPush(){
  if (isNasMode()) { await flushNasNow(); return; }
  if (isLegacyReadonlyMode()) { denyReadonlyMutation('Push'); return; }
  if (!getSyncUrl()) { showToast('Set the Apps Script URL first', 'error'); return; }
  const afterReset = !!localStorage.getItem(LK_RESET_SYNC_BLOCK);
  if (afterReset && !confirm('Local data was reset and automatic cloud writes are paused. Push the current local data and replace the cloud copy?')) return;
  const ok = await pushToRemote({ allowResetOverride: afterReset, retryLossyBackend: true });
  // QA low-priority: guard the lookup, an absent pill (markup not yet
  // painted, or removed) used to throw here and silently swallow the
  // "Pushed to cloud" toast.
  const pill = document.getElementById('sync-pill');
  if (ok && pill && pill.classList.contains('s-synced')) showToast('Pushed to cloud', 'success');
}

function saveSyncUrlFromForm(){
  if (!legacyBackendAllowed()) {
    showToast(isLegacyReadonlyMode() ? 'Read-only rollback cannot change the Apps Script URL.' : 'NAS mode does not use Apps Script.', 'error');
    return false;
  }
  const v = document.getElementById('cfg-sync-url').value.trim();
  // Validate the URL is the Apps Script form, not something random pasted in
  if (v && !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec(\?.*)?$/.test(v)){
    if (!confirm('That URL does not look like a Google Apps Script Web App URL. Save anyway?')) return;
  }
  setSyncUrl(v);
  showToast(v ? 'URL saved' : 'URL cleared', 'success');
  renderDiagnostics();
  return true;
}

/* ─── Setup wizard ──────────────────────────────────────────────────────
   Four-step onboarding for first-time users. Steps:
     1. Create a Google Sheet
     2. Open Apps Script editor and paste the code
     3. Deploy as Web app and copy the URL
     4. Paste the URL into the app
   We auto-open on first launch (no DB + no URL set). User can dismiss with
   "Skip" — we set a localStorage flag so we don't pester them every reload. */
const LK_WIZARD_DISMISSED = 'kjr-pf-wizard-dismissed-v1';
let _swStep = 1;

function openSetupWizard(opener){
  _swStep = 1;
  const overlay = document.getElementById('setup-wizard');
  if (!overlay) return;
  overlay.classList.add('open');
  renderSetupWizardStep();
  openModalFocus(overlay, closeSetupWizard, opener);
}

function closeSetupWizard(){
  const overlay = document.getElementById('setup-wizard');
  if (overlay){
    overlay.classList.remove('open');
    closeModalFocus(overlay);
  }
  localStorage.setItem(LK_WIZARD_DISMISSED, '1');
}

function setupWizardNext(){
  if (_swStep === 4){
    // Final step: try to save the URL the user pasted in the wizard
    const v = (document.getElementById('sw-url-input')?.value || '').trim();
    if (v){
      if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec(\?.*)?$/.test(v)){
        if (!confirm('That URL does not look like a Google Apps Script Web App URL. Save anyway?')) return;
      }
      setSyncUrl(v);
      showToast('Connected, pulling your data', 'success');
      closeSetupWizard();
      pullFromRemote({ allowSeed: true });
      return;
    }
    closeSetupWizard();
    return;
  }
  _swStep++;
  renderSetupWizardStep();
}

function setupWizardBack(){
  if (_swStep > 1) _swStep--;
  renderSetupWizardStep();
}

function renderSetupWizardStep(){
  const body = document.getElementById('sw-body');
  const back = document.getElementById('sw-back');
  const next = document.getElementById('sw-next');
  if (!body) return;

  document.querySelectorAll('#sw-steps .sw-dot').forEach(d => {
    const n = Number(d.dataset.step);
    d.classList.toggle('active', n === _swStep);
    d.classList.toggle('done',   n <  _swStep);
  });

  back.style.display = _swStep > 1 ? '' : 'none';
  next.textContent   = _swStep === 4 ? 'Save URL & finish' : 'Next';

  if (_swStep === 1){
    body.innerHTML = `<div class="sw-step">
      <h4>Step 1: Create a Google Sheet</h4>
      <p>You'll need an empty Google Sheet to hold your data. Only you will have access to it. We never see it.</p>
      <ol>
        <li>Click the button below to open Google Sheets in a new tab.</li>
        <li>Click <strong>+ Blank</strong> to create a new sheet.</li>
        <li>Give it a name like <em>My Portfolio Tracker</em>.</li>
        <li>Leave the tab open, you'll come back to it.</li>
      </ol>
      <div class="actions">
        <a class="btn btn-primary" href="https://sheets.new" target="_blank" rel="noopener noreferrer">Open Google Sheets</a>
      </div>
    </div>`;
  } else if (_swStep === 2){
    body.innerHTML = `<div class="sw-step">
      <h4>Step 2: Paste the Apps Script code</h4>
      <p>In your new Google Sheet:</p>
      <ol>
        <li>Click <strong>Extensions → Apps Script</strong> in the menu.</li>
        <li>Delete whatever code is already there.</li>
        <li>Open the backend code (button below), click <strong>Copy raw file</strong>, and paste it in.</li>
        <li>Click <strong>Save</strong> (disk icon).</li>
        <li>Click the function dropdown, pick <code>initOnce</code>, then <strong>${PLAY_ICON} Run</strong>. Grant the permissions Google asks for, it needs to read/write your sheet and call Yahoo Finance / CoinGecko.</li>
      </ol>
      <div class="actions">
        <a class="btn btn-primary" href="https://github.com/julianchow21/Kujira-Portfolio/blob/main/Portfolio/Worker/apps-script.gs" target="_blank" rel="noopener noreferrer">Open the backend code</a>
      </div>
    </div>`;
  } else if (_swStep === 3){
    body.innerHTML = `<div class="sw-step">
      <h4>Step 3: Deploy as a Web App</h4>
      <p>Still in the Apps Script editor:</p>
      <ol>
        <li>Click <strong>Deploy → New deployment</strong>.</li>
        <li>Click the gear icon next to <em>Select type</em>, pick <strong>Web app</strong>.</li>
        <li>Description: <em>My Portfolio Tracker</em>.</li>
        <li>Execute as: <strong>Me</strong>.</li>
        <li>Who has access: <strong>Anyone</strong>.</li>
        <li>Click <strong>Deploy</strong> and copy the Web app URL (ends in <code>/exec</code>).</li>
      </ol>
      <p style="background:var(--amber-soft);border:1px solid var(--amber-border);color:var(--amber-ink);padding:10px;border-radius:8px;font-size:12px">
        ${WARN_ICON} The URL is your credential. Treat it like a password. Anyone with the URL can read and write your sheet. Don't share it.
      </p>
    </div>`;
  } else if (_swStep === 4){
    body.innerHTML = `<div class="sw-step">
      <h4>Step 4: Paste the URL here</h4>
      <p>Paste the URL you copied from the deploy dialog. We'll save it locally and pull your data.</p>
      <label class="lbl" for="sw-url-input">Apps Script URL</label>
      <input type="url" id="sw-url-input" class="fi" placeholder="https://script.google.com/macros/s/.../exec" spellcheck="false" autocomplete="off" aria-describedby="sw-url-help">
      <p id="sw-url-help" style="margin-top:14px;font-size:12px;color:var(--text3)">The URL is stored only in this browser. We never transmit it anywhere except to your own Apps Script.</p>
    </div>`;
    setTimeout(() => document.getElementById('sw-url-input')?.focus(), 100);
  }
}

function maybeShowWizardOnBoot(){
  // First-launch: no sync URL set AND no dismissed flag AND DB looks empty
  if (!navigator.onLine) return; // backend setup needs the network; degrade to the dashboard
  if (getSyncUrl()) return;
  if (localStorage.getItem(LK_WIZARD_DISMISSED)) return;
  if (DB.stocks.length || DB.crypto.length || DB.cash.length || DB.realestate.length || DB.cpfHistory.length) return;
  openSetupWizard();
}

/* ═══════════════════════════════════════════════════════════════════════
   OPTIONAL DEVICE ENCRYPTION
   AES-GCM protects the local database, price cache, Apps Script URL, and
   technical recovery snapshots. PBKDF2 derives a non-exportable key from a
   passphrase that is never stored. The Google Sheet remains independently
   readable through the user's Google account, so this is device-at-rest
   protection rather than end-to-end encryption of the cloud copy.
   ═══════════════════════════════════════════════════════════════════════ */
function _vaultSetMessage(id, message, isError){
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message || '';
  el.style.color = isError ? 'var(--red)' : '';
}

function _downloadVaultEnvelope(){
  try {
    const raw = _vaultManager.exportEnvelope();
    const blob = new Blob([raw], { type:'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kujira-portfolio-encrypted-vault-' + _isoDate(new Date()) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch (err) {
    _vaultSetMessage('vault-unlock-error', err && err.message ? err.message : String(err), true);
    return false;
  }
}

function _importVaultEnvelope(input){
  if (denyReadonlyMutation('Encrypted vault import')) {
    if (input) input.value = '';
    return false;
  }
  const file = input && input.files && input.files[0];
  if (!file || !_vaultManager) return;
  const reader = new FileReader();
  reader.onerror = () => {
    _vaultSetMessage('vault-unlock-error', 'Could not read that encrypted vault file.', true);
    input.value = '';
  };
  reader.onload = () => {
    try {
      const raw = String(reader.result || '');
      if (!confirm('Replace this browser\'s encrypted vault with the selected file? The current encrypted copy will be overwritten.')) {
        input.value = '';
        return;
      }
      if (!_downloadVaultEnvelope()) {
        _vaultSetMessage('vault-unlock-error', 'Restore cancelled because the current encrypted vault could not be downloaded first.', true);
        input.value = '';
        return;
      }
      _vaultManager.replaceEnvelope(raw);
      location.reload();
    } catch (err) {
      _vaultSetMessage('vault-unlock-error', err && err.message ? err.message : 'That is not a valid encrypted vault file.', true);
      input.value = '';
    }
  };
  reader.readAsText(file);
}

function _resetEncryptedBrowserData(){
  if (denyReadonlyMutation('Encrypted vault reset')) return false;
  if (!_vaultManager) return;
  const answer = prompt(
    'This deletes the encrypted copy in this browser after downloading an encrypted recovery file. Your Google Sheet and other downloaded backups are not deleted.\n\n' +
    'Type RESET to continue.'
  );
  if (answer !== 'RESET') return;
  if (!_downloadVaultEnvelope()) {
    _vaultSetMessage('vault-unlock-error', 'Reset cancelled because the encrypted recovery file could not be downloaded.', true);
    return;
  }
  _vaultManager.resetEncryptedData();
  location.reload();
}

function showVaultUnlockGate(){
  const gate = document.getElementById('vault-gate');
  const form = document.getElementById('vault-unlock-form');
  const pass = document.getElementById('vault-unlock-passphrase');
  const unlockBtn = document.getElementById('vault-unlock-btn');
  const exportBtn = document.getElementById('vault-export-btn');
  const importBtn = document.getElementById('vault-import-btn');
  const importInput = document.getElementById('vault-import-input');
  const resetBtn = document.getElementById('vault-reset-btn');
  if (!gate || !form || !pass || !unlockBtn) {
    return Promise.reject(new Error('The encryption unlock screen is missing.'));
  }
  gate.classList.add('open');
  if (!_vaultManager) {
    _vaultSetMessage('vault-unlock-error', 'The encryption module did not load. Protected data was left untouched. Reload while online.', true);
    unlockBtn.disabled = true;
    return new Promise(() => {});
  }
  if (exportBtn) exportBtn.onclick = () => _downloadVaultEnvelope();
  if (importBtn && importInput) importBtn.onclick = () => {
    if (denyReadonlyMutation('Encrypted vault import')) {
      importInput.value = '';
      return;
    }
    importInput.click();
  };
  if (importInput) importInput.onchange = () => _importVaultEnvelope(importInput);
  if (resetBtn) resetBtn.onclick = () => _resetEncryptedBrowserData();
  return new Promise(resolve => {
    form.onsubmit = async event => {
      event.preventDefault();
      unlockBtn.disabled = true;
      _vaultSetMessage('vault-unlock-error', 'Unlocking…', false);
      try {
        await _vaultManager.unlock(pass.value);
        pass.value = '';
        gate.classList.remove('open');
        _vaultSetMessage('vault-unlock-error', '', false);
        resolve(true);
      } catch (err) {
        pass.value = '';
        _vaultSetMessage('vault-unlock-error', err && err.message ? err.message : 'Could not unlock protected data.', true);
        pass.focus();
      } finally {
        unlockBtn.disabled = false;
      }
    };
    setTimeout(() => pass.focus(), 0);
  });
}

function _nasDisplayError(error, fallback){
  const code = _nasErrorCode(error);
  const messages = {
    PORTFOLIO_NAS_AUTH_INPUT: 'Enter a valid email, password or authenticator code.',
    PORTFOLIO_NAS_AUTH_FAILED: 'Sign-in or verification failed.',
    PORTFOLIO_NAS_AAL2_REQUIRED: 'A verified TOTP challenge is required before opening finance data.',
    PORTFOLIO_NAS_BOUNDARY_FAILED: 'The NAS owner check failed, finance data stayed closed.',
    PORTFOLIO_NAS_ENCRYPTION_LOCKED: 'Unlock the device vault before using NAS.',
    PORTFOLIO_NAS_CAS_FAILED: 'NAS reported a conflict, your queued data was retained.',
    PORTFOLIO_NAS_RECOVERY_REASON: 'The NAS recovery journal does not accept this recovery reason.'
  };
  return messages[code] || fallback || 'NAS request failed, finance data stayed closed.';
}

function renderBackendBanner(){
  const banner = document.getElementById('backend-banner');
  const copy = document.getElementById('backend-banner-copy');
  if (!banner || !copy) return;
  const mode = backendMode();
  if (mode === 'legacy-readonly') {
    banner.hidden = false;
    banner.className = 'backend-banner backend-banner-readonly';
    copy.textContent = 'Read-only legacy rollback. Apps Script is disabled, and edits are reverted to the saved local snapshot.';
    return;
  }
  if (mode === 'nas') {
    banner.hidden = false;
    banner.className = 'backend-banner backend-banner-nas';
    if (!NAS_RELEASE_ENABLED) {
      copy.textContent = 'NAS candidate is disabled pending local durability and cancellation review. Legacy Apps Script remains available.';
    } else if (_nasPendingCount) {
      copy.textContent = _nasPendingCount + ' NAS change' + (_nasPendingCount === 1 ? '' : 's') + ' queued. Server hydrate is paused until the queue is resolved.';
    } else if (_nasState === 'conflict') {
      copy.textContent = 'NAS conflict. Your desired local state is retained in the encrypted queue.';
    } else {
      copy.textContent = _nasReady ? 'Authenticated NAS backend.' : 'NAS backend selected. Sign in to open finance data.';
    }
    return;
  }
  banner.hidden = true;
  banner.className = 'backend-banner';
  copy.textContent = '';
}

function loadBackendSettingsUI(){
  const mode = backendMode();
  const modeLabel = document.getElementById('backend-mode-label');
  const origin = document.getElementById('cfg-nas-origin');
  const key = document.getElementById('cfg-nas-anon-key');
  const activate = document.getElementById('btn-activate-nas');
  const importBtn = document.getElementById('btn-import-legacy-nas');
  const rollbackBtn = document.getElementById('btn-nas-readonly');
  const returnBtn = document.getElementById('btn-return-to-nas');
  const settingsSignout = document.getElementById('btn-nas-settings-signout');
  const marketWarning = document.getElementById('nas-market-warning');
  const intro = document.getElementById('nas-intro');
  const status = document.getElementById('nas-config-status');
  const legacyControls = document.querySelectorAll('#legacy-sync-card [data-click="saveSyncUrl"], #legacy-sync-card [data-click="manualPull"], #legacy-sync-card [data-click="manualPush"], #legacy-sync-card [data-click="manualSync"]');
  if (modeLabel) {
    modeLabel.textContent = mode === 'nas' ? 'NAS' : (mode === 'legacy-readonly' ? 'Legacy read-only' : 'Legacy Apps Script');
    modeLabel.style.color = mode === 'legacy' ? '' : 'var(--amber-ink)';
  }
  if (origin) origin.value = location.origin === 'null' ? '' : location.origin;
  if (key && mode !== 'legacy') key.value = '';
  if (activate) {
    activate.style.display = mode === 'legacy' ? '' : 'none';
    activate.disabled = !NAS_RELEASE_ENABLED;
    activate.title = NAS_RELEASE_ENABLED ? '' : 'NAS activation is held until the local release gates pass.';
  }
  if (importBtn) importBtn.style.display = mode === 'nas' && _nasReady ? '' : 'none';
  if (rollbackBtn) rollbackBtn.style.display = mode === 'nas' ? '' : 'none';
  if (returnBtn) returnBtn.style.display = mode === 'legacy-readonly' ? '' : 'none';
  if (settingsSignout) settingsSignout.style.display = mode === 'nas' && _nasReady ? '' : 'none';
  if (marketWarning) marketWarning.hidden = mode !== 'nas';
  if (intro && NAS_RELEASE_ENABLED) intro.textContent = 'Choose where this browser stores and syncs portfolio data. NAS uses the private same-origin Supabase gateway with account sign-in and verified TOTP. Device encryption must be enabled before activation.';
  legacyControls.forEach(control => {
    control.disabled = mode !== 'legacy';
    control.setAttribute('aria-disabled', mode !== 'legacy' ? 'true' : 'false');
  });
  if (status) {
    if (mode === 'legacy') {
      status.textContent = NAS_RELEASE_ENABLED
        ? 'Legacy Apps Script writes are active until NAS is explicitly activated.'
        : 'Legacy Apps Script writes are active. NAS activation is held pending local release review.';
    } else if (mode === 'legacy-readonly') {
      status.textContent = 'Rollback view only. Return to NAS to write again.';
    } else if (_nasImportReceipt) {
      status.textContent = 'Last legacy import receipt, source ' + _nasImportReceipt.sourceHash + ', records ' + _nasImportReceipt.recordsHash;
    } else {
      status.textContent = _nasReady ? 'NAS authenticated in this tab.' : 'NAS is awaiting authentication.';
    }
  }
  setNasConflictActions(_nasState === 'conflict' || _nasConflictRetryReady);
  renderBackendBanner();
}

function _loadNasImportReceipt(){
  try {
    const raw = window.localStorage.getItem(LK_NAS_IMPORT_RECEIPT);
    const value = raw ? JSON.parse(raw) : null;
    if (value && typeof value.sourceHash === 'string' && typeof value.recordsHash === 'string') {
      _nasImportReceipt = { sourceHash: value.sourceHash, recordsHash: value.recordsHash, importedAt: value.importedAt || '' };
    }
  } catch (_) { _nasImportReceipt = null; }
}

function setNasConflictActions(show){
  const panel = document.getElementById('nas-conflict-actions');
  const keep = document.getElementById('nas-rebase-pending');
  const discard = document.getElementById('nas-discard-pending');
  const restore = document.getElementById('nas-restore-recovery');
  const retry = document.getElementById('nas-retry-conflict');
  const active = !!show && isNasMode() && _nasReady && !!_nasController;
  if (!active) _nasConflictRetryReady = false;
  if (panel) panel.hidden = !active;
  if (keep) keep.hidden = !active || _nasConflictRetryReady;
  if (discard) discard.hidden = !active || _nasConflictRetryReady;
  if (restore) restore.hidden = !active || _nasConflictRetryReady;
  if (retry) retry.hidden = !active || !_nasConflictRetryReady;
}

function showNasConflictRetry(){
  _nasConflictRetryReady = true;
  setNasConflictActions(true);
  const note = document.getElementById('nas-conflict-note');
  if (note) note.textContent = 'Queued data was rebased. Retry NAS sync only when you are ready.';
}

function _looksLikeNasDb(value){
  return !!(value && typeof value === 'object' && !Array.isArray(value)
    && Array.isArray(value.stocks) && Array.isArray(value.crypto)
    && Array.isArray(value.cash));
}

function _nasResultDb(value, names){
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const name of (names || [])) {
      if (_looksLikeNasDb(value[name])) return value[name];
    }
    if (_looksLikeNasDb(value)) return value;
  }
  return null;
}

function _nasQueuedCount(result, fallback){
  if (result && Number.isFinite(Number(result.queued))) return Math.max(0, Number(result.queued));
  if (result && Array.isArray(result.operations)) return result.operations.length;
  return Number.isFinite(Number(fallback)) ? Math.max(0, Number(fallback)) : 0;
}

async function rebaseNasPending(){
  if (isLocalPreview()) { _nasStatus('local', 'Preview, NAS writes are disabled'); return false; }
  if (!isNasMode() || !_nasReady || !_nasController || _nasState !== 'conflict') {
    showToast('Keep queued data is available only after a NAS conflict.', 'error');
    return false;
  }
  if (!confirm('Keep the queued data and rebase it on the current NAS version? No retry will run until you choose it.')) return false;
  const run = _nasEnqueue(async () => {
    if (typeof _nasController.rebasePending !== 'function') throw new Error('This NAS controller cannot rebase queued data yet');
    const result = await _nasController.rebasePending();
    const desired = _nasResultDb(result, ['desiredDb', 'db']);
    if (!desired) throw new Error('NAS returned no rebased desired database');
    DB = mergeDefaults(desired);
    DB._priceCache = readNasPriceCache();
    persistNasAppDb(DB, 'queued');
    if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
    _nasPendingCount = _nasQueuedCount(result, _nasPendingCount);
    _nasStatus('queued', 'Queued NAS data was rebased and remains pending');
    showNasConflictRetry();
    loadBackendSettingsUI();
    renderAll();
    showToast('Queued data kept. Use Retry queued sync when you are ready.', 'success');
    return true;
  });
  try {
    return await run;
  } catch (error) {
    _nasStatus('conflict', _nasDisplayError(error, 'NAS could not rebase the queued data.'));
    return false;
  }
}

async function discardNasPending(){
  if (isLocalPreview()) { _nasStatus('local', 'Preview, NAS writes are disabled'); return false; }
  if (!isNasMode() || !_nasReady || !_nasController || _nasState !== 'conflict') {
    showToast('Use current NAS data is available only after a NAS conflict.', 'error');
    return false;
  }
  if (!confirm('Discard the queued local data and use the current NAS data? This cannot be undone here.')) return false;
  const run = _nasEnqueue(async () => {
    if (typeof _nasController.discardPending !== 'function') throw new Error('This NAS controller cannot discard queued data yet');
    const result = await _nasController.discardPending();
    const serverDb = _nasResultDb(result, ['serverDb', 'db']);
    if (!serverDb) throw new Error('NAS returned no current server database');
    DB = mergeDefaults(serverDb);
    DB._priceCache = readNasPriceCache();
    persistNasAppDb(DB, 'synced');
    persistNasPriceCache(DB);
    if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
    _nasPendingCount = 0;
    _nasStatus('synced', 'Current NAS data is now displayed');
    loadBackendSettingsUI();
    renderAll();
    showToast('Current NAS data loaded. Queued local data was discarded.', 'success');
    return true;
  });
  try {
    return await run;
  } catch (error) {
    _nasStatus('conflict', _nasDisplayError(error, 'NAS could not discard queued data.'));
    return false;
  }
}

async function restoreLatestRecoveryNas(){
  if (isLocalPreview()) { _nasStatus('local', 'Preview, NAS writes are disabled'); return false; }
  if (!isNasMode() || !_nasReady || !_nasController || _nasState !== 'conflict') {
    showToast('Recovery restore is available only after a NAS conflict.', 'error');
    return false;
  }
  const run = _nasEnqueue(async () => {
    if (typeof _nasController.listRecovery !== 'function' || typeof _nasController.restoreRecovery !== 'function') {
      throw new Error('This NAS controller does not expose recovery restore yet');
    }
    const listed = await _nasController.listRecovery();
    const entries = Array.isArray(listed) ? listed
      : (listed && Array.isArray(listed.entries) ? listed.entries : []);
    const last = entries.length ? entries[entries.length - 1] : null;
    if (!last) {
      showToast('No NAS recovery entry is available.', 'error');
      return false;
    }
    if (!confirm('Restore the latest encrypted recovery snapshot, then queue it for NAS sync?')) return false;
    const result = await _nasController.restoreRecovery(last);
    const restored = _nasResultDb(result, ['db', 'restoredDb', 'serverDb']);
    if (!restored) throw new Error('NAS returned no recovery database');
    const state = await _nasController.stage(_nasCachePayload(restored));
    DB = mergeDefaults(restored);
    DB._priceCache = readNasPriceCache();
    persistNasAppDb(DB, 'queued');
    persistNasPriceCache(DB);
    if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
    _nasPendingCount = _nasQueuedCount(state, 1);
    _nasStatus('queued', 'Latest recovery snapshot was staged for NAS sync');
    loadBackendSettingsUI();
    renderAll();
    showToast('Latest recovery snapshot queued for NAS sync.', 'success');
    return true;
  });
  try {
    return await run;
  } catch (error) {
    _nasStatus('conflict', _nasDisplayError(error, 'NAS recovery restore failed.'));
    return false;
  }
}

async function retryNasConflict(){
  if (isLocalPreview()) { _nasStatus('local', 'Preview, NAS sync is disabled'); return false; }
  if (!_nasConflictRetryReady) {
    showToast('Rebase queued data first, then retry deliberately.', 'error');
    return false;
  }
  _nasConflictRetryReady = false;
  setNasConflictActions(false);
  return flushNasNow();
}

async function activateNasFromForm(){
  if (backendMode() !== 'legacy') return false;
  if (!NAS_RELEASE_ENABLED) {
    showToast('NAS activation is held pending local durability and cancellation review.', 'error');
    return false;
  }
  if (!nasVaultReady()) {
    showToast('Enable and unlock device encryption before activating NAS.', 'error');
    return false;
  }
  if (!window.KjrNas || !window.KjrMigration || !window.supabase) {
    showToast('NAS support scripts did not load. Activation was not saved.', 'error');
    return false;
  }
  const input = document.getElementById('cfg-nas-anon-key');
  const value = input ? input.value.trim() : '';
  try {
    writeNasConfig(value);
    if (input) input.value = '';
    setBackendMode('nas');
    location.reload();
    return true;
  } catch (error) {
    if (input) input.value = '';
    showToast(error && error.message ? error.message : 'NAS configuration was rejected.', 'error');
    return false;
  }
}

function switchNasToReadonly(){
  if (!isNasMode()) return false;
  if (!confirm('Switch to the legacy read-only rollback view? NAS writes will stop after reload.')) return false;
  setBackendMode('legacy-readonly');
  location.reload();
  return true;
}

function returnToNas(){
  if (!isLegacyReadonlyMode()) return false;
  if (!nasVaultReady()) {
    showToast('Unlock device encryption before returning to NAS.', 'error');
    return false;
  }
  try { readNasConfig(); } catch (error) {
    showToast('NAS configuration is invalid, so the rollback view stayed active.', 'error');
    return false;
  }
  setBackendMode('nas');
  location.reload();
  return true;
}

/* The blocked NAS gate must always have a local escape. This changes only the
   harmless mode flag, and deliberately does not inspect NAS config or finance
   keys before reloading into the vault-gated read-only path. */
function openLegacyReadonlyEscape(){
  if (!isNasMode()) return false;
  setBackendMode('legacy-readonly');
  location.reload();
  return true;
}

/* If the vault is already unlocked, a rejected NAS config can be replaced in
   place. The origin is still fixed by writeNasConfig(), and the anon key only
   crosses the protected exact-key adapter. */
function replaceNasConfigFromBlockedGate(){
  if (!isNasMode() || !nasVaultReady()) {
    showToast('Unlock device encryption before replacing the NAS configuration.', 'error');
    return false;
  }
  const input = document.getElementById('nas-blocked-anon-key');
  const value = input ? input.value.trim() : '';
  try {
    writeNasConfig(value);
    if (input) input.value = '';
    location.reload();
    return true;
  } catch (error) {
    if (input) input.value = '';
    showToast(error && error.message ? error.message : 'NAS configuration was rejected.', 'error');
    return false;
  }
}

function _nasSetGateMessage(message, isError){
  const el = document.getElementById('nas-auth-status');
  if (!el) return;
  el.textContent = message || '';
  el.style.color = isError ? 'var(--red)' : '';
}

function clearNasAuthFields(){
  ['nas-email', 'nas-password', 'nas-totp-code'].forEach(id => {
    const input = document.getElementById(id);
    if (input) input.value = '';
  });
  const qr = document.getElementById('nas-totp-qr');
  if (qr) {
    qr.querySelectorAll('img').forEach(img => img.removeAttribute('src'));
    qr.replaceChildren();
  }
  const secret = document.getElementById('nas-totp-secret');
  if (secret) secret.textContent = '';
  const note = document.getElementById('nas-factor-note');
  if (note) note.textContent = '';
  _nasFactorId = null;
  _nasEnrollment = null;
  _nasAuthStep = 'signin';
}

function renderNasAuthStep(step, opts){
  opts = opts || {};
  _nasAuthStep = step;
  const signin = document.getElementById('nas-signin-panel');
  const factor = document.getElementById('nas-factor-panel');
  const submit = document.getElementById('nas-auth-submit');
  const signout = document.getElementById('nas-auth-signout');
  if (signin) signin.hidden = step !== 'signin';
  if (factor) factor.hidden = step !== 'factor';
  if (submit) {
    submit.disabled = false;
    submit.textContent = step === 'signin' ? 'Sign in' : 'Verify and open portfolio';
  }
  if (signout) signout.hidden = step === 'signin' && !opts.showSignout;
}

/* The gate's heading and helper line, wording only, no auth path reads them. The blocked gate offers no sign-in (its form is hidden and its button gone), so it says the service is unavailable instead of asking for an account. showNasAuthGate sets the sign-in wording back, the same words index.html ships. */
function _nasSetGateText(blocked){
  const title = document.getElementById('nas-auth-title');
  const copy = document.getElementById('nas-auth-copy');
  if (title) title.textContent = blocked ? 'Cloud sync unavailable' : 'Open NAS portfolio';
  if (copy) copy.textContent = blocked
    ? 'NAS finance data stays closed until this is resolved.'
    : 'Your account and a verified authenticator challenge are required before finance data opens.';
}

function showNasAuthGate(){
  const gate = document.getElementById('nas-auth-gate');
  if (!gate) return;
  gate.classList.add('open');
  clearNasAuthFields();
  _nasAuthSessionPresent = false;
  const escape = document.getElementById('nas-readonly-escape');
  const replacement = document.getElementById('nas-blocked-config');
  const submit = document.getElementById('nas-auth-submit');
  if (escape) escape.hidden = true;
  if (replacement) replacement.hidden = true;
  if (submit) submit.hidden = false;
  _nasSetGateText(false);
  renderNasAuthStep('signin');
  _nasSetGateMessage('Sign in with your NAS account. A verified TOTP challenge is required.', false);
  const email = document.getElementById('nas-email');
  if (email) setTimeout(() => email.focus(), 0);
}

function showNasBlockedGate(message){
  const gate = document.getElementById('nas-auth-gate');
  if (!gate) return;
  gate.classList.add('open');
  clearNasAuthFields();
  _nasAuthSessionPresent = false;
  renderNasAuthStep('signin');
  _nasSetGateText(true);
  const signin = document.getElementById('nas-signin-panel');
  const submit = document.getElementById('nas-auth-submit');
  const signout = document.getElementById('nas-auth-signout');
  const escape = document.getElementById('nas-readonly-escape');
  const replacement = document.getElementById('nas-blocked-config');
  if (signin) signin.hidden = true;
  if (submit) { submit.disabled = true; submit.hidden = true; }
  if (signout) signout.hidden = true;
  if (escape) escape.hidden = false;
  if (replacement) replacement.hidden = !nasVaultReady();
  _nasSetGateMessage(message, true);
}

function renderNasFactor(enrolment){
  const qr = document.getElementById('nas-totp-qr');
  const secret = document.getElementById('nas-totp-secret');
  const note = document.getElementById('nas-factor-note');
  if (qr) qr.replaceChildren();
  if (secret) secret.textContent = '';
  if (enrolment) {
    const qrData = typeof enrolment.qrCode === 'string' ? enrolment.qrCode : '';
    if (qr && /^data:image\//i.test(qrData)) {
      const img = document.createElement('img');
      img.alt = 'Scan this NAS TOTP QR code';
      img.src = qrData;
      img.width = 180;
      img.height = 180;
      qr.appendChild(img);
    } else if (secret && typeof enrolment.secret === 'string' && enrolment.secret.length <= 512) {
      secret.textContent = 'Setup secret: ' + enrolment.secret;
    }
    if (note) note.textContent = 'No verified factor was found. Add this TOTP factor to your authenticator, then enter its current code.';
  } else if (note) {
    note.textContent = 'Enter the current code from your verified authenticator.';
  }
}

async function submitNasAuth(){
  if (_nasAuthBusy || !_nasController) return;
  const submit = document.getElementById('nas-auth-submit');
  _nasAuthBusy = true;
  if (submit) submit.disabled = true;
  try {
    if (_nasAuthStep === 'signin') {
      const emailEl = document.getElementById('nas-email');
      const passwordEl = document.getElementById('nas-password');
      const email = emailEl ? emailEl.value.trim() : '';
      const password = passwordEl ? passwordEl.value : '';
      try {
        await _nasController.signInWithPassword(email, password);
      } finally {
        if (passwordEl) passwordEl.value = '';
      }
      _nasAuthSessionPresent = true;
      const factors = await _nasController.listTotpFactors();
      const verifiedFactor = factors.find(factor => factor &&
        (factor.status === 'verified' || factor.verification_status === 'verified'));
      if (verifiedFactor) {
        _nasFactorId = verifiedFactor.id;
        _nasEnrollment = null;
      } else {
        const enrolled = await _nasController.enrolTotp('Kujira Portfolio');
        _nasEnrollment = {
          factorId: enrolled && enrolled.factorId,
          qrCode: enrolled && enrolled.qrCode,
          secret: enrolled && enrolled.secret,
          uri: enrolled && enrolled.uri
        };
        _nasFactorId = _nasEnrollment.factorId;
      }
      if (!kjrSafeId(_nasFactorId)) throw new Error('NAS did not return a valid TOTP factor');
      renderNasFactor(_nasEnrollment);
      renderNasAuthStep('factor');
      _nasSetGateMessage(_nasEnrollment ? 'TOTP factor enrolled, verify it to finish setup.' : 'Verify your TOTP code to continue.', false);
      const code = document.getElementById('nas-totp-code');
      if (code) setTimeout(() => code.focus(), 0);
      return;
    }

    const codeEl = document.getElementById('nas-totp-code');
    const code = codeEl ? codeEl.value.trim() : '';
    try {
      await _nasController.challengeAndVerify(_nasFactorId, code);
    } finally {
      if (codeEl) codeEl.value = '';
    }
    _nasSetGateMessage('Checking owner access before opening finance data…', false);
    await loadNasFinance();
    clearNasAuthFields();
    _nasAuthSessionPresent = false;
  } catch (error) {
    const keepSignout = _nasAuthSessionPresent;
    clearNasAuthFields();
    renderNasAuthStep('signin', { showSignout: keepSignout });
    _nasSetGateMessage(_nasDisplayError(error), true);
  } finally {
    _nasAuthBusy = false;
    if (submit && document.getElementById('nas-auth-gate')?.classList.contains('open')) submit.disabled = false;
  }
}

async function loadNasFinance(){
  if (!isNasMode() || !_nasController) throw new Error('NAS controller is not ready');
  requireNasVault();
  // pending() performs the owner/AAL2 boundary before it reads any queue or
  // user finance namespace. Never hydrate first, because desired queued state
  // is the user's current intent and must remain visible.
  const pending = await _nasController.pending();
  const status = _nasController.status();
  _nasUserId = status && status.userId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(_nasUserId || ''))) {
    throw new Error('NAS did not verify a user identity');
  }
  const cache = readNasPriceCache();
  const appCache = readNasAppDb();
  if (pending && pending.count > 0) {
    DB = mergeDefaults(pending.desiredDb || freshDB());
    DB._priceCache = cache;
    persistNasAppDb(DB, 'queued');
    if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
    _nasPendingCount = pending.count;
    _nasReady = true;
    _nasStatus('queued', pending.count + ' change' + (pending.count === 1 ? '' : 's') + ' queued, hydrate paused');
  } else if (appCache && (appCache.state === 'pending-stage' || appCache.state === 'queued')) {
    /* A cache marker without a queue means a previous stage reached the
       encrypted app-db write but did not receive a durable queue result (or
       the queue was damaged). Hydrate the verified baseline first, then
       re-stage the cached desired state. Never overwrite it by silently
       accepting the server snapshot. */
    await _nasController.hydrate();
    DB = mergeDefaults(appCache.db || freshDB());
    DB._priceCache = cache;
    _nasReady = true;
    try {
      const recovered = await _nasController.stage(_nasCachePayload(DB));
      _nasPendingCount = _nasQueuedCount(recovered, 0);
      persistNasAppDb(DB, _nasPendingCount ? 'queued' : 'synced');
      persistNasPriceCache(DB);
      if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
      _nasStatus(_nasPendingCount ? 'queued' : 'synced', _nasPendingCount
        ? _nasPendingCount + ' recovered NAS change' + (_nasPendingCount === 1 ? '' : 's') + ' queued'
        : 'NAS cache matched the hydrated snapshot');
    } catch (error) {
      /* Keep the recovery cache marker and leave the controller queue intact
         if its write failed. The caller stays behind the auth gate and can
         retry after the failure is understood. */
      _nasReady = false;
      _nasStatus(_nasConflict(error) ? 'conflict' : 'failed', _nasConflict(error)
        ? 'Recovered NAS data still has a conflict, no server hydrate replaced it'
        : 'Recovered NAS data could not be re-queued, no server hydrate replaced it');
      throw error;
    }
  } else {
    const hydrated = await _nasController.hydrate();
    DB = mergeDefaults(hydrated || freshDB());
    DB._priceCache = cache;
    persistNasAppDb(DB, 'synced');
    persistNasPriceCache(DB);
    if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
    _nasPendingCount = 0;
    _nasReady = true;
    _nasStatus('synced', 'NAS snapshot hydrated');
  }
  clearNasAuthFields();
  _nasAuthSessionPresent = false;
  const gate = document.getElementById('nas-auth-gate');
  if (gate) gate.classList.remove('open');
  loadSettingsForm();
  renderAll();
  route();
}

async function signOutNas(){
  if (isLocalPreview()) {
    _nasStatus('local', 'Preview, NAS auth writes are disabled');
    return false;
  }
  if (!_nasController) {
    clearNasAuthFields();
    _nasAuthSessionPresent = false;
    location.reload();
    return false;
  }
  /* Invalidate queued app-side saves before the first await. The controller
     has its own lifecycle fence for remote flushes, while this generation
     fence prevents a late cache write or success acknowledgement from a
     signed-out app save. */
  _nasAppGeneration += 1;
  _nasAuthBusy = true;
  if (_nasSyncTimer) { clearTimeout(_nasSyncTimer); _nasSyncTimer = null; }
  const controller = _nasController;
  /* Sign-out is the cancellation boundary. Do not enqueue it behind a
     blocked local save, because the controller must be reached while an
     active flush can still be cancelled under its bounded deadline. */
  const run = Promise.resolve().then(() => controller.signOut());
  try { await run; } catch (_) {}
  // KjrNas preserves durable unresolved queue and recovery state during its
  // own local-scope sign-out. The app never inspects a user id or queue here,
  // including before AAL2 has completed.
  clearNasAuthFields();
  _nasAuthSessionPresent = false;
  DB = freshDB();
  _localBase = null;
  _nasController = null;
  _nasConfig = null;
  _nasUserId = null;
  _nasReady = false;
  _nasPendingCount = 0;
  _nasState = 'local';
  _nasConflictRetryReady = false;
  _nasLifecycleChain = Promise.resolve();
  _nasAuthBusy = false;
  location.reload();
  return true;
}

async function bootNas(){
  renderBackendBanner();
  if (!NAS_RELEASE_ENABLED) {
    showNasBlockedGate('The NAS candidate is disabled pending local durability, reload recovery and cancellation review. Legacy Apps Script remains available.');
    return false;
  }
  if (!nasVaultReady()) {
    showNasBlockedGate('NAS requires device encryption to be enabled and unlocked. Enable it in the legacy Settings view, then activate NAS again.');
    return false;
  }
  try {
    createNasController();
    showNasAuthGate();
    return true;
  } catch (error) {
    showNasBlockedGate(_nasDisplayError(error, 'NAS configuration or support scripts are invalid.'));
    return false;
  }
}

async function importLegacySnapshotNas(){
  if (isLocalPreview()) {
    _nasStatus('local', 'Preview, NAS writes are disabled');
    return false;
  }
  if (!isNasMode() || !_nasReady || !_nasController || !_nasUserId) {
    showToast('Sign in to NAS before importing the local legacy snapshot.', 'error');
    return false;
  }
  requireNasVault();
  let raw;
  try { raw = protectedStorage.getItem(LK_DB); } catch (_) { raw = null; }
  if (!raw) {
    showToast('No local legacy snapshot was found. NAS data was unchanged.', 'error');
    return false;
  }
  let detached;
  let plan;
  try {
    detached = JSON.parse(JSON.stringify(JSON.parse(raw)));
    plan = window.KjrMigration.planLegacyImport(detached);
  } catch (error) {
    showToast('The local legacy snapshot is invalid. NAS data was unchanged.', 'error');
    return false;
  }
  if (!plan || !Array.isArray(plan.records) || !plan.relationships || plan.relationships.valid !== true) {
    showToast('The local legacy snapshot failed validation. NAS data was unchanged.', 'error');
    return false;
  }
  if (!confirm('Import the local legacy snapshot into NAS? Current NAS data will be retained in encrypted recovery first, then the validated snapshot will be queued.')) return false;

  const run = _nasEnqueue(async () => {
    const current = _nasCachePayload(DB);
    let recovery;
    // Newer controllers accept the explicit reason. The current vendored
    // controller uses the compatible before-import label, so keep a narrow
    // fallback until that controller's allowlist is updated.
    try {
      recovery = await _nasController.stashRecovery(current, 'before-legacy-import');
    } catch (error) {
      if (_nasErrorCode(error) !== 'PORTFOLIO_NAS_RECOVERY_REASON') throw error;
      recovery = await _nasController.stashRecovery(current, 'before-import');
    }
    const imported = mergeDefaults(detached);
    imported._priceCache = {};
    const state = await _nasController.stage(_nasCachePayload(imported));
    // The durable local cache follows the durable recovery and stage calls.
    DB = imported;
    persistNasAppDb(DB, 'queued');
    persistNasPriceCache(DB);
    if (!(await _flushNasProtectedStorage())) throw new Error('Encrypted NAS cache could not be verified');
    _nasPendingCount = state && Array.isArray(state.operations) ? state.operations.length : plan.records.length;
    _nasImportReceipt = {
      sourceHash: plan.sourceHash,
      recordsHash: plan.recordsHash,
      importedAt: new Date().toISOString()
    };
    window.localStorage.setItem(LK_NAS_IMPORT_RECEIPT, JSON.stringify(_nasImportReceipt));
    _nasStatus('queued', 'Legacy snapshot validated and queued for NAS sync');
    loadBackendSettingsUI();
    renderAll();
    showToast('Legacy snapshot queued for NAS sync. Hash receipt retained in Settings.', 'success');
    return true;
  });
  try {
    return await run;
  } catch (error) {
    _nasStatus(_nasConflict(error) ? 'conflict' : 'failed', _nasDisplayError(error, 'Legacy import failed, current NAS data was retained where possible.'));
    return false;
  }
}

function updateVaultSettingsUI(){
  const status = document.getElementById('vault-status');
  const off = document.getElementById('vault-off-panel');
  const on = document.getElementById('vault-on-panel');
  const disable = document.getElementById('vault-disable-btn');
  const modeNote = document.getElementById('vault-mode-note');
  const enabled = !!(_vaultManager && _vaultManager.isEnabled());
  const unlocked = !!(_vaultManager && _vaultManager.isUnlocked());
  const protectedMode = isNasMode() || isLegacyReadonlyMode();
  if (status) {
    status.textContent = enabled ? (unlocked ? 'On · unlocked in this tab' : 'On · locked') : 'Off';
    status.style.color = enabled ? 'var(--green)' : '';
  }
  if (off) off.style.display = enabled ? 'none' : '';
  if (on) on.style.display = enabled ? '' : 'none';
  if (disable) {
    disable.disabled = protectedMode;
    disable.setAttribute('aria-disabled', protectedMode ? 'true' : 'false');
    disable.title = protectedMode ? 'NAS and legacy read-only keep protected data encrypted' : '';
  }
  if (modeNote) {
    modeNote.textContent = protectedMode
      ? 'Encryption cannot be turned off in NAS or legacy read-only mode, because that would migrate protected caches and recovery data to plaintext. Passphrase change and encrypted export remain available.'
      : '';
  }
}

async function enableVaultProtection(){
  if (!_vaultManager) { showToast('Web Crypto is unavailable, so device encryption cannot be enabled.', 'error'); return; }
  const pass = document.getElementById('vault-new-passphrase');
  const confirmPass = document.getElementById('vault-confirm-passphrase');
  const value = pass ? pass.value : '';
  if (value !== (confirmPass ? confirmPass.value : '')) {
    showToast('The passphrases do not match.', 'error');
    return;
  }
  try {
    await _vaultManager.enable(value);
    if (pass) pass.value = '';
    if (confirmPass) confirmPass.value = '';
    updateVaultSettingsUI();
    showToast('Device encryption enabled. Plaintext browser copies were removed after verification.', 'success');
  } catch (err) {
    showToast('Encryption was not enabled: ' + (err && err.message ? err.message : err), 'error');
  }
}

async function changeVaultPassphrase(){
  if (!_vaultManager || !_vaultManager.isUnlocked()) return;
  const pass = document.getElementById('vault-change-passphrase');
  const confirmPass = document.getElementById('vault-change-confirm');
  const value = pass ? pass.value : '';
  if (value !== (confirmPass ? confirmPass.value : '')) {
    showToast('The new passphrases do not match.', 'error');
    return;
  }
  try {
    await _vaultManager.changePassphrase(value);
    if (pass) pass.value = '';
    if (confirmPass) confirmPass.value = '';
    showToast('Encryption passphrase changed.', 'success');
  } catch (err) {
    showToast('Passphrase was not changed: ' + (err && err.message ? err.message : err), 'error');
  }
}

async function disableVaultProtection(){
  if (!_vaultManager || !_vaultManager.isUnlocked()) return;
  if (isNasMode() || isLegacyReadonlyMode()) {
    showToast('Device encryption cannot be disabled in NAS or legacy read-only mode, protected data must stay encrypted.', 'error');
    updateVaultSettingsUI();
    return false;
  }
  if (!confirm('Turn off device encryption? Protected values will be written back to browser storage as plaintext.')) return;
  try {
    await _vaultManager.disable();
    updateVaultSettingsUI();
    showToast('Device encryption disabled. Browser data is now stored as plaintext.', 'success');
  } catch (err) {
    showToast('Could not finish disabling encryption: ' + (err && err.message ? err.message : err), 'error');
  }
}

async function lockVaultNow(){
  if (!_vaultManager || !_vaultManager.isUnlocked()) return;
  try {
    await _vaultManager.flush();
    _vaultManager.lock();
    location.reload();
  } catch (err) {
    showToast('Could not lock because the latest encrypted save failed. Export a backup before closing this tab.', 'error');
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   SETTINGS FORM
   ═══════════════════════════════════════════════════════════════════════ */
function loadSettingsForm(){
  const s = DB.settings;
  const setV = (id, v) => { const el = document.getElementById(id); if (el) el.value = (v == null ? '' : v); };
  setV('cfg-sync-url',         getSyncUrl());
  const arCheckbox = document.getElementById('cfg-auto-refresh');
  if (arCheckbox) arCheckbox.checked = autoRefreshEnabled();
  const arMeta = document.getElementById('auto-refresh-meta');
  if (arMeta) {
    const onMarketDay = isStockMarketDaySGT();
    arMeta.textContent = autoRefreshEnabled()
      ? (onMarketDay ? 'Active · stocks+crypto every 60s' : 'Active · crypto only (weekend SGT)')
      : 'Paused';
  }
  const scCheckbox = document.getElementById('cfg-strict-conflicts');
  if (scCheckbox) scCheckbox.checked = strictConflictsEnabled();
  const covT = coverageTargets();
  setV('cfg-cov-death-mult',   covT.deathMult);
  setV('cfg-cov-tpd-mult',     covT.tpdMult);
  setV('cfg-cov-ci-mult',      covT.ciMult);
  setV('cfg-cov-income-pct',   covT.incomeProtectionPct);
  setV('cfg-cov-ltc-target',   covT.ltcMonthlyTarget);
  setV('cfg-cov-hosp-ward',    covT.hospTargetWard);
  const csCheckbox = document.getElementById('cfg-cov-careshield');
  if (csCheckbox) csCheckbox.checked = !!covT.includeCareShieldBase;
  setV('cfg-base-currency',    s.baseCurrency || 'SGD');
  setV('cfg-fx-usdsgd',        s.fxOverrides && s.fxOverrides.USDSGD);
  setV('cfg-birth-year',       s.birthYear);
  setV('cfg-retirement-age',   s.retirementAge);
  setV('cfg-expected-return',  s.expectedReturn);
  setV('cfg-inflation',        s.inflationRate);
  setV('cfg-fire-multiple',    s.fireMultiple);
  setV('cfg-fire-target',      s.fireTarget);
  setV('cfg-cpf-oa',           s.cpfRates.OA);
  setV('cfg-cpf-sa',           s.cpfRates.SA);
  setV('cfg-cpf-ma',           s.cpfRates.MA);
  setV('cfg-cpf-ra',           s.cpfRates.RA);
  setV('cfg-cpf-extra60',      s.cpfRates.extraFirst60k);
  setV('cfg-cpf-extra30',      s.cpfRates.extraFirst30kAge55);
  loadCpfBalancesForm();
  const cpfAnchorMeta = document.getElementById('cfg-cpf-anchor-meta');
  if (cpfAnchorMeta){ const an = _cpfAnchorDate(); cpfAnchorMeta.textContent = an ? 'Anchored ' + fmtDateSG(an) : 'Not set yet'; }
  const sal = s.salary || {};
  setV('cfg-salary-employer',  sal.employer);
  setV('cfg-salary-gross',     sal.grossMonthly);
  setV('cfg-salary-start',     sal.startDate);
  setV('cfg-salary-end',       sal.endDate);
  setV('cfg-salary-bonus',     sal.annualBonus);
  setV('cfg-salary-bonus-month', sal.bonusMonth);
  setV('cfg-salary-savepct',   s.salarySavePct == null ? 50 : s.salarySavePct);
  // Salary-account dropdown: SGD cash accounts only (take-home is computed in SGD).
  const sgdAccts = (DB.cash || []).filter(c => (c.currency || 'SGD') === 'SGD');
  const salAcctSel = document.getElementById('cfg-salary-account');
  if (salAcctSel){
    salAcctSel.innerHTML = '<option value="">— none (off) —</option>' +
      sgdAccts.map(c => `<option value="${kjrEscape(c.id)}"${s.salaryAccountId === c.id ? ' selected' : ''}>${kjrEscape(c.name || '?')}</option>`).join('');
  }
  const salDiscSel = document.getElementById('cfg-salary-discretionary');
  if (salDiscSel){
    salDiscSel.innerHTML = '<option value="">— none —</option>' +
      sgdAccts.map(c => `<option value="${kjrEscape(c.id)}"${s.salaryDiscretionaryAccountId === c.id ? ' selected' : ''}>${kjrEscape(c.name || '?')}</option>`).join('');
  }
  // Target allocation + emergency fund
  const tg = s.targets || {};
  setV('cfg-target-stocks',     tg.stocks || '');
  setV('cfg-target-cash',       tg.cash || '');
  setV('cfg-target-cpf',        tg.cpf || '');
  setV('cfg-target-realestate', tg.realestate || '');
  setV('cfg-target-crypto',     tg.crypto || '');
  setV('cfg-rebalance-threshold', s.rebalanceThreshold != null ? s.rebalanceThreshold : 5);
  setV('cfg-ef-target',         s.efTarget || '');
  updateTargetSumHint();
  // Income tax
  const tax = s.tax || {};
  const taxResSel = document.getElementById('cfg-tax-residency');
  if (taxResSel) taxResSel.value = tax.residency || 'resident';
  setV('cfg-tax-reliefs', tax.totalReliefs != null ? tax.totalReliefs : 1000);
  setV('cfg-tax-manual',  tax.manualAnnualTax != null ? tax.manualAnnualTax : '');
  renderTaxEstimate();
  // Salary allocation rules
  renderSalaryRulesEditor();
  // Recently deleted (trash)
  renderTrash();
  updateVaultSettingsUI();
  loadBackendSettingsUI();
}

/* Live sum hint for the target allocation inputs. */
function updateTargetSumHint(){
  const el = document.getElementById('cfg-target-sum');
  if (!el) return;
  const ids = ['cfg-target-stocks','cfg-target-cash','cfg-target-cpf','cfg-target-realestate','cfg-target-crypto'];
  const sum = ids.reduce((s,id) => { const v = Number((document.getElementById(id)||{}).value); return s + (isFinite(v)?v:0); }, 0);
  if (sum === 0){ el.textContent = 'Set a percentage per class. They should total 100%.'; el.style.color = ''; return; }
  el.textContent = 'Targets total ' + sum + '%' + (sum === 100 ? ' ✓' : ' (should be 100%)');
  el.style.color = sum === 100 ? 'var(--green)' : 'var(--amber-ink)';
}

async function saveSettingsFromForm(){
  const numOrNull = (id) => {
    const v = document.getElementById(id).value;
    if (v === '' || v == null) return null;
    const n = Number(v); return isNaN(n) ? null : n;
  };
  const s = DB.settings;
  s.baseCurrency               = document.getElementById('cfg-base-currency').value || 'SGD';
  s.fxOverrides.USDSGD         = numOrNull('cfg-fx-usdsgd');
  s.birthYear                  = numOrNull('cfg-birth-year');
  s.retirementAge              = numOrNull('cfg-retirement-age')  || 65;
  s.expectedReturn             = numOrNull('cfg-expected-return') ?? 6.0;
  s.inflationRate              = numOrNull('cfg-inflation')       ?? 3.0;
  s.fireMultiple               = numOrNull('cfg-fire-multiple')   || 25;
  s.fireTarget                 = numOrNull('cfg-fire-target');
  s.cpfRates.OA                = numOrNull('cfg-cpf-oa')          ?? CPF_DEFAULTS.OA;
  s.cpfRates.SA                = numOrNull('cfg-cpf-sa')          ?? CPF_DEFAULTS.SA;
  s.cpfRates.MA                = numOrNull('cfg-cpf-ma')          ?? CPF_DEFAULTS.MA;
  s.cpfRates.RA                = numOrNull('cfg-cpf-ra')          ?? CPF_DEFAULTS.RA;
  s.cpfRates.extraFirst60k     = numOrNull('cfg-cpf-extra60')     ?? CPF_DEFAULTS.extraFirst60k;
  s.cpfRates.extraFirst30kAge55 = numOrNull('cfg-cpf-extra30')    ?? CPF_DEFAULTS.extraFirst30kAge55;
  const strOrEmpty = (id) => { const el = document.getElementById(id); return el ? (el.value || '').trim().slice(0, 80) : ''; };
  const dateOrNull = (id) => { const el = document.getElementById(id); const v = el ? el.value : ''; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };
  if (!s.salary) s.salary = {};
  s.salary.employer     = strOrEmpty('cfg-salary-employer');
  s.salary.grossMonthly = numOrNull('cfg-salary-gross');
  s.salary.startDate    = dateOrNull('cfg-salary-start');
  s.salary.endDate      = dateOrNull('cfg-salary-end');
  s.salary.annualBonus  = numOrNull('cfg-salary-bonus');
  s.salary.bonusMonth   = numOrNull('cfg-salary-bonus-month');
  // Salary auto-deposit config.
  s.salaryAccountId = strOrEmpty('cfg-salary-account');
  s.salaryDiscretionaryAccountId = strOrEmpty('cfg-salary-discretionary');
  if (s.salaryDiscretionaryAccountId === s.salaryAccountId) s.salaryDiscretionaryAccountId = ''; // can't be the same account
  const _savePct = numOrNull('cfg-salary-savepct');
  s.salarySavePct = _savePct == null ? 50 : Math.max(0, Math.min(100, _savePct));
  // Stamp the enable date the first time an account is set, so deposits start
  // from the next payday and never backfill over the typed opening balance.
  if (s.salaryAccountId && !s.salaryCashEnabledAt) s.salaryCashEnabledAt = _isoDateSG(new Date()); // QA low-priority: same SG-local convention, this boundary feeds generateAutoSalaryCashEntries
  if (!s.salaryAccountId) s.salaryCashEnabledAt = '';   // off resets the boundary
  // Target allocation + emergency fund
  if (!s.targets) s.targets = {};
  const clampPct = (id) => { const v = numOrNull(id); return v == null ? 0 : Math.max(0, Math.min(100, v)); };
  s.targets.stocks     = clampPct('cfg-target-stocks');
  s.targets.cash       = clampPct('cfg-target-cash');
  s.targets.cpf        = clampPct('cfg-target-cpf');
  s.targets.realestate = clampPct('cfg-target-realestate');
  s.targets.crypto     = clampPct('cfg-target-crypto');
  // A typed 0 is a legitimate strict setting ("rebalance on any drift"), so
  // use an explicit null check (not `|| 5`) which would otherwise revert an
  // intentional 0 back to the default.
  s.rebalanceThreshold = numOrNull('cfg-rebalance-threshold') ?? 5;
  s.efTarget           = numOrNull('cfg-ef-target');
  // Income tax
  if (!s.tax) s.tax = {};
  const taxResSel = document.getElementById('cfg-tax-residency');
  s.tax.residency       = taxResSel ? (taxResSel.value || 'resident') : 'resident';
  const taxReliefs      = numOrNull('cfg-tax-reliefs');
  s.tax.totalReliefs    = taxReliefs != null ? taxReliefs : 1000;
  s.tax.manualAnnualTax = numOrNull('cfg-tax-manual');
  runSalaryEngine({ rerender: true, notify: true }); // backfill/refresh auto entries
  const saved = await Promise.resolve(saveData());
  renderAll(); // base-currency change reconverts every tab + syncs the toggle
  if (saved) showToast('Settings saved', 'success');
  renderDiagnostics();
}

/* ─── Salary allocation rules (Settings) ───────────────────────────────
   Editable list of { id, name, pct, dest }. The bucket preview multiplies
   each pct by the monthly take-home (gross minus employee CPF). */
function renderSalaryRulesEditor(){
  const host = document.getElementById('cfg-salary-rules');
  if (!host) return;
  const rules = (DB.settings.salaryRules || []);
  if (!rules.length){
    host.innerHTML = '<div class="hint">No rules yet. Add one to split your take-home (e.g. 25% Invest, 10% Savings, 65% Spending).</div>';
  } else {
    host.innerHTML = rules.map((r, i) => `
      <div class="rule-row" data-rule-idx="${i}">
        <input class="fi" type="text" value="${kjrEscape(r.name||'')}" placeholder="Bucket name" data-rule-field="name" data-input="onSalaryRuleInput">
        <input class="fi" type="number" step="1" min="0" max="100" value="${r.pct==null?'':Number(r.pct)}" placeholder="%" data-rule-field="pct" data-input="onSalaryRuleInput">
        <input class="fi" type="text" value="${kjrEscape(r.dest||'')}" placeholder="Destination (optional)" data-rule-field="dest" data-input="onSalaryRuleInput">
        <button class="btn btn-sm btn-danger" data-click="removeSalaryRule" data-a0="${i}" title="Remove" aria-label="Remove salary rule ${i + 1}">✕</button>
      </div>`).join('');
  }
  updateRulesSumHint();
  renderBucketPreview();
}
function _readSalaryRulesFromEditor(){
  const rows = [].slice.call(document.querySelectorAll('#cfg-salary-rules .rule-row'));
  return rows.map(row => {
    const get = (f) => { const el = row.querySelector('[data-rule-field="'+f+'"]'); return el ? el.value : ''; };
    return {
      id:   uid('rule'),
      name: (get('name')||'').trim().slice(0,60),
      pct:  Math.max(0, Math.min(100, Number(get('pct'))||0)),
      dest: (get('dest')||'').trim().slice(0,60)
    };
  });
}
function onSalaryRuleInput(){ updateRulesSumHint(); renderBucketPreview(); }
function addSalaryRule(){
  if (!Array.isArray(DB.settings.salaryRules)) DB.settings.salaryRules = [];
  // capture any in-progress edits first so they aren't lost on re-render
  DB.settings.salaryRules = _readSalaryRulesFromEditor();
  DB.settings.salaryRules.push({ id: uid('rule'), name:'', pct:0, dest:'' });
  renderSalaryRulesEditor();
}
function removeSalaryRule(idx){
  DB.settings.salaryRules = _readSalaryRulesFromEditor().filter((_, i) => i !== idx);
  renderSalaryRulesEditor();
}
async function saveSalaryRulesFromForm(){
  DB.settings.salaryRules = _readSalaryRulesFromEditor().filter(r => r.name || r.pct);
  const saved = await Promise.resolve(saveData());
  renderSalaryRulesEditor();
  if (saved) showToast('Salary rules saved', 'success');
}
function updateRulesSumHint(){
  const el = document.getElementById('cfg-rules-sum');
  if (!el) return;
  const rules = _readSalaryRulesFromEditor();
  const sum = rules.reduce((s,r) => s + (Number(r.pct)||0), 0);
  if (!rules.length){ el.textContent = ''; return; }
  el.textContent = 'Allocated ' + sum + '%' + (sum === 100 ? ' ✓' : ' (' + (100 - sum) + '% unallocated)');
  el.style.color = sum === 100 ? 'var(--green)' : 'var(--amber-ink)';
}
/* This-month bucket preview: take-home × each rule's pct. */
function renderBucketPreview(){
  const el = document.getElementById('cfg-bucket-preview');
  if (!el) return;
  const sal = DB.settings.salary || {};
  const rules = _readSalaryRulesFromEditor().filter(r => r.name || r.pct);
  if (!sal.grossMonthly){ el.innerHTML = '<div class="hint">Set a gross monthly salary above to preview the split.</div>'; return; }
  if (!rules.length){ el.innerHTML = ''; return; }
  const age = _ageOnYear(new Date().getFullYear());
  const cpf = computeCpfContribution(sal.grossMonthly, age);
  const takeHome = cpf.net;  // gross minus employee CPF, SGD
  const cells = rules.map(r => {
    const amt = takeHome * (Number(r.pct)||0) / 100;
    return `<div class="bucket">
      <div class="bucket-label">${kjrEscape(r.name||'(unnamed)')}</div>
      <div class="bucket-amt money-chip">${_moneyHtml(fmt(amt,{dp:0}))}</div>
      <div class="bucket-sub">${(Number(r.pct)||0)}%${r.dest ? ' → ' + kjrEscape(r.dest) : ''}</div>
    </div>`;
  }).join('');
  el.innerHTML = `<div class="hint" style="margin-bottom:6px">This month on take-home of <span class="money-chip">${fmt(takeHome,{dp:0})}</span>${cpf.allocated===false&&age==null?' (set birth year for exact CPF)':''}:</div><div class="bucket-grid">${cells}</div>`;
}

/* ─── SG Income Tax engine ──────────────────────────────────────────────
   Finance model:
   - Tax is annual (Year of Assessment), progressive, on chargeable income.
   - Chargeable income = annual gross (12×monthly + bonus) − annual employee
     CPF (capped at OW ceiling × 12) − total reliefs.
   - Resident: progressive brackets (SG_TAX_BRACKETS).
   - Non-resident: employment income taxed at HIGHER of 15% flat or graduated.
   - Monthly provision = annual tax ÷ 12 (accrual, not PAYE withholding).
   Verified against IRAS worked examples at $40k, $80k, $120k.
   computeSgIncomeTax itself now lives in kjr-core.js (pure, unit-tested under
   node) and is used here as a kjr-core global, loaded before this file. */

/* Returns a breakdown object or null if salary is not configured.
   Memo key is a JSON snapshot of the relevant inputs for cheap dirty-check. */
function estimateAnnualTax(){
  const sal = DB.settings.salary || {};
  const tax = DB.settings.tax || {};
  const gross = Number(sal.grossMonthly) || 0;
  if (!gross) return null;

  const bonus           = Number(sal.annualBonus) || 0;
  const annualGross     = gross * 12 + bonus;

  // Annual employee CPF relief. Ordinary Wage leg: monthly OW ceiling × 12.
  // Additional Wage leg (bonus): the AW subject to CPF is capped at the annual
  // AW ceiling of $102,000 minus the OW that attracted CPF this year, so a
  // bonus above that cap earns no further CPF relief. Both legs use the
  // contribution schedule for the person's age band. The annual bonus is
  // modelled as one payout, so its month uses combined OW and AW rounding.
  const age          = _ageOnYear(new Date().getFullYear());
  const monthlyWage  = Math.min(gross, CPF_OW_CEILING_2026);
  const owForCpf     = monthlyWage * 12;
  const awCeiling    = Math.max(0, 102000 - owForCpf);
  const awSubject    = Math.max(0, Math.min(bonus, awCeiling));
  const monthlyEmpCpf = computeCpfContribution(gross, age).employeeCPF;
  const annualEmpCpf = monthlyEmpCpf * 11 + computeCpfContribution(gross, age, awSubject).employeeCPF;

  const reliefs         = Math.max(0, Number(tax.totalReliefs) || 0);
  const chargeableIncome = Math.max(0, annualGross - annualEmpCpf - reliefs);

  let annualTax;
  if (tax.manualAnnualTax != null){
    annualTax = Math.max(0, Number(tax.manualAnnualTax) || 0);
  } else if (tax.residency === 'non-resident'){
    // Non-resident employment income: higher of 15% flat on gross employment
    // income or the graduated tax on chargeable income (IRAS rule). The flat
    // leg does not net off CPF or personal reliefs.
    const graduated = computeSgIncomeTax(chargeableIncome);
    const flat      = annualGross * 0.15;
    annualTax       = Math.max(graduated, flat);
  } else {
    annualTax = computeSgIncomeTax(chargeableIncome);
  }

  const effectiveRate = chargeableIncome > 0 ? annualTax / chargeableIncome * 100 : 0;

  return {
    annualGross, annualEmpCpf, reliefs, chargeableIncome,
    annualTax: _round2(annualTax),
    effectiveRate: Math.round(effectiveRate * 100) / 100,
    monthlyProvision: _round2(annualTax / 12),
    residency: tax.residency || 'resident',
    isManual: tax.manualAnnualTax != null
  };
}

/* Render the tax estimate preview inside the Settings card. */
function renderTaxEstimate(){
  const el = document.getElementById('cfg-tax-estimate');
  if (!el) return;
  const est = estimateAnnualTax();
  if (!est){
    el.innerHTML = '<div class="hint">Set a gross monthly salary in the Salary card above to see an estimate.</div>';
    return;
  }
  const fmt2 = n => fmt(n, { currency:'SGD', dp:0 });
  const nr = est.residency === 'non-resident';
  el.innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:10px">
      <div class="hint-block">
        <div class="hint" style="font-size:12px;margin-bottom:2px">Annual gross</div>
        <div class="money-chip" style="font-weight:600">${fmt2(est.annualGross)}</div>
      </div>
      <div class="hint-block">
        <div class="hint" style="font-size:12px;margin-bottom:2px">Less employee CPF</div>
        <div class="money-chip" style="font-weight:600">(${fmt2(est.annualEmpCpf)})</div>
        <div class="hint" style="font-size:11px">incl. CPF on bonus</div>
      </div>
      <div class="hint-block">
        <div class="hint" style="font-size:12px;margin-bottom:2px">Less reliefs</div>
        <div class="money-chip" style="font-weight:600">(${fmt2(est.reliefs)})</div>
      </div>
      <div class="hint-block">
        <div class="hint" style="font-size:12px;margin-bottom:2px">Chargeable income</div>
        <div class="money-chip" style="font-weight:600">${fmt2(est.chargeableIncome)}</div>
      </div>
      <div class="hint-block">
        <div class="hint" style="font-size:12px;margin-bottom:2px">Est. annual tax${est.isManual ? ' (manual override)' : ''}</div>
        <div class="money-chip" style="font-weight:600;font-size:16px">${fmt2(est.annualTax)}</div>
        <div class="hint">${est.effectiveRate.toFixed(2)}% effective rate${nr ? ' (non-resident, higher of 15% flat / graduated)' : ''}</div>
      </div>
      <div class="hint-block">
        <div class="hint" style="font-size:12px;margin-bottom:2px">Monthly provision</div>
        <div class="money-chip" style="font-weight:600;font-size:16px">${fmt2(est.monthlyProvision)}</div>
        <div class="hint">Accrual. SG has no monthly PAYE.</div>
      </div>
    </div>
    <div class="hint" style="margin-top:10px;font-size:12px">Rates: YA2025 resident brackets (IRAS). Estimate only, does not account for NSman or dependent reliefs beyond the "Total reliefs" field. Verify on mytax.iras.gov.sg before filing.</div>
  `;
}

function _cancelSyncForReset(){
  if (_syncTimer) { clearTimeout(_syncTimer); _syncTimer = null; }
  // Persist the block before awaiting an active request. Any save triggered by
  // another callback during the wait remains local and cannot queue a blank
  // cloud write after the reset.
  localStorage.setItem(LK_RESET_SYNC_BLOCK, '1');
  if (_activeSyncController) {
    try { _activeSyncController.abort(); } catch (_) {}
  }
  return Promise.allSettled(Array.from(_activeSyncCompletions));
}

async function resetLocalConfirm(){
  if (isNasMode()) {
    showToast('NAS mode keeps its user-scoped cache and queue. Use the NAS controls in Settings.', 'error');
    return false;
  }
  if (denyReadonlyMutation('Reset')) return false;
  const hasCloud = !!getSyncUrl();
  const confirmation = hasCloud
    ? 'Reset local data? This clears this browser only. Automatic cloud writes will pause until you pull from cloud or explicitly choose Push to cloud. A technical snapshot will be retained in browser storage for support recovery.'
    : 'Reset local data? This clears this browser only. No cloud sync is configured. A technical snapshot will be retained in browser storage for support recovery.';
  if (!confirm(confirmation)) return;
  await _cancelSyncForReset();

  const preResetPayload = localPersistPayload();
  const preResetPriceCache = DB._priceCache;
  let snapshotKey;
  try {
    snapshotKey = 'LK_DB_PRE_RESET_' + Date.now();
    protectedStorage.setItem(snapshotKey, JSON.stringify(preResetPayload));
  } catch (snapshotErr) {
    console.error('[resetLocalConfirm] pre-reset snapshot failed', snapshotErr);
    localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    showToast('Reset cancelled because a recoverable safety copy could not be stored.', 'error');
    saveData();
    return false;
  }
  try { protectedStorage.removeItem(LK_DB); }
  catch (removeErr) {
    console.error('[resetLocalConfirm] local removal failed', removeErr);
    localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    showToast('Reset cancelled because local storage could not be updated.', 'error');
    return false;
  }
  localStorage.removeItem(LK_SYNC_TS);
  DB = freshDB();
  _localBase = _cloneLocalValue(localPersistPayload());
  const resetRevision = ++_localSaveRevision;
  let resetSaved;
  if (!hasCloud) {
    localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    resetSaved = await _persistLocalOnly({ revision:resetRevision });
  } else {
    _markLocalUnsaved();
    resetSaved = await _awaitVaultFlushForRevision(resetRevision);
    if (resetSaved) resetSaved = _clearLocalUnsaved(resetRevision);
  }
  if (!resetSaved) {
    localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    DB = mergeDefaults(preResetPayload);
    DB._priceCache = preResetPriceCache || {};
    _localBase = _cloneLocalValue(localPersistPayload());
    loadSettingsForm();
    renderAll();
    setSyncStatus('failed', 'Local reset could not be stored. The previous data remains in memory.');
    showToast('Reset was not completed because local persistence failed. Your previous data remains in memory.', 'error');
    return false;
  }
  loadSettingsForm();
  renderAll();
  if (hasCloud) {
    setSyncStatus('failed', 'Cloud writes paused after local reset. Pull from cloud to restore, or use explicit Push to cloud.');
    showToast('Local data reset. Pull from cloud to restore. A technical snapshot was retained for support recovery, and automatic cloud writes are paused.', 'success');
  } else {
    setSyncStatus('local', 'Local data reset. No cloud sync is configured.');
    showToast('Local data reset. A technical snapshot was retained for support recovery.', 'success');
  }
  return true;
}

/* ═══════════════════════════════════════════════════════════════════════
   BACKUP / RESTORE — download or load the whole DB as a JSON file.
   The safety net for local-only users (no cloud sync configured). Export is
   the full DB minus the transient price cache; import runs through
   mergeDefaults (same validation as a cloud pull) so a malformed or hostile
   file cannot corrupt the app. Import always confirms before overwriting.
   ═══════════════════════════════════════════════════════════════════════ */
function backupExportPayload(){
  return Object.assign({}, localPersistPayload(), {
    _backup: { app: 'kujira-portfolio', appVersion: APP_VERSION, exportedAt: new Date().toISOString() }
  });
}

function exportBackup(){
  try {
    const payload = backupExportPayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = _isoDate(new Date());
    a.href = url;
    a.download = 'kujira-portfolio-backup-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const meta = document.getElementById('backup-meta');
    if (meta) meta.textContent = 'Exported ' + stamp;
    showToast('Backup downloaded', 'success');
  } catch (e) {
    showToast('Export failed: ' + (e && e.message ? e.message : e), 'error');
  }
}

/* Copies text to the clipboard and says whether it landed: resolves true or false, never rejects. The async Clipboard
   API goes first. Without it (no secure context, no permission) the old selection copy runs on an off-screen textarea.
   That field must not be readonly and is selected with setSelectionRange(0, length), because iOS Safari ignores
   select() on a readonly one. It is removed again and focus goes back to whatever held it, so a keyboard user is
   not left at the top of the page. */
async function _copyText(text){
  const value = String(text == null ? '' : text);
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch (e) {
    // fall through to the selection copy
  }
  const previous = document.activeElement;
  const area = document.createElement('textarea');
  let copied = false;
  try {
    area.value = value;
    area.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;font-size:16px';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, value.length);
    copied = !!document.execCommand('copy');
  } catch (e2) {
    // the selection copy threw, copied stays false
  } finally {
    if (area.parentNode) area.parentNode.removeChild(area);
    if (previous && typeof previous.focus === 'function'){
      try { previous.focus({ preventScroll:true }); } catch (e3) { /* focus is a courtesy, the copy result stands */ }
    }
  }
  return copied;
}

/* Journal Home glance (v2.85, reworked v2.86). Copies one small summary object to the clipboard for the owner to paste
   into the private "Home Glance Portfolio" page in their own Journal. Nothing is sent anywhere by the
   app: no endpoint, no token, no network call, so the summary only ever reaches Journal through
   Journal's own signed-in, owner-only storage. It carries net worth EXCLUDING CPF, always (the dashboard's Include CPF
   switch has no say, Julian 26/10/2026), the day P&L and the largest mover of the open STOCKS only (crypto is left out
   of both), and no holdings, quantities or accounts. The object is built by the pure kjrBuildJournalGlance. */
async function copyJournalGlance(){
  let text;
  let payload;
  let openStocks = 0;
  try {
    const valuation = _netWorthValueInfo();
    const exCpf = _allocationData(valuation.classes, false);
    // Open stock positions only (a closed one has no value, move or quote to date), each with the quote that valued it:
    // when it was fetched, and the app's own stale verdict on it. A stock with no live quote has quotedAt null.
    const stocks = buildStockChartRows().filter(r => Math.abs(Number(r.shares) || 0) > OVERSOLD_EPSILON).map(r => {
      const move = _stockDayMove(r);
      return { symbol: r.s.symbol, daySgd: move.sgd, dayPct: move.pct, quotedAt: (r.px && r.px.price != null) ? r.px.fetchedAt : null, stale: r.stale };
    });
    openStocks = stocks.length;
    // A coin valued at cost is a cost estimate inside the net worth, flagged as the dashboard's own estimate note flags it.
    const incomplete = valuation.incomplete || valuation.cryptoInfo.estimatedCount > 0;
    payload = kjrBuildJournalGlance({
      // Nothing held outside CPF is the empty state. Assets that cannot be valued (no FX rate, no price) are not nothing:
      // that is incomplete, never empty.
      netWorth: (exCpf.hasValues || incomplete || openStocks > 0) ? exCpf.total : null,
      incomplete,
      holdings: stocks,
      now: new Date()
    });
    text = JSON.stringify(payload);
  } catch (e) {
    showToast('Could not build the summary: ' + (e && e.message ? e.message : e), 'error');
    return;
  }
  if (!(await _copyText(text))){ showToast('Could not copy. Allow clipboard access and try again.', 'error'); return; }
  const meta = document.getElementById('glance-meta');
  if (meta) meta.textContent = 'Copied ' + _isoDateSG(new Date());
  // Say what was copied: a flagged summary is told as such, never passed off as a clean one.
  const caveat = {
    empty: 'Journal glance copied, but it is empty because nothing is held outside CPF yet',
    incomplete: 'Journal glance copied, but marked incomplete because some holdings have no live price or FX rate',
    stale: 'Journal glance copied, but the prices are over a day old, refresh prices and copy again'
  }[payload.status];
  if (caveat){ showToast(caveat); return; }
  if (payload.summary.dayPnl !== undefined) showToast('Journal glance copied', 'success');
  else showToast(openStocks ? 'Journal glance copied without a day P&L, refresh prices for one' : 'Journal glance copied without a day P&L, as you hold no stocks', 'success');
}

function importBackupFromFile(input){
  if (isNasMode()) {
    showToast('NAS mode uses the explicit legacy snapshot import action.', 'error');
    if (input) input.value = '';
    return false;
  }
  if (denyReadonlyMutation('Import')) {
    if (input) input.value = '';
    return false;
  }
  const file = input && input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onerror = () => { showToast('Could not read that file', 'error'); input.value = ''; };
  reader.onload = async () => {
    let parsed;
    try {
      parsed = JSON.parse(reader.result);
    } catch (e) {
      showToast('That is not a valid JSON backup file', 'error');
      input.value = '';
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)){
      showToast('That file does not look like a portfolio backup', 'error');
      input.value = '';
      return;
    }
    // Soft check: a real backup has canonical portfolio data. The `_backup`
    // marker alone is not data and must never make an empty object importable.
    const known = ['stocks','cash','cpfHistory','income','expenses','settings'];
    if (!known.some(k => k in parsed)){
      showToast('That file does not look like a portfolio backup', 'error');
      input.value = '';
      return;
    }
    const stampTxt = (parsed._backup && parsed._backup.exportedAt)
      ? ('\n\nBackup date: ' + parsed._backup.exportedAt) : '';
    if (!confirm('Import this backup? It REPLACES all current data in this browser.' + stampTxt + '\n\nTip: export your current data first if you might want it back.')) {
      input.value = '';
      return;
    }
    // Data-safety rule: snapshot the CURRENT DB before this destructive bulk
    // action overwrites it. The confirm() dialog above only suggests a manual
    // export, which is easy to skip under time pressure; an automatic,
    // recoverable copy means a bad/wrong backup file is never a dead end
    // beyond the volatile in-memory undo stack. Stash key mirrors the
    // corrupt-DB recovery convention (loadLocal()).
    let snapshotKey = null;
    try {
      snapshotKey = 'LK_DB_PRE_IMPORT_' + Date.now();
      protectedStorage.setItem(snapshotKey, JSON.stringify(localPersistPayload()));
      if (_vaultManager && _vaultManager.isEnabled()) await _vaultManager.flush();
    } catch (snapErr) {
      console.error('[importBackupFromFile] pre-import snapshot failed', snapErr);
      if (!confirm('Could not save a safety snapshot of your current data (storage may be full). Import anyway?')) {
        input.value = '';
        return;
      }
      snapshotKey = null;
    }
    try {
      DB = mergeDefaults(_stripBackupMetadata(parsed));   // same validation path as a cloud pull
      const saved = await Promise.resolve(saveData());
      loadSettingsForm();
      runSalaryEngine({});
      renderAll();
      if (!saved) {
        const failedMeta = document.getElementById('backup-meta');
        if (failedMeta) failedMeta.textContent = 'Import not saved, export before closing';
        showToast('Backup loaded in memory but could not be saved. Keep this tab open and export a backup before retrying.', 'error');
        input.value = '';
        return;
      }
      navigate('dashboard');
      const meta = document.getElementById('backup-meta');
      if (meta) meta.textContent = 'Imported ' + _isoDate(new Date());
      showToast('Backup imported' + (snapshotKey ? '. Your previous data is safely stashed if you need to recover it.' : ''), 'success');
    } catch (e) {
      showToast('Import failed: ' + (e && e.message ? e.message : e), 'error');
    }
    input.value = '';  // allow re-importing the same file name
  };
  reader.readAsText(file);
}

/* ═══════════════════════════════════════════════════════════════════════
   DIAGNOSTICS — handy for verification
   ═══════════════════════════════════════════════════════════════════════ */
/* Diagnostics is intentionally terse and never prints the URL or its length.
   Knowing the URL length narrows brute-force guessing slightly; some screen-
   recording tutorial videos have leaked this kind of metadata. */
function renderDiagnostics(){
  const out = document.getElementById('diag-output');
  if (!out) return;
  const mode = backendMode();
  const ts   = mode === 'legacy' ? localStorage.getItem(LK_SYNC_TS) : null;
  const confirmedTs = mode === 'legacy' ? _confirmedCloudTimestamp() : '';
  const last = mode === 'legacy' ? localStorage.getItem(LK_LAST_PULL) : null;
  const lines = [
    'App version    : ' + APP_VERSION,
    'Schema         : ' + SCHEMA,
    'Backend mode   : ' + backendMode(),
    'Apps Script URL: ' + (legacyBackendAllowed() && getSyncUrl() ? '✓ set' : '✗ inactive'),
    'NAS gateway    : ' + (isNasMode() ? (_nasReady ? '✓ authenticated' : 'selected, auth required') : '✗ inactive'),
    'NAS queue      : ' + (isNasMode() ? String(_nasPendingCount) + ' pending' : '—'),
    'Last confirmed : ' + (confirmedTs ? (_displaySyncTimestamp(confirmedTs) || 'Unknown') : 'Unknown'),
    'Last contact   : ' + (ts ? (_displaySyncTimestamp(ts) || 'Unknown') : '—'),
    'Last pull seen : ' + (last ? (_displaySyncTimestamp(last) || 'Unknown') : '—'),
    'Theme          : ' + (document.documentElement.classList.contains('dark') ? 'dark' : 'light'),
    'Local rows     : ' +
      'stocks=' + DB.stocks.length +
      ' crypto=' + DB.crypto.length +
      ' realestate=' + DB.realestate.length +
      ' cash=' + DB.cash.length +
      ' cpfHistory=' + DB.cpfHistory.length +
      ' income=' + DB.income.length +
      ' expenses=' + DB.expenses.length,
    'Settings       : base=' + DB.settings.baseCurrency +
      ' birthYear=' + (DB.settings.birthYear || '—') +
      ' retireAge=' + (DB.settings.retirementAge || '—') +
      ' return=' + DB.settings.expectedReturn + '%' +
      ' inflation=' + DB.settings.inflationRate + '%'
  ];
  out.textContent = lines.join('\n');

  // D6: constants ageing. CPF, tax and holiday tables are only reviewed
  // through CONSTANTS_VERIFIED_FOR (kjr-core.js). Warn once the calendar
  // outruns that review, never fabricate figures for years not checked.
  // Refresh diagnostics can be clicked repeatedly, so drop any prior warning
  // node before deciding whether to add a fresh one.
  const prevWarn = document.getElementById('diag-constants-warning');
  if (prevWarn) prevWarn.remove();
  const thisYear = new Date().getFullYear();
  if (thisYear > CONSTANTS_VERIFIED_FOR){
    const warn = document.createElement('div');
    warn.id = 'diag-constants-warning';
    warn.style.cssText = 'margin-top:10px;background:var(--amber-soft);border:1px solid var(--amber-border);color:var(--amber-ink);padding:10px;border-radius:8px;font-size:12px';
    warn.textContent = 'Warning: CPF, tax and holiday constants last verified for ' + CONSTANTS_VERIFIED_FOR + '. Verify against CPF Board, IRAS and MOM before trusting ' + (CONSTANTS_VERIFIED_FOR + 1) + '+ figures.';
    out.after(warn);
  }
}

/* Reveal/hide the Apps Script URL. Default state is hidden (type=password).
   When revealed, ask for explicit confirmation since the URL is a credential. */
function toggleSyncUrlReveal(){
  const input = document.getElementById('cfg-sync-url');
  const btn   = document.getElementById('btn-toggle-url');
  if (!input || !btn) return;
  if (input.type === 'password'){
    if (!confirm('Reveal the Apps Script URL? Anyone who sees it can read and write your sheet. Make sure no one is looking over your shoulder or screen-sharing.')) return;
    input.type = 'text';
    btn.textContent = 'Hide';
  } else {
    input.type = 'password';
    btn.textContent = 'Show';
  }
}

/* Scrub URLs from any string before printing — Apps Script URLs follow a
   predictable pattern, so this redacts any /macros/s/<id>/exec sub-paths. */
function redactUrls(s){
  return String(s).replace(/https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec/g, 'https://script.google.com/macros/s/<REDACTED>/exec')
                  .replace(/https:\/\/script\.googleusercontent\.com\/[^\s"']+/g, 'https://script.googleusercontent.com/<REDACTED>');
}

async function testPriceFetch(){
  if (!getSyncUrl()) { showToast('Set the Apps Script URL first', 'error'); return; }
  showToast('Fetching test prices…');
  try {
    const url = getSyncUrl() + (getSyncUrl().includes('?') ? '&' : '?') + 'action=prices&symbols=AAPL,D05.SI';
    const resp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
    const data = await resp.json();
    const out = document.getElementById('diag-output');
    if (out) out.textContent += '\n\nPrice test:\n' + redactUrls(JSON.stringify(data, null, 2));
    showToast(data.error ? ('Price test failed: ' + redactUrls(data.error)) : 'Price test OK', data.error ? 'error' : 'success');
  } catch (err) {
    showToast('Price test failed: ' + redactUrls(err.message), 'error');
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   NAV / ROUTING
   The shell is a sidebar on desktop (renderSidebarNav) and a bottom bar with
   sheets on the phone (renderBottomBar, openMoreSheet). Both are built from
   NAV_GROUPS and MOBILE_GROUPS, so neither can drift from the tab list.
   ═══════════════════════════════════════════════════════════════════════ */
const MORE_SHEET_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>';
const BOOK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
const TRADING_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M3 17l6-6 4 4 8-8"/></svg>';
const SECTORS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><rect x="3" y="3" width="5" height="18" rx="1"/><rect x="10" y="3" width="5" height="12" rx="1"/><rect x="17" y="3" width="4" height="8" rx="1"/></svg>';
const FOREX_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>';
/* Both theme icons ship in every theme switch, CSS shows the one that offers the other theme (sun in dark, moon in light). */
const THEME_ICONS = '<span class="ti ti-sun"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg></span>'
  + '<span class="ti ti-moon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg></span>';

/* Warning, play and grip icons for notices and controls, drawn like the sidebar's (24 box, 2px stroke, currentColor, hidden from assistive tech, so the words or the aria-label beside one name it). They replaced the warning-sign, play and trigram glyphs, which a platform's emoji font can draw in colour. A control's gear is _navIcon('settings'), the sidebar's own drawing. */
const WARN_ICON = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none"/></svg>';
const PLAY_ICON = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M6 4l14 8-14 8z"/></svg>';
const GRIP_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M3 6h18M3 12h18M3 18h18"/></svg>';

/* The bottom-bar sheet that is open (or was last opened). */
let _moreSheetGroup = 'more';

function renderNav(){
  renderSidebarNav();
  renderBottomBar();
  renderMoreSheet(_moreSheetGroup);
  updateNavCounts();
  _syncNavActive();
}

/* A tab's line icon for a nav item. The label beside it names the item, so the icon is hidden from assistive tech. */
function _navIcon(key){
  const tab = TABS.find(t => t.key === key);
  return tab ? tab.icon.replace('<svg ', '<svg aria-hidden="true" focusable="false" ') : '';
}

/* Sidebar items are real links (open in a new tab works), a plain click is routed through navLink. */
function _sideItemHtml(key){
  const tab = TABS.find(t => t.key === key);
  if (!tab) return '';
  const safeKey = kjrEscape(key);
  return '<li><a class="side-item" href="#' + safeKey + '" data-click="navLink" data-a0="' + safeKey + '" data-tab="' + safeKey + '">'
    + _navIcon(key)
    + '<span class="side-text">' + kjrEscape(tab.label) + '</span>'
    + (NAV_COUNT_TABLES[key] ? '<span class="side-count" data-count-for="' + safeKey + '"></span>' : '')
    + '</a></li>';
}

function renderSidebarNav(){
  const host = document.getElementById('side-nav');
  if (host){
    host.innerHTML = NAV_GROUPS.map(group => {
      const keys = _groupTabKeys(group);
      if (!keys.length) return '';   // every page of the group is parked
      const labelId = 'side-group-' + group.key;
      return '<div class="side-group">'
        + '<p class="side-label" id="' + kjrEscape(labelId) + '">' + kjrEscape(group.label) + '</p>'
        + '<ul class="side-list" aria-labelledby="' + kjrEscape(labelId) + '">' + keys.map(_sideItemHtml).join('') + '</ul>'
        + '</div>';
    }).join('');
  }
  // Settings lives in the footer, its markup is static, so only the parked case is handled here.
  const settings = document.getElementById('side-settings');
  if (settings) settings.hidden = PHASE_2_TABS.has('settings');
}

/* Counts beside Stocks, Crypto, Cash, Real estate and Insurance. Runs after every renderAll, so a save, a delete and a sync all keep it current. */
function updateNavCounts(){
  document.querySelectorAll('[data-count-for]').forEach(el => {
    el.textContent = _navCountLabel(_navCount(el.getAttribute('data-count-for')));
  });
}

/* Phone bottom bar, five areas. Overview and Plan go straight to a page, the others open their sheet. */
function renderBottomBar(){
  const host = document.getElementById('bottom-nav');
  if (!host) return;
  host.innerHTML = MOBILE_GROUPS.map(group => {
    const keys = _groupTabKeys(group);
    if (!keys.length && !group.always) return '';
    const icon = group.icon ? _navIcon(group.icon) : MORE_SHEET_ICON;
    const goes = group.goes && keys.includes(group.goes) ? group.goes : '';
    const action = goes
      ? 'data-click="navigate" data-a0="' + kjrEscape(goes) + '"'
      : 'data-click="openMoreSheet" data-a0="' + kjrEscape(group.key) + '" aria-haspopup="dialog"';
    return '<button type="button" class="bb-item" data-group="' + kjrEscape(group.key) + '" ' + action + '>'
      + icon + '<span>' + kjrEscape(group.label) + '</span></button>';
  }).join('');
}

/* Marks the current page in the sidebar (class and aria-current) and the area that owns it in the bottom bar.
   sheetGroup is the area whose sheet is open: it takes the highlight as tap feedback, aria-current keeps following the page. */
function _syncNavActive(key, sheetGroup){
  key = key || _currentTab;
  document.querySelectorAll('.side-item[data-tab]').forEach(el => {
    const on = el.getAttribute('data-tab') === key;
    el.classList.toggle('active', on);
    if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    // On a short window the list scrolls, so keep the current page in view.
    if (on && el.scrollIntoView) el.scrollIntoView({ block:'nearest' });
  });
  const pageGroup = _mobileGroupForTab(key);
  const shown = sheetGroup || pageGroup;
  document.querySelectorAll('#bottom-nav .bb-item').forEach(el => {
    const group = el.getAttribute('data-group');
    el.classList.toggle('active', group === shown);
    if (group === pageGroup) el.setAttribute('aria-current', el.hasAttribute('aria-haspopup') ? 'true' : 'page');
    else el.removeAttribute('aria-current');
  });
}

/* The top bar mirrors the current page: the TABS label as the title, then the page's own status or sub line
   (the dashboard's live status line included). Above 768px the in-page copy is visually hidden, so this is what the eye sees. */
function _syncTopbarContext(){
  const titleEl = document.getElementById('tb-title');
  const subEl = document.getElementById('tb-sub');
  if (titleEl) titleEl.textContent = _tabLabel(_currentTab);
  if (subEl){
    const page = document.getElementById('page-' + _currentTab);
    const src = page ? page.querySelector('.page-head .ph-text .page-status, .page-head .ph-text .page-sub') : null;
    subEl.textContent = src ? src.textContent.trim() : '';
  }
}

/* A plain click on a sidebar link routes inside the app. Modified clicks fall through so the browser can open it elsewhere. */
function navLink(el, ev){
  if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey)) return;
  if (ev) ev.preventDefault();
  navigate(el.getAttribute('data-a0'));
}

/* ─── Shell menus (workspace switcher, + Add) ──────────────────────────
   One menu is open at a time. Enter, Space or an arrow key on the button opens it with focus on an item.
   Arrow keys, Home and End move between items, Escape closes it and returns focus to the button, Tab closes
   it and carries on from the button, and a click outside closes it. */
/* v2.73 adds the phone More menus of Stocks, Crypto and Cash (see moreMenuPick). They are keyed 'more-<page>' and use the same open and close rules. */
const SHELL_MENUS = { ws:['ws-btn', 'ws-menu'], add:['add-btn', 'add-menu'],
  'more-stocks':['more-btn-stocks', 'more-menu-stocks'], 'more-crypto':['more-btn-crypto', 'more-menu-crypto'], 'more-cash':['more-btn-cash', 'more-menu-cash'] };

function _shellMenuItems(menu){
  return Array.from(menu.querySelectorAll('[role="menuitem"]'));
}

function openShellMenu(which, focusLast){
  const ids = SHELL_MENUS[which];
  const btn = ids && document.getElementById(ids[0]);
  const menu = ids && document.getElementById(ids[1]);
  if (!btn || !menu) return;
  closeShellMenus(false);
  if (which === 'add') renderAddMenu();
  menu.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  const items = _shellMenuItems(menu);
  const first = focusLast ? items[items.length - 1] : items[0];
  if (first) first.focus();
}

function closeShellMenus(returnFocus){
  Object.keys(SHELL_MENUS).forEach(which => {
    const btn = document.getElementById(SHELL_MENUS[which][0]);
    const menu = document.getElementById(SHELL_MENUS[which][1]);
    if (!btn || !menu || menu.hidden) return;
    menu.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (returnFocus) btn.focus();
  });
}

function toggleShellMenu(which){
  const ids = SHELL_MENUS[which];
  const menu = ids && document.getElementById(ids[1]);
  if (!menu) return;
  if (menu.hidden) openShellMenu(which); else closeShellMenus(true);
}

function shellMenuKeydown(e){
  const menu = e.target.closest ? e.target.closest('.shell-menu') : null;
  if (menu && !menu.hidden){
    const items = _shellMenuItems(menu);
    const at = items.indexOf(document.activeElement);
    const go = n => { e.preventDefault(); if (items.length) items[(n + items.length) % items.length].focus(); };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Escape'){ e.preventDefault(); closeShellMenus(true); }
    else if (e.key === 'Tab') closeShellMenus(true);
    else if (e.key === ' ' && document.activeElement && document.activeElement.tagName === 'A'){ e.preventDefault(); document.activeElement.click(); }
    return;
  }
  const btn = e.target.closest ? e.target.closest('[data-menu-btn]') : null;
  if (btn && (e.key === 'ArrowDown' || e.key === 'ArrowUp')){
    e.preventDefault();
    openShellMenu(btn.getAttribute('data-menu-btn'), e.key === 'ArrowUp');
    return;
  }
  if (e.key === 'Escape') closeShellMenus(true);   // a menu opened by mouse while focus sits elsewhere
}

/* The + Add menu is built fresh each time it opens, so the Record trade rule always reads today's stocks. */
function renderAddMenu(){
  const menu = document.getElementById('add-menu');
  if (!menu) return;
  let prevGroup = '';
  menu.innerHTML = _addMenuModel().map(item => {
    const sep = prevGroup && prevGroup !== item.group ? '<div class="menu-sep" role="separator"></div>' : '';
    prevGroup = item.group;
    return sep + '<button type="button" class="menu-item" role="menuitem" tabindex="-1" data-click="addMenuPick" data-a0="' + kjrEscape(item.table) + '"'
      + (item.disabled ? ' aria-disabled="true"' : '') + '>'
      + '<span>' + kjrEscape(item.label) + '</span>'
      + (item.disabled ? '<span class="menu-hint">Add a stock first</span>' : '')
      + '</button>';
  }).join('');
}

/* Only a flow the menu offers can open, and the modal opens after focus is back on + Add, so closing it returns there. A pick from the menu passes its
   menu item, and the opener is that menu's button, never the item (it is hidden once the menu closes). The palette passes nothing, and its own opener
   already holds focus by then. */
function addMenuPick(table, item){
  const pick = _addMenuModel().find(x => x.table === table);
  if (!pick) return;
  const menu = item && item.closest ? item.closest('.shell-menu') : null;
  const ids = menu ? Object.values(SHELL_MENUS).find(pair => pair[1] === menu.id) : null;
  const opener = ids ? document.getElementById(ids[0]) : null;
  closeShellMenus(true);
  if (pick.disabled){ showToast('Add a stock first, a trade belongs to a position', 'error'); return; }
  openEntityModal(table, undefined, undefined, opener);
}

/* ─── Phone sheets ─────────────────────────────────────────────────────
   One sheet (#more-sheet) serves Assets, Money and More, the area decides the title and the rows. */
function _sheetNavRowHtml(key){
  const tab = TABS.find(t => t.key === key);
  if (!tab) return '';
  const count = _navCountLabel(_navCount(key));
  const current = key === _currentTab;
  return '<button type="button" class="btn more-sheet-row' + (current ? ' active' : '') + '" data-click="navigate" data-a0="' + kjrEscape(key) + '"' + (current ? ' aria-current="page"' : '') + '>'
    + _navIcon(key)
    + '<span class="msr-text">' + kjrEscape(tab.label) + '</span>'
    + (count ? '<span class="msr-count">' + kjrEscape(count) + '</span>' : '')
    + '</button>';
}

/* The extra rows of the More sheet: theme switch, the Journal guide, the sibling apps and the version. */
function _sheetUtilityRowsHtml(){
  return '<div class="msr-sep" role="separator"></div>'
    + '<button type="button" class="btn more-sheet-row" data-click="toggleTheme" data-theme-switch>'
    + THEME_ICONS + '<span class="msr-text"><span class="tt-light">Switch to light theme</span><span class="tt-dark">Switch to dark theme</span></span></button>'
    + '<a class="btn more-sheet-row" href="https://kujira-journal.pages.dev" target="_blank" rel="noopener noreferrer">'
    + BOOK_ICON + '<span class="msr-text">How it works</span><span class="msr-ext" aria-hidden="true">↗</span><span class="sr-only">(opens in a new tab)</span></a>'
    + '<div class="msr-sep" role="separator"></div>'
    + '<a class="btn more-sheet-row" href="../Trading/">' + TRADING_ICON + '<span class="msr-text">Trading</span></a>'
    + '<a class="btn more-sheet-row" href="../Forex/">' + FOREX_ICON + '<span class="msr-text">Forex</span></a>'
    + '<a class="btn more-sheet-row" href="../Sectors/">' + SECTORS_ICON + '<span class="msr-text">Sectors</span></a>'
    + '<p class="sheet-version">Portfolio ' + kjrEscape(APP_DISPLAY_VERSION) + '</p>';
}

function renderMoreSheet(groupKey){
  const body = document.getElementById('more-sheet-body');
  if (!body) return;
  const group = MOBILE_GROUPS.find(g => g.key === groupKey) || MOBILE_GROUPS.find(g => g.key === 'more');
  _moreSheetGroup = group.key;
  const title = document.getElementById('more-sheet-title');
  if (title) title.textContent = group.label;
  body.innerHTML = _groupTabKeys(group).map(_sheetNavRowHtml).join('') + (group.key === 'more' ? _sheetUtilityRowsHtml() : '');
  if (group.key === 'more') updateThemeUI();
}

function openMoreSheet(groupKey, opener){
  const ov = document.getElementById('more-sheet');
  if (!ov) return;
  closeShellMenus(false);
  renderMoreSheet(groupKey);
  ov.classList.add('open');
  openModalFocus(ov, undefined, opener);
  // The sheet starts translated off-screen (CSS default) and slides in via
  // .sheet-in, added a frame after .open so display:none -> flex doesn't eat
  // the transition (no transition fires across a display change in the same frame).
  requestAnimationFrame(() => ov.classList.add('sheet-in'));
  _syncNavActive(_currentTab, _moreSheetGroup);
}

function closeMoreSheet(){
  const ov = document.getElementById('more-sheet');
  if (ov){
    ov.classList.remove('open');
    ov.classList.remove('sheet-in');
    closeModalFocus(ov);
  }
  // Opening the sheet gave its area the active state as tap feedback. If the
  // user dismissed without navigating, hand the highlight back to the area
  // that actually owns the page. (showPage also calls this before its own
  // pass, which lands the same result, so there is no flicker.)
  _syncNavActive();
}

function showPage(key){
  const prev = _currentTab;
  _currentTab = key;
  document.querySelectorAll('.page').forEach(p => {
    p.classList.remove('active');
    p.classList.remove('phase2-locked');
  });
  const target = document.getElementById('page-' + key);
  if (target) {
    target.classList.add('active');
    if (PHASE_2_TABS.has(key)) {
      ensurePhase2Card(target, key);
      target.classList.add('phase2-locked');
    }
  }
  closeMoreSheet(); // navigating (incl. from within the sheet) always closes it
  closeShellMenus(false); // and so does it for the workspace and Add menus
  closeHoldingPanel(); // and for the holding panel (Back or a hash change while it is open)
  _syncNavActive(key); // sidebar item and bottom-bar area for the new page
  _syncTopbarContext(); // top bar title and status line
  updateCcyToggleUI(); // reflect the new tab's currency
  if (key === 'dashboard') renderDashboard(); // (re)draw charts now the canvas is sized
  if (key === 'explore') renderExplore(); // same: the builder canvas needs a visible, sized page
  if (key === 'projections') renderProjections(); // same reason: canvas needs to be sized/visible
  if (key === 'settings') { loadSettingsForm(); renderDiagnostics(); }
  // renderAll() now gates these 6 renderers on their page being active (see
  // renderAll's _isPageActive), so a tab that was hidden during the last
  // renderAll() call would otherwise show stale data until the next DB
  // mutation. Render on tab-show so switching to any of them is always fresh.
  if (key === 'stocks' || key === 'board') renderStocks();
  if (key === 'crypto') renderCrypto();
  if (key === 'realestate') renderRealestate();
  if (key === 'cash') renderCash();
  if (key === 'cpf') renderCpf();
  if (key === 'cashflow') renderCashflow();
  if (key === 'insurance') renderInsurance();
  _refreshTblScrollHints(); // F5: newly-visible tables need their initial fade state set
  if (window.scrollTo) window.scrollTo({ top: 0, behavior: 'instant' });
  // History is owned by the router (navigate/hashchange), not showPage — see
  // the router block above. showPage is now a pure render primitive.
}

/* ═══════════════════════════════════════════════════════════════════════
   THEME
   ═══════════════════════════════════════════════════════════════════════ */
function currentTheme(){
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}
function applyTheme(t){
  document.documentElement.classList.toggle('dark', t === 'dark');
  updateThemeUI(t);
  // iOS Safari + installed-app chrome paint from this meta tag. index.html
  // ships two OS-media-conditional theme-color tags (light/dark) as a no-JS
  // default (see the handoff comment above them there), but that only
  // tracks the OS colour scheme, not this in-app manual toggle: a light-OS
  // user who picks dark in-app got the wrong chrome colour, since the
  // browser reads whichever tag's `media` currently matches the OS setting,
  // not whichever one JS last touched. Two media-conditional tags plus a JS
  // override can fight (some browsers re-evaluate the media match live if
  // the OS scheme flips while the tab stays open), so collapse down to the
  // one JS-controlled tag: keep the first, strip its `media` attribute so
  // it always applies regardless of OS setting, and drop any others.
  // Idempotent, already-collapsed calls are a harmless no-op.
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  for (let i = 1; i < metas.length; i++) metas[i].remove();
  const themeMeta = metas[0] || null;
  if (themeMeta) {
    themeMeta.removeAttribute('media');
    // Read the actual --bg the class toggle just applied rather than
    // hardcoding the two hex values here too, so the meta and the real
    // background can never drift apart.
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    if (bg) themeMeta.setAttribute('content', bg);
  }
  // Charts read colours from CSS vars at draw time, so redraw if the dashboard or Explore is up.
  if (typeof _currentTab !== 'undefined' && _currentTab === 'dashboard' && typeof renderDashboard === 'function') {
    renderDashboard();
  }
  if (typeof _currentTab !== 'undefined' && _currentTab === 'explore' && typeof renderExplore === 'function') {
    renderExplore();
  }
}
function setThemeChoice(t){
  t = (t === 'dark') ? 'dark' : 'light';
  localStorage.setItem(LK_THEME, t);
  applyTheme(t);
}
function toggleTheme(){
  setThemeChoice(currentTheme() === 'dark' ? 'light' : 'dark');
}

/* ═══════════════════════════════════════════════════════════════════════
   PRIVACY MODE — blur every money figure so an onlooker cannot read the
   net worth or balances off the screen. Pure CSS (html.privacy + selectors),
   so it survives re-renders. State persists in localStorage, per-device.
   ═══════════════════════════════════════════════════════════════════════ */
const EYE_SVG     = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
function privacyOn(){ return localStorage.getItem(LK_PRIVACY) === '1'; }
/* Chart.js renders tooltips straight to <canvas>, so the DOM blur/hover-reveal
   CSS above (html.privacy ...) cannot touch it, an amount would show in clear
   text on hover even with privacy mode on. Every Chart.js tooltip label
   callback must call this to mask the money portion of its own string when
   privacy is active. There is no hover-to-reveal for canvas text (no DOM
   element to hover), so masked means masked, consistent with "cannot read
   off the screen" being the point of the mode. */
function _privacyMaskLabel(label){
  return privacyOn() ? '••••' : label;
}
/* The same for a Chart.js axis tick (Step 8b): the axis of a money measure shows •••• while Hide amounts is on, an axis of counts or percentages is left alone.
   unit is the measure's unit, 'money' when it has none. applyPrivacy redraws the live charts, so the tick callbacks read the new mode at once. */
function _privacyMaskAxis(label, unit){
  return (privacyOn() && (!unit || unit === 'money')) ? '••••' : label;
}
function applyPrivacy(on){
  document.documentElement.classList.toggle('privacy', !!on);
  // The charts draw their money tick labels to canvas, which the CSS blur cannot reach, so redraw the live ones in place (no animation) and let the tick
  // callbacks read the new mode.
  try {
    Object.keys(_pbCharts).forEach(id => { const c = _pbCharts[id]; if (c && typeof c.update === 'function') c.update('none'); });
  } catch (_) { /* a chart that cannot redraw keeps its labels until the next render */ }
  const btn = document.getElementById('privacy-toggle');
  if (btn){
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? 'Show amounts' : 'Hide amounts';
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = on ? EYE_OFF_SVG : EYE_SVG;
  }
}
function togglePrivacy(){
  const on = !privacyOn();
  localStorage.setItem(LK_PRIVACY, on ? '1' : '0');
  applyPrivacy(on);
  showToast(on ? 'Amounts hidden' : 'Amounts shown');
}

/* ═══════════════════════════════════════════════════════════════════════
   MOTION (Step 8b). Every script-driven animation (the hero number roll, the
   price flash, the skeleton shimmer) asks _reducedMotion() before it moves.
   The CSS animations (flash, shimmer, toast, end dot, panel slide) carry their
   own prefers-reduced-motion override in index.html. All of it is decoration:
   the figures, the arrows and the signs are the signal, never the motion.
   ═══════════════════════════════════════════════════════════════════════ */
/* True when the person has asked their system for less motion. Read on every
   call, not cached, so changing the setting needs no reload. Where matchMedia
   is missing or throws the answer is false (animate): a browser that cannot be
   asked cannot have been told, and nothing here carries meaning, so the worst
   case is a short fade, never a lost figure. */
function _reducedMotion(){
  try {
    if (typeof window === 'undefined' || !window || typeof window.matchMedia !== 'function') return false;
    const q = window.matchMedia('(prefers-reduced-motion: reduce)');
    return !!(q && q.matches);
  } catch (_) {
    return false;
  }
}
function updateThemeUI(t){
  t = t || currentTheme();
  document.querySelectorAll('.theme-toggle button').forEach(b => {
    b.classList.toggle('active', b.dataset.theme === t);
  });
  // Theme switches (sidebar footer, More sheet) name the action, so the label follows the current theme.
  const next = t === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  document.querySelectorAll('[data-theme-switch]').forEach(el => {
    el.setAttribute('aria-label', next);
    el.title = next;
  });
}

/* ═══════════════════════════════════════════════════════════════════════
   COIN LOOKUP — symbol → CoinGecko id, for the most common coins.
   User can override per-entry; this is just a convenience.
   ═══════════════════════════════════════════════════════════════════════ */
const COIN_LOOKUP = {
  BTC:'bitcoin', ETH:'ethereum', USDT:'tether', USDC:'usd-coin', BNB:'binancecoin',
  SOL:'solana', XRP:'ripple', ADA:'cardano', DOGE:'dogecoin', TRX:'tron',
  TON:'the-open-network', AVAX:'avalanche-2', DOT:'polkadot', MATIC:'matic-network',
  LINK:'chainlink', LTC:'litecoin', BCH:'bitcoin-cash', SHIB:'shiba-inu',
  UNI:'uniswap', DAI:'dai', WBTC:'wrapped-bitcoin', ICP:'internet-computer',
  XLM:'stellar', ATOM:'cosmos', XMR:'monero', APT:'aptos', NEAR:'near',
  ARB:'arbitrum', OP:'optimism', AAVE:'aave', FIL:'filecoin', ETC:'ethereum-classic',
  MKR:'maker', VET:'vechain', ALGO:'algorand', HBAR:'hedera-hashgraph',
  GRT:'the-graph', SUI:'sui', INJ:'injective-protocol', PEPE:'pepe',
  RUNE:'thorchain', IMX:'immutable-x', TAO:'bittensor', RNDR:'render-token',
  KAS:'kaspa', FTM:'fantom', WLD:'worldcoin-wld'
};
function coinIdFor(symbolOrId){
  if (!symbolOrId) return null;
  const v = String(symbolOrId).trim();
  if (!v) return null;
  if (COIN_LOOKUP[v.toUpperCase()]) return COIN_LOOKUP[v.toUpperCase()];
  return v.toLowerCase(); // assume user entered the CoinGecko id directly
}

/* ═══════════════════════════════════════════════════════════════════════
   FX — convert anything to base currency (SGD by default)
   ═══════════════════════════════════════════════════════════════════════ */
/* Any-currency-to-SGD rate is looked up under fxRates[<CCY>SGD] (the existing
   'USDSGD' key is just the CCY=USD case, unchanged for back-compat). A cross
   pair (X to Y, neither SGD) routes through SGD: XSGD / YSGD. Returns null,
   never a guess, when a needed leg is missing so callers can decide whether
   to fall back or exclude. */
function getFx(from, to){
  from = (from || '').toUpperCase();
  to   = (to   || '').toUpperCase();
  if (!from || !to || from === to) return 1;

  // Manual override, USD/SGD only, wins over any fetched rate.
  if (from === 'USD' && to === 'SGD' && DB.settings.fxOverrides.USDSGD)
    return Number(DB.settings.fxOverrides.USDSGD);
  if (from === 'SGD' && to === 'USD' && DB.settings.fxOverrides.USDSGD)
    return 1 / Number(DB.settings.fxOverrides.USDSGD);

  const rates = DB.settings.fxRates || {};
  const rateToSgd = (ccy) => {
    const r = rates[ccy + 'SGD'];
    return (r != null && isFinite(Number(r)) && Number(r) > 0) ? Number(r) : null;
  };

  if (to === 'SGD') return rateToSgd(from);
  if (from === 'SGD'){
    const r = rateToSgd(to);
    return r != null ? 1 / r : null;
  }
  // Cross pair: both legs must be known.
  const fromSgd = rateToSgd(from), toSgd = rateToSgd(to);
  if (fromSgd == null || toSgd == null) return null;
  return fromSgd / toSgd;
}

function toSGD(amount, currency){
  const n = Number(amount);
  if (!isFinite(n)) return 0;
  if (!currency || currency === 'SGD') return n;
  const r = getFx(currency, 'SGD');
  if (r == null) return n; // best-effort; UI flags missing FX
  return n * r;
}

/* Strict SGD conversion for aggregate totals (net worth, snapshots, expense
   roll-ups): returns null instead of silently passing the raw number through
   1:1 when the rate is missing, so a caller summing many accounts/rows can
   exclude the unconvertible ones rather than let a foreign-currency figure
   inflate an SGD total at face value. */
function sgdOrNull(amount, currency){
  const ccy = currency || 'SGD';
  const n = Number(amount);
  if (!isFinite(n)) return 0;
  if (ccy === 'SGD') return n;
  const r = getFx(ccy, 'SGD');
  return r == null ? null : n * r;
}

/* Convert an amount to the active display currency without accepting either
   missing FX leg. A native amount already in the chosen display currency is
   safe to show without an SGD bridge, but every other route must first be
   strictly convertible to SGD and then from SGD to the display currency. */
function _displayMoneyOrNull(amount, currency){
  const native = Number(amount);
  if (!isFinite(native)) return null;
  const from = String(currency || 'SGD').toUpperCase();
  const to = String(displayCcy() || 'SGD').toUpperCase();
  if (from === to) return { value:native, currency:to };
  const sgd = sgdOrNull(native, from);
  const displayRate = getFx('SGD', to);
  if (sgd == null || displayRate == null) return null;
  return { value:sgd * displayRate, currency:to };
}

function _nativeMoneyText(amount, currency, opts){
  const native = Number(amount);
  if (!isFinite(native)) return '—';
  const ccy = String(currency || 'SGD').toUpperCase();
  const dp = opts && opts.dp != null ? opts.dp : 2;
  const sign = opts && opts.signed && native > 0 ? '+' : '';
  return `${kjrEscape(ccy)} ${sign}${native.toLocaleString('en-SG', {minimumFractionDigits:dp, maximumFractionDigits:dp})}`;
}

/* A table cell marked with the app display currency must never show a raw
   foreign amount under that label. Preserve an unconvertible native amount
   with its own currency and a missing-FX marker instead. */
function fmtSgdOrNative(amount, currency, opts){
  const converted = _displayMoneyOrNull(amount, currency);
  if (converted) return fmt(converted.value, Object.assign({}, opts || {}, { currency:converted.currency }));
  return `<span class="price-stale">${_nativeMoneyText(amount, currency, opts)} · FX missing</span>`;
}

function _compactMoneyText(amount, currency){
  const value = Number(amount);
  if (!isFinite(value) || value <= 0) return '—';
  const ccy = kjrEscape(String(currency || 'SGD').toUpperCase());
  if (value >= 1e12) return ccy + ' ' + (value / 1e12).toFixed(2) + 'T';
  if (value >= 1e9) return ccy + ' ' + (value / 1e9).toFixed(2) + 'B';
  if (value >= 1e6) return ccy + ' ' + (value / 1e6).toFixed(1) + 'M';
  return ccy + ' ' + Math.round(value).toLocaleString('en-SG');
}

function fmtCompactSgdOrNative(amount, currency){
  const converted = _displayMoneyOrNull(amount, currency);
  if (converted) return _compactMoneyText(converted.value, converted.currency);
  return `<span class="price-stale">${_compactMoneyText(amount, currency)} · FX missing</span>`;
}

/* ─── Per-tab display currency ─────────────────────────────────────────
   Julian's ruling (F2, 10/07/2026): everything is SGD except anything
   stock-related. Stocks and Watchlist+ (board) default to USD and keep the
   header toggle; every other tab (dashboard, cash, cpf, cashflow,
   realestate, insurance, crypto, projections, settings) is ALWAYS SGD, no
   toggle shown, no per-tab override honoured, so the control never looks
   global while silently only applying to one tab. The Cash tab's per-account
   Balance column is unaffected: it reads the account's own native currency
   directly from the row (see renderCash), not this render-pass currency.

   `_renderCcy` is the currency for the render pass in flight. Every render
   function sets it via setRenderCcy() at its top, so fmt() converts to the
   right currency even when renderAll() paints every tab in one go. */
let _currentTab       = 'stocks';
let _dashShowCpf      = false; // default off on every launch — user toggles to include CPF
let _renderCcy        = 'SGD';

/* The only tabs where a USD/SGD choice is meaningful (stock-priced data).
   Every other tab is forced SGD, see tabDisplayCcy below. */
const CCY_SCOPED_TABS = new Set(['stocks', 'board']);
function tabCcyScoped(tab){ return CCY_SCOPED_TABS.has(tab); }
function tabDefaultCcy(tab){ return tabCcyScoped(tab) ? 'USD' : 'SGD'; }
function tabDisplayCcy(tab){
  if (!tabCcyScoped(tab)) return 'SGD'; // hard rule, no stored override can flip this
  const o = DB.settings.tabCurrency || {};
  return o[tab] || tabDefaultCcy(tab);
}
function setRenderCcy(tab){ _renderCcy = tabDisplayCcy(tab); }

/* Active render currency — what fmt() and the dynamic labels convert to. */
function displayCcy(){ return _renderCcy; }

/* Convert a native amount into the active render currency. */
function toDisplay(amount, currency){
  const n = Number(amount);
  if (!isFinite(n)) return 0;
  const to = displayCcy();
  const from = currency || 'SGD';
  if (from === to) return n;
  const r = getFx(from, to);
  if (r == null) return n; // best-effort; UI flags missing FX
  return n * r;
}

/* True when converting `currency` to the active render currency is not
   possible (no FX rate). Drives the "FX missing" hints. */
function fxMissingFor(currency){
  const from = currency || 'SGD';
  if (from === displayCcy()) return false;
  return getFx(from, displayCcy()) == null;
}

/* Header toggle writes a per-tab override for whichever tab is showing.
   Only meaningful on currency-scoped tabs (see CCY_SCOPED_TABS); the toggle
   itself is hidden everywhere else so this is a defence-in-depth guard, not
   the only thing stopping a non-stock tab from picking up USD. */
function setDisplayCcy(ccy){
  if (ccy !== 'SGD' && ccy !== 'USD') return;
  if (!tabCcyScoped(_currentTab)) return;
  if (!DB.settings.tabCurrency) DB.settings.tabCurrency = {};
  DB.settings.tabCurrency[_currentTab] = ccy;
  saveData();
  renderAll();
  updateCcyToggleUI();
}

/* Toggle only appears where a currency choice actually applies (F2): a
   control that looks global but silently only affects one tab is worse
   than no control, so it is hidden rather than shown-but-inert elsewhere. */
function updateCcyToggleUI(){
  const scoped = tabCcyScoped(_currentTab);
  document.querySelectorAll('.ccy-toggle').forEach(el => {
    el.style.display = scoped ? '' : 'none';
  });
  if (!scoped) return;
  const cur = tabDisplayCcy(_currentTab);
  document.querySelectorAll('.ccy-toggle [data-ccy]').forEach(b => {
    b.classList.toggle('active', b.dataset.ccy === cur);
    b.setAttribute('aria-pressed', b.dataset.ccy === cur ? 'true' : 'false');
  });
}

/* opts.silent suppresses the success toast (auto-refresh path). Failures
   still toast only on the manual path. A single in-flight guard collapses
   the auto-tick + refreshStockPrices double-call into one network hit. */
/* Every non-SGD currency actually in use, so a JPY cash account or an EUR
   expense gets its own rate fetched instead of only ever asking for USDSGD.
   USD is always included (stocks/crypto lean on it even with no USD cash). */
function _fxPairsInUse(){
  const ccys = new Set(['USD']);
  (DB.stocks || []).concat(DB.watchlist || []).forEach(s => { const ccy = (s.currency || (s.market === 'SGX' ? 'SGD' : 'USD')).toUpperCase(); if (ccy !== 'SGD') ccys.add(ccy); });
  (DB.crypto || []).forEach(c => { const ccy = (c.currency || 'USD').toUpperCase(); if (ccy !== 'SGD') ccys.add(ccy); });
  (DB.cash || []).forEach(c => { const ccy = (c.currency || 'SGD').toUpperCase(); if (ccy !== 'SGD') ccys.add(ccy); });
  (DB.expenses || []).forEach(x => { const ccy = (x.currency || 'SGD').toUpperCase(); if (ccy !== 'SGD') ccys.add(ccy); });
  return Array.from(ccys).map(c => c + 'SGD');
}

let _fxInFlight = null;
async function refreshFx(opts){
  opts = opts || {};
  if (_fxInFlight) return _fxInFlight;          // dedupe concurrent calls
  if (!getSyncUrl()) { if (!opts.silent) showToast('Set the Apps Script URL first', 'error'); return; }
  const btn = document.getElementById('btn-refresh-fx');
  if (btn) btn.disabled = true;
  _fxInFlight = (async () => {
    try {
      const pairs = _fxPairsInUse();
      const url = getSyncUrl() + (getSyncUrl().includes('?') ? '&' : '?') + 'action=fx&pairs=' + encodeURIComponent(pairs.join(','));
      const resp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
      const data = await resp.json();
      if (data.error && !data.rates) throw new Error(data.error);
      const rates = data.rates || {};
      let ok = 0, changed = false;
      pairs.forEach(p => {
        const rate = rates[p] && rates[p].rate;
        if (rate != null && isFinite(Number(rate))){
          if (DB.settings.fxRates[p] !== Number(rate)) changed = true;
          DB.settings.fxRates[p] = Number(rate); ok++;
        }
      });
      if (!ok) throw new Error('No rates in response');
      DB.settings.fxRates.lastUpdated = new Date().toISOString();
      // Cloud push only when a rate actually moved. lastUpdated alone is
      // freshness metadata, and syncing it turned every background FX tick
      // into a sheet write, feeding the multi-client conflict loop.
      const persisted = changed
        ? await Promise.resolve(saveData())
        : await _persistLocalOnly({ revision:_localSaveRevision });
      renderAll();
      if (!persisted) {
        setSyncStatus('failed', 'FX rates changed in memory but could not be stored.');
        return false;
      }
      if (!opts.silent) showToast('FX refreshed: ' + ok + '/' + pairs.length + ' pair' + (pairs.length===1?'':'s'), 'success');
      return true;
    } catch (err) {
      if (!opts.silent) showToast('FX refresh failed: ' + err.message, 'error');
      else console.warn('[fx]', err.message);
    } finally {
      if (btn) btn.disabled = false;
      _fxInFlight = null;
    }
  })();
  return _fxInFlight;
}

function fxFreshnessText(){
  const ts = DB.settings.fxRates.lastUpdated;
  if (!ts) return DB.settings.fxOverrides.USDSGD ? 'Manual override' : 'No FX yet';
  return 'FX ' + relTime(ts);
}

/* ═══════════════════════════════════════════════════════════════════════
   AUTO-REFRESH — poll prices on a timer, only when useful
   - Tab visible (Page Visibility API)
   - Backend configured
   - User hasn't disabled the toggle in Settings
   - Stocks/FX: Mon-Fri SGT only (covers SGX local hours + US pre/regular/post)
   - Crypto: every tick, 24/7
   - One in-flight refresh at a time per resource (guards inside refresh fns)
   - Pauses when tab hidden, resumes on focus
   ═══════════════════════════════════════════════════════════════════════ */
let _autoRefreshTimer = null;
let _autoTickInFlight = false;
let _stockRefreshInFlight = false;   // dedupe manual click vs auto-tick price pulls
let _cryptoRefreshInFlight = false;
/* The coins (ids, sorted, comma-joined) the last silent refresh toasted as missing. A background tick that keeps missing the same coin
   (a typo'd or delisted id) says so once, not on every tick, and says so again if the set changes. Cleared by a silent refresh with none missing. */
let _cryptoMissingToasted = '';

/* ── Undo / Redo ─────────────────────────────────────────────────────────
   Snapshots of DB taken before each user-initiated mutation (modal save,
   delete). Auto-refresh price updates are intentionally excluded — you
   can't "undo" a market price. Stack capped at 20 to bound memory. */
const UNDO_MAX = 20;
let _undoStack = [], _redoStack = [];
// QA low-priority: snapshots used to JSON.stringify(DB) directly, which
// includes _priceCache, a transient, refetchable mirror of Yahoo/CoinGecko
// quotes (same reasoning as localPersistPayload, reused here). A 20-deep
// undo stack pinned that in memory for no reason; strip it going in, it
// repopulates on the next price refresh regardless of undo state.
function _undoSnapshot(){ return JSON.stringify(localPersistPayload()); }
function pushUndo(){
  const snapshot = _undoSnapshot();
  _undoStack.push(snapshot);
  if (_undoStack.length > UNDO_MAX) _undoStack.shift();
  _redoStack = [];
  return snapshot;   // the step just pushed, so a toast can tell later whether it is still the newest (undoDeleteToast)
}
async function undoAction(){
  if (!_undoStack.length){ showToast('Nothing to undo'); return; }
  _redoStack.push(_undoSnapshot());
  const prevPriceCache = DB._priceCache;
  DB = JSON.parse(_undoStack.pop());
  DB._priceCache = prevPriceCache || {}; // carry the live cache forward, same as pullFromRemote
  const saved = await Promise.resolve(saveData()); renderAll(); if (saved) showToast('Undone', 'success');
}
async function redoAction(){
  if (!_redoStack.length){ showToast('Nothing to redo'); return; }
  _undoStack.push(_undoSnapshot());
  const prevPriceCache = DB._priceCache;
  DB = JSON.parse(_redoStack.pop());
  DB._priceCache = prevPriceCache || {}; // carry the live cache forward, same as pullFromRemote
  const saved = await Promise.resolve(saveData()); renderAll(); if (saved) showToast('Redone', 'success');
}

/* Undo on a delete toast (Step 8b). step is what the delete recorded:
     snapshot  the string pushUndo returned just before it
     revision  _localSaveRevision once the delete had saved
     trashIds  the Recently deleted entries the delete made
   While nothing else has been saved since (the step is still the newest on the
   stack and the save revision has not moved) this is the ordinary undoAction:
   the whole database goes back to the moment before, so the record, its place in
   its table and the trash list all come back exactly, and the save goes through
   saveData like any edit, so the sync flags match a normal undo. If anything was
   saved in between (another edit, a background FX or salary write, a pull),
   rolling the whole database back would undo that too, so only the deleted
   records are put back, from the trash, and the rest is left alone. Never throws
   into a toast click, and says so when there is nothing left to undo. */
async function undoDeleteToast(step){
  try {
    const s = step || {};
    const top = _undoStack[_undoStack.length - 1];
    if (typeof s.snapshot === 'string' && top === s.snapshot && s.revision === _localSaveRevision){
      await undoAction();
      return true;
    }
    const ids = (Array.isArray(s.trashIds) ? s.trashIds : []).filter(id => (DB.trash || []).some(e => e && e.id === id));
    if (ids.length){
      let all = true;
      for (const id of ids) all = !!(await restoreFromTrash(id)) && all;
      return all;
    }
    showToast('This can no longer be undone from here. Check Settings, Recently deleted.', 'error');
    return false;
  } catch (err){
    console.error('[undo] delete toast', err);
    showToast('Undo failed: ' + (err && err.message ? err.message : 'unknown error') + '. The record is still in Settings, Recently deleted.', 'error');
    return false;
  }
}

/* "Deleted AAPL": the Undo toast's words for a record. A stock, coin or watchlist
   row by its symbol, a property or cash account by its name, a policy by insurer
   and plan, anything else (or a record with no name) by the kind of record.
   Plain text (the toast sets textContent) and capped so a long name cannot swell
   the toast. */
const DELETED_NOUNS = { stocks:'stock', stockTxns:'trade', watchlist:'watchlist entry', crypto:'coin', realestate:'property', cash:'cash account', cashTxns:'cash movement', cpfHistory:'CPF entry', income:'income entry', expenses:'expense', insurance:'policy', insuranceRiders:'rider' };
function _deletedText(table, item){
  const d = item || {};
  let name = '';
  if (table === 'stocks' || table === 'watchlist' || table === 'crypto') name = String(d.symbol == null ? '' : d.symbol).trim();
  else if (table === 'realestate' || table === 'cash') name = String(d.name == null ? '' : d.name).trim();
  else if (table === 'insurance') name = [d.insurer, d.plan].filter(Boolean).join(' ').trim();
  if (!name) name = Object.prototype.hasOwnProperty.call(DELETED_NOUNS, table) ? DELETED_NOUNS[table] : 'entry';
  if (name.length > 40) name = name.slice(0, 39) + '…';
  return 'Deleted ' + name;
}

function autoRefreshEnabled(){
  // Default ON. User can disable via Settings → "Auto-refresh prices" toggle.
  return localStorage.getItem(LK_AUTO_REFRESH) !== '0';
}

function setAutoRefreshEnabled(on){
  localStorage.setItem(LK_AUTO_REFRESH, on ? '1' : '0');
  if (on) startAutoRefresh(); else stopAutoRefresh();
}

/* Is it Mon-Fri in Singapore time? Used to gate stock/FX refresh.
   We use SGT because SGX is local, and US market hours converted to SGT
   land on the same weekday (US Friday afternoon = SGT Saturday morning,
   which is outside any meaningful window for retail). */
function isStockMarketDaySGT(){
  try {
    const wd = new Intl.DateTimeFormat('en-SG', {
      timeZone: 'Asia/Singapore', weekday: 'short'
    }).format(new Date());
    return wd !== 'Sat' && wd !== 'Sun';
  } catch (_) {
    // Fallback to local time if Intl fails
    const d = new Date().getDay();
    return d >= 1 && d <= 5;
  }
}

async function autoRefreshTick(){
  if (!autoRefreshEnabled()) return;
  if (document.hidden) return;
  if (!getSyncUrl()) return;
  if (_autoTickInFlight) return;
  _autoTickInFlight = true;
  try {
    const promises = [];
    if ((DB.crypto || []).length) {
      promises.push(refreshCryptoPrices({ silent: true }).catch(err => console.warn('[auto] crypto', err.message)));
    }
    if (isStockMarketDaySGT()) {
      if ((DB.stocks || []).length || (DB.watchlist || []).length) {
        promises.push(refreshStockPrices({ silent: true }).catch(err => console.warn('[auto] stocks', err.message)));
      }
      const overrides = DB.settings.fxOverrides || {};
      const hasFxAssets = (DB.stocks || []).length || (DB.watchlist || []).length || (DB.crypto || []).length
        || (DB.cash || []).concat(DB.expenses || []).some(row => (row.currency || 'SGD').toUpperCase() !== 'SGD');
      const needFx = hasFxAssets && _fxPairsInUse().some(pair => !(Number(overrides[pair]) > 0));
      if (needFx) {
        promises.push(refreshFx({ silent: true }).catch(err => console.warn('[auto] fx', err.message)));
      }
    }
    await Promise.allSettled(promises);
  } finally {
    _autoTickInFlight = false;
  }
}

function startAutoRefresh(){
  stopAutoRefresh();
  if (!autoRefreshEnabled()) return;
  // Tick immediately, then on interval. Don't await — let it run async.
  autoRefreshTick();
  _autoRefreshTimer = setInterval(autoRefreshTick, AUTO_REFRESH_INTERVAL_MS);
}

function stopAutoRefresh(){
  if (_autoRefreshTimer) { clearInterval(_autoRefreshTimer); _autoRefreshTimer = null; }
}

/* Visibility handler: pause when tab hidden, run a fresh tick when it
   becomes visible. Page Visibility API is universally supported. */
function installAutoRefreshVisibility(){
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopAutoRefresh();
    } else {
      startAutoRefresh();
    }
  });
  // Browsers also fire 'focus' when window regains focus from another window
  window.addEventListener('focus', () => {
    if (!document.hidden) autoRefreshTick();
  });
}

/* ═══════════════════════════════════════════════════════════════════════
   PRICE FETCH — Yahoo for stocks/FX, CoinGecko for crypto
   ═══════════════════════════════════════════════════════════════════════ */
function yahooSymbol(stock){
  const s = (stock.symbol || '').trim().toUpperCase();
  if (!s) return '';
  if (s.includes('.')) return s; // user already supplied exchange suffix
  if (stock.market === 'SGX') return s + '.SI';
  return s;
}

function isStale(fetchedAt, hours){
  if (!fetchedAt) return true;
  const t = new Date(fetchedAt).getTime();
  if (!isFinite(t)) return true;
  return (Date.now() - t) > (hours || 24) * 3600 * 1000;
}

function priceFreshnessText(table){
  const items = DB[table] || [];
  if (!items.length) return 'No holdings yet';
  let oldest = null;
  for (const it of items){
    const px = priceFor(table, it);
    if (px && px.fetchedAt) {
      const t = new Date(px.fetchedAt).getTime();
      if (oldest == null || t < oldest) oldest = t;
    }
  }
  return oldest ? 'Prices ' + relTime(new Date(oldest)) : 'No prices yet';
}

function priceFor(table, item){
  if (table === 'stocks' || table === 'watchlist') return DB._priceCache[yahooSymbol(item)] || null;
  if (table === 'crypto') return DB._priceCache[coinIdFor(item.coingeckoId || item.symbol)] || null;
  return null;
}

/* ═══════════════════════════════════════════════════════════════════════
   PRICE FLASH AND LOADING SKELETONS (Step 8b)
   A refresh that moves a price flashes the rows and the panel price that show
   it, a soft gain or loss tint that fades over 1.2s. A first load, before any
   quote is cached, shows skeleton placeholders where the figures will be.
   Both are decoration: the arrows, signs and figures are the signal, nothing
   here is the only way to tell, and both stand still under reduced motion.
   The maths is pure and unit-tested (_quotePrice, _priceDiff, _skeletonOn), the
   painter (_pxFlashPaint) only adds a class to elements that carry data-px, the
   price-cache key of the holding they show ('AAPL', 'D05.SI', 'bitcoin').
   ═══════════════════════════════════════════════════════════════════════ */
const PX_FLASH_MS = 1200;
let _pxFlashes = new Map();   // price-cache key -> { dir:'up'|'down', at:ms }, alive for PX_FLASH_MS so a repaint inside the window carries on the fade

/* The number a flash compares in one cached quote: price for a stock, else sgd or usd for a coin. Null for anything that is not a real, positive price. */
function _quotePrice(q){
  if (!q || typeof q !== 'object') return null;
  for (const k of ['price', 'sgd', 'usd']){
    const v = q[k];
    if (v == null || v === '') continue;
    const n = Number(v);
    if (isFinite(n) && n > 0) return n;
  }
  return null;
}

/* Cache key -> price, for the keys that hold a real price right now. A refresh takes this BEFORE it writes the cache, the write overwrites the old quote. */
function _priceSnapshot(keys){
  const out = {};
  const cache = (DB && DB._priceCache) || {};
  (Array.isArray(keys) ? keys : []).forEach(k => {
    if (!Object.prototype.hasOwnProperty.call(cache, k)) return;
    const p = _quotePrice(cache[k]);
    if (p !== null) out[k] = p;
  });
  return out;
}

/* Pure. Which prices moved between two snapshots (_priceSnapshot shape): { key: 'up' | 'down' }. Only a key with a real price on BOTH sides can flash, so a new
   symbol, a price that was missing, and a first load all stay quiet, and so does a price that did not change. */
function _priceDiff(before, after){
  const out = {};
  const was = before || {}, now = after || {};
  Object.keys(now).forEach(k => {
    if (!Object.prototype.hasOwnProperty.call(was, k)) return;
    const a = now[k], b = was[k];
    if (!(typeof a === 'number' && isFinite(a) && a > 0 && typeof b === 'number' && isFinite(b) && b > 0)) return;
    if (a > b) out[k] = 'up';
    else if (a < b) out[k] = 'down';
  });
  return out;
}

/* Registers the moves a refresh found, so the next paints flash them. Nothing under reduced motion. Returns how many keys were noted. */
function _pxFlashNote(moved, now){
  if (_reducedMotion()) return 0;
  const at = typeof now === 'number' ? now : Date.now();
  let n = 0;
  Object.keys(moved || {}).forEach(k => {
    if (moved[k] !== 'up' && moved[k] !== 'down') return;
    _pxFlashes.set(k, { dir:moved[k], at });
    n++;
  });
  return n;
}

/* Puts the flash class on every element under root (the page by default) whose data-px key has a live flash. A repaint inside the window starts partway through
   the fade (a negative delay, --px-delay), so a second render never restarts the colour at full strength. Expired entries are dropped. Returns how many
   elements were painted. A no-op, with no DOM scan, while nothing is flashing. */
function _pxFlashPaint(root, now){
  if (!_pxFlashes.size) return 0;
  if (_reducedMotion()){ _pxFlashes.clear(); return 0; }
  const t = typeof now === 'number' ? now : Date.now();
  Array.from(_pxFlashes.keys()).forEach(k => { if (t - _pxFlashes.get(k).at >= PX_FLASH_MS) _pxFlashes.delete(k); });
  if (!_pxFlashes.size) return 0;
  const host = root || document;
  let n = 0;
  host.querySelectorAll('[data-px]').forEach(el => {
    const f = _pxFlashes.get(el.getAttribute('data-px'));
    if (!f || el._pxAt === f.at) return;   // not flashing, or already painted for this very flash
    el._pxAt = f.at;
    if (el.classList.contains('flash-up') || el.classList.contains('flash-down')){
      el.classList.remove('flash-up', 'flash-down');
      void el.offsetWidth;   // a second flash on a row that is still showing the first one restarts the animation
    }
    el.style.setProperty('--px-delay', '-' + Math.max(0, Math.round(t - f.at)) + 'ms');
    el.classList.add('flash-' + f.dir);
    el.addEventListener('animationend', () => el.classList.remove('flash-up', 'flash-down'), { once:true });
    n++;
  });
  return n;
}

/* The data-px attribute for a price-cache key ('' when there is none), already escaped. */
function _pxAttr(key){
  return key ? ' data-px="' + kjrEscape(String(key)) + '"' : '';
}

/* Pure. Do the price lists draw skeleton placeholders? Only while a price fetch is in flight AND none of the holdings on show has any price yet (a first
   load). Once any quote is cached, even a stale last-known one, the real rows take over and their own dashes and stale marks say what is missing. keys are
   the holdings' price-cache keys, cache is DB._priceCache. */
function _skeletonOn(inFlight, keys, cache){
  if (!inFlight) return false;
  const list = Array.isArray(keys) ? keys : [];
  if (!list.length) return false;
  const c = cache || {};
  return !list.some(k => Object.prototype.hasOwnProperty.call(c, k) && _quotePrice(c[k]) !== null);
}

/* One shimmering bar where a figure will be, and the words a screen reader gets while the lists are loading. The bar is empty and aria-hidden, the status is
   the live announcement ("Loading prices"), and each list that shows bars is marked aria-busy="true" for as long as it does. */
const SKEL_BAR = '<span class="skel" aria-hidden="true"></span>';
const SKEL_STATUS = '<span class="sr-only" role="status">Loading prices</span>';
/* While loading, a cell that would only say "nothing yet" (the table dash or the phone list's en dash) shows a bar instead. A cell with a real figure stays. */
function _skelIf(loading, html){
  return (loading && (html === '\u2014' || html === '\u2013' || html === '<span class="price-stale">\u2014</span>')) ? SKEL_BAR : html;
}

/* Is the first-load skeleton up for these holdings right now? Reads the two in-flight flags. stocks and crypto say which fetches count (the dashboard counts both). */
function _pricesLoading(keys, stocks, crypto){
  return _skeletonOn((!!stocks && _stockRefreshInFlight) || (!!crypto && _cryptoRefreshInFlight), keys, DB._priceCache);
}

/* Repaints what shows prices: the Stocks and Crypto pages when one is on screen, the dashboard when it is, and an open holding panel. Used when a price fetch
   starts with nothing cached (the skeletons go up) and when one ends without data (they clear). */
function _repaintPriceSurfaces(){
  if (_isPageActive('stocks') || _isPageActive('board')) renderStocks();
  if (_isPageActive('crypto')) renderCrypto();
  _repaintDashAfterPrices();
  refreshHoldingPanel();
}

/* The dashboard rows after a price refresh, only when the dashboard is the page on screen (showPage redraws it on arrival otherwise). The saved charts are
   left alone, a silent refresh every minute must not rebuild and re-animate them, they rebuild with the next full render. */
function _repaintDashAfterPrices(){
  if (!_isPageActive('dashboard')) return false;
  renderDashboard({ keepCharts:true });
  return true;
}

async function refreshStockPrices(opts = {}){
  if (!DB.stocks.length && !(DB.watchlist || []).length){ if (!opts.silent) showToast('No stocks to refresh'); return; }
  if (!getSyncUrl()){ if (!opts.silent) showToast('Set the Apps Script URL first', 'error'); return; }
  if (_stockRefreshInFlight){ if (!opts.silent) showToast('Price refresh already running'); return; }
  _stockRefreshInFlight = true;
  const btn = document.getElementById('btn-refresh-stocks');
  if (btn) btn.disabled = true;
  // Step 8b: a first load (no holding has a price yet) draws skeleton placeholders until the quotes, or an error, arrive. The repaint sits inside the try,
  // so whatever it does the in-flight flag is cleared by the finally.
  let skeleton = false, repainted = false;
  try {
    skeleton = _skeletonOn(true, DB.stocks.map(yahooSymbol).filter(Boolean), DB._priceCache);
    if (skeleton) _repaintPriceSurfaces();
    const symbols = Array.from(new Set(
      DB.stocks.map(yahooSymbol).concat((DB.watchlist || []).map(yahooSymbol)).filter(Boolean)
    ));
    if (!symbols.length){ if (!opts.silent) showToast('No valid symbols', 'error'); return; }
    const url = getSyncUrl() + (getSyncUrl().includes('?') ? '&' : '?') +
                'action=prices&symbols=' + encodeURIComponent(symbols.join(','));
    const pxBefore = _priceSnapshot(symbols);   // the cache write below overwrites the old quotes, so the flash needs them now
    const resp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
    const data = await resp.json();
    if (data.error && !data.quotes) throw new Error(data.error);
    let ok = 0, fail = 0;
    Object.entries(data.quotes || {}).forEach(([sym, q]) => {
      if (q.error){ fail++; return; }
      DB._priceCache[sym] = q;
      ok++;
    });
    _pxFlashNote(_priceDiff(pxBefore, _priceSnapshot(symbols)));   // the rows whose price moved flash on the repaints below
    // Auto-refresh FX too if we have any USD-denominated positions
    if (DB.stocks.some(s => (s.currency || (s.market === 'US' ? 'USD' : 'SGD')) === 'USD') && !DB.settings.fxOverrides.USDSGD){
      refreshFx({ silent: true }).catch(()=>{});
    }
    // No saveData() here: quotes live in _priceCache, which is memory-only and
    // stripped from both local persist and the sync payload. A push after every
    // silent auto-tick stamped the cloud sheet each minute per open tab, which
    // is what kept two clients in a rolling conflict.
    renderStocks();
    refreshHoldingPanel();   // an open holding panel takes the new price
    _repaintDashAfterPrices();   // and the dashboard rows, when it is the page on screen (a silent refresh used to leave them stale)
    repainted = true;
    if (!opts.silent) showToast('Prices: ' + ok + ' refreshed' + (fail ? ', ' + fail + ' failed' : ''), fail ? 'error' : 'success');
    // Fundamentals ride behind the price refresh, fire-and-forget: the cells
    // fill in when they land, and a miss leaves the '—' tokens (non-fatal).
    refreshFundamentals(symbols);
  } catch (err) {
    // QA low-priority: the silent hourly auto-tick (autoRefreshTick calls
    // this with { silent:true }) still surfaced this toast on every failed
    // background refresh, e.g. a flaky connection, spamming a toast the user
    // never asked to see. A manual refresh (not silent) still reports it.
    if (!opts.silent) showToast('Price refresh failed: ' + err.message, 'error');
    else console.warn('[auto] silent price refresh failed:', err.message);
  } finally {
    _stockRefreshInFlight = false;
    if (btn) btn.disabled = false;
    if (skeleton && !repainted){   // an error or an empty answer: the skeletons clear to the rows' own dashes
      try { _repaintPriceSurfaces(); } catch (err){ console.warn('[prices] repaint after a refresh without data failed:', err && err.message); }
    }
  }
}

/* Fundamentals (PE, PB, beta, payout, 200d MA …) from the quoteSummary proxy.
   Slow-moving stats: the server caches them 6 h, so this is cheap to call on
   every price refresh. Stored under _priceCache[sym].fund — memory-only, same
   as quotes. Success is silent (the columns visibly populate); only a total
   wipe-out gets a toast, since that usually means Yahoo's crumb gate. */
async function refreshFundamentals(symbols){
  try {
    const url = getSyncUrl() + (getSyncUrl().includes('?') ? '&' : '?') +
                'action=fundamentals&symbols=' + encodeURIComponent(symbols.join(','));
    const resp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
    const data = await resp.json();
    if (data.error && !data.fundamentals) throw new Error(data.error);
    let ok = 0;
    Object.entries(data.fundamentals || {}).forEach(([sym, f]) => {
      if (!f || f.error) return;
      if (!DB._priceCache[sym]) DB._priceCache[sym] = { symbol: sym };
      DB._priceCache[sym].fund = f;
      ok++;
    });
    if (ok){ renderStocks(); }
  } catch (_) { /* nice-to-have columns; quotes and money maths are unaffected */ }
}

/* opts.silent is the background tick (autoRefreshTick passes it), the same contract as refreshStockPrices. A silent refresh says nothing
   when it works, logs the two early exits to the console, still toasts a failure, and toasts coins that came back with no price once per
   set of missing coins (_cryptoMissingToasted). A manual refresh (no opts, every button and menu) keeps every toast. Only an object with a
   truthy silent counts, so a click event or null passed by mistake stays a manual refresh. */
async function refreshCryptoPrices(opts = {}){
  const silent = !!(opts && opts.silent);
  if (!DB.crypto.length){ if (!silent) showToast('No coins to refresh'); return; }
  if (!getSyncUrl()){ if (!silent) showToast('Set the Apps Script URL first', 'error'); return; }
  if (_cryptoRefreshInFlight){
    if (silent) console.warn('[auto] crypto refresh skipped, one is already running');
    else showToast('Crypto refresh already running');
    return;
  }
  _cryptoRefreshInFlight = true;
  const btn = document.getElementById('btn-refresh-crypto');
  if (btn) btn.disabled = true;
  // Step 8b: same first-load skeletons and price flash as the stock refresh.
  let skeleton = false, repainted = false;
  try {
    skeleton = _skeletonOn(true, DB.crypto.map(c => coinIdFor(c.coingeckoId || c.symbol)).filter(Boolean), DB._priceCache);
    if (skeleton) _repaintPriceSurfaces();
    const ids = Array.from(new Set(DB.crypto.map(c => coinIdFor(c.coingeckoId || c.symbol)).filter(Boolean)));
    if (!ids.length){
      if (silent) console.warn('[auto] crypto refresh skipped, no valid coin ids');
      else showToast('No valid coin ids', 'error');
      return;
    }
    const url = getSyncUrl() + (getSyncUrl().includes('?') ? '&' : '?') +
                'action=crypto&ids=' + encodeURIComponent(ids.join(',')) + '&vs=sgd,usd';
    const pxBefore = _priceSnapshot(ids);   // the cache write below overwrites the old quotes, so the flash needs them now
    const resp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
    const data = await resp.json();
    if (data.error) throw new Error(data.error);
    const stamp = data.fetchedAt || new Date().toISOString();
    let ok = 0;
    Object.entries(data.prices || {}).forEach(([id, p]) => {
      DB._priceCache[id] = {
        sgd: p.sgd, usd: p.usd, change24h: p.sgd_24h_change || p.usd_24h_change,
        fetchedAt: stamp, source: 'coingecko'
      };
      ok++;
    });
    // No saveData(): same reasoning as refreshStockPrices, _priceCache is
    // memory-only, so there is nothing to persist and nothing worth pushing.
    _pxFlashNote(_priceDiff(pxBefore, _priceSnapshot(ids)));   // the rows whose price moved flash on the repaints below
    renderCrypto();
    refreshHoldingPanel();   // an open holding panel takes the new price
    _repaintDashAfterPrices();   // and the dashboard rows, when it is the page on screen
    repainted = true;
    // Report configured coins that came back with no price too (typo'd or
    // delisted coingeckoId), not just how many succeeded, so a silent gap
    // in the ledger doesn't hide behind an all-green "N refreshed" toast.
    const missing = ids.length - ok;
    if (!silent){
      showToast('Crypto: ' + ok + ' refreshed' + (missing > 0 ? ', ' + missing + ' missing' : ''), missing > 0 ? 'error' : 'success');
    } else {
      // Silent: a full refresh says nothing. Coins with no price in the answer toast once for that set, and again only if the set changes.
      const answered = data.prices || {};
      const missingIds = ids.filter(id => !Object.prototype.hasOwnProperty.call(answered, id));
      const missingKey = missingIds.slice().sort().join(',');
      if (!missingKey) _cryptoMissingToasted = '';
      else if (missingKey !== _cryptoMissingToasted){
        _cryptoMissingToasted = missingKey;
        showToast('Crypto: ' + ok + ' refreshed, ' + missingIds.length + ' missing', 'error');
      }
    }
  } catch (err) {
    showToast('Crypto refresh failed: ' + err.message, 'error');   // a failure is told in both modes
  } finally {
    _cryptoRefreshInFlight = false;
    if (btn) btn.disabled = false;
    if (skeleton && !repainted){   // an error or an empty answer: the skeletons clear to the rows' own dashes
      try { _repaintPriceSurfaces(); } catch (err){ console.warn('[prices] repaint after a refresh without data failed:', err && err.message); }
    }
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   SOFT DELETE — Kujira convention: never hard-delete, push to trash.
   Trash UI ("Recently deleted") lives in Settings: restore, purge, empty.
   ═══════════════════════════════════════════════════════════════════════ */
const TRASH_MAX = 100; // bound the synced payload; oldest deletions drop first, bar the stock or account a trashed trade needs (_trimTrash)

/* Take a row out of its table and into the trash. No save and no trim here: sendToTrash wraps it for one delete, cleanOrphanedTrades for a batch, so a batch
   saves once. Returns the new trash entry, or null when the row is not there. */
function _moveToTrash(table, id){
  if (!DB[table]) return null;
  const idx = DB[table].findIndex(x => x.id === id);
  if (idx < 0) return null;
  const item = DB[table][idx];
  DB[table].splice(idx, 1);
  if (!DB.trash) DB.trash = [];
  const entry = { id: uid('tr'), table, ts: new Date().toISOString(), data: item };
  DB.trash.push(entry);
  return entry;
}

/* The trash entries a trashed trade still needs: the stock and cash account entries that a trade in the trash points to, by trash entry id. A trade can only be
   restored together with those (_tradeRestorePlan), so _trimTrash never drops them. */
function _trashParentIds(){
  const trash = DB.trash || [];
  const stockIds = new Set(), cashIds = new Set();
  trash.forEach(e => {
    if (!e || e.table !== 'stockTxns' || !e.data) return;
    if (e.data.stockId) stockIds.add(String(e.data.stockId));
    if (e.data.cashAccountId) cashIds.add(String(e.data.cashAccountId));
  });
  const ids = new Set();
  trash.forEach(e => {
    if (!e || !e.data) return;
    if ((e.table === 'stocks' && stockIds.has(String(e.data.id))) || (e.table === 'cash' && cashIds.has(String(e.data.id)))) ids.add(e.id);
  });
  return ids;
}

/* Keep the trash within TRASH_MAX. The oldest entries go first (array order, the order they were deleted in), but never a stock or cash account that a trade in
   the trash points to: without it the trade could never be restored, and one Remove orphaned on a big ledger used to push the stock out of the list on the spot.
   Bound: after a trim the list holds at most max(TRASH_MAX, protected parents) entries, and there are never more protected parents than the distinct stocks and
   cash accounts the trashed trades point to (at most two per trade), so the list exceeds the cap only by entries that trashed trades need. A parent whose trades
   have all left the trash is an ordinary entry again on the next trim. */
function _trimTrash(){
  const trash = DB.trash || [];
  if (trash.length <= TRASH_MAX) return;
  const parents = _trashParentIds();
  let excess = trash.length - TRASH_MAX;
  DB.trash = trash.filter(e => {
    if (excess > 0 && !parents.has(e && e.id)){ excess--; return false; }
    return true;
  });
}

function sendToTrash(table, id){
  if (!_moveToTrash(table, id)) return false;
  _trimTrash();
  return saveData();
}

/* The trash entry holding the row of this table with this id (the newest, should two carry it), or null. */
function _trashParentEntry(table, id){
  if (!id) return null;
  let best = null;
  (DB.trash || []).forEach(e => {
    if (!e || e.table !== table || !e.data || String(e.data.id) !== String(id)) return;
    if (!best || String(e.ts || '') > String(best.ts || '')) best = e;
  });
  return best;
}

/* The symbol of a trashed trade's stock: the live stock, else the stock's own trash entry, else a symbol the trade row itself carries, else "unknown stock".
   Never a bare "?": an orphaned trade whose stock was deleted used to read "Buy 10 ?". */
function _trashTradeSymbol(data){
  data = data || {};
  const live = (DB.stocks || []).find(s => s.id === data.stockId);
  if (live && live.symbol) return String(live.symbol);
  const parent = _trashParentEntry('stocks', data.stockId);
  if (parent && parent.data.symbol) return String(parent.data.symbol);
  if (data.symbol) return String(data.symbol);
  return 'unknown stock';
}

/* Human label for a trashed entry, by table. Used by the Recently deleted UI. */
const TRASH_TABLE_NAMES = { stocks:'Stock', stockTxns:'Trade', watchlist:'Watchlist', crypto:'Crypto', realestate:'Property', cash:'Cash account', cashTxns:'Cash movement', cpfHistory:'CPF entry', income:'Income', expenses:'Expense', insurance:'Policy', insuranceRiders:'Rider' };
/* The tables whose trash label carries an amount or a share count ("Buy 10 AAPL", "deposit 3200", "Gross 8000"), so Hide amounts blurs the label (Step 8b). */
const TRASH_AMOUNT_TABLES = ['stockTxns', 'cashTxns', 'cpfHistory', 'income', 'expenses'];
function trashLabel(table, data){
  data = data || {};
  const d = data.date ? (' · ' + fmtDateSG(data.date)) : '';
  switch (table){
    case 'stocks':     return (data.symbol || '?') + (data.market ? ' · ' + data.market : '');
    case 'watchlist':  return (data.symbol || '?');
    case 'crypto':     return (data.symbol || '?');
    case 'realestate': return data.name || 'property';
    case 'cash':       return (data.name || 'account') + ' · ' + (data.currency || 'SGD');
    case 'stockTxns': return (data.side === 'sell' ? 'Sell ' : 'Buy ') + (Math.abs(Number(data.shares)||0)) + ' ' + _trashTradeSymbol(data) + d;
    case 'cashTxns':   return (data.type || 'movement') + ' ' + (Number(data.amount)||0) + d;
    case 'cpfHistory': return (data.type || 'entry') + ' ' + (data.account || '') + ' ' + (Number(data.amount)||0) + d;
    case 'income':     return 'Gross ' + (Number(data.gross)||0) + d;
    case 'expenses':   return (data.category || 'expense') + ' ' + (Number(data.amount)||0) + d;
    case 'insurance':  return (data.insurer || '?') + (data.plan ? ' · ' + data.plan : (data.type ? ' · ' + data.type : ''));
    case 'insuranceRiders': return (data.name || 'rider') + ' · ' + (data.benefit || 'Other');
    default:           return table;
  }
}

/* Render the Recently deleted list (Settings). Newest first. */
function renderTrash(){
  const host = document.getElementById('trash-list');
  if (!host) return;
  const trash = (DB.trash || []).slice().sort((a,b) => String(b.ts||'').localeCompare(String(a.ts||'')));
  const meta  = document.getElementById('trash-meta');
  if (meta) meta.textContent = trash.length ? (trash.length + ' item' + (trash.length > 1 ? 's' : '')) : '';
  const emptyBtn = document.getElementById('trash-empty-btn');
  if (emptyBtn) emptyBtn.style.display = trash.length ? '' : 'none';
  if (!trash.length){
    host.innerHTML = '<div class="hint">Nothing here. Deleted entries land here so you can restore them.</div>';
    return;
  }
  // A trade's button promises what its restore does (its stock or cash account comes back with it), and a trade that cannot come back says why on the row.
  host.innerHTML = trash.map(e => {
    const plan = e.table === 'stockTxns' ? _tradeRestorePlan(e) : null;
    return `
    <div class="trash-row">
      <div class="trash-info">
        <span class="tag">${kjrEscape(TRASH_TABLE_NAMES[e.table] || e.table)}</span>
        <span class="trash-label${TRASH_AMOUNT_TABLES.indexOf(e.table) !== -1 ? ' money-chip' : ''}">${kjrEscape(trashLabel(e.table, e.data))}</span>
        <span class="hint">deleted ${kjrEscape(relTime(e.ts))}</span>${plan && plan.blocked ? '<span class="hint trash-note">' + kjrEscape(plan.blocked) + '</span>' : ''}
      </div>
      <div class="trash-actions">
        <button class="btn btn-sm" data-click="restoreFromTrash" data-a0="${kjrEscape(e.id)}">${kjrEscape(plan && plan.parents.length ? plan.action : 'Restore')}</button>
        <button class="btn btn-sm btn-danger" data-click="purgeTrashItem" data-a0="${kjrEscape(e.id)}" title="Delete permanently" aria-label="Delete permanently: ${kjrEscape(trashLabel(e.table, e.data))}">✕</button>
      </div>
    </div>`;
  }).join('');
}

/* What it takes to restore a trashed trade. Its stock, and its cash account when it is linked, must be live: a missing one that is still in the trash is a parent
   and comes back first, a missing one that is gone blocks the restore (the trade would fail the trade form's Stock or Funded from rule, and nothing can be
   invented for it). words names the rows for the button and the toast ("stock and trade"), blocked is the plain reason when it cannot happen. Computed again at
   the click, so the button's promise and the restore agree. */
function _tradeRestorePlan(entry){
  const d = (entry && entry.data) || {};
  const parents = [], gone = [], names = [];
  if (d.stockId && !(DB.stocks || []).some(s => s.id === d.stockId)){
    const p = _trashParentEntry('stocks', d.stockId);
    if (p){ parents.push(p); names.push('stock'); }
    else gone.push('its stock' + (d.symbol ? ' (' + String(d.symbol) + ')' : ''));
  }
  if (d.cashAccountId && !(DB.cash || []).some(c => c.id === d.cashAccountId)){
    const p = _trashParentEntry('cash', d.cashAccountId);
    if (p){ parents.push(p); names.push('cash account'); }
    else gone.push('its cash account');
  }
  const blocked = gone.length ? 'This trade cannot be restored: ' + gone.join(' and ') + (gone.length > 1 ? ' are' : ' is') + ' no longer in Recently deleted.' : '';
  const what = names.concat('trade');
  const words = what.length > 2 ? what.slice(0, -1).join(', ') + ' and ' + what[what.length - 1] : what.join(' and ');
  return { parents, blocked, words, action:'Restore ' + words };
}

/* The trade form's own guards, for a trade going back into the ledger (entityModalSave runs the same two): a sell beyond the shares held as of its date asks
   first, since a correcting entry is legitimate, and a funding account in another currency is refused, since the cash leg is not converted. Returns the reason
   the restore stops ('' when the person declined the question, they chose that), or null to go on. */
function _tradeRestoreGuard(item){
  if (item.side === 'sell'){
    const held = sharesHeldAsOf(item.stockId, item.date, item.id);
    const qty  = Math.abs(Number(item.shares) || 0);
    if (qty > held + OVERSOLD_EPSILON){
      const sym = ((DB.stocks || []).find(s => s.id === item.stockId) || {}).symbol || 'this stock';
      if (!confirm('This sells ' + qty + ' shares of ' + sym + ' but only ' + (held > 0 ? held : 0) + ' were held as of ' + fmtDateSG(item.date) + '.\n\nRestore anyway?')) return '';
    }
  }
  if (item.cashAccountId){
    const mismatch = linkedTradeCurrencyMismatch(item);
    if (mismatch) return 'Cannot restore this trade: it is in ' + mismatch.stockCcy + ' but ' + mismatch.accountName + ' holds ' + mismatch.accountCcy + '. It remains in Recently deleted.';
  }
  return null;
}

/* What makes two Stocks rows the same holding: the ticker (trimmed and upper case, as a saved row has it) and the market, SGX or else US as yahooSymbol reads it. */
function _holdingKey(s){
  const sym = String(s && s.symbol != null ? s.symbol : '').trim().toUpperCase();
  return sym + '|' + (s && s.market === 'SGX' ? 'SGX' : 'US');
}

/* A stock going back into Stocks while a live holding of the same symbol and market is there makes a second holding of it, and the shares, cost and P&L split across two rows. So the
   restore asks first, whether the stock comes back alone or as the parent of a trade. Like _tradeRestoreGuard it returns '' when the person declined (they chose that, so no error
   toast) or null to go on. It runs inside _prepareTrashRestore, before pushUndo and before anything is placed, so a refusal costs no undo step and no save. */
function _duplicateHoldingGuard(item){
  const key = _holdingKey(item);
  if (!(DB.stocks || []).some(s => _holdingKey(s) === key)) return null;
  const sym = String(item.symbol), market = item.market === 'SGX' ? 'SGX' : 'US';
  return confirm('You already hold ' + sym + ' (' + market + ') in Stocks.\n\nRestoring this one will create a second holding of ' + sym + '.\n\nRestore anyway?') ? null : '';
}

/* A restored row goes into its table and its trash entry comes out. */
function _placeRestoredRow(table, item, trashId){
  (DB[table] = DB[table] || []).push(item);
  const i = (DB.trash || []).findIndex(e => e.id === trashId);
  if (i >= 0) DB.trash.splice(i, 1);
}

/* Rows placed with a way to put it all back: _prepareTrashRestore stages a restore to check it against the live rules and then reverts, restoreFromTrash places
   the checked rows for real. The row objects are shared, only the arrays are copied. */
function _trashStage(){
  const before = { trash:(DB.trash || []).slice() };
  return {
    add(table, item, trashId){
      if (!before[table]) before[table] = (DB[table] || []).slice();
      _placeRestoredRow(table, item, trashId);
    },
    revert(){ Object.keys(before).forEach(t => { DB[t] = before[t]; }); }
  };
}

/* Check a restore of these trash entries, parents first, and keep nothing: each row goes through normaliseEntityRow with the rows before it in place (a trade's
   Stock and Funded from only accept live rows), a stock meets the second-holding question (_duplicateHoldingGuard), a trade meets the trade form's guards
   (_tradeRestoreGuard), and the staging is reverted. Returns the rows to place, or the first problem. A row keeps its id unless a live row already has it, so a restored
   trade still points at its restored stock and account (a parent is only here because no live row has its id). No save and no undo step happen here, so a refusal
   costs nothing, as in entityModalSave. */
function _prepareTrashRestore(entries){
  const stage = _trashStage();
  const rows = [];
  let error = null;
  for (const e of entries){
    const n = normaliseEntityRow(e.table, e.data);
    if (!n.ok){
      const noun = Object.prototype.hasOwnProperty.call(DELETED_NOUNS, e.table) ? DELETED_NOUNS[e.table] : 'entry';
      error = 'Cannot restore this ' + noun + ': ' + n.error + '. It remains in Recently deleted.'; break;
    }
    const item = n.item;
    if ((DB[e.table] || []).some(x => x.id === item.id)) item.id = uid(e.table);
    if (e.table === 'stocks'){ const stop = _duplicateHoldingGuard(item); if (stop !== null){ error = stop; break; } }
    if (e.table === 'stockTxns'){ const stop = _tradeRestoreGuard(item); if (stop !== null){ error = stop; break; } }
    stage.add(e.table, item, e.id);
    rows.push({ table:e.table, item, trashId:e.id });
  }
  stage.revert();
  return error === null ? { ok:true, rows } : { ok:false, error };
}

/* Put a trashed entry back into its table, so its contribution to every derived total (balances, P&L) returns. A trade whose stock or cash account is also in
   the trash brings it back first, in the one step (_tradeRestorePlan, _prepareTrashRestore): one undo snapshot, one save, and nothing changes unless every row
   passes. Ids are kept, regenerated only when a live row already has one. Only the trade clicked comes back, its sibling trades stay listed (each now one click
   from restored, with the stock live) and the toast says how many there are. */
async function restoreFromTrash(trashId){
  const entry = (DB.trash || []).find(e => e.id === trashId);
  if (!entry) return false;
  if (!ENTITY_SCHEMAS[entry.table]){
    showToast('Cannot restore this entry because its type is not supported', 'error'); return false;
  }
  const plan = entry.table === 'stockTxns' ? _tradeRestorePlan(entry) : { parents:[], blocked:'', words:'' };
  if (plan.blocked){ showToast(plan.blocked, 'error'); return false; }
  const prepared = _prepareTrashRestore(plan.parents.concat([entry]));
  if (!prepared.ok){
    if (prepared.error) showToast(prepared.error, 'error');
    return false;
  }
  pushUndo();
  const now = new Date().toISOString();
  prepared.rows.forEach(r => { r.item.updatedAt = now; _placeRestoredRow(r.table, r.item, r.trashId); });
  const saved = await Promise.resolve(saveData());
  renderAll();
  renderTrash();
  if (!saved) return false;
  let note = '';
  const stock = prepared.rows.find(r => r.table === 'stocks');
  if (stock){
    const left = (DB.trash || []).filter(e => e && e.table === 'stockTxns' && e.data && e.data.stockId === stock.item.id).length;
    if (left) note = '. ' + left + ' more trade' + (left > 1 ? 's' : '') + ' of ' + (stock.item.symbol || 'this stock') + (left > 1 ? ' are' : ' is') + ' still in Recently deleted';
  }
  showToast(plan.parents.length ? 'Restored ' + plan.words + note : 'Restored', 'success');
  return true;
}

/* Permanently remove one trashed entry. */
async function purgeTrashItem(trashId){
  const trash = DB.trash || [];
  const idx = trash.findIndex(e => e.id === trashId);
  if (idx < 0) return;
  if (!confirm('Permanently delete this entry? This cannot be undone.')) return;
  pushUndo();
  trash.splice(idx, 1);
  const saved = await Promise.resolve(saveData());
  renderTrash();
  if (saved) showToast('Deleted permanently', 'success');
}

/* Empty the whole Recently deleted list. */
async function emptyTrash(){
  const n = (DB.trash || []).length;
  if (!n) return;
  if (!confirm('Permanently delete all ' + n + ' item' + (n > 1 ? 's' : '') + ' in Recently deleted? This cannot be undone.')) return;
  pushUndo();
  DB.trash = [];
  const saved = await Promise.resolve(saveData());
  renderTrash();
  if (saved) showToast('Recently deleted emptied', 'success');
}

/* ═══════════════════════════════════════════════════════════════════════
   ENTITY MODAL — shared CRUD form for the four holdings tables
   ═══════════════════════════════════════════════════════════════════════ */
let _modalState  = null; // { table, item, isNew }
let _entitySaveInFlight = false;
let _entityDeleteInFlight = false;

// Each overlay keeps its own opener and key handler. This deliberately does
// not introduce a modal stack: an inner modal restores focus to the control
// that opened it, while its outer overlay remains responsible for its own
// lifecycle.
const _modalFocusStates = new WeakMap();

function _modalFocusable(overlay){
  if (!overlay) return [];
  const selector = [
    'a[href]', 'area[href]', 'button', 'input:not([type="hidden"])',
    'select', 'textarea', '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])'
  ].join(',');
  return Array.from(overlay.querySelectorAll(selector)).filter(el => {
    if (el.matches(':disabled') || el.hidden || el.closest('[aria-hidden="true"]')) return false;
    if (!el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
}

function _modalFocusVisible(el){
  if (!el || !el.isConnected || !el.getClientRects().length) return false;
  const style = getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function _modalFocusElement(el){
  if (!el || typeof el.focus !== 'function') return;
  try { el.focus({ preventScroll:true }); }
  catch (_) { try { el.focus(); } catch (_) {} }
}

/* The control a dialog returns focus to. Callers pass the control that was clicked or pressed, because Safari and Firefox on macOS do not focus a
   button on a mouse click, so document.activeElement is the page body there. activeElement is only the fallback when no usable opener is given
   (a keyboard shortcut, the boot wizard, or a flow that has just put focus back on its own opener). Same rule as Forex v0.17. */
function _dialogOpener(opener){
  if (opener && opener.nodeType === 1 && opener !== document.body && opener !== document.documentElement && opener.isConnected !== false) return opener;
  return document.activeElement;
}

function openModalFocus(overlay, closeOnEscape, opener){
  if (!overlay) return;
  const previous = _modalFocusStates.get(overlay);
  if (previous && previous.trap) overlay.removeEventListener('keydown', previous.trap);
  // A second open of a dialog that is still open keeps the first opener.
  const state = {
    opener: previous && previous.opener ? previous.opener : _dialogOpener(opener),
    trap: null
  };
  state.trap = function(e){
    if (e.key === 'Escape' && typeof closeOnEscape === 'function'){
      e.preventDefault();
      e.stopPropagation();
      closeOnEscape();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = _modalFocusable(overlay);
    if (!focusable.length){
      e.preventDefault();
      _modalFocusElement(overlay);
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey){
      if (active === first || !overlay.contains(active)){
        e.preventDefault();
        _modalFocusElement(last);
      }
    } else if (active === last || !overlay.contains(active)){
      e.preventDefault();
      _modalFocusElement(first);
    }
  };
  _modalFocusStates.set(overlay, state);
  overlay.addEventListener('keydown', state.trap);
  requestAnimationFrame(() => {
    if (_modalFocusStates.get(overlay) !== state || !overlay.classList.contains('open')) return;
    const first = _modalFocusable(overlay)[0];
    _modalFocusElement(first || overlay);
  });
}

/* Focus goes back to the opener when it is still in the document and shown. */
function closeModalFocus(overlay){
  if (!overlay) return;
  const state = _modalFocusStates.get(overlay);
  if (!state) return;
  overlay.removeEventListener('keydown', state.trap);
  _modalFocusStates.delete(overlay);
  if (_modalFocusVisible(state.opener)) _modalFocusElement(state.opener);
}

/* GICS 11 sectors + two app-level labels. Values feed sectorClass() in
   kjr-core.js, which buckets them cyclical / defensive / sensitive for the
   allocation view. Keep the strings in sync with SECTOR_CLASS there. */
const GICS_SECTOR_OPTIONS = [
  ['', '— Untagged —'],
  ['Communication Services','Communication Services'],
  ['Consumer Discretionary','Consumer Discretionary'],
  ['Consumer Staples','Consumer Staples'],
  ['Energy','Energy'],
  ['Financials','Financials'],
  ['Healthcare','Healthcare'],
  ['Industrials','Industrials'],
  ['Information Technology','Information Technology'],
  ['Materials','Materials'],
  ['Real Estate','Real Estate'],
  ['Utilities','Utilities'],
  ['ETF / Fund','ETF / Fund'],
  ['Other','Other']
];

// Yahoo assetProfile uses Morningstar-style names; map to the app's GICS values.
const YAHOO_SECTOR_TO_GICS = {
  'Technology':             'Information Technology',
  'Financial Services':     'Financials',
  'Consumer Cyclical':      'Consumer Discretionary',
  'Consumer Defensive':     'Consumer Staples',
  'Basic Materials':        'Materials',
  'Communication Services': 'Communication Services',
  'Energy':                 'Energy',
  'Healthcare':             'Healthcare',
  'Industrials':            'Industrials',
  'Real Estate':            'Real Estate',
  'Utilities':              'Utilities'
};

/* SG insurers datalist for the Insurance tab's insurer field (ported verbatim
   from the standalone Insurance Module prototype). */
const SG_INSURERS=['AIA','Prudential','Great Eastern','Income','Singlife','Manulife','HSBC Life','Tokio Marine','China Taiping','Etiqa','FWD','Raffles Health Insurance','MSIG','AIG','Allianz','Chubb','Sompo','Liberty','QBE'];
const ENTITY_SCHEMAS = {
  stocks: {
    title: 'stock holding',
    fields: [
      { key:'symbol',  label:'Symbol',  type:'text',   required:true, placeholder:'AAPL or D05', hint:'Yahoo ticker. For SGX, omit the .SI (we add it).' },
      { key:'market',  label:'Market',  type:'select', required:true, options:[['SGX','SGX (Singapore)'],['US','US (NYSE/NASDAQ)']], default:'US' },
      { key:'sector',  label:'Sector',  type:'select', options:GICS_SECTOR_OPTIONS, default:'', hint:'Optional. Drives the sector allocation view and the cyclical/defensive split.' },
      { key:'shares',  label:'Shares',  type:'number', required:true, step:'0.0001', min:'0', placeholder:'100', hint:'Your current holding. If you log trades below, this is treated as the opening position and trades adjust it.' },
      { key:'avgCost', label:'Avg cost per share', type:'number', required:true, step:'0.0001', min:'0', placeholder:'150.00' },
      { key:'currency', label:'Cost currency', type:'select', options:[['USD','USD'],['SGD','SGD']], default:'USD', hint:'Currency the avg cost is stated in. Defaults match the market.' },
      { key:'divPerShare', label:'Annual dividend / share', type:'number', step:'0.0001', min:'0', placeholder:'0.00', hint:'Optional, in the cost currency. Drives projected dividend income and yield on cost. Leave blank for non-payers.' },
      { key:'divExDate',  label:'Ex-dividend date', type:'date', hint:'Next ex-dividend date. Drives the upcoming payments list (next 90 days).' },
      { key:'divPayDate', label:'Pay date', type:'date', hint:'Expected payment date (optional).' },
      { key:'notes',   label:'Notes', type:'textarea' }
    ],
    defaults: { market:'US', currency:'USD' },
    afterRead: (item) => {
      // Coerce currency when market changes if user hasn't set one
      if (!item.currency) item.currency = item.market === 'SGX' ? 'SGD' : 'USD';
      item.symbol = (item.symbol || '').trim().toUpperCase();
      // Dividends cannot be negative; clamp bad input to "no dividend".
      if (item.divPerShare != null && Number(item.divPerShare) < 0) item.divPerShare = null;
    }
  },
  stockTxns: {
    title: 'trade',
    fields: [
      { key:'stockId', label:'Stock', type:'select', required:true,
        optionsFn: () => (DB.stocks || []).map(s => [s.id, (s.symbol || '?') + ' · ' + (s.market || '')]),
        hint:'Add the stock under positions first.' },
      { key:'date',    label:'Trade date', type:'date', required:true },
      { key:'side',    label:'Side', type:'select', required:true, options:[['buy','Buy'],['sell','Sell']], default:'buy' },
      { key:'shares',  label:'Shares', type:'number', required:true, step:'0.0001', placeholder:'10' },
      { key:'price',   label:'Price per share', type:'number', required:true, step:'0.0001', min:'0', placeholder:'150.00', hint:'In the stock\'s own currency.' },
      { key:'fees',    label:'Fees / commission', type:'number', step:'0.01', min:'0', placeholder:'0.00' },
      { key:'cashAccountId', label:'Funded from (cash account)', type:'select',
        optionsFn: () => [['', '— Not linked —']].concat((DB.cash || []).map(c => [c.id, (c.name || '?') + ' · ' + (c.currency || 'SGD')])),
        hint:'Buys debit this account, sells credit it. Use a same-currency account.' },
      { key:'notes',   label:'Notes', type:'textarea' }
    ],
    defaults: { date: _isoDateSG(new Date()), side:'buy', fees:0, cashAccountId:'' }
  },
  watchlist: {
    title: 'watchlist ticker',
    fields: [
      { key:'symbol', label:'Symbol', type:'text', required:true, placeholder:'NVDA or U11', hint:'Yahoo ticker. For SGX, omit the .SI (we add it).' },
      { key:'market', label:'Market', type:'select', required:true, options:[['SGX','SGX (Singapore)'],['US','US (NYSE/NASDAQ)']], default:'US' },
      { key:'sector', label:'Sector', type:'select', options:GICS_SECTOR_OPTIONS, default:'' },
      { key:'targetPrice', label:'Target buy price', type:'number', step:'0.0001', min:'0', placeholder:'0.00', hint:'Optional, in the ticker\'s own trading currency. The row flags when price reaches it.' },
      { key:'notes',  label:'Notes', type:'textarea' }
    ],
    defaults: { market:'US' },
    afterRead: (item) => {
      item.symbol = (item.symbol || '').trim().toUpperCase();
      if (item.targetPrice != null && Number(item.targetPrice) <= 0) item.targetPrice = null;
    }
  },
  crypto: {
    title: 'crypto holding',
    fields: [
      { key:'symbol',       label:'Symbol', type:'text', required:true, placeholder:'BTC', hint:'Common ticker. Mapped to CoinGecko id automatically for known coins.' },
      { key:'coingeckoId',  label:'CoinGecko ID (override)', type:'text', placeholder:'bitcoin', hint:'Leave blank if symbol is in the common list.' },
      { key:'amount',       label:'Amount', type:'number', required:true, step:'0.00000001', min:'0', placeholder:'0.5' },
      { key:'avgCost',      label:'Avg cost per coin', type:'number', step:'0.0001', min:'0', placeholder:'45000' },
      { key:'currency',     label:'Cost currency', type:'select', options:[['USD','USD'],['SGD','SGD']], default:'USD' },
      { key:'notes',        label:'Notes', type:'textarea' }
    ],
    defaults: { currency:'USD' },
    afterRead: (item) => {
      item.symbol = (item.symbol || '').trim().toUpperCase();
      if (item.coingeckoId) item.coingeckoId = item.coingeckoId.trim().toLowerCase();
    }
  },
  realestate: {
    title: 'property',
    fields: [
      { key:'name',     label:'Name / address', type:'text', required:true, placeholder:'HDB, Punggol' },
      { key:'value',    label:'Current value (SGD)', type:'number', required:true, step:'1', min:'0', placeholder:'500000' },
      { key:'notes',    label:'Notes', type:'textarea' }
    ],
    defaults: {},
    afterRead: (item) => { item.currency = 'SGD'; item.updatedAt = new Date().toISOString(); }
  },
  cash: {
    title: 'cash account',
    fields: [
      { key:'name',     label:'Account name', type:'text', required:true, placeholder:'DBS Multiplier' },
      { key:'account',  label:'Account type', type:'select', options:[['Savings','Savings'],['Current','Current'],['FD','Fixed deposit'],['MMF','Money market'],['Brokerage','Brokerage cash'],['Foreign','Foreign currency'],['Other','Other']], default:'Savings' },
      { key:'amount',   label:'Balance', type:'number', step:'0.01', min:'0', placeholder:'10000', hint:'The balance as of the date on the right. Cash movements dated after it (e.g. auto salary) accrue on top. For Brokerage accounts leave blank — it is calculated from movements + linked trades below.' },
      { key:'asOf',     label:'Balance as of', type:'date', hint:'Movements dated after this accrue on top; anything on/before is assumed already inside the balance. Defaults to today.' },
      { key:'currency', label:'Currency', type:'select', options:[['SGD','SGD'],['USD','USD'],['EUR','EUR'],['GBP','GBP'],['HKD','HKD'],['JPY','JPY'],['AUD','AUD'],['MYR','MYR'],['Other','Other']], default:'SGD' },
      { key:'apy',      label:'Interest rate % p.a. (APY)', type:'number', step:'0.01', min:'0', placeholder:'0.00', hint:'Annual yield. Shown as projected monthly / annual interest. Leave blank for non-interest-bearing accounts.' },
      { key:'notes',    label:'Notes', type:'textarea' }
    ],
    defaults: { account:'Savings', currency:'SGD' }
  },
  cashTxns: {
    title: 'cash movement',
    fields: [
      { key:'type',   label:'Type', type:'select', required:true,
        options:[['deposit','Deposit'],['withdrawal','Withdrawal'],['transfer','Transfer between accounts'],['dividend','Dividend'],['interest','Interest'],['fee','Fee'],['adjustment','Adjustment (+/-)']], default:'deposit',
        hint:'Deposit/dividend/interest add; withdrawal/fee subtract; transfer moves between two accounts; adjustment uses the sign you enter.' },
      { key:'cashAccountId', label:'Account (or "to" for a transfer)', type:'select', required:true,
        optionsFn: () => (DB.cash || []).map(c => [c.id, (c.name || '?') + ' · ' + (c.currency || 'SGD')]),
        hint:'For a transfer, this is the destination account.' },
      { key:'fromAccountId', label:'From account (transfers only)', type:'select',
        optionsFn: () => [['', '— n/a —']].concat((DB.cash || []).map(c => [c.id, (c.name || '?') + ' · ' + (c.currency || 'SGD')])),
        hint:'Source account. Leave as n/a unless this is a transfer.' },
      { key:'date',   label:'Date', type:'date', required:true },
      { key:'amount', label:'Amount', type:'number', required:true, step:'0.01', min:'0', placeholder:'1000.00', hint:'Amount leaving the source, in its currency.' },
      { key:'amountIn', label:'Amount received (cross-currency transfers)', type:'number', step:'0.01', min:'0', placeholder:'auto',
        hint:'Only for transfers where the two accounts use different currencies. Leave blank if same currency.' },
      { key:'notes',  label:'Notes', type:'textarea' }
    ],
    defaults: { date: _isoDateSG(new Date()), type:'deposit', fromAccountId:'' }
  },
  cpfHistory: {
    title: 'CPF entry',
    fields: [
      { key:'date',     label:'Date',    type:'date',   required:true },
      { key:'type',     label:'Type',    type:'select', required:true,
        options:[['contribution','Contribution'],['interest','Interest credit'],['transfer','Transfer'],['withdrawal','Withdrawal'],['adjustment','Adjustment']], default:'contribution',
        hint:'Use negative amount for outflows (withdrawals or transfer-out).' },
      { key:'account',  label:'Account', type:'select', required:true,
        options:[['OA','OA'],['SA','SA'],['MA','MA'],['RA','RA']], default:'OA' },
      { key:'amount',   label:'Amount (SGD)', type:'number', required:true, step:'0.01', placeholder:'850.00',
        hint:'Enter a positive number. Withdrawals are stored as outflows automatically. Adjustments and transfers keep the sign you enter.' },
      { key:'source',   label:'Source / reference', type:'text', placeholder:'March salary, year-end interest, etc.' },
      { key:'notes',    label:'Notes', type:'textarea' }
    ],
    defaults: { type:'contribution', account:'OA', date: _isoDateSG(new Date()) },
    afterRead: (item) => {
      // Normalise sign by type so storage is uniformly signed: withdrawals are
      // always outflows, contributions/interest are always inflows. Transfers
      // and adjustments keep whatever sign the user entered (either direction).
      if (item.amount != null && item.amount !== ''){
        const amt = Number(item.amount);
        if (isFinite(amt)){
          if (item.type === 'withdrawal') item.amount = -Math.abs(amt);
          else if (item.type === 'contribution' || item.type === 'interest') item.amount = Math.abs(amt);
        }
      }
    }
  },
  income: {
    title: 'income entry',
    fields: [
      { key:'date',         label:'Pay date',    type:'date',   required:true },
      { key:'gross',        label:'Gross (SGD)', type:'number', required:true, step:'0.01', placeholder:'8000.00',
        hint:'Total before deductions.' },
      { key:'net',          label:'Take-home (SGD)', type:'number', step:'0.01', placeholder:'6500.00',
        hint:'Cash that hit your bank. Leave blank to default to gross minus employee CPF.' },
      { key:'employerCPF',  label:'Employer CPF', type:'number', step:'0.01', placeholder:'1360.00' },
      { key:'employeeCPF',  label:'Employee CPF', type:'number', step:'0.01', placeholder:'1600.00' },
      { key:'source',       label:'Source / employer', type:'text', placeholder:'ACME Corp' },
      { key:'notes',        label:'Notes', type:'textarea' }
    ],
    defaults: { date: _isoDateSG(new Date()) }
  },
  expenses: {
    title: 'expense',
    fields: [
      { key:'date',        label:'Date',        type:'date',   required:true },
      { key:'amount',      label:'Amount',      type:'number', required:true, step:'0.01', min:'0', placeholder:'45.50' },
      { key:'currency',    label:'Currency',    type:'select', options:[['SGD','SGD'],['USD','USD'],['EUR','EUR'],['GBP','GBP'],['HKD','HKD'],['JPY','JPY'],['AUD','AUD'],['MYR','MYR']], default:'SGD' },
      { key:'category',    label:'Category',    type:'select', required:true,
        optionsFn: () => (DB.categories && DB.categories.expense || []).map(c => [c, c]),
        default: 'Other' },
      { key:'subcategory', label:'Sub-category', type:'text',  placeholder:'Optional, e.g. groceries' },
      { key:'merchant',    label:'Merchant',     type:'text',  placeholder:'NTUC FairPrice' },
      { key:'notes',       label:'Notes',        type:'textarea' }
    ],
    defaults: { date: _isoDateSG(new Date()), currency:'SGD', category:'Other' }
  },
  insurance:{
    title:'policy',
    fields:[
      { key:'insurer', label:'Insurer', type:'text', required:true, datalist:SG_INSURERS, placeholder:'AIA' },
      { key:'plan', label:'Plan name', type:'text', placeholder:'Living Care' },
      { key:'policyNo', label:'Policy number', type:'text' },
      { key:'type', label:'Type', type:'select', required:true, default:'Term Life',
        options:[['Term Life','Term Life'],['Whole Life','Whole Life'],['Endowment','Endowment'],['ILP','Investment-Linked'],['Critical Illness','Critical Illness'],['Hospitalisation','Hospitalisation (IP)'],['Personal Accident','Personal Accident'],['Disability Income','Disability Income'],['Long-term Care','CareShield / ElderShield'],['Mortgage','Mortgage (HPS / MRTA)'],['Car','Car'],['Home','Home / Fire'],['Travel','Travel'],['Other','Other']] },
      { key:'insured', label:'Life insured', type:'text', required:true, placeholder:'Self', default:'Self' },
      { key:'status', label:'Status', type:'select', default:'Active',
        options:[['Active','Active'],['Paid-up','Paid-up'],['Lapsed','Lapsed'],['Matured','Matured'],['Surrendered','Surrendered'],['Pending','Pending']] },
      { key:'coverDeath', label:'Death cover (SGD)', type:'number', step:'1', placeholder:'500000' },
      { key:'coverTPD', label:'TPD cover (SGD)', type:'number', step:'1' },
      { key:'coverCI', label:'Critical illness cover (SGD)', type:'number', step:'1' },
      { key:'coverHosp', label:'Hospital ward', type:'select', default:'',
        options:[['','n/a'],['B1','Public B1'],['A','Public A'],['Private','Private'],['As-charged','As-charged']] },
      { key:'coverIncomeMonthly', label:'Disability income (monthly benefit, SGD)', type:'number', step:'1' },
      { key:'coverLTCMonthly', label:'Long-term care (monthly payout, SGD)', type:'number', step:'1' },
      { key:'premium', label:'Premium (per payment)', type:'number', step:'0.01', placeholder:'1200' },
      { key:'premiumFreq', label:'Frequency', type:'select', default:'Annual',
        options:[['Monthly','Monthly'],['Quarterly','Quarterly'],['Semi-annual','Semi-annual'],['Annual','Annual'],['Single','Single premium']] },
      { key:'premiumMode', label:'Paid from', type:'select', default:'Cash',
        options:[['Cash','Cash / GIRO'],['Card','Credit card'],['MediSave','MediSave'],['CPF','CPF (DPS)'],['Other','Other']],
        hint:'MediSave / CPF premiums are excluded from your cash premium outlay.' },
      { key:'premiumDue', label:'Next premium / renewal date', type:'date' },
      { key:'cashValue', label:'Current cash / surrender value (SGD)', type:'number', step:'0.01', hint:'Counts toward net worth. Leave blank for term and health policies.' },
      { key:'maturityValue', label:'Projected maturity value (SGD)', type:'number', step:'1' },
      { key:'beneficiary', label:'Nominee(s)', type:'text' },
      { key:'docUrl', label:'Policy document link', type:'text', placeholder:'https://...' },
      { key:'notes', label:'Notes', type:'textarea' }
    ],
    defaults:{ type:'Term Life', status:'Active', insured:'Self', premiumFreq:'Annual', premiumMode:'Cash' },
    afterRead:(item)=>{ item.currency='SGD'; item.updatedAt=new Date().toISOString(); }
  },
  insuranceRiders:{
    title:'rider',
    fields:[
      { key:'policyId', label:'Policy', type:'select', required:true,
        optionsFn: () => (DB.insurance || []).map(p => [p.id, (p.insurer || '?') + ' · ' + (p.plan || p.type || '')]),
        hint:'Add the base policy under Policies first.' },
      { key:'name', label:'Rider name', type:'text', required:true, placeholder:'Early CI Accelerator' },
      { key:'benefit', label:'Benefit type', type:'select', default:'Other',
        options:[['Death','Death'],['TPD','TPD'],['CI','CI'],['Early CI','Early CI'],['Hospitalisation','Hospitalisation'],['Accident','Accident'],['Waiver','Waiver'],['Other','Other']] },
      { key:'cover', label:'Cover (SGD)', type:'number', step:'1', min:'0', placeholder:'50000' },
      { key:'notes', label:'Notes', type:'textarea' }
    ],
    defaults:{ benefit:'Other' },
    afterRead:(item)=>{ item.updatedAt=new Date().toISOString(); }
  }
};

/* Normalise one externally sourced entity through the same field contract as
   the edit modal. Used by trash restore so nested backup/cloud data cannot
   bypass numeric, date, select, text and ticker validation. */
function normaliseEntityRow(table, source){
  const schema = ENTITY_SCHEMAS[table];
  if (!schema || !source || typeof source !== 'object' || Array.isArray(source)) {
    return { ok:false, error:'malformed row data' };
  }
  const item = _copySafeOwnObject(source);
  if (!item) return { ok:false, error:'malformed row data' };
  for (const f of schema.fields){
    const raw = item[f.key];
    if (f.type === 'number') {
      if (raw === '' || raw == null) item[f.key] = null;
      else {
        if (typeof raw !== 'number' && typeof raw !== 'string') return { ok:false, error:f.label + ' is invalid' };
        const n = Number(raw);
        const min = f.min != null ? Number(f.min) : null;
        const max = f.max != null ? Number(f.max) : null;
        if (!isFinite(n) || (min != null && n < min) || (max != null && n > max)) {
          return { ok:false, error:f.label + ' is invalid' };
        }
        item[f.key] = n;
      }
    } else if (f.type === 'select') {
      if (raw !== '' && raw != null && typeof raw !== 'string' && typeof raw !== 'number') {
        return { ok:false, error:f.label + ' is invalid' };
      }
      let options;
      try { options = f.optionsFn ? (f.optionsFn() || []) : (f.options || []); }
      catch (_) { return { ok:false, error:f.label + ' could not be validated' }; }
      const allowed = options.map(o => String(Array.isArray(o) ? o[0] : o));
      if (raw === '' || raw == null) item[f.key] = f.default || '';
      else if (allowed.includes(String(raw))) item[f.key] = String(raw);
      else return { ok:false, error:f.label + ' is invalid' };
    } else if (f.type === 'date') {
      if (raw === '' || raw == null) item[f.key] = '';
      else if (typeof raw === 'string' && kjrValidDate(raw)) item[f.key] = raw;
      else return { ok:false, error:f.label + ' is invalid' };
    } else if (f.type === 'textarea') {
      if (raw != null && typeof raw !== 'string' && typeof raw !== 'number') return { ok:false, error:f.label + ' is invalid' };
      item[f.key] = kjrSafeString(raw == null ? '' : String(raw).trim(), 5000);
    } else {
      if (raw != null && typeof raw !== 'string' && typeof raw !== 'number') return { ok:false, error:f.label + ' is invalid' };
      item[f.key] = kjrSafeString(raw == null ? '' : String(raw).trim(), 120);
    }
  }
  if (schema.afterRead) schema.afterRead(item);
  for (const f of schema.fields){
    if (!f.required) continue;
    const value = item[f.key];
    if (value == null || value === '' || (f.type === 'number' && !isFinite(value))) {
      return { ok:false, error:'required field ' + f.label + ' is missing' };
    }
  }
  if ((table === 'stocks' || table === 'watchlist' || table === 'crypto') && !_isValidTicker(item.symbol)) {
    return { ok:false, error:'Symbol is invalid' };
  }
  if (!kjrSafeId(item.id)) item.id = uid(table);
  return { ok:true, item };
}

/* defaultsOverride: optional extra defaults merged on top of schema.defaults
   for a NEW entity only (never touches an edit of an existing row). Used by
   the "＋ Add rider" action under an expanded policy to preselect that policy
   in the Policy dropdown, so a chevron-expanded row doesn't make the user
   re-find it in a select. */
function openEntityModal(table, existingId, defaultsOverride, opener){
  const schema = ENTITY_SCHEMAS[table];
  if (!schema) return;
  const list = DB[table] || [];
  // Row-vanished guard: existingId was passed (an Edit click) but the row is
  // no longer in DB[table] (deleted concurrently, e.g. another tab/device).
  // Silently falling through to the "Add new" branch below would reopen the
  // modal as a blank form with a fresh id under an "Edit"-triggered click,
  // confusing the user and risking an accidental duplicate if they fill it
  // in without realising this is not the row they clicked. Refuse instead
  // and say why.
  if (existingId && !list.find(x => x.id === existingId)){
    showToast('That entry no longer exists, it may have been deleted elsewhere', 'error');
    return;
  }
  const existing = existingId ? list.find(x => x.id === existingId) : null;
  const item = existing ? Object.assign({}, existing) : Object.assign({ id: uid(table) }, schema.defaults, defaultsOverride || {});
  _modalState = { table, item, isNew: !existing };

  document.getElementById('em-title').textContent = (existing ? 'Edit ' : 'Add ') + schema.title;
  const body = document.getElementById('em-body');
  body.innerHTML = '<div class="form-row">' + schema.fields.map(f => renderField(f, item[f.key])).join('') + '</div>';

  // Cash movements: the source-account and cross-currency "amount received"
  // fields only make sense for a transfer. For a plain deposit/withdrawal they
  // are noise, so hide them (and simplify the account label) unless the type is
  // Transfer. Re-runs on every type change.
  if (table === 'cashTxns'){
    const typeSel   = body.querySelector('[data-fkey="type"]');
    const acctGrp   = body.querySelector('[data-fkey="cashAccountId"]');
    const fromEl    = body.querySelector('[data-fkey="fromAccountId"]');
    const amtInEl   = body.querySelector('[data-fkey="amountIn"]');
    const fromGrp   = fromEl  ? fromEl.closest('.form-group')  : null;
    const amtInGrp  = amtInEl ? amtInEl.closest('.form-group') : null;
    const acctLabel = acctGrp ? acctGrp.closest('.form-group').querySelector('.lbl') : null;
    const acctHint  = acctGrp ? acctGrp.closest('.form-group').querySelector('.hint') : null;
    const syncCashFields = () => {
      const isTransfer = typeSel && typeSel.value === 'transfer';
      if (fromGrp)   fromGrp.style.display  = isTransfer ? '' : 'none';
      if (amtInGrp)  amtInGrp.style.display = isTransfer ? '' : 'none';
      if (acctLabel) acctLabel.textContent = (isTransfer ? 'To account' : 'Account') + ' *';
      if (acctHint)  acctHint.style.display = isTransfer ? '' : 'none';
      // Drop any stale transfer-only values so a deposit never saves a source.
      if (!isTransfer){ if (fromEl) fromEl.value = ''; if (amtInEl) amtInEl.value = ''; }
    };
    if (typeSel) typeSel.addEventListener('change', syncCashFields);
    syncCashFields();
  }

  // Cash accounts: default the "Balance as of" anchor to today so a freshly
  // typed balance means "as of now" and only later movements accrue. Brokerage
  // balances are fully derived from trades, so the anchor is meaningless there —
  // hide and clear it when the type is Brokerage.
  if (table === 'cash'){
    const acctTypeSel = body.querySelector('[data-fkey="account"]');
    const asOfEl      = body.querySelector('[data-fkey="asOf"]');
    const asOfGrp     = asOfEl ? asOfEl.closest('.form-group') : null;
    if (asOfEl && !asOfEl.value) asOfEl.value = _isoDateSG(new Date());
    const syncAcctFields = () => {
      const isBrokerage = acctTypeSel && acctTypeSel.value === 'Brokerage';
      if (asOfGrp) asOfGrp.style.display = isBrokerage ? 'none' : '';
      if (isBrokerage && asOfEl) asOfEl.value = '';
    };
    if (acctTypeSel) acctTypeSel.addEventListener('change', syncAcctFields);
    syncAcctFields();
  }

  // Wire up market → currency coercion for stocks (nice UX)
  if (table === 'stocks'){
    const marketSel = body.querySelector('[data-fkey="market"]');
    const currSel   = body.querySelector('[data-fkey="currency"]');
    if (marketSel && currSel){
      marketSel.addEventListener('change', () => {
        currSel.value = marketSel.value === 'SGX' ? 'SGD' : 'USD';
      });
    }
  }

  // Sector auto-fill: on symbol blur, fetch Yahoo assetProfile and fill sector
  // if sync is configured and sector is not yet set.
  if ((table === 'stocks' || table === 'watchlist') && getSyncUrl()){
    const symbolInput = body.querySelector('[data-fkey="symbol"]');
    const sectorSel   = body.querySelector('[data-fkey="sector"]');
    if (symbolInput && sectorSel){
      symbolInput.addEventListener('blur', async () => {
        const sym = symbolInput.value.trim().toUpperCase();
        if (!sym || sectorSel.value) return;
        const mktEl = body.querySelector('[data-fkey="market"]');
        const ysym  = yahooSymbol({ symbol: sym, market: mktEl ? mktEl.value : 'US' });
        try {
          const base = getSyncUrl();
          const url  = base + (base.includes('?') ? '&' : '?') + 'action=profile&symbol=' + encodeURIComponent(ysym);
          const r = await fetch(url);
          const d = await r.json();
          const gics = d && d.sector ? (YAHOO_SECTOR_TO_GICS[d.sector] || null) : null;
          if (gics && !sectorSel.value) sectorSel.value = gics;
        } catch (_) { /* best-effort, sector stays manual */ }
      });
    }
  }

  document.getElementById('em-delete').style.display = existing ? '' : 'none';
  const _overlay = document.getElementById('entity-modal');
  if (!_overlay) return;
  _overlay.classList.add('open');
  openModalFocus(_overlay, closeEntityModal, opener);
}

function renderField(f, value){
  const v = value == null ? (f.default == null ? '' : f.default) : value;
  const safeV = kjrEscape(v);
  const required = f.required ? ' required' : '';
  const hint = f.hint ? `<div class="hint">${kjrEscape(f.hint)}</div>` : '';
  const full = (f.type === 'textarea') ? ' style="grid-column:1/-1"' : '';
  // Bind the label to the control so screen readers announce the field name.
  const fid = 'emf-' + f.key;
  let input = '';
  if (f.type === 'select'){
    // optionsFn lets schemas defer choices to render time (e.g. categories pulled from DB)
    const optList = f.optionsFn ? (f.optionsFn() || []) : (f.options || []);
    const opts = optList.map(o => {
      const [val,lbl] = Array.isArray(o) ? o : [o,o];
      return `<option value="${kjrEscape(val)}"${String(val) === String(v) ? ' selected' : ''}>${kjrEscape(lbl)}</option>`;
    }).join('');
    input = `<select class="fi" id="${fid}" data-fkey="${f.key}"${required}>${opts}</select>`;
  } else if (f.type === 'textarea'){
    input = `<textarea class="fi" id="${fid}" data-fkey="${f.key}" placeholder="${kjrEscape(f.placeholder||'')}">${safeV}</textarea>`;
  } else {
    const step = f.step ? ` step="${kjrEscape(f.step)}"` : '';
    const min  = f.min != null ? ` min="${kjrEscape(f.min)}"` : '';
    const inputType = f.type === 'number' ? 'number' : (f.type === 'date' ? 'date' : 'text');
    // datalist gives a text field free-text-with-suggestions behaviour
    // (e.g. insurer names): a <datalist> sibling + list= attribute pointing
    // at it. Fields without f.datalist render byte-identically to before.
    let listAttr = '', listEl = '';
    if (Array.isArray(f.datalist) && f.datalist.length){
      const dlId = 'dl-' + f.key;
      listAttr = ` list="${dlId}"`;
      listEl = `<datalist id="${dlId}">${f.datalist.map(o => `<option value="${kjrEscape(o)}"></option>`).join('')}</datalist>`;
    }
    input = `<input class="fi" id="${fid}" type="${inputType}" data-fkey="${f.key}"${step}${min}${listAttr} value="${safeV}" placeholder="${kjrEscape(f.placeholder||'')}"${required}>${listEl}`;
  }
  return `<div class="form-group"${full}><label class="lbl" for="${fid}">${kjrEscape(f.label)}${f.required ? ' *' : ''}</label>${input}${hint}</div>`;
}

function closeEntityModal(){
  const overlay = document.getElementById('entity-modal');
  if (overlay){
    overlay.classList.remove('open');
    closeModalFocus(overlay);
  }
  _modalState = null;
}

async function entityModalSave(){
  if (!_modalState || _entitySaveInFlight) return false;
  const modalToken = _modalState;
  const { table, item, isNew } = _modalState;
  const schema = ENTITY_SCHEMAS[table];

  // Read fields through the right sanitiser for each type. Strings get
  // control-char stripping + length cap (500 default, 5000 for textareas).
  // Numbers get isFinite checks; non-finite becomes null and trips required.
  const body = document.getElementById('em-body');
  let invalidDateLabel = null;   // non-blank but calendar-invalid date (e.g. 2026-02-30): block save, distinct from "left blank"
  let rangeViolationLabel = null; // non-blank number outside schema min/max (e.g. negative shares): block save, not silently clamped
  for (const f of schema.fields){
    const el = body.querySelector(`[data-fkey="${f.key}"]`);
    if (!el) continue;
    const raw = el.value;
    if (f.type === 'number') {
      const min = f.min != null ? Number(f.min) : null;
      const max = f.max != null ? Number(f.max) : null;
      const parsed = kjrSafeNumber(raw, { min, max });
      // kjrSafeNumber returns null both for "blank" and "out of range". Only
      // flag a violation when the raw input was actually non-blank and finite
      // but fell outside the schema bound, e.g. a negative shares/amount.
      if (parsed == null && raw !== '' && raw != null && isFinite(Number(raw))){
        const v = Number(raw);
        if ((min != null && v < min) || (max != null && v > max)) rangeViolationLabel = f.label;
      }
      item[f.key] = parsed;
    } else if (f.type === 'select' || f.type === 'date') {
      // Selects: must be one of the declared options. Date: ISO yyyy-mm-dd
      // format plus a real calendar check (kjrValidDate), not just the shape.
      if (f.type === 'select') {
        const optList = f.optionsFn ? (f.optionsFn() || []) : (f.options || []);
        const allowed = optList.map(o => String(Array.isArray(o) ? o[0] : o));
        if (allowed.includes(String(raw))){
          item[f.key] = String(raw);
        } else if (raw === '' || raw == null){
          item[f.key] = f.default || '';
        } else if (f.default){
          // Optional link with an explicit "unset" default: degrade to it
          // rather than guessing at a surviving entry.
          item[f.key] = f.default;
        } else if (f.required){
          // Required foreign key (stock/cash account) was deleted between
          // modal-open and save. Silently re-attributing the row to allowed[0]
          // is data corruption with a success toast — refuse instead so the
          // user can re-pick.
          showToast(f.label + ' no longer exists. Pick one from the list and save again.', 'error');
          return;
        } else {
          item[f.key] = '';
        }
      } else if (f.type === 'date') {
        if (raw && !kjrValidDate(raw)) invalidDateLabel = f.label;
        item[f.key] = kjrValidDate(raw) ? raw : '';
      } else {
        item[f.key] = kjrSafeString(raw, 80);
      }
    } else if (f.type === 'textarea') {
      item[f.key] = kjrSafeString(String(raw).trim(), 5000);
    } else {
      item[f.key] = kjrSafeString(String(raw).trim(), 120);
    }
  }

  if (invalidDateLabel){ showToast('Invalid date: ' + invalidDateLabel, 'error'); return; }
  if (rangeViolationLabel){ showToast(rangeViolationLabel + ' is out of the allowed range', 'error'); return; }

  // Validate required
  for (const f of schema.fields){
    if (!f.required) continue;
    const val = item[f.key];
    if (val == null || val === '' || (f.type === 'number' && !isFinite(val))){
      showToast('Required: ' + f.label, 'error'); return;
    }
  }

  if (schema.afterRead) schema.afterRead(item);

  // Ticker format guard: stocks/watchlist/crypto all key off a free-text
  // "Symbol" field with no format check, so it happily accepts HTML, garbage,
  // or anything else typed in. kjrEscape on render already neutralises XSS,
  // but a garbage symbol still corrupts price lookups and CSV/report output.
  // afterRead has already trimmed + uppercased it above, so validate the
  // normalised value: letters, digits, dot, hyphen, 1-10 chars (covers plain
  // tickers like AAPL, SGX codes like D05, and dotted forms like BRK.B).
  if ((table === 'stocks' || table === 'watchlist' || table === 'crypto') && !_isValidTicker(item.symbol)){
    showToast('Symbol "' + item.symbol + '" looks invalid, use letters/digits/.- only (1-10 chars)', 'error');
    return;
  }

  // Over-sell guard: warn (but allow) if a sell exceeds shares held as of its
  // date. Out-of-order or correcting entries are legitimate, so this confirms
  // rather than blocks.
  if (table === 'stockTxns' && item.side === 'sell'){
    const held = sharesHeldAsOf(item.stockId, item.date, item.id);
    const qty  = Math.abs(Number(item.shares) || 0);
    if (qty > held + OVERSOLD_EPSILON){
      const sym = (DB.stocks.find(s => s.id === item.stockId) || {}).symbol || 'this stock';
      if (!confirm('This sells ' + qty + ' shares of ' + sym + ' but only ' + (held > 0 ? held : 0) + ' were held as of ' + fmtDateSG(item.date) + '.\n\nSave anyway?')) return;
    }
  }

  // Transfer validation: needs a distinct source; cross-currency needs the
  // received amount or the two sides won't reconcile.
  if (table === 'cashTxns' && item.type === 'transfer'){
    if (!item.fromAccountId){ showToast('Transfer needs a "From account"', 'error'); return; }
    if (item.fromAccountId === item.cashAccountId){ showToast('Transfer source and destination must differ', 'error'); return; }
    const fromAcct = (DB.cash || []).find(c => c.id === item.fromAccountId);
    const toAcct   = (DB.cash || []).find(c => c.id === item.cashAccountId);
    const fromCcy = fromAcct ? (fromAcct.currency || 'SGD') : 'SGD';
    const toCcy   = toAcct ? (toAcct.currency || 'SGD') : 'SGD';
    const hasIn = item.amountIn != null && isFinite(item.amountIn);
    if (fromCcy !== toCcy && !hasIn){
      showToast('Enter Amount received for this ' + fromCcy + ' → ' + toCcy + ' transfer before saving.', 'error');
      return;
    }
  }

  // A linked trade has no separate cash-leg amount field. Until one exists,
  // only a same-currency funding account can be represented without inventing
  // an exchange rate or corrupting the cash ledger.
  if (table === 'stockTxns' && item.cashAccountId){
    const mismatch = linkedTradeCurrencyMismatch(item);
    if (mismatch){
      showToast('This trade is in ' + mismatch.stockCcy + ' but ' + mismatch.accountName + ' holds ' + mismatch.accountCcy + '. Choose a same-currency cash account or leave the trade unlinked.', 'error');
      return;
    }
  }

  // Defence-in-depth: ids must match the safe regex. Regenerate if not.
  if (!kjrSafeId(item.id)) item.id = uid(table);

  item.updatedAt = new Date().toISOString();
  if (isNew) item.createdAt = item.updatedAt;
  // Salary regeneration explicitly respects this ownership marker.
  if (!isNew && item.auto === 'salary') item.manualOverride = true;

  // QA low-priority: pushUndo() used to fire at the top of this function,
  // before any validation, so a cancelled confirm() or a rejected save
  // (invalid date, out-of-range number, missing required field, invalid
  // ticker) still burned an undo slot for a change that never happened.
  // Every guard above this point can already return without saving, so the
  // snapshot only makes sense here, right before the DB is actually mutated.
  pushUndo();

  // Row-vanished guard: if this was an edit of an existing row but it is no
  // longer in DB[table] (deleted concurrently, e.g. another tab/device, or a
  // sync pulled a version without it), findIndex returns -1. Silently
  // dropping the edit while still showing "Saved" is a false-success data
  // loss. Re-insert the user's edited item instead so their work is not
  // discarded, and say so plainly rather than pretending nothing happened.
  let rowWasGone = false;
  if (isNew){
    if (!DB[table]) DB[table] = [];
    DB[table].push(item);
  } else {
    const idx = DB[table].findIndex(x => x.id === item.id);
    if (idx >= 0){
      DB[table][idx] = item;
    } else {
      rowWasGone = true;
      if (!item.createdAt) item.createdAt = item.updatedAt;
      (DB[table] = DB[table] || []).push(item);
    }
  }
  _entitySaveInFlight = true;
  let saved = false;
  try { saved = await Promise.resolve(saveData()); }
  finally { _entitySaveInFlight = false; }
  if (!saved) {
    if (_modalState === modalToken) _modalState = { table, item, isNew:false };
    renderAll();
    return false;
  }
  if (_modalState === modalToken) closeEntityModal();
  renderAll();
  showToast(rowWasGone ? 'This entry was deleted elsewhere, your edit was restored as a new entry' : (isNew ? 'Added' : 'Saved'), rowWasGone ? 'error' : 'success');

  // A stock/watchlist row added (or repointed at a new symbol) has no cached
  // quote yet, so its price + fundamentals cells render as '—'. Fire a silent
  // price refresh so the row fills in now instead of waiting for the next
  // manual/auto refresh. priceFor() is null only when the symbol is unquoted,
  // so a plain note/target edit on an already-quoted row will not refire.
  if ((table === 'stocks' || table === 'watchlist') && !priceFor(table, item)){
    refreshStockPrices({ silent: true });
  }
  return true;
}

async function entityModalDelete(){
  if (!_modalState || _modalState.isNew || _entityDeleteInFlight) return false;
  const modalToken = _modalState;
  const { table, item } = _modalState;

  // Referential-integrity guard: warn if deleting this would orphan movements
  // or trades that point at it, which would unbalance the books.
  let refWarning = '';
  if (table === 'cash'){
    const moves = (DB.cashTxns || []).filter(t => t.cashAccountId === item.id || t.fromAccountId === item.id).length;
    const trades = (DB.stockTxns || []).filter(t => t.cashAccountId === item.id).length;
    if (moves || trades){
      const parts = [];
      if (moves) parts.push(moves + ' cash movement' + (moves > 1 ? 's' : ''));
      if (trades) parts.push(trades + ' linked trade' + (trades > 1 ? 's' : ''));
      refWarning = 'This account is referenced by ' + parts.join(' and ') + '. Deleting it will leave those entries pointing at a missing account and unbalance the books.\n\n';
    }
  } else if (table === 'stocks'){
    const trades = (DB.stockTxns || []).filter(t => t.stockId === item.id).length;
    if (trades) refWarning = 'This stock has ' + trades + ' trade' + (trades > 1 ? 's' : '') + ' in the ledger that will be left orphaned.\n\n';
  }
  // Deleting an insurance policy deliberately does NOT warn about or cascade
  // to its riders (unlike cash/stocks above). Orphaned riders simply stop
  // rendering (ridersByPolicy in renderInsurance groups by a policyId that no
  // longer exists), they are not deleted and are recoverable automatically:
  // restoring the policy from trash makes them reappear with no extra step.

  // Step 8b: a delete nothing points at goes straight to the trash with an Undo on the toast (undoDeleteToast), no dialog.
  // The two cascade cases above keep their confirm: the rows that point at the record are left behind and the books stay
  // unbalanced until the person acts, which is worth reading first, and the toast's Undo would only mend it after the fact.
  if (refWarning){
    const prompt = refWarning + 'Move this entry to trash? You can restore it from Settings → Recently deleted.';
    if (!confirm(prompt)) return false;
  }
  const snapshot = pushUndo();
  _entityDeleteInFlight = true;
  let saved = false;
  const trashIds = [];
  try {
    const pending = sendToTrash(table, item.id);
    // sendToTrash takes the row out and adds its trash entry before it saves, so the newest entry is this record's
    const last = (DB.trash || [])[(DB.trash || []).length - 1];
    if (last && last.table === table && last.data && last.data.id === item.id) trashIds.push(last.id);
    saved = await Promise.resolve(pending);
  }
  finally { _entityDeleteInFlight = false; }
  if (_modalState === modalToken) closeEntityModal();
  renderAll();
  if (saved){
    const step = { snapshot, revision:_localSaveRevision, trashIds };
    showToast(_deletedText(table, item), 'success', { label:'Undo', fn: () => undoDeleteToast(step) });
  }
  return saved;
}

/* ═══════════════════════════════════════════════════════════════════════
   STOCK TRADE LEDGER — derive position from transactions
   ═══════════════════════════════════════════════════════════════════════ */
/* Average-cost method. Returns null when a stock has no logged trades, so
   the caller falls back to the manually-entered shares/avgCost. When trades
   exist, the manually-entered shares/avgCost are the OPENING position and the
   trades adjust it from there (so selling 10 of a 3,000 holding leaves 2,990).
   Values are in the stock's own currency (price/fees in that currency). */
function deriveStockPosition(stockId){
  // Sort is stable: same-date trades resolve in ledger insertion order, which
  // becomes the avg-cost path for ties. A trade with no date sorts first.
  const today = _isoDateSG(new Date());
  const txns = (DB.stockTxns || [])
    .filter(t => t.stockId === stockId && (!t.date || t.date <= today))
    .sort((a,b) => String(a.date||'').localeCompare(String(b.date||'')));
  if (!txns.length) return null;
  const stock = (DB.stocks || []).find(s => s.id === stockId) || {};
  return computeStockPosition(Number(stock.shares) || 0, Number(stock.avgCost) || 0, txns);
}

/* Shares held for a stock as of a date, ignoring one transaction (the one
   being edited). Includes the manually-entered opening position so the
   over-sell warning matches the derived holding. */
function sharesHeldAsOf(stockId, asOfDate, excludeTxnId){
  const stock = (DB.stocks || []).find(s => s.id === stockId) || {};
  const opening = Number(stock.shares) || 0;
  return opening + (DB.stockTxns || [])
    .filter(t => t.stockId === stockId && t.id !== excludeTxnId && String(t.date || '') <= String(asOfDate || ''))
    .reduce((sh, t) => sh + (t.side === 'sell' ? -1 : 1) * Math.abs(Number(t.shares) || 0), 0);
}

/* ═══════════════════════════════════════════════════════════════════════
   STOCKS — render
   ═══════════════════════════════════════════════════════════════════════ */
/* ─── Holdings filter state (ephemeral, not persisted) ─────────────────── */
let _stocksFilter  = { sector:'', market:'' };
let _stocksPage    = 0;                 // 0-based page for the Holdings table
const STOCKS_PAGE_SIZE = 50;            // rows per page; pager only shows beyond this
let _sfText = 'No prices yet';
let _sfCls  = '';
let _lastStockRows = [];  // cache for CSV export — always reflects what's on screen
let _ledgerView    = 'flat'; // 'flat' or 'by-stock'

/* ═══════════════════════════════════════════════════════════════════════
   MOBILE LIST ROWS AND CHIP FILTERS (v2.73)
   At 640px and below the Stocks, Crypto, Cash and CPF tables are hidden by CSS and these list rows take
   their place. Both are built from the SAME row objects in the SAME render pass, and every figure goes
   through the formatter the table cell uses, so the two can not disagree. Presentation only: no money
   maths lives here. A row is a button with an accessible name. Amounts sit in .money-chip so Hide
   amounts blurs them, a gain or loss carries an arrow and a sign, a missing figure shows an en dash
   (never NaN), and every user-typed value goes through kjrEscape.
   ═══════════════════════════════════════════════════════════════════════ */
const LIST_DASH = '–';

/* The words of a formatter's HTML result, for an aria-label: tags dropped, the five escapes undone. */
function _plainText(html){
  return String(html == null ? '' : html).replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/* A figure a phone row may print: a real, finite number. null, undefined, NaN and Infinity all read as missing, so a row shows a dash, never "NaN". */
function _finiteNum(v){ return typeof v === 'number' && isFinite(v); }

/* The Return cell of a holding row: a percentage over an amount. The percentage carries the arrow and sign (fmtPct),
   an amount with no percentage (a cost of zero) carries its own arrow. dir picks the gain or loss colour, as the table does. */
function _returnCell(pl, plPct, amountText){
  const known = _finiteNum(pl), hasPct = _finiteNum(plPct);
  const dir = !known ? '' : (pl >= 0 ? 'up' : 'down');
  const pct = hasPct ? fmtPct(plPct) : LIST_DASH;
  const amount = (amountText == null || amountText === '') ? '' : (hasPct ? '' : _plArrow(pl)) + amountText;
  return { dir, pct, amount };
}

/* A money figure for a phone row: the table's own formatter, except that a figure with no FX rate keeps its native amount without
   the long "FX missing" tail (the row says it once), so the row stays narrow. fx tells the caller to add that note. */
function _listMoney(amount, currency, opts){
  const text = fmtSgdOrNative(amount, currency, opts);
  if (text.indexOf('price-stale') === -1) return { text, fx:false };
  return { text:'<span class="price-stale">' + _nativeMoneyText(amount, currency, opts) + '</span>', fx:true };
}

/* One Stocks row for the phone list, from a buildStockChartRows row. The value, return and share use the table's own formatters. */
function _stockListModel(r){
  const sym = String(r.s.symbol || '?');
  const sub = [r.s.market, r.s.sector].filter(Boolean).join(' · ');
  const mv = _finiteNum(r.mv) ? _listMoney(r.mv, 'SGD', {dp:0}) : null;
  const pl = _finiteNum(r.pl) ? _listMoney(r.pl, 'SGD', {dp:0, signed:true}) : null;
  const share = _finiteNum(r.weight) ? r.weight.toFixed(1) + '%' : LIST_DASH;
  const ret = _returnCell(r.pl, r.plPct, pl ? pl.text : '');
  return { table:'stocks', id:r.s.id, sym, cls:'stocks', sub, value: mv ? mv.text : LIST_DASH, share, shareOf:'of stocks', fx: !!((mv && mv.fx) || (pl && pl.fx)),
    dir:ret.dir, pct:ret.pct, amount:ret.amount, px:r.ysym };
}

/* One Crypto row for the phone list, from a _cryptoRow row. totMv is the whole coin list's value, the share is of that. */
function _cryptoListModel(r, totMv){
  const sym = String(r.c.symbol || '?');
  const value = _finiteNum(r.mv) ? fmt(r.mv, {dp:0}) : LIST_DASH;
  const weight = _finiteNum(r.mv) ? safeRatio(r.mv, totMv) : null;
  const share = _finiteNum(weight) ? weight.toFixed(1) + '%' : LIST_DASH;
  const ret = _returnCell(r.pl, r.plPct, _finiteNum(r.pl) ? fmt(r.pl, {dp:0, signed:true}) : '');
  return { table:'crypto', id:r.c.id, sym, cls:'crypto', sub:'Crypto', value, share, shareOf:'of coins', fx:false, dir:ret.dir, pct:ret.pct, amount:ret.amount, px:r.cid };
}

/* The spoken form of a holding row, so a screen reader hears the name, the value and the return in words. */
function _holdingLabel(m){
  const pct = m.pct === LIST_DASH ? '' : m.pct.replace(/^[▲▼]\s*/, '');
  const shown = m.value === LIST_DASH ? 'value not available' : 'value ' + _plainText(m.value);
  const share = m.share === LIST_DASH ? '' : m.share + ' ' + m.shareOf;
  const ret = pct || m.amount ? 'return ' + [pct, _plainText(m.amount)].filter(Boolean).join(' ') : 'return not available';
  return [m.sym, m.sub, shown, share, ret, m.fx ? 'FX rate missing' : ''].filter(Boolean).join(', ');
}

/* A holding row opens the holding in the side panel (Step 8a, openHoldingPanel), so every row of every page and the command palette route through here.
   Edit holding lives inside the panel. False for anything that is not a stock or a coin, for an unsafe id (it says so) and for a holding that is gone. */
function openHoldingDetail(table, id, opener){
  if (table !== 'stocks' && table !== 'crypto') return false;
  if (!kjrSafeId(id)){ showToast('Invalid entry id', 'error'); return false; }
  return openHoldingPanel(table, id, opener);
}

/* loading (Step 8b, a first load with a price fetch in flight): a figure that is only a dash for now is a shimmering bar instead. data-px is the price-cache key
   the flash finds the row by. */
function _holdingRowHtml(m, loading){
  return '<button type="button" class="dash-hrow hl-row" data-click="openHolding" data-a0="' + kjrEscape(m.table) + '" data-a1="' + kjrEscape(m.id) + '" aria-haspopup="dialog" aria-label="' + kjrEscape(_holdingLabel(m)) + '"' + _pxAttr(m.px) + '>'
    + '<span class="dash-who">' + _monogram(m.sym, m.cls) + '<span class="dash-who-t"><b>' + kjrEscape(m.sym) + '</b><span>' + kjrEscape(m.sub) + '</span></span></span>'
    + '<span class="dash-hcell"><span class="dash-hval money-chip">' + _skelIf(loading, _moneyHtml(m.value)) + '</span><span class="dash-sub">'
    + (m.fx ? '<span class="price-stale">FX missing</span>' : _skelIf(loading, kjrEscape(m.share)) + (m.share === LIST_DASH ? '' : '<span class="hl-of"> ' + kjrEscape(m.shareOf) + '</span>')) + '</span></span>'
    + '<span class="dash-hcell"><span class="dash-chg' + (m.dir ? ' ' + m.dir : '') + '">' + _skelIf(loading, m.pct) + '</span><span class="dash-sub money-chip">' + (m.amount || '&nbsp;') + '</span></span>'
    + '</button>';
}

/* The totals line under a holdings list: the same figures the desktop totals row shows. */
function _holdingTotalHtml(t, loading){
  return '<div class="hl-total"><span>' + kjrEscape(t.label) + '</span>'
    + '<span class="dash-hcell"><span class="dash-hval money-chip">' + _skelIf(loading, _moneyHtml(t.value)) + '</span><span class="dash-sub">' + (t.fx ? '<span class="price-stale">FX missing</span>' : '&nbsp;') + '</span></span>'
    + '<span class="dash-hcell"><span class="dash-chg' + (t.dir ? ' ' + t.dir : '') + '">' + _skelIf(loading, t.pct) + '</span><span class="dash-sub money-chip">' + (t.amount || '&nbsp;') + '</span></span></div>';
}

function _holdingsListHtml(models, total, label, loading){
  return '<div class="hl" role="group" aria-label="' + kjrEscape(label) + '"' + (loading ? ' aria-busy="true"' : '') + '>' + (loading ? SKEL_STATUS : '')
    + '<div class="dash-hrow dash-hhead hl-head" aria-hidden="true"><span>Asset</span><span>Value</span><span>Return</span></div>'
    + models.map(m => _holdingRowHtml(m, loading)).join('') + (total ? _holdingTotalHtml(total, loading) : '') + '</div>';
}

/* One Cash account for the phone list, from a renderCash row. The S$ value and the native balance use the table's own formatting. */
function _cashListModel(r){
  const name = String(r.c.name || '').trim() || 'Unnamed account';
  const apy = _finiteNum(r.apy) && r.apy > 0 ? r.apy.toFixed(2) + '% APY' : '';
  const sub = [r.c.account, r.ccy, apy].filter(Boolean).join(' · ');
  const value = _finiteNum(r.sgd) ? fmt(r.sgd) : '<span class="price-stale">' + LIST_DASH + ' FX missing</span>';
  const native = r.ccy !== 'SGD' && _finiteNum(r.bal) ? kjrEscape(r.ccy) + ' ' + r.bal.toLocaleString('en-SG', {maximumFractionDigits:2}) : '';
  const label = [name, sub, 'balance ' + _plainText(value), native ? _plainText(native) : ''].filter(Boolean).join(', ');
  return { id:r.c.id, name, sub, value, native, neg:r.bal < -0.005, label };
}

function _cashRowHtml(m){
  return '<button type="button" class="dash-hrow hl-row" data-edit-table="cash" data-edit-id="' + kjrEscape(m.id) + '" aria-haspopup="dialog" aria-label="' + kjrEscape('Edit ' + m.label) + '">'
    + '<span class="hl-main"><span class="hl-t">' + kjrEscape(m.name) + '</span><span class="hl-s">' + kjrEscape(m.sub) + '</span></span>'
    + '<span class="hl-end"><span class="hl-amt money-chip' + (m.neg ? ' down' : '') + '">' + m.value + '</span>' + (m.native ? '<span class="dash-sub money-chip">' + m.native + '</span>' : '') + '</span></button>';
}

function _cashListHtml(rows){
  return '<div class="hl hl-2" role="group" aria-label="Cash accounts">' + rows.map(r => _cashRowHtml(_cashListModel(r))).join('') + '</div>';
}

/* One Cash movement, read by both the ledger table and the phone list. A transfer shows native amounts (so the FX leg is
   visible, S$27,000 to US$20,000), any other movement shows its signed S$ effect. */
const CASH_TYPE_LABEL = { deposit:'Deposit', withdrawal:'Withdrawal', transfer:'Transfer', dividend:'Dividend', interest:'Interest', fee:'Fee', adjustment:'Adjustment' };
function _cashTxnView(t, nameOf, ccyOf){
  const nm = id => { const n = nameOf(id); return n == null ? '' : String(n); };
  if (t.type === 'transfer'){
    const outCcy = ccyOf(t.fromAccountId), inCcy = ccyOf(t.cashAccountId);
    const outAmt = Math.abs(Number(t.amount) || 0), inAmt = transferInAmount(t);
    const sameCcy = outCcy === inCcy && outAmt === inAmt;
    // fmt() prints a currency code it cannot format as typed, and an account's currency is user data, so these two are escaped
    const outText = kjrEscape(fmt(outAmt, { currency: outCcy }));
    const inText = kjrEscape(fmt(inAmt, { currency: inCcy }));
    return { id:t.id, transfer:true, title:nm(t.fromAccountId) + ' → ' + nm(t.cashAccountId), kind:'Transfer', amtTxt: sameCcy ? outText : outText + ' → ' + inText,
      outText, inText: sameCcy ? '' : inText, delta:null, cls:'', dateText:fmtDateSG(t.date), notes:t.notes || '' };
  }
  const ccy = ccyOf(t.cashAccountId);
  const delta = cashMovementDelta(t);
  return { id:t.id, transfer:false, title:nm(t.cashAccountId), kind:CASH_TYPE_LABEL[t.type] || t.type, amtTxt:fmt(toSGD(delta, ccy), { signed:true }),
    outText:'', inText:'', delta, cls: delta >= 0 ? 'pos' : 'neg', dateText:fmtDateSG(t.date), notes:t.notes || '' };
}

/* The shared shape of a ledger row for the phone: title and kind over date and note, a signed amount on the right. */
function _ledgerRowHtml(m){
  const label = [m.title, m.kind, m.dateText, m.notes, 'amount ' + _plainText(m.amount), m.amountSub ? _plainText(m.amountSub) : ''].filter(Boolean).join(', ');
  return '<button type="button" class="dash-hrow hl-row" data-edit-table="' + kjrEscape(m.table) + '" data-edit-id="' + kjrEscape(m.id) + '" aria-haspopup="dialog" aria-label="' + kjrEscape('Edit ' + label) + '">'
    + '<span class="hl-main"><span class="hl-t">' + kjrEscape(m.title) + ' <span class="hl-k">· ' + kjrEscape(m.kind) + '</span></span>'
    + '<span class="hl-s">' + kjrEscape([m.dateText, m.notes].filter(Boolean).join(' · ')) + '</span></span>'
    + '<span class="hl-end"><span class="hl-amt money-chip' + (m.dir ? ' ' + m.dir : '') + '">' + m.amount + '</span>' + (m.amountSub ? '<span class="dash-sub money-chip">' + m.amountSub + '</span>' : '') + '</span></button>';
}

function _cashTxnRowHtml(v){
  return _ledgerRowHtml({ table:'cashTxns', id:v.id, title:v.title, kind:v.kind, dateText:v.dateText, notes:v.notes,
    amount: v.transfer ? v.outText : _plArrow(v.delta) + v.amtTxt, amountSub: v.transfer && v.inText ? '→ ' + v.inText : '',
    dir: v.transfer ? '' : (v.delta >= 0 ? 'up' : 'down') });
}

/* One CPF history entry, read by both the history table and the phone list. */
function _cpfRowView(h){
  const amt = Number(h.amount) || 0;
  return { id:h.id, date:fmtDateSG(h.date), type:cpfTypeLabel(h.type), account:h.account, amtTxt:fmt(amt, { signed:true }), amt, cls: amt >= 0 ? 'pos' : 'neg', source:h.source || '', notes:h.notes || '' };
}

function _cpfRowHtml(v){
  return _ledgerRowHtml({ table:'cpfHistory', id:v.id, title:String(v.account == null ? '' : v.account), kind:v.type, dateText:v.date,
    notes:[v.source, v.notes].filter(Boolean).join(' · '), amount:_plArrow(v.amt) + v.amtTxt, amountSub:'', dir: v.amt >= 0 ? 'up' : 'down' });
}

/* ── Stocks page ledgers on the phone (v2.76) ───────────────────────────────────────────────────────────────────────────────────────
   The Watchlist, Upcoming dividends and Trade history cards do what the Cash and CPF ledgers do: the table gets .hd-only and a list of rows (.hl hl-2) sits beside it,
   both built from the same view in the same render pass, so they can never disagree. Every figure goes through the formatter its table cell uses. An amount sits in
   .money-chip wherever the table cell is td.num (so Hide amounts blurs the same things, and a percentage stays readable), a missing figure is an en dash, and a side,
   a gain or a loss is a word or a sign as well as a colour. Every typed value goes through kjrEscape. The empty states are the cards' own, they return before any list is built. */

/* The target buy price of a Watchlist row as a number, or null when it has none. A target of zero or below, a missing, null, blank (empty or only spaces) or non-numeric one is
   no target, so Number('') = 0 can never print as a US$0.00 target and a zero typed or imported reads as none, as the Edit form saves it. The desktop table's Target cell, the
   board's Target column, the phone row, the Target sort and the load sanitiser (_sanitiseList) all read the target through here. */
function _wlTarget(w){
  const v = w ? w.targetPrice : null;
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  if (String(v).trim() === '') return null;
  const n = Number(v);
  return _finiteNum(n) && n > 0 ? n : null;
}

/* One Watchlist row, from a renderWatchlist row ({ w, px, ccy }): the symbol and market over the target (with a check mark when the price is at it) and the note, the price over the day move.
   The target is the table's Target cell figure, from the same formatter (fmtSgdOrNative, through _listMoney so a missing FX rate keeps the short native form). A zero or negative,
   blank, missing or non-numeric target is no target (_wlTarget, so target is an empty string, the row prints nothing for it and atTarget is false). */
function _wlListModel(r){
  const w = r.w || {}, px = r.px || null;
  const hasPrice = !!(px && px.price != null);
  const price = hasPrice ? _listMoney(px.price, r.ccy) : null;
  const targetNum = _wlTarget(w);
  const target = targetNum != null ? _listMoney(targetNum, r.ccy) : null;
  const day = px && px.changePct != null ? Number(px.changePct) : NaN;
  return { id:w.id, sym:String(w.symbol == null ? '' : w.symbol), market:String(w.market || ''), note:String(w.notes == null ? '' : w.notes).trim(),
    price: price ? price.text : LIST_DASH, fx: !!(price && price.fx), stale: hasPrice && isStale(px.fetchedAt, 24),
    day: _finiteNum(day) ? fmtPct(day) : LIST_DASH, dir: _finiteNum(day) ? (day >= 0 ? 'up' : 'down') : '',
    atTarget: targetNum != null && hasPrice && px.price <= targetNum,
    target: target ? target.text : '', targetFx: !!(target && target.fx),
    href: '../Trading/index.html?symbol=' + encodeURIComponent(yahooSymbol(w)) };
}

/* The spoken form of a Watchlist row. The target is read as its figure, and a missing FX rate is said once (the price has already said it when there is a quote). */
function _wlLabel(m){
  const price = m.price === LIST_DASH ? 'price not available' : 'price ' + _plainText(m.price) + (m.fx ? ', FX rate missing' : '') + (m.stale ? ', stale' : '');
  const day = m.day === LIST_DASH ? '' : 'day ' + m.day.replace(/^[▲▼]\s*/, '');
  const target = m.target ? 'target price ' + _plainText(m.target) + (m.targetFx && !m.fx ? ', FX rate missing' : '') : '';
  return ['Edit ' + (m.sym || 'watchlist entry'), m.market, price, day, target, m.atTarget ? 'at target price' : '', m.note].filter(Boolean).join(', ');
}

/* A Watchlist row is a div of two controls, as the table row has two: the row itself (a button, so the keyboard reaches it) opens the Edit dialog, and Analyse is a link
   beside it (a link can not sit inside a button). m.price and m.target are the formatter's own markup, everything else is escaped here. The sub line is the target piece and then
   the note after a dot. The target piece is one box, "Target US$380.00", with a check mark in front when the price is at it (a sign as well as the words, never a colour alone,
   and the spoken label says "at target price"). Its amount sits in a .money-chip, as the table's Target cell (td.num) blurs under Hide amounts, so the words stay readable and
   the amount does not. The note is the only part that gives way (an ellipsis of its own), and the CSS (.hl-split .hl-s) shows the target whole or hides it whole. */
function _wlRowHtml(m){
  const piece = m.target ? '<span class="hl-tgt">' + (m.atTarget ? '✓ ' : '') + 'Target <span class="money-chip">' + m.target + '</span></span>' : '';
  const sub = piece + (m.note ? '<span class="hl-nt">' + (piece ? '· ' : '') + kjrEscape(m.note) + '</span>' : '');
  return '<div class="dash-hrow hl-row hl-split">'
    + '<button type="button" class="hl-hit" data-edit-table="watchlist" data-edit-id="' + kjrEscape(m.id) + '" aria-haspopup="dialog" aria-label="' + kjrEscape(_wlLabel(m)) + '">'
    + '<span class="hl-main"><span class="hl-t">' + kjrEscape(m.sym) + (m.market ? ' <span class="hl-k">· ' + kjrEscape(m.market) + '</span>' : '') + '</span>'
    + '<span class="hl-s">' + sub + '</span></span>'
    + '<span class="hl-end"><span class="hl-amt money-chip">' + m.price + '</span><span class="dash-chg' + (m.dir ? ' ' + m.dir : '') + '">' + kjrEscape(m.day)
    + (m.stale ? ' <span class="price-stale">· stale</span>' : '') + '</span></span></button>'
    + '<a class="btn btn-sm btn-ghost hl-go" href="' + kjrEscape(m.href) + '" target="_blank" rel="noopener" aria-label="' + kjrEscape('Analyse ' + (m.sym || 'watchlist entry') + ', opens the chart in a new tab') + '">Analyse</a></div>';
}

/* One Upcoming dividend, from a renderStocks row (r.s the holding, r.shares, r.ccy), read by the table and the list. The estimate is the table's Est. income, the per-share
   amount its Div/share, and no pay date is an empty payText (the table shows its em dash token, the list an en dash). */
function _dividendView(r){
  const per = Number(r.s.divPerShare);
  return { sym:String(r.s.symbol == null ? '' : r.s.symbol), exText:fmtDateSG(r.s.divExDate), payText: r.s.divPayDate ? fmtDateSG(r.s.divPayDate) : '',
    sharesText:r.shares.toLocaleString('en-SG', {maximumFractionDigits:4}), perText:fmt(toSGD(per, r.ccy)), incomeText:fmt(roundMoney(toSGD(r.shares * per, r.ccy)), {dp:0}) };
}

/* A dividend only reads, so its row is a plain div (no tap, nothing to edit here). Symbol and dates on the left (the two dates side by side, wrapping under each other
   when the row is narrow, so neither is cut off), the estimate on the right over shares x per share, which a screen reader hears in words. */
function _dividendRowHtml(v){
  const sharesLine = kjrEscape(v.sharesText) + ' × ' + kjrEscape(v.perText);
  return '<div class="hl-row"><span class="hl-main"><span class="hl-t">' + kjrEscape(v.sym) + '</span>'
    + '<span class="hl-s hl-dates"><span>Ex ' + kjrEscape(v.exText) + '</span><span>Pay ' + kjrEscape(v.payText || LIST_DASH) + '</span></span></span>'
    + '<span class="hl-end"><span class="hl-amt money-chip">' + kjrEscape(v.incomeText) + '</span>'
    + '<span class="dash-sub money-chip"><span aria-hidden="true">' + sharesLine + '</span><span class="sr-only">' + kjrEscape(v.sharesText) + ' shares at ' + kjrEscape(v.perText) + ' per share</span></span></span></div>';
}

/* One trade, read by the Trade history table and the list. Shares print as typed, price and fees through fmt (display currency), the value (price x shares, plus
   fees on a buy and less on a sell) to the dollar, as the table cells do. A sell is a word and a red tag, never only the colour. */
function _stockTxnView(t, symbolOf, ccyOf){
  const ccy = ccyOf(t.stockId);
  const qty = Number(t.shares) || 0;
  const px = Number(t.price) || 0;
  const fees = Number(t.fees) || 0;
  const sell = t.side === 'sell';
  const value = sell ? px * qty - fees : px * qty + fees;
  const sym = symbolOf(t.stockId);
  return { id:t.id, dateText:fmtDateSG(t.date), sym:String(sym == null ? '' : sym), sell, side: sell ? 'Sell' : 'Buy', cls: sell ? 'neg' : 'pos', qty,
    priceText:fmt(toSGD(px, ccy)), feesText: fees ? fmt(toSGD(fees, ccy)) : '', valueText:fmt(toSGD(value, ccy), {dp:0}), notes:t.notes || '' };
}

/* A trade row opens the Edit dialog, as the table's Edit button does. Date, fees and note on the second line, the value over the price on the right. showSymbol is
   false under a stock's own heading in the By stock view (the label still says which stock). */
function _stockTxnRowHtml(v, showSymbol){
  const label = ['Edit ' + v.side + ' ' + v.qty + ' ' + v.sym, v.dateText, 'price ' + v.priceText, v.feesText ? 'fees ' + v.feesText : '', 'value ' + v.valueText, v.notes].filter(Boolean).join(', ');
  const sub = kjrEscape(v.dateText) + (v.feesText ? ' · Fees <span class="money-chip">' + kjrEscape(v.feesText) + '</span>' : '') + (v.notes ? ' · ' + kjrEscape(v.notes) : '');
  return '<button type="button" class="dash-hrow hl-row" data-edit-table="stockTxns" data-edit-id="' + kjrEscape(v.id) + '" aria-haspopup="dialog" aria-label="' + kjrEscape(label) + '">'
    + '<span class="hl-main"><span class="hl-t"><span class="' + v.cls + '">' + v.side + '</span> <span class="money-chip">' + kjrEscape(String(v.qty)) + '</span>' + (showSymbol ? ' ' + kjrEscape(v.sym) : '') + '</span>'
    + '<span class="hl-s">' + sub + '</span></span>'
    + '<span class="hl-end"><span class="hl-amt money-chip">' + kjrEscape(v.valueText) + '</span><span class="dash-sub money-chip">@ ' + kjrEscape(v.priceText) + '</span></span></button>';
}

/* The By stock view's position line for one stock (deriveStockPosition's result): shares, average cost and the realised P&L with its arrow and sign, as the subtotal row shows. */
function _stockPositionView(pos, ccy){
  return { shares:pos.shares, avgText:fmt(toSGD(pos.avgCost, ccy)), plText:_plArrow(pos.realisedPL) + fmt(toSGD(pos.realisedPL, ccy), {dp:0, signed:true}), plCls: pos.realisedPL >= 0 ? 'pos' : 'neg' };
}

function _stockPositionRowHtml(v){
  return '<div class="hl-total"><span class="hl-main"><span class="hl-t">Position</span>'
    + '<span class="hl-s"><span class="money-chip">' + kjrEscape(String(v.shares)) + '</span> shares · avg <span class="money-chip">' + kjrEscape(v.avgText) + '</span></span></span>'
    + '<span class="hl-end"><span class="hl-amt money-chip ' + (v.plCls === 'pos' ? 'up' : 'down') + '">' + kjrEscape(v.plText) + '</span><span class="dash-sub">realised P&amp;L</span></span></div>';
}

/* The By stock view's heading for one stock: the symbol over its count of trades. A heading in the accessibility tree too. */
function _stockGroupHtml(sym, count){
  return '<div class="hl-group" role="heading" aria-level="4"><span class="hl-group-t">' + kjrEscape(sym) + '</span><span class="hl-group-n">' + count + ' trade' + (count !== 1 ? 's' : '') + '</span></div>';
}

/* The phone's More menu: a shell menu of the page's secondary actions. Each item names a whitelisted action, so a stray value in
   the markup can never run anything else. Stocks builds it here, Crypto and Cash carry the same markup in index.html. */
const MORE_MENU_ACTIONS = {
  exportHoldingsCSV:   () => exportHoldingsCSV(),
  refreshStockPrices:  () => refreshStockPrices(),
  refreshCryptoPrices: () => refreshCryptoPrices(),
  exportCryptoCSV:     () => exportCryptoCSV(),
  refreshFx:           () => refreshFx()
};
function moreMenuPick(name){
  const run = Object.prototype.hasOwnProperty.call(MORE_MENU_ACTIONS, name) ? MORE_MENU_ACTIONS[name] : null;
  closeShellMenus(true);   // focus goes back to More before the action runs
  if (run) run();
}

function _moreMenuHtml(key, items){
  const k = kjrEscape(key);
  return '<div class="menu-wrap">'
    + '<button type="button" class="btn m-act" id="more-btn-' + k + '" data-menu-btn="more-' + k + '" data-click="toggleShellMenu" data-a0="more-' + k + '" aria-haspopup="menu" aria-expanded="false" aria-controls="more-menu-' + k + '" aria-label="More actions"><span aria-hidden="true">⋯</span> More</button>'
    + '<div class="shell-menu more-menu" id="more-menu-' + k + '" role="menu" aria-label="More actions" hidden>'
    + items.map(it => '<button type="button" class="menu-item" role="menuitem" tabindex="-1" data-click="moreMenuPick" data-a0="' + kjrEscape(it.action) + '"><span>' + kjrEscape(it.label) + '</span></button>').join('')
    + '</div></div>';
}

/* A chip is a native select, so it keeps its keyboard and screen reader behaviour, styled as a pill. on = it is changing the list. */
function _chipSelectHtml(id, label, action, optionsHtml, on, extraClass){
  return '<select id="' + id + '" class="chip-sel' + (extraClass ? ' ' + extraClass : '') + (on ? ' is-on' : '') + '" data-change="' + action + '" aria-label="' + kjrEscape(label) + '">' + optionsHtml + '</select>';
}

/* The Sort chip's choices. Each is a column key and a direction, the same state the sortable table headers write
   (DB.settings.stocksSort). A sort set from a desktop header that is not in this list gets a choice of its own so the chip never lies. */
const STOCK_SORT_CHIPS = [
  ['', 'Sort: Default'],
  ['symbol:asc', 'Sort: Symbol A to Z'],
  ['symbol:desc', 'Sort: Symbol Z to A'],
  ['mv:desc', 'Sort: Value, high to low'],
  ['mv:asc', 'Sort: Value, low to high'],
  ['plPct:desc', 'Sort: Return, high to low'],
  ['plPct:asc', 'Sort: Return, low to high'],
  ['pl:desc', 'Sort: P&L, high to low'],
  ['pl:asc', 'Sort: P&L, low to high']
];
function _stockSortChipOptions(pref){
  const key = pref && pref.key, dir = pref && pref.dir;
  const known = !!(key && dir && Object.prototype.hasOwnProperty.call(STOCK_SORT_VALS, key) && (dir === 'asc' || dir === 'desc'));
  const cur = known ? key + ':' + dir : '';
  const opts = STOCK_SORT_CHIPS.slice();
  if (cur && !opts.some(o => o[0] === cur)) opts.push([cur, 'Sort: ' + (STOCK_COL_LABEL[key] || key) + ', ' + (dir === 'asc' ? 'ascending' : 'descending')]);
  return { cur, html: opts.map(o => '<option value="' + kjrEscape(o[0]) + '"' + (o[0] === cur ? ' selected' : '') + '>' + kjrEscape(o[1]) + '</option>').join('') };
}

/* The Sort chip writes the state the sortable headers write. A key the sort table does not know, or a direction that is not
   asc or desc, clears the sort. Same save and repaint as setStockSort, and back to page one. */
function setStockSortTo(key, dir){
  const valid = !!(key && Object.prototype.hasOwnProperty.call(STOCK_SORT_VALS, key) && (dir === 'asc' || dir === 'desc'));
  const next = valid ? { key, dir } : { key:null, dir:null };
  const cur = DB.settings.stocksSort || {};
  if (cur.key === next.key && cur.dir === next.dir) return false;
  DB.settings.stocksSort = next;
  _stocksPage = 0; saveData(); renderStocks();
  return true;
}
function stocksSortPick(value){
  const parts = String(value == null ? '' : value).split(':');
  return setStockSortTo(parts[0], parts[1]);
}

/* A repaint replaces the chip row, so the chip in use keeps focus and the row keeps its scroll position. */
function _chipKeep(host){
  const a = document.activeElement;
  const row = host.querySelector('.chip-row');
  const id = (a && a.id && /^(sfm-|more-btn-)/.test(a.id) && host.contains(a)) ? a.id : '';
  return { id, left: row ? row.scrollLeft : 0 };
}
function _chipRestore(host, keep){
  const row = host.querySelector('.chip-row');
  if (row && keep.left) row.scrollLeft = keep.left;
  if (keep.id){
    const el = document.getElementById(keep.id);
    if (el && el.focus){
      el.focus({ preventScroll:true });
      // Clear coming or going moves the chips along the row, so nudge the one in use back inside it (sideways only, the page stays put).
      if (row && el.getBoundingClientRect){
        const a = el.getBoundingClientRect(), b = row.getBoundingClientRect();
        if (a.right > b.right) row.scrollLeft += a.right - b.right + 18;
        else if (a.left < b.left) row.scrollLeft -= b.left - a.left + 18;
      }
    }
  }
}

/* The CPF chips mirror the three selects in the page head, which stay the one place the filter is held (renderCpf reads them).
   A change on a chip is written to its twin and the history repaints, and every repaint writes the twins back to the chips. */
function cpfChipFilter(el){
  const id = el && el.id ? String(el.id) : '';
  if (id.indexOf('cpfm-filter-') !== 0) return false;
  const main = document.getElementById(id.replace(/^cpfm-/, 'cpf-'));
  if (!main) return false;
  main.value = el.value;
  renderCpf();
  return true;
}
function cpfClearFilters(){
  ['cpf-filter-year', 'cpf-filter-type', 'cpf-filter-account'].forEach(id => { const s = document.getElementById(id); if (s) s.value = ''; });
  renderCpf();
}
function _syncCpfChips(years, fYear, fType, fAcc, hasHistory){
  const row = document.getElementById('cpf-chips');
  const yr = document.getElementById('cpfm-filter-year');
  const ty = document.getElementById('cpfm-filter-type');
  const ac = document.getElementById('cpfm-filter-account');
  const clear = document.getElementById('cpfm-clear');
  if (yr){
    yr.innerHTML = '<option value="">All years</option>' + years.map(y => '<option value="' + kjrEscape(y) + '">' + kjrEscape(y) + '</option>').join('');
    yr.value = fYear;
  }
  if (ty) ty.value = fType;
  if (ac) ac.value = fAcc;
  [[yr, fYear], [ty, fType], [ac, fAcc]].forEach(pair => { if (pair[0]) pair[0].classList.toggle('is-on', !!pair[1]); });
  if (clear) clear.hidden = !(fYear || fType || fAcc);
  if (row) row.hidden = !hasHistory;
}


/* ─── CSV helpers ─────────────────────────────────────────────────────── */
function downloadCSV(filename, headers, rows){
  // CSV-injection guard: a cell starting with =, +, -, or @ is interpreted as
  // a formula by Excel/Sheets on open. Prefix with a single quote to force
  // text (Excel/Sheets both strip a leading ' when displaying, standard
  // CSV-injection mitigation). Runs BEFORE the existing quote/comma/newline
  // escaping so a formula-looking value that also contains a comma still
  // gets both protections.
  const esc = v => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s;
    s = s.replace(/"/g,'""');
    return /[",\n]/.test(s) ? '"'+s+'"' : s;
  };
  const lines = [headers.map(esc).join(',')].concat(rows.map(r => r.map(esc).join(',')));
  const blob = new Blob(['﻿' + lines.join('\r\n')], { type:'text/csv;charset=utf-8' });
  const a = Object.assign(document.createElement('a'), { href:URL.createObjectURL(blob), download:filename });
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function exportHoldingsCSV(){
  if (!_lastStockRows.length){ showToast('No holdings to export'); return; }
  const headers = ['Symbol','Market','Sector','Shares','Avg Cost (SGD)','Cost Basis (SGD)','Price (SGD)','Market Value (SGD)','P&L (SGD)','P&L %','Dividend/yr (SGD)','Yield on Cost %','Weight %'];
  const rows = _lastStockRows.map(r => [
    r.s.symbol,
    r.s.market,
    r.s.sector || '',
    r.shares,
    r.avgCost != null ? sgdOrNull(r.avgCost, r.ccy) : '',
    r.cost != null ? r.cost : '',
    r.priceSgd != null ? r.priceSgd : '',
    r.mv != null ? r.mv : '',
    r.pl != null ? r.pl : '',
    r.plPct != null ? r.plPct.toFixed(2) : '',
    r.divAnnualSgd != null ? r.divAnnualSgd : '',
    r.divYoc != null ? r.divYoc.toFixed(2) : '',
    r.weight != null ? r.weight.toFixed(2) : ''
  ]);
  downloadCSV('kujira-holdings-' + _isoDateSG(new Date()) + '.csv', headers, rows);
}

function exportLedgerCSV(){
  const stocks = DB.stocks || [];
  const txns = (DB.stockTxns || []).slice().sort((a,b) => String(b.date||'').localeCompare(String(a.date||'')));
  if (!txns.length){ showToast('No trades to export'); return; }
  const symbolOf = id => { const s = stocks.find(x => x.id === id); return s ? s.symbol : ''; };
  const ccyOf    = id => { const s = stocks.find(x => x.id === id); return s ? (s.currency || (s.market === 'SGX' ? 'SGD' : 'USD')) : 'SGD'; };
  const headers = ['Date','Symbol','Side','Shares','Price (SGD)','Fees (SGD)','Value (SGD)','Notes'];
  const rows = txns.map(t => {
    const ccy   = ccyOf(t.stockId);
    const qty   = Number(t.shares) || 0;
    const px    = Number(t.price)  || 0;
    const fees  = Number(t.fees)   || 0;
    const gross = px * qty;
    const value = t.side === 'sell' ? gross - fees : gross + fees;
    return [
      t.date,
      symbolOf(t.stockId),
      t.side,
      qty,
      sgdOrNull(px, ccy),
      fees ? sgdOrNull(fees, ccy) : '',
      sgdOrNull(value, ccy),
      t.notes || ''
    ];
  });
  downloadCSV('kujira-trades-' + _isoDateSG(new Date()) + '.csv', headers, rows);
}

/* ─── IBKR CSV import ───────────────────────────────────────────────────
   ibkrFileSelected: FileReader entry point, reads the .csv then shows preview.
   ibkrShowPreview:  renders the preview modal (summary + scrollable table).
   ibkrConfirmImport: commits new trades (and new-stock stubs) then closes.   */
function ibkrFileSelected(input){
  const file = input.files && input.files[0];
  if (!file) return;
  input.value = ''; // reset so the same file can be re-selected
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const rows    = parseCSV(e.target.result);
      const { trades, skipped } = ibkrExtractTrades(rows);
      if (!trades.length){ showToast('No eligible trades found in this file', 'error'); return; }
      const matched = ibkrMatchTrades(trades, DB.stocks || [], DB.stockTxns || []);
      ibkrShowPreview(matched, skipped);
    } catch (err) {
      showToast('Parse error: ' + err.message, 'error');
    }
  };
  reader.readAsText(file);
}

function ibkrShowPreview(matched, skippedCount){
  const newTrades   = matched.filter(t => t.status === 'new');
  const dupTrades   = matched.filter(t => t.status === 'dup');
  const newStocks   = matched.filter(t => t.status === 'new-stock');
  const totalCount  = matched.length + skippedCount;
  const LARGE_WARN  = (DB.stockTxns || []).length + newTrades.length > 300;

  const chipCls = { 'new':'pos', 'dup':'muted', 'new-stock':'warn' };
  const chipLbl = { 'new':'new', 'dup':'dup', 'new-stock':'new stock' };

  const chipTitle = { 'dup':'Matches a trade already in the ledger. Skipped unless you tick it (e.g. two identical trades on the same day).' };
  const tableRows = matched.map((t, idx) => {
    const ccySym = t.currency === 'SGD' ? 'S$' : 'US$';
    const ccy    = t.currency || 'USD';
    const ccyMismatch = t.stockId && (() => {
      const s = (DB.stocks || []).find(x => x.id === t.stockId);
      return s && (s.currency || (s.market === 'SGX' ? 'SGD' : 'USD')) !== ccy;
    })();
    // Dups are skipped by default, but a checkbox lets the user force-import a
    // genuine repeat trade (same symbol/date/side/size/price) rather than lose it.
    const statusCell = t.status === 'dup'
      ? `<label class="ibkr-dup-opt" title="${kjrEscape(chipTitle.dup)}"><input type="checkbox" data-ibkr-dup="${idx}"> <span class="tag muted">possible dup</span></label>`
      : `<span class="tag ${chipCls[t.status]}" ${chipTitle[t.status] ? 'title="' + kjrEscape(chipTitle[t.status]) + '"' : ''}>${chipLbl[t.status]}</span>`;
    return `<tr${ccyMismatch ? ' class="warn-row"' : ''}>
      <td class="tl">${kjrEscape(fmtDateSG(t.date))}</td>
      <td class="tl">${kjrEscape(t.symbol)}</td>
      <td class="tl"><span class="tag ${t.side === 'sell' ? 'neg' : 'pos'}">${t.side.toUpperCase()}</span></td>
      <td class="num">${t.shares}</td>
      <td class="num">${ccySym}${t.price.toFixed(4)}</td>
      <td class="num muted">${t.fees ? ccySym + t.fees.toFixed(2) : '—'}</td>
      <td class="tl">${statusCell}${ccyMismatch ? ' <span class="ico-warn" role="img" aria-label="Currency mismatch" title="Currency mismatch">' + WARN_ICON + '</span>' : ''}</td>
    </tr>`;
  }).join('');

  const warnHtml = LARGE_WARN
    ? `<div class="alert alert-warn" style="margin:.5rem 1rem">Large ledgers may exceed the cloud sync size cap (~300 trades).</div>`
    : '';

  // The shared .modal table.holdings rule in index.html lifts the holdings grid's 760px floor for a table in a modal, so the Status column, which holds the dup tick box, is not cut off. The wrapper still scrolls sideways when the columns are wider than it, as on a phone.
  const overlay = document.getElementById('ibkr-preview-overlay');
  const html = `
    <div class="modal" style="max-width:700px;width:95vw">
      <div class="modal-head"><h3>IBKR import preview</h3></div>
      <div class="modal-body" style="padding:1rem">
        <p style="margin:0 0 .75rem">Found <strong>${matched.length}</strong> trades
          (${totalCount} in file, ${skippedCount} non-equity/ClosedLot skipped):
          <span class="tag pos">${newTrades.length} new</span>
          <span class="tag muted">${dupTrades.length} dup</span>
          <span class="tag warn">${newStocks.length} new stock</span>
        </p>
        ${warnHtml}
        <div class="tbl-wrap" style="max-height:340px;overflow-y:auto">
          <table class="holdings" style="font-size:.8rem">
            <thead><tr>
              <th class="tl">Date</th><th class="tl">Symbol</th><th class="tl">Side</th>
              <th>Shares</th><th>Price</th><th>Fees</th><th>Status</th>
            </tr></thead>
            <tbody>${tableRows}</tbody>
          </table>
        </div>
        ${dupTrades.length ? '<p style="margin:.5rem 0 0;font-size:.8rem;color:var(--tx2)">Duplicates are skipped by default. Tick one to import it anyway, e.g. two genuinely identical trades on the same day.</p>' : ''}
        ${newStocks.length ? '<p style="margin:.5rem 0 0;font-size:.8rem;color:var(--tx2)">New stocks will be created as stubs, add sector, cost currency, and notes after import.</p>' : ''}
      </div>
      <div class="modal-foot" style="padding:.75rem 1rem;display:flex;gap:.5rem;justify-content:flex-end">
        <button class="btn btn-ghost" data-click="closeIbkrPreview">Cancel</button>
        <button class="btn btn-primary" data-click="ibkrConfirmImport" ${newTrades.length + newStocks.length + dupTrades.length === 0 ? 'disabled' : ''}>
          Import ${newTrades.length + newStocks.length} trade${newTrades.length + newStocks.length !== 1 ? 's' : ''}
        </button>
      </div>
    </div>`;

  // Store matched set on the overlay for ibkrConfirmImport to read
  overlay.dataset.matched = JSON.stringify(matched);
  overlay.innerHTML = html;
  overlay.classList.add('open');
}

let _ibkrImportInFlight = false;
async function ibkrConfirmImport(){
  if (denyReadonlyMutation('IBKR import')) return false;
  if (_ibkrImportInFlight) return false;
  _ibkrImportInFlight = true;
  const overlay = document.getElementById('ibkr-preview-overlay');
  let matched;
  try { matched = JSON.parse(overlay.dataset.matched || '[]'); } catch(_){ matched = []; }
  // Read which dup rows the user opted to force-import, BEFORE tearing down the
  // overlay (its DOM, and the checkbox state, disappear on close).
  const forcedDupIdx = new Set(
    Array.from(overlay.querySelectorAll('input[data-ibkr-dup]:checked'))
      .map(el => Number(el.getAttribute('data-ibkr-dup')))
  );
  // Prices and fees use the holding's cost currency. Do not relabel a
  // broker fill merely because its symbol matches a holding with other units.
  const newCurrencies = new Map();
  for (let idx = 0; idx < matched.length; idx++) {
    const t = matched[idx];
    if (t.status === 'dup' && !forcedDupIdx.has(idx)) continue;
    if (!['new', 'new-stock', 'dup'].includes(t.status)) continue;
    const sourceCurrency = String(t.currency || (t.market === 'SGX' ? 'SGD' : 'USD')).toUpperCase();
    const stock = (DB.stocks || []).find(s => s.id === t.stockId);
    const costCurrency = stock
      ? String(stock.currency || (stock.market === 'SGX' ? 'SGD' : 'USD')).toUpperCase()
      : (newCurrencies.get(t.symbol) || sourceCurrency);
    if (sourceCurrency !== costCurrency) {
      _ibkrImportInFlight = false;
      showToast('Import stopped: ' + t.symbol + ' trades are in ' + sourceCurrency + ', but the holding uses ' + costCurrency + '. Enter these trades manually using prices and fees converted to the holding currency. No trades were added.', 'error');
      return false;
    }
    if (!stock) newCurrencies.set(t.symbol, sourceCurrency);
  }
  overlay.classList.remove('open');

  // QA #Med-6: unlike insuranceImportConfirm (one pushUndo() before its batch
  // loop), this import had no undo snapshot at all, a bad IBKR file could not
  // be reversed. One snapshot before both loops below covers the whole batch
  // (new stock stubs + trades) as a single undo step, same pattern.
  pushUndo();

  const now = new Date().toISOString();
  let addedTrades = 0, addedStocks = 0, rejected = 0;

  // Create stubs for new-stock entries (unique by symbol)
  const newStockSymbols = {};
  matched.filter(t => t.status === 'new-stock').forEach(t => {
    if (newStockSymbols[t.symbol]) return;
    const stub = {
      id: uid('stocks'), symbol: t.symbol,
      market: t.market || 'US',
      currency: t.currency || 'USD',
      shares: 0, avgCost: 0,
      notes: 'Auto-created from IBKR import',
      createdAt: now, updatedAt: now
    };
    newStockSymbols[t.symbol] = stub.id;
    (DB.stocks = DB.stocks || []).push(stub);
    addedStocks++;
  });

  // Commit new trades, plus any dup rows the user explicitly ticked. Defence
  // in depth: shares/price/fees must be finite and non-negative even though
  // ibkrExtractTrades already Math.abs()'s them, since this same commit path
  // reads from a JSON blob stashed on the DOM (overlay.dataset.matched) that
  // could in principle be tampered with or extended by a future importer.
  matched.forEach((t, idx) => {
    if (t.status === 'dup' && !forcedDupIdx.has(idx)) return;   // skip un-ticked dups
    if (t.status === 'new-stock' || t.status === 'new' || (t.status === 'dup' && forcedDupIdx.has(idx))){
      const stockId = t.stockId || newStockSymbols[t.symbol];
      if (!stockId) return;
      const shares = Number(t.shares), price = Number(t.price), fees = Number(t.fees) || 0;
      if (!isFinite(shares) || shares < 0 || !isFinite(price) || price < 0 || !isFinite(fees) || fees < 0){
        rejected++; return;
      }
      (DB.stockTxns = DB.stockTxns || []).push({
        id: uid('stockTxns'), stockId,
        date: t.date, side: t.side,
        shares, price, fees,
        cashAccountId: '', notes: '', createdAt: now, updatedAt: now
      });
      addedTrades++;
    }
  });

  let saved = false;
  try { saved = await Promise.resolve(saveData()); }
  finally { _ibkrImportInFlight = false; }
  renderAll();
  if (saved) showToast(`Imported ${addedTrades} trade${addedTrades !== 1 ? 's' : ''}${addedStocks ? ' + ' + addedStocks + ' new stock' + (addedStocks !== 1 ? 's' : '') : ''}${rejected ? ', ' + rejected + ' rejected (invalid shares/price)' : ''}`);
  return saved;
}

/* ─── Insurance CSV import (manual SGFinDex mapper) ─────────────────────
   No public SGFinDex API exists for a personal app, so this is a manual
   CSV/paste import mirroring the IBKR preview-then-confirm UX above:
   openInsuranceImport:        opens the modal (file input + paste textarea).
   insuranceImportParse:       feeds either input through the shared parseCSV.
   insuranceImportShowMapper:  column-mapping UI, auto-guessed by header name.
   insuranceImportShowPreview: first 10 sanitised rows + "N ready" count.
   insuranceImportConfirm:     one pushUndo(), batch insert, one saveData().  */

// Policy fields worth importing, in the order they appear in the mapper.
// label is shown in the mapper UI, guessTokens are lower-cased substrings
// matched against each CSV header (case-insensitive contains) to auto-guess
// the column, first match wins.
const INS_IMPORT_FIELDS = [
  { key:'insurer',            label:'Insurer',                 guessTokens:['insurer','company','provider'] },
  { key:'plan',                label:'Plan name',               guessTokens:['plan','product'] },
  { key:'policyNo',            label:'Policy number',           guessTokens:['policy no','policy number','policyno','certificate'] },
  { key:'type',                label:'Type',                    guessTokens:['type','category'] },
  { key:'insured',             label:'Life insured',            guessTokens:['insured','life assured'] },
  { key:'status',              label:'Status',                  guessTokens:['status'] },
  { key:'coverDeath',          label:'Death cover (SGD)',        guessTokens:['death'] },
  { key:'coverTPD',            label:'TPD cover (SGD)',          guessTokens:['tpd','disability cover','total disability'] },
  { key:'coverCI',             label:'Critical illness cover (SGD)', guessTokens:['critical illness','ci cover'] },
  { key:'coverHosp',           label:'Hospital ward',            guessTokens:['ward','hospital'] },
  { key:'coverIncomeMonthly',  label:'Disability income (monthly, SGD)', guessTokens:['disability income','income benefit'] },
  { key:'coverLTCMonthly',     label:'Long-term care (monthly, SGD)', guessTokens:['ltc','long-term care','long term care'] },
  { key:'premium',             label:'Premium (per payment)',    guessTokens:['premium'] },
  { key:'premiumFreq',         label:'Frequency',                guessTokens:['frequency','freq'] },
  { key:'premiumMode',         label:'Paid from',                guessTokens:['paid from','payment mode','mode'] },
  { key:'premiumDue',          label:'Next premium / renewal date', guessTokens:['due','renewal','next premium'] },
  { key:'cashValue',           label:'Cash / surrender value (SGD)', guessTokens:['cash value','surrender'] },
  { key:'beneficiary',         label:'Nominee(s)',               guessTokens:['beneficiary','nominee'] },
  { key:'notes',               label:'Notes',                    guessTokens:['notes','remarks'] }
];
const INS_IMPORT_SKIP = '__skip__'; // sentinel for "— skip —", never a real header string

function openInsuranceImport(){
  const overlay = document.getElementById('ins-import-overlay');
  overlay.innerHTML = `
    <div class="modal" style="max-width:520px;width:95vw">
      <div class="modal-head"><h3>Import policies from CSV</h3></div>
      <div class="modal-body" style="padding:1rem">
        <p class="hint" style="margin:0 0 10px">No public SGFinDex API exists for personal apps, so export your SGFinDex / insurer CSV and either upload or paste it below. First row must be headers.</p>
        <div class="form-group">
          <label class="lbl">Upload CSV file</label>
          <input type="file" id="ins-import-file-input" accept=".csv" data-change="insImportFileSelected">
        </div>
        <div class="form-group" style="margin-top:10px">
          <label class="lbl">…or paste CSV text</label>
          <textarea class="fi" id="ins-import-paste" rows="6" placeholder="Insurer,Plan,Type,Death Cover..."></textarea>
        </div>
      </div>
      <div class="modal-foot" style="padding:.75rem 1rem;display:flex;gap:.5rem;justify-content:flex-end">
        <button class="btn btn-ghost" data-click="closeInsuranceImport">Cancel</button>
        <button class="btn btn-primary" data-click="insImportParsePaste">Continue</button>
      </div>
    </div>`;
  overlay.classList.add('open');
}
function closeInsuranceImport(){
  const overlay = document.getElementById('ins-import-overlay');
  overlay.classList.remove('open');
  overlay.innerHTML = '';
  _insImportRows = null; _insImportHeaders = null;
}

// Module-level parsed state, read across the mapper -> preview -> confirm
// steps (mirrors overlay.dataset.matched in the IBKR flow, kept as plain
// variables here since the payload can include free-text notes that would
// need re-escaping through a dataset round-trip).
let _insImportHeaders = null;
let _insImportRows = null;

function insImportFileSelected(input){
  const file = input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = e => { try { _insuranceImportParseText(String(e.target.result || '')); } catch(err){ showToast('Parse error: ' + err.message, 'error'); } };
  reader.readAsText(file);
}
function insImportParsePaste(){
  const ta = document.getElementById('ins-import-paste');
  const text = ta ? ta.value : '';
  if (!text.trim()){ showToast('Choose a file or paste CSV text', 'error'); return; }
  try { _insuranceImportParseText(text); } catch(err){ showToast('Parse error: ' + err.message, 'error'); }
}
function _insuranceImportParseText(text){
  const rows = parseCSV(text); // kjr-core global, RFC4180-ish
  if (!rows.length){ showToast('No rows found in this CSV', 'error'); return; }
  _insImportHeaders = rows[0].map(h => String(h || '').trim());
  _insImportRows = rows.slice(1).filter(r => r.some(c => String(c || '').trim() !== ''));
  if (!_insImportRows.length){ showToast('No data rows found (only a header row)', 'error'); return; }
  insuranceImportShowMapper();
}

/* Fuzzy header match: case-insensitive contains, first header containing any
   of the field's guessTokens wins; "— skip —" (INS_IMPORT_SKIP) otherwise. */
function _guessInsImportColumn(field, headers){
  const low = headers.map(h => h.toLowerCase());
  for (const tok of field.guessTokens){
    const idx = low.findIndex(h => h.indexOf(tok) > -1);
    if (idx > -1) return idx;
  }
  return -1;
}

function insuranceImportShowMapper(){
  const headers = _insImportHeaders || [];
  const guesses = INS_IMPORT_FIELDS.map(f => _guessInsImportColumn(f, headers));
  const overlay = document.getElementById('ins-import-overlay');
  const rowsHtml = INS_IMPORT_FIELDS.map((f, i) => {
    const guessIdx = guesses[i];
    const opts = [`<option value="${INS_IMPORT_SKIP}">— skip —</option>`]
      .concat(headers.map((h, hi) => `<option value="${hi}"${hi === guessIdx ? ' selected' : ''}>${kjrEscape(h)}</option>`))
      .join('');
    return `<div class="form-group" style="margin-bottom:8px"><label class="lbl">${kjrEscape(f.label)}</label>
      <select class="fi" data-ins-map-key="${f.key}">${opts}</select></div>`;
  }).join('');
  overlay.innerHTML = `
    <div class="modal" style="max-width:560px;width:95vw">
      <div class="modal-head"><h3>Map CSV columns</h3></div>
      <div class="modal-body" style="padding:1rem;max-height:60vh;overflow-y:auto">
        <p class="hint" style="margin:0 0 10px">${_insImportRows.length} row${_insImportRows.length !== 1 ? 's' : ''} found. Match each field to a column, or leave it as "— skip —".</p>
        ${rowsHtml}
      </div>
      <div class="modal-foot" style="padding:.75rem 1rem;display:flex;gap:.5rem;justify-content:flex-end">
        <button class="btn btn-ghost" data-click="closeInsuranceImport">Cancel</button>
        <button class="btn btn-primary" data-click="insuranceImportShowPreview">Preview</button>
      </div>
    </div>`;
  overlay.classList.add('open');
}

/* Reads the current mapper selects into { fieldKey: colIndex|null }. */
function _readInsImportMapping(){
  const overlay = document.getElementById('ins-import-overlay');
  const map = {};
  overlay.querySelectorAll('[data-ins-map-key]').forEach(sel => {
    const key = sel.getAttribute('data-ins-map-key');
    const val = sel.value;
    map[key] = (val === INS_IMPORT_SKIP || val === '') ? null : Number(val);
  });
  return map;
}

/* Sanitises one mapped CSV row into a policy-shaped object through the SAME
   rules entityModalSave applies: numbers via kjrSafeNumber, selects validated
   against the schema's own allowed values (fallback to the field default),
   dates must match the calendar-valid ISO shape or blank, strings via
   kjrSafeString. Returns null when the row has no usable insurer, the one
   field every policy needs to be worth keeping. */
function _sanitiseInsImportRow(rawRow, mapping){
  const schema = ENTITY_SCHEMAS.insurance;
  const cell = key => {
    const idx = mapping[key];
    return (idx == null) ? '' : String(rawRow[idx] != null ? rawRow[idx] : '').trim();
  };
  const item = {};
  schema.fields.forEach(f => {
    if (!(f.key in mapping)) return; // fields not offered in the mapper (e.g. docUrl) stay unset
    const raw = cell(f.key);
    if (f.type === 'number'){
      item[f.key] = raw === '' ? null : kjrSafeNumber(raw);
    } else if (f.type === 'select'){
      const optList = f.optionsFn ? (f.optionsFn() || []) : (f.options || []);
      const allowed = optList.map(o => String(Array.isArray(o) ? o[0] : o));
      item[f.key] = allowed.includes(raw) ? raw : (f.default || allowed[0] || '');
    } else if (f.type === 'date'){
      item[f.key] = (raw && kjrValidDate(raw)) ? raw : '';
    } else if (f.type === 'textarea'){
      item[f.key] = kjrSafeString(raw, 5000);
    } else {
      item[f.key] = kjrSafeString(raw, 120);
    }
  });
  if (!item.insurer) return null; // no usable insurer: not worth keeping
  return Object.assign({}, schema.defaults, item);
}

function insuranceImportShowPreview(){
  const mapping = _readInsImportMapping();
  if (Object.values(mapping).every(v => v == null)){ showToast('Map at least one column', 'error'); return; }
  const sanitised = (_insImportRows || []).map(r => _sanitiseInsImportRow(r, mapping));
  const ready = sanitised.filter(Boolean);
  const skipped = sanitised.length - ready.length;
  _insImportReady = ready; // stashed for insuranceImportConfirm

  const previewRows = ready.slice(0, 10).map(p => `<tr>
    <td class="tl">${kjrEscape(p.insurer||'')}</td>
    <td class="tl">${kjrEscape(p.plan||'')}</td>
    <td class="tl">${kjrEscape(p.type||'')}</td>
    <td class="num">${p.coverDeath!=null?fmt(Number(p.coverDeath),{dp:0}):'—'}</td>
    <td class="num">${p.premium!=null?fmt(Number(p.premium),{dp:0}):'—'}</td>
  </tr>`).join('');

  // The shared .modal table.holdings rule in index.html lifts the holdings grid's 760px floor for a table in a modal, so the Premium column is not cut off. The wrapper still scrolls sideways when the columns are wider than it, as on a phone.
  const overlay = document.getElementById('ins-import-overlay');
  overlay.innerHTML = `
    <div class="modal" style="max-width:640px;width:95vw">
      <div class="modal-head"><h3>Import preview</h3></div>
      <div class="modal-body" style="padding:1rem">
        <p style="margin:0 0 .75rem"><strong>${ready.length}</strong> row${ready.length !== 1 ? 's' : ''} ready to import${skipped ? ` <span class="tag muted">${skipped} skipped (no insurer)</span>` : ''}</p>
        ${ready.length ? `<div class="tbl-wrap" style="max-height:320px;overflow-y:auto"><table class="holdings" style="font-size:.8rem">
          <thead><tr><th class="tl">Insurer</th><th class="tl">Plan</th><th class="tl">Type</th><th>Death cover</th><th>Premium</th></tr></thead>
          <tbody>${previewRows}</tbody>
        </table></div>
        ${ready.length > 10 ? `<p class="hint" style="margin:.5rem 0 0">Showing the first 10 of ${ready.length}.</p>` : ''}` : ''}
      </div>
      <div class="modal-foot" style="padding:.75rem 1rem;display:flex;gap:.5rem;justify-content:flex-end">
        <button class="btn btn-ghost" data-click="insuranceImportShowMapper">Back</button>
        <button class="btn btn-primary" data-click="insuranceImportConfirm" ${ready.length ? '' : 'disabled'}>Import ${ready.length} polic${ready.length === 1 ? 'y' : 'ies'}</button>
      </div>
    </div>`;
  overlay.classList.add('open');
}
let _insImportReady = null;
let _insuranceImportInFlight = false;

/* Commits the whole batch as ONE undo step: pushUndo() once before the loop,
   one saveData()/renderAll() after, so Ctrl+Z reverses the entire import in
   a single action rather than row-by-row. */
async function insuranceImportConfirm(){
  if (denyReadonlyMutation('Insurance import')) return false;
  const ready = _insImportReady || [];
  if (!ready.length || _insuranceImportInFlight) return false;
  _insuranceImportInFlight = true;
  pushUndo();
  const now = new Date().toISOString();
  ready.forEach(p => {
    const item = Object.assign({ id: uid('insurance') }, p);
    if (ENTITY_SCHEMAS.insurance.afterRead) ENTITY_SCHEMAS.insurance.afterRead(item); // currency SGD + updatedAt
    item.createdAt = now;
    (DB.insurance = DB.insurance || []).push(item);
  });
  const skipped = (_insImportRows || []).length - ready.length;
  let saved = false;
  try { saved = await Promise.resolve(saveData()); }
  finally { _insuranceImportInFlight = false; }
  if (!saved) {
    if (_insImportReady === ready) {
      closeInsuranceImport();
      _insImportReady = null;
    }
    renderAll();
    return false;
  }
  if (_insImportReady === ready) closeInsuranceImport();
  renderAll();
  showToast(`Imported ${ready.length} polic${ready.length === 1 ? 'y' : 'ies'}${skipped ? ' (' + skipped + ' skipped)' : ''}`, 'success');
  if (_insImportReady === ready) _insImportReady = null;
  return true;
}

/* Compute the per-holding rows that BOTH the Holdings table and the Custom
   Chart Builder read, so the two always agree on every number. Pure over
   DB.stocks plus the price/FX caches (no DOM), sets _stockChartRows, and
   returns the rows. Safe to call from any tab — the builder now lives on the
   Dashboard, so it cannot rely on renderStocks having run first. */
function buildStockChartRows(){
  const list = DB.stocks || [];
  let totMv = 0;
  const rows = list.map(s => {
    const ysym  = yahooSymbol(s);
    const px    = DB._priceCache[ysym] || null;
    const ccy   = s.currency || (s.market === 'SGX' ? 'SGD' : 'USD');
    const derived = deriveStockPosition(s.id);
    const shares  = derived ? derived.shares  : (s.shares  || 0);
    const avgCost = derived ? derived.avgCost : (s.avgCost || 0);
    let fxMissing = false;
    let realisedSgd = null;
    if (derived){
      const realised = sgdOrNull(derived.realisedPL, ccy);
      if (realised == null){ fxMissing = Number(derived.realisedPL) !== 0; }
      else realisedSgd = roundMoney(realised);
    }
    const costNative = shares * avgCost;
    const costSgd = sgdOrNull(costNative, ccy);
    const cost = costSgd == null ? (Number(costNative) === 0 ? 0 : null) : roundMoney(costSgd);
    if (costSgd == null && Number(costNative) !== 0) fxMissing = true;
    let priceSgd = null, mv = null, pl = null, plPct = null, stale = true, priceCcy = null;
    let changeSgd = null, prevCloseSgd = null;
    if (px && px.price != null){
      const pxCcy = px.currency || ccy;
      priceCcy = pxCcy;
      priceSgd = sgdOrNull(px.price, pxCcy);
      if (priceSgd == null){
        fxMissing = Number(px.price) !== 0 || fxMissing;
      } else {
        mv  = roundMoney(priceSgd * shares);
        if (cost != null){
          pl  = roundMoney(mv - cost);
          plPct = safeRatio(pl, cost);
        }
      }
      stale = isStale(px.fetchedAt, 24);
      if (px.change != null){
        const change = sgdOrNull(px.change, pxCcy);
        if (change == null) fxMissing = Number(px.change) !== 0 || fxMissing;
        else changeSgd = roundMoney(change * shares);
      }
      if (px.previousClose != null){
        const previous = sgdOrNull(px.previousClose, pxCcy);
        if (previous == null) fxMissing = Number(px.previousClose) !== 0 || fxMissing;
        else prevCloseSgd = previous;
      }
    }
    const dps = Number(s.divPerShare) || 0;
    let divAnnualSgd = null, divYoc = null, divYieldCur = null;
    if (dps > 0 && shares){
      const dividend = sgdOrNull(shares * dps, ccy);
      if (dividend == null){
        fxMissing = true;
      } else {
        divAnnualSgd = roundMoney(dividend);
        if (cost != null) divYoc = safeRatio(divAnnualSgd, cost);
        if (mv != null) divYieldCur = safeRatio(divAnnualSgd, mv);
      }
    }
    let extLine = '';
    if (px && px.extendedKind && px.extendedPrice != null){
      const extCls = (px.extendedChange || 0) >= 0 ? 'pos' : 'neg';
      const elabel = px.extendedKind === 'pre' ? 'Pre' : 'Post';
      const pctTxt = px.extendedChangePct != null ? ' ' + fmtPct(px.extendedChangePct) : '';
      extLine = `<div class="px-ext"><span class="px-ext-tag">${elabel}</span> ${fmtSgdOrNative(px.extendedPrice, priceCcy)}<span class="${extCls}">${pctTxt}</span></div>`;
    }
    if (mv != null) totMv += mv;
    return { s, ysym, px, ccy, cost, mv, pl, plPct, stale, priceCcy, priceSgd, shares, avgCost, derived,
             realisedSgd, changeSgd, prevCloseSgd, divAnnualSgd, divYoc, divYieldCur, extLine, fxMissing, weight:null };
  });
  totMv = roundMoney(totMv);
  rows.forEach(r => { if (r.mv != null && totMv > 0) r.weight = safeRatio(r.mv, totMv); });
  _stockChartRows = rows;
  return rows;
}

function renderStocks(){
  setRenderCcy('stocks');
  const list = DB.stocks || [];
  const bodyEl = document.getElementById('stocks-body');
  const sumEl  = document.getElementById('stocks-summary');
  if (!bodyEl) return;

  // Empty state
  if (!list.length){
    _sfText = 'No prices yet'; _sfCls = '';
    sumEl.innerHTML = '';
    bodyEl.innerHTML = `<div class="card">
      <div class="card-head"><h3>Holdings</h3><button class="btn btn-primary btn-sm" data-click="openEntity" data-a0="stocks">＋ Add stock</button></div>
      <div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('stocks')}</div><div class="empty-title">No stocks yet</div><div class="empty-sub">Click <b>Add stock</b> to record your first position. SGX tickers are auto-suffixed with .SI for Yahoo Finance.</div><button class="btn btn-primary" data-click="openEntity" data-a0="stocks" style="margin-top:14px">＋ Add stock</button></div></div></div>`;
    _lastStockRows = [];
    _stockChartRows = [];
    renderWatchlist(); // the watchlist stands on its own, even with no holdings
    renderBoard();     // Watchlist+ board mirrors the same tickers
    renderDividendTimeline([]);
    return;
  }

  // Rows are built by the shared builder so the Holdings table and the Custom
  // Chart Builder always read identical numbers. Summary totals + state flags
  // are then derived from those rows in a single pass.
  const rows = buildStockChartRows();
  let totCost = 0, totMv = 0, totRealised = 0, totDivAnnual = 0,
      anyPriceMissing = false, anyFxMissing = false, anyPriced = false, anyDerived = false, anyDiv = false, anyCostMissing = false;
  rows.forEach(r => {
    if (r.cost == null) anyCostMissing = true;
    else totCost += r.cost;
    if (r.mv != null){ totMv += r.mv; anyPriced = true; } else { anyPriceMissing = true; }
    if (r.realisedSgd != null) totRealised += r.realisedSgd;
    if (r.derived) anyDerived = true;
    if (r.divAnnualSgd != null){ totDivAnnual += r.divAnnualSgd; anyDiv = true; }
    if (r.fxMissing) anyFxMissing = true;
  });
  totCost = roundMoney(totCost); totMv = roundMoney(totMv);
  totRealised = roundMoney(totRealised); totDivAnnual = roundMoney(totDivAnnual);

  // Build sector options with current selection marked — used in the Holdings card-head.
  const sectorOpts = GICS_SECTOR_OPTIONS
    .filter(o => o[0])
    .map(o => `<option value="${kjrEscape(o[0])}"${_stocksFilter.sector===o[0]?' selected':''}>${kjrEscape(o[1])}</option>`)
    .join('');
  const anyFilter = _stocksFilter.market || _stocksFilter.sector;

  // Apply filter — summary cards always use the FULL rows (portfolio-wide).
  let filteredRows = rows;
  if (_stocksFilter.market) filteredRows = filteredRows.filter(r => r.s.market === _stocksFilter.market);
  if (_stocksFilter.sector) filteredRows = filteredRows.filter(r => r.s.sector === _stocksFilter.sector);

  // Filtered totals — used by the tfoot row so the footer always matches the visible set.
  let fTotCost=0, fTotMv=0, fTotRealised=0, fTotDiv=0, fAnyMv=false, fAnyCostMissing=false, fAnyPriceMissing=false;
  filteredRows.forEach(r => {
    if (r.cost == null) fAnyCostMissing = true;
    else fTotCost += r.cost;
    if (r.mv != null){ fTotMv += r.mv; fAnyMv = true; } else fAnyPriceMissing = true;
    if (r.realisedSgd != null) fTotRealised += r.realisedSgd;
    if (r.divAnnualSgd != null) fTotDiv += r.divAnnualSgd;
  });
  fTotCost = roundMoney(fTotCost); fTotMv = roundMoney(fTotMv);
  fTotRealised = roundMoney(fTotRealised); fTotDiv = roundMoney(fTotDiv);
  const fTotPl    = roundMoney(fTotMv - fTotCost);
  const fTotPlPct = safeRatio(fTotPl, fTotCost);

  const showPl = anyPriced && !anyPriceMissing && !anyCostMissing;
  const totPl = roundMoney(totMv - totCost);
  const totPlPct = safeRatio(totPl, totCost);
  const mvSub = anyFxMissing ? 'FX missing, set rate in Settings'
              : anyPriceMissing && anyPriced ? 'some prices missing, refresh'
              : anyPriceMissing ? 'click Refresh prices to populate'
              : '';

  const summaryItems = [
    { label:'Holdings',     value: String(list.length), accent:'accent' },
    { label:'Total cost',   value: anyCostMissing ? '—' : fmtSgdOrNative(totCost, 'SGD', {dp:0}), sub: anyCostMissing ? 'FX missing, set rate in Settings' : '' },
    { label:'Market value', value: anyPriced ? fmtSgdOrNative(totMv, 'SGD', {dp:0}) : '—', accent:'accent', sub: mvSub },
    { label:'Unrealised P&L', value: showPl ? fmtSgdOrNative(totPl, 'SGD', {dp:0}) : '—',
      sub: showPl && totPlPct != null ? fmtPct(totPlPct) : (anyCostMissing ? 'set FX to compute' : (anyPriceMissing ? 'refresh prices to compute' : '')),
      accent: showPl ? (totPl >= 0 ? 'pos' : 'neg') : '' }
  ];
  const anySell = (DB.stockTxns || []).some(t => t.side === 'sell');
  if (anyDerived && anySell){
    summaryItems.push({ label:'Realised P&L', value: fmtSgdOrNative(totRealised, 'SGD', {dp:0}), sub:'from closed trades',
      accent: totRealised >= 0 ? 'pos' : 'neg' });
  }
  if (anyDiv){
    const totDivYoc = safeRatio(totDivAnnual, totCost);
    summaryItems.push({ label:'Dividend income', value: fmtSgdOrNative(totDivAnnual, 'SGD', {dp:0}),
      sub: '<span class="money-chip">' + fmtSgdOrNative(roundMoney(totDivAnnual/12), 'SGD') + ' / mo</span>' + (totDivYoc != null ? ' · ' + totDivYoc.toFixed(2) + '% on cost' : ''),
      accent:'accent' });
  }
  const allocHtml = renderSectorAllocation(rows, anyPriceMissing || anyFxMissing || anyCostMissing);
  sumEl.innerHTML = allocHtml
    ? `<div class="sum-row">${renderSummary(summaryItems)}${allocHtml}</div>`
    : renderSummary(summaryItems);

  // Apply the persisted sort to the filtered set. Null values sort last in both directions.
  const sortPref = DB.settings.stocksSort || {};
  const sortFn = (sortPref.key && sortPref.dir) ? STOCK_SORT_VALS[sortPref.key] : null;
  if (sortFn){
    const dir = sortPref.dir === 'desc' ? -1 : 1;
    filteredRows.sort((a, b) => {
      const va = sortFn(a), vb = sortFn(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (typeof va === 'string' || typeof vb === 'string')
        ? dir * String(va).localeCompare(String(vb))
        : dir * (va - vb);
    });
  }

  // Cache for CSV export (always the FULL filtered set, not just the page).
  _lastStockRows = filteredRows;

  // Pagination: only the visible tbody is paged; summary + tfoot stay full-set.
  const totalRows = filteredRows.length;
  const pageCount = Math.max(1, Math.ceil(totalRows / STOCKS_PAGE_SIZE));
  if (_stocksPage > pageCount - 1) _stocksPage = pageCount - 1;
  if (_stocksPage < 0) _stocksPage = 0;
  const pageRows = totalRows > STOCKS_PAGE_SIZE
    ? filteredRows.slice(_stocksPage * STOCKS_PAGE_SIZE, (_stocksPage + 1) * STOCKS_PAGE_SIZE)
    : filteredRows;

  const dc = displayCcy();
  const cols = orderedStockCols().filter(c => c.visible);
  const ctx = { dc, totMv };
  // First load (a price fetch in flight, no holding priced yet): the figures that would only say "nothing yet" shimmer instead (Step 8b).
  const loading = _pricesLoading(rows.map(r => r.ysym), true, false);
  // Sortable header cell: reserved glyph space so the layout never shifts.
  const thSort = (key, lbl, extraCls) => {
    const active = sortPref.key === key && sortPref.dir;
    const glyph = active ? `<span class="sort-glyph" aria-hidden="true">${sortPref.dir === 'asc' ? '▲' : '▼'}</span>` : '';
    const ariaSort = active ? (sortPref.dir === 'asc' ? 'ascending' : 'descending') : 'none';
    const label = kjrEscape(String(lbl).replace(/<[^>]*>/g, '').trim());
    return `<th class="sortable sortable-button${extraCls || ''}" data-sort-key="${key}" aria-sort="${ariaSort}"><button type="button" class="sort-button" aria-label="Sort by ${label}">${lbl}${glyph}</button></th>`;
  };
  const headCells = cols.map(c => {
    const lbl = typeof c.label === 'function' ? c.label(dc) : c.label;
    const tl  = (c.cls && c.cls.indexOf('tl') > -1) ? ' tl' : '';
    return thSort(c.key, lbl, tl);
  }).join('');

  // Set freshness state before building the card-head so the span renders with correct text/class.
  _sfCls  = anyPriceMissing ? ' stale' : ' fresh';
  _sfText = priceFreshnessText('stocks');

  // Combined card-head right: filters + action buttons + freshness — shared by all table states.
  // (v2.73: .hd-actions is the former inline flex style, and is the part the phone layout hides.)
  const cardHeadRight = `<div class="hd-actions">
    <select id="sf-market" class="fi fi-sm" data-change="stocksFilterMarket" aria-label="Filter stocks by market">
      <option value="">All markets</option>
      <option value="SGX"${_stocksFilter.market==='SGX'?' selected':''}>SGX</option>
      <option value="US"${_stocksFilter.market==='US'?' selected':''}>US</option>
    </select>
    <select id="sf-sector" class="fi fi-sm" data-change="stocksFilterSector" aria-label="Filter stocks by sector">
      <option value="">All sectors</option>
      ${sectorOpts}
    </select>
    ${anyFilter ? `<button class="btn btn-sm btn-ghost" data-click="stocksClearFilter">Clear</button>` : ''}
    <button class="btn btn-primary btn-sm" data-click="openEntity" data-a0="stocks">＋ Add stock</button>
    <button class="btn btn-sm" data-click="exportHoldingsCSV">Export CSV</button>
    <button class="btn btn-sm" data-click="refreshStockPrices" id="btn-refresh-stocks">↻ Refresh prices</button>
    <button class="btn btn-sm" data-click="openStockColumns" id="btn-stock-cols">${_navIcon('settings')}Columns</button>
    <span class="freshness${_sfCls}" id="freshness-stocks">${kjrEscape(_sfText)}</span>
  </div>`;

  // Phone controls (640px and below), built from the same state the desktop controls read: market, sector and
  // sort chips, Clear while a filter is on, one + Add and the More menu. The desktop controls above are hidden there.
  const sortChip = _stockSortChipOptions(sortPref);
  const marketOpts = `<option value="">All markets</option><option value="SGX"${_stocksFilter.market==='SGX'?' selected':''}>SGX</option><option value="US"${_stocksFilter.market==='US'?' selected':''}>US</option>`;
  const phoneActions = `<div class="m-actions"><button type="button" class="btn btn-primary m-act" data-click="openEntity" data-a0="stocks"><span>＋ Add<span class="add-sfx"> stock</span></span></button>${_moreMenuHtml('stocks', [{ label:'Export CSV', action:'exportHoldingsCSV' }, { label:'Refresh prices', action:'refreshStockPrices' }])}</div>`;
  const phoneChips = `<div class="chip-row" role="group" aria-label="Filter and sort holdings">
      ${anyFilter ? '<button type="button" class="chip-btn" id="sfm-clear" data-click="stocksClearFilter" aria-label="Clear filters">Clear</button>' : ''}
      ${_chipSelectHtml('sfm-market', 'Filter stocks by market', 'stocksFilterMarket', marketOpts, !!_stocksFilter.market)}
      ${_chipSelectHtml('sfm-sector', 'Filter stocks by sector', 'stocksFilterSector', '<option value="">All sectors</option>' + sectorOpts, !!_stocksFilter.sector, 'chip-sector')}
      ${_chipSelectHtml('sfm-sort', 'Sort holdings', 'stocksSortPick', sortChip.html, !!sortChip.cur)}
    </div>
    <div class="m-fresh"><span class="freshness${_sfCls}">${kjrEscape(_sfText)}</span></div>`;
  const keepUi = _chipKeep(bodyEl);   // a repaint replaces the chips, the one in use keeps focus and the row its scroll

  // Empty filtered state — show a designed empty state so Clear is reachable.
  if (!filteredRows.length){
    bodyEl.innerHTML = `<div class="card">
      <div class="card-head"><h3>Holdings</h3>${cardHeadRight}${phoneActions}</div>
      ${phoneChips}
      <div class="card-body"><div class="empty">
        <div class="empty-title">No holdings match your filter.</div>
      </div></div></div>`;
  } else {
    // Tfoot totals aligned to the visible column set.
    const totCells = cols.map(c => {
      switch(c.key){
        case 'mv':       return `<td class="num">${fAnyMv?fmtSgdOrNative(fTotMv,'SGD',{dp:0}):'—'}</td>`;
        case 'cost':     return `<td class="num">${fAnyCostMissing ? '—' : fmtSgdOrNative(fTotCost,'SGD',{dp:0})}</td>`;
        case 'pl':       return `<td class="num">${fAnyMv&&!fAnyPriceMissing&&!fAnyCostMissing?`<span class="${fTotPl>=0?'pos':'neg'}">${_plArrow(fTotPl)}${fmtSgdOrNative(fTotPl,'SGD',{dp:0,signed:true})}</span>`:'—'}</td>`;
        case 'plPct':    return `<td class="num pct">${fAnyMv&&!fAnyPriceMissing&&!fAnyCostMissing&&fTotPlPct!=null?`<span class="${fTotPl>=0?'pos':'neg'}">${fmtPct(fTotPlPct)}</span>`:'—'}</td>`;
        case 'realised': return `<td class="num">${fTotRealised?`<span class="${fTotRealised>=0?'pos':'neg'}">${_plArrow(fTotRealised)}${fmtSgdOrNative(fTotRealised,'SGD',{dp:0,signed:true})}</span>`:'—'}</td>`;
        case 'divIncome':return `<td class="num">${fTotDiv?fmtSgdOrNative(fTotDiv,'SGD',{dp:0}):'—'}</td>`;
        default:         return `<td></td>`;
      }
    }).join('');

    // The phone list: the same page of rows, through the same formatters, and the same filtered totals the footer shows.
    const plKnown = fAnyMv && !fAnyPriceMissing && !fAnyCostMissing;
    const tMv = fAnyMv ? _listMoney(fTotMv, 'SGD', {dp:0}) : null;
    const tPl = plKnown ? _listMoney(fTotPl, 'SGD', {dp:0, signed:true}) : null;
    const totalRet = _returnCell(plKnown ? fTotPl : null, plKnown ? fTotPlPct : null, tPl ? tPl.text : '');
    const listHtml = _holdingsListHtml(pageRows.map(_stockListModel),
      { label:'Total', value: tMv ? tMv.text : LIST_DASH, fx: !!((tMv && tMv.fx) || (tPl && tPl.fx)), dir:totalRet.dir, pct:totalRet.pct, amount:totalRet.amount }, 'Holdings', loading);

    bodyEl.innerHTML = `
      <div class="card">
        <div class="card-head"><h3>Holdings${_infoTip('stocks-cost-tip', 'How cost is calculated', 'Cost basis and average cost use the weighted-average method, not FIFO.')}</h3>${cardHeadRight}${phoneActions}</div>
        ${phoneChips}
        <div class="tbl-wrap hd-only">${loading ? SKEL_STATUS : ''}<table class="holdings"${loading ? ' aria-busy="true"' : ''}><thead><tr>
        ${thSort('symbol', 'Symbol', ' tl sticky-col')}${headCells}<th></th>
      </tr></thead><tbody>
        ${pageRows.map(r => {
          const cells = cols.map(c => `<td class="${c.cls}">${_skelIf(loading, c.render(r, ctx))}</td>`).join('');
          const ax = encodeURIComponent(r.ysym);
          return `<tr${_pxAttr(r.ysym)}>
            <td class="tl cell-sym sticky-col"><button type="button" class="sym-btn" data-click="openHolding" data-a0="stocks" data-a1="${kjrEscape(r.s.id)}" aria-haspopup="dialog" aria-label="Open ${kjrEscape(r.s.symbol)} details">${kjrEscape(r.s.symbol)}</button></td>
            ${cells}
            <td class="row-actions">
              <a class="btn btn-sm btn-ghost" href="../Trading/index.html?symbol=${ax}" target="_blank" rel="noopener" title="Open chart analysis for ${kjrEscape(r.s.symbol)}">Analyse</a>
              <button class="btn btn-sm btn-ghost btn-edit" data-edit-table="stocks" data-edit-id="${kjrEscape(r.s.id)}">Edit</button>
            </td>
          </tr>`;
        }).join('')}
      </tbody><tfoot><tr class="totals-row">
        <td class="tl sticky-col"><strong>Total</strong></td>${totCells}<td></td>
      </tr></tfoot></table></div>
        ${listHtml}
        ${pageCount > 1 ? `<div class="tbl-pager">
          <button class="btn btn-sm" ${_stocksPage <= 0 ? 'disabled' : ''} data-click="stocksPrevPage">‹ Prev</button>
          <span class="hint">Page ${_stocksPage + 1} of ${pageCount} · showing ${pageRows.length} of ${totalRows}</span>
          <button class="btn btn-sm" ${_stocksPage >= pageCount - 1 ? 'disabled' : ''} data-click="stocksNextPage">Next ›</button>
        </div>` : ''}
      </div>
    `;
  }
  _chipRestore(bodyEl, keepUi);

  renderWatchlist();
  renderBoard();     // Watchlist+ board mirrors the same tickers
  renderDividendTimeline(rows);
  renderStockTxns();
  _pxFlashPaint();   // Step 8b: a refresh that moved prices flashes the rows it just rebuilt
}

/* ═══════════════════════════════════════════════════════════════════════
   CUSTOM CHART BUILDER (Explore page)
   A modular drag-and-drop chart builder over the holdings, ported from the
   Collectibles app. Two modes share one surface:
     • cross-sectional — group holdings by a dimension, aggregate a measure
     • time-series     — daily close (or position value) per symbol over a
                         period, with an optional dashed avg-cost line
   Aggregation + formatting live in kjr-core.js (kjrChartAggregate /
   kjrFmtMeasure / kjrFmtAxis) so the live chart and saved cards never drift.
   Builds on _stockChartRows, the SAME rows the Holdings table renders.
   ═══════════════════════════════════════════════════════════════════════ */
let _stockChartRows = [];
let _pbHistCache = {};                 // memory-only: { ysym: { range: {ccy, points, fetchedAt} } }
const _pbCharts = {};                  // canvasId -> Chart instance
const PB_PALETTE = ['#a78bfa','#2dd4bf','#f59e0b','#f87171','#60a5fa','#34d399','#fb923c','#c084fc','#38bdf8','#4ade80','#facc15','#e879f9'];

/* Single source of truth for asset-class colour, shared by the dashboard
   allocation bar (renderDashboard) and the Allocation doughnut (custom chart
   builder, source:'allocation'). Both read the SAME DB (net worth by class)
   so they must render the SAME colour per class, previously the doughnut
   coloured slices by position in a sorted-by-value list (PB_PALETTE[i]),
   which drifted from the bar's fixed per-class colour whenever the largest
   asset class changed. CSS var names (not literal hex) so both themes stay
   on-brand. Since the redesign (v2.69) each class has its own role token
   (--c-*, with a --c-*-soft tint) instead of borrowing accent/status
   colours, which had Stocks and Crypto both teal. Keep the --c-* values as
   6-digit hex: chart code appends a 2-digit alpha to _cssVar() results. */
const ASSET_CLASS_COLORS = {
  Stocks:       '--c-stocks',
  Cash:         '--c-cash',
  CPF:          '--c-cpf',
  'Real Estate':'--c-re',
  Crypto:       '--c-crypto',
  Insurance:    '--c-insurance'
};
function assetClassColor(cls){ return ASSET_CLASS_COLORS[cls] || '--text3'; }

/* Chart-field colour overrides (F3 coordinator amendment, 10/07/2026):
   cashflow's Income/Expenses used to fall on plain PB_PALETTE[yi] positions,
   which collide with resolved ASSET_CLASS_COLORS hexes far more than the
   first pass caught (PB_PALETTE[1] #2dd4bf IS dark --accent, Stocks) and
   PB_PALETTE[4] #60a5fa sits 23.6 RGB-units from dark --blue (Cash), both on
   the same dashboard screen as the allocation bar/doughnut. Verified by
   Euclidean RGB distance against EVERY ASSET_CLASS_COLORS token resolved in
   BOTH themes (12 hexes total): these two literal hexes clear >=60 units
   from all twelve and from each other. Olive-green/red reads as
   income/expense semantically (matches the Income & spending KPI strip's pos/neg colour
   language) without reusing --green (CPF) or --red directly, both of which
   sit inside the danger zone against other classes/palette members.
   Re-verified against the v2.69 --c-* class tokens: income's nearest is
   light --c-re at 93, expense's nearest is light --c-crypto at 62. */
const PB_FIELD_COLOR_OVERRIDE = { 'cashflow:income': '#65a30d', 'cashflow:expense': '#dc2626' };
/* D1: these four were device-local localStorage keys (pre-v2.37). They now
   live in DB.settings so they ride sync, export and import like everything
   else. The old key names are kept here only as migration source keys
   (see migrateDeviceLocalChartState, called once on boot), nothing reads
   or writes them directly any more. */
const PB_STATE_KEY = 'kjr_pb_cb_state_v1';
const PB_SAVED_KEY  = 'kjr_portfolio_saved_charts';
const PB_SEEDED_KEY = 'kjr_pb_defaults_seeded_v1';
const DASH_LAYOUT_KEY = 'kjr_portfolio_dash_layout';
/* Dashboard widgets (Arrange order). Since v2.70 the stack is networth, overview
   (Where it sits and Health), activity (Holdings and Today), cpf, then one
   chart:<id> card per saved chart that is on the dashboard. */
const DASH_DEFAULT_WIDGETS = ['networth', 'overview', 'activity', 'cpf'];
/* Widgets retired in v2.70, each mapped to the row that now holds its content. */
const DASH_LEGACY_WIDGETS = { assets:'overview', targets:'overview', ef:'overview', movers:'activity' };
const DASH_CHART_ID_RE = /^chart:[A-Za-z0-9_-]{1,64}$/;
/* Pure. Turns a saved Arrange order, possibly from before v2.70, into current
   widget ids, deterministically:
   1. a retired id becomes the row that replaced it (assets, targets and ef to
      overview, movers to activity)
   2. an unknown non-chart id is dropped, and so is a chart id that is not a
      safe chart:<id> (it could never match a card, and a quote or bracket in it
      would break the attribute selector _applyDashLayout builds from it)
   3. duplicates are dropped, the first occurrence wins
   4. every valid chart:<id> keeps its position relative to the others
   5. any default widget still missing is appended after the saved ids, in
      default order (networth, overview, activity, cpf)
   So ['movers','assets','chart:def_networth','ef'] becomes
   ['activity','overview','chart:def_networth','networth','cpf']. */
function _migrateDashLayout(ids){
  const out = [], seen = new Set();
  (Array.isArray(ids) ? ids : []).forEach(raw => {
    if (typeof raw !== 'string') return;
    const id = Object.prototype.hasOwnProperty.call(DASH_LEGACY_WIDGETS, raw) ? DASH_LEGACY_WIDGETS[raw] : raw;
    const valid = DASH_DEFAULT_WIDGETS.indexOf(id) !== -1 || DASH_CHART_ID_RE.test(id);
    if (!valid || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  });
  DASH_DEFAULT_WIDGETS.forEach(id => { if (!seen.has(id)){ seen.add(id); out.push(id); } });
  return out;
}
/* Read-time only: the stored layout is never rewritten here, the migrated order
   is saved on the next reorder as before. A layout that was never saved (empty)
   stays empty so the markup order applies and the charts follow the four widgets. */
function loadDashLayout(){
  const raw = DB.settings.dashLayout;
  return (Array.isArray(raw) && raw.length) ? _migrateDashLayout(raw) : [];
}
function saveDashLayout(ids){ DB.settings.dashLayout = Array.isArray(ids) ? ids : []; saveData(); }
const PB_PERIODS = { ONE_MONTH:'1mo', THREE_MONTHS:'3mo', SIX_MONTHS:'6mo', ONE_YEAR:'1y', ALL:'all' };
const PB_PERIOD_LABELS = { ONE_MONTH:'1M', THREE_MONTHS:'3M', SIX_MONTHS:'6M', ONE_YEAR:'1Y', ALL:'All' };
const PB_SERIES_MODES = ['total','split','single','cpfCompare'];   // series-source view modes
const PB_CLASS_KEYS = ['stocks','cash','cpf','realestate','crypto']; // net-worth single-class keys
const PB_CLASS_LABELS = { stocks:'Stocks', cash:'Cash', cpf:'CPF', realestate:'Real Estate', crypto:'Crypto' };

/* Field schemas (per-source; money measures return raw SGD). */
const PB_HOLDINGS_FIELDS = {
  symbol:   { label:'Symbol',   type:'dim', get: r => r.s.symbol || '?' },
  market:   { label:'Market',   type:'dim', get: r => r.s.market || '?' },
  currency: { label:'Currency', type:'dim', get: r => r.ccy || '?' },
  sector:   { label:'Sector',   type:'dim', get: r => r.s.sector || 'Unclassified' },
  marketValue:{ label:'Market Value',    type:'meas', agg:'sum', unit:'money', get: r => r.mv ?? 0 },
  costBasis:  { label:'Cost Basis',      type:'meas', agg:'sum', unit:'money', get: r => r.cost ?? 0 },
  unrealPnl:  { label:'Unrealised P&L',  type:'meas', agg:'sum', unit:'money', get: r => r.pl ?? 0 },
  // QA #Low (kjr-core.js:kjrChartAggregate): these two are 'avg' measures, so
  // an unpriced row (r.plPct/r.divYieldCur genuinely null, not zero) must stay
  // null here rather than coerce to 0, otherwise it silently counts as a real
  // 0% in the average and drags it down. kjrChartAggregate now excludes a
  // null get() result from both the sum and the n denominator.
  pnlPct:     { label:'P&L %',           type:'meas', agg:'avg', unit:'pct',   get: r => r.plPct == null ? null : r.plPct },
  shares:     { label:'Shares',          type:'meas', agg:'sum', unit:'count', get: r => r.shares ?? 0 },
  divIncome:  { label:'Annual Dividend', type:'meas', agg:'sum', unit:'money', get: r => r.divAnnualSgd ?? 0 },
  divYield:   { label:'Dividend Yield',  type:'meas', agg:'avg', unit:'pct',   get: r => r.divYieldCur == null ? null : r.divYieldCur },
  weightPct:  { label:'Portfolio Weight',type:'meas', agg:'sum', unit:'pct',   get: r => r.weight ?? 0 },
  posCount:   { label:'Position Count',  type:'meas', agg:'sum', unit:'count', get: () => 1 },
};
const PB_ALLOC_FIELDS = {
  assetClass: { label:'Asset Class', type:'dim',  get: r => r.cls },
  value:      { label:'Value',       type:'meas', agg:'sum', unit:'money', get: r => r.val },
  weightPct:  { label:'Weight',      type:'meas', agg:'sum', unit:'pct',   get: r => r.weight == null ? null : r.weight * 100 },
};
const PB_CASHFLOW_FIELDS = {
  month:   { label:'Month',    type:'dim',  get: r => r.month },
  income:  { label:'Income',   type:'meas', agg:'sum', unit:'money', get: r => r.income },
  expense: { label:'Expenses', type:'meas', agg:'sum', unit:'money', get: r => r.expense },
  net:     { label:'Net',      type:'meas', agg:'sum', unit:'money', get: r => r.net },
};

function _allocationData(classes, includeCpf){
  const c = classes || {};
  const defs = [
    ['Stocks','stocks'], ['Cash','cash'], ['CPF','cpf'], ['Real Estate','realestate'], ['Crypto','crypto'], ['Insurance','insurance']
  ];
  const items = defs
    .filter(([, key]) => includeCpf || key !== 'cpf')
    .map(([cls, key]) => ({ cls, val:Number(c[key]) || 0 }))
    .filter(row => row.val !== 0);
  const total = items.reduce((sum, row) => sum + row.val, 0);
  const canAllocate = isFinite(total) && total > 0;
  return {
    items,
    rows: items.map(row => ({ cls:row.cls, val:row.val, weight:canAllocate ? row.val / total : null })),
    total,
    hasValues: items.length > 0,
    hasNegative: items.some(row => row.val < 0),
    canAllocate
  };
}
function _pbAllocRows(){
  return _allocationData(_netWorthClassesSGD(), _dashShowCpf).rows;
}
function _pbCashflowRows(){
  const ms = _recentMonths(12);
  const incBy = {}, expBy = {};
  (DB.income   || []).forEach(i => { const ym=String(i.date||'').slice(0,7); if(ym) incBy[ym]=(incBy[ym]||0)+incomeNet(i); });
  (DB.expenses || []).forEach(x => { const ym=String(x.date||'').slice(0,7); if(!ym) return; const sgd = expenseAmountSgdOrNull(x); if (sgd != null) expBy[ym]=(expBy[ym]||0)+sgd; });
  return ms.map(m => { const inc=incBy[m]||0, exp=expBy[m]||0; return { month:m, income:inc, expense:exp, net:inc-exp }; });
}
function _pbRangeCutoff(rangeKey){
  if (!rangeKey || rangeKey === 'ALL') return null;
  const n = {ONE_MONTH:1, THREE_MONTHS:3, SIX_MONTHS:6, ONE_YEAR:12}[rangeKey];
  if (!n) return null;
  const d = new Date(); d.setMonth(d.getMonth() - n);
  // QA #Med-4: toISOString() converts to UTC before slicing, shifting the
  // cutoff a calendar day off the user's actual local "N months ago" date
  // in any non-UTC timezone. _isoDateSG is the app's one local-date-string
  // convention, reuse it rather than a second UTC-based one.
  return _isoDateSG(d);
}
/* Vertical gradient under a line: the line colour at 25% alpha fading to
   nothing at the axis. Scriptable, because the gradient needs the chart area. */
function _pbAreaFill(col){
  return ctx => {
    const area = ctx.chart.chartArea;
    if (!area) return 'transparent';
    const g = ctx.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
    g.addColorStop(0, col + '40');
    g.addColorStop(1, col + '00');
    return g;
  };
}

function _pbNetWorthSeries(cfg){
  const snaps = (DB.snapshots||[]).slice().sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  const cutoff = _pbRangeCutoff(cfg.range);
  const rows = cutoff ? snaps.filter(s => s.date >= cutoff) : snaps;
  const labels = rows.map(s => s.date);
  const cpfOf = s => (s.byClass && s.byClass.cpf) || 0;
  const netOf = s => _dashShowCpf ? s.net : (s.net - cpfOf(s));
  const classMeta = { stocks:'Stocks', cash:'Cash', cpf:'CPF', realestate:'Real Estate', crypto:'Crypto', insurance:'Insurance' };
  // Class series take the class's own colour so each class matches the allocation bar and doughnut.
  const classColor = lab => _cssVar(assetClassColor(lab));

  // By class — stacked area of every class (CPF band only when CPF is on).
  if (cfg.seriesMode === 'split'){
    return { labels, stacked:true, datasets: Object.entries(classMeta)
      .filter(([k]) => k !== 'cpf' || _dashShowCpf)
      .map(([k,lab]) => ({
        label:lab, data:rows.map(s=>toDisplay((s.byClass&&s.byClass[k])||0,'SGD')),
        borderColor:classColor(lab), backgroundColor:classColor(lab)+'44',
        fill:true, borderWidth:1.5, pointRadius:0, tension:0.25, stack:'nw'
      }))};
  }
  // Single class — isolate one class as its own line.
  if (cfg.seriesMode === 'single'){
    const k = classMeta[cfg.seriesClass] ? cfg.seriesClass : 'cash';
    if (k === 'cpf' && !_dashShowCpf) return { labels:[], datasets:[], hidden:true };
    const lab = classMeta[k];
    return { labels, stacked:false, datasets:[{
      label:lab, data:rows.map(s=>toDisplay((s.byClass&&s.byClass[k])||0,'SGD')),
      borderColor:classColor(lab), backgroundColor:'transparent',
      fill:false, borderWidth:2, pointRadius:0, pointHoverRadius:4, tension:0.25
    }]};
  }
  // With vs without CPF — two lines so the CPF contribution is the gap between.
  if (cfg.seriesMode === 'cpfCompare'){
    if (!_dashShowCpf) return { labels:[], datasets:[], hidden:true };
    return { labels, stacked:false, datasets:[
      { label:'With CPF', data:rows.map(s=>toDisplay(s.net,'SGD')),
        borderColor:classColor('CPF'), backgroundColor:'transparent', fill:false, borderWidth:2, pointRadius:0, pointHoverRadius:4, tension:0.25 },
      { label:'Ex-CPF', data:rows.map(s=>toDisplay(s.net - cpfOf(s),'SGD')),
        borderColor:_cssVar('--text2'), backgroundColor:'transparent', fill:false, borderWidth:2, borderDash:[5,4], pointRadius:0, pointHoverRadius:4, tension:0.25 }
    ]};
  }
  // Total — single net worth line, follows the dashboard CPF toggle. Line and
  // gradient take the gain or loss colour of the visible period's result.
  const totals = rows.map(s=>toDisplay(netOf(s),'SGD'));
  const col = _cssVar(totals.length > 1 && totals[totals.length-1] < totals[0] ? '--loss' : '--gain');
  return { labels, stacked:false, datasets:[{
    label:_dashShowCpf?'Net worth':'Net worth (ex-CPF)',
    data:totals,
    borderColor:col, backgroundColor:_pbAreaFill(col),
    fill:'start', borderWidth:2, pointRadius:0, pointHoverRadius:4, tension:0.25
  }]};
}

/* CPF balances over time, reconstructed monthly from the opening anchor +
   dated cpfHistory (no snapshots needed). Total = one line; split = OA/SA/MA/RA
   stacked area. Honours the dashboard CPF toggle: hidden when CPF is off. */
function _pbCpfSeries(cfg){
  if (!_dashShowCpf) return { labels:[], datasets:[], hidden:true };
  if (!_cpfAnchorDate()) return { labels:[], datasets:[], noAnchor:true };
  const cutoff = _pbRangeCutoff(cfg.range);
  const months = _cpfMonthEnds().filter(me => !cutoff || me >= cutoff);
  const labels = months.map(me => me.slice(0,7));     // YYYY-MM
  const bals = months.map(cpfBalancesAsOf);
  if (cfg.seriesMode === 'split'){
    const accDefs = [['OA','OA',0],['SA','SA',1],['MA','MA',2],['RA','RA',3]];
    return { labels, stacked:true, datasets: accDefs.map(([k,lab,i]) => ({
      label:lab, data:bals.map(b=>toDisplay(b[k]||0,'SGD')),
      borderColor:PB_PALETTE[i%PB_PALETTE.length], backgroundColor:PB_PALETTE[i%PB_PALETTE.length]+'44',
      fill:true, borderWidth:1.5, pointRadius:0, tension:0.25, stack:'cpf'
    }))};
  }
  return { labels, stacked:false, datasets:[{
    label:'CPF', data:bals.map(b=>toDisplay((b.OA||0)+(b.SA||0)+(b.MA||0)+(b.RA||0),'SGD')),
    borderColor:_cssVar('--c-cpf'), backgroundColor:'transparent',
    fill:false, borderWidth:2, pointRadius:0, pointHoverRadius:4, tension:0.25
  }]};
}

const PB_SOURCES = {
  holdings:   { key:'holdings',   label:'Holdings',   kind:'holdings',
                fields:PB_HOLDINGS_FIELDS, rows:() => _stockChartRows },
  allocation: { key:'allocation', label:'Allocation', kind:'crosssec',
                fields:PB_ALLOC_FIELDS,   rows:() => _pbAllocRows() },
  cashflow:   { key:'cashflow',   label:'Cashflow',   kind:'crosssec',
                fields:PB_CASHFLOW_FIELDS, rows:() => _pbCashflowRows() },
  networth:   { key:'networth',   label:'Net worth',  kind:'series',
                series:(cfg) => _pbNetWorthSeries(cfg) },
  cpf:        { key:'cpf',        label:'CPF',        kind:'series',
                series:(cfg) => _pbCpfSeries(cfg) },
};
function pbSource(cfg){ return PB_SOURCES[cfg&&cfg.source] || PB_SOURCES.holdings; }
function pbFields(cfg){ return pbSource(cfg).fields || {}; }

function _pbCurSym(){ const dc = displayCcy(); return dc === 'USD' ? 'US$' : dc === 'SGD' ? 'S$' : (dc + ' '); }
function _pbVal(raw, field){ return (field && field.unit === 'money') ? toDisplay(Number(raw)||0, 'SGD') : (Number(raw)||0); }
function _pbRows(){ return _stockChartRows || []; }
function _pbFilteredRows(kw){
  const rows = _pbRows();
  const term = (kw || '').toLowerCase().trim();
  if (!term) return rows;
  return rows.filter(r =>
    ((r.s.symbol||'') + ' ' + (r.s.market||'') + ' ' + (r.ccy||'') + ' ' + (r.s.sector||'')).toLowerCase().includes(term));
}

function _pbLoadState(){
  try{
    const raw = DB.settings.chartBuilder || null;
    if (raw && Array.isArray(raw.x) && Array.isArray(raw.y)){
      const srcKey = PB_SOURCES[raw.source] ? raw.source : 'holdings';
      const flds = PB_SOURCES[srcKey].fields || PB_HOLDINGS_FIELDS;
      return {
        source: srcKey,
        x: raw.x.filter(k => flds[k] && flds[k].type === 'dim'),
        y: raw.y.filter(k => flds[k] && flds[k].type === 'meas'),
        mode: raw.mode === 'timeseries' ? 'timeseries' : 'crosssec',
        range: PB_PERIODS[raw.range] ? raw.range : 'SIX_MONTHS',
        seriesMode: PB_SERIES_MODES.includes(raw.seriesMode) ? raw.seriesMode : (raw.nwMode === 'byClass' ? 'split' : 'total'),
        seriesClass: PB_CLASS_KEYS.includes(raw.seriesClass) ? raw.seriesClass : 'cash',
        tsValue: raw.tsValue === 'positionValue' ? 'positionValue' : 'price',
        tsAvgCost: !!raw.tsAvgCost,
        tsSymbols: Array.isArray(raw.tsSymbols) ? raw.tsSymbols : [],
        customItems: null
      };
    }
  }catch(e){}
  return { source:'holdings', x:[], y:[], mode:'crosssec', range:'SIX_MONTHS', seriesMode:'total', seriesClass:'cash', tsValue:'price', tsAvgCost:false, tsSymbols:[], customItems:null };
}
function _pbSaveState(){ DB.settings.chartBuilder = pbState; saveData(); }
// Parse-time default; migrateDeviceLocalChartState() reloads this from
// DB.settings once the real DB is in place (loadLocal() runs later, at boot).
let pbState = _pbLoadState();

/* ── Builder UI injection (once) ── */
function _pbEnsureUI(){
  const host = document.getElementById('stocks-builder');
  if (!host || host.dataset.ready) return;
  host.dataset.ready = '1';
  const rl = 'font-size:12px;color:var(--text3);text-transform:uppercase;letter-spacing:0.6px;font-weight:600';
  host.innerHTML = `
  <div class="card" style="margin-bottom:16px">
    <div class="card-head cb-builder-head">
      <h3><svg width="15" height="15" viewBox="0 0 15 15" fill="none" style="vertical-align:-2px;margin-right:5px"><rect x="1" y="8" width="3" height="6" rx="0.5" fill="currentColor"/><rect x="6" y="4" width="3" height="10" rx="0.5" fill="currentColor"/><rect x="11" y="1" width="3" height="13" rx="0.5" fill="currentColor"/></svg>Chart Builder</h3>
      <div class="cb-head-actions" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <select class="fi fi-sm" style="width:auto" id="pb-source-select" data-change="pbSetSource" aria-label="Chart data source">
          <option value="holdings">Holdings</option>
          <option value="allocation">Allocation</option>
          <option value="cashflow">Cashflow</option>
          <option value="networth">Net worth</option>
          <option value="cpf">CPF</option>
        </select>
        <div id="pb-mode-btns" style="display:flex;gap:4px">
          <button class="cb-period-btn" id="pb-mode-crosssec" data-click="pbSetMode" data-a0="crosssec">By holding</button>
          <button class="cb-period-btn" id="pb-mode-timeseries" data-click="pbSetMode" data-a0="timeseries">Price history</button>
        </div>
        <select class="fi fi-sm" style="width:auto" id="pb-chart-type" data-change="pbRenderChart" aria-label="Chart type">
          <option value="bar">Bar</option><option value="line">Line</option>
          <option value="doughnut">Doughnut</option><option value="scatter">Scatter</option>
        </select>
        <button class="btn btn-sm btn-primary" data-click="pbSaveChart" id="pb-save-btn" disabled>＋ Add to Dashboard</button>
        <button class="btn btn-sm btn-ghost" data-click="pbResetChart">Reset</button>
      </div>
    </div>

    <div id="pb-layout" class="cb-layout" style="display:grid;grid-template-columns:220px 1fr;gap:0;min-height:380px">

      <!-- Left rail: field palette (crosssec) OR symbol controls (price history) OR series controls -->
      <div class="cb-palette-col" style="border-right:1px solid var(--border);padding:14px;display:flex;flex-direction:column;gap:8px">
        <div id="pb-palette-pane" style="display:flex;flex-direction:column;gap:8px">
          <div style="${rl}">Available Fields</div>
          <input id="pb-palette-search" class="fi fi-sm" placeholder="Search fields..." data-input="pbFilterPalette" aria-label="Search available fields">
          <div id="pb-palette" style="display:flex;flex-direction:column;gap:5px"></div>
        </div>
        <div id="pb-ts-pane" style="display:none;flex-direction:column;gap:6px">
          <div style="${rl}">Symbols</div>
          <div id="pb-ts-symbols" style="display:flex;flex-direction:column;gap:4px;max-height:220px;overflow-y:auto"></div>
          <div style="${rl};margin-top:8px">Value</div>
          <select class="fi fi-sm" id="pb-ts-value" data-change="pbSetTsValue">
            <option value="price">Close price</option><option value="positionValue">Position value</option>
          </select>
          <div style="${rl};margin-top:8px">Period</div>
          <div class="btns" id="pb-ts-periods" style="display:flex;gap:4px;flex-wrap:wrap"></div>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;margin-top:8px"><input type="checkbox" id="pb-ts-avgcost" data-change="pbToggleAvgCost"> Show avg cost</label>
        </div>
        <div id="pb-series-controls" style="display:none;flex-direction:column;gap:6px">
          <div style="${rl}">Period</div>
          <div class="btns" id="pb-series-periods" style="display:flex;gap:4px;flex-wrap:wrap"></div>
          <div style="${rl};margin-top:8px">View</div>
          <select class="fi fi-sm" id="pb-series-view" data-change="pbSetSeriesView"></select>
          <div id="pb-series-class-wrap" style="display:none;flex-direction:column;gap:6px">
            <div style="${rl};margin-top:4px">Class</div>
            <select class="fi fi-sm" id="pb-series-class" data-change="pbSetSeriesClass">
              <option value="stocks">Stocks</option>
              <option value="cash">Cash</option>
              <option value="cpf">CPF</option>
              <option value="realestate">Real Estate</option>
              <option value="crypto">Crypto</option>
            </select>
          </div>
        </div>
      </div>

      <!-- Right: cross-sectional axes/controls (above) + shared chart (fills) -->
      <div style="display:flex;flex-direction:column;min-width:0">
        <div id="pb-crosssec-controls">
          <div class="cb-axes-row" style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;padding:14px;border-bottom:1px solid var(--border)">
            <div>
              <div style="${rl};margin-bottom:5px">Group by (X)</div>
              <div id="pb-drop-x" class="cb-drop-zone cb-multi-zone" data-drop="x">
                <div id="pb-x-chips" style="display:flex;flex-wrap:wrap;gap:4px;width:100%"></div>
                <span id="pb-x-placeholder" class="cb-drop-label">Tap or drag a dimension</span>
              </div>
            </div>
            <div>
              <div style="${rl};margin-bottom:5px">Measure (Y)</div>
              <div id="pb-drop-y" class="cb-drop-zone cb-multi-zone" data-drop="y">
                <div id="pb-y-chips" style="display:flex;flex-wrap:wrap;gap:4px;width:100%"></div>
                <span id="pb-y-placeholder" class="cb-drop-label">Tap or drag a measure</span>
              </div>
            </div>
            <div>
              <div style="${rl};margin-bottom:5px">Filter</div>
              <input id="pb-kw" class="cb-drop-zone" style="font-size:12px;width:100%;min-height:42px;padding:11px 12px" placeholder="symbol / sector…" data-input="pbRenderChart" aria-label="Filter holdings by symbol or sector">
            </div>
          </div>
          <div style="display:flex;gap:10px;align-items:center;padding:8px 14px;border-bottom:1px solid var(--border);flex-wrap:wrap">
            <span style="font-size:12px;color:var(--text3)">Top N:</span>
            <select class="fi fi-sm" id="pb-topn" data-change="pbRenderChart" style="width:auto" aria-label="Number of chart results">
              <option value="all" selected>All</option><option value="5">5</option><option value="10">10</option><option value="20">20</option>
            </select>
            <span style="font-size:12px;color:var(--text3)">Sort:</span>
            <select class="fi fi-sm" id="pb-sort" data-change="pbRenderChart" style="width:auto" aria-label="Chart sort order">
              <option value="desc">Highest first</option><option value="asc">Lowest first</option><option value="alpha">A → Z</option>
            </select>
            <label style="display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer"><input type="checkbox" id="pb-dual" data-change="pbRenderChart"> Dual axis</label>
          </div>
        </div>

        <div style="padding:14px;flex:1;min-height:300px;position:relative;display:flex;flex-direction:column">
          <div id="pb-empty" class="empty" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:260px">
            <div class="empty-title">Build a chart</div>
            <div class="empty-sub">Pick a source and fields, or switch to Price history.</div>
          </div>
          <div id="pb-chart-wrap" style="display:none;flex:1;min-height:320px;position:relative"><canvas id="pb-live-canvas"></canvas></div>
          <div id="pb-summary" style="font-size:12px;color:var(--text3);margin-top:8px;display:flex;gap:14px;flex-wrap:wrap"></div>
        </div>
      </div>
    </div>
  </div>`;

  // Period buttons for price-history rail (no ALL)
  const pBox = document.getElementById('pb-ts-periods');
  if (pBox) pBox.innerHTML = ['ONE_MONTH','THREE_MONTHS','SIX_MONTHS','ONE_YEAR'].map(k =>
    `<button class="cb-period-btn" data-period="${k}" data-click="pbSetPeriod" data-a0="${k}">${PB_PERIOD_LABELS[k]}</button>`).join('');
  // Period buttons for the series rail (net worth / CPF, includes All)
  const seriesBox = document.getElementById('pb-series-periods');
  if (seriesBox) seriesBox.innerHTML = Object.keys(PB_PERIODS).map(k =>
    `<button class="cb-period-btn" data-period="${k}" data-click="pbSetPeriod" data-a0="${k}">${PB_PERIOD_LABELS[k]}</button>`).join('');
}

/* ── Entry point ── */
/* The builder itself, on the Explore page. Saved charts render separately: the
   dashboard draws the ones switched on (_pbRenderDashCharts), Explore lists
   every one (_pbRenderSavedList), and pbRenderAllSaved repaints both. */
function renderChartBuilder(){
  buildStockChartRows();
  setRenderCcy('dashboard');
  _pbEnsureUI();
  pbSeedDefaults();
  // Restore control values from state
  const ss = document.getElementById('pb-source-select'); if (ss) ss.value = pbState.source || 'holdings';
  const tv = document.getElementById('pb-ts-value'); if (tv) tv.value = pbState.tsValue;
  const ac = document.getElementById('pb-ts-avgcost'); if (ac) ac.checked = pbState.tsAvgCost;
  _pbApplyModeUI();
  pbInitPalette();
  pbRenderChips('x'); pbRenderChips('y');
  _pbRenderSymbolList();
  _pbMarkPeriodBtns();
  pbRenderChart();
}

/* Explore page: the Chart Builder plus the Saved charts list. Draws only while
   the page is on screen (Chart.js needs a sized canvas), so showPage() and
   renderAll() can both call it and a hidden Explore costs nothing. */
function renderExplore(){
  _syncExploreCpfSwitch();
  if (!_isPageActive('explore')) return;
  const noChart = typeof Chart === 'undefined';
  const note = document.getElementById('explore-chart-note');
  if (note){
    note.hidden = !noChart;
    note.innerHTML = noChart
      ? `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('explore')}</div><div class="empty-title">Charts are unavailable</div><div class="empty-sub">The chart library did not load. Check your connection and reload the page. Your saved charts are safe.</div></div></div></div>`
      : '';
  }
  if (!noChart) renderChartBuilder();
  _pbRenderSavedList();
}

/* The Include CPF switch in the Explore page head mirrors the dashboard hero
   switch (the hero one is rebuilt by renderDashboard, this one is static). */
function _syncExploreCpfSwitch(){
  const sw = document.getElementById('explore-cpf-switch');
  if (sw) sw.setAttribute('aria-checked', String(!!_dashShowCpf));
}

/* View options per series source. */
function _pbSeriesViewOpts(srcKey){
  return srcKey === 'cpf'
    ? [['total','Total'],['split','By account']]
    : [['total','Total'],['split','By class'],['single','Single class'],['cpfCompare','With vs without CPF']];
}
/* Short label for a series chart's view, used in the saved-card meta line. */
function _pbSeriesViewLabel(cfg, src){
  if (cfg.seriesMode === 'split') return src.key === 'cpf' ? 'by account' : 'by class';
  if (cfg.seriesMode === 'single') return (PB_CLASS_LABELS[cfg.seriesClass] || 'class').toLowerCase();
  if (cfg.seriesMode === 'cpfCompare') return 'with vs without CPF';
  return 'total';
}

function _pbApplyModeUI(){
  const src = pbSource(pbState);
  const palettePane = document.getElementById('pb-palette-pane');
  const tsPane      = document.getElementById('pb-ts-pane');
  const csControls  = document.getElementById('pb-crosssec-controls');
  const ctype       = document.getElementById('pb-chart-type');
  const modeBtns    = document.getElementById('pb-mode-btns');
  const seriesControls = document.getElementById('pb-series-controls');
  if (!palettePane) return;
  if (src.kind === 'series'){
    palettePane.style.display = 'none';
    if (tsPane)     tsPane.style.display     = 'none';
    if (csControls) csControls.style.display = 'none';
    if (ctype)      ctype.style.display      = 'none';
    if (modeBtns)   modeBtns.style.display   = 'none';
    if (seriesControls) seriesControls.style.display = 'flex';
    // View options are source-specific; reset to Total if the current view
    // isn't valid for this source (e.g. cpfCompare after switching to CPF).
    const viewSel = document.getElementById('pb-series-view');
    if (viewSel){
      const opts = _pbSeriesViewOpts(src.key);
      viewSel.innerHTML = opts.map(([v,l]) => `<option value="${v}">${l}</option>`).join('');
      if (!opts.some(([v]) => v === pbState.seriesMode)) pbState.seriesMode = 'total';
      viewSel.value = pbState.seriesMode;
    }
    const classWrap = document.getElementById('pb-series-class-wrap');
    if (classWrap) classWrap.style.display = (src.key === 'networth' && pbState.seriesMode === 'single') ? 'flex' : 'none';
    const classSel = document.getElementById('pb-series-class');
    if (classSel) classSel.value = pbState.seriesClass || 'cash';
    pbState.mode = 'crosssec';
  } else if (src.kind === 'crosssec'){
    palettePane.style.display = 'flex';
    if (tsPane)     tsPane.style.display     = 'none';
    if (csControls) csControls.style.display = '';
    if (ctype)      ctype.style.display      = '';
    if (modeBtns)   modeBtns.style.display   = 'none';
    if (seriesControls) seriesControls.style.display = 'none';
    pbState.mode = 'crosssec';
  } else {
    // holdings — show/hide based on crosssec vs timeseries mode
    const isTs = pbState.mode === 'timeseries';
    palettePane.style.display = isTs ? 'none' : 'flex';
    if (tsPane)     tsPane.style.display     = isTs ? 'flex' : 'none';
    if (csControls) csControls.style.display = isTs ? 'none' : '';
    if (ctype)      ctype.style.display      = isTs ? 'none' : '';
    if (modeBtns)   modeBtns.style.display   = '';
    if (seriesControls) seriesControls.style.display = 'none';
    const mcs = document.getElementById('pb-mode-crosssec');   if (mcs)  mcs.classList.toggle('active', !isTs);
    const mts = document.getElementById('pb-mode-timeseries'); if (mts) mts.classList.toggle('active', isTs);
  }
}

function pbSetMode(mode){
  pbState.mode = mode === 'timeseries' ? 'timeseries' : 'crosssec';
  _pbSaveState();
  _pbApplyModeUI();
  pbRenderChart();
}

function pbSetPeriod(k){
  if (!PB_PERIODS[k]) return;
  pbState.range = k; _pbSaveState();
  _pbMarkPeriodBtns();
  pbRenderChart();
}
function _pbMarkPeriodBtns(){
  document.querySelectorAll('#pb-ts-periods .cb-period-btn, #pb-series-periods .cb-period-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.period === pbState.range));
}

/* ── Palette (cross-sectional) ── */
function pbInitPalette(){
  const palette = document.getElementById('pb-palette');
  if (!palette) return;
  const flds = pbFields(pbState);
  const groups = [
    ['Dimensions (Group by)', Object.entries(flds).filter(([,f]) => f.type === 'dim')],
    ['Measures (Values)',     Object.entries(flds).filter(([,f]) => f.type === 'meas')]
  ];
  palette.innerHTML = groups.map(([heading, fields]) =>
    `<div style="font-size:12px;color:var(--text3);text-transform:uppercase;letter-spacing:0.5px;font-weight:600;margin-top:8px">${heading}</div>` +
    fields.map(([key, f]) =>
      `<div class="cb-field-pill" draggable="true" data-field="${key}" data-label="${kjrEscape(f.label)}"
            data-drag-key="${key}" data-click="pbAssignField" data-a0="${key}">
        <span>${f.label}</span>
        <span class="pill-type">${f.type === 'dim' ? 'Group' : 'Value'}</span>
      </div>`).join('')
  ).join('');
}
function pbFilterPalette(q){
  document.querySelectorAll('#pb-palette .cb-field-pill').forEach(el => {
    el.style.display = q && !el.dataset.label.toLowerCase().includes(q.toLowerCase()) ? 'none' : '';
  });
}
/* pbDrop now receives the resolved axis + dragged key from the delegated drop
   listener in installEventDelegation (drag-over styling is handled there too). */
function pbDrop(axis, key){
  const f = pbFields(pbState)[key];
  if (!f) return;
  if (axis === 'x' && f.type !== 'dim'){ showToast('"' + f.label + '" is a measure — drop it on Y'); return; }
  if (axis === 'y' && f.type !== 'meas'){ showToast('"' + f.label + '" is a dimension — drop it on X'); return; }
  _pbCommitField(key, axis);
}
function pbAssignField(key){
  const f = pbFields(pbState)[key];
  if (!f) return;
  _pbCommitField(key, f.type === 'dim' ? 'x' : 'y');
}
function _pbCommitField(key, axis){
  if (!pbState[axis].includes(key)){
    pbState[axis].push(key);
    _pbSaveState();
    pbRenderChips(axis);
    pbRenderChart();
  }
}
function pbRemoveField(axis, key){
  pbState[axis] = pbState[axis].filter(k => k !== key);
  _pbSaveState();
  pbRenderChips(axis);
  pbRenderChart();
}
function pbRenderChips(axis){
  const chipsEl = document.getElementById('pb-' + axis + '-chips');
  const ph = document.getElementById('pb-' + axis + '-placeholder');
  if (!chipsEl) return;
  const flds = pbFields(pbState);
  chipsEl.innerHTML = pbState[axis].map(key => {
    const f = flds[key] || { label:'(?) ' + key };
    return `<span class="cb-axis-chip">${kjrEscape(f.label)}<button data-click="pbRemoveField" data-a0="${kjrEscape(axis)}" data-a1="${kjrEscape(key)}" title="Remove" aria-label="Remove ${kjrEscape(f.label)}">×</button></span>`;
  }).join('');
  if (ph) ph.style.display = pbState[axis].length ? 'none' : '';
}

/* ── Time-series symbol list ── */
function _pbStockRows(){ return _pbRows().filter(r => r.s && r.s.market); }
function _pbRenderSymbolList(){
  const box = document.getElementById('pb-ts-symbols');
  if (!box) return;
  const rows = _pbStockRows();
  if (!rows.length){ box.innerHTML = '<div style="font-size:12px;color:var(--text3)">No holdings</div>'; return; }
  // Default selection = all symbols when none chosen yet
  if (!pbState.tsSymbols || !pbState.tsSymbols.length) pbState.tsSymbols = rows.map(r => r.ysym);
  box.innerHTML = rows.map(r => {
    const checked = pbState.tsSymbols.includes(r.ysym) ? 'checked' : '';
    return `<label style="display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
      <input type="checkbox" value="${kjrEscape(r.ysym)}" ${checked} data-change="pbToggleSymbol"> ${kjrEscape(r.s.symbol)}</label>`;
  }).join('');
}
function pbToggleSymbol(ysym, on){
  const set = new Set(pbState.tsSymbols || []);
  if (on) set.add(ysym); else set.delete(ysym);
  pbState.tsSymbols = [...set];
  _pbSaveState();
  pbRenderChart();
}

/* ── Live config + render dispatch ── */
function _pbLiveConfig(){
  return {
    source: pbState.source || 'holdings',
    mode: pbState.mode,
    seriesMode: pbState.seriesMode || 'total',
    seriesClass: pbState.seriesClass || 'cash',
    xFields: [...pbState.x], yFields: [...pbState.y],
    chartType: (document.getElementById('pb-chart-type')||{}).value || 'bar',
    topN: (document.getElementById('pb-topn')||{}).value || 'all',
    sort: (document.getElementById('pb-sort')||{}).value || 'desc',
    dualAxis: !!(document.getElementById('pb-dual')||{}).checked,
    kwFilter: (document.getElementById('pb-kw')||{}).value || '',
    range: pbState.range, tsSymbols: [...(pbState.tsSymbols||[])],
    tsValue: pbState.tsValue, tsAvgCost: pbState.tsAvgCost
  };
}
function pbRenderChart(){
  const cfg = _pbLiveConfig();
  const host = { canvasId:'pb-live-canvas', wrapEl: document.getElementById('pb-chart-wrap'),
                 emptyEl: document.getElementById('pb-empty'), summaryEl: document.getElementById('pb-summary') };
  const saveBtn = document.getElementById('pb-save-btn');
  _pbDrawInto(host, cfg).then(ok => { if (saveBtn) saveBtn.disabled = !ok; });
}

/* Toggle empty/chart, draw, return whether a chart rendered. */
function _pbDrawInto(host, cfg){
  const showEmpty = (title, sub) => {
    if (host.wrapEl) host.wrapEl.style.display = 'none';
    if (host.emptyEl){
      host.emptyEl.style.display = 'flex';
      if (title) host.emptyEl.innerHTML = `<div class="empty-title">${title}</div><div class="empty-sub">${sub||''}</div>`;
    }
    if (host.summaryEl) host.summaryEl.innerHTML = '';
    const inst = _pbCharts[host.canvasId]; if (inst){ try{ inst.destroy(); }catch(e){} delete _pbCharts[host.canvasId]; }
  };
  const showChart = () => { if (host.emptyEl) host.emptyEl.style.display = 'none'; if (host.wrapEl) host.wrapEl.style.display = 'block'; };

  const src = pbSource(cfg);
  if (src.kind === 'series') return Promise.resolve(_pbDrawInternalSeries(host, cfg, showEmpty, showChart));
  if (cfg.mode === 'timeseries' && src.kind === 'holdings') return _pbDrawTimeSeries(host, cfg, showEmpty, showChart);
  return Promise.resolve(_pbDrawCrossSectional(host, cfg, showEmpty, showChart));
}

/* ── Cross-sectional draw ── */
function _pbDrawCrossSectional(host, cfg, showEmpty, showChart){
  const src = pbSource(cfg);
  const flds = pbFields(cfg);
  if (!cfg.xFields.length || !cfg.yFields.length){
    const sub = src.kind === 'holdings' ? 'Pick a dimension and a measure, or switch to Price history.' : 'Select a dimension and a measure.';
    showEmpty('Build a chart', sub); return false;
  }
  const allocationInfo = src.key === 'allocation' ? _netWorthValueInfo() : null;
  if (allocationInfo && allocationInfo.incomplete){
    showEmpty('Allocation incomplete', 'Set FX rates for ' + allocationInfo.missingFxCount + ' asset' + (allocationInfo.missingFxCount === 1 ? '' : 's') + ' before charting a partial allocation.');
    return false;
  }
  const allocation = allocationInfo ? _allocationData(allocationInfo.classes, _dashShowCpf) : null;
  const rows = src.kind === 'holdings' ? _pbFilteredRows(cfg.kwFilter) : (allocation ? allocation.rows : (src.rows ? src.rows() : []));
  if (!rows.length){
    const msg = src.key === 'allocation' && allocation && allocation.hasValues
      ? ['Allocation unavailable', 'Net allocation is zero or negative. Use a signed value chart after correcting the balance.']
      : src.key === 'allocation'
      ? ['No assets yet',        'Add stocks, cash, or CPF to see your allocation.']
      : src.key === 'cashflow'
      ? ['No transactions yet',  'Add income or expenses to see your cashflow.']
      : ['No matching holdings', 'Clear the filter to see your positions.'];
    showEmpty(...msg); return false;
  }
  if (allocation && cfg.yFields.includes('weightPct') && !allocation.canAllocate){
    showEmpty('Allocation percentage unavailable', 'Net allocation is zero or negative, so a percentage denominator would be misleading. Choose Value to chart signed balances.');
    return false;
  }
  const entries = kjrChartAggregate(rows, cfg.xFields, cfg.yFields, flds, cfg.sort, cfg.topN);
  if (!entries.length){ showEmpty('Nothing to plot', 'No groups for this configuration.'); return false; }

  const curSym = _pbCurSym();
  const isRound = cfg.chartType === 'doughnut' || cfg.chartType === 'pie';
  const labels = entries.map(([k]) => k.length > 28 ? k.slice(0,28)+'…' : k);
  // Allocation source grouped by asset class: colour by class identity (the
  // shared ASSET_CLASS_COLORS map), not by position in a value-sorted list.
  // Keeps this doughnut in step with the dashboard allocation bar, which
  // reads the same underlying figures (see F3, both draw from the same DB).
  const isClassAlloc = src.key === 'allocation' && cfg.xFields.length === 1 && cfg.xFields[0] === 'assetClass';
  const roundColorFor = i => isClassAlloc ? _cssVar(assetClassColor(entries[i][0])) : PB_PALETTE[i % PB_PALETTE.length];
  const valueSets = cfg.yFields.map(yKey => {
    const f = flds[yKey];
    return entries.map(([,v]) => +(_pbVal(v[yKey]||0, f)).toFixed(2));
  });
  if (isRound && valueSets.some(values => values.some(value => value < 0))){
    showEmpty('Doughnut unavailable', 'Doughnut charts cannot faithfully show negative values. Choose Bar or Line to keep signed values accurate.');
    return false;
  }
  const datasets = cfg.yFields.map((yKey, yi) => {
    const f = flds[yKey];
    const color = PB_FIELD_COLOR_OVERRIDE[src.key + ':' + yKey] || PB_PALETTE[yi % PB_PALETTE.length];
    const values = valueSets[yi];
    const ds = {
      label: f.label, data: values,
      backgroundColor: isRound ? entries.map((_,i) => roundColorFor(i)) : color + '55',
      borderColor: isRound ? _cssVar('--bg2') : color,
      borderWidth: isRound ? 2 : 1.5,
      borderRadius: cfg.chartType === 'bar' ? 4 : 0,
      fill: cfg.chartType === 'line', tension: 0.3,
      pointRadius: cfg.chartType === 'line' ? 4 : 0
    };
    if (cfg.dualAxis && yi === 1) ds.yAxisID = 'y2';
    return ds;
  });

  showChart();
  const axisColor = _cssVar('--text3'), gridColor = _cssVar('--border');
  const yK1 = cfg.yFields[0], yK2 = cfg.yFields[1];
  const scales = isRound ? {} : {
    x: { ticks:{ color:axisColor, font:{size:10}, maxRotation:40 }, grid:{ display:false } },
    y: { ticks:{ color:axisColor, font:{size:10}, callback:v => _privacyMaskAxis(kjrFmtAxis(v, flds[yK1], curSym), flds[yK1] && flds[yK1].unit) }, grid:{ color:gridColor },
         title:{ display:true, text:flds[yK1]?.label||'', color:axisColor, font:{size:10} } }
  };
  if (cfg.dualAxis && cfg.yFields.length > 1){
    scales.y2 = { position:'right', grid:{ display:false },
      ticks:{ color:PB_PALETTE[1], font:{size:10}, callback:v => _privacyMaskAxis(kjrFmtAxis(v, flds[yK2], curSym), flds[yK2] && flds[yK2].unit) },
      title:{ display:true, text:flds[yK2]?.label||'', color:PB_PALETTE[1], font:{size:10} } };
  }
  _pbMountChart(host.canvasId, {
    type: cfg.chartType, data:{ labels, datasets },
    options:{ responsive:true, maintainAspectRatio:false, animation:{duration:_reducedMotion() ? 0 : 300}, interaction:{mode:'index',intersect:false},
      plugins:{ legend:{ display: datasets.length>1 || isRound, position: isRound?'bottom':'top', labels:{ color:_cssVar('--text2'), font:{size:11}, padding:12, usePointStyle:true } },
        tooltip:{ callbacks:{ label: t => {
          const yKey = cfg.yFields[t.datasetIndex] || cfg.yFields[0];
          const raw = (t.parsed && typeof t.parsed.y === 'number') ? t.parsed.y : t.parsed;
          const f = flds[yKey];
          const isMoney = !f || !f.unit || f.unit === 'money';
          const val = (isMoney && privacyOn()) ? '••••' : kjrFmtMeasure(raw, f, curSym);
          return ' ' + t.dataset.label + ': ' + val;
        } } } },
      scales }
  });

  if (host.summaryEl){
    const itemLabel = src.kind === 'holdings' ? 'holdings' : 'items';
    const parts = cfg.yFields.map((yKey, yi) => {
      const f = flds[yKey] || { label:yKey };
      const vals = entries.map(([,v]) => _pbVal(v[yKey]||0, f));
      const tot = vals.reduce((s,v)=>s+v,0), avg = vals.length?tot/vals.length:0;
      const mx = vals.length?Math.max(...vals):0, mn = vals.length?Math.min(...vals):0;
      // Wrapped in .money-chip so privacy mode blurs these totals too.
      const fm = v => `<span class="money-chip">${kjrFmtMeasure(v, f, curSym)}</span>`;
      return `<span><strong style="color:${PB_PALETTE[yi%PB_PALETTE.length]}">${f.label}</strong>` +
             (f.agg === 'avg' ? '' : ` · Total: ${fm(tot)}`) + ` · Avg: ${fm(avg)} · Min: ${fm(mn)} · Max: ${fm(mx)}</span>`;
    });
    host.summaryEl.innerHTML = `<span style="color:var(--text3)">${entries.length} groups · ${rows.length} ${itemLabel}</span>` + parts.join('');
  }
  return true;
}

/* ── Time-series draw ── */
async function _pbDrawTimeSeries(host, cfg, showEmpty, showChart){
  const rows = _pbStockRows();
  const chosen = (cfg.tsSymbols && cfg.tsSymbols.length) ? rows.filter(r => cfg.tsSymbols.includes(r.ysym)) : rows;
  if (!chosen.length){ showEmpty('Pick a symbol', 'Tick one or more holdings to chart their price history.'); return false; }
  if (!getSyncUrl()){ showEmpty('Backend needed', 'Set the Apps Script URL in Settings, then Refresh prices, to load history.'); return false; }

  if (host.summaryEl) host.summaryEl.innerHTML = '<span style="color:var(--text3)">Loading price history…</span>';
  let hist = {};
  try { hist = await fetchStockHistory(chosen.map(r => r.ysym), cfg.range); }
  catch(e){ showEmpty('History unavailable', 'Could not load price history. Try again after a price refresh.'); return false; }

  const curSym = _pbCurSym();
  const dropped = [];
  const missingCurrencies = new Set();
  // Build a per-symbol date→value map, then plot every series against one
  // shared, sorted date axis. SGX and US trade on different days, so aligning
  // by date (not array index) is the only way the lines line up. Missing days
  // become gaps that spanGaps joins across. p.t is a ms epoch — format it to a
  // YYYY-MM-DD label (a raw slice of the number is not a date).
  const series = [];
  chosen.forEach((r, i) => {
    const h = hist[r.ysym];
    if (!h || !h.points || !h.points.length){ dropped.push(r.s.symbol); return; }
    const pxCcy = h.ccy || r.priceCcy || r.ccy;
    const map = {};
    h.points.forEach(p => {
      const t = Number(p.t); if (!isFinite(t)) return;
      // QA #Med-4: bucket by local calendar day, not toISOString()'s UTC day
      // (same drift class as the cutoff above), so a point near midnight
      // doesn't land on the wrong day's bucket for non-UTC users.
      const d = _isoDateSG(new Date(t));
      const base = cfg.tsValue === 'positionValue' ? (p.c * (r.shares||0)) : p.c;
      const converted = _displayMoneyOrNull(base, pxCcy);
      if (!converted){
        if (isFinite(Number(base))) missingCurrencies.add(String(pxCcy || 'SGD').toUpperCase());
        return;
      }
      map[d] = +converted.value.toFixed(2);
    });
    if (Object.keys(map).length) series.push({ r, i, map }); else dropped.push(r.s.symbol);
  });
  if (missingCurrencies.size){
    const currencies = [...missingCurrencies].map(kjrEscape).join(', ');
    showEmpty('FX rate missing', 'Set FX rates for ' + currencies + ' before charting in ' + kjrEscape(displayCcy()) + '.');
    return false;
  }
  if (!series.length){ showEmpty('History unavailable', 'No price history returned for the selected symbols.'); return false; }

  const labels = [...new Set(series.flatMap(s => Object.keys(s.map)))].sort();
  const datasets = [];
  series.forEach(({ r, i, map }) => {
    const color = PB_PALETTE[i % PB_PALETTE.length];
    datasets.push({ label:r.s.symbol, data: labels.map(d => d in map ? map[d] : null), spanGaps:true,
                    borderColor:color, backgroundColor:'transparent', borderWidth:2, pointRadius:0, tension:0.15 });
    if (cfg.tsAvgCost && r.avgCost){
      const ac = cfg.tsValue === 'positionValue' ? r.avgCost * (r.shares||0) : r.avgCost;
      const converted = _displayMoneyOrNull(ac, r.ccy);
      if (!converted){ missingCurrencies.add(String(r.ccy || 'SGD').toUpperCase()); return; }
      const acVal = +converted.value.toFixed(2);
      // Avg-cost reference line only spans the dates where this symbol has data.
      datasets.push({ label:r.s.symbol + ' avg cost', data: labels.map(d => d in map ? acVal : null), spanGaps:true,
                      borderColor:color, borderDash:[6,4], borderWidth:1, pointRadius:0, _avgCost:true });
    }
  });

  if (missingCurrencies.size){
    const currencies = [...missingCurrencies].map(kjrEscape).join(', ');
    showEmpty('FX rate missing', 'Set FX rates for ' + currencies + ' before charting in ' + kjrEscape(displayCcy()) + '.');
    return false;
  }

  showChart();
  const axisColor = _cssVar('--text3'), gridColor = _cssVar('--border');
  _pbMountChart(host.canvasId, {
    type:'line', data:{ labels, datasets },
    options:{ responsive:true, maintainAspectRatio:false, animation:{duration:_reducedMotion() ? 0 : 300}, interaction:{mode:'index',intersect:false},
      plugins:{ legend:{ position:'top', labels:{ color:_cssVar('--text2'), font:{size:11}, padding:10, usePointStyle:true,
                  filter: it => !/ avg cost$/.test(it.text) } },
        tooltip:{ callbacks:{ label: t => ' ' + t.dataset.label + ': ' + _privacyMaskLabel(curSym + (Number(t.parsed.y)||0).toLocaleString('en-SG',{maximumFractionDigits:2})) } } },
      scales:{ x:{ ticks:{ color:axisColor, font:{size:10}, maxTicksLimit:8 }, grid:{ display:false } },
               y:{ ticks:{ color:axisColor, font:{size:10}, callback:v => _privacyMaskAxis(curSym + kjrFmtAxis(v, {unit:'count'}, curSym), 'money') }, grid:{ color:gridColor } } }
    }
  });
  if (host.summaryEl){
    const note = dropped.length ? ` · <span style="color:var(--amber-ink)">no data: ${dropped.map(kjrEscape).join(', ')}</span>` : '';
    host.summaryEl.innerHTML = `<span style="color:var(--text3)">${datasets.filter(d=>!d._avgCost).length} symbols · ${PB_PERIOD_LABELS[cfg.range]} · ${cfg.tsValue==='positionValue'?'position value':'close price'}${note}</span>`;
  }
  return true;
}

/* ── Internal time-series draw (net worth from snapshots, CPF reconstructed) ── */
/* Human dates for the internal series charts. Labels arrive as YYYY-MM-DD
   (net-worth snapshots) or YYYY-MM (CPF month-ends). style: 'short' gives
   "6 Oct", 'month' gives "Nov 2025", 'full' gives "6 Oct 2025" (a month
   label always reads as "Nov 2025"). A fixed month list keeps "Sep" the
   same in every browser, where locale data varies between Sep and Sept. */
const PB_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function _pbHumanDate(label, style){
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(String(label));
  if (!m) return String(label);
  const mon = PB_MONTHS[+m[2] - 1];
  if (!m[3] || style === 'month') return mon + ' ' + m[1];
  return style === 'full' ? `${+m[3]} ${mon} ${m[1]}` : `${+m[3]} ${mon}`;
}

function _pbDrawInternalSeries(host, cfg, showEmpty, showChart){
  const src = pbSource(cfg);
  const ser = src.series ? src.series(cfg) : { labels:[], datasets:[] };
  const isCpf = src.key === 'cpf';
  if (ser.hidden){ showEmpty('CPF is hidden', 'Turn CPF on at the top of the dashboard to view this chart.'); return false; }
  if (ser.noAnchor){ showEmpty('No CPF balances yet', 'Set your CPF starting balances in Settings to chart the trend.'); return false; }
  if (!ser.labels.length){
    if (isCpf){ showEmpty('No CPF history yet', 'CPF balances build up monthly. Come back after your next contribution.'); return false; }
    showEmpty('No history yet', 'Net worth is recorded daily. Come back after your first full day of usage.'); return false;
  }
  if (ser.labels.length < 2){
    if (isCpf){ showEmpty('Need 2+ months of history', 'Only one month recorded so far. The trend appears as it builds.'); return false; }
    showEmpty('Need 2+ days of history', 'One data point recorded so far. Come back tomorrow for the first chart.'); return false;
  }
  showChart();
  const axisColor = _cssVar('--text3'), gridColor = _cssVar('--border');
  // Spans over ~3 months label ticks by month ("Nov 2025"), shorter ones by day ("6 Oct").
  const toDay = l => Date.parse(String(l).length === 7 ? l + '-01' : l);
  const longSpan = !((toDay(ser.labels[ser.labels.length - 1]) - toDay(ser.labels[0])) / 864e5 <= 92);
  const tickStyle = longSpan ? 'month' : 'short';
  _pbMountChart(host.canvasId, {
    type: 'line', data: { labels: ser.labels, datasets: ser.datasets },
    options: {
      responsive:true, maintainAspectRatio:false, animation:{duration:_reducedMotion() ? 0 : 300},
      interaction:{ mode:'index', intersect:false },
      plugins:{
        legend:{ display: ser.stacked || ser.datasets.length > 1, position:'bottom', labels:{ color:_cssVar('--text2'), font:{size:11}, boxWidth:12, padding:12 } },
        tooltip:{ callbacks:{
          title: items => items.length ? _pbHumanDate(items[0].label, 'full') : '',
          label: c => ' ' + c.dataset.label + ': ' + _privacyMaskLabel(fmt(c.parsed.y, { noConvert:true, dp:0 }))
        } }
      },
      scales:{
        x:{ stacked:ser.stacked, grid:{ display:false },
            ticks:{ color:axisColor, font:{size:10}, maxTicksLimit:6, maxRotation:0,
                    // Skip a tick that would repeat the previous one's month label.
                    callback(value, i, ticks){
                      const text = _pbHumanDate(this.getLabelForValue(value), tickStyle);
                      return i > 0 && _pbHumanDate(this.getLabelForValue(ticks[i - 1].value), tickStyle) === text ? '' : text;
                    } } },
        y:{ stacked:ser.stacked, grid:{ color:gridColor },
            ticks:{ color:axisColor, font:{size:10}, maxTicksLimit:6, callback: v => _privacyMaskAxis(kjrFmtAxis(v, { unit:'money' }, _pbCurSym())) } }
      }
    }
  });
  if (host.summaryEl){
    const rangeLabel = PB_PERIOD_LABELS[cfg.range] || 'All time';
    const unit = isCpf ? 'months' : 'days';
    host.summaryEl.innerHTML = `<span style="color:var(--text3)">${ser.labels.length} ${unit} · ${rangeLabel}</span>`;
  }
  return true;
}

function _pbMountChart(canvasId, spec){
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const old = _pbCharts[canvasId]; if (old){ try{ old.destroy(); }catch(e){} }
  _pbCharts[canvasId] = new Chart(canvas.getContext('2d'), spec);
}

/* ── History fetch (memory cached, routes through the Apps Script proxy) ── */
async function fetchStockHistory(ysyms, range){
  const rangeParam = PB_PERIODS[range] || '6mo';
  const need = ysyms.filter(s => {
    const c = _pbHistCache[s] && _pbHistCache[s][range];
    return !c || isStale(c.fetchedAt, 12);
  });
  if (need.length && getSyncUrl()){
    const base = getSyncUrl();
    const url = base + (base.includes('?') ? '&' : '?') + 'action=history&symbols=' +
                encodeURIComponent(need.join(',')) + '&range=' + rangeParam;
    const resp = await fetch(url, { method:'GET', mode:'cors', redirect:'follow' });
    const data = await resp.json();
    if (data.error && !data.history) throw new Error(data.error);
    const now = new Date().toISOString();
    // Bounded cache: a long-lived tab switching many symbols/ranges must not
    // accumulate history forever. Simple whole-cache reset above a symbol cap.
    if (Object.keys(_pbHistCache).length > 40) _pbHistCache = {};
    Object.entries(data.history || {}).forEach(([sym, h]) => {
      if (!h || h.error) return;
      if (!_pbHistCache[sym]) _pbHistCache[sym] = {};
      _pbHistCache[sym][range] = { ccy: h.ccy, points: h.points || [], fetchedAt: now };
    });
  }
  const out = {};
  ysyms.forEach(s => { const c = _pbHistCache[s] && _pbHistCache[s][range]; if (c) out[s] = c; });
  return out;
}

function pbResetChart(){
  pbState.x = []; pbState.y = []; pbState.customItems = null;
  _pbSaveState();
  pbRenderChips('x'); pbRenderChips('y');
  const kw = document.getElementById('pb-kw'); if (kw) kw.value = '';
  pbRenderChart();
}

/* ═══════ SAVED CHARTS ═══════
   DB.settings.savedCharts: null = never seeded (pbSeedDefaults will seed the
   3 built-in charts once), [] = user deliberately deleted every chart (never
   re-seed), array = the charts. pbLoadSaved() always returns an array for
   callers that iterate; pbSeedDefaults() reads the raw field directly so it
   can tell "never seeded" apart from "deliberately empty". */
function pbLoadSaved(){
  const raw = Array.isArray(DB.settings.savedCharts) ? DB.settings.savedCharts : [];
  const result = raw.filter(c => c && typeof c === 'object').map(c => {
    const srcKey = PB_SOURCES[c.source] ? c.source : 'holdings';
    const flds = pbFields({ source: srcKey });
    const mode = c.mode === 'timeseries' ? 'timeseries' : 'crosssec';
    return {
      id: kjrSafeId(c.id) || ('sc_' + Date.now() + '_' + Math.random().toString(36).slice(2,6)),
      title: typeof c.title === 'string' ? c.title : 'Chart',
      source: srcKey,
      mode,
      seriesMode: PB_SERIES_MODES.includes(c.seriesMode) ? c.seriesMode : (c.nwMode === 'byClass' ? 'split' : 'total'),
      seriesClass: PB_CLASS_KEYS.includes(c.seriesClass) ? c.seriesClass : 'cash',
      xFields: Array.isArray(c.xFields) ? c.xFields.filter(k => flds[k] && flds[k].type==='dim') : [],
      yFields: Array.isArray(c.yFields) ? c.yFields.filter(k => flds[k] && flds[k].type==='meas') : [],
      chartType: ['bar','line','doughnut','scatter'].includes(c.chartType) ? c.chartType : 'bar',
      topN: ['all','5','10','20'].includes(String(c.topN)) ? String(c.topN) : 'all',
      sort: ['desc','asc','alpha'].includes(c.sort) ? c.sort : 'desc',
      dualAxis: !!c.dualAxis,
      kwFilter: typeof c.kwFilter === 'string' ? c.kwFilter : '',
      range: PB_PERIODS[c.range] ? c.range : 'SIX_MONTHS',
      tsSymbols: Array.isArray(c.tsSymbols) ? c.tsSymbols : [],
      tsValue: c.tsValue === 'positionValue' ? 'positionValue' : 'price',
      tsAvgCost: !!c.tsAvgCost,
      pinned: !!c.pinned,
      // Read-time default only, never written on load. Charts saved before the
      // field existed stay on the dashboard, except the two seeded charts the
      // dashboard already covers: the Allocation doughnut (Where it sits) and
      // Net worth over time (the hero chart). An explicit value is always kept.
      onDashboard: typeof c.onDashboard === 'boolean' ? c.onDashboard : (c.id !== 'def_alloc' && c.id !== 'def_networth'),
      order: typeof c.order === 'number' ? c.order : 999,
    };
  }).filter(c => {
    const src = pbSource(c);
    if (src.kind === 'series') return true;
    if (c.mode === 'timeseries') return true;
    return c.xFields.length && c.yFields.length;
  });
  return result.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
}
function pbPersistSaved(charts){
  DB.settings.savedCharts = Array.isArray(charts) ? charts : [];
  return saveData();
}

let _pbSaveInFlight = false;
async function pbSaveChart(){
  if (_pbSaveInFlight) return false;
  const cfg = _pbLiveConfig();
  const src = pbSource(cfg);
  const ready = src.kind === 'series'
    ? true
    : cfg.mode === 'timeseries' ? (cfg.tsSymbols.length > 0) : (cfg.xFields.length && cfg.yFields.length);
  if (!ready){ showToast('Build a chart first'); return; }
  const flds = pbFields(cfg);
  const defTitle = src.kind === 'series'
    ? (src.key === 'cpf'
        ? (cfg.seriesMode === 'split' ? 'CPF by account' : 'CPF over time')
        : cfg.seriesMode === 'split'      ? 'Net worth by class'
        : cfg.seriesMode === 'single'     ? (PB_CLASS_LABELS[cfg.seriesClass] || 'Class') + ' over time'
        : cfg.seriesMode === 'cpfCompare' ? 'Net worth: with vs without CPF'
        : 'Net worth over time')
    : cfg.mode === 'timeseries'
    ? 'Price history · ' + PB_PERIOD_LABELS[cfg.range]
    : cfg.xFields.map(k => flds[k]?.label).join(' + ') + ' vs ' + cfg.yFields.map(k => flds[k]?.label).join(' + ');
  const title = prompt('Name this chart:', defTitle);
  if (title === null) return;
  const charts = pbLoadSaved();
  charts.push(Object.assign({ id:'sc_' + Date.now(), title: title || 'Chart', pinned:false, order:999 }, cfg, { onDashboard:true }));
  _pbSaveInFlight = true;
  let saved = false;
  try { saved = await Promise.resolve(pbPersistSaved(charts)); }
  finally { _pbSaveInFlight = false; }
  pbRenderAllSaved();
  if (saved) showToast('Chart added to dashboard', 'success');
  return saved;
}

/* Saved charts changed (add, pin, delete, undo, dashboard switch): repaint every
   surface that shows them, the dashboard cards and the Explore list. */
function pbRenderAllSaved(){
  _pbRenderDashCharts();
  _pbRenderSavedList();
}

/* Free a Chart.js instance by canvas id and forget it. Safe when none exists. */
function _pbDestroyChart(canvasId){
  const inst = _pbCharts[canvasId];
  if (inst){ try{ inst.destroy(); }catch(e){} }
  delete _pbCharts[canvasId];
}

/* Dashboard saved charts: one card per chart with onDashboard true, appended to
   #dash-stack with data-wid="chart:<id>" so Arrange can order them. Needs no
   Chart Builder, so a user who never opens Explore still gets them. Every old
   chart card goes first (its Chart instance destroyed, never only detached), so
   a chart switched off leaves no orphan node and no leaked instance. Cards draw
   only while the dashboard is on screen, a hidden page gets none until
   showPage() paints it. Never wipes the fixed widgets. */
function _pbRenderDashCharts(){
  const stack = document.getElementById('dash-stack');
  if (!stack) return;
  stack.querySelectorAll(':scope > [data-wid^="chart:"]').forEach(el => {
    el.querySelectorAll('canvas').forEach(cv => _pbDestroyChart(cv.id));
    el.remove();
  });
  if (_isPageActive('dashboard') && typeof Chart !== 'undefined'){
    buildStockChartRows();   // saved Holdings charts read these rows
    pbLoadSaved().filter(cfg => cfg.onDashboard).forEach(cfg => _pbRenderOneSaved(cfg));
  }
  _applyDashLayout();
}

/* Short descriptor under a saved chart's title: chart type and source,
   e.g. "Doughnut · Allocation". Net worth, CPF and price history always draw as lines. */
function _pbSavedDescriptor(cfg){
  const src = pbSource(cfg);
  const isSeries = src.kind === 'series';
  const isHistory = !isSeries && cfg.mode === 'timeseries';
  const types = { bar:'Bar', line:'Line', doughnut:'Doughnut', scatter:'Scatter' };
  const type = (isSeries || isHistory) ? 'Line' : (types[cfg.chartType] || 'Bar');
  return type + ' · ' + (isHistory ? 'Holdings price history' : (src.label || 'Holdings'));
}

/* Explore "Saved charts" card: every saved chart in order, each with its
   "Show on dashboard" switch, pin and delete. Switching one off keeps it saved,
   it just stops drawing on the dashboard. */
function _pbRenderSavedList(){
  const host = document.getElementById('explore-saved');
  if (!host) return;
  const charts = pbLoadSaved();
  // The list is rebuilt after every change, so hand keyboard focus back to the
  // control that had it (matched by action and chart id).
  const ae = document.activeElement;
  const focusKey = (ae && ae !== document.body && host.contains(ae))
    ? [ae.getAttribute('data-click'), ae.getAttribute('data-a0')] : null;
  const rows = charts.map(cfg => {
    const id = kjrEscape(cfg.id), title = kjrEscape(cfg.title);
    return `<div class="pb-saved-row">
      <div class="pb-saved-main">
        <div class="pb-saved-title" id="pb-sl-t-${id}">${title}</div>
        <div class="pb-saved-meta">${kjrEscape(_pbSavedDescriptor(cfg))}</div>
      </div>
      <div class="pb-saved-actions">
        <button type="button" class="switch" role="switch" aria-checked="${cfg.onDashboard ? 'true' : 'false'}" aria-labelledby="pb-sl-t-${id} pb-sl-s-${id}" data-click="pbToggleOnDashboard" data-a0="${id}"><span class="switch-track" aria-hidden="true"></span><span id="pb-sl-s-${id}">Show on dashboard</span></button>
        <button type="button" class="btn btn-sm btn-ghost" aria-describedby="pb-sl-t-${id}" data-click="pbTogglePin" data-a0="${id}">${cfg.pinned ? 'Pinned' : 'Pin'}</button>
        <button type="button" class="btn btn-sm btn-ghost" aria-label="Delete ${title}" data-click="pbDeleteSaved" data-a0="${id}"${cfg.pinned ? ' aria-disabled="true" title="Pinned, unpin it to delete"' : ''}>Delete</button>
      </div>
    </div>`;
  }).join('');
  const onCount = charts.filter(cfg => cfg.onDashboard).length;
  host.innerHTML = `<div class="card">
    <div class="card-head"><h3>Saved charts</h3>${charts.length ? `<span class="hint">${onCount} of ${charts.length} on the dashboard</span>` : ''}</div>
    ${charts.length ? rows : '<div class="pb-saved-empty">Charts you add appear here. Build one above, then choose Add to Dashboard.</div>'}
  </div>`;
  if (focusKey){
    const again = Array.from(host.querySelectorAll('[data-click]')).find(el =>
      el.getAttribute('data-click') === focusKey[0] && el.getAttribute('data-a0') === focusKey[1]);
    if (again) again.focus({ preventScroll:true });
  }
}
function _pbRenderOneSaved(cfg){
  const stack = document.getElementById('dash-stack');
  if (!stack) return;
  const wrap = document.createElement('div');
  wrap.className = 'saved-chart-card card';
  wrap.id = 'pb-sc-' + cfg.id;
  wrap.setAttribute('data-wid', 'chart:' + cfg.id);
  const src = pbSource(cfg);
  const flds = pbFields(cfg);
  const meta = src.kind === 'series'
    ? `${src.key === 'cpf' ? 'CPF' : 'Net worth'} · ${_pbSeriesViewLabel(cfg, src)} · ${PB_PERIOD_LABELS[cfg.range] || 'all time'}`
    : cfg.mode === 'timeseries'
    ? `Price history · ${PB_PERIOD_LABELS[cfg.range]} · ${cfg.tsValue==='positionValue'?'Position value':'Close price'}`
    : `X: ${cfg.xFields.map(k=>flds[k]?.label||k).join(' · ')} · Y: ${cfg.yFields.map(k=>flds[k]?.label||k).join(' · ')} · Top ${cfg.topN} · ${cfg.chartType}`;
  // The builder caption and the draw summary live in an info tip, not as
  // small print under the title; _pbDrawInto still fills #pb-sc-summary-*.
  wrap.innerHTML = `
    <div class="card-head">
      <h3>${kjrEscape(cfg.title)}${_infoTip('pb-sc-tip-' + cfg.id, 'About this chart',
        `<span>${kjrEscape(meta)}</span><span id="pb-sc-summary-${cfg.id}" class="info-pop-sum"></span>`)}</h3>
      <div style="display:flex;gap:6px;align-items:center">
        <button class="btn btn-sm btn-ghost" data-click="pbTogglePin" data-a0="${cfg.id}">${cfg.pinned ? 'Pinned' : 'Pin'}</button>
        <button class="btn btn-sm btn-ghost" data-click="pbRefreshSaved" data-a0="${cfg.id}">↻</button>
        <button class="btn btn-sm btn-ghost" data-click="pbRemoveFromDashboard" data-a0="${cfg.id}" title="Remove from dashboard" aria-label="Remove ${kjrEscape(cfg.title)} from dashboard">×</button>
      </div>
    </div>
    <div class="card-body" style="padding:12px 18px">
      <div id="pb-sc-empty-${cfg.id}" class="empty" style="display:none;padding:30px 10px"></div>
      <div id="pb-sc-wrap-${cfg.id}" style="height:260px"><canvas id="pb-sc-canvas-${cfg.id}"></canvas></div>
    </div>`;
  stack.appendChild(wrap);
  const host = { canvasId:'pb-sc-canvas-'+cfg.id, wrapEl: wrap.querySelector('#pb-sc-wrap-'+cfg.id),
                 emptyEl: wrap.querySelector('#pb-sc-empty-'+cfg.id), summaryEl: wrap.querySelector('#pb-sc-summary-'+cfg.id) };
  _pbDrawInto(host, cfg);
}
function pbRefreshSaved(id){
  const cfg = pbLoadSaved().find(c => c.id === id);
  if (!cfg) return;
  if (cfg.mode === 'timeseries'){ // bust cache so a refresh re-fetches
    (cfg.tsSymbols||[]).forEach(s => { if (_pbHistCache[s]) delete _pbHistCache[s][cfg.range]; });
  }
  const wrap = document.getElementById('pb-sc-' + id);
  const host = { canvasId:'pb-sc-canvas-'+id, wrapEl: wrap.querySelector('#pb-sc-wrap-'+id),
                 emptyEl: wrap.querySelector('#pb-sc-empty-'+id), summaryEl: wrap.querySelector('#pb-sc-summary-'+id) };
  _pbDrawInto(host, cfg).then(()=>showToast('Chart refreshed'));
}
async function pbTogglePin(id){
  const charts = pbLoadSaved();
  const cfg = charts.find(c => c.id === id);
  if (!cfg) return false;
  cfg.pinned = !cfg.pinned;
  const saved = await Promise.resolve(pbPersistSaved(charts));
  pbRenderAllSaved();
  if (saved) showToast(cfg.pinned ? 'Chart pinned — protected from delete' : 'Chart unpinned');
  return saved;
}
/* Show or hide a saved chart on the dashboard. The chart stays saved either
   way, so this never loses a configuration. Same persist-then-repaint order as
   pbTogglePin: the in-memory change stays on a failed save, the caller gets false. */
async function pbSetOnDashboard(id, on){
  const charts = pbLoadSaved();
  const cfg = charts.find(c => c.id === id);
  if (!cfg) return false;
  cfg.onDashboard = !!on;
  const saved = await Promise.resolve(pbPersistSaved(charts));
  pbRenderAllSaved();
  return saved;
}
/* The Explore "Show on dashboard" switch: flip whatever the chart has now. */
function pbToggleOnDashboard(id){
  const cfg = pbLoadSaved().find(c => c.id === id);
  return cfg ? pbSetOnDashboard(id, !cfg.onDashboard) : false;
}
/* The dashboard card's × control: hide the chart from the dashboard, never
   delete it (deleting is on Explore only), and offer Undo on the toast. */
async function pbRemoveFromDashboard(id){
  const saved = await pbSetOnDashboard(id, false);
  if (saved) showToast('Removed from dashboard, still on Explore', '', { label:'Undo', fn: () => pbSetOnDashboard(id, true) });
  return saved;
}
/* "Deleted "Allocation"": the Undo toast's words for a saved chart, in the voice of _deletedText. The title is the person's own text, so it is quoted,
   and capped at 40 characters so a long one cannot swell the toast. Plain text (the toast sets textContent). A blank title falls back to the kind of thing. */
function _pbDeletedText(cfg){
  let name = String(cfg && cfg.title != null ? cfg.title : '').trim();
  if (!name) return 'Deleted chart';
  if (name.length > 40) name = name.slice(0, 39) + '…';
  return 'Deleted "' + name + '"';
}

/* The saved charts' ids in their last known order, with the ids of recent deletes left in their places. A delete reads its neighbours from this, so an Undo knows what
   sat beside its chart even when the chart next to it was deleted first and still waits on its own Undo. Memory only, bounded, and used for nothing but placing an Undo. */
let _pbOrderMemo = [];
const PB_ORDER_MEMO_MAX = 60;

/* The current ids in their order, with each id the memo knows and the list has lost put back straight after the memo's neighbour before it. Pure. */
function _pbOrderWith(ids, memo){
  const out = ids.slice();
  let at = -1;
  (memo || []).forEach(id => {
    const i = out.indexOf(id);
    if (i >= 0){ at = i; return; }
    out.splice(++at, 0, id);
  });
  return out;
}

/* Where an undone delete puts its chart back: straight after the nearest chart that sat before it and is still saved, else straight before the nearest one
   that sat after it, else at the index it had (kept inside the list). before and after are the ids either side, nearest first, deleted neighbours included
   (see _pbOrderMemo). So a delete undone after another delete, in either order, or after a chart was added, still lands in its own place. */
function _pbUndoSlot(charts, idx, before, after){
  for (const id of before){ const at = charts.findIndex(c => c.id === id); if (at >= 0) return at + 1; }
  for (const id of after){ const at = charts.findIndex(c => c.id === id); if (at >= 0) return at; }
  return Math.max(0, Math.min(Number(idx) || 0, charts.length));
}

/* The Undo for one chart delete. It holds the chart and where it sat (not a shared slot), so two quick deletes each have their own Undo and each comes back, in either
   order. One restore at a time per Undo (a double tap does nothing the second time), and nothing happens when a chart with that id is already saved, say another
   device sent it back. A failed save still repaints, with no "restored" toast, as every other chart change does. */
function _pbRestoreFor(cfg, idx, before, after){
  let busy = false;
  return async () => {
    if (busy) return false;
    const charts = pbLoadSaved();
    if (charts.some(c => c.id === cfg.id)) return false;
    busy = true;
    let saved = false;
    try {
      charts.splice(_pbUndoSlot(charts, idx, before, after), 0, cfg);
      saved = await Promise.resolve(pbPersistSaved(charts));
    } catch (err){
      console.error('[charts] undo delete failed to save', err);
    } finally { busy = false; }
    pbRenderAllSaved();
    if (saved) showToast('Chart restored', 'success');
    return !!saved;
  };
}

/* Delete a saved chart now, with an Undo on the toast and no dialog (Step 8b did the same for a record nothing points at): a chart is a small saved setup,
   and the Undo holds all of it. A pinned chart still refuses, with the same hint. */
async function pbDeleteSaved(id){
  const charts = pbLoadSaved();
  const idx = charts.findIndex(c => c.id === id);
  if (idx < 0) return false;
  const cfg = charts[idx];
  if (cfg.pinned){ showToast('Pinned — unpin first to delete'); return false; }
  // the ids either side, nearest first, for the Undo: the saved list with the recent deletes still in their places (_pbOrderMemo)
  const ordered = _pbOrderWith(charts.map(c => c.id), _pbOrderMemo);
  _pbOrderMemo = ordered.length > PB_ORDER_MEMO_MAX ? ordered.slice(-PB_ORDER_MEMO_MAX) : ordered;
  const at = ordered.indexOf(id);
  const before = ordered.slice(0, at).reverse();
  const after = ordered.slice(at + 1);
  let saved = false;
  try { saved = await Promise.resolve(pbPersistSaved(charts.filter(c => c.id !== id))); }
  catch (err){ console.error('[charts] delete failed to save', err); }
  _pbDestroyChart('pb-sc-canvas-' + id);
  pbRenderAllSaved();
  if (!saved) return false;
  showToast(_pbDeletedText(cfg), 'success', { label:'Undo', fn: _pbRestoreFor(cfg, idx, before, after) });
  return true;
}

function pbSetSource(val){
  if (!PB_SOURCES[val]) return;
  if (pbState.source !== val){
    pbState.source = val;
    pbState.x = []; pbState.y = [];
    if (PB_SOURCES[val].kind !== 'holdings') pbState.mode = 'crosssec';
  }
  _pbSaveState();
  renderChartBuilder();
}
function pbSetSeriesView(v){
  const valid = _pbSeriesViewOpts(pbState.source).some(([k]) => k === v);
  pbState.seriesMode = valid ? v : 'total';
  _pbSaveState();
  const classWrap = document.getElementById('pb-series-class-wrap');
  if (classWrap) classWrap.style.display = (pbState.source === 'networth' && pbState.seriesMode === 'single') ? 'flex' : 'none';
  pbRenderChart();
}
function pbSetSeriesClass(c){
  pbState.seriesClass = ['stocks','cash','cpf','realestate','crypto'].includes(c) ? c : 'cash';
  _pbSaveState();
  pbRenderChart();
}

function pbSeedDefaults(){
  // Seed the three built-in charts ONCE ever. After that the user owns them:
  // deleting a default keeps it gone across reloads (no re-seeding). Brand-new
  // installs still get all three on first render.
  // DB.settings.savedCharts === null means "never seeded" (freshDB default);
  // once seeded it is always an array, even [] after the user deletes every
  // chart, so [] must never be mistaken for "never seeded" (that would
  // resurrect deleted defaults on next boot).
  if (DB.settings.savedCharts !== null) return;
  const charts = pbLoadSaved();
  const ids = new Set(charts.map(c => c.id));
  const defaults = [
    // Net worth over time is seeded off the dashboard (the hero chart covers it), still listed on Explore.
    { id:'def_networth',  title:'Net worth over time', source:'networth',  mode:'crosssec', seriesMode:'total',
      range:'ONE_YEAR',    xFields:[], yFields:[], chartType:'line', topN:'all', sort:'alpha',
      dualAxis:false, kwFilter:'', tsSymbols:[], tsValue:'price', tsAvgCost:false, pinned:true, onDashboard:false, order:0 },
    // Allocation is seeded off the dashboard (its own allocation widgets cover it), still listed on Explore.
    { id:'def_alloc',     title:'Allocation',          source:'allocation', mode:'crosssec', seriesMode:'total',
      range:'SIX_MONTHS', xFields:['assetClass'], yFields:['value'], chartType:'doughnut', topN:'all', sort:'desc',
      dualAxis:false, kwFilter:'', tsSymbols:[], tsValue:'price', tsAvgCost:false, pinned:true, onDashboard:false, order:1 },
    { id:'def_cashflow',  title:'Cashflow',             source:'cashflow',   mode:'crosssec', seriesMode:'total',
      range:'SIX_MONTHS', xFields:['month'], yFields:['income','expense'], chartType:'bar', topN:'all', sort:'alpha',
      dualAxis:false, kwFilter:'', tsSymbols:[], tsValue:'price', tsAvgCost:false, pinned:true, onDashboard:true, order:2 },
  ];
  defaults.forEach(def => { if (!ids.has(def.id)) charts.push(def); });
  charts.sort((a,b) => (a.order??999) - (b.order??999));
  // Always persist here, even if charts was already []: this is what flips
  // savedCharts from null ("never seeded") to a real array, so we never
  // re-enter this branch and resurrect a default the user later deletes.
  pbPersistSaved(charts);
}

/* D1: one-time migration off the four localStorage keys (pre-v2.37) into
   DB.settings, so saved charts, live builder state, seeded-defaults status
   and dash layout ride sync/export/import like the rest of the DB. Runs once
   on boot, after loadLocal() but before the first renderAll(). Guarded on the
   DB fields still being at their fresh defaults, so it never clobbers data
   that already migrated (e.g. arrived via a cloud pull on a second device).
   Removes the old keys afterwards and persists via saveData() (not
   saveLocal()) so the migrated state syncs immediately rather than waiting
   for the next unrelated edit. */
function migrateDeviceLocalChartState(){
  let migrated = false;
  try {
    const oldState = JSON.parse(localStorage.getItem(PB_STATE_KEY) || 'null');
    if (oldState && DB.settings.chartBuilder === null){
      DB.settings.chartBuilder = oldState;
      migrated = true;
    }
  } catch(e){}
  try {
    const oldSaved = JSON.parse(localStorage.getItem(PB_SAVED_KEY) || 'null');
    const wasSeeded = localStorage.getItem(PB_SEEDED_KEY) === '1';
    if (DB.settings.savedCharts === null && (Array.isArray(oldSaved) || wasSeeded)){
      // Old device had either real charts, or an empty-but-seeded state
      // (user deleted every chart), both must carry over as an array so
      // pbSeedDefaults() never re-seeds on this device.
      DB.settings.savedCharts = Array.isArray(oldSaved) ? oldSaved : [];
      migrated = true;
    }
  } catch(e){}
  try {
    const oldLayout = JSON.parse(localStorage.getItem(DASH_LAYOUT_KEY) || 'null');
    if (Array.isArray(oldLayout) && oldLayout.length && DB.settings.dashLayout.length === 0){
      DB.settings.dashLayout = oldLayout;
      migrated = true;
    }
  } catch(e){}
  localStorage.removeItem(PB_STATE_KEY);
  localStorage.removeItem(PB_SAVED_KEY);
  localStorage.removeItem(PB_SEEDED_KEY);
  localStorage.removeItem(DASH_LAYOUT_KEY);
  // Always reload the module-level builder state here, not only on migration:
  // pbState was initialised at parse time against the empty freshDB(), and
  // loadLocal() has since replaced DB with the real data. Without this, a
  // saved builder config would be ignored on every normal boot.
  pbState = _pbLoadState();
  if (migrated){
    saveData();                 // persists locally AND syncs, so the migration is not device-local
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   SECTOR ALLOCATION — stacked bar + cyclical/defensive split + flags
   ═══════════════════════════════════════════════════════════════════════ */
/* Weights use market value when every holding is priced, else fall back to
   cost basis for ALL rows — mixing the two bases would distort the split.
   'ETF / Fund' is excluded from the sector-concentration flag (a broad index
   fund is diversification, not concentration), but a single holding above
   25% still flags, ETF or not. */
function renderSectorAllocation(rows, anyPriceMissing){
  if (!rows.length) return '';
  const useMv = !anyPriceMissing;
  const basisOf = r => useMv ? (r.mv != null ? r.mv : 0) : (r.cost || 0);
  const total = roundMoney(rows.reduce((a, r) => a + basisOf(r), 0));
  if (total <= 0) return '';

  if (!rows.some(r => r.s.sector)){
    return `<div class="card alloc-card"><div class="card-body">
      <div class="alloc-head">Sector allocation</div>
      <div class="empty-sub">Tag a sector on each holding (Edit → Sector) to see the split here, plus the cyclical/defensive balance.</div>
    </div></div>`;
  }

  const bySector = {};
  rows.forEach(r => {
    const k = r.s.sector || 'Untagged';
    bySector[k] = (bySector[k] || 0) + basisOf(r);
  });
  const entries = Object.entries(bySector)
    .map(([sector, v]) => ({ sector, v, pct: safeRatio(v, total) }))
    .filter(e => e.pct != null && e.pct > 0)
    .sort((a, b) => b.v - a.v);

  // Rank-ordered token palette; Untagged is always neutral grey. Seven hues
  // cycle, so adjacent segments can never share a colour.
  const PALETTE = ['var(--accent)','var(--blue)','var(--green)','var(--amber)','var(--purple)','var(--accent2)','var(--red)'];
  let ci = 0;
  entries.forEach(e => { e.color = e.sector === 'Untagged' ? 'var(--border2)' : PALETTE[ci++ % PALETTE.length]; });

  const bar = entries.map(e =>
    `<div class="alloc-seg" style="width:${e.pct}%;background:${e.color}" title="${kjrEscape(e.sector)} ${e.pct.toFixed(1)}%"></div>`).join('');

  // Legend cap (QA #Med-2): with 25+ sectors tagged, the legend list drowned
  // the card and ran under the mobile bottom tab bar. Drop rows that round
  // to "0.0%" (a real position too small to show, not a real gap in the
  // data), then cap the rest to the top 8 by value with the remainder
  // rolled into one "Other" row. The stacked bar above is untouched, every
  // segment still renders there, this only shortens the text legend below it.
  const legendSource = entries.filter(e => e.pct >= 0.05);
  let legendEntries = legendSource;
  if (legendSource.length > 8) {
    const top = legendSource.slice(0, 8);
    const restV = legendSource.slice(8).reduce((a, e) => a + e.v, 0);
    legendEntries = top.concat([{ sector: 'Other', v: restV, pct: safeRatio(restV, total), color: 'var(--border2)' }]);
  }
  const legend = legendEntries.map(e =>
    `<span class="alloc-key"><span class="alloc-dot" style="background:${e.color}"></span>${kjrEscape(e.sector)} ${e.pct.toFixed(1)}%</span>`).join('');

  // Cyclical / defensive / sensitive split (sectorClass from kjr-core.js).
  const cls = { cyclical: 0, defensive: 0, sensitive: 0 };
  let unclass = 0;
  entries.forEach(e => {
    const c = sectorClass(e.sector);
    if (c) cls[c] += e.v; else unclass += e.v;
  });
  const splitParts = [];
  if (cls.cyclical)  splitParts.push('Cyclical '    + safeRatio(cls.cyclical,  total).toFixed(0) + '%');
  if (cls.sensitive) splitParts.push('Sensitive '   + safeRatio(cls.sensitive, total).toFixed(0) + '%');
  if (cls.defensive) splitParts.push('Defensive '   + safeRatio(cls.defensive, total).toFixed(0) + '%');
  if (unclass)       splitParts.push('Unclassified ' + safeRatio(unclass,      total).toFixed(0) + '%');

  return `<div class="card alloc-card"><div class="card-body">
    <div class="alloc-head">Sector allocation <span class="hint">${useMv ? 'by market value' : 'by cost (prices missing)'}</span></div>
    <div class="alloc-stack">${bar}</div>
    <div class="alloc-legend">${legend}</div>
    ${splitParts.length ? `<div class="alloc-split" title="Cyclical sectors move with the economy, defensive demand holds in a downturn, sensitive sit in between (tech, energy, telecoms)">${splitParts.join(' · ')}</div>` : ''}
  </div></div>`;
}

/* ═══════════════════════════════════════════════════════════════════════
   WATCHLIST — tickers you do not own yet. Same price pipeline as holdings
   (symbols join the refresh union), fixed lean columns, no money maths.
   ═══════════════════════════════════════════════════════════════════════ */
function renderWatchlist(){
  const el = document.getElementById('stocks-watchlist');
  if (!el) return;
  const list = DB.watchlist || [];

  const head = `
    <div class="card">
      <div class="card-head">
        <h3>Watchlist</h3>
        <button class="btn btn-primary btn-sm" data-click="openEntity" data-a0="watchlist">＋ Add ticker</button>
      </div>`;

  if (!list.length){
    el.innerHTML = head + `<div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('board')}</div><div class="empty-title">Nothing on watch</div><div class="empty-sub">Track tickers you are waiting to buy. Set a target price and the row flags when the market gets there. Watchlist symbols refresh together with your holdings.</div><button class="btn btn-primary" data-click="openEntity" data-a0="watchlist" style="margin-top:14px">＋ Add ticker</button></div></div></div>`;
    return;
  }

  // Map to rows so sort accessors can reference computed quote data.
  const wlRows = list.map(w => {
    const px  = priceFor('watchlist', w);
    const ccy = (px && px.currency) || (w.market === 'SGX' ? 'SGD' : 'USD');
    return { w, px, ccy };
  });

  // Strict SGD sort values keep unknown-FX rows unavailable instead of treating
  // their native amount as SGD. Nulls sort after comparable values.
  const WL_SORT_VALS = {
    symbol: r => r.w.symbol || '',
    market: r => r.w.market || '',
    sector: r => r.w.sector || '',
    price:  r => (r.px && r.px.price != null) ? sgdOrNull(r.px.price, r.ccy) : null,
    dayPct: r => (r.px && r.px.changePct != null) ? r.px.changePct : null,
    pos52w: r => r.px ? rangePosition(r.px.price, r.px.week52Low, r.px.week52High) : null,
    peTtm:  r => (r.px && r.px.fund && r.px.fund.trailingPE  != null) ? r.px.fund.trailingPE  : null,
    pb:     r => (r.px && r.px.fund && r.px.fund.priceToBook != null) ? r.px.fund.priceToBook : null,
    target: r => { const t = _wlTarget(r.w); return t != null ? sgdOrNull(t, r.ccy) : null; }
  };

  const wlSort = DB.settings.watchlistSort || {};
  const wlSortFn = (wlSort.key && wlSort.dir && WL_SORT_VALS[wlSort.key]) ? WL_SORT_VALS[wlSort.key] : null;
  if (wlSortFn){
    const dir = wlSort.dir === 'desc' ? -1 : 1;
    wlRows.sort((a, b) => {
      const va = wlSortFn(a), vb = wlSortFn(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (typeof va === 'string' || typeof vb === 'string')
        ? dir * String(va).localeCompare(String(vb))
        : dir * (va - vb);
    });
  } else {
    // Default: alpha by symbol.
    wlRows.sort((a, b) => String(a.w.symbol || '').localeCompare(String(b.w.symbol || '')));
  }

  // Sortable header for watchlist — uses data-wl-sort-key to avoid routing to setStockSort.
  const wlTh = (key, lbl, extraCls) => {
    const active = wlSort.key === key && wlSort.dir;
    const glyph = active ? `<span class="sort-glyph" aria-hidden="true">${wlSort.dir === 'asc' ? '▲' : '▼'}</span>` : '';
    const ariaSort = active ? (wlSort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
    const label = kjrEscape(String(lbl).replace(/<[^>]*>/g, '').trim());
    return `<th class="sortable sortable-button${extraCls||''}" data-wl-sort-key="${key}" aria-sort="${ariaSort}"><button type="button" class="sort-button" aria-label="Sort by ${label}">${lbl}${glyph}</button></th>`;
  };

  // The phone list (640px and below) reads the same sorted rows as the table, in the same pass (_wlListModel).
  el.innerHTML = head + `
    <div class="tbl-wrap hd-only"><table class="holdings"><thead><tr>
      ${wlTh('symbol','Symbol',' tl')}${wlTh('market','Market',' tl')}${wlTh('sector','Sector',' tl')}
      ${wlTh('price','Price')}${wlTh('dayPct','Day %')}${wlTh('pos52w','52w pos')}
      ${wlTh('peTtm','P/E')}${wlTh('pb','P/B')}${wlTh('target','Target')}
      <th class="tl">Notes</th><th></th>
    </tr></thead><tbody>
      ${wlRows.map(({ w, px, ccy }) => {
        const f   = px && px.fund;
        const priceCell = (px && px.price != null)
          ? fmtSgdOrNative(px.price, ccy) + (isStale(px.fetchedAt, 24) ? ' <span class="hint">(stale)</span>' : '')
          : '<span class="price-stale">—</span>';
        const dayCell = (px && px.changePct != null)
          ? `<span class="${px.changePct >= 0 ? 'pos' : 'neg'}">${fmtPct(px.changePct)}</span>` : '—';
        const posV = px ? rangePosition(px.price, px.week52Low, px.week52High) : null;
        const posCell = posV != null ? `<span title="0% = 52w low, 100% = 52w high">${(posV*100).toFixed(0)}%</span>` : '—';
        const peCell = (f && f.trailingPE  != null) ? f.trailingPE.toFixed(1)  : '—';
        const pbCell = (f && f.priceToBook != null) ? f.priceToBook.toFixed(2) : '—';
        // Buy target lives in the ticker's own currency, so the comparison
        // against the native quote price needs no FX at all.
        const target = _wlTarget(w);
        const atTarget = (target != null && px && px.price != null && px.price <= target);
        const targetCell = target != null
          ? fmtSgdOrNative(target, ccy) + (atTarget ? ' <span class="wl-hit">✓ At target</span>' : '')
          : '—';
        const ax = encodeURIComponent(yahooSymbol(w));
        return `<tr>
          <td class="tl cell-sym">${kjrEscape(w.symbol)}</td>
          <td class="tl"><span class="tag ${w.market === 'SGX' ? 'sgx' : 'us'}">${kjrEscape(w.market || '')}</span></td>
          <td class="tl">${w.sector ? kjrEscape(w.sector) : '—'}</td>
          <td class="num">${priceCell}</td>
          <td class="num pct">${dayCell}</td>
          <td class="num pct">${posCell}</td>
          <td class="num">${peCell}</td>
          <td class="num">${pbCell}</td>
          <td class="num">${targetCell}</td>
          <td class="tl wl-note" title="${kjrEscape(w.notes || '')}">${w.notes ? kjrEscape(w.notes) : ''}</td>
          <td class="row-actions">
            <a class="btn btn-sm btn-ghost" href="../Trading/index.html?symbol=${ax}" target="_blank" rel="noopener" title="Open chart analysis for ${kjrEscape(w.symbol)}">Analyse</a>
            <button class="btn btn-sm btn-ghost btn-edit" data-edit-table="watchlist" data-edit-id="${kjrEscape(w.id)}">Edit</button>
          </td>
        </tr>`;
      }).join('')}
    </tbody></table></div>
    <div class="hl hl-2" role="group" aria-label="Watchlist">${wlRows.map(r => _wlRowHtml(_wlListModel(r))).join('')}</div></div>
  `;
}

/* ═══════════════════════════════════════════════════════════════════════
   WATCHLIST+ BOARD — a standalone Yahoo-style view over the watchlist
   tickers (DB.watchlist), with fully customisable columns. Tickers are
   still managed on the Stocks tab; this board is read + column choice only.
   Same price pipeline as holdings, so quotes are already fetched + cached.
   ═══════════════════════════════════════════════════════════════════════ */
function renderBoard(){
  const el = document.getElementById('board-list');
  if (!el) return;
  const list = DB.watchlist || [];

  if (!list.length){
    el.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('board')}</div><div class="empty-title">No tickers yet</div><div class="empty-sub">This board mirrors your Watchlist. Add tickers on the Stocks tab (under Watchlist), then shape the columns here with the Columns button. Symbols refresh together with your holdings.</div></div></div></div>`;
    return;
  }

  // Same row prep as the Watchlist, so quotes/fundamentals are shared.
  const rows = list.map(w => {
    const px  = priceFor('watchlist', w);
    const ccy = (px && px.currency) || (w.market === 'SGX' ? 'SGD' : 'USD');
    return { w, px, ccy };
  });

  // Strict SGD sort values keep unknown-FX rows unavailable instead of treating
  // their native amount as SGD. Nulls sort after comparable values.
  const BOARD_SORT_VALS = {
    symbol:     r => r.w.symbol || '',
    companyName:r => (r.px && r.px.shortName) || '',
    market:     r => r.w.market || '',
    sector:     r => r.w.sector || '',
    price:      r => (r.px && r.px.price != null) ? sgdOrNull(r.px.price, r.ccy) : null,
    change:     r => (r.px && r.px.change != null) ? sgdOrNull(r.px.change, r.ccy) : null,
    changePct:  r => (r.px && r.px.changePct != null) ? r.px.changePct : null,
    prevClose:  r => (r.px && r.px.previousClose != null) ? sgdOrNull(r.px.previousClose, r.ccy) : null,
    dayRange:   r => (r.px && r.px.dayHigh != null) ? sgdOrNull(r.px.dayHigh, r.ccy) : null,
    week52:     r => (r.px && r.px.week52High != null) ? sgdOrNull(r.px.week52High, r.ccy) : null,
    pos52w:     r => r.px ? rangePosition(r.px.price, r.px.week52Low, r.px.week52High) : null,
    volume:     r => (r.px && r.px.volume != null) ? r.px.volume : null,
    mktCap:     r => (r.px && r.px.fund && r.px.fund.marketCap  != null) ? sgdOrNull(r.px.fund.marketCap, r.px.fund.currency || r.px.currency || r.ccy) : null,
    peTtm:      r => (r.px && r.px.fund && r.px.fund.trailingPE != null) ? r.px.fund.trailingPE : null,
    peFwd:      r => (r.px && r.px.fund && r.px.fund.forwardPE  != null) ? r.px.fund.forwardPE : null,
    pb:         r => (r.px && r.px.fund && r.px.fund.priceToBook!= null) ? r.px.fund.priceToBook : null,
    beta:       r => (r.px && r.px.fund && r.px.fund.beta       != null) ? r.px.fund.beta : null,
    payout:     r => (r.px && r.px.fund && r.px.fund.payoutRatio!= null) ? r.px.fund.payoutRatio : null,
    exchange:   r => (r.px && r.px.exchange) || '',
    target:     r => { const t = _wlTarget(r.w); return t != null ? sgdOrNull(t, r.ccy) : null; },
    updated:    r => (r.px && r.px.fetchedAt) || null
  };

  const sort = DB.settings.boardSort || {};
  const sortFn = (sort.key && sort.dir && BOARD_SORT_VALS[sort.key]) ? BOARD_SORT_VALS[sort.key] : null;
  if (sortFn){
    const dir = sort.dir === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      const va = sortFn(a), vb = sortFn(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (typeof va === 'string' || typeof vb === 'string')
        ? dir * String(va).localeCompare(String(vb))
        : dir * (va - vb);
    });
  } else {
    rows.sort((a, b) => String(a.w.symbol || '').localeCompare(String(b.w.symbol || '')));
  }

  const cols = orderedCols('board').filter(c => c.visible);
  // Sortable header — data-board-sort-key keeps it off the holdings/watchlist routers.
  const th = (key, lbl, extraCls) => {
    const active = sort.key === key && sort.dir;
    const glyph = active ? `<span class="sort-glyph" aria-hidden="true">${sort.dir === 'asc' ? '▲' : '▼'}</span>` : '';
    const ariaSort = active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
    const label = kjrEscape(String(lbl).replace(/<[^>]*>/g, '').trim());
    return `<th class="sortable sortable-button${extraCls || ''}" data-board-sort-key="${key}" aria-sort="${ariaSort}"><button type="button" class="sort-button" aria-label="Sort by ${label}">${lbl}${glyph}</button></th>`;
  };
  const headCells = cols.map(c => {
    const lbl = typeof c.label === 'function' ? c.label() : c.label;
    const tl  = (c.cls && c.cls.indexOf('tl') > -1) ? ' tl' : '';
    return BOARD_SORT_VALS[c.key] ? th(c.key, lbl, tl) : `<th class="${tl ? 'tl' : ''}">${lbl}</th>`;
  }).join('');

  // fmt() converts SGD into the active display currency. Render in this tab's
  // own currency, then restore: renderBoard also runs inside renderStocks,
  // which keeps the stocks currency for the rest of its work.
  const _prevCcy = _renderCcy;
  setRenderCcy('board');
  el.innerHTML = `
    <div class="card"><div class="tbl-wrap"><table class="holdings"><thead><tr>
      ${th('symbol', 'Symbol', ' tl sticky-col')}${headCells}<th></th>
    </tr></thead><tbody>
      ${rows.map(r => {
        const cells = cols.map(c => `<td class="${c.cls}">${c.render(r)}</td>`).join('');
        const ax = encodeURIComponent(yahooSymbol(r.w));
        return `<tr>
          <td class="tl cell-sym sticky-col">${kjrEscape(r.w.symbol)}</td>
          ${cells}
          <td class="row-actions">
            <a class="btn btn-sm btn-ghost" href="../Trading/index.html?symbol=${ax}" target="_blank" rel="noopener" title="Open chart analysis for ${kjrEscape(r.w.symbol)}">Analyse</a>
            <button class="btn btn-sm btn-ghost btn-edit" data-edit-table="watchlist" data-edit-id="${kjrEscape(r.w.id)}">Edit</button>
          </td>
        </tr>`;
      }).join('')}
    </tbody></table></div></div>
  `;
  _renderCcy = _prevCcy;
}
/* Header click cycle: asc → desc → clear. Mirrors setWatchlistSort. */
function setBoardSort(key){
  const cur = DB.settings.boardSort || {};
  DB.settings.boardSort = cur.key !== key ? { key, dir:'asc' }
    : cur.dir === 'asc' ? { key, dir:'desc' }
    : { key:null, dir:null };
  saveData(); renderBoard();
}

/* ═══════════════════════════════════════════════════════════════════════
   COLUMN MANAGER (generic) — toggle visibility + reorder for any COLSETS
   surface (Holdings, Watchlist+ board). Arrow-based reorder works on desktop
   and touch alike (HTML5 drag is dead on touch, lessons.md). Changes persist
   to the surface's settings key and re-render immediately.
   ═══════════════════════════════════════════════════════════════════════ */
function renderColsPanel(setKey){
  const cs = COLSETS[setKey];
  const body = document.getElementById(cs.body);
  if (!body) return;
  const cols = orderedCols(setKey);
  const anyBackend = cols.some(c => c.backend);
  body.innerHTML = cols.map((c, i) => {
    const lbl = cs.labels[c.key] || c.key;
    const warn = c.backend ? ' <span class="hint ico-warn" role="img" aria-label="Needs the updated Apps Script" title="Populated on price refresh. Requires apps-script.gs v1.2 or later deployed.">' + WARN_ICON + '</span>' : '';
    return `<div class="col-mgr-row">
      <span class="col-mgr-move">
        <button class="btn btn-ghost btn-xs" title="Move up" aria-label="Move ${lbl} up" data-click="moveCol" data-a0="${setKey}" data-a1="${c.key}" data-a2="-1" ${i===0?'disabled':''}>↑</button>
        <button class="btn btn-ghost btn-xs" title="Move down" aria-label="Move ${lbl} down" data-click="moveCol" data-a0="${setKey}" data-a1="${c.key}" data-a2="1" ${i===cols.length-1?'disabled':''}>↓</button>
      </span>
      <label class="col-mgr-lbl"><input type="checkbox" ${c.visible?'checked':''} data-change="toggleCol" data-a0="${setKey}" data-a1="${c.key}"> <span>${lbl}${warn}</span></label>
    </div>`;
  }).join('') + (anyBackend
    ? `<div class="hint" style="margin-top:10px;font-size:12px">${WARN_ICON} Day range, 52-week range and volume need the updated Apps Script. Redeploy the backend (see README) to fill them, otherwise they show the empty token.</div>`
    : '');
}
/* Same focus-trap pattern as openEntityModal: keydown scoped to the overlay
   (not document), Tab wraps, Escape closes, focus returns to the opener. */
let _colsOpener = null, _colsKeyTrap = null;
function openColumns(setKey, opener){
  const cs = COLSETS[setKey];
  DB.settings[cs.key] = reconcileCols(DB.settings[cs.key], cs.reg);
  renderColsPanel(setKey);
  const ov = document.getElementById(cs.modal);
  if (!ov) return;
  _colsOpener = _dialogOpener(opener);   // the clicked Columns button, Safari does not focus it on a click
  if (_colsKeyTrap) ov.removeEventListener('keydown', _colsKeyTrap);
  _colsKeyTrap = function(e){
    if (e.key === 'Escape'){ e.preventDefault(); closeColumns(setKey); return; }
    if (e.key !== 'Tab') return;
    const focusable = Array.from(ov.querySelectorAll('input:not([disabled]),button:not([disabled])'))
      .filter(el => el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey){ if (document.activeElement === first){ e.preventDefault(); last.focus(); } }
    else           { if (document.activeElement === last) { e.preventDefault(); first.focus(); } }
  };
  ov.addEventListener('keydown', _colsKeyTrap);
  ov.classList.add('open');
  setTimeout(() => { const first = ov.querySelector('input,button'); if (first) first.focus(); }, 50);
}
function closeColumns(setKey){
  const ov = document.getElementById(COLSETS[setKey].modal);
  if (!ov) return;
  if (_colsKeyTrap){ ov.removeEventListener('keydown', _colsKeyTrap); _colsKeyTrap = null; }
  ov.classList.remove('open');
  if (_modalFocusVisible(_colsOpener)) _modalFocusElement(_colsOpener);
  _colsOpener = null;
}
function _persistCols(setKey){ saveData(); COLSETS[setKey].rerender(); renderColsPanel(setKey); }
function toggleCol(setKey, colKey){
  const cs = COLSETS[setKey];
  const arr = reconcileCols(DB.settings[cs.key], cs.reg);
  const e = arr.find(x => x.key === colKey); if (e) e.visible = !e.visible;
  DB.settings[cs.key] = arr; _persistCols(setKey);
}
function moveCol(setKey, colKey, dir){
  const cs = COLSETS[setKey];
  const arr = reconcileCols(DB.settings[cs.key], cs.reg);
  const i = arr.findIndex(x => x.key === colKey); if (i < 0) return;
  const j = i + dir; if (j < 0 || j >= arr.length) return;
  const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  DB.settings[cs.key] = arr; _persistCols(setKey);
}
function resetColumns(setKey){
  const cs = COLSETS[setKey];
  DB.settings[cs.key] = defaultCols(cs.reg); _persistCols(setKey);
}
/* Holdings modal wrappers — keep the existing #stock-cols-modal markup working. */
function openStockColumns(opener){ openColumns('stocks', opener); }
function closeStockColumns(){ closeColumns('stocks'); }
function resetStockColumns(){ resetColumns('stocks'); }

/* Upcoming dividend payments — shows holdings with ex-dates in the next 90 days.
   Takes the full (unfiltered) rows array from renderStocks so share counts and
   derived values are already computed and don't need to be recalculated. */
/* Stock rows with a positive dividend per share and an ex-date between two ISO
   dates (inclusive), soonest first. The Upcoming dividends card and the
   dashboard Coming up list both use this rule. */
function _upcomingDividendRows(rows, fromISO, toISO){
  return (rows || [])
    .filter(r => r.s.divExDate && Number(r.s.divPerShare) > 0
               && r.s.divExDate >= fromISO && r.s.divExDate <= toISO)
    .sort((a, b) => a.s.divExDate < b.s.divExDate ? -1 : a.s.divExDate > b.s.divExDate ? 1 : 0);
}

function renderDividendTimeline(rows){
  const el = document.getElementById('stocks-dividends');
  if (!el) return;

  const today = _isoDateSG(new Date());
  const cutoff = _isoDateSG(new Date(Date.now() + 90 * 86400000));

  // Filter: ex-date set, positive divPerShare, ex-date in today..today+90d window
  const upcoming = _upcomingDividendRows(rows, today, cutoff);

  // Check whether any stock at all has an ex-date (for empty-state messaging)
  const anyExDate = rows.some(r => r.s.divExDate && Number(r.s.divPerShare) > 0);

  if (!rows.length || (!anyExDate && !upcoming.length)){
    // No holdings or no holdings with ex-dates — render prompt to set one
    if (!rows.length){
      el.innerHTML = '';
      return;
    }
    el.innerHTML = `<div class="card"><div class="card-head"><h3>Upcoming dividends <span class="badge badge-muted">next 90 days</span></h3></div>
      <div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('cashflow')}</div>
      <div class="empty-title">No ex-dates set</div>
      <div class="empty-sub">Set an ex-date on any holding to track upcoming payments.</div>
      </div></div></div>`;
    return;
  }

  if (!upcoming.length){
    // Ex-dates exist but none in window
    el.innerHTML = `<div class="card"><div class="card-head"><h3>Upcoming dividends <span class="badge badge-muted">next 90 days</span></h3></div>
      <div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('cashflow')}</div>
      <div class="empty-title">No payments due in the next 90 days</div>
      <div class="empty-sub">Update ex-dates after each declaration to keep this current.</div>
      </div></div></div>`;
    return;
  }

  // One view per payment (_dividendView), read by the table below and by the phone list, so the two never disagree.
  const views = upcoming.map(_dividendView);
  const rows2 = views.map(v => `<tr>
      <td class="tl">${kjrEscape(v.sym)}</td>
      <td class="tl">${kjrEscape(v.exText)}</td>
      <td class="tl">${v.payText ? kjrEscape(v.payText) : '—'}</td>
      <td class="num">${v.sharesText}</td>
      <td class="num">${v.perText}</td>
      <td class="num">${v.incomeText}</td>
    </tr>`).join('');

  el.innerHTML = `<div class="card">
    <div class="card-head"><h3>Upcoming dividends <span class="badge badge-muted">next 90 days</span></h3></div>
    <div class="card-body p0 hl-host"><div class="tbl-wrap hd-only"><table class="tbl">
      <thead><tr>
        <th class="tl">Symbol</th><th class="tl">Ex-date</th><th class="tl">Pay date</th>
        <th class="num">Shares</th><th class="num">Div/share (SGD)</th><th class="num">Est. income (SGD)</th>
      </tr></thead>
      <tbody>${rows2}</tbody>
    </table></div>
    <div class="hl hl-2" role="group" aria-label="Upcoming dividends">${views.map(_dividendRowHtml).join('')}</div>
    <div class="card-hint">Update ex-dates after each declaration to keep this current.</div>
    </div></div>`;
}

/* Trade ledger card — sits below the positions table. Lists every buy/sell
   across all stocks; positions derive their shares + avg cost from these. */
function renderStockTxns(){
  setRenderCcy('stocks');
  const el = document.getElementById('stocks-ledger');
  if (!el) return;
  const stocks = DB.stocks || [];
  if (!stocks.length){ el.innerHTML = ''; return; } // no stocks → no ledger yet

  const symbolOf = id => { const s = stocks.find(x => x.id === id); return s ? s.symbol : '—'; };
  const ccyOf    = id => { const s = stocks.find(x => x.id === id); return s ? (s.currency || (s.market === 'SGX' ? 'SGD' : 'USD')) : 'SGD'; };
  const allTxns  = (DB.stockTxns || []).slice();
  const txns     = allTxns.slice().sort((a,b) => String(b.date||'').localeCompare(String(a.date||'')));

  const flatActive    = _ledgerView !== 'by-stock';
  const viewToggle    = `<div class="btn-group" style="display:inline-flex;gap:2px">
    <button class="btn btn-sm${flatActive?' btn-active':' btn-ghost'}" data-click="ledgerViewFlat">Flat</button>
    <button class="btn btn-sm${!flatActive?' btn-active':' btn-ghost'}" data-click="ledgerViewByStock">By stock</button>
  </div>`;

  const head = `<div class="card">
    <div class="card-head">
      <h3>Trade history</h3>
      <div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap">
        ${viewToggle}
        <button class="btn btn-sm btn-ghost" data-click="exportLedgerCSV">Export CSV</button>
        <button class="btn btn-sm btn-ghost" data-click="clickIbkrFile">Import IBKR CSV</button>
        <input type="file" id="ibkr-file-input" accept=".csv" style="display:none" data-change="ibkrFileSelected">
        <button class="btn btn-primary btn-sm" data-click="openEntity" data-a0="stockTxns">＋ Add trade</button>
      </div>
    </div>`;

  if (!txns.length){
    el.innerHTML = head + `<div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('stocks')}</div><div class="empty-title">No trades logged</div><div class="empty-sub">Log buys and sells here and the position above will track shares, average cost, and realised P&amp;L automatically. Without trades, the position uses the figures you typed in.</div></div></div></div>`;
    return;
  }

  // One view per trade (_stockTxnView), read by the table row and by the phone list row, so the two never disagree.
  const txnRow = v => `<tr>
      <td class="tl">${kjrEscape(v.dateText)}</td>
      <td class="tl cell-sym">${v.showSymbol ? kjrEscape(v.sym) : ''}</td>
      <td class="tl"><span class="tag ${v.cls}">${v.sell ? 'SELL' : 'BUY'}</span></td>
      <td class="num">${v.qty}</td>
      <td class="num">${v.priceText}</td>
      <td class="num muted">${v.feesText || '—'}</td>
      <td class="num">${v.valueText}</td>
      <td class="tl muted">${kjrEscape(v.notes)}</td>
      <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="stockTxns" data-edit-id="${kjrEscape(v.id)}">Edit</button></td>
    </tr>`;
  const viewOf = (t, showSymbol) => Object.assign(_stockTxnView(t, symbolOf, ccyOf), { showSymbol });

  const colHead = `<thead><tr>
    <th class="tl">Date</th><th class="tl">Stock</th><th class="tl">Side</th><th>Shares</th><th>Price</th><th>Fees</th><th>Value</th><th class="tl">Notes</th><th></th>
  </tr></thead>`;

  let bodyHTML = '', listHTML = '';
  if (flatActive){
    const views = txns.map(t => viewOf(t, true));
    bodyHTML = views.map(txnRow).join('');
    listHTML = views.map(v => _stockTxnRowHtml(v, true)).join('');
  } else {
    // Group by stock, ordered alpha by symbol
    const groups = {};
    allTxns.forEach(t => { (groups[t.stockId] = groups[t.stockId] || []).push(t); });
    const stockOrder = Object.keys(groups).sort((a,b) => symbolOf(a).localeCompare(symbolOf(b)));
    stockOrder.forEach(sid => {
      const grpTxns = groups[sid].slice().sort((a,b) => String(a.date||'').localeCompare(String(b.date||'')));
      const sym = symbolOf(sid);
      const ccy = ccyOf(sid);
      const pos = deriveStockPosition(sid);
      const posView = pos ? _stockPositionView(pos, ccy) : null;
      const views = grpTxns.map(t => viewOf(t, false));
      const subtotal = posView
        ? `<tr class="subtotal-row">
            <td colspan="3" class="tl muted">Position</td>
            <td class="num">${posView.shares}</td>
            <td class="num">${posView.avgText}</td>
            <td></td>
            <td class="num"><span class="${posView.plCls}">${posView.plText}</span></td>
            <td class="tl muted">realised P&amp;L</td><td></td>
          </tr>`
        : '';
      bodyHTML += `<tr class="ledger-group-row"><td colspan="9" class="tl"><strong>${kjrEscape(sym)}</strong> <span class="muted">— ${grpTxns.length} trade${grpTxns.length!==1?'s':''}</span></td></tr>
        ${views.map(txnRow).join('')}
        ${subtotal}`;
      // The phone list: the stock's heading, its trades, then its position line, in the table's order.
      listHTML += _stockGroupHtml(sym, grpTxns.length) + views.map(v => _stockTxnRowHtml(v, false)).join('') + (posView ? _stockPositionRowHtml(posView) : '');
    });
  }

  el.innerHTML = head + `<div class="tbl-wrap hd-only"><table class="holdings">${colHead}<tbody>${bodyHTML}</tbody></table></div>
    <div class="hl hl-2" role="group" aria-label="Trade history">${listHTML}</div></div>`;
}

/* ═══════════════════════════════════════════════════════════════════════
   CRYPTO — render
   ═══════════════════════════════════════════════════════════════════════ */
/* One coin's row for the Crypto tab and the dashboard Holdings card: price,
   market value, cost basis (all SGD) and unrealised P&L. cost is null when its
   currency has no FX rate, mv and pl are null without a CoinGecko SGD price. */
function _cryptoRow(c){
  const cid = coinIdFor(c.coingeckoId || c.symbol);
  const px  = DB._priceCache[cid] || null;
  const ccy = c.currency || 'USD';
  const nativeCost = (Number(c.amount) || 0) * (Number(c.avgCost) || 0);
  const costSgd = sgdOrNull(nativeCost, ccy);
  const cost = costSgd == null ? (nativeCost === 0 ? 0 : null) : roundMoney(costSgd);
  let mv = null, pl = null, plPct = null, stale = true, priceSgd = null;
  if (px && px.sgd != null){
    priceSgd = px.sgd; // CoinGecko prices come in SGD
    mv = roundMoney(priceSgd * (c.amount || 0));
    if (cost != null){
      pl = roundMoney(mv - cost);
      plPct = safeRatio(pl, cost);
    }
    stale = isStale(px.fetchedAt, 24);
  }
  return { c, cid, px, ccy, cost, mv, pl, plPct, stale, priceSgd };
}

function renderCrypto(){
  setRenderCcy('crypto');
  const list = DB.crypto || [];
  const bodyEl = document.getElementById('crypto-body');
  const sumEl  = document.getElementById('crypto-summary');
  const fresh  = document.getElementById('freshness-crypto');
  if (!bodyEl) return;

  if (!list.length){
    sumEl.innerHTML = '';
    bodyEl.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('crypto')}</div><div class="empty-title">No coins yet</div><div class="empty-sub">Click <b>Add coin</b> and enter a common ticker like BTC, ETH, SOL. Custom coins can use the CoinGecko id override.</div><button class="btn btn-primary" data-click="openEntity" data-a0="crypto" style="margin-top:14px">＋ Add coin</button></div></div></div>`;
    if (fresh) fresh.textContent = 'No prices yet';
    return;
  }

  let totCost = 0, totMv = 0, anyPriceMissing = false, anyCostMissing = false, anyPriced = false;
  const rows = list.map(c => {
    const r = _cryptoRow(c);
    if (r.cost == null) anyCostMissing = true;
    if (r.px && r.px.sgd != null) anyPriced = true; else anyPriceMissing = true;
    if (r.cost != null) totCost += r.cost;
    if (r.mv != null) totMv += r.mv;
    return r;
  });

  const showPl = anyPriced && !anyPriceMissing && !anyCostMissing;
  const totPl = roundMoney(totMv - totCost);
  const totPlPct = safeRatio(totPl, totCost);
  const mvSub = anyCostMissing ? 'FX missing for cost basis'
              : anyPriceMissing && anyPriced ? 'some prices missing, refresh'
              : anyPriceMissing ? 'click Refresh prices to populate'
              : '';

  sumEl.innerHTML = renderSummary([
    { label:'Coins',        value: String(list.length), accent:'accent' },
    { label:'Total cost',   value: anyCostMissing ? '—' : fmt(totCost, {dp:0}), sub: anyCostMissing ? 'FX missing, set rate in Settings' : '' },
    { label:'Market value', value: anyPriced ? fmt(totMv, {dp:0}) : '—', accent:'accent', sub: mvSub },
    { label:'P&L',          value: showPl ? fmt(totPl, {dp:0}) : '—',
      sub: showPl && totPlPct != null ? fmtPct(totPlPct) : (anyCostMissing ? 'set FX to compute' : (anyPriceMissing ? 'refresh prices to compute' : '')),
      accent: showPl ? (totPl >= 0 ? 'pos' : 'neg') : '' }
  ]);

  const dc = displayCcy();
  // First load (a price fetch in flight, no coin priced yet): the figures that would only say "nothing yet" shimmer instead (Step 8b).
  const loading = _pricesLoading(rows.map(r => r.cid), false, true);
  // The phone list reads the same rows as the table, and the share is each coin's value over the whole list's (totMv above).
  const listHtml = _holdingsListHtml(rows.map(r => _cryptoListModel(r, totMv)), null, 'Coins', loading);
  bodyEl.innerHTML = `
    <div class="card"><div class="tbl-wrap hd-only">${loading ? SKEL_STATUS : ''}<table class="holdings"${loading ? ' aria-busy="true"' : ''}><thead><tr>
      <th class="tl">Symbol</th><th class="tl">CoinGecko ID</th><th>Amount</th><th>Avg cost</th>
      <th>Price (${dc})</th><th>24h</th><th>Market value (${dc})</th><th>P&L (${dc})</th><th>P&L %</th><th>Updated</th><th></th>
    </tr></thead><tbody>
      ${rows.map(r => {
        const plClass = r.pl == null ? '' : (r.pl >= 0 ? 'pos' : 'neg');
        const px = r.px;
        const chg = px && px.change24h != null ? (px.change24h >= 0 ? 'pos' : 'neg') : '';
        const priceTxt = r.priceSgd != null
          ? `${fmt(r.priceSgd)}${r.stale ? ' <span class="hint">(stale)</span>' : ''}`
          : '<span class="price-stale">—</span>';
        return `<tr${_pxAttr(r.cid)}>
          <td class="tl cell-sym"><button type="button" class="sym-btn" data-click="openHolding" data-a0="crypto" data-a1="${kjrEscape(r.c.id)}" aria-haspopup="dialog" aria-label="Open ${kjrEscape(r.c.symbol)} details">${kjrEscape(r.c.symbol)}</button></td>
          <td class="tl muted">${kjrEscape(r.cid || '—')}</td>
          <td class="num">${r.c.amount || 0}</td>
          <td class="num">${r.c.avgCost ? fmtSgdOrNative(r.c.avgCost, r.ccy) : '—'}</td>
          <td class="num">${_skelIf(loading, priceTxt)}</td>
          <td class="num pct ${chg}">${_skelIf(loading, px && px.change24h != null ? fmtPct(px.change24h) : '—')}</td>
          <td class="num">${_skelIf(loading, r.mv != null ? fmt(r.mv, {dp:0}) : '—')}</td>
          <td class="num ${plClass}">${_skelIf(loading, r.pl != null ? _plArrow(r.pl) + fmt(r.pl, {dp:0,signed:true}) : '—')}</td>
          <td class="num pct ${plClass}">${_skelIf(loading, r.plPct != null ? fmtPct(r.plPct) : '—')}</td>
          <td class="num muted">${_skelIf(loading, px && px.fetchedAt ? relTime(px.fetchedAt) : '—')}</td>
          <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="crypto" data-edit-id="${kjrEscape(r.c.id)}">Edit</button></td>
        </tr>`;
      }).join('')}
    </tbody></table></div>${listHtml}</div>
  `;

  if (fresh){
    fresh.className = 'freshness' + (anyPriceMissing ? ' stale' : ' fresh');
    fresh.textContent = priceFreshnessText('crypto');
  }
  _pxFlashPaint();   // Step 8b: a refresh that moved prices flashes the rows it just rebuilt
}

function exportCryptoCSV(){
  const list = DB.crypto || [];
  if (!list.length){ showToast('No coins to export'); return; }
  const headers = ['Symbol','CoinGecko ID','Amount','Avg Cost','Currency','Price (SGD)','Value (SGD)','24h %'];
  const rows = list.map(c => {
    const cid = coinIdFor(c.coingeckoId || c.symbol);
    const px  = DB._priceCache[cid] || null;
    const priceSgd = px && px.sgd != null ? px.sgd : '';
    const value = px && px.sgd != null ? roundMoney(px.sgd * (c.amount || 0)) : '';
    return [
      c.symbol || '',
      cid || '',
      c.amount != null ? c.amount : '',
      c.avgCost != null ? c.avgCost : '',
      c.currency || 'USD',
      priceSgd,
      value,
      px && px.change24h != null ? px.change24h.toFixed(2) : ''
    ];
  });
  downloadCSV('kujira-crypto-' + _isoDateSG(new Date()) + '.csv', headers, rows);
}

/* ═══════════════════════════════════════════════════════════════════════
   REAL ESTATE — render
   ═══════════════════════════════════════════════════════════════════════ */
function renderRealestate(){
  setRenderCcy('realestate');
  const list = DB.realestate || [];
  const bodyEl = document.getElementById('realestate-body');
  const sumEl  = document.getElementById('realestate-summary');
  if (!bodyEl) return;

  if (!list.length){
    sumEl.innerHTML = '';
    bodyEl.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('realestate')}</div><div class="empty-title">No properties yet</div><div class="empty-sub">Click <b>Add property</b> to record a current estimated value. Mortgage and rental cashflow come later.</div><button class="btn btn-primary" data-click="openEntity" data-a0="realestate" style="margin-top:14px">＋ Add property</button></div></div></div>`;
    return;
  }

  const valueInfo = _realestateSGDInfo();
  sumEl.innerHTML = renderSummary([
    { label:'Properties',  value: String(list.length), accent:'accent' },
    { label:'Total value', value: fmt(valueInfo.total, {dp:0}), accent:'accent',
      sub:valueInfo.excludedCount ? valueInfo.excludedCount + ' propert' + (valueInfo.excludedCount === 1 ? 'y' : 'ies') + ' excluded, FX missing' : '' }
  ]);

  bodyEl.innerHTML = `
    <div class="card"><div class="tbl-wrap"><table class="holdings"><thead><tr>
      <th class="tl">Name / address</th><th>Value (${displayCcy()})</th><th>Updated</th><th class="tl">Notes</th><th></th>
    </tr></thead><tbody>
      ${list.map(r => `<tr>
        <td class="tl cell-sym name-clamp" title="${kjrEscape(r.name)}"><span class="name-clamp-inner">${kjrEscape(r.name)}</span></td>
        <td class="num">${fmtSgdOrNative(r.value, r.currency || 'SGD', {dp:0})}</td>
        <td class="num muted">${r.updatedAt ? fmtDateSG(r.updatedAt) : '—'}</td>
        <td class="tl muted">${kjrEscape(r.notes || '')}</td>
        <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="realestate" data-edit-id="${kjrEscape(r.id)}">Edit</button></td>
      </tr>`).join('')}
    </tbody></table></div></div>
  `;
}

/* ═══════════════════════════════════════════════════════════════════════
   INSURANCE — ported from the verified standalone Insurance Module (v0.3).
   Schema, helpers, and adequacy maths are byte-for-byte the same logic;
   only the QA income stub is dropped (annualIncomeSGD reads DB.income for
   real here) and rendering is adapted to Portfolio's fmt()/kjrEscape/
   delegation conventions.
   ═══════════════════════════════════════════════════════════════════════ */
const PREMIUM_PER_YEAR = { Monthly:12, Quarterly:4, 'Semi-annual':2, Annual:1, Single:0 };
function annualPremium(p){ return (Number(p.premium)||0)*(PREMIUM_PER_YEAR[p.premiumFreq]??1); }
function cashPremiumPerYear(p){ return ['Cash','Card'].includes(p.premiumMode)?annualPremium(p):0; }
function insuranceCashValueSGDInfo(){
  let total = 0, excludedCount = 0;
  (DB.insurance || []).filter(p => p.status === 'Active').forEach(p => {
    const nativeValue = Number(p.cashValue) || 0;
    const value = sgdOrNull(nativeValue, p.currency || 'SGD');
    if (value == null){
      if (nativeValue !== 0) excludedCount++;
    } else total += value;
  });
  return { total:roundMoney(total), excludedCount };
}
function insuranceCashValueSGD(){ return insuranceCashValueSGDInfo().total; }

/* Coverage adequacy targets, editable in Settings, code-level defaults so a
   brand-new / never-migrated DB needs no schema bump. */
const COVERAGE_TARGETS_DEFAULT = { deathMult:10, tpdMult:10, ciMult:4, incomeProtectionPct:60, ltcMonthlyTarget:2500, hospTargetWard:'A', includeCareShieldBase:false };
function coverageTargets(){ return Object.assign({}, COVERAGE_TARGETS_DEFAULT, DB.settings.coverageTargets||{}); }
/* A cleared number field arrives as null. Storing it would zero the target and
   falsely mark the risk "covered", so drop the override and fall back to the
   default instead. (Ported exactly from the standalone's v0.3 fix.) */
function setCoverageTarget(key,val){
  const next=Object.assign({}, DB.settings.coverageTargets);
  if(val==null||(typeof val==='number'&&!isFinite(val))) delete next[key];
  else next[key]=val;
  DB.settings.coverageTargets=next;
  saveData(); renderInsurance(); loadSettingsForm();
}
/* Trailing-12-month income, returned as the RAW SUM, no extrapolation. A
   populated-month-count divisor (or an elapsed-time divisor) both explode
   for a new/sparse logger: 2 real entries totalling S$4,000 must show as
   S$4,000, not S$24,000 or S$48,000. This is honest and understated for a
   partial year, and converges to the true run rate as more months land.
   Falls back to all-time rows if nothing falls in the trailing 12mo window
   (e.g. a user who stopped logging), same as before. */
function annualIncomeSGD(){
  const today = _isoDateSG(new Date());
  const inc=(DB.income||[]).filter(i=>i.date && i.date <= today && isFinite(Number(i.gross)));
  if(!inc.length) return 0;
  const cutoff=new Date(); cutoff.setFullYear(cutoff.getFullYear()-1);
  const cutISO=_isoDateSG(cutoff);
  let rows=inc.filter(i=>i.date>=cutISO);
  if(!rows.length) rows=inc;
  return rows.reduce((s,i)=>s+(Number(i.gross)||0),0);
}
/* ═══════════════════════════════════════════════════════════════════════
   PROJECTIONS (Phase 6), derivation helpers. Pure reads of DB, no rendering.
   ═══════════════════════════════════════════════════════════════════════ */
/* Trailing-12-month expenses, returned as the RAW SUM, no extrapolation (see
   annualIncomeSGD). excluded counts rows skipped for an unconvertible
   currency (expenseAmountSgdOrNull returning null), so the assumptions card
   can flag it rather than silently understating spend. */
function annualExpensesSGD(){
  const today = _isoDateSG(new Date());
  const all = (DB.expenses||[]).filter(x=>x.date && x.date <= today);
  if (!all.length) return { annual:0, excluded:0 };
  const cutoff=new Date(); cutoff.setFullYear(cutoff.getFullYear()-1);
  const cutISO=_isoDateSG(cutoff);
  let rows = all.filter(x=>x.date>=cutISO);
  if (!rows.length) rows = all;
  let excluded=0, total=0;
  rows.forEach(x=>{
    const sgd = expenseAmountSgdOrNull(x);
    if (sgd == null){ excluded++; return; }
    total += sgd;
  });
  return { annual: total, excluded };
}

/* Trailing-12-month average monthly savings: total take-home (incomeNet)
   minus total expenses over the window, divided by a FIXED 12 (not elapsed
   or populated months). Negative is allowed and returned honestly (see
   Phase 6 methodology). */
function derivedMonthlySavingsSGD(){
  const today = _isoDateSG(new Date());
  const cutoff=new Date(); cutoff.setFullYear(cutoff.getFullYear()-1);
  const cutISO=_isoDateSG(cutoff);
  let inc = (DB.income||[]).filter(i=>i.date && i.date <= today);
  let exp = (DB.expenses||[]).filter(x=>x.date && x.date <= today);
  let incRows = inc.filter(i=>i.date>=cutISO);
  let expRows = exp.filter(x=>x.date>=cutISO);
  if (!incRows.length && !expRows.length){ incRows = inc; expRows = exp; }
  if (!incRows.length && !expRows.length) return 0;
  const totalInc = incRows.reduce((s,i)=>s+incomeNet(i),0);
  const expenseValues = expRows.map(expenseAmountSgdOrNull);
  if (expenseValues.some(value => value == null)) return null;
  const totalExp = expenseValues.reduce((sum, value) => sum + value, 0);
  return (totalInc-totalExp) / 12;
}

/* FIRE number: manual override wins, else trailing-12mo annualised expenses x
   fireMultiple. Returns null when neither is derivable (no expenses logged and
   no manual target set) so the caller shows a designed empty state instead of
   a fabricated figure. */
function fireNumberSGD(){
  const target = DB.settings.fireTarget;
  if (target != null && isFinite(Number(target)) && Number(target) > 0) return Number(target);
  const { annual, excluded } = annualExpensesSGD();
  if (excluded || !(annual > 0)) return null;
  const mult = Number(DB.settings.fireMultiple) || 25;
  return annual * mult;
}

function _selfPolicies(){ return (DB.insurance||[]).filter(p=>p.status==='Active'&&(!p.insured||/^self$/i.test(p.insured))); }
function coverageAdequacy(){
  const t=coverageTargets();
  const annual=annualIncomeSGD();
  const monthly=annual/12;
  const pol=_selfPolicies();
  const sum=k=>pol.reduce((s,p)=>s+(Number(p[k])||0),0);
  const WARD_RANK={ '':0, B1:1, A:2, Private:3, 'As-charged':3 };
  const hasIP=pol.some(p=>p.type==='Hospitalisation'&&(WARD_RANK[p.coverHosp]||0)>=(WARD_RANK[t.hospTargetWard]||0));
  const ltcCurrent=sum('coverLTCMonthly')+(t.includeCareShieldBase?600:0);
  const risks=[
    { key:'death', label:'Death', unit:'sum', target:annual*t.deathMult, current:sum('coverDeath') },
    { key:'tpd', label:'Total disability', unit:'sum', target:annual*t.tpdMult, current:sum('coverTPD') },
    { key:'ci', label:'Critical illness', unit:'sum', target:annual*t.ciMult, current:sum('coverCI') },
    { key:'hosp', label:'Hospitalisation', unit:'bool', target:1, current:hasIP?1:0 },
    { key:'income', label:'Income protection', unit:'mo', target:monthly*t.incomeProtectionPct/100, current:sum('coverIncomeMonthly') },
    { key:'ltc', label:'Long-term care', unit:'mo', target:t.ltcMonthlyTarget, current:ltcCurrent }
  ].map(r=>{
    const assessed=r.unit==='bool'||r.key==='ltc'||annual>0;
    const ratio=r.target>0?Math.min(1,r.current/r.target):(r.current>0?1:0);
    const gap=Math.max(0,r.target-r.current);
    let status='na';
    if(assessed) status=r.unit==='bool'?(r.current?'covered':'gap'):ratio>=1?'covered':ratio>=0.5?'partial':'gap';
    return Object.assign(r,{ratio,gap,assessed,status});
  });
  const ratios=risks.filter(r=>r.assessed).map(r=>r.unit==='bool'?(r.current?1:0):r.ratio);
  const score=ratios.length?Math.round(ratios.reduce((s,v)=>s+v,0)/ratios.length*100):null;
  const weakest=risks.filter(r=>r.assessed&&r.status!=='covered').sort((a,b)=>a.ratio-b.ratio)[0]||null;
  return { annual, monthly, risks, score, weakest };
}

/* Renders the small document-link icon next to a policy's insurer, or ''
   when there is nothing safe to link. STRICT scheme check: only a value that
   starts with http:// or https:// (after trim) is ever turned into an href.
   Anything else (including a stored javascript: URL from a corrupted sheet
   or a hostile payload) renders as plain absence, never as a clickable link,
   this is the XSS-relevant path so there is no fallback rendering of the raw
   value. The href itself is kjrEscape'd before going into the attribute. */
const DOC_URL_RE = /^https?:\/\//i;
function insuranceDocLinkHtml(p){
  const url = String(p.docUrl || '').trim();
  if (!DOC_URL_RE.test(url)) return '';
  return ` <a href="${kjrEscape(url)}" target="_blank" rel="noopener noreferrer" title="Policy document" aria-label="Policy document" class="doc-link"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></a>`;
}

function exportInsuranceCSV(){
  const list = DB.insurance || [];
  if (!list.length){ showToast('No policies to export'); return; }
  const headers = ['Insurer','Plan','Policy No','Type','Insured','Status','Death Cover (SGD)','CI Cover (SGD)','Annual Premium (SGD)','Premium Mode','Next Premium Due','Cash Value (SGD)'];
  const rows = list.map(p => {
    const ccy = p.currency || 'SGD';
    const premium = annualPremium(p);
    return [
      p.insurer || '',
      p.plan || '',
      p.policyNo || '',
      p.type || '',
      p.insured || '',
      p.status || '',
      p.coverDeath != null ? sgdOrNull(p.coverDeath, ccy) : '',
      p.coverCI != null ? sgdOrNull(p.coverCI, ccy) : '',
      premium ? sgdOrNull(premium, ccy) : '',
      p.premiumMode || '',
      p.premiumDue || '',
      p.cashValue != null ? sgdOrNull(p.cashValue, ccy) : ''
    ];
  });
  downloadCSV('kujira-insurance-' + _isoDateSG(new Date()) + '.csv', headers, rows);
}

/* Rider sub-table expansion state (register UI only). Ephemeral: which policy
   rows currently show their riders. Not persisted, not synced, resets on
   reload — same convention as _stocksFilter. */
const _insExpandedPolicies = new Set();
function toggleRiderRow(policyId){
  if (_insExpandedPolicies.has(policyId)) _insExpandedPolicies.delete(policyId);
  else _insExpandedPolicies.add(policyId);
  renderInsurance();
}
/* Opens the Add-rider modal with the triggering policy preselected in the
   Policy dropdown, so expanding a policy's riders and adding one doesn't
   force the user to re-find it in the select. */
function openRiderForPolicy(policyId, opener){
  if (!kjrSafeId(policyId)) { showToast('Invalid entry id', 'error'); return; }
  openEntityModal('insuranceRiders', undefined, { policyId }, opener);
}

/* Active policies whose next premium falls between two ISO dates (inclusive),
   soonest first. ISO strings compare directly, which is why a policy due today
   still counts all day (see the QA #Med-5 note in renderInsurance). The
   Upcoming premiums card and the dashboard Coming up list both use this rule. */
function _insuranceDueWithin(list, fromISO, toISO){
  return (list || []).filter(p => p.status === 'Active' && p.premiumDue && p.premiumDue >= fromISO && p.premiumDue <= toISO)
    .sort((a,b) => String(a.premiumDue).localeCompare(String(b.premiumDue)));
}

function renderInsurance(){
  setRenderCcy('insurance');
  const el = document.getElementById('insurance-root');
  if (!el) return;
  const list = (DB.insurance || []).slice();
  const head = `<div class="card"><div class="card-head"><h3>Policies</h3>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
      ${list.length ? `<button class="btn btn-sm" data-click="exportInsuranceCSV">Export CSV</button>` : ''}
      <button class="btn btn-sm" data-click="openInsuranceImport">Import CSV</button>
      <button class="btn btn-primary btn-sm" data-click="openEntity" data-a0="insurance">＋ Add policy</button>
    </div>
  </div>`;
  if (!list.length){
    el.innerHTML = head + `<div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('insurance')}</div><div class="empty-title">No policies yet</div><div class="empty-sub">Track life, health, and general policies. Premiums, renewal dates, and any cash value feed the summary and the adequacy check.</div></div></div></div>` + renderCoverageAdequacy();
    return;
  }
  const active = list.filter(p => p.status === 'Active');
  const cashYr = active.reduce((s,p) => s + cashPremiumPerYear(p), 0);
  const nonCashYr = active.reduce((s,p) => s + (annualPremium(p) - cashPremiumPerYear(p)), 0);
  const cover = k => active.reduce((s,p) => s + (Number(p[k])||0), 0);
  const cashValueInfo = insuranceCashValueSGDInfo();
  const summary = renderSummary([
    { label:'Annual premium (cash)', value: fmt(cashYr, {dp:0}), accent:'accent' },
    { label:'From MediSave / CPF',   value: fmt(nonCashYr, {dp:0}) },
    { label:'Death cover',           value: fmt(cover('coverDeath'), {dp:0}) },
    { label:'Cash value (net worth)', value: fmt(cashValueInfo.total, {dp:0}), accent:'accent',
      sub:cashValueInfo.excludedCount ? cashValueInfo.excludedCount + ' active polic' + (cashValueInfo.excludedCount === 1 ? 'y' : 'ies') + ' excluded, FX missing' : '' }
  ]);
  // Sort accessors, mirrors WL_SORT_VALS. Null/empty always sorts last.
  const INS_SORT_VALS = {
    insurer:     p => p.insurer || '',
    type:        p => p.type || '',
    insured:     p => p.insured || '',
    status:      p => p.status || '',
    coverDeath:  p => (p.coverDeath != null && p.coverDeath !== '') ? Number(p.coverDeath) : null,
    premium:     p => p.premium ? annualPremium(p) : null,
    premiumDue:  p => p.premiumDue || null,
    cashValue:   p => (p.cashValue != null && p.cashValue !== '') ? Number(p.cashValue) : null
  };
  const insSort = DB.settings.insuranceSort || {};
  const insSortFn = (insSort.key && insSort.dir && INS_SORT_VALS[insSort.key]) ? INS_SORT_VALS[insSort.key] : null;
  const sortPolicies = arr => {
    if (insSortFn){
      const dir = insSort.dir === 'desc' ? -1 : 1;
      arr.sort((a, b) => {
        const va = insSortFn(a), vb = insSortFn(b);
        if (va == null && vb == null) return 0;
        if (va == null) return 1;
        if (vb == null) return -1;
        return (typeof va === 'string' || typeof vb === 'string')
          ? dir * String(va).localeCompare(String(vb))
          : dir * (va - vb);
      });
    } else {
      arr.sort((a,b) => String(a.insurer||'').localeCompare(String(b.insurer||'')));
    }
    return arr;
  };

  // Sortable header, data-ins-sort-key keeps it off the holdings/watchlist routers.
  const insTh = (key, lbl, extraCls) => {
    const active = insSort.key === key && insSort.dir;
    const glyph = active ? `<span class="sort-glyph" aria-hidden="true">${insSort.dir === 'asc' ? '▲' : '▼'}</span>` : '';
    const ariaSort = active ? (insSort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
    const label = kjrEscape(String(lbl).replace(/<[^>]*>/g, '').trim());
    return `<th class="sortable sortable-button${extraCls||''}" data-ins-sort-key="${key}" aria-sort="${ariaSort}"><button type="button" class="sort-button" aria-label="Sort by ${label}">${lbl}${glyph}</button></th>`;
  };

  // Riders are grouped by policyId once per render, not per row, so a policy
  // with no riders never fires an extra scan of the whole table.
  const ridersByPolicy = {};
  (DB.insuranceRiders || []).forEach(r => { (ridersByPolicy[r.policyId] = ridersByPolicy[r.policyId] || []).push(r); });

  const rowHtml = p => {
    const riders = ridersByPolicy[p.id] || [];
    const expanded = _insExpandedPolicies.has(p.id);
    const chevron = riders.length
      ? `<button class="ins-chevron" data-click="toggleRiderRow" data-a0="${kjrEscape(p.id)}" aria-label="${expanded ? 'Collapse' : 'Expand'} riders" aria-expanded="${expanded}">${expanded ? '▾' : '▸'}</button>`
      : `<span class="ins-chevron ins-chevron-spacer"></span>`;
    const mainRow = `<tr>
      <td class="tl cell-sym">${chevron}${kjrEscape(p.insurer||'?')}${insuranceDocLinkHtml(p)}</td>
      <td class="tl">${kjrEscape(p.type||'')}</td>
      <td class="tl">${kjrEscape(p.insured||'')}</td>
      <td class="tl">${kjrEscape(p.status||'')}</td>
      <td class="num">${p.coverDeath?fmt(Number(p.coverDeath),{dp:0}):'—'}</td>
      <td class="num">${p.premium?fmt(annualPremium(p),{dp:0})+'/yr':'—'}</td>
      <td class="num">${p.premiumDue?fmtDateSG(p.premiumDue):'—'}</td>
      <td class="num">${p.cashValue?fmtSgdOrNative(p.cashValue, p.currency || 'SGD', {dp:0}):'—'}</td>
      <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="insurance" data-edit-id="${kjrEscape(p.id)}">Edit</button></td>
    </tr>`;
    if (!expanded || !riders.length) return mainRow;
    // Expanded riders block: one indented sub-row per rider (name, benefit,
    // cover) plus an Add rider ghost button and the double-counting hint.
    // Riders are purely informational, coverageAdequacy() only ever reads the
    // policy's own cover* fields, never sums rider cover on top.
    const riderRows = riders.map(r => `<tr class="ins-rider-row">
      <td class="tl" style="padding-left:34px">${kjrEscape(r.name||'?')}</td>
      <td class="tl">${kjrEscape(r.benefit||'Other')}</td>
      <td class="tl"></td>
      <td class="tl"></td>
      <td class="num">${r.cover?fmt(Number(r.cover),{dp:0}):'—'}</td>
      <td class="num"></td>
      <td class="num"></td>
      <td class="num"></td>
      <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="insuranceRiders" data-edit-id="${kjrEscape(r.id)}">Edit</button></td>
    </tr>`).join('');
    const addRow = `<tr class="ins-rider-row"><td colspan="9" style="padding-left:34px">
      <button class="btn btn-sm btn-ghost" data-click="openRiderForPolicy" data-a0="${kjrEscape(p.id)}">＋ Add rider</button>
      <p class="hint" style="margin:6px 0 0">Riders break down this policy's cover, the policy's own figures drive the adequacy check.</p>
    </td></tr>`;
    return mainRow + riderRows + addRow;
  };

  // Family view, group by insured when more than one distinct person is on
  // the register (case-insensitive trim, empty counts as 'Self'). Adequacy
  // stays self-only regardless (coverageAdequacy/_selfPolicies untouched).
  const insuredOf = p => { const v = String(p.insured||'').trim(); return v || 'Self'; };
  const distinctInsured = Array.from(new Set(list.map(p => insuredOf(p).toLowerCase())));
  let rows;
  if (distinctInsured.length > 1){
    const groups = {};
    list.forEach(p => {
      const name = insuredOf(p);
      const gkey = name.toLowerCase();
      if (!groups[gkey]) groups[gkey] = { name, items:[] };
      groups[gkey].items.push(p);
    });
    const order = Object.values(groups).sort((a,b) => {
      const aSelf = a.name.toLowerCase() === 'self', bSelf = b.name.toLowerCase() === 'self';
      if (aSelf && !bSelf) return -1;
      if (bSelf && !aSelf) return 1;
      return a.name.localeCompare(b.name);
    });
    rows = order.map(g => {
      // Subtotals count Active policies only, same as the summary buckets, a
      // lapsed policy must not inflate anyone's cover. All rows stay visible.
      const act   = g.items.filter(p => p.status === 'Active');
      const death = act.reduce((s,p) => s + (Number(p.coverDeath)||0), 0);
      const ci    = act.reduce((s,p) => s + (Number(p.coverCI)||0), 0);
      const prem  = act.reduce((s,p) => s + cashPremiumPerYear(p), 0);
      const groupHead = `<tr class="ins-group-row"><td colspan="9">${kjrEscape(g.name)} · Death ${fmt(death,{dp:0})} · CI ${fmt(ci,{dp:0})} · Premiums ${fmt(prem,{dp:0})}/yr</td></tr>`;
      return groupHead + sortPolicies(g.items.slice()).map(rowHtml).join('');
    }).join('');
  } else {
    rows = sortPolicies(list.slice()).map(rowHtml).join('');
  }

  const table = `<div class="tbl-wrap"><table class="holdings"><thead><tr>
    ${insTh('insurer','Insurer',' tl')}${insTh('type','Type',' tl')}${insTh('insured','Insured',' tl')}${insTh('status','Status',' tl')}${insTh('coverDeath','Death cover')}${insTh('premium','Premium')}${insTh('premiumDue','Next due')}${insTh('cashValue','Cash value')}<th></th>
  </tr></thead><tbody>${rows}</tbody></table></div></div>`;

  // Premium schedule, next 12 months of cash-outlay premiums.
  const schedule = _insurancePremiumSchedule(list);
  let premCard = '';
  if (schedule.series.some(v => v > 0)){
    premCard = `<div class="card"><div class="card-head"><h3>Premium schedule <span class="page-sub">cash outlay, next 12 months</span></h3></div><div class="card-body">
      <div style="height:220px"><canvas id="ins-prem-canvas"></canvas></div>
      ${schedule.excluded ? `<p class="hint">${schedule.excluded} polic${schedule.excluded===1?'y':'ies'} without a next-due date are not scheduled.</p>` : ''}
    </div></div>`;
  }

  // QA #Med-5 + #Med-4: compare ISO date STRINGS throughout (same convention
  // as renderDividendTimeline above), never a date-only string against a
  // Date that carries the current time-of-day. The old `new Date(p.premiumDue)
  // >= today` compared UTC-midnight-of-due-date against "now" (with hours
  // already elapsed), so a policy due TODAY read as in the past and was
  // hidden all day. String comparison side-steps that AND the UTC-midnight/
  // local-getter mismatch fmtDateSG had (#Med-4). Also adds the missing
  // Active-only filter, a Lapsed/Surrendered policy's old due date should
  // never surface here as if a payment were still owed.
  const todayISO = _isoDateSG(new Date());
  const horizonISO = _isoDateSG(new Date(Date.now() + 90 * 86400000));
  const due = _insuranceDueWithin(list, todayISO, horizonISO);
  let renew = '';
  if (due.length){
    renew = `<div class="card"><div class="card-head"><h3>Upcoming premiums <span class="page-sub">next 90 days</span></h3></div><div class="card-body"><div class="tbl-wrap"><table class="holdings"><tbody>${
      due.map(p => {
        const days = Math.round((_parseDateOnlyLocal(p.premiumDue) - _parseDateOnlyLocal(todayISO)) / 86400000);
        return `<tr><td class="tl cell-sym">${kjrEscape(p.insurer||'?')}</td><td class="tl">${kjrEscape(p.plan||p.type||'')}</td><td class="num">${fmtDateSG(p.premiumDue)} (${days <= 0 ? 'due today' : 'in ' + days + 'd'})</td><td class="num">${p.premium?fmt(Number(p.premium),{dp:0}):'—'}</td></tr>`;
      }).join('')
    }</tbody></table></div></div></div>`;
  }
  el.innerHTML = head + `<div class="card-body">${summary}</div>` + table + premCard + renew + renderCoverageAdequacy();
  _renderInsPremiumChart(schedule.series);
}

/* Premium schedule, next 12 buckets starting the current month. Only ACTIVE
   policies with a positive cash premium (Cash/Card mode) are scheduled:
   Monthly hits every bucket, Quarterly/Semi-annual/Annual anchor on
   premiumDue and repeat every 3/6/12 months, Single never hits. A policy
   that should recur but has no valid premiumDue can't be anchored, so it's
   excluded and counted for the hint. */
function _insurancePremiumSchedule(list){
  const months = [];
  const base = new Date(); base.setDate(1);
  for (let i = 0; i < 12; i++){
    const d = new Date(base.getFullYear(), base.getMonth() + i, 1);
    months.push({ y:d.getFullYear(), m:d.getMonth(), label: d.toLocaleDateString('en-SG',{month:'short',year:'2-digit'}) });
  }
  const series = months.map(() => 0);
  let excluded = 0;
  (list||[]).forEach(p => {
    if (p.status !== 'Active') return;
    const amt = Number(p.premium) || 0;
    if (amt <= 0) return;
    if (!['Cash','Card'].includes(p.premiumMode)) return;
    const freq = p.premiumFreq || 'Annual';
    if (freq === 'Single') return;
    if (freq === 'Monthly'){
      for (let i = 0; i < 12; i++) series[i] += amt;
      return;
    }
    // QA #Med-4: local-midnight parse, not the extraction harness's
    // dependency (_insurancePremiumSchedule is combined stand-alone in
    // tests/test-app.js), so this stays a literal inline parse rather than
    // calling out to fmtDateSG's _parseDateOnlyLocal helper.
    const _m = p.premiumDue ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(p.premiumDue) : null;
    const due = _m ? new Date(Number(_m[1]), Number(_m[2]) - 1, Number(_m[3])) : (p.premiumDue ? new Date(p.premiumDue) : null);
    if (!due || isNaN(due.getTime())){ excluded++; return; }
    const step = freq === 'Quarterly' ? 3 : freq === 'Semi-annual' ? 6 : 12; // Annual + fallback
    // dueIdx is the anchor month's offset from the window start. A FUTURE due
    // date is itself the next payment, so recurrence starts there and nothing
    // lands before it. Only a past-due anchor (user hasn't updated the field)
    // gets projected forward into 0..step-1 via modular reduction.
    const dueIdx = (due.getFullYear() - months[0].y) * 12 + (due.getMonth() - months[0].m);
    const firstHit = dueIdx >= 0 ? dueIdx : ((dueIdx % step) + step) % step;
    for (let i = firstHit; i < 12; i += step) series[i] += amt;
  });
  return { series, labels: months.map(m => m.label), excluded };
}

/* Chart.js bar of the 12-month premium schedule. Mirrors the _pbMountChart
   lifecycle: fixed canvas id, destroy-before-create, register in _pbCharts. */
function _renderInsPremiumChart(series){
  if (typeof Chart === 'undefined') return;
  if (!series || !series.some(v => v > 0)) return;
  const canvas = document.getElementById('ins-prem-canvas');
  if (!canvas) return;
  const months = [];
  const base = new Date(); base.setDate(1);
  for (let i = 0; i < 12; i++){
    const d = new Date(base.getFullYear(), base.getMonth() + i, 1);
    months.push(d.toLocaleDateString('en-SG',{month:'short',year:'2-digit'}));
  }
  const values = series.map(v => +toDisplay(v, 'SGD').toFixed(2));
  const axisColor = _cssVar('--text3'), gridColor = _cssVar('--border');
  const old = _pbCharts['ins-prem-canvas']; if (old){ try{ old.destroy(); }catch(e){} }
  _pbCharts['ins-prem-canvas'] = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: { labels: months, datasets: [{ label:'Premiums', data: values, backgroundColor: PB_PALETTE[0]+'55', borderColor: PB_PALETTE[0], borderWidth:1.5, borderRadius:4 }] },
    options: {
      responsive:true, maintainAspectRatio:false, animation:{duration:_reducedMotion() ? 0 : 300},
      plugins:{
        legend:{ display:false },
        tooltip:{ callbacks:{ label: c => ' ' + _privacyMaskLabel(fmt(c.parsed.y, { noConvert:true, dp:0 })) } }
      },
      scales:{
        x:{ ticks:{ color:axisColor, font:{size:10} }, grid:{ display:false } },
        y:{ ticks:{ color:axisColor, font:{size:10}, callback: v => _privacyMaskAxis(kjrFmtAxis(v, { unit:'money' }, _pbCurSym())) }, grid:{ color:gridColor } }
      }
    }
  });
}

function renderCoverageAdequacy(){
  const a = coverageAdequacy();
  if (a.annual <= 0 && !_selfPolicies().length){
    return `<div class="card"><div class="card-head"><h3>Protection adequacy</h3></div><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('insurance')}</div><div class="empty-title">Add income and policies to see your gaps</div><div class="empty-sub">Targets are based on your annual income. Log income on the Income &amp; spending tab and add your policies.</div></div></div></div>`;
  }
  const t = coverageTargets();
  const cur = r => r.unit==='bool' ? (r.current?'Yes':'No') : fmt(r.current,{dp:0}) + (r.unit==='mo'?'/mo':'');
  const tgt = r => !r.assessed ? '—' : r.unit==='bool' ? ('Ward '+t.hospTargetWard+'+') : fmt(r.target,{dp:0}) + (r.unit==='mo'?'/mo':'');
  const PILL = { covered:['covered','✓ Covered'], partial:['partial','◔ Partial'], gap:['gap','✕ Under-insured'], na:['na','– Not assessed'] };

  // Neutral state: income exists (so targets/Recommended are computable) but
  // there is not one active self policy logged yet. Showing every risk as a
  // red "Under-insured" here would assert a fact the app cannot know (only
  // that nothing has been ENTERED), so every row renders as the existing `na`
  // pill instead, no gap bars, no red. coverageAdequacy() itself is untouched,
  // this only changes how its output is presented while the register is empty.
  if (!_selfPolicies().length){
    const rowsNeutral = a.risks.map(r =>
      `<tr><td class="tl">${kjrEscape(r.label)}</td><td class="num">—</td><td class="num">${tgt(Object.assign({},r,{assessed:true}))}</td><td class="num">—</td><td class="tl"><span class="cov-pill na">– Not logged</span></td></tr>`
    ).join('');
    return `<div class="card"><div class="card-head"><h3>Protection adequacy</h3><span class="page-sub">Add your policies to score</span></div><div class="card-body">
      <div class="tbl-wrap"><table class="holdings"><thead><tr><th class="tl">Risk</th><th>Current</th><th>Recommended</th><th>Gap</th><th class="tl">Status</th></tr></thead><tbody>${rowsNeutral}</tbody></table></div>
      <p class="hint" style="margin-top:10px">Add your policies above and each risk scores against these targets.</p>
    </div></div>`;
  }

  const rows = a.risks.map(r => {
    const pill = PILL[r.status];
    const bar = (r.assessed && r.unit!=='bool') ? `<div class="cov-bar"><span style="width:${Math.round(r.ratio*100)}%"></span></div>` : '';
    return `<tr><td class="tl">${kjrEscape(r.label)}</td><td class="num">${cur(r)}</td><td class="num">${tgt(r)}</td><td class="num">${(r.assessed&&r.gap>0&&r.unit!=='bool')?fmt(r.gap,{dp:0})+(r.unit==='mo'?'/mo':''):'—'}</td><td class="tl">${bar}<span class="cov-pill ${pill[0]}">${pill[1]}</span></td></tr>`;
  }).join('');
  const head = a.score==null ? 'Add income to score' : 'Protection score ' + a.score + '%' + (a.weakest ? ' · weakest: ' + kjrEscape(a.weakest.label) : '');
  return `<div class="card"><div class="card-head"><h3>Protection adequacy</h3><span class="page-sub">${head}</span></div><div class="card-body">
    <div class="tbl-wrap"><table class="holdings"><thead><tr><th class="tl">Risk</th><th>Current</th><th>Recommended</th><th>Gap</th><th class="tl">Status</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="hint" style="margin-top:10px">Rule-of-thumb guide using income multiples (death and TPD 10x, CI 4x annual income, income protection 60% of monthly income). Not personalised financial advice, see a licensed adviser for a full needs analysis. Targets are editable in Settings.</p>
  </div></div>`;
}

/* ═══════════════════════════════════════════════════════════════════════
   PROJECTIONS (Phase 6), FIRE number, liquid + CPF trajectory, assumptions.
   Everything below is real (today's) SGD unless noted. CPF nominal series
   comes back from kjrProjectCpf and is deflated here (Math.pow(1+i,-m/12)),
   kept out of kjr-core so the pure module never has to know "today".
   ═══════════════════════════════════════════════════════════════════════ */
const PROJECTION_MONTHS = 480; // 40 years, plenty of runway past any realistic retirementAge

function _clearProjectionChart(){
  const old = _pbCharts['proj-canvas'];
  if (old){ try{ old.destroy(); }catch(e){} }
  delete _pbCharts['proj-canvas'];
}

/* FIRE progress, read once and shared by the Projections page and the dashboard
   Financial independence tile so both quote the same figures: the liquid
   assets (stocks, cash and crypto, never CPF), the FIRE number (null when none
   is derivable), the expense and savings inputs behind it, and the progress
   percentage (rounded, capped at 100). Pure reads of DB, no rendering. */
function _fireProgress(){
  const liquidInfo = _liquidAssetValueInfo();
  const liquidNow = liquidInfo.total;
  const fireNumber = fireNumberSGD();
  const expInfo = annualExpensesSGD();
  const monthlySavings = derivedMonthlySavingsSGD();
  const progressPct = fireNumber > 0 ? Math.min(100, Math.round(liquidNow / fireNumber * 100)) : 0;
  return { liquidInfo, liquidNow, fireNumber, expInfo, monthlySavings, progressPct };
}
/* Projection assumptions with their defaults, one definition for page and tile. */
function _fireAssumptions(){
  const s = DB.settings || {};
  return {
    returnPct: s.expectedReturn != null ? Number(s.expectedReturn) : 6.0,
    inflationPct: s.inflationRate != null ? Number(s.inflationRate) : 3.0,
    retirementAge: Number(s.retirementAge) || 65
  };
}
/* The liquid-assets projection behind the crossover verdict. Call only when the
   inputs are complete (the page's guards: birth year set, no missing FX, a FIRE
   number), same as the page does. */
function _fireProjectLiquid(fire, assume){
  return kjrProjectLiquid({
    liquidNow: fire.liquidNow, monthlySavings: fire.monthlySavings, annualReturnPct: assume.returnPct,
    annualInflationPct: assume.inflationPct, months: PROJECTION_MONTHS, fireNumber: fire.fireNumber
  });
}
/* Calendar year and age at which the projection crosses the FIRE number, or
   null when it does not within the horizon. */
function _fireYearAge(crossoverMonth, currentAge){
  if (crossoverMonth == null) return null;
  const years = Math.floor(crossoverMonth / 12);
  return { year: new Date().getFullYear() + years, age: (currentAge || 0) + years };
}

function renderProjections(){
  setRenderCcy('projections');
  const el = document.getElementById('projections-root');
  if (!el) return;

  const s = DB.settings || {};
  const birthYear = s.birthYear;
  const fire = _fireProgress();
  const { liquidInfo, liquidNow, fireNumber, expInfo, monthlySavings } = fire;
  const cpfNow = cpfEffectiveBalances();
  const hasIncome = (DB.income || []).length > 0;
  const grossMonthly = (s.salary && s.salary.grossMonthly) || 0;
  const assume = _fireAssumptions();
  const { returnPct, inflationPct, retirementAge } = assume;

  if (!birthYear){
    _clearProjectionChart();
    el.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('projections')}</div><div class="empty-title">Set your birth year to see projections</div><div class="empty-sub">Age drives the CPF contribution/interest schedule and the retirement verdict. Add it in Settings.</div></div></div></div>`;
    return;
  }
  if (liquidInfo.incomplete){
    _clearProjectionChart();
    el.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('projections')}</div><div class="empty-title">Projection unavailable</div><div class="empty-sub">Set FX rates for ${liquidInfo.missingFxCount} liquid asset${liquidInfo.missingFxCount === 1 ? '' : 's'} in Settings. The projected starting balance would otherwise be incomplete.</div></div></div></div>`;
    return;
  }
  if (expInfo.excluded || monthlySavings == null){
    _clearProjectionChart();
    el.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('projections')}</div><div class="empty-title">Projection unavailable</div><div class="empty-sub">Set FX rates for expenses in Settings. Spending and savings are incomplete, so a retirement verdict cannot be calculated yet.</div></div></div></div>`;
    return;
  }
  if (fireNumber == null){
    _clearProjectionChart();
    el.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('projections')}</div><div class="empty-title">No FIRE number yet</div><div class="empty-sub">Log expenses on the Income &amp; spending tab (trailing 12 months is annualised x your FIRE multiple), or set a manual FIRE target in Settings.</div></div></div></div>`;
    return;
  }

  const currentAge = _ageOnYear(new Date().getFullYear());
  const monthsToRetire = Math.max(0, (retirementAge - (currentAge||0)) * 12);

  const liquidProj = _fireProjectLiquid(fire, assume);

  const cpfProjNominal = kjrProjectCpf({
    balances: { OA: cpfNow.OA||0, SA: cpfNow.SA||0, MA: cpfNow.MA||0 },
    grossMonthly, currentAge, months: PROJECTION_MONTHS,
    rates: s.cpfRates || CPF_DEFAULTS
  });
  const cpfRA = cpfNow.RA || 0; // RA excluded from kjrProjectCpf's series; held flat NOMINAL, so it deflates with the rest below
  const cpfProjReal = cpfProjNominal.series.map((v,m) => (v + cpfRA) * Math.pow(1 + inflationPct/100, -m/12));

  // Crossover verdict
  const crossing = _fireYearAge(liquidProj.crossoverMonth, currentAge);
  let verdict;
  if (!crossing){
    verdict = `Not reached within the ${Math.round(PROJECTION_MONTHS/12)}-year horizon at current savings.`;
  } else {
    verdict = `On current savings you reach it around <b>${crossing.year}</b> (age ${crossing.age}).`;
  }
  // On track only when the crossover lands ON OR BEFORE retirement. A null
  // crossover (never reached in the horizon) must read as not on track.
  const retireVerdict = (liquidProj.crossoverMonth != null && liquidProj.crossoverMonth <= monthsToRetire)
    ? `On track to be financially independent by retirement age ${retirementAge}.`
    : `Not reached by retirement age ${retirementAge} at current savings.`;

  const progressPct = fire.progressPct;

  const fireCard = `<div class="card"><div class="card-head"><h3>FIRE progress</h3></div><div class="card-body">
    <div class="metrics">
      <div class="metric"><div class="metric-label">FIRE number</div><div class="metric-value">${_moneyHtml(fmt(fireNumber,{dp:0}))}</div></div>
      <div class="metric"><div class="metric-label">Liquid now</div><div class="metric-value">${_moneyHtml(fmt(liquidNow,{dp:0}))}</div></div>
      <div class="metric"><div class="metric-label">CPF (separate track)</div><div class="metric-value">${_moneyHtml(fmt(cpfNow.OA+cpfNow.SA+cpfNow.MA+cpfNow.RA,{dp:0}))}</div></div>
    </div>
    <div class="cov-bar" style="width:100%;height:10px;margin:12px 0 6px"><span style="width:${progressPct}%"></span></div>
    <p class="hint">${progressPct}% of FIRE number, liquid assets only (stocks + cash + crypto). ${verdict} ${retireVerdict}</p>
    <p class="hint">CPF is a separate track and is never counted toward FIRE progress. Insurance cash value is excluded from liquid too, a surrender value isn't spendable.</p>
  </div></div>`;

  const chartCard = (typeof Chart === 'undefined') ? '' : `<div class="card"><div class="card-head"><h3>Trajectory <span class="page-sub">today's dollars</span></h3></div><div class="card-body">
    <div style="height:280px"><canvas id="proj-canvas"></canvas></div>
  </div></div>`;

  const negSavings = monthlySavings < 0;
  const assumptionsCard = `<div class="card"><div class="card-head"><h3>Assumptions</h3></div><div class="card-body">
    <div class="tbl-wrap"><table class="holdings"><tbody>
      <tr><td class="tl">Expected return</td><td class="num pct">${fmtPctPlain(returnPct,1)}</td></tr>
      <tr><td class="tl">Inflation</td><td class="num pct">${fmtPctPlain(inflationPct,1)}</td></tr>
      <tr><td class="tl">FIRE target</td><td class="num">${s.fireTarget!=null ? fmt(Number(s.fireTarget),{dp:0}) + ' (manual override)' : (Number(s.fireMultiple)||25) + '&times; expenses'}</td></tr>
      <tr><td class="tl">Retirement age</td><td class="num">${retirementAge}</td></tr>
      <tr><td class="tl">Annual expenses (derived)</td><td class="num">${expInfo.annual>0 ? fmt(expInfo.annual,{dp:0}) : '—'}${expInfo.excluded ? ' <span class="hint">('+expInfo.excluded+' excluded, FX missing)</span>' : ''}</td></tr>
      <tr><td class="tl">Monthly savings (derived)</td><td class="num${negSavings?' neg':''}">${fmt(monthlySavings,{dp:0})}${negSavings?' <span class="hint">(negative, spending exceeds take-home)</span>':''}</td></tr>
      <tr><td class="tl">Salary used for CPF</td><td class="num">${grossMonthly>0 ? fmt(grossMonthly,{dp:0})+'/mo' : '— (none set, interest only)'}</td></tr>
    </tbody></table></div>
    <p class="hint" style="margin-top:10px">Salary held flat, no assumed raises. Every figure above is shown in today's dollars.${!hasIncome ? ' No income logged, savings above is derived as negative expenses only.' : ''}</p>
    <p class="hint">Not personalised financial advice, see a licensed adviser for a full retirement plan. Edit in Settings.</p>
  </div></div>`;

  el.innerHTML = fireCard + chartCard + assumptionsCard;
  if (typeof Chart !== 'undefined') _renderProjectionChart(liquidProj.series, cpfProjReal, fireNumber);
}

/* Chart.js line, same destroy-then-create lifecycle as _renderInsPremiumChart.
   X axis is years: every 60th month (5 years) is labelled with the calendar
   year, the rest carry an empty label. A 40-year horizon is 41 yearly
   labels, still crammed even sparse-set on a single-row axis (F6), so this
   thins to one label every 5 years, ~9 labels total. */
function _renderProjectionChart(liquidSeries, cpfSeries, fireNumber){
  const canvas = document.getElementById('proj-canvas');
  if (!canvas) return;
  const nowYear = new Date().getFullYear();
  const n = liquidSeries.length;
  const labels = liquidSeries.map((_,m) => (m % 60 === 0) ? String(nowYear + m/12) : '');
  const liq = liquidSeries.map(v => +toDisplay(v, 'SGD').toFixed(2));
  const cpf = (cpfSeries||[]).map(v => +toDisplay(v, 'SGD').toFixed(2));
  const fireLine = new Array(n).fill(fireNumber > 0 ? +toDisplay(fireNumber, 'SGD').toFixed(2) : null);
  const axisColor = _cssVar('--text3'), gridColor = _cssVar('--border');

  const old = _pbCharts['proj-canvas']; if (old){ try{ old.destroy(); }catch(e){} }
  _pbCharts['proj-canvas'] = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: { labels, datasets: [
      { label:'Liquid (real)', data: liq, borderColor: PB_PALETTE[0], backgroundColor:'transparent', borderWidth:2, pointRadius:0, tension:0.15 },
      { label:'CPF (real)', data: cpf, borderColor: PB_PALETTE[1], backgroundColor:'transparent', borderWidth:2, pointRadius:0, tension:0.15 },
      { label:'FIRE number', data: fireLine, borderColor: PB_PALETTE[3], backgroundColor:'transparent', borderWidth:1.5, borderDash:[6,4], pointRadius:0 }
    ] },
    options: {
      responsive:true, maintainAspectRatio:false, animation:{duration:_reducedMotion() ? 0 : 300},
      interaction:{ mode:'index', intersect:false },
      plugins:{
        legend:{ position:'top', labels:{ color:_cssVar('--text2'), font:{size:11}, padding:10, usePointStyle:true } },
        tooltip:{ callbacks:{ label: c => ' ' + (c.dataset.label||'') + ': ' + (c.parsed.y==null?'—':_privacyMaskLabel(fmt(c.parsed.y,{noConvert:true,dp:0}))) } }
      },
      scales:{
        x:{ ticks:{ color:axisColor, font:{size:10}, autoSkip:false, maxRotation:0 }, grid:{ display:false } },
        y:{ ticks:{ color:axisColor, font:{size:10}, callback: v => _privacyMaskAxis(kjrFmtAxis(v, { unit:'money' }, _pbCurSym())) }, grid:{ color:gridColor } }
      }
    }
  });
}

/* ═══════════════════════════════════════════════════════════════════════
   CASH — derived balances for brokerage accounts
   ═══════════════════════════════════════════════════════════════════════ */
function isBrokerageAcct(acct){ return acct && acct.account === 'Brokerage'; }

/* Signed effect of a cash movement on the balance, in the account currency. */
function cashMovementDelta(t){
  const amt = Number(t.amount) || 0;
  if (t.type === 'adjustment') return amt;                 // signed as entered
  if (t.type === 'withdrawal' || t.type === 'fee') return -Math.abs(amt);
  return Math.abs(amt);                                    // deposit/dividend/interest
}

function linkedTradeCurrencyMismatch(t){
  if (!t || !t.cashAccountId) return null;
  const stock = (DB.stocks || []).find(s => s.id === t.stockId);
  const account = (DB.cash || []).find(c => c.id === t.cashAccountId);
  if (!stock || !account) return null;
  const stockCcy = stock.currency || (stock.market === 'SGX' ? 'SGD' : 'USD');
  const accountCcy = account.currency || 'SGD';
  if (stockCcy === accountCcy) return null;
  return { stockCcy, accountCcy, accountName:account.name || 'the cash account' };
}

function crossCurrencyTransferMissingAmount(t){
  if (!t || t.type !== 'transfer') return false;
  const from = (DB.cash || []).find(c => c.id === t.fromAccountId);
  const to = (DB.cash || []).find(c => c.id === t.cashAccountId);
  if (!from || !to) return false;
  const fromCcy = from.currency || 'SGD';
  const toCcy = to.currency || 'SGD';
  const hasAmountIn = t.amountIn !== '' && t.amountIn != null && isFinite(Number(t.amountIn)) && Number(t.amountIn) >= 0;
  return fromCcy !== toCcy && !hasAmountIn;
}

/* Net cash effect of a linked stock trade on its funding account, in the
   trade currency. Buys debit (incl. fees), sells credit (net of fees). */
function cashTradeFlow(t){
  const qty = Math.abs(Number(t.shares) || 0);
  const px  = Number(t.price) || 0;
  const fees = Number(t.fees) || 0;
  return t.side === 'sell' ? (px * qty - fees) : -(px * qty + fees);
}

/* Amount credited to a transfer's destination account, in the destination
   currency. Uses amountIn when given (cross-currency), else the out amount. */
function transferInAmount(t){
  const ai = (t.amountIn != null && t.amountIn !== '') ? Number(t.amountIn) : NaN;
  return isFinite(ai) ? Math.abs(ai) : Math.abs(Number(t.amount) || 0);
}

/* Live balance of any cash account, in its own currency:
   typed balance (as-of opening) + later movements + transfers in/out + linked
   trade flows. A pure manual account with no activity just shows its typed
   amount. The typed balance is anchored to acct.asOf: anything dated on/before
   that is assumed already inside it, so only later movements accrue (mirrors
   the CPF anchor model). No asOf → every movement accrues (legacy behaviour). */
function deriveCashBalance(acct){
  let bal = Number(acct.amount) || 0;
  const asOf = acct.asOf || '';
  const today = _isoDateSG(new Date());
  const accrues = d => String(d || '') <= today && (!asOf || String(d || '') > asOf);
  (DB.cashTxns || []).forEach(t => {
    if (!accrues(t.date)) return;                          // already in the opening
    if (t.type === 'transfer'){
      if (t.fromAccountId === acct.id) bal -= Math.abs(Number(t.amount) || 0);
      if (t.cashAccountId === acct.id) bal += transferInAmount(t);
    } else if (t.cashAccountId === acct.id){
      bal += cashMovementDelta(t);
    }
  });
  (DB.stockTxns || []).forEach(t => { if (t.cashAccountId === acct.id && accrues(t.date)) bal += cashTradeFlow(t); });
  return bal;
}

/* Whether an account has any linked movements or trades (drives the ◆ mark). */
function hasCashActivity(acct){
  return (DB.cashTxns || []).some(t => t.cashAccountId === acct.id || t.fromAccountId === acct.id)
      || (DB.stockTxns || []).some(t => t.cashAccountId === acct.id);
}

/* Projected monthly interest for one account using its APY field.
   Uses the derived balance so movements/trades are included automatically. */
function projectedMonthlyInterest(acct){
  const apy = Number(acct.apy) || 0;
  if (!apy) return 0;
  return deriveCashBalance(acct) * (apy / 100) / 12;
}
function projectedAnnualInterest(acct){
  return projectedMonthlyInterest(acct) * 12;
}

/* ═══════════════════════════════════════════════════════════════════════
   CASH — render
   ═══════════════════════════════════════════════════════════════════════ */
function renderCash(){
  setRenderCcy('cash');
  const list = DB.cash || [];
  const bodyEl = document.getElementById('cash-body');
  const sumEl  = document.getElementById('cash-summary');
  const fresh  = document.getElementById('freshness-fx');
  if (!bodyEl) return;

  if (fresh){
    const foreignCcys = Array.from(new Set(list.map(c => (c.currency || 'SGD').toUpperCase()).filter(c => c !== 'SGD')));
    const hasForeign = foreignCcys.length > 0;
    const allHaveRates = foreignCcys.every(c => getFx(c, 'SGD') != null);
    fresh.className = 'freshness' + (hasForeign && !allHaveRates ? ' stale' : (allHaveRates || !hasForeign ? ' fresh' : ''));
    fresh.textContent = fxFreshnessText();
  }

  if (!list.length){
    sumEl.innerHTML = '';
    bodyEl.innerHTML = `<div class="card"><div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('cash')}</div><div class="empty-title">No cash accounts yet</div><div class="empty-sub">Click <b>Add account</b> to log a bank balance, fixed deposit, or foreign currency holding. Foreign balances convert to SGD using FX from Settings.</div><button class="btn btn-primary" data-click="openEntity" data-a0="cash" style="margin-top:14px">＋ Add account</button></div></div></div>`;
    return;
  }

  let totSgd = 0, fxMissing = false, totInterestSgd = 0, excludedCount = 0;
  const rows = list.map(c => {
    const ccy = c.currency || 'SGD';
    const bal = deriveCashBalance(c);          // native-currency balance
    const sgd = sgdOrNull(bal, ccy);           // null when the currency can't be converted
    if (fxMissingFor(ccy)) fxMissing = true;
    if (sgd == null) excludedCount++;
    else totSgd += sgd;
    const monthlyInt  = projectedMonthlyInterest(c);
    const annualInt   = monthlyInt * 12;
    const intSgd      = toSGD(annualInt, ccy);
    if (sgd != null) totInterestSgd += intSgd;
    return { c, ccy, sgd, bal, derived: hasCashActivity(c), apy: Number(c.apy)||0, monthlyInt };
  });

  const showApy = rows.some(r => r.apy > 0);

  // Currency breakdown
  const byCcy = {};
  rows.forEach(r => { byCcy[r.ccy] = (byCcy[r.ccy] || 0) + r.bal; });
  const ccyChips = Object.entries(byCcy).map(([k,v]) => `<span class="tag money-chip" style="margin-right:6px">${kjrEscape(k)} ${v.toLocaleString('en-SG', {maximumFractionDigits:2})}</span>`).join('');

  const summaryCards = [
    { label:'Accounts',    value: String(list.length), accent:'accent' },
    { label:'Total (' + displayCcy() + ')', value: fmt(totSgd, {dp:0}), accent:'accent',
      sub: excludedCount ? excludedCount + ' account' + (excludedCount>1?'s':'') + ' excluded from total, FX missing'
         : fxMissing ? 'FX missing for some, set in Settings or refresh' : '' },
    { label:'By currency', value: '', sub: ccyChips || '—' }
  ];
  if (showApy){
    summaryCards.push({ label:'Projected annual interest', value: fmt(totInterestSgd, {dp:0}), accent:'accent', sub:'Based on APY × current balances' });
  }
  sumEl.innerHTML = renderSummary(summaryCards);

  bodyEl.innerHTML = `
    <div class="card"><div class="tbl-wrap hd-only"><table class="holdings"><thead><tr>
      <th class="tl">Account</th><th class="tl">Type</th><th>Balance</th><th>Currency</th><th>${displayCcy()} value</th>
      ${showApy ? '<th>APY %</th><th>Monthly interest</th>' : ''}
      <th class="tl">Notes</th><th></th>
    </tr></thead><tbody>
      ${rows.map(r => `<tr>
        <td class="tl cell-sym name-clamp" title="${kjrEscape(r.c.name)}"><span class="name-clamp-inner">${kjrEscape(r.c.name)}</span></td>
        <td class="tl"><span class="tag">${kjrEscape(r.c.account || '—')}</span></td>
        <td class="num ${r.bal < -0.005 ? 'neg' : ''}">${r.bal.toLocaleString('en-SG', {maximumFractionDigits:2})}${r.derived ? '<span class="hint" title="Calculated from movements + linked trades"> ◆</span>' : ''}</td>
        <td class="num">${kjrEscape(r.ccy)}</td>
        <td class="num ${r.bal < -0.005 ? 'neg' : ''}">${r.sgd != null ? fmt(r.sgd) : '<span class="price-stale">— FX missing</span>'}</td>
        ${showApy ? `<td class="num pct">${r.apy ? r.apy.toFixed(2) + '%' : '—'}</td><td class="num">${r.monthlyInt ? r.c.currency && r.c.currency !== 'SGD' ? kjrEscape(r.c.currency) + ' ' + r.monthlyInt.toLocaleString('en-SG',{maximumFractionDigits:2}) : fmt(toSGD(r.monthlyInt, r.ccy)) : '—'}</td>` : ''}
        <td class="tl muted">${kjrEscape(r.c.notes || '')}</td>
        <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="cash" data-edit-id="${kjrEscape(r.c.id)}">Edit</button></td>
      </tr>`).join('')}
    </tbody></table></div>${_cashListHtml(rows)}</div>
  `;

  renderCashTxns();
}

/* Cash movements ledger — deposits, withdrawals, dividends, interest, fees.
   Sits below the cash table. Brokerage balances derive from these plus any
   linked stock trades. */
function renderCashTxns(){
  setRenderCcy('cash');
  const el = document.getElementById('cash-ledger');
  if (!el) return;
  const accts = DB.cash || [];
  if (!accts.length){ el.innerHTML = ''; return; }

  const nameOf = id => { const a = accts.find(x => x.id === id); return a ? a.name : '—'; };
  const ccyOf  = id => { const a = accts.find(x => x.id === id); return a ? (a.currency || 'SGD') : 'SGD'; };
  // Same-day entries (e.g. the auto salary → transfer → assumed-spend trio)
  // must stay in creation order, not whatever order storage happens to return.
  // uid()'s Date.now()-based prefix makes id a reliable creation-order key.
  const txns = (DB.cashTxns || []).slice().sort((a,b) => {
    const byDate = String(b.date||'').localeCompare(String(a.date||''));
    return byDate !== 0 ? byDate : String(a.id||'').localeCompare(String(b.id||''));
  });

  const head = `<div class="card">
      <div class="card-head"><h3>Cash Movements</h3>
        <button class="btn btn-primary btn-sm" data-click="openEntity" data-a0="cashTxns">＋ Add movement</button>
      </div>`;

  if (!txns.length){
    el.innerHTML = head + `<div class="card-body"><div class="empty"><div class="empty-icon">${_emptyIcon('cash')}</div><div class="empty-title">No cash movements</div><div class="empty-sub">Log deposits, withdrawals, transfers, dividends, and interest here. Account balances are calculated from these plus any trades funded from them.</div></div></div></div>`;
    return;
  }

  // One view per movement (_cashTxnView), read by the table below and by the phone list, so the two never disagree.
  // Transfers show native amounts (not the display currency) so the FX leg is visible, e.g. S$27,000 → US$20,000.
  const views = txns.map(t => ({ t, v:_cashTxnView(t, nameOf, ccyOf) }));
  el.innerHTML = head + `
    <div class="tbl-wrap hd-only"><table class="holdings"><thead><tr>
      <th class="tl">Date</th><th class="tl">Account</th><th class="tl">Type</th><th>Amount</th><th class="tl">Notes</th><th></th>
    </tr></thead><tbody>
      ${views.map(({ t, v }) => {
        if (v.transfer){
          return `<tr>
            <td class="tl">${v.dateText}</td>
            <td class="tl cell-sym">${kjrEscape(v.title)}</td>
            <td class="tl"><span class="txn-kind">${kjrEscape(v.kind)}</span></td>
            <td class="num">${v.amtTxt}</td>
            <td class="tl muted">${kjrEscape(t.notes || '')}</td>
            <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="cashTxns" data-edit-id="${kjrEscape(t.id)}">Edit</button></td>
          </tr>`;
        }
        return `<tr>
          <td class="tl">${v.dateText}</td>
          <td class="tl cell-sym">${kjrEscape(v.title)}</td>
          <td class="tl"><span class="txn-kind">${kjrEscape(v.kind)}</span></td>
          <td class="num ${v.cls}">${v.amtTxt}</td>
          <td class="tl muted">${kjrEscape(t.notes || '')}</td>
          <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="cashTxns" data-edit-id="${kjrEscape(t.id)}">Edit</button></td>
        </tr>`;
      }).join('')}
    </tbody></table></div>
    <div class="hl hl-2" role="group" aria-label="Cash movements">${views.map(({ v }) => _cashTxnRowHtml(v)).join('')}</div></div>`;
}

/* ═══════════════════════════════════════════════════════════════════════
   CPF — balances editor + transaction history
   ═══════════════════════════════════════════════════════════════════════ */
const CPF_ACCOUNTS = ['OA','SA','MA','RA'];

/* The date the typed balances were captured. Everything dated on/before it is
   assumed already inside those figures; only later movements accrue on top. */
function _cpfAnchorDate(){
  const b = DB.cpfBalances || {};
  return b.anchorDate || (b.updatedAt ? String(b.updatedAt).slice(0,10) : '');
}

/* Live CPF = the typed opening figure per account, plus every history entry
   (auto contribution or manual) dated after the anchor. This is what the CPF
   tab and net worth show, so the balance grows each payday on its own. */
function cpfEffectiveBalances(){
  const b = DB.cpfBalances || {};
  const out = { OA:Number(b.OA)||0, SA:Number(b.SA)||0, MA:Number(b.MA)||0, RA:Number(b.RA)||0 };
  const anchor = _cpfAnchorDate();
  const today = _isoDateSG(new Date());
  (DB.cpfHistory || []).forEach(h => {
    if (out[h.account] == null) return;
    if (String(h.date || '') > today) return;
    if (anchor && String(h.date || '') <= anchor) return;   // already in the opening figure
    out[h.account] += Number(h.amount) || 0;
  });
  return out;
}

/* Per-account CPF balance as of an arbitrary month-end. Same rule as
   cpfEffectiveBalances (opening + post-anchor entries) but capped at a cutoff
   date, so the Chart Builder can reconstruct the monthly trend. */
function cpfBalancesAsOf(cutoffISO){
  const b = DB.cpfBalances || {};
  const out = { OA:Number(b.OA)||0, SA:Number(b.SA)||0, MA:Number(b.MA)||0, RA:Number(b.RA)||0 };
  const anchor = _cpfAnchorDate();
  (DB.cpfHistory || []).forEach(h => {
    if (out[h.account] == null) return;
    const d = String(h.date || '');
    if (anchor && d <= anchor) return;        // already inside the opening figure
    if (cutoffISO && d > cutoffISO) return;    // not yet credited as of the cutoff
    out[h.account] += Number(h.amount) || 0;
  });
  return out;
}

/* Month-end ISO dates from the CPF anchor's month through the current month.
   The latest entry is clamped to today so the current (partial) month shows. */
function _cpfMonthEnds(){
  const anchor = _cpfAnchorDate();
  if (!anchor) return [];
  const start = new Date(anchor.slice(0,7) + '-01T00:00:00');
  const today = _isoDateSG(new Date()); // QA low-priority: align with the rest of the app's SG-local convention
  const out = [];
  let y = start.getFullYear(), m = start.getMonth() + 1;   // 1-based month
  const now = new Date();
  const endY = now.getFullYear(), endM = now.getMonth() + 1;
  while (y < endY || (y === endY && m <= endM)){
    let me = _lastDayOfMonthISO(y, m);
    if (me > today) me = today;                 // clamp the current partial month
    out.push(me);
    m++; if (m > 12){ m = 1; y++; }
  }
  return out;
}

async function saveCpfBalancesFromForm(){
  const numOrNull = (id) => {
    const v = document.getElementById(id).value;
    if (v === '' || v == null) return null;
    const n = Number(v); return isNaN(n) ? null : n;
  };
  DB.cpfBalances.OA = numOrNull('cpf-bal-OA') ?? 0;
  DB.cpfBalances.SA = numOrNull('cpf-bal-SA') ?? 0;
  DB.cpfBalances.MA = numOrNull('cpf-bal-MA') ?? 0;
  DB.cpfBalances.RA = numOrNull('cpf-bal-RA') ?? 0;
  // Re-anchor to today: the figure just typed becomes the new opening balance,
  // and accrual restarts from here. runSalaryEngine then prunes now-stale auto
  // rows and grows forward from the next payday.
  DB.cpfBalances.updatedAt  = new Date().toISOString();
  DB.cpfBalances.anchorDate = _isoDateSG(new Date()); // QA low-priority: same SG-local convention as the accrual engines that read this anchor
  runSalaryEngine();
  const saved = await Promise.resolve(saveData());
  renderAll();
  loadSettingsForm();
  if (saved) showToast('Starting balances saved. CPF now grows on its own from salary + interest.', 'success');
}

function loadCpfBalancesForm(){
  const b = DB.cpfBalances || {};
  CPF_ACCOUNTS.forEach(a => {
    const el = document.getElementById('cpf-bal-' + a);
    if (el) el.value = b[a] != null ? b[a] : '';
  });
}

function renderCpf(){
  setRenderCcy('cpf');
  const balsEl = document.getElementById('cpf-balances');
  const histEl = document.getElementById('cpf-history-body');
  const metaEl = document.getElementById('cpf-balances-meta');
  if (!balsEl || !histEl) return;

  const bals = DB.cpfBalances || { OA:0, SA:0, MA:0, RA:0 };
  const opening = (bals.OA||0) + (bals.SA||0) + (bals.MA||0) + (bals.RA||0);
  const eff = cpfEffectiveBalances();                       // opening + post-anchor accrual
  const total = eff.OA + eff.SA + eff.MA + eff.RA;
  const accrued = total - opening;
  const anchor = _cpfAnchorDate();
  // The amount sits in a .money-chip (Hide amounts blurs it), the words and the date stay readable. Both parts are escaped here, the markup is built after.
  const subHtml = accrued > 0.5
    ? '<span class="money-chip">+' + kjrEscape(fmt(accrued, {dp:0})) + '</span>' + kjrEscape(' since ' + (anchor ? fmtDateSG(anchor) : '—') + ' (salary + year-end interest)')
    : kjrEscape(anchor ? 'Anchored ' + fmtDateSG(anchor) : 'Set starting balances in Settings');

  // KPI row — live balance (typed figure auto-grown by salary each payday).
  // Whole dollars (F7): matches every other card in the app (dashboard,
  // metrics, history subtotals below); fmt()'s default is 2dp, which made
  // these the one place still showing cents ($92,760.00 vs $92,760 elsewhere).
  balsEl.innerHTML = `<div class="metrics">
    <div class="metric"><div class="metric-label">Total CPF</div><div class="metric-value">${_moneyHtml(fmt(total,{dp:0}))}</div><div class="metric-sub${accrued > 0.5 ? ' pos' : ''}">${subHtml}</div></div>
    <div class="metric"><div class="metric-label">OA · ${DB.settings.cpfRates.OA}%</div><div class="metric-value">${_moneyHtml(fmt(eff.OA||0,{dp:0}))}</div></div>
    <div class="metric"><div class="metric-label">SA · ${DB.settings.cpfRates.SA}%</div><div class="metric-value">${_moneyHtml(fmt(eff.SA||0,{dp:0}))}</div></div>
    <div class="metric"><div class="metric-label">MA · ${DB.settings.cpfRates.MA}%</div><div class="metric-value">${_moneyHtml(fmt(eff.MA||0,{dp:0}))}</div></div>
    <div class="metric"><div class="metric-label">RA · ${DB.settings.cpfRates.RA}%</div><div class="metric-value">${_moneyHtml(fmt(eff.RA||0,{dp:0}))}</div></div>
  </div>`;

  if (metaEl) metaEl.textContent = anchor ? 'Statement figure as of ' + fmtDateSG(anchor) : 'Not set yet';

  loadCpfBalancesForm();

  // History
  const all = (DB.cpfHistory || []).slice();
  // Year dropdown — derive from data, default to current year if available
  const years = Array.from(new Set(all.map(h => String(h.date || '').slice(0,4)).filter(Boolean))).sort().reverse();
  const yrSel = document.getElementById('cpf-filter-year');
  if (yrSel){
    const prev = yrSel.value;
    yrSel.innerHTML = '<option value="">All years</option>' + years.map(y => `<option value="${kjrEscape(y)}">${kjrEscape(y)}</option>`).join('');
    if (prev && years.includes(prev)) yrSel.value = prev;
  }
  const fYear = (yrSel && yrSel.value) || '';
  const fType = document.getElementById('cpf-filter-type')?.value || '';
  const fAcc  = document.getElementById('cpf-filter-account')?.value || '';
  _syncCpfChips(years, fYear, fType, fAcc, all.length > 0);   // the phone chips mirror the three selects above
  const filtered = all.filter(h => {
    if (fYear && String(h.date || '').slice(0,4) !== fYear) return false;
    if (fType && h.type !== fType) return false;
    if (fAcc  && h.account !== fAcc) return false;
    return true;
  }).sort((a,b) => String(b.date || '').localeCompare(String(a.date || '')));

  if (!all.length){
    histEl.innerHTML = `<div class="empty"><div class="empty-icon">${_emptyIcon('cpf')}</div><div class="empty-title">No history yet</div><div class="empty-sub">Click <b>Add entry</b> to log contributions and interest credits from your CPF statement. Use negative amounts for withdrawals.</div></div>`;
    return;
  }
  if (!filtered.length){
    histEl.innerHTML = `<div class="empty"><div class="empty-icon">${_emptyIcon('cpf')}</div><div class="empty-title">No entries match the filters</div><div class="empty-sub">Adjust the year, type, or account filters above.</div></div>`;
    return;
  }

  // Subtotals on filtered set
  const subBy = { OA:0, SA:0, MA:0, RA:0 };
  filtered.forEach(h => { if (subBy[h.account] != null) subBy[h.account] += Number(h.amount) || 0; });
  const subTotal = subBy.OA + subBy.SA + subBy.MA + subBy.RA;
  const views = filtered.map(_cpfRowView);   // read by the table and by the phone list below

  histEl.innerHTML = `
    <div class="h-summary" style="margin-bottom:14px">
      <div class="h-summary-item accent"><div class="h-summary-label">Entries</div><div class="h-summary-value">${filtered.length}</div></div>
      <div class="h-summary-item ${subTotal >= 0 ? 'pos':'neg'}"><div class="h-summary-label">Filtered net</div><div class="h-summary-value">${_moneyHtml(fmt(subTotal,{dp:0}))}</div></div>
      <div class="h-summary-item"><div class="h-summary-label">OA</div><div class="h-summary-value">${_moneyHtml(fmt(subBy.OA,{dp:0}))}</div></div>
      <div class="h-summary-item"><div class="h-summary-label">SA</div><div class="h-summary-value">${_moneyHtml(fmt(subBy.SA,{dp:0}))}</div></div>
      <div class="h-summary-item"><div class="h-summary-label">MA</div><div class="h-summary-value">${_moneyHtml(fmt(subBy.MA,{dp:0}))}</div></div>
      <div class="h-summary-item"><div class="h-summary-label">RA</div><div class="h-summary-value">${_moneyHtml(fmt(subBy.RA,{dp:0}))}</div></div>
    </div>
    <div class="tbl-wrap hd-only"><table class="holdings"><thead><tr>
      <th class="tl">Date</th><th class="tl">Type</th><th class="tl">Account</th><th>Amount</th><th class="tl">Source</th><th class="tl">Notes</th><th></th>
    </tr></thead><tbody>
      ${views.map(v => `<tr>
          <td class="tl">${v.date}</td>
          <td class="tl"><span class="txn-kind">${kjrEscape(v.type)}</span></td>
          <td class="tl"><span class="tag">${kjrEscape(v.account)}</span></td>
          <td class="num ${v.cls}">${v.amtTxt}</td>
          <td class="tl muted">${kjrEscape(v.source)}</td>
          <td class="tl muted">${kjrEscape(v.notes)}</td>
          <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="cpfHistory" data-edit-id="${kjrEscape(v.id)}">Edit</button></td>
        </tr>`).join('')}
    </tbody></table></div>
    <div class="hl hl-2" role="group" aria-label="CPF transactions">${views.map(_cpfRowHtml).join('')}</div>
  `;
}

/* Display-only capitalisation for CPF entry types, mirrors the cash ledger's
   TYPE_LABEL map. Stored values stay lowercase (sync + filters depend on the
   exact strings from ENTITY_SCHEMAS.cpfHistory), only the chip text changes.
   Unknown/future values fall back to a first-letter capitalise so a schema
   addition here can't silently render blank. */
const CPF_TYPE_LABEL = { contribution:'Contribution', interest:'Interest', transfer:'Transfer', withdrawal:'Withdrawal', adjustment:'Adjustment' };
function cpfTypeLabel(t){
  if (CPF_TYPE_LABEL[t]) return CPF_TYPE_LABEL[t];
  const s = String(t || '');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

/* ═══════════════════════════════════════════════════════════════════════
   CASHFLOW — income + expenses + monthly roll-up
   ═══════════════════════════════════════════════════════════════════════ */

function _ymOf(date){ return String(date || '').slice(0, 7); }   // YYYY-MM
function _ymLabel(ym){
  // "2026-03" → "Mar 2026" (en-SG)
  if (!/^\d{4}-\d{2}$/.test(ym)) return ym;
  const [y,m] = ym.split('-');
  const monthNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return monthNames[Number(m)-1] + ' ' + y;
}

function expenseAmountSgd(x){
  return toSGD(Number(x.amount) || 0, x.currency || 'SGD');
}
/* Strict variant for totals (KPI, monthly roll-up): null when the currency
   can't be converted, so an unconvertible expense is excluded rather than
   counted 1:1 into an SGD total. */
function expenseAmountSgdOrNull(x){
  return sgdOrNull(Number(x.amount) || 0, x.currency || 'SGD');
}

/* One month of the Income & spending roll-up: take-home and gross income, expenses (an
   expense whose currency cannot be converted counts as 0, same as the table),
   net, and the savings rate (null when there is no take-home). The Income & spending
   monthly table and the dashboard Savings rate tile both read this one function, so
   the two can never define the rate differently. ym is 'YYYY-MM'. */
function _cfMonthRollup(income, expenses, ym){
  const mIn = income.filter(i => _ymOf(i.date) === ym);
  const mEx = expenses.filter(x => _ymOf(x.date) === ym);
  const gross = mIn.reduce((s,i) => s + (Number(i.gross) || 0), 0);
  const net   = mIn.reduce((s,i) => s + incomeNet(i), 0);
  const exp   = mEx.reduce((s,x) => { const sgd = expenseAmountSgdOrNull(x); return s + (sgd == null ? 0 : sgd); }, 0);
  const ne    = net - exp;
  const rate  = net > 0 ? (ne / net * 100) : null;
  return { gross, net, exp, ne, rate, txns: mIn.length + mEx.length };
}

function renderCashflow(){
  setRenderCcy('cashflow');
  const rollupEl  = document.getElementById('cf-rollup-body');
  const incomeEl  = document.getElementById('cf-income-body');
  const expenseEl = document.getElementById('cf-expense-body');
  if (!rollupEl || !incomeEl || !expenseEl) return;

  const allIncome   = DB.income   || [];
  const allExpenses = DB.expenses || [];

  // Year filter — derived from union of incomes + expenses, defaults to all
  const yrSel = document.getElementById('cf-filter-year');
  const years = Array.from(new Set([...allIncome, ...allExpenses].map(r => String(r.date || '').slice(0,4)).filter(Boolean))).sort().reverse();
  if (yrSel){
    const prev = yrSel.value;
    yrSel.innerHTML = '<option value="">All years</option>' + years.map(y => `<option value="${kjrEscape(y)}">${kjrEscape(y)}</option>`).join('');
    if (prev && years.includes(prev)) yrSel.value = prev;
  }
  const fYear = yrSel?.value || '';

  // Category filter — derived from DB.categories.expense + values actually used
  const catSel = document.getElementById('cf-filter-category');
  if (catSel){
    const prev = catSel.value;
    const usedCats = Array.from(new Set([
      ...(DB.categories?.expense || []),
      ...allExpenses.map(x => x.category).filter(Boolean)
    ]));
    catSel.innerHTML = '<option value="">All categories</option>' + usedCats.map(c => `<option value="${kjrEscape(c)}">${kjrEscape(c)}</option>`).join('');
    if (prev && usedCats.includes(prev)) catSel.value = prev;
  }
  const fCat = catSel?.value || '';

  const income   = allIncome.filter(r => !fYear || String(r.date || '').startsWith(fYear));
  const expenses = allExpenses.filter(r => (!fYear || String(r.date || '').startsWith(fYear)) && (!fCat || r.category === fCat));

  // ─── KPI summary (top of page) ──────────────────────────────────────
  const totGross = income.reduce((s,i) => s + (Number(i.gross) || 0), 0);
  const totNet   = income.reduce((s,i) => s + incomeNet(i), 0);
  // Exclude expenses whose currency can't be converted to SGD rather than
  // counting them 1:1, which would silently inflate the total.
  let totExp = 0, excludedExpCount = 0;
  expenses.forEach(x => {
    const sgd = expenseAmountSgdOrNull(x);
    if (sgd == null) excludedExpCount++;
    else totExp += sgd;
  });
  const savings  = totNet - totExp;
  const savingsRate = totNet > 0 ? (savings / totNet * 100) : null;
  const sumEl = document.getElementById('cf-summary');
  if (sumEl){
    sumEl.innerHTML = renderSummary([
      { label: fYear ? 'Income ' + fYear : 'Income (all years)',  value: fmt(totNet,{dp:0}),  accent:'pos', sub: 'gross <span class="money-chip">' + fmt(totGross,{dp:0}) + '</span>' },
      { label: fYear ? 'Expenses ' + fYear : 'Expenses (all years)', value: fmt(totExp,{dp:0}), accent:'neg',
        sub: expenses.length + ' txns' + (excludedExpCount ? ' · ' + excludedExpCount + ' excluded, FX missing' : '') },
      { label: 'Net savings', value: fmt(savings,{dp:0}), accent: savings >= 0 ? 'pos' : 'neg' },
      { label: 'Savings rate', value: savingsRate != null ? fmtPct(savingsRate) : '—', accent: savingsRate != null && savingsRate >= 0 ? 'pos' : 'neg', sub: 'of take-home', pct:true }
    ]);
  }

  // ─── Monthly roll-up table ──────────────────────────────────────────
  const ymSet = new Set();
  income.forEach(i => { const ym = _ymOf(i.date); if (ym) ymSet.add(ym); });
  expenses.forEach(x => { const ym = _ymOf(x.date); if (ym) ymSet.add(ym); });
  const months = Array.from(ymSet).sort().reverse();

  if (!months.length){
    rollupEl.innerHTML = `<div class="empty"><div class="empty-icon">${_emptyIcon('cashflow')}</div><div class="empty-title">No income or spending data yet</div><div class="empty-sub">Add an income entry and a few expenses to see your monthly net and savings rate.</div></div>`;
  } else {
    rollupEl.innerHTML = `<div class="tbl-wrap"><table class="holdings"><thead><tr>
      <th class="tl">Month</th><th>Income (net)</th><th>Income (gross)</th><th>Expenses</th><th>Net</th><th>Savings rate</th><th>Txns</th>
    </tr></thead><tbody>${months.map(ym => {
      const { gross, net, exp, ne, rate, txns } = _cfMonthRollup(income, expenses, ym);
      const cls   = ne >= 0 ? 'pos' : 'neg';
      return `<tr>
        <td class="tl cell-sym">${_ymLabel(ym)}</td>
        <td class="num">${fmt(net,{dp:0})}</td>
        <td class="num muted">${fmt(gross,{dp:0})}</td>
        <td class="num">${fmt(exp,{dp:0})}</td>
        <td class="num ${cls}">${fmt(ne,{dp:0})}</td>
        <td class="num pct ${cls}">${rate != null ? fmtPct(rate) : '—'}</td>
        <td class="num muted">${txns}</td>
      </tr>`;
    }).join('')}</tbody></table></div>`;
  }

  const rollupMeta = document.getElementById('cf-rollup-meta');
  if (rollupMeta) rollupMeta.textContent = months.length + ' month' + (months.length === 1 ? '' : 's');

  // ─── Income table ───────────────────────────────────────────────────
  const incomeMeta = document.getElementById('cf-income-meta');
  if (incomeMeta) incomeMeta.innerHTML = kjrEscape(income.length + ' entr' + (income.length === 1 ? 'y' : 'ies') + ' · ') + '<span class="money-chip">' + kjrEscape(fmt(totNet,{dp:0})) + '</span> take-home';
  if (!income.length){
    incomeEl.innerHTML = `<div class="empty"><div class="empty-icon">${_emptyIcon('cashflow')}</div><div class="empty-title">No income yet</div><div class="empty-sub">Click <b>＋ Add income</b> to log a salary, bonus, or other inflow.</div><button class="btn btn-primary" data-click="openEntity" data-a0="income" style="margin-top:14px">＋ Add income</button></div>`;
  } else {
    const sortedIn = income.slice().sort((a,b) => String(b.date || '').localeCompare(String(a.date || '')));
    incomeEl.innerHTML = `<div class="tbl-wrap"><table class="holdings"><thead><tr>
      <th class="tl">Date</th><th>Gross</th><th>Take-home</th><th>Employer CPF</th><th>Employee CPF</th><th class="tl">Source</th><th class="tl">Notes</th><th></th>
    </tr></thead><tbody>${sortedIn.map(i => `<tr>
      <td class="tl">${fmtDateSG(i.date)}</td>
      <td class="num">${fmt(Number(i.gross) || 0,{dp:0})}</td>
      <td class="num pos">${fmt(incomeNet(i),{dp:0})}</td>
      <td class="num muted">${i.employerCPF ? fmt(Number(i.employerCPF),{dp:0}) : '—'}</td>
      <td class="num muted">${i.employeeCPF ? fmt(Number(i.employeeCPF),{dp:0}) : '—'}</td>
      <td class="tl">${kjrEscape(i.source || '')}</td>
      <td class="tl muted">${kjrEscape(i.notes || '')}</td>
      <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="income" data-edit-id="${kjrEscape(i.id)}">Edit</button></td>
    </tr>`).join('')}</tbody></table></div>`;
  }

  // ─── Expense table ──────────────────────────────────────────────────
  const expenseMeta = document.getElementById('cf-expense-meta');
  if (expenseMeta) expenseMeta.innerHTML = kjrEscape(expenses.length + ' txn' + (expenses.length === 1 ? '' : 's') + ' · ') + '<span class="money-chip">' + kjrEscape(fmt(totExp)) + '</span>';
  if (!expenses.length){
    expenseEl.innerHTML = `<div class="empty"><div class="empty-icon">${_emptyIcon('cashflow')}</div><div class="empty-title">No expenses yet</div><div class="empty-sub">Click <b>＋ Add expense</b> to log a transaction.</div><button class="btn btn-primary" data-click="openEntity" data-a0="expenses" style="margin-top:14px">＋ Add expense</button></div>`;
  } else {
    const sortedEx = expenses.slice().sort((a,b) => String(b.date || '').localeCompare(String(a.date || '')));
    expenseEl.innerHTML = `<div class="tbl-wrap"><table class="holdings"><thead><tr>
      <th class="tl">Date</th><th>Amount</th><th>Currency</th><th>${displayCcy()}</th><th class="tl">Category</th><th class="tl">Sub-category</th><th class="tl">Merchant</th><th class="tl">Notes</th><th></th>
    </tr></thead><tbody>${sortedEx.map(x => `<tr>
      <td class="tl">${fmtDateSG(x.date)}</td>
      <td class="num">${Number(x.amount || 0).toLocaleString('en-SG', {maximumFractionDigits:2})}</td>
      <td class="num">${kjrEscape(x.currency || 'SGD')}</td>
      <td class="num neg">${expenseAmountSgdOrNull(x) != null ? fmt(expenseAmountSgd(x)) : '<span class="price-stale">— FX missing</span>'}</td>
      <td class="tl"><span class="tag">${kjrEscape(x.category || 'Other')}</span></td>
      <td class="tl muted">${kjrEscape(x.subcategory || '')}</td>
      <td class="tl muted">${kjrEscape(x.merchant || '')}</td>
      <td class="tl muted">${kjrEscape(x.notes || '')}</td>
      <td class="row-actions"><button class="btn btn-sm btn-ghost btn-edit" data-edit-table="expenses" data-edit-id="${kjrEscape(x.id)}">Edit</button></td>
    </tr>`).join('')}</tbody></table></div>`;
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   SUMMARY ROW helper
   ═══════════════════════════════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════════════════════════════
   DASHBOARD — net worth, allocation, cashflow. All computed in SGD, then
   fmt() converts to the dashboard tab's display currency.
   ═══════════════════════════════════════════════════════════════════════ */
function _stockMvSGDInfo(){
  let total = 0, estimatedCount = 0, estimatedAmount = 0, excludedCount = 0;
  (DB.stocks || []).forEach(s => {
    const ccy = s.currency || (s.market === 'SGX' ? 'SGD' : 'USD');
    const derived = deriveStockPosition(s.id);
    const shares  = derived ? derived.shares  : (s.shares  || 0);
    const avgCost = derived ? derived.avgCost : (s.avgCost || 0);
    const px = DB._priceCache[yahooSymbol(s)];
    if (px && px.price != null){
      const value = sgdOrNull(Number(px.price) * Number(shares), px.currency || ccy);
      if (value == null){
        if (Number(px.price) * Number(shares) !== 0) excludedCount++;
      } else total += value;
    } else {
      const estimate = sgdOrNull(Number(shares) * Number(avgCost), ccy);
      if (estimate == null){
        if (Number(shares) * Number(avgCost) !== 0) excludedCount++;
      } else {
        total += estimate;
        if (estimate !== 0){
          estimatedAmount += estimate;
          estimatedCount++;
        }
      }
    }
  });
  return { total:roundMoney(total), estimatedCount, estimatedAmount:roundMoney(estimatedAmount), excludedCount };
}
function _stockMvSGD(){ return _stockMvSGDInfo().total; }
/* Use the DERIVED balance (opening + movements + linked trade flows), the same
   figure the Cash tab shows, so net worth / allocation / EF never drift from it.
   Accounts whose currency has no known SGD rate are EXCLUDED from the total
   (never counted 1:1), so a stray foreign balance can't silently inflate net
   worth. excludedCount lets callers show a badge. */
function _cashSGDInfo(){
  let total = 0, excludedCount = 0;
  (DB.cash || []).forEach(c => {
    const balance = deriveCashBalance(c);
    const sgd = sgdOrNull(balance, c.currency || 'SGD');
    if (sgd == null){
      if (Number(balance) !== 0) excludedCount++;
    }
    else total += sgd;
  });
  return { total:roundMoney(total), excludedCount };
}
function _cashSGD(){ return _cashSGDInfo().total; }
function _cpfSGD(){
  const e = cpfEffectiveBalances();
  return e.OA + e.SA + e.MA + e.RA;
}
function _realestateSGDInfo(){
  let total = 0, excludedCount = 0;
  (DB.realestate || []).forEach(r => {
    const nativeValue = Number(r.value) || 0;
    const value = sgdOrNull(nativeValue, r.currency || 'SGD');
    if (value == null){
      if (nativeValue !== 0) excludedCount++;
    } else total += value;
  });
  return { total:roundMoney(total), excludedCount };
}
function _realestateSGD(){ return _realestateSGDInfo().total; }
function _cryptoSGDInfo(){
  let total = 0, estimatedCount = 0, estimatedAmount = 0, excludedCount = 0;
  (DB.crypto || []).forEach(c => {
    const px = DB._priceCache[coinIdFor(c.coingeckoId || c.symbol)];
    if (px && px.sgd != null){
      const value = Number(px.sgd) * (Number(c.amount) || 0);
      total += isFinite(value) ? value : 0;
    } else {
      const nativeCost = (Number(c.amount) || 0) * (Number(c.avgCost) || 0);
      const estimate = sgdOrNull(nativeCost, c.currency || 'USD');
      if (estimate == null){
        if (nativeCost !== 0) excludedCount++;
      } else {
        total += estimate;
        if (estimate !== 0){
          estimatedAmount += estimate;
          estimatedCount++;
        }
      }
    }
  });
  return { total:roundMoney(total), estimatedCount, estimatedAmount:roundMoney(estimatedAmount), excludedCount };
}
function _cryptoSGD(){ return _cryptoSGDInfo().total; }

function _cssVar(name){ return (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() || '#888'; }
// Canvas text does not inherit CSS fonts, so point Chart.js at the one UI family.
if (window.Chart) Chart.defaults.font.family = getComputedStyle(document.documentElement).getPropertyValue('--font-display').trim() || 'system-ui, sans-serif';

/* ─── Money integrity / reconciliation ─────────────────────────────────
   Surfaces places where double-entry is incomplete so no money silently
   appears or disappears: trades not funded from cash, negative balances
   (a missing deposit/transfer), and orphaned references to deleted records. */
function runReconciliation(){
  const issues = [];
  const cashIds  = new Set((DB.cash   || []).map(c => c.id));
  const stockIds = new Set((DB.stocks || []).map(s => s.id));

  const unlinked = (DB.stockTxns || []).filter(t => !t.cashAccountId);
  if (unlinked.length) issues.push({ level:'warn',
    msg: unlinked.length + ' stock trade' + (unlinked.length > 1 ? 's are' : ' is') + ' not funded from a cash account, so the matching cash movement is not tracked.' });

  const currencyMismatchedTrades = (DB.stockTxns || []).filter(t => linkedTradeCurrencyMismatch(t));
  if (currencyMismatchedTrades.length) issues.push({ level:'error',
    msg: currencyMismatchedTrades.length + ' linked stock trade' + (currencyMismatchedTrades.length > 1 ? 's use' : ' uses') + ' a cash account in a different currency. The legacy cash leg is not converted, so correct or unlink the trade.' });

  const incompleteFxTransfers = (DB.cashTxns || []).filter(t => crossCurrencyTransferMissingAmount(t));
  if (incompleteFxTransfers.length) issues.push({ level:'error',
    msg: incompleteFxTransfers.length + ' cross-currency transfer' + (incompleteFxTransfers.length > 1 ? 's are' : ' is') + ' missing Amount received, so the destination balance is not reliable.' });

  let orphanCash = 0;
  (DB.cashTxns || []).forEach(t => {
    if (t.cashAccountId && !cashIds.has(t.cashAccountId)) orphanCash++;
    else if (t.type === 'transfer' && t.fromAccountId && !cashIds.has(t.fromAccountId)) orphanCash++;
  });
  if (orphanCash) issues.push({ level:'error',
    msg: orphanCash + ' cash movement' + (orphanCash > 1 ? 's reference' : ' references') + ' a deleted account.' });

  const orphanTradeIds = (DB.stockTxns || [])
    .filter(t => (t.stockId && !stockIds.has(t.stockId)) || (t.cashAccountId && !cashIds.has(t.cashAccountId)))
    .map(t => t.id);
  if (orphanTradeIds.length) issues.push({ level:'error', fixFn:'cleanOrphanedTrades',
    msg: orphanTradeIds.length + ' trade' + (orphanTradeIds.length > 1 ? 's reference' : ' references') + ' a deleted stock or cash account.' });

  (DB.cash || []).forEach(c => {
    const bal = deriveCashBalance(c);
    if (bal < -0.005) issues.push({ level:'warn',
      msg: (c.name || 'A cash account') + ' is negative (' + fmt(toSGD(bal, c.currency || 'SGD')) + '), so a deposit or transfer in is probably missing.' });
  });

  // Over-sold ledgers: a stock whose trades sell more shares than were ever
  // held. The position caps at zero, but realised P&L on the phantom shares is
  // misstated, so flag it for the user to correct the trade history.
  (DB.stocks || []).forEach(s => {
    const pos = deriveStockPosition(s.id);
    if (pos && pos.oversold > OVERSOLD_EPSILON) issues.push({ level:'warn',
      msg: (s.symbol || 'A stock') + "'s ledger sells " + (+pos.oversold.toFixed(4)) + ' more share' + (pos.oversold > 1 ? 's' : '') + ' than were held, so its realised P&L may be misstated. Check the trade history.' });
  });

  return { ok: issues.length === 0, issues };
}

/* Move every trade referencing a missing stock or cash account to trash.
   Wired to the "Remove orphaned" button in the integrity bar. */
async function cleanOrphanedTrades(){
  const cashIds  = new Set((DB.cash   || []).map(c => c.id));
  const stockIds = new Set((DB.stocks || []).map(s => s.id));
  const orphans  = (DB.stockTxns || [])
    .filter(t => (t.stockId && !stockIds.has(t.stockId)) || (t.cashAccountId && !cashIds.has(t.cashAccountId)))
    .map(t => t.id);
  if (!orphans.length) return;
  const n = orphans.length;
  // Step 8b: this confirm stays, and it says what is true: a trade comes back from the trash only together with the stock or cash account it points to
  // (restoreFromTrash brings a parent that is still in Recently deleted back first), so the batch gets no Undo toast. It is one undo step and one save,
  // and the trim after the batch never drops a stock or account that a trashed trade needs (_trimTrash).
  if (!confirm('Move ' + n + ' orphaned trade' + (n > 1 ? 's' : '') + ' to trash? A trade can only be restored from Settings → Recently deleted while the stock or cash account it points to is still there as well.')) return;
  pushUndo();
  let moved = 0;
  for (const id of orphans) if (_moveToTrash('stockTxns', id)) moved++;
  _trimTrash();
  const saved = await Promise.resolve(saveData());
  renderAll();
  if (saved) showToast('Moved ' + moved + ' orphaned trade' + (moved !== 1 ? 's' : '') + ' to trash', 'success');
}

/* Last n 'YYYY-MM' months ending with the current month. */
function _recentMonths(n){
  const out = [];
  const d = new Date();
  for (let i = n - 1; i >= 0; i--){
    const dd = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push(dd.getFullYear() + '-' + String(dd.getMonth() + 1).padStart(2, '0'));
  }
  return out;
}

/* ─── Net-worth snapshots ──────────────────────────────────────────────
   One row per day in DB.snapshots: { date:'YYYY-MM-DD', net, byClass:{...} }.
   takeSnapshot upserts today's row; autoSnapshot fires once per day on boot.
   Stored in SGD (the canonical base), converted at display time like all money. */
function _netWorthValueInfo(){
  const stockInfo = _stockMvSGDInfo();
  const cashInfo = _cashSGDInfo();
  const cryptoInfo = _cryptoSGDInfo();
  const realestateInfo = _realestateSGDInfo();
  const insuranceInfo = insuranceCashValueSGDInfo();
  const classes = {
    stocks:stockInfo.total,
    cash:cashInfo.total,
    cpf:_cpfSGD(),
    realestate:realestateInfo.total,
    crypto:cryptoInfo.total,
    insurance:insuranceInfo.total
  };
  const total = roundMoney(classes.stocks + classes.cash + classes.cpf + classes.realestate + classes.crypto + classes.insurance);
  const missingFxCount = stockInfo.excludedCount + cashInfo.excludedCount + cryptoInfo.excludedCount + realestateInfo.excludedCount + insuranceInfo.excludedCount;
  return { classes, total, missingFxCount, incomplete:missingFxCount > 0, stockInfo, cashInfo, cryptoInfo, realestateInfo, insuranceInfo };
}
function _liquidAssetValueInfo(){
  const stockInfo = _stockMvSGDInfo();
  const cashInfo = _cashSGDInfo();
  const cryptoInfo = _cryptoSGDInfo();
  const total = roundMoney(stockInfo.total + cashInfo.total + cryptoInfo.total);
  const missingFxCount = stockInfo.excludedCount + cashInfo.excludedCount + cryptoInfo.excludedCount;
  return { total, missingFxCount, incomplete:missingFxCount > 0, stockInfo, cashInfo, cryptoInfo };
}
function _netWorthClassesSGD(){ return _netWorthValueInfo().classes; }
function currentNetWorthSGD(){ return _netWorthValueInfo().total; }
function takeSnapshot(opts){
  opts = opts || {};
  const valuation = opts.valuation || _netWorthValueInfo();
  if (valuation.incomplete){
    if (opts.notify) showToast('Snapshot skipped because ' + valuation.missingFxCount + ' asset' + (valuation.missingFxCount === 1 ? ' is' : 's are') + ' missing an FX rate', 'error');
    return null;
  }
  if (!Array.isArray(DB.snapshots)) DB.snapshots = [];
  const byClass = valuation.classes;
  const net = valuation.total;
  const today = _isoDateSG(new Date());
  const existing = DB.snapshots.find(s => s.date === today);
  if (existing){
    existing.net = net; existing.byClass = byClass;
  } else {
    DB.snapshots.push({ id: uid('snap'), date: today, net, byClass });
  }
  DB.snapshots.sort((a,b) => String(a.date).localeCompare(String(b.date)));
  if (!opts.noSave) saveData();
  if (opts.rerender) renderDashboard();
  return net;
}
/* Auto-snapshot at most once per calendar day, and only when there's
   something to record (net worth > 0). Called on boot. */
function autoSnapshot(){
  const valuation = _netWorthValueInfo();
  if (valuation.incomplete || valuation.total <= 0) return;
  const today = _isoDateSG(new Date());
  const has = (DB.snapshots || []).some(s => s.date === today);
  if (has) return;
  // Persist on this path, not on an unrelated caller's save. boot() runs
  // runSalaryEngine() first, and its saveData() only fires on a changed day
  // (payday/CPF/cash event) and runs before this mutation, so relying on it
  // silently dropped the snapshot on an ordinary day (chart had ~1 point per
  // payday). takeSnapshot() now saves, including a debounced cloud push.
  takeSnapshot({ valuation });
}

/* ── Dashboard arrange mode ─────────────────────────────────────────────── */
let _dashArrange  = false;
let _dashSortable = null;
let _dashArrangeStatusToken = 0;

const DASH_WIDGET_NAMES = { networth:'Net worth', overview:'Where it sits and Health', activity:'Holdings and Today', cpf:'CPF breakdown' };

function _dashArrangeItems(stack){
  if (!stack) return [];
  return Array.from(stack.querySelectorAll(':scope > [data-wid]')).filter(el => {
    return el.textContent.trim() || el.querySelector(':scope > :not(.kjr-arrange-controls)');
  });
}

function _dashWidgetBaseName(el){
  const id = el && el.getAttribute('data-wid');
  if (id && DASH_WIDGET_NAMES[id]) return DASH_WIDGET_NAMES[id];
  const heading = el && el.querySelector('h2,h3,h4');
  if (heading){
    // Title text only: a chart card's heading also holds its info-tip popover,
    // whose text must not leak into the Arrange button names.
    const clone = heading.cloneNode(true);
    clone.querySelectorAll('.info-tip').forEach(tip => tip.remove());
    const title = clone.textContent.trim();
    if (title) return title;
  }
  return 'Dashboard card';
}

function _dashWidgetName(el, items){
  const base = _dashWidgetBaseName(el);
  const sameName = items.filter(item => _dashWidgetBaseName(item) === base);
  return sameName.length > 1 ? base + ' ' + (sameName.indexOf(el) + 1) : base;
}

function _announceDashArrange(message){
  const status = document.getElementById('dash-arrange-status');
  if (!status) return;
  const token = ++_dashArrangeStatusToken;
  status.textContent = '';
  requestAnimationFrame(() => {
    if (token === _dashArrangeStatusToken) status.textContent = message;
  });
}

function _focusDashMoveControl(id, preferredDirection){
  const stack = document.getElementById('dash-stack');
  if (!stack) return;
  const card = Array.from(stack.querySelectorAll(':scope > [data-wid]')).find(el => el.getAttribute('data-wid') === id);
  if (!card) return;
  const preferred = card.querySelector('[data-dash-move="' + preferredDirection + '"]:not(:disabled)');
  const alternate = card.querySelector('[data-dash-move]:not(:disabled)');
  _modalFocusElement(preferred || alternate);
}

function moveDashWidget(id, direction){
  if (!_dashArrange || !id || (direction !== -1 && direction !== 1)) return false;
  const stack = document.getElementById('dash-stack');
  const items = _dashArrangeItems(stack);
  const index = items.findIndex(el => el.getAttribute('data-wid') === id);
  const targetIndex = index + direction;
  if (index < 0 || targetIndex < 0 || targetIndex >= items.length) return false;
  const card = items[index];
  const target = items[targetIndex];
  if (direction < 0) stack.insertBefore(card, target);
  else stack.insertBefore(card, target.nextElementSibling);
  const ids = Array.from(stack.querySelectorAll(':scope > [data-wid]')).map(el => el.getAttribute('data-wid'));
  saveDashLayout(ids);
  _dashDecorate();
  const movedItems = _dashArrangeItems(stack);
  const movedIndex = movedItems.findIndex(el => el.getAttribute('data-wid') === id);
  const name = _dashWidgetName(card, movedItems);
  _announceDashArrange('Moved ' + name + ' ' + (direction < 0 ? 'up' : 'down') + '. Position ' + (movedIndex + 1) + ' of ' + movedItems.length + '.');
  requestAnimationFrame(() => _focusDashMoveControl(id, direction < 0 ? 'up' : 'down'));
  return true;
}

function _applyDashLayout(){
  const stack = document.getElementById('dash-stack');
  if (!stack) return;
  const order = loadDashLayout();
  if (order.length){
    // A widget the saved order does not name (a chart added after the order was
    // saved) goes after the named ones, never above them.
    const named = new Set(order);
    const strays = Array.from(stack.querySelectorAll(':scope > [data-wid]')).filter(el => !named.has(el.getAttribute('data-wid')));
    order.forEach(id => {
      const el = stack.querySelector(':scope > [data-wid="' + id + '"]');
      if (el) stack.appendChild(el);
    });
    strays.forEach(el => stack.appendChild(el));
  }
  _dashDecorate();
  // Lazy-create sortable after stack exists.
  if (!_dashSortable && typeof KjrSortable !== 'undefined'){
    _dashSortable = KjrSortable.create(stack, {
      itemSelector:   '[data-wid]',
      handleSelector: '.kjr-drag-handle',
      idAttr:         'data-wid',
      enabled:        _dashArrange,
      onReorder: function(ids){
        saveDashLayout(ids);
        _dashDecorate();
        _announceDashArrange('Dashboard order saved.');
      }
    });
  }
}

function _dashDecorate(){
  const stack = document.getElementById('dash-stack');
  if (!stack) return;
  // Remove controls first so an already-decorated card is measured by its
  // actual content and every render recreates one clean control group.
  stack.querySelectorAll('.kjr-arrange-controls, .kjr-drag-handle').forEach(control => control.remove());
  if (!_dashArrange) return;
  const items = _dashArrangeItems(stack);
  items.forEach(function(el, index){
    const id = el.getAttribute('data-wid');
    const name = _dashWidgetName(el, items);
    const controls = document.createElement('div');
    controls.className = 'kjr-arrange-controls';

    const handle = document.createElement('div');
    handle.className = 'kjr-drag-handle';
    handle.title = 'Drag ' + name + ' to reorder';
    handle.setAttribute('aria-hidden', 'true');
    handle.innerHTML = GRIP_ICON;
    controls.appendChild(handle);

    const moves = document.createElement('div');
    moves.className = 'kjr-arrange-moves';
    [[-1, 'up', '↑'], [1, 'down', '↓']].forEach(([direction, placement, glyph]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kjr-arrange-move';
      button.setAttribute('data-click', 'moveDashWidget');
      button.setAttribute('data-a0', id);
      button.setAttribute('data-a1', String(direction));
      button.setAttribute('data-dash-move', placement);
      button.setAttribute('aria-label', 'Move ' + name + ' ' + placement);
      button.title = 'Move ' + name + ' ' + placement;
      button.disabled = direction < 0 ? index === 0 : index === items.length - 1;
      button.textContent = glyph;
      moves.appendChild(button);
    });
    controls.appendChild(moves);
    el.appendChild(controls);
  });
}

/* Include CPF is one flag shared by the dashboard hero switch and the Explore
   switch. Flip it, then repaint both pages (each guards on being on screen). */
function toggleDashCpf(){
  _dashShowCpf = !_dashShowCpf;
  renderDashboard();
  renderExplore();
}

function toggleArrange(){
  _dashArrange = !_dashArrange;
  document.body.classList.toggle('dash-arranging', _dashArrange);
  if (_dashSortable){ _dashArrange ? _dashSortable.enable() : _dashSortable.disable(); }
  const btn = document.getElementById('dash-arrange-btn');
  if (btn){
    btn.textContent = _dashArrange ? 'Done' : 'Arrange';
    btn.setAttribute('aria-pressed', String(_dashArrange));
  }
  _dashDecorate();
  _announceDashArrange(_dashArrange ? 'Arrange mode on. Use Move up or Move down to reorder dashboard cards.' : 'Arrange mode off.');
}

/* Display-figure markup: wraps the currency prefix of a plain amount
   ("S$621,435", "-US$1,204", "+S$3,200") in .ccy so headline and metric
   figures show it smaller and dimmer, sign left full size. Text content is
   unchanged, so copy, privacy blur and screen readers read the same figure.
   Takes HTML-safe text (fmt() output or markup a caller already built) and
   returns it untouched unless the whole value is one plain amount, so counts,
   percentages, '—' and FX-missing markup pass straight through. */
/* Wraps every currency amount in text that is already escaped (S$1,234, -US$56.70, +S$3,200, JP¥500, CHF 40) in a .money-chip, so a sentence that carries an
   amount, such as a reconciliation message, blurs the figure under Hide amounts and leaves the words readable (Step 8b). Plain text in, markup out. */
function _chipAmounts(escaped){
  return String(escaped == null ? '' : escaped).replace(/[+\-\u2212]?(?:[A-Z]{0,3}\$|[A-Z]{0,2}[€£¥]|[A-Z]{3} )\d+(?:,\d{3})*(?:\.\d+)?[kMBT]?/g, m => '<span class="money-chip">' + m + '</span>');
}

function _moneyHtml(s){
  const str = String(s);
  const m = /^([+\-−]?)([A-Z]{0,3}\$|[A-Z]{0,2}[€£¥]|[A-Z]{3} )(\d[\d,]*(?:\.\d+)?[kMBT]?)$/.exec(str);
  if (!m) return str;
  return m[1] + '<span class="ccy">' + m[2] + '</span>' + m[3];
}

/* Dashboard status line under the page title: today's date, the age of the
   oldest live price among holdings, and the reconciliation result. Replaces
   the separate status pills; plain text, so callers set it via textContent. */
function _dashStatusLine(rec){
  const parts = [new Date().toLocaleDateString('en-GB', { weekday:'long', day:'numeric', month:'long' })];
  let oldest = null;
  for (const table of ['stocks', 'crypto']){
    for (const it of DB[table] || []){
      const px = priceFor(table, it);
      const t = px && px.fetchedAt ? new Date(px.fetchedAt).getTime() : NaN;
      if (isFinite(t) && (oldest == null || t < oldest)) oldest = t;
    }
  }
  if (oldest != null) parts.push('prices ' + relTime(new Date(oldest)));
  const n = (rec.issues || []).length;
  parts.push(rec.ok ? 'books balanced' : n + ' thing' + (n === 1 ? '' : 's') + ' to check');
  return parts.join(' · ');
}

/* ─── Hero chart: series, ranges and scrubbing ──────────────────────────
   The hero draws DB.snapshots (one row per Singapore day at most), with today's
   point swapped for the live headline figure, as a hand-rolled SVG area chart with
   five ranges. The maths is pure and unit-tested in tests/test-app.js (_heroSeries,
   _heroWithLive, _heroNearest, _heroNiceTicks, _heroGeometry).
   Scrub state lives in _heroView, outside the DOM that renderDashboard rebuilds
   on every CPF switch, price refresh and theme change, and the pointer and key
   handlers are delegated once (installHeroEvents), so a re-render never leaves a
   handler holding a dead node. Pure presentation, no new stored figures. */
const HERO_RANGES = ['1M', '3M', 'YTD', '1Y', 'ALL'];
const HERO_RANGE_LABELS = { '1M':'1M', '3M':'3M', YTD:'YTD', '1Y':'1Y', ALL:'All' };
const _heroState = { range:null };
let _heroView = null;   // the scrubbable chart on screen: { hero, geo, restValue, restPill, restWhen, restNum, restCcy, idx }, replaced by every render

/* ─── Hero number roll (Step 8b) ──────────────────────────────────────────
   When the headline figure changes between renders (the Include CPF switch, a price refresh, a live value change) the digits roll from the figure the hero
   showed to the new one over 450ms, cubic ease-out. Every frame is the same fmt() and _moneyHtml() the final text comes from, so the currency prefix and
   the formatting never change, and the digits are tabular, so the width holds. The figure last shown lives in _heroShown, outside the DOM a render
   rebuilds. There is no roll on the first paint, on a scrub (the number follows the pointer directly and stays instant), across a currency switch
   (different units), while the dashboard is not on screen, or under reduced motion. A render or a scrub cancels a running roll, except that a render to the
   very figure the roll is heading for lets it finish in the new markup (a stock refresh, a coin refresh and the dashboard's own repaint can land within one
   roll). A hidden tab pauses animation frames, so a timer ends every roll on the exact final figure. Screen readers get the final figure once: it sits in a
   visually hidden span and the figure people see is aria-hidden (_heroValueHtml). */
const HERO_ROLL_MS = 450;
let _heroShown = null;   // { value, ccy }: the figure the hero is showing right now (mid-roll, the in-between figure)
let _heroRoll = null;    // the roll running now: { to, ccy, raf, timer }

/* Pure. Ease-out cubic, 1 - (1 - t)^3: 0 at t <= 0, 1 at t >= 1, rising monotonically and fastest at the start. Anything that is not a number is 0 (infinity is 1). */
function _easeOutCubic(t){
  let k = Number(t);
  if (!isFinite(k)) return k === Infinity ? 1 : 0;
  k = Math.max(0, Math.min(1, k));
  return 1 - Math.pow(1 - k, 3);
}

/* Pure. The figure a roll shows elapsed ms after it started. Exactly from at the start, exactly to once the duration has passed, and exactly to whenever an
   input is not a number, so a roll can only ever end on the real figure. */
function _rollValue(from, to, elapsed, duration){
  if (!_finiteNum(from) || !_finiteNum(to)) return to;
  if (!(duration > 0) || !(elapsed < duration)) return to;
  if (!(elapsed > 0)) return from;
  return from + (to - from) * _easeOutCubic(elapsed / duration);
}

/* Pure. What a render does with the hero figure next = { value, ccy }, given prev (the figure shown until now) and o:
     reduced    the person asked for less motion
     scrubbing  the chart is being scrubbed, the number is the pointer's
     visible    the dashboard is the page on screen
     running    { value, ccy } a roll is heading to now, or null
   Returns { action:'roll', from } to roll from prev.value, { action:'keep' } to let the running roll finish in the new markup, or { action:'jump' } to show the
   figure at once (the first paint, a currency switch, an unchanged figure and every case above). */
function _heroRollPlan(prev, next, o){
  const opt = o || {};
  if (opt.reduced || opt.scrubbing || !opt.visible) return { action:'jump' };
  if (!next || !_finiteNum(next.value)) return { action:'jump' };
  const run = opt.running;
  if (run && run.ccy === next.ccy && run.value === next.value) return { action:'keep' };
  if (!prev || !_finiteNum(prev.value) || prev.ccy !== next.ccy) return { action:'jump' };
  return Math.round(prev.value) !== Math.round(next.value) ? { action:'roll', from:prev.value } : { action:'jump' };
}

/* The headline's markup: a visually hidden copy of the final text for screen readers, then the figure people see, aria-hidden so the digits in motion are
   never read out. finalText is plain fmt() output (escaped here), shownHtml is already _moneyHtml(...) of what to show now. */
function _heroValueHtml(finalText, shownHtml){
  return '<span class="sr-only">' + kjrEscape(finalText) + '</span><span class="hero-num" aria-hidden="true">' + shownHtml + '</span>';
}

function _heroRollCancel(){
  const run = _heroRoll;
  if (!run) return;
  _heroRoll = null;
  if (run.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(run.raf);
  clearTimeout(run.timer);
}

/* Rolls the visible figure from one number to another over HERO_ROLL_MS. The frames write into the figure's span by lookup on every frame, so a render that
   rebuilt the markup mid-roll is simply painted into, and the span going away ends the roll. */
function _heroRollStart(from, to, ccy){
  _heroRollCancel();
  const run = { to, ccy, raf:0, timer:0 };
  _heroRoll = run;
  const t0 = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') ? performance.now() : Date.now();
  const paint = v => {
    const el = document.querySelector('#hero-value .hero-num');
    if (!el) return false;
    const keep = _renderCcy;   // fmt reads the render currency, so set the dashboard's for the frame and hand it back
    setRenderCcy('dashboard');
    try { el.innerHTML = _moneyHtml(fmt(v, { dp:0 })); }
    finally { _renderCcy = keep; }
    return true;
  };
  const finish = () => {
    if (_heroRoll !== run) return;
    _heroRollCancel();
    _heroShown = { value:to, ccy };
    paint(to);
  };
  const step = now => {
    if (_heroRoll !== run) return;
    if (_reducedMotion()){ finish(); return; }
    const elapsed = now - t0;
    if (!(elapsed < HERO_ROLL_MS)){ finish(); return; }
    const v = _rollValue(from, to, elapsed, HERO_ROLL_MS);
    _heroShown = { value:v, ccy };
    if (!paint(v)){ _heroRollCancel(); _heroShown = { value:to, ccy }; return; }
    run.raf = requestAnimationFrame(step);
  };
  run.raf = requestAnimationFrame(step);
  run.timer = setTimeout(finish, HERO_ROLL_MS + 120);
}

/* The remembered range, read once. A per-device view preference only, so a blocked
   or full store (private mode, quota) falls back to 1M and never throws. */
function _heroRangeGet(){
  if (_heroState.range === null){
    let saved = null;
    try { saved = localStorage.getItem(LK_HERO_RANGE); } catch (_) {}
    _heroState.range = HERO_RANGES.indexOf(saved) === -1 ? '1M' : saved;
  }
  return _heroState.range;
}
/* Range tab pressed: remember it and redraw the hero alone (not the whole dashboard,
   so the saved charts below do not redraw and animate on every tab). */
function setHeroRange(key){
  if (HERO_RANGES.indexOf(key) === -1) return false;
  _heroState.range = key;
  try { localStorage.setItem(LK_HERO_RANGE, key); } catch (_) {}
  renderDashboard({ heroOnly:true });
  return true;
}

/* UTC day number of a valid 'YYYY-MM-DD', so day arithmetic never meets a
   timezone or a daylight-saving change. */
function _heroDay(iso){
  return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000;
}

/* The hero series for one range. snapshots is DB.snapshots, one row per Singapore
   day at most, so any range can hold fewer than 2 points. range is 1M (30 days
   counting today), 3M (91), YTD (from 1 January of todayIso's year), 1Y (365) or
   ALL, and an unknown range reads as 1M. includeCpf follows the Include CPF
   switch, with the Chart Builder's rule: s.net, or s.net less the CPF class.
   A row with a bad date or a net that is not a finite number is skipped, a date
   that appears twice keeps its later row, the input is never changed, and a bad
   todayIso falls back to the newest row's date. Returns the points in the range
   ({date, value}, oldest first) and state:
     'empty'  no usable row at all
     'single' exactly one usable row in the whole history
     'sparse' history exists but under 2 points fall in this range
     'ok'     2+ points, with first, last, change, changePct (null when the first
              value is 0) and up (last >= first)
   total is the usable rows across the whole history. */
function _heroSeries(snapshots, range, includeCpf, todayIso){
  const byDate = new Map();
  (Array.isArray(snapshots) ? snapshots : []).forEach(s => {
    if (!s || typeof s !== 'object' || !kjrValidDate(s.date)) return;
    if (typeof s.net !== 'number' || !isFinite(s.net)) return;
    const cpf = Number(s.byClass && s.byClass.cpf);
    byDate.set(s.date, { date:s.date, value: includeCpf ? s.net : s.net - (isFinite(cpf) ? cpf : 0) });
  });
  const all = Array.from(byDate.values()).sort((a, b) => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
  const key = HERO_RANGES.indexOf(range) === -1 ? '1M' : range;
  const today = kjrValidDate(todayIso) ? todayIso : (all.length ? all[all.length - 1].date : null);
  let from = null;   // first day number kept, null keeps everything
  if (today !== null && key !== 'ALL'){
    const t = _heroDay(today);
    from = key === 'YTD' ? _heroDay(today.slice(0, 4) + '-01-01') : (key === '3M' ? t - 90 : (key === '1Y' ? t - 364 : t - 29));
  }
  const points = from === null ? all : all.filter(p => _heroDay(p.date) >= from);
  const out = { state:'ok', range:key, total:all.length, points, first:null, last:null, change:null, changePct:null, up:true };
  if (all.length === 0) out.state = 'empty';
  else if (all.length === 1) out.state = 'single';
  else if (points.length < 2) out.state = 'sparse';
  else {
    out.first = points[0];
    out.last = points[points.length - 1];
    out.change = out.last.value - out.first.value;
    out.changePct = out.first.value !== 0 ? out.change / Math.abs(out.first.value) * 100 : null;
    out.up = out.last.value >= out.first.value;
  }
  return out;
}

/* The figure the hero adds as today's point: the one the headline shows (displayNet,
   already in the Include CPF terms of the switch). Null, so no live point, when the
   valuation is incomplete (missing FX) or has nothing to record (total 0 or less),
   the two cases where autoSnapshot writes nothing either, or when the figure is not a
   finite number. */
function _heroLiveValue(valuation, displayNet){
  if (!valuation || valuation.incomplete) return null;
  const total = valuation.total;
  if (typeof total !== 'number' || !isFinite(total) || !(total > 0)) return null;
  return (typeof displayNet === 'number' && isFinite(displayNet)) ? displayNet : null;
}

/* The snapshot rows with today's live figure in place of the stored one, so the
   chart's last point, the pill and a scrub to the end all equal the headline between
   two boot snapshots (a price refresh moves the headline, the day's row stays as
   written at boot). Any row dated todayIso (a Singapore date) is replaced, or the
   point is appended when there is none, and rows dated after today are left alone.
   liveValue is already in the terms of the Include CPF switch, so the row built for it
   carries a CPF figure of 0 and _heroSeries reads it back unchanged whichever way the
   switch points. A liveValue that is not a finite number, or a todayIso that is not a
   valid date, changes nothing. Display only: returns a new list, never touches the
   input or its rows, and nothing here is ever stored in DB.snapshots. */
function _heroWithLive(snapshots, todayIso, liveValue){
  const rows = Array.isArray(snapshots) ? snapshots : [];
  if (typeof liveValue !== 'number' || !isFinite(liveValue) || !kjrValidDate(todayIso)) return rows.slice();
  return rows.filter(s => !(s && typeof s === 'object' && s.date === todayIso)).concat([{ id:'live', date:todayIso, net:liveValue, byClass:{ cpf:0 } }]);
}

/* Index of the x (0 to 1) nearest to x in a sorted list of xs, the earlier one on
   a tie, -1 for an empty list. Binary search, so a scrub across thousands of
   points stays cheap. */
function _heroNearest(xs, x){
  const n = xs.length;
  if (!n) return -1;
  let lo = 0, hi = n - 1;
  while (lo < hi){
    const mid = (lo + hi) >> 1;
    if (xs[mid] < x) lo = mid + 1; else hi = mid;
  }
  return (lo > 0 && Math.abs(xs[lo - 1] - x) <= Math.abs(xs[lo] - x)) ? lo - 1 : lo;
}

/* Round-number gridlines inside the value domain [lo, hi]: the 1-2-2.5-5 step that
   leaves three or four lines clear of the top and bottom edges, where each label
   sits above its line (the biggest such step wins, then five lines, then two, when
   no step gives three or four). A step is also skipped when its labels would round,
   so from 1,000 up every line is a multiple of 100 (S$612.5k) and from a million up
   of 10,000 (S$1.25M, see _heroAxisLabel). Every tick carries y, 0 at the top, 1 at
   the bottom. */
function _heroNiceTicks(lo, hi){
  const span = hi - lo;
  if (!(span > 0) || !isFinite(span)) return [];
  const top = Math.max(Math.abs(lo), Math.abs(hi));
  const unit = top >= 1e6 ? 1e4 : (top >= 1e3 ? 100 : 0);   // the finest value an axis label can show
  const base = Math.pow(10, Math.floor(Math.log10(span / 3)));
  let best = null;
  [1, 2, 2.5, 5, 10, 20, 25, 50].forEach(mult => {
    const step = mult * base;
    if (unit && Math.abs(step / unit - Math.round(step / unit)) > 1e-9) return;
    const ticks = [];
    for (let k = Math.ceil(lo / step), guard = 0; k * step <= hi && guard < 60; k++, guard++){
      const y = (hi - k * step) / span;
      if (y >= 0.12 && y <= 0.96) ticks.push({ value:+(k * step).toPrecision(12), y });
    }
    const n = ticks.length;
    const score = (n === 3 || n === 4) ? 0 : (n === 5 ? 1 : (n === 2 ? 2 : 3));
    if (n && (best === null || score < best.score || (score === best.score && step > best.step))) best = { ticks, score, step };
  });
  return best === null ? [] : best.ticks;
}

/* Layout numbers for an 'ok' series. x runs 0 to 1 by time, so a gap in the history
   reads as a gap. y runs 0 (top) to 1 inside a value domain padded 12% either side
   and at least 1% of the level wide, so a near-flat series does not zoom into noise.
   grid holds the round-number lines, dates the equal-time ticks along the bottom,
   labelled by day up to about 100 days and by month beyond (style 'short' or
   'month' for _pbHumanDate). A month label never repeats, there are fewer ticks
   when the span is short. */
function _heroGeometry(points){
  const t0 = _heroDay(points[0].date), t1 = _heroDay(points[points.length - 1].date);
  const spanDays = Math.max(1, t1 - t0);
  let lo = Infinity, hi = -Infinity;
  points.forEach(p => { if (p.value < lo) lo = p.value; if (p.value > hi) hi = p.value; });
  const span = Math.max(hi - lo, Math.max(Math.abs(hi), Math.abs(lo)) * 0.01, 1);
  const mid = (lo + hi) / 2;
  const dLo = mid - span * 0.62, dHi = mid + span * 0.62;
  const style = spanDays <= 100 ? 'short' : 'month';
  const count = style === 'short' ? Math.min(5, spanDays + 1) : Math.min(5, Math.floor(spanDays / 32) + 1);
  const dates = [];
  for (let k = 0; k < count; k++){
    const x = k / (count - 1);
    dates.push({ x, iso:new Date(Math.round(t0 + x * spanDays) * 86400000).toISOString().slice(0, 10) });
  }
  return {
    xs: points.map(p => (_heroDay(p.date) - t0) / spanDays),
    ys: points.map(p => (dHi - p.value) / (dHi - dLo)),
    lo:dLo, hi:dHi, spanDays, style, dates,
    grid: _heroNiceTicks(dLo, dHi)
  };
}

/* Compact axis label for a gridline value. kjrFmtAxis (S$650k, S$612.5k) keeps one
   decimal, which misstates a round line such as 1.25M, so from a million up this
   shows up to two decimals (S$1.25M), the finest step _heroNiceTicks allows there. */
function _heroAxisLabel(v, sym){
  if (Math.abs(v) < 1e6) return kjrFmtAxis(v, { unit:'money' }, sym);
  return (v < 0 ? '-' : '') + sym + (Math.abs(v) / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
}

/* The range tabs: a segmented tablist on desktop, chips under the chart on a phone
   (the grid in index.html moves it). One tab stop, Left and Right move between tabs. */
function _heroRangesHtml(range){
  return '<div class="hero-ranges" role="tablist" aria-label="Chart range">' + HERO_RANGES.map(key => {
    const on = key === range;
    return '<button type="button" class="hero-range" role="tab" id="hero-tab-' + key + '" aria-selected="' + on + '" aria-controls="hero-chart" tabindex="' + (on ? '0' : '-1') + '" data-click="setHeroRange" data-a0="' + key + '">' + HERO_RANGE_LABELS[key] + '</button>';
  }).join('') + '</div>';
}

/* What a screen reader hears for point i: the date, the amount (never spoken in
   Hide amounts) and the move since the start of the range. */
function _heroPointText(hero, i){
  const pt = hero.points[i], base = hero.first.value;
  const amount = privacyOn() ? 'amount hidden' : fmt(pt.value, { dp:0 });
  let trend = 'start of the range';
  if (i > 0){
    const diff = pt.value - base;
    trend = diff === 0 ? 'level with the start of the range'
      : (diff > 0 ? 'up' : 'down') + (base !== 0 ? ' ' + Math.abs(diff / Math.abs(base) * 100).toFixed(1) + '%' : '') + ' from the start of the range';
  }
  return _pbHumanDate(pt.date, 'full') + ', ' + amount + ', ' + trend;
}

/* The chart area for one series: the SVG area and line (gain or loss colour from the
   period's result), HTML overlays for the labels so text never stretches with the
   SVG, the end dot (pulsing) and an overlay that takes the pointer and the keys.
   A series with no line to draw gets one quiet line of text in its place. */
function _heroChartHtml(hero, geo, range, whenText){
  if (hero.state === 'empty') return '<p class="hero-note compact">Your history starts with today\'s snapshot</p>';
  if (hero.state === 'single') return '<p class="hero-note compact">One snapshot so far, the chart fills in from tomorrow</p>';
  if (hero.state === 'sparse') return '<p class="hero-note" id="hero-chart" role="tabpanel" aria-labelledby="hero-tab-' + range + '">Not enough history for this range</p>';
  const last = hero.points.length - 1;
  const pos = v => (v * 100).toFixed(3) + '%';
  let line = '';
  for (let i = 0; i <= last; i++) line += (i ? 'L' : 'M') + (geo.xs[i] * 1000).toFixed(1) + ' ' + (geo.ys[i] * 300).toFixed(1);
  const sym = _pbCurSym();
  let prevLabel = '';
  const grid = geo.grid.map(t => {
    const label = _heroAxisLabel(toDisplay(t.value, 'SGD'), sym);
    if (label === prevLabel) return '';
    prevLabel = label;
    return '<i style="top:' + pos(t.y) + '"><b class="money-chip">' + kjrEscape(label) + '</b></i>';
  }).join('');
  const ticks = geo.dates.map(t => '<span style="left:' + pos(t.x) + '">' + kjrEscape(_pbHumanDate(t.iso, geo.style)) + '</span>').join('');
  const trend = hero.changePct == null ? '' : (hero.change === 0 ? ', level' : ', ' + (hero.change > 0 ? 'up ' : 'down ') + Math.abs(hero.changePct).toFixed(1) + '%');
  const name = 'Net worth, ' + whenText + trend;
  return '<div class="hero-chart ' + (hero.up ? 'up' : 'down') + '" id="hero-chart" role="tabpanel" aria-labelledby="hero-tab-' + range + '">'
    + '<div class="hero-grid" aria-hidden="true">' + grid + '</div>'
    + '<div class="hero-plot" id="hero-plot"><svg viewBox="0 0 1000 300" preserveAspectRatio="none" aria-hidden="true" focusable="false">'
    + '<defs><linearGradient id="hero-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>'
    + '<path d="' + line + 'L1000 300L0 300Z" fill="url(#hero-fill)"/>'
    + '<path d="' + line + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>'
    + '</svg>'
    + '<i class="hero-cross" id="hero-cross" style="left:' + pos(geo.xs[last]) + '"></i>'
    + '<i class="hero-dot end" id="hero-dot" style="left:' + pos(geo.xs[last]) + ';top:' + pos(geo.ys[last]) + '"></i></div>'
    + '<div class="hero-ticks' + (geo.style === 'month' ? ' month' : '') + '" aria-hidden="true">' + ticks + '</div>'
    + '<div class="hero-scrub" id="hero-scrub" role="slider" tabindex="0" aria-orientation="horizontal" aria-label="' + kjrEscape(name) + '" aria-valuemin="0" aria-valuemax="' + last + '" aria-valuenow="' + last + '" aria-valuetext="' + kjrEscape(_heroPointText(hero, last)) + '"></div>'
    + '</div>';
}

/* Scrubbing. At rest (idx null) the hero shows the live figures renderDashboard
   built, kept in _heroView.rest*. A scrub swaps in one point's value, date and the
   change from the first point in view, and leaving restores the rest figures.
   Elements are looked up by id on every call, never held, so a re-render between
   two events cannot leave this writing to a dead node. */
function _heroSyncSlider(v, i){
  const el = document.getElementById('hero-scrub');
  if (!el) return;
  el.setAttribute('aria-valuenow', String(i));
  el.setAttribute('aria-valuetext', _heroPointText(v.hero, i));
}
function _heroPlaceDot(v, i, atEnd){
  const dot = document.getElementById('hero-dot');
  const cross = document.getElementById('hero-cross');
  if (cross) cross.style.left = (v.geo.xs[i] * 100) + '%';
  if (!dot) return;
  dot.style.left = (v.geo.xs[i] * 100) + '%';
  dot.style.top = (v.geo.ys[i] * 100) + '%';
  dot.classList.toggle('end', atEnd);
}
function _heroSetScrub(i){
  const v = _heroView;
  if (!v || !(i >= 0 && i < v.hero.points.length) || v.idx === i) return;
  v.idx = i;
  _heroRollCancel();   // the number follows the pointer directly, a roll must never fight it
  setRenderCcy('dashboard');
  const pt = v.hero.points[i], base = v.hero.first.value, diff = pt.value - base;
  const valueEl = document.getElementById('hero-value');
  if (valueEl){
    const text = fmt(pt.value, { dp:0 });
    valueEl.innerHTML = _heroValueHtml(text, _moneyHtml(text));
  }
  const pillEl = document.getElementById('hero-pill');
  if (pillEl) pillEl.innerHTML = base !== 0 ? _gainPill(diff, diff / Math.abs(base) * 100) : '';
  const whenEl = document.getElementById('hero-when');
  if (whenEl) whenEl.textContent = _pbHumanDate(pt.date, 'full');
  _heroPlaceDot(v, i, false);
  const card = document.getElementById('dash-hero');
  if (card) card.classList.add('scrubbing');
  _heroSyncSlider(v, i);
}
function _heroEndScrub(){
  const v = _heroView;
  if (!v || v.idx === null) return;
  v.idx = null;
  const last = v.hero.points.length - 1;
  const valueEl = document.getElementById('hero-value');
  if (valueEl) valueEl.innerHTML = v.restValue;
  _heroShown = { value:v.restNum, ccy:v.restCcy };   // the figure on screen is the live one again, instantly
  const pillEl = document.getElementById('hero-pill');
  if (pillEl) pillEl.innerHTML = v.restPill;
  const whenEl = document.getElementById('hero-when');
  if (whenEl) whenEl.textContent = v.restWhen;
  _heroPlaceDot(v, last, true);
  const card = document.getElementById('dash-hero');
  if (card) card.classList.remove('scrubbing');
  _heroSyncSlider(v, last);
}
/* The point under clientX, measured against the plot box, -1 when there is none to hit (no chart, or the page is hidden). */
function _heroIdxAt(clientX){
  const v = _heroView, plot = document.getElementById('hero-plot');
  if (!v || !plot) return -1;
  const r = plot.getBoundingClientRect();
  if (!(r.width > 0)) return -1;
  return _heroNearest(v.geo.xs, Math.max(0, Math.min(1, (clientX - r.left) / r.width)));
}
/* Delegated once at boot (installEventDelegation). A mouse scrubs on hover, a finger
   or pen while pressed. touch-action: pan-y keeps vertical page scroll working,
   and the browser sends pointercancel if it takes a gesture over. */
function installHeroEvents(){
  const scrubOf = e => (e.target && e.target.closest) ? e.target.closest('.hero-scrub') : null;
  const scrubAt = e => { const i = _heroIdxAt(e.clientX); if (i >= 0) _heroSetScrub(i); };
  document.addEventListener('pointerdown', e => {
    if (!scrubOf(e) || (e.pointerType === 'mouse' && e.button !== 0)) return;
    try { e.target.setPointerCapture(e.pointerId); } catch (_) {}
    scrubAt(e);
  });
  document.addEventListener('pointermove', e => { if (scrubOf(e)) scrubAt(e); });
  document.addEventListener('pointerup', e => { if (scrubOf(e) && e.pointerType !== 'mouse') _heroEndScrub(); });
  document.addEventListener('pointercancel', e => { if (scrubOf(e)) _heroEndScrub(); });
  // pointerleave does not bubble, so listen in the capture phase.
  document.addEventListener('pointerleave', e => { if (scrubOf(e)) _heroEndScrub(); }, true);
  document.addEventListener('focusout', e => { if (scrubOf(e)) _heroEndScrub(); });
  // A screen reader reads aria-valuetext on focus, and Hide amounts may have changed since the last render.
  document.addEventListener('focusin', e => {
    const v = _heroView;
    if (v && scrubOf(e)) _heroSyncSlider(v, v.idx === null ? v.hero.points.length - 1 : v.idx);
  });
  document.addEventListener('keydown', e => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    // Range tabs: Left and Right move between them (selection follows focus), Home and End jump.
    const tab = e.target && e.target.closest ? e.target.closest('.hero-range') : null;
    if (tab){
      const at = HERO_RANGES.indexOf(tab.getAttribute('data-a0')), size = HERO_RANGES.length;
      const to = e.key === 'ArrowRight' ? (at + 1) % size : (e.key === 'ArrowLeft' ? (at + size - 1) % size : (e.key === 'Home' ? 0 : (e.key === 'End' ? size - 1 : -1)));
      if (at < 0 || to < 0) return;
      e.preventDefault();
      if (setHeroRange(HERO_RANGES[to])){
        const next = document.getElementById('hero-tab-' + HERO_RANGES[to]);
        if (next) next.focus();
      }
      return;
    }
    // Chart: Left and Right step point by point, Home and End jump, Escape restores.
    const v = _heroView;
    if (!scrubOf(e) || !v) return;
    const last = v.hero.points.length - 1, at = v.idx === null ? last : v.idx;
    let next = null;
    if (e.key === 'ArrowLeft') next = Math.max(0, at - 1);
    else if (e.key === 'ArrowRight') next = v.idx === null ? null : Math.min(last, at + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else if (e.key === 'Escape'){ _heroEndScrub(); return; }
    else return;
    e.preventDefault();
    if (next !== null) _heroSetScrub(next);
  });
}

/* ─── Dashboard building blocks ─────────────────────────────────────────
   Small pure helpers first (unit-tested in tests/test-app.js), then the card
   renderers renderDashboard stitches into the overview and activity rows. */

/* Gain or loss pill, for example "▲ S$14,699 · 2.2%". The arrow carries the
   sign (never colour alone), a zero change gets a flat pill with no arrow.
   The amount sits in a .money-chip so privacy mode blurs it and leaves the
   percentage readable. */
function _gainPill(diff, pct){
  const dir = diff > 0 ? 'up' : (diff < 0 ? 'down' : 'flat');
  const arrow = diff > 0 ? '▲ ' : (diff < 0 ? '▼ ' : '');
  return '<span class="dash-pill ' + dir + '">' + arrow + '<span class="money-chip">' + fmt(Math.abs(diff), {dp:0}) + '</span> · ' + Math.abs(pct).toFixed(1) + '%</span>';
}

/* Monogram: a 32px rounded square with the first letter of a symbol (BTC shows
   ₿, ETH shows Ξ) tinted with its asset class. The CSP blocks external logos,
   so these are generated. The symbol is printed next to it, hence aria-hidden.
   An unknown class key falls back to neutral tokens, never to unchecked CSS. */
const MONOGRAM_CLASSES = ['stocks', 'cash', 'cpf', 're', 'crypto', 'insurance'];
function _monogram(symbol, classKey){
  const sym = String(symbol == null ? '' : symbol).trim();
  const upper = sym.toUpperCase();
  const glyph = upper === 'BTC' ? '₿' : (upper === 'ETH' ? 'Ξ' : (Array.from(upper)[0] || '?'));
  const style = MONOGRAM_CLASSES.indexOf(classKey) !== -1
    ? 'background:var(--c-' + classKey + '-soft);color:var(--c-' + classKey + '-ink)'
    : 'background:var(--bg3);color:var(--text2)';
  return '<span class="mono" style="' + style + '" aria-hidden="true">' + kjrEscape(glyph) + '</span>';
}

/* S$ move of a position worth valueSgd now after a pct percent change since
   the previous close: value x pct / (100 + pct). Null when it cannot be
   derived (a non-finite input, or a change of -100% or worse). */
function _dayMoveSgd(valueSgd, pct){
  const v = Number(valueSgd), p = Number(pct);
  if (!isFinite(v) || !isFinite(p) || 100 + p <= 0) return null;
  return roundMoney(v * p / (100 + p));
}

/* Day move of a stock row from buildStockChartRows: the percentage (the quote's
   own changePct, else derived from the previous close) and the S$ amount (the
   row's own changeSgd, else price less previous close times shares, else the
   value and percentage). Either side is null when no price data supports it. */
function _stockDayMove(r){
  const px = r && r.px;
  if (!px || px.price == null) return { pct:null, sgd:null };
  let pct = null;
  if (px.changePct != null && isFinite(Number(px.changePct))) pct = Number(px.changePct);
  else if (Number(px.previousClose) > 0 && isFinite(Number(px.price))) pct = (Number(px.price) - Number(px.previousClose)) / Number(px.previousClose) * 100;
  let sgd = null;
  if (r.changeSgd != null && isFinite(Number(r.changeSgd))) sgd = Number(r.changeSgd);
  else if (r.priceSgd != null && r.prevCloseSgd != null) sgd = roundMoney((r.priceSgd - r.prevCloseSgd) * (Number(r.shares) || 0));
  else if (r.mv != null && pct != null) sgd = _dayMoveSgd(r.mv, pct);
  return { pct, sgd };
}

/* Rebalance tolerance in percentage points. An explicit null check rather than
   `|| 5`: a typed 0 ("flag any drift at all") is a legitimate strict setting. */
function _rebalanceThreshold(){
  const raw = DB.settings.rebalanceThreshold;
  return (raw != null && isFinite(Number(raw))) ? Number(raw) : 5;
}

/* Rows for the Where it sits card, biggest first. share is a percentage of the
   net passed in (the full CPF-inclusive net worth, see _whereModel), target is the
   stored target % for the class (null when targets are not in use or the class has
   no target setting, as Insurance has none), drift is share less target, off is
   true beyond the tolerance. Targets are in use once any of the five sums above 0. */
function _allocRows(classes, net, targets, thr){
  const keys = { Stocks:'stocks', Cash:'cash', CPF:'cpf', 'Real Estate':'realestate', Crypto:'crypto' };
  const t = targets || {};
  const hasTargets = ((Number(t.stocks) || 0) + (Number(t.cash) || 0) + (Number(t.cpf) || 0) + (Number(t.realestate) || 0) + (Number(t.crypto) || 0)) > 0;
  const rows = classes.slice().sort((a, b) => b.val - a.val).map(c => {
    const k = keys[c.key];
    const target = (hasTargets && k) ? (Number(t[k]) || 0) : null;
    const share = net > 0 ? c.val / net * 100 : null;
    const drift = (target != null && share != null) ? share - target : null;
    return { key:c.key, val:c.val, color:c.color, share, target, drift, off: drift != null && Math.abs(drift) > thr };
  });
  return { rows, hasTargets };
}

/* The single sentence under the allocation rows: the class furthest over its
   target and the class furthest under, each only beyond the tolerance. Null when
   nothing is beyond tolerance (no targets set, or every class on target). */
function _allocInsight(rows){
  const over = rows.filter(r => r.off && r.drift > 0).sort((a, b) => b.drift - a.drift)[0];
  const under = rows.filter(r => r.off && r.drift < 0).sort((a, b) => a.drift - b.drift)[0];
  if (!over && !under) return null;
  const pts = n => { const k = Math.round(Math.abs(n)); return k === 0 ? 'less than a point' : (k === 1 ? '1 point' : k + ' points'); };
  if (over && under) return over.key + ' carries ' + Math.round(over.share) + '% of your net worth, ' + pts(over.drift) + ' over target. New savings would close the gap fastest in ' + under.key + ', which sits ' + pts(under.drift) + ' under.';
  if (over) return over.key + ' carries ' + Math.round(over.share) + '% of your net worth, ' + pts(over.drift) + ' over target.';
  return under.key + ' holds ' + Math.round(under.share) + '% of your net worth, ' + pts(under.drift) + ' under target. New savings would close the gap fastest there.';
}

/* What the Where it sits card shows, always the full CPF-inclusive picture: the
   same six classes the net worth total adds up, whatever the Include CPF switch
   says. The targets in Settings include CPF, so shares left ex-CPF would skew
   every drift. This is the basis the old target allocation card used. Pure over
   the valuation, the stored targets and the tolerance.
     state    'empty' (nothing held), 'ok', or 'incomplete' / 'unavailable' when a
              share would mislead: missing FX, a zero or negative net, or a
              negative class balance
     rows     biggest first. In 'ok' a class is skipped only when it has no target
              and no balance. Otherwise every class with a balance, signed, with
              no share, target or drift
     note     the one quiet line that replaces the targets, drift and insight
     insight  the sentence under the rows ('ok' only) */
function _whereModel(valuation, targets, thr){
  const vc = (valuation && valuation.classes) || {};
  const classes = [['Stocks', 'stocks'], ['Cash', 'cash'], ['CPF', 'cpf'], ['Real Estate', 'realestate'], ['Crypto', 'crypto'], ['Insurance', 'insurance']]
    .map(([key, k]) => ({ key, val:Number(vc[k]) || 0, color:assetClassColor(key) }));
  const t = targets || {};
  const hasTargets = ((Number(t.stocks) || 0) + (Number(t.cash) || 0) + (Number(t.cpf) || 0) + (Number(t.realestate) || 0) + (Number(t.crypto) || 0)) > 0;
  const full = _allocationData(vc, true);
  if (!full.hasValues && !valuation.incomplete) return { state:'empty', rows:[], hasTargets, note:'', insight:null };
  const net = Number(valuation.total) || 0;
  if (valuation.incomplete || !full.canAllocate || full.hasNegative || !(net > 0)){
    const n = valuation.missingFxCount;
    const assets = n + ' asset' + (n === 1 ? '' : 's');
    const note = valuation.incomplete
      ? (hasTargets
        ? 'Set FX rates for ' + assets + ' before comparing against targets.'
        : 'Known values exclude ' + assets + ' with missing FX. Set rates in Settings before calculating percentages.')
      : 'Net allocation is zero, negative, or contains a negative class balance. Signed values remain visible above.';
    const rows = classes.filter(c => c.val !== 0).sort((a, b) => b.val - a.val)
      .map(c => ({ key:c.key, val:c.val, color:c.color, share:null, target:null, drift:null, off:false }));
    return { state:valuation.incomplete ? 'incomplete' : 'unavailable', rows, hasTargets, note, insight:null };
  }
  const keys = { Stocks:'stocks', Cash:'cash', CPF:'cpf', 'Real Estate':'realestate', Crypto:'crypto' };
  const kept = classes.filter(c => (Number(t[keys[c.key]]) || 0) > 0 || c.val > 0);
  const rows = _allocRows(kept, net, t, thr).rows;
  return { state:'ok', rows, hasTargets, note:'', insight:_allocInsight(rows) };
}

/* A 40px progress ring (fill is 0 to 1) as an SVG string. colour is a CSS
   colour, passed as an attribute so a var() token works. At 0 only the track
   draws, so an empty ring never shows a stray round-cap dot. */
function _ringSvg(frac, colour){
  const f = Math.max(0, Math.min(1, Number(frac) || 0));
  const c = 2 * Math.PI * 16;
  const fg = f > 0 ? '<circle class="dash-ring-fg" cx="20" cy="20" r="16" stroke="' + colour + '" stroke-dasharray="' + (c * f).toFixed(2) + ' ' + c.toFixed(2) + '"/>' : '';
  return '<svg class="dash-ring" viewBox="0 0 40 40" aria-hidden="true"><circle class="dash-ring-bg" cx="20" cy="20" r="16"/>' + fg + '</svg>';
}

/* Mini bars, one per item {pct, label}: height follows the percentage against a
   ceiling of 60 (higher when a bar needs it), the last bar is the current one
   and gets the highlight class. A missing or zero value draws a short stub. */
function _miniBars(items){
  const vals = items.map(i => (i.pct == null || !isFinite(i.pct)) ? 0 : Math.max(0, i.pct));
  const ceil = Math.max(60, Math.ceil(Math.max.apply(null, vals.concat([0])) / 10) * 10);
  return '<div class="dash-minibars" aria-hidden="true">' + items.map((it, i) => {
    const h = vals[i] > 0 ? Math.max(8, vals[i] / ceil * 100) : 0;
    return '<span' + (i === items.length - 1 ? ' class="cur"' : '') + ' style="height:' + h.toFixed(1) + '%" title="' + kjrEscape(it.label) + '"></span>';
  }).join('') + '</div>';
}

/* The next payday on or after todayISO, by the same rule the salary engine
   uses (the last working day of a month, never before the salary start month,
   never past an end date). Looks three months ahead. Null when salary is not
   configured or has ended. Dates only, no salary maths. */
function _nextPayday(sal, todayISO){
  if (!sal || !sal.grossMonthly || !sal.startDate) return null;
  const startYM = String(sal.startDate).slice(0, 7);
  const endYM = sal.endDate ? String(sal.endDate).slice(0, 7) : '';
  let y = Number(todayISO.slice(0, 4)), m = Number(todayISO.slice(5, 7));
  for (let i = 0; i < 3; i++){
    const ym = y + '-' + String(m).padStart(2, '0');
    if (endYM && ym > endYM) return null;
    const payday = getPayday(y, m);
    if (ym >= startYM && payday >= todayISO) return { y, m, payday };
    m++;
    if (m > 12){ m = 1; y++; }
  }
  return null;
}

/* The Coming up list: up to four dated items between todayISO and horizonISO,
   soonest first. Inputs are passed in so this stays pure:
     salary      DB.settings.salary
     ageOf       year -> age (or null), as _ageOnYear
     cpfAnchor   ISO date of the CPF opening anchor, or ''
     policies    DB.insurance
     dividendRows  stock rows from buildStockChartRows
     money       amount formatter for the dividend line (SGD number -> text)
   Payday: salary is logged by the engine on its own, so the item carries no
   amount (the deposit share is engine logic, not repeated here). CPF
   contribution: kjr-core computeCpfContribution on the same payday, skipped at
   55+ and before the anchor, as the engine does. Dividends: the upcoming-dividend
   rule (ex-date in the window), the next one only, dated by the pay date while
   that is inside the window, else by the ex-date. Premiums: the Upcoming premiums rule.
   Each item is {date, kind, title, line, amount (number or null)}. */
function _comingUp(todayISO, horizonISO, inp){
  const items = [];
  const sal = inp.salary;
  const pay = _nextPayday(sal, todayISO);
  if (pay && pay.payday <= horizonISO){
    const employer = String(sal.employer || '').trim();
    items.push({ date:pay.payday, kind:'payday', title: employer ? 'Payday, ' + employer : 'Payday', line:'Salary is logged automatically', amount:null });
    const c = computeCpfContribution(sal.grossMonthly, inp.ageOf(pay.y));
    if (c.allocated && c.total > 0 && (!inp.cpfAnchor || pay.payday > inp.cpfAnchor)){
      items.push({ date:pay.payday, kind:'cpf', title:'CPF contribution', line: employer ? 'OA, SA and MA from ' + employer : 'OA, SA and MA', amount:c.total });
    }
  }
  _upcomingDividendRows(inp.dividendRows, todayISO, horizonISO).slice(0, 1).forEach(r => {   // the next one only
    const perShare = toSGD(Number(r.s.divPerShare), r.ccy);
    const paid = r.s.divPayDate && r.s.divPayDate >= todayISO && r.s.divPayDate <= horizonISO;   // dated by pay date only while that is inside the window
    items.push({ date: paid ? r.s.divPayDate : r.s.divExDate, kind:'dividend', title: String(r.s.symbol || '?') + ' dividend',
      line: r.shares.toLocaleString('en-SG', {maximumFractionDigits:4}) + ' shares at ' + inp.money(perShare) + (paid ? '' : ', ex-date'),
      amount: roundMoney(toSGD(r.shares * Number(r.s.divPerShare), r.ccy)) });
  });
  _insuranceDueWithin(inp.policies, todayISO, horizonISO).forEach(p => {
    const title = [p.insurer, p.plan].filter(Boolean).join(' ');
    items.push({ date:p.premiumDue, kind:'insurance', title: (title || 'Insurance') + ' premium',
      line:[p.type, p.premiumFreq].filter(Boolean).join(', '), amount: Number(p.premium) > 0 ? Number(p.premium) : null });
  });
  const rank = { payday:0, cpf:1, dividend:2, insurance:3 };
  items.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : rank[a.kind] - rank[b.kind]);
  return items.slice(0, 4);
}

const DASH_MONTHS_LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const ALERT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.5"/></svg>';

/* One Health tile: a small visual, a label, a value (HTML, already escaped) with
   an optional unit, and one quiet line (HTML, already escaped). */
function _tileHtml(visual, label, value, unit, line){
  return '<div class="dash-tile">' + visual + '<div class="dash-tile-body"><div class="dash-tile-label">' + kjrEscape(label) + '</div>'
    + '<div class="dash-tile-value">' + value + (unit ? '<small>' + kjrEscape(unit) + '</small>' : '') + '</div>'
    + '<p class="dash-tile-line">' + line + '</p></div></div>';
}

/* Emergency fund: cash (the same _cashSGDInfo figure the Cash tab and net worth
   use) over the target in Settings. */
function _efTile(valuation){
  const target = Number(DB.settings.efTarget) || 0;
  const label = 'Emergency fund';
  if (target <= 0) return _tileHtml(_ringSvg(0, 'var(--gain)'), label, 'Not set', '', '<button type="button" class="dash-link" data-click="reviewTargets">Set an emergency fund target in Settings</button>');
  const info = valuation.cashInfo;
  if (info.excludedCount) return _tileHtml(_ringSvg(0, 'var(--gain)'), label, 'Unavailable', '', 'Set FX rates for ' + info.excludedCount + ' cash account' + (info.excludedCount === 1 ? '' : 's') + ' first');
  const cash = info.total;
  if (cash < 0) return _tileHtml(_ringSvg(0, 'var(--gain)'), label, 'Negative', '', 'Cash is below zero, reconcile your accounts');
  const ratio = cash / target;
  return _tileHtml(_ringSvg(Math.min(1, ratio), 'var(--gain)'), label, ratio.toFixed(1) + '×', 'covered',
    '<span class="money-chip">' + fmt(cash, {dp:0}) + '</span> against a <span class="money-chip">' + fmt(target, {dp:0}) + '</span> target');
}

/* Savings rate: the last complete month, with six mini bars. The rate is the
   Income & spending tab's own (_cfMonthRollup), so the two always agree. */
function _savingsTile(){
  const months = _recentMonths(7).slice(0, 6);   // the six complete months before this one, oldest first
  const income = DB.income || [], expenses = DB.expenses || [];
  const series = months.map(ym => Object.assign({ ym }, _cfMonthRollup(income, expenses, ym)));
  const last = series[series.length - 1];
  const bars = _miniBars(series.map(s => ({ pct:s.rate, label: DASH_MONTHS_LONG[Number(s.ym.slice(5, 7)) - 1].slice(0, 3) + ' ' + s.ym.slice(0, 4) + ': ' + (s.rate == null ? 'no data' : Math.round(s.rate) + '%') })));
  if (last.rate == null) return _tileHtml(bars, 'Savings rate', 'No data', '', '<button type="button" class="dash-link" data-click="navigate" data-a0="cashflow">Add income on Income &amp; spending</button>');
  const name = DASH_MONTHS_LONG[Number(last.ym.slice(5, 7)) - 1];
  const line = last.ne >= 0
    ? '<span class="money-chip">' + fmt(last.ne, {dp:0}) + '</span> saved from <span class="money-chip">' + fmt(last.net, {dp:0}) + '</span>'
    : '<span class="money-chip">' + fmt(-last.ne, {dp:0}) + '</span> overspent against <span class="money-chip">' + fmt(last.net, {dp:0}) + '</span>';
  return _tileHtml(bars, 'Savings rate · ' + name, Math.round(last.rate) + '%', 'of take-home', line);
}

/* Financial independence: liquid assets over the FIRE number, the same
   progress the Projections page shows (_fireProgress). */
function _fireTile(){
  const fire = _fireProgress();
  const label = 'Financial independence';
  if (fire.fireNumber == null) return _tileHtml(_ringSvg(0, 'var(--accent)'), label, 'Not set', '', '<button type="button" class="dash-link" data-click="navigate" data-a0="projections">Set up Projections</button>');
  if (fire.liquidInfo.incomplete) return _tileHtml(_ringSvg(0, 'var(--accent)'), label, 'Unavailable', '', 'Set FX rates in Settings, liquid assets are incomplete');
  let line = '<span class="money-chip">' + fmt(fire.liquidNow, {dp:0}) + '</span> liquid of <span class="money-chip">' + fmt(fire.fireNumber, {dp:0}) + '</span>';
  if (DB.settings.birthYear && !fire.expInfo.excluded && fire.monthlySavings != null){
    if (fire.liquidNow >= fire.fireNumber) line = 'Reached, your liquid assets cover the FIRE number';
    else {
      const crossing = _fireYearAge(_fireProjectLiquid(fire, _fireAssumptions()).crossoverMonth, _ageOnYear(new Date().getFullYear()));
      if (crossing) line = 'On pace for ' + crossing.year + ', age ' + crossing.age;
    }
  }
  return _tileHtml(_ringSvg(fire.progressPct / 100, 'var(--accent)'), label, fire.progressPct + '%', 'of FIRE number', line);
}

/* One allocation row: swatch and name, a track filled to the share with a 2px
   target marker (only for a class with a target), value, share, and the drift
   over the target. Colour is never the only signal: the drift is also signed
   text and the amber is reserved for drift beyond the tolerance. */
function _allocRowHtml(r){
  const marker = (r.target != null && r.target > 0) ? '<i style="left:calc(' + Math.min(100, r.target) + '% - 1px)"></i>' : '';
  let drift = '';
  if (r.drift != null){
    const label = (Math.abs(r.drift) < 0.5 && !r.off) ? 'on target' : (r.drift >= 0 ? '+' : '-') + Math.abs(r.drift).toFixed(0) + ' pts';
    drift = '<div class="dash-adrift' + (r.off ? ' off' : '') + '">' + label + '<span>target ' + +Number(r.target).toFixed(1) + '%</span></div>';
  }
  return '<div class="dash-arow' + (r.drift != null ? ' has-drift' : '') + '">'
    + '<div class="dash-aname"><span class="dash-swatch" style="background:var(' + r.color + ')"></span>' + kjrEscape(r.key) + '</div>'
    + '<div class="dash-track" aria-hidden="true"><b style="width:' + Math.max(0, Math.min(100, r.share)).toFixed(1) + '%;background:var(' + r.color + ')"></b>' + marker + '</div>'
    + '<div class="dash-aval money-chip">' + _moneyHtml(fmt(r.val, {dp:0})) + '</div>'
    + '<div class="dash-apct">' + r.share.toFixed(1) + '%</div>'
    + drift + '</div>';
}

/* Where it sits: one split bar, one row per class and the insight. Always the
   full CPF-inclusive picture, whatever the Include CPF switch says (see
   _whereModel), so the rows sum to the CPF-inclusive net worth. When a share
   would mislead, the rows keep their signed or known values and one quiet line
   says why in place of the targets, drift and insight. Takes only the valuation
   so the switch cannot reach it. */
function _dashWhereItSits(valuation){
  const wrap = (hint, body) => '<section class="card" aria-label="Where it sits"><div class="card-head"><h3>Where it sits</h3>' + hint + '</div>' + body + '</section>';
  const m = _whereModel(valuation, DB.settings.targets, _rebalanceThreshold());
  if (m.state === 'empty'){
    return wrap('', '<div class="card-body"><div class="empty"><div class="empty-icon">' + _emptyIcon('dashboard') + '</div><div class="empty-title">No holdings yet</div><div class="empty-sub">Add stocks, cash, CPF, or property and your net worth and allocation appear here.</div></div></div>');
  }
  if (m.state !== 'ok'){
    const plain = m.rows.map(r =>
      '<div class="dash-arow plain"><div class="dash-aname"><span class="dash-swatch" style="background:var(' + r.color + ')"></span>' + kjrEscape(r.key) + '</div>'
      + '<div class="dash-aval money-chip">' + _moneyHtml(fmt(r.val, {dp:0})) + '</div>'
      + '<div class="dash-alabel">' + (r.val < 0 ? 'signed balance' : (valuation.incomplete ? 'known value' : 'value')) + '</div></div>').join('');
    return wrap('<span class="hint">Values incl. CPF</span>', '<div class="card-body"><div class="dash-arows">' + plain + '</div><p class="dash-note">' + kjrEscape(m.note) + '</p></div>');
  }
  const hint = '<span class="hint">' + (m.hasTargets
    ? '<span class="dash-hint-long">Share incl. CPF · marker shows your target</span><span class="dash-hint-short">Share incl. CPF</span>'
    : 'Share incl. CPF') + '</span>';
  const bar = m.rows.filter(r => r.val > 0).map(r => '<div class="dash-split-seg" style="flex:' + r.val + ';background:var(' + r.color + ')" title="' + kjrEscape(r.key) + ' · ' + r.share.toFixed(0) + '%"></div>').join('');
  const insightHtml = m.insight
    ? '<div class="dash-insight"><span class="dash-insight-icon">' + ALERT_ICON + '</span><div><p>' + kjrEscape(m.insight) + '</p><button type="button" class="dash-insight-link" data-click="reviewTargets">Review targets</button></div></div>'
    : '';
  return wrap(hint, '<div class="card-body"><div class="dash-split" aria-hidden="true">' + bar + '</div><div class="dash-arows' + (m.hasTargets ? '' : ' no-target') + '">' + m.rows.map(_allocRowHtml).join('') + '</div>' + insightHtml + '</div>');
}

/* Health: emergency fund, savings rate and financial independence. */
function _dashHealth(valuation){
  return '<section class="card" aria-label="Financial health"><div class="card-head"><h3>Health</h3><span class="hint">Updated with each payday</span></div>'
    + '<div class="dash-tiles">' + _efTile(valuation) + _savingsTile() + _fireTile() + '</div></section>';
}

/* Every stock and coin as one list shape for the Holdings and Today cards.
   Stocks come from buildStockChartRows (the rows the Stocks tab renders) and
   coins from _cryptoRow (the Crypto tab's). */
function _dashHoldingRows(stockRows){
  const rows = [];
  stockRows.forEach(r => {
    const move = _stockDayMove(r);
    rows.push({ nav:'stocks', table:'stocks', id:r.s.id, cls:'stocks', sym:String(r.s.symbol || '?'), sub:[r.s.market, r.s.sector].filter(Boolean).join(' · '),
      name:(r.px && r.px.shortName) ? String(r.px.shortName) : String(r.s.market || ''),
      mv:r.mv, pl:r.pl, plPct:r.plPct, dayPct:move.pct, daySgd:move.sgd, px:r.ysym });
  });
  (DB.crypto || []).forEach(c => {
    const r = _cryptoRow(c);
    const pct = (r.px && r.px.change24h != null && isFinite(Number(r.px.change24h))) ? Number(r.px.change24h) : null;
    const id = String(c.coingeckoId || '').replace(/-/g, ' ').trim();
    rows.push({ nav:'crypto', table:'crypto', id:c.id, cls:'crypto', sym:String(c.symbol || '?'), sub:'Crypto',
      name: id ? id.charAt(0).toUpperCase() + id.slice(1) : 'Crypto',
      mv:r.mv, pl:r.pl, plPct:r.plPct, dayPct:pct, daySgd:(r.mv != null && pct != null) ? _dayMoveSgd(r.mv, pct) : null, px:r.cid });
  });
  return rows;
}

/* Holdings: the eight largest positions by S$ value. Each row is one button
   that opens the holding's side panel (a row with no safe id falls back to
   opening its tab). A missing price shows a dash, never NaN. */
function _dashHoldings(rows, displayNet, loading){
  const dash = '–';
  const head = withLink => '<div class="card-head"><h3>Holdings</h3>' + (withLink ? '<button type="button" class="dash-link" data-click="refreshDashPrices">Refresh prices</button>' : '') + '</div>';
  if (!rows.length){
    return '<section class="card" aria-label="Holdings">' + head(false) + '<div class="card-body"><div class="empty"><div class="empty-icon">' + _emptyIcon('stocks') + '</div><div class="empty-title">No holdings yet</div><div class="empty-sub">Add a stock or a coin and it appears here with its value, day move and return.</div><button class="btn btn-primary" data-click="openEntity" data-a0="stocks" style="margin-top:14px">＋ Add a stock</button></div></div></section>';
  }
  const top = rows.slice().sort((a, b) => {
    const va = a.mv == null ? -Infinity : a.mv, vb = b.mv == null ? -Infinity : b.mv;
    return vb > va ? 1 : (vb < va ? -1 : 0);
  }).slice(0, 8);
  const list = top.map(r => {
    const share = (r.mv != null && displayNet > 0) ? (r.mv / displayNet * 100).toFixed(1) + '% of total' : dash;
    // loading (Step 8b, a first load with a price fetch in flight): a figure that is only a dash for now is a shimmering bar instead
    const day = r.dayPct != null ? '<span class="dash-chg ' + (r.dayPct >= 0 ? 'up' : 'down') + '">' + fmtPct(r.dayPct) + '</span><span class="dash-sub">today</span>' : '<span class="dash-chg">' + _skelIf(loading, dash) + '</span><span class="dash-sub">today</span>';
    const ret = r.plPct != null ? '<span class="dash-chg ' + (r.pl >= 0 ? 'up' : 'down') + '">' + fmtPct(r.plPct) + '</span><span class="dash-sub money-chip">' + fmt(r.pl, {dp:0, signed:true}) + '</span>' : '<span class="dash-chg">' + _skelIf(loading, dash) + '</span><span class="dash-sub">&nbsp;</span>';
    const opens = ((r.table === 'stocks' || r.table === 'crypto') && kjrSafeId(r.id))
      ? 'data-click="openHolding" data-a0="' + r.table + '" data-a1="' + kjrEscape(r.id) + '" aria-haspopup="dialog"'
      : 'data-click="navigate" data-a0="' + r.nav + '"';
    return '<button type="button" class="dash-hrow" ' + opens + _pxAttr(r.px) + '>'
      + '<span class="dash-who">' + _monogram(r.sym, r.cls) + '<span class="dash-who-t"><b>' + kjrEscape(r.sym) + '</b><span>' + kjrEscape(r.sub) + '</span></span></span>'
      + '<span class="dash-hcell"><span class="dash-hval money-chip">' + (r.mv != null ? _moneyHtml(fmt(r.mv, {dp:0})) : _skelIf(loading, dash)) + '</span><span class="dash-sub">' + _skelIf(loading, share) + '</span></span>'
      + '<span class="dash-hcell dash-col-day">' + day + '</span>'
      + '<span class="dash-hcell">' + ret + '</span></button>';
  }).join('');
  return '<section class="card" aria-label="Holdings">' + head(true) + '<div class="dash-hold"' + (loading ? ' aria-busy="true"' : '') + '>' + (loading ? SKEL_STATUS : '')
    + '<div class="dash-hrow dash-hhead"><span>Asset</span><span>Value</span><span class="dash-col-day">Day</span><span>Return</span></div>' + list + '</div></section>';
}

/* Today: the four biggest day moves in S$, then Coming up. */
function _dashToday(rows, stockRows){
  const movers = rows.filter(r => r.daySgd != null && Math.abs(r.daySgd) >= 0.005)
    .sort((a, b) => Math.abs(b.daySgd) - Math.abs(a.daySgd)).slice(0, 4);
  const moveHtml = movers.length
    ? movers.map(r => {
        const up = r.daySgd > 0;
        const amount = _plArrow(r.daySgd) + fmt(r.daySgd, {dp: Math.abs(r.daySgd) >= 1 ? 0 : 2, signed:true});
        return '<div class="dash-li"' + _pxAttr(r.px) + '>' + _monogram(r.sym, r.cls) + '<div class="dash-li-main"><div class="dash-li-t">' + kjrEscape(r.sym) + '</div><div class="dash-li-s">' + kjrEscape(r.name) + '</div></div>'
          + '<div class="dash-li-end"><div class="dash-chg ' + (up ? 'up' : 'down') + ' money-chip">' + amount + '</div><div class="dash-li-s">' + (r.dayPct != null ? (r.dayPct >= 0 ? '+' : '') + r.dayPct.toFixed(2) + '%' : '') + '</div></div></div>';
      }).join('')
    : '<p class="dash-empty-line">' + (rows.length ? 'Refresh prices for today\'s moves' : 'No holdings yet') + '</p>';
  const todayISO = _isoDateSG(new Date());
  const horizonISO = _isoDateSG(new Date(Date.now() + 90 * 86400000));
  const items = _comingUp(todayISO, horizonISO, {
    salary: DB.settings.salary, ageOf: _ageOnYear, cpfAnchor: _cpfAnchorDate(), policies: DB.insurance,
    dividendRows: stockRows, money: n => fmt(n)
  });
  const upcoming = items.length
    ? items.map(it => {
        const d = _parseDateOnlyLocal(it.date);
        const amount = it.amount == null ? '' : '<div class="dash-li-amt money-chip' + (it.kind === 'insurance' ? '' : ' pos') + '">' + (it.kind === 'insurance' ? '' : '+') + fmt(it.amount, {dp:0}) + '</div>';
        return '<div class="dash-li"><div class="dash-date"><b>' + d.getDate() + '</b><span>' + PB_MONTHS[d.getMonth()].toUpperCase() + '</span></div>'
          // a dividend line carries the share count and the per-share amount, so it blurs (the title above it stays readable)
          + '<div class="dash-li-main"><div class="dash-li-t">' + kjrEscape(it.title) + '</div><div class="dash-li-s' + (it.kind === 'dividend' ? ' money-chip' : '') + '">' + kjrEscape(it.line) + '</div></div>' + amount + '</div>';
      }).join('')
    : '<p class="dash-empty-line">Nothing due in the next 90 days</p>';
  return '<section class="card" aria-label="Today and upcoming"><div class="card-head"><h3>Today</h3><span class="hint">Biggest moves in S$</span></div>'
    + '<div class="dash-list">' + moveHtml + '<div class="dash-sect">Coming up</div>' + upcoming + '</div></section>';
}

/* Refresh prices from the dashboard: the existing stock and coin refreshes
   (each reports its own result), then repaint so the cards pick up the quotes.
   One toast, not two, when no backend is set. */
async function refreshDashPrices(){
  const hasStocks = (DB.stocks || []).length || (DB.watchlist || []).length;
  const hasCoins = (DB.crypto || []).length;
  if (!hasStocks && !hasCoins){ showToast('No holdings to refresh'); return; }
  if (!getSyncUrl()){ showToast('Set the Apps Script URL first', 'error'); return; }
  const jobs = [];
  if (hasStocks) jobs.push(refreshStockPrices());
  if (hasCoins) jobs.push(refreshCryptoPrices());
  await Promise.allSettled(jobs);
  renderDashboard();
}

/* Review targets, and the other "set it in Settings" links: open Settings and
   bring the targets card into view (showPage scrolls to the top once the route
   lands, so the scroll waits a moment). */
function reviewTargets(){
  navigate('settings');
  setTimeout(() => {
    const card = document.getElementById('settings-targets');
    if (card && card.scrollIntoView) card.scrollIntoView({ block:'start' });
  }, 80);
}

/* opts.heroOnly redraws the hero card alone (a range tab pressed), leaving the
   rows and saved charts below untouched so their Chart.js canvases do not
   rebuild and animate on every tab. */
function renderDashboard(opts){
  // Never reflow the stack mid-drag (a price refresh or stray event would
  // destroy the lifted card and leave it stuck).
  if (_dashSortable && _dashSortable.isDragging()) return;
  setRenderCcy('dashboard');
  const nwEl = document.getElementById('dash-networth');
  if (!nwEl) return;

  const valuation = _netWorthValueInfo();
  const { stockInfo, cryptoInfo } = valuation;
  const netFull   = valuation.total;
  const cpfVal    = valuation.classes.cpf;
  const netExCpf  = roundMoney(netFull - cpfVal);

  // displayNet respects the CPF toggle (the hero and the Holdings shares).
  // Where it sits does not, it always shows the full CPF-inclusive picture.
  const allocation = _allocationData(valuation.classes, _dashShowCpf);
  const displayNet = allocation.total;

  // Net worth hero: secondary (ex-CPF) only shown when CPF is on. The
  // Include CPF switch beside the label carries the with/without state.
  const headline = valuation.incomplete ? 'Known net worth (incomplete)' : 'Net worth';
  const cpfSwitch = `<button type="button" class="switch" id="hero-cpf-switch" role="switch" aria-checked="${_dashShowCpf}" data-click="toggleDashCpf"><span class="switch-track" aria-hidden="true"></span>Include CPF</button>`;
  const heroSecondary = _dashShowCpf
    ? `<div class="dash-hero-sec"><div style="width:1px;height:48px;background:var(--border);align-self:center;flex-shrink:0"></div>
    <div><div class="dash-hero-label">${valuation.incomplete ? 'Known ex-CPF subtotal' : 'Ex-CPF'}</div><div class="dash-hero-value" style="font-size:28px;color:var(--text2)">${_moneyHtml(fmt(netExCpf, {dp:0}))}</div></div></div>`
    : '';
  const fxExclusionNote = valuation.incomplete
    ? `<div class="dash-hero-label" style="margin-top:4px">Known subtotal excludes ${valuation.missingFxCount} asset${valuation.missingFxCount === 1 ? '' : 's'} with missing FX, refresh FX in Settings</div>`
    : '';
  const estimateCount = stockInfo.estimatedCount + cryptoInfo.estimatedCount;
  const estimateAmount = stockInfo.estimatedAmount + cryptoInfo.estimatedAmount;
  const marketEstimateNote = estimateCount
    ? `<div class="dash-hero-label" style="margin-top:4px">Includes cost-basis estimate for ${estimateCount} stock/crypto position${estimateCount>1?'s':''} without a live price (<span class="money-chip">${fmt(estimateAmount,{dp:0})}</span>)</div>`
    : '';

  // Change under the number, the range tabs and the chart all read one series
  // from DB.snapshots for the chosen range (_heroSeries), in the same full or
  // ex-CPF terms as the headline figure, with today's point taken from that
  // headline figure (_heroWithLive, display only, never stored) so the chart's end,
  // the pill and a scrub to the end all agree with the number above them. An
  // incomplete valuation draws none of them (a known subtotal has no history to
  // compare with), and a range with under 2 points draws no pill at all, never an
  // empty one.
  const whenLabels = { '1M':'past month', '3M':'past 3 months', YTD:'this year', '1Y':'past year', ALL:'all time' };
  const heroRange = _heroRangeGet();
  const todayIso = _isoDateSG(new Date());
  const hero = valuation.incomplete ? null : _heroSeries(_heroWithLive(DB.snapshots, todayIso, _heroLiveValue(valuation, displayNet)), heroRange, _dashShowCpf, todayIso);
  const heroOk = !!hero && hero.state === 'ok';
  const geo = heroOk ? _heroGeometry(hero.points) : null;
  const change = heroOk && hero.changePct != null ? { diff:hero.change, pct:hero.changePct } : null;
  // The headline's roll (Step 8b): from the figure the hero showed until now (_heroShown, kept outside the markup replaced below) to this one. A running roll
  // heading for this very figure goes on in the new markup, anything else cancels it.
  const heroNow = { value:displayNet, ccy:displayCcy() };
  const roll = _heroRollPlan(_heroShown, heroNow, {
    reduced:_reducedMotion(), scrubbing:!!(_heroView && _heroView.idx !== null), visible:_isPageActive('dashboard'),
    running:_heroRoll ? { value:_heroRoll.to, ccy:_heroRoll.ccy } : null
  });
  if (roll.action !== 'keep') _heroRollCancel();
  const valueText = fmt(displayNet, {dp:0});
  const valueHtml = _heroValueHtml(valueText, _moneyHtml(valueText));   // at rest, and what the end of a scrub restores
  const shownFrom = roll.action === 'roll' ? roll.from : (roll.action === 'keep' ? _heroShown.value : null);
  const valueShownHtml = shownFrom === null ? valueHtml : _heroValueHtml(valueText, _moneyHtml(fmt(shownFrom, {dp:0})));
  const pillHtml = change ? _gainPill(change.diff, change.pct) : '';
  const whenText = change ? whenLabels[heroRange] : '';
  // A range short of history keeps an empty row, so the chart does not jump as the tabs change.
  const deltaRow = heroOk
    ? `<div class="dash-hero-delta"><span id="hero-pill">${pillHtml}</span><span class="dash-hero-when" id="hero-when">${whenText}</span></div>`
    : (hero && hero.state === 'sparse' ? '<div class="dash-hero-delta"></div>' : '');
  const heroRanges = hero && (heroOk || hero.state === 'sparse') ? _heroRangesHtml(heroRange) : '';
  const heroChart = hero ? _heroChartHtml(hero, geo, heroRange, whenLabels[heroRange]) : '';

  // Rebuilding the card drops keyboard focus, so put it back on the same control.
  const keepFocus = nwEl.contains(document.activeElement) ? document.activeElement.id : '';
  nwEl.innerHTML = `<div class="dash-hero" id="dash-hero">
    <div class="dash-hero-head">
      <div><div class="dash-hero-label">${headline}${cpfSwitch}</div><div class="dash-hero-value" id="hero-value">${valueShownHtml}</div>${deltaRow}${marketEstimateNote}${fxExclusionNote}</div>
      ${heroSecondary}
    </div>
    ${heroRanges}
    ${heroChart}
  </div>`;
  // Scrub state sits outside the DOM just rebuilt, at rest after every render.
  _heroView = heroOk ? { hero, geo, restValue:valueHtml, restPill:pillHtml, restWhen:whenText, restNum:displayNet, restCcy:heroNow.ccy, idx:null } : null;
  if (roll.action === 'roll') _heroRollStart(roll.from, displayNet, heroNow.ccy);
  else if (roll.action === 'jump') _heroShown = heroNow;
  if (keepFocus){
    const back = document.getElementById(keepFocus);
    if (back) back.focus({ preventScroll:true });
  }
  if (opts && opts.heroOnly){
    if (_dashArrange) _dashDecorate();   // the rebuild removed the Arrange controls
    return;
  }

  // Data integrity / reconciliation — the ok state is a phrase in the status
  // line under the page title, the bad state adds a full bar below the hero
  // (needs room for the issues list).
  const intEl = document.getElementById('dash-integrity');
  const rec = runReconciliation();
  const statusEl = document.getElementById('dash-status');
  if (statusEl){
    statusEl.textContent = _dashStatusLine(rec);
    _syncTopbarContext(); // the top bar shows the same status line
  }
  if (rec.ok){
    if (intEl) intEl.innerHTML = '';
  } else {
    if (intEl) intEl.innerHTML = `<div class="integrity-bar bad">
      <div class="integrity-title">${WARN_ICON} ${rec.issues.length} thing${rec.issues.length > 1 ? 's' : ''} to check</div>
      <ul class="integrity-list">${rec.issues.map(i =>
        `<li class="${i.level}">${_chipAmounts(kjrEscape(i.msg))}${i.fixFn
          ? ` <button class="btn btn-sm btn-danger" style="margin-left:8px;padding:1px 8px;font-size:12px" data-click="callFixFn" data-a0="${kjrEscape(i.fixFn)}">Remove orphaned</button>`
          : ''}</li>`
      ).join('')}</ul>
    </div>`;
  }

  // Overview row: Where it sits (one split bar, one row per class, one
  // insight, always CPF-inclusive) beside Health (emergency fund, savings
  // rate, FIRE progress).
  const overviewEl = document.getElementById('dash-overview');
  if (overviewEl) overviewEl.innerHTML = '<div class="dash-row">' + _dashWhereItSits(valuation) + _dashHealth(valuation) + '</div>';

  // CPF breakdown
  const cpfEl = document.getElementById('dash-cpf');
  if (cpfEl){
    const bal = cpfEffectiveBalances();
    const cpfTotal = bal.OA + bal.SA + bal.MA + bal.RA;
    if (_dashShowCpf && cpfTotal > 0){
      cpfEl.innerHTML = `<div class="card" style="margin-top:16px"><div class="card-head"><h3>CPF breakdown</h3></div><div class="card-body">` +
        renderSummary([
          { label:'OA', value: fmt(bal.OA, {dp:0}), accent:'accent' },
          { label:'SA', value: fmt(bal.SA, {dp:0}) },
          { label:'MA', value: fmt(bal.MA, {dp:0}) },
          { label:'RA', value: fmt(bal.RA, {dp:0}) }
        ]) + `</div></div>`;
    } else {
      cpfEl.innerHTML = '';
    }
  }

  // Activity row: Holdings (top eight by value) beside Today (biggest moves,
  // then Coming up).
  const activityEl = document.getElementById('dash-activity');
  if (activityEl){
    const stockRows = buildStockChartRows();
    const holdingRows = _dashHoldingRows(stockRows);
    // First load (a price fetch in flight, no holding priced yet): the Holdings card draws skeleton placeholders until the quotes or an error arrive.
    const holdingsLoading = _pricesLoading(holdingRows.map(r => r.px), true, true);
    activityEl.innerHTML = '<div class="dash-row">' + _dashHoldings(holdingRows, displayNet, holdingsLoading) + _dashToday(holdingRows, stockRows) + '</div>';
  }

  // A price refresh repaints the rows but not the saved charts (they would rebuild and re-animate every minute), then flashes the rows whose price moved.
  if (opts && opts.keepCharts){
    if (_dashArrange) _dashDecorate();   // the rebuild removed the Arrange controls
    _pxFlashPaint();
    return;
  }

  // Saved charts only when the tab is visible (Chart.js needs a sized canvas).
  // The Chart Builder lives on Explore, so the dashboard seeds the three
  // default charts itself (idempotent) and draws only the ones switched on.
  const visible = document.getElementById('page-dashboard').classList.contains('active');
  if (visible && typeof Chart !== 'undefined'){
    pbSeedDefaults();
    _pbRenderDashCharts();   // also calls _applyDashLayout
  } else {
    _applyDashLayout();
  }
  // Show Arrange button once content is present.
  const arrangeBtn = document.getElementById('dash-arrange-btn');
  if (arrangeBtn) arrangeBtn.style.display = '';
  _pxFlashPaint();   // Step 8b: a refresh that moved prices flashes the Holdings and Today rows it just rebuilt
}

const INFO_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
/* Info tip: an (i) button whose popover shows on hover, keyboard focus or a
   tap (toggleInfoTip), for secondary detail such as builder captions and
   method footnotes that would otherwise sit as small print. id must be
   unique on the page; contentHtml must already be escaped. */
function _infoTip(id, label, contentHtml){
  return `<span class="info-tip"><button type="button" class="info-tip-btn" data-click="toggleInfoTip" aria-label="${kjrEscape(label)}" aria-describedby="${id}">${INFO_ICON}</button><span class="info-pop" role="tooltip" id="${id}">${contentHtml}</span></span>`;
}

function renderSummary(items){
  return `<div class="h-summary">${
    items.map(it => `
      <div class="h-summary-item ${it.accent || ''}">
        <div class="h-summary-label">${kjrEscape(it.label)}</div>
        ${it.value ? `<div class="h-summary-value${it.pct ? ' pct' : ''}">${_moneyHtml(it.value)}</div>` : ''}
        ${it.sub ? `<div class="h-summary-sub">${it.sub}</div>` : ''}
      </div>`).join('')
  }</div>`;
}

/* ═══════════════════════════════════════════════════════════════════════
   HOLDING SIDE PANEL (Step 8a)
   A holding row opens a 400px panel from the right (full width on a phone): the price and the day move, a
   3 month price chart, the position's figures and its trades, with Record trade and Edit holding at the foot.
   It reads the same rows the Stocks and Crypto tabs read (buildStockChartRows, _cryptoRow), so it can never
   disagree with them. Presentation only, no money maths: every figure is a row field or goes through the
   app's own formatters. Per-share figures (price, average cost, a trade) are stated in the holding's own
   currency and position totals (value, unrealised, dividends) in S$, so the panel reads the same whichever
   page opened it. The model is plain text, the markup builders escape it, and amounts sit in .money-chip so
   Hide amounts blurs them. The overlay is the dialog (role, aria-modal, label), openModalFocus owns the focus
   trap, Escape and the return of focus, and the overlay's own backdrop is the scrim (BACKDROP_CLOSE_FNS).
   ═══════════════════════════════════════════════════════════════════════ */
const HP_HISTORY_RANGE = 'THREE_MONTHS';   // a PB_PERIODS key. fetchStockHistory reads it as '3mo', and its memory cache is keyed by the same key
const HP_TRADES_SHOWN = 10;                // trades listed before Show all
const HP_ACTIONS = ['record', 'edit', 'retry', 'trades'];
let _hp = null;        // the open panel: { table, id, ysym, ccy, showAll, hist, html }
let _hpHistSeq = 0;    // numbers each history request, so a late answer for a closed or reopened panel is dropped

/* An amount as plain text in a stated currency, never converted (fmt prints a figure as given when it is handed a currency). */
function _hpMoney(n, ccy, opts){
  return _finiteNum(n) ? fmt(n, Object.assign({ currency: String(ccy || 'SGD').toUpperCase() }, opts || {})) : LIST_DASH;
}

/* Decimals for a per-share figure: two from 1 up, and below 1 as many as the value needs (S$0.215), to six. */
function _hpDp(n){
  const v = Math.abs(Number(n));
  if (!isFinite(v) || v >= 1) return 2;
  for (let dp = 2; dp < 6; dp++){
    if (Math.abs(v * Math.pow(10, dp) - Math.round(v * Math.pow(10, dp))) < 1e-7) return dp;
  }
  return 6;
}

/* A quantity of shares or coins with up to maxDp decimals and no trailing zeros. */
function _hpQty(n, maxDp){
  const v = Number(n);
  return isFinite(v) ? v.toLocaleString('en-SG', { maximumFractionDigits: maxDp }) : LIST_DASH;
}

/* A holding's share of net worth as a percentage: its S$ value over the figure the dashboard hero shows. Null when either is missing or the net worth is not positive. */
function _hpShare(mv, displayNet){
  return (_finiteNum(mv) && _finiteNum(displayNet) && displayNet > 0) ? mv / displayNet * 100 : null;
}
function _hpShareText(pct){
  if (!_finiteNum(pct)) return LIST_DASH;
  return (pct > 0 && pct < 0.05) ? '<0.1%' : pct.toFixed(1) + '%';
}

/* The net worth the dashboard hero shows (the Include CPF switch respected), and whether it is a known subtotal. */
function _hpNetWorth(){
  const valuation = _netWorthValueInfo();
  return { displayNet: _allocationData(valuation.classes, _dashShowCpf).total, incomplete: !!valuation.incomplete };
}

/* The day move under the price: a signed percentage (the pill carries an arrow), and the S$ move of the position when known. Null with no percentage. */
function _hpDay(pct, sgd, when){
  if (!_finiteNum(pct)) return null;
  const dir = pct > 0 ? 'up' : (pct < 0 ? 'down' : 'flat');
  const sgdText = (_finiteNum(sgd) && Math.abs(sgd) >= 0.005) ? _hpMoney(sgd, 'SGD', { dp: Math.abs(sgd) >= 1 ? 0 : 2, signed:true }) : '';
  return { dir, pctText: fmtPct(pct), when, sgdText };
}

/* A stock's trades, newest first. Same date: the one entered later comes first. A trade with no date sorts last. Each is plain text in the stock's currency. */
function _hpTrades(stockId, ccy){
  const rows = (DB.stockTxns || []).filter(t => t && t.stockId === stockId).map((t, i) => ({ t, i }));
  rows.sort((a, b) => {
    const da = String(a.t.date || ''), db = String(b.t.date || '');
    return da === db ? b.i - a.i : (da < db ? 1 : -1);
  });
  return { total: rows.length, rows: rows.map(x => {
    const t = x.t, sell = t.side === 'sell';
    const qty = Math.abs(Number(t.shares) || 0), price = Number(t.price) || 0, fees = Number(t.fees) || 0;
    const gross = qty * price;
    return { id:String(t.id || ''), sell, sideText: sell ? 'Sold' : 'Bought', dateText: t.date ? fmtDateSG(t.date) : '',
      qtyText: _hpQty(qty, 4), priceText: _hpMoney(price, ccy, { dp:_hpDp(price) }),
      valueText: _hpMoney(sell ? gross - fees : gross + fees, ccy),
      feesText: fees ? _hpMoney(fees, ccy) : '' };
  }) };
}

/* The panel model of one stock, from its buildStockChartRows row. Null when the stock is not there (deleted). */
function _hpStockModel(id, ctx){
  const r = buildStockChartRows().find(x => x.s && x.s.id === id);
  if (!r) return null;
  const s = r.s;
  const sym = String(s.symbol || '?');
  const px = (r.px && r.px.price != null && isFinite(Number(r.px.price))) ? r.px : null;
  const name = (r.px && r.px.shortName) ? String(r.px.shortName) : '';
  const sub = name ? [name, s.market].filter(Boolean).join(' · ') : [s.market, s.sector].filter(Boolean).join(' · ');
  const nativeCcy = String(r.priceCcy || r.ccy || 'SGD').toUpperCase();
  const price = { has:!!px, nativeText:'', sgdText:'', fxMissing:false, staleText: (px && r.stale && px.fetchedAt) ? 'Last updated ' + relTime(px.fetchedAt) : '' };
  if (px){
    price.nativeText = _hpMoney(Number(px.price), nativeCcy, { dp:_hpDp(px.price) });
    if (nativeCcy !== 'SGD'){
      if (_finiteNum(r.priceSgd)) price.sgdText = _hpMoney(r.priceSgd, 'SGD', { dp:_hpDp(r.priceSgd) });
      else price.fxMissing = true;
    }
  }
  const move = _stockDayMove(r);
  const shares = Number(r.shares) || 0;
  const mvKnown = _finiteNum(r.mv), plKnown = _finiteNum(r.pl);
  const priceNote = px ? 'FX rate missing' : 'No price yet';
  const stats = [
    { key:'holding', label:'Holding', text: _hpQty(shares, 4) + (shares === 1 ? ' share' : ' shares'), chip:true },
    { key:'avgCost', label:'Average cost', text: _finiteNum(r.avgCost) ? _hpMoney(r.avgCost, r.ccy, { dp:_hpDp(r.avgCost) }) : LIST_DASH, chip:true },
    { key:'value', label:'Market value', text: mvKnown ? _hpMoney(r.mv, 'SGD', { dp:0 }) : LIST_DASH, chip:true, note: mvKnown ? '' : priceNote },
    { key:'unrealised', label:'Unrealised', ret: _returnCell(r.pl, r.plPct, plKnown ? _hpMoney(r.pl, 'SGD', { dp:0, signed:true }) : ''),
      note: plKnown ? '' : (r.cost == null ? 'FX rate missing' : (mvKnown ? '' : priceNote)) }
  ];
  if ((Number(s.divPerShare) || 0) > 0 && shares > 0){
    const known = _finiteNum(r.divAnnualSgd);
    stats.push({ key:'dividends', label:'Dividends a year', text: known ? _hpMoney(r.divAnnualSgd, 'SGD', { dp:0 }) : LIST_DASH, chip:true, note: known ? '' : 'FX rate missing' });
  }
  const share = _hpShare(r.mv, ctx && ctx.displayNet);
  stats.push({ key:'share', label:'Share of net worth', text:_hpShareText(share), note: (share != null && ctx && ctx.incomplete) ? 'of the known total' : '' });
  return { table:'stocks', id:s.id, cls:'stocks', sym, sub, ysym:r.ysym, px:r.ysym, ccy:nativeCcy, price, day:_hpDay(move.pct, move.sgd, 'today'),
    stats, trades:_hpTrades(s.id, r.ccy), canTrade:true };
}

/* The panel model of one coin, from its _cryptoRow. Prices come from CoinGecko in S$ and US$, so a USD coin shows US$ first and S$ after. */
function _hpCryptoModel(id, ctx){
  const c = (DB.crypto || []).find(x => x && x.id === id);
  if (!c) return null;
  const r = _cryptoRow(c);
  const sym = String(c.symbol || '?');
  const ccy = String(r.ccy || 'USD').toUpperCase();
  const px = (r.px && r.px.sgd != null && isFinite(Number(r.px.sgd))) ? r.px : null;
  const price = { has:!!px, nativeText:'', sgdText:'', fxMissing:false, staleText: (px && r.stale && px.fetchedAt) ? 'Last updated ' + relTime(px.fetchedAt) : '' };
  if (px){
    const usd = (px.usd != null && isFinite(Number(px.usd))) ? Number(px.usd) : null;
    if (ccy === 'USD' && usd != null){
      price.nativeText = _hpMoney(usd, 'USD', { dp:_hpDp(usd) });
      price.sgdText = _hpMoney(Number(px.sgd), 'SGD', { dp:_hpDp(px.sgd) });
    } else {
      price.nativeText = _hpMoney(Number(px.sgd), 'SGD', { dp:_hpDp(px.sgd) });
    }
  }
  const pct = (r.px && r.px.change24h != null && isFinite(Number(r.px.change24h))) ? Number(r.px.change24h) : null;
  const mvKnown = _finiteNum(r.mv), plKnown = _finiteNum(r.pl);
  const stats = [
    { key:'holding', label:'Holding', text: _hpQty(c.amount, 8) + ' ' + sym, chip:true },
    { key:'avgCost', label:'Average cost', text: Number(c.avgCost) > 0 ? _hpMoney(Number(c.avgCost), ccy, { dp:_hpDp(c.avgCost) }) : LIST_DASH, chip:true },
    { key:'value', label:'Market value', text: mvKnown ? _hpMoney(r.mv, 'SGD', { dp:0 }) : LIST_DASH, chip:true, note: mvKnown ? '' : 'No price yet' },
    { key:'unrealised', label:'Unrealised', ret: _returnCell(r.pl, r.plPct, plKnown ? _hpMoney(r.pl, 'SGD', { dp:0, signed:true }) : ''),
      note: plKnown ? '' : (r.cost == null ? 'FX rate missing' : (mvKnown ? '' : 'No price yet')) }
  ];
  const share = _hpShare(r.mv, ctx && ctx.displayNet);
  stats.push({ key:'share', label:'Share of net worth', text:_hpShareText(share), note: (share != null && ctx && ctx.incomplete) ? 'of the known total' : '' });
  return { table:'crypto', id:c.id, cls:'crypto', sym, sub:'Crypto', ysym:'', px:r.cid, ccy, price, day:_hpDay(pct, (mvKnown && pct != null) ? _dayMoveSgd(r.mv, pct) : null, 'past 24 hours'),
    stats, trades:{ total:0, rows:[] }, canTrade:false };
}

/* The model behind the panel, or null for anything that is not a stock or a coin on the books. ctx is _hpNetWorth(). */
function _holdingPanelModel(table, id, ctx){
  if (!kjrSafeId(id)) return null;
  if (table === 'stocks') return _hpStockModel(id, ctx || {});
  if (table === 'crypto') return _hpCryptoModel(id, ctx || {});
  return null;
}

/* Price history points ({t, c} from the Apps Script) as a series the hero chart helpers take: one point per Singapore day (a later point of the day wins),
   oldest first, only real positive prices. */
function _hpSeries(points){
  const byDate = new Map();
  (Array.isArray(points) ? points : []).forEach(p => {
    if (!p || p.t == null || p.c == null) return;
    const t = Number(p.t), c = Number(p.c);
    if (!isFinite(t) || !isFinite(c) || !(c > 0)) return;
    const when = new Date(t);
    if (isNaN(when.getTime())) return;
    byDate.set(_isoDateSG(when), c);
  });
  return Array.from(byDate.keys()).sort().map(date => ({ date, value:byDate.get(date) }));
}

function _hpCcySym(ccy){
  const c = String(ccy || 'SGD').toUpperCase();
  return c === 'USD' ? 'US$' : (c === 'SGD' ? 'S$' : c + ' ');
}

/* Decimals the gridline labels need so each one reads exactly (S$3.2, S$3.3), from none up to four. */
function _hpAxisDp(grid){
  let dp = 0;
  grid.forEach(t => {
    let d = 0;
    while (d < 4 && Math.abs(t.value * Math.pow(10, d) - Math.round(t.value * Math.pow(10, d))) > 1e-6) d++;
    if (d > dp) dp = d;
  });
  return dp;
}
/* The power of ten to scale a price series by before _heroGeometry. The hero pads its value range to at least 1 (a dollar), which suits net worth and would
   flatten a stock under about 10 into the middle third of the plot. Scaling the level up to 100 or more keeps that floor under 1% of the level, and the
   gridline values are scaled back for their labels. 1 for a level of 100 or more, and for anything that is not a positive number. */
function _hpScale(points){
  const top = Math.max.apply(null, points.map(p => Math.abs(p.value)));
  if (!(top > 0) || !isFinite(top) || top >= 100) return 1;
  return Math.pow(10, Math.ceil(Math.log10(100 / top)));
}
/* A gridline label. From 1,000 up it is the hero's compact form (US$1.2k), below that a price with the decimals the chart needs. */
function _hpAxisLabel(v, sym, dp){
  if (Math.abs(v) >= 1000) return _heroAxisLabel(v, sym);
  return (v < 0 ? '-' : '') + sym + Math.abs(v).toFixed(dp);
}

/* One markup builder per block. Every text goes through kjrEscape, and a plain amount through _moneyHtml for its dimmed currency prefix. */
function _hpAmountHtml(text){ return _moneyHtml(kjrEscape(text)); }

function _hpHeadHtml(m){
  return '<div class="hp-head">' + _monogram(m.sym, m.cls)
    + '<div class="hp-id"><h2 class="hp-title" id="hp-title">' + kjrEscape(m.sym) + '</h2>'
    + (m.sub ? '<p class="hp-sub" title="' + kjrEscape(m.sub) + '">' + kjrEscape(m.sub) + '</p>' : '') + '</div>'
    + '<button type="button" class="icon-btn hp-close" id="hp-close" data-click="closeHoldingPanel" aria-label="Close holding details">'
    + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>';
}

function _hpPriceHtml(m){
  const p = m.price;
  const top = p.has
    ? '<span class="hp-px-v">' + _hpAmountHtml(p.nativeText) + '</span>'
      + (p.sgdText ? '<span class="hp-px-s">' + kjrEscape(p.sgdText) + '</span>' : '')
      + (p.fxMissing ? '<span class="hp-px-s">S$ value needs an FX rate</span>' : '')
    : '<span class="hp-px-v">' + LIST_DASH + '</span><span class="hp-px-s">No price yet, refresh prices</span>';
  let day = '';
  if (m.day){
    day = '<span class="dash-pill ' + m.day.dir + '">' + kjrEscape(m.day.pctText) + '</span><span class="hp-when">' + kjrEscape(m.day.when)
      + (m.day.sgdText ? ' · <span class="money-chip">' + kjrEscape(m.day.sgdText) + '</span> on this holding' : '') + '</span>';
  } else if (p.has){
    day = '<span class="hp-when">No day change yet</span>';
  }
  if (p.staleText) day += '<span class="hp-when">' + kjrEscape(p.staleText) + '</span>';
  return '<section class="hp-price" aria-label="Price"' + _pxAttr(m.px) + '><div class="hp-px">' + top + '</div>' + (day ? '<div class="hp-day">' + day + '</div>' : '') + '</section>';
}

/* The 3 month chart, built on the hero chart's geometry and CSS so the two charts look the same. The line takes the gain or loss colour from the period's result. */
function _hpSeriesHtml(hist){
  const points = hist.series;
  const k = _hpScale(points);
  const geo = _heroGeometry(k === 1 ? points : points.map(p => ({ date:p.date, value:p.value * k })));
  const last = points.length - 1;
  const change = points[last].value - points[0].value;
  const pct = points[0].value !== 0 ? change / Math.abs(points[0].value) * 100 : null;
  const sym = _hpCcySym(hist.ccy);
  const lines = geo.grid.map(t => ({ value:+(t.value / k).toPrecision(12), y:t.y }));   // the gridlines back in the price's own units
  const dp = _hpAxisDp(lines);
  const pos = v => (v * 100).toFixed(3) + '%';
  let line = '';
  points.forEach((p, i) => { line += (i ? 'L' : 'M') + (geo.xs[i] * 1000).toFixed(1) + ' ' + (geo.ys[i] * 300).toFixed(1); });
  const grid = lines.map(t => '<i style="top:' + pos(t.y) + '"><b>' + kjrEscape(_hpAxisLabel(t.value, sym, dp)) + '</b></i>').join('');
  const ticks = geo.dates.map(t => '<span style="left:' + pos(t.x) + '">' + kjrEscape(_pbHumanDate(t.iso, geo.style)) + '</span>').join('');
  const trend = pct == null ? '' : (change === 0 ? ', level' : ', ' + (change > 0 ? 'up ' : 'down ') + Math.abs(pct).toFixed(1) + '%');
  const dir = change > 0 ? 'up' : (change < 0 ? 'down' : '');
  return '<div class="hero-chart hp-chart ' + (change >= 0 ? 'up' : 'down') + '" role="img" aria-label="' + kjrEscape('Price over the past 3 months' + trend) + '">'
    + '<div class="hero-grid" aria-hidden="true">' + grid + '</div>'
    + '<div class="hero-plot"><svg viewBox="0 0 1000 300" preserveAspectRatio="none" aria-hidden="true" focusable="false">'
    + '<defs><linearGradient id="hp-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>'
    + '<path d="' + line + 'L1000 300L0 300Z" fill="url(#hp-fill)"/>'
    + '<path d="' + line + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>'
    + '</svg><i class="hero-dot end" style="left:' + pos(geo.xs[last]) + ';top:' + pos(geo.ys[last]) + '"></i></div>'
    + '<div class="hero-ticks' + (geo.style === 'month' ? ' month' : '') + '" aria-hidden="true">' + ticks + '</div></div>'
    + '<p class="hp-caption"><span>3 months</span><span class="hp-res' + (dir ? ' ' + dir : '') + '">' + kjrEscape(pct == null ? '' : fmtPct(pct)) + '</span></p>';
}

/* The chart block for the history state: ok (a chart), loading, nosync, sparse, error (with Retry), or coin (no history for coins yet). */
function _hpChartHtml(m, hist){
  const note = (text, extra) => '<div class="hp-empty"><span class="hp-empty-icon" aria-hidden="true">' + _emptyIcon('stocks') + '</span><p>' + kjrEscape(text) + '</p>' + (extra || '') + '</div>';
  if (m.table === 'crypto') return note('Price history is not available for coins yet.');
  const state = hist && hist.state;
  if (state === 'ok') return _hpSeriesHtml(hist);
  if (state === 'loading') return '<div class="hp-empty hp-loading" aria-live="polite"><p>Loading price history…</p></div>';
  if (state === 'nosync') return note('Price history needs your sync connection.');
  if (state === 'sparse') return note('Not enough price history yet.');
  return note('Price history is unavailable right now.', '<button type="button" class="btn btn-sm" id="hp-retry" data-click="holdingPanelAction" data-a0="retry">Retry</button>');
}

function _hpStatHtml(st){
  let value;
  if (st.ret){
    value = '<span class="hp-ret' + (st.ret.dir ? ' ' + st.ret.dir : '') + '"><span class="hp-ret-pct">' + kjrEscape(st.ret.pct) + '</span>'
      + (st.ret.amount ? '<span class="hp-ret-amt money-chip">' + _hpAmountHtml(st.ret.amount) + '</span>' : '') + '</span>';
  } else {
    value = st.chip ? '<span class="money-chip">' + _hpAmountHtml(st.text) + '</span>' : _hpAmountHtml(st.text);
  }
  return '<div class="hp-stat"><dt>' + kjrEscape(st.label) + '</dt><dd>' + value + (st.note ? '<span class="hp-stat-note">' + kjrEscape(st.note) + '</span>' : '') + '</dd></div>';
}

function _hpTradeHtml(t){
  // The fee is an amount, so it sits in a .money-chip (Hide amounts blurs it), the date and the words stay readable.
  const sub = kjrEscape(t.dateText) + (t.feesText ? (t.dateText ? ' · ' : '') + 'fees <span class="money-chip">' + kjrEscape(t.feesText) + '</span>' : '');
  return '<li class="hp-trade"><div class="hp-trade-t"><span class="hp-side">' + kjrEscape(t.sideText) + '</span> <span class="money-chip">' + kjrEscape(t.qtyText + ' @ ' + t.priceText) + '</span></div>'
    + '<div class="hp-trade-s">' + sub + '</div>'
    + '<div class="hp-trade-v money-chip">' + _hpAmountHtml(t.valueText) + '</div></li>';
}

function _hpTradesHtml(m, showAll){
  const t = m.trades;
  const more = t.total > HP_TRADES_SHOWN
    ? '<button type="button" class="dash-link" id="hp-trades-toggle" data-click="holdingPanelAction" data-a0="trades" aria-expanded="' + (showAll ? 'true' : 'false') + '">'
      + (showAll ? 'Show fewer' : 'Show all ' + t.total) + '</button>'
    : '';
  const head = '<div class="hp-sect"><h3 class="hp-h" id="hp-trades-h">Trades</h3>' + more + '</div>';
  if (!t.total) return '<section aria-labelledby="hp-trades-h">' + head + '<p class="hp-none">No trades recorded yet.</p></section>';
  return '<section aria-labelledby="hp-trades-h">' + head + '<ol class="hp-trades">' + (showAll ? t.rows : t.rows.slice(0, HP_TRADES_SHOWN)).map(_hpTradeHtml).join('') + '</ol></section>';
}

function _hpFootHtml(m){
  return '<div class="hp-foot">'
    + (m.canTrade ? '<button type="button" class="btn btn-primary" id="hp-record" data-click="holdingPanelAction" data-a0="record">Record trade</button>' : '')
    + '<button type="button" class="btn" id="hp-edit" data-click="holdingPanelAction" data-a0="edit">Edit holding</button></div>';
}

/* The whole panel. view is the open panel's state: showAll (every trade) and hist (the chart's history state). */
function _holdingPanelHtml(m, view){
  view = view || {};
  return _hpHeadHtml(m)
    + '<div class="hp-body" id="hp-body">' + _hpPriceHtml(m)
    + '<section class="hp-chartwrap" aria-label="Price history, 3 months">' + _hpChartHtml(m, view.hist) + '</section>'
    + '<dl class="hp-stats">' + m.stats.map(_hpStatHtml).join('') + '</dl>'
    + (m.table === 'stocks' ? _hpTradesHtml(m, !!view.showAll) : '') + '</div>'
    + _hpFootHtml(m);
}

/* Paints the panel. A repaint that would change nothing is skipped, so a price refresh that moved nothing does not disturb focus or the chart. Scroll and focus
   survive a real repaint (every control has an id), and a control that is gone (Retry) hands focus to the dialog itself, so Escape and Tab keep working. */
function _hpRender(m){
  const st = _hp, host = document.getElementById('hp-panel');
  if (!st || !host) return false;
  const html = _holdingPanelHtml(m, st);
  if (html === st.html) return false;
  const repaint = !!st.html;
  const body = host.querySelector('.hp-body');
  const top = (repaint && body) ? body.scrollTop : 0;
  const focusId = (repaint && host.contains(document.activeElement)) ? document.activeElement.id : '';
  host.innerHTML = html;
  st.html = html;
  const next = host.querySelector('.hp-body');
  if (next && top) next.scrollTop = top;
  if (focusId){
    const back = document.getElementById(focusId);
    _modalFocusElement(back && host.contains(back) ? back : document.getElementById('holding-panel'));
  }
  _pxFlashPaint(host);   // Step 8b: a refresh that moved this holding's price flashes the price block
  return true;
}

/* Starts the 3 month history for the open stock. No sync connection is its own state (the call needs one), and an answer that arrives after the panel was closed or reopened is dropped. */
function _hpStartHistory(){
  const st = _hp;
  if (!st || st.table !== 'stocks') return;
  if (!st.ysym){ st.hist = { state:'error', token:0 }; return; }
  if (!getSyncUrl()){ st.hist = { state:'nosync', token:0 }; return; }
  const token = ++_hpHistSeq;
  const ysym = st.ysym, ccy = st.ccy;
  st.hist = { state:'loading', token };
  const settle = hist => {
    if (!_hp || _hp.hist.token !== token) return;
    _hp.hist = Object.assign({ token }, hist);
    refreshHoldingPanel();
  };
  fetchStockHistory([ysym], HP_HISTORY_RANGE).then(out => {
    const h = out && out[ysym];
    if (!h) return settle({ state:'error' });
    const series = _hpSeries(h.points);
    settle(series.length < 2 ? { state:'sparse' } : { state:'ok', ccy: h.ccy || ccy, series });
  }).catch(() => settle({ state:'error' }));
}

/* Opens the panel for a stock or a coin. False when the holding is not on the books (it says so) or the markup is missing. */
function openHoldingPanel(table, id, opener){
  const overlay = document.getElementById('holding-panel');
  if (!overlay || (table !== 'stocks' && table !== 'crypto') || !kjrSafeId(id)) return false;
  const model = _holdingPanelModel(table, id, _hpNetWorth());
  if (!model){
    showToast('That holding no longer exists, it may have been deleted elsewhere', 'error');
    return false;
  }
  closeShellMenus(false);
  _hp = { table, id, ysym:model.ysym || '', ccy:model.ccy || '', showAll:false, hist:{ state: table === 'crypto' ? 'coin' : 'idle', token:0 }, html:'' };
  if (table === 'stocks') _hpStartHistory();
  _hpRender(model);
  overlay.classList.add('open', 'hp-in');
  openModalFocus(overlay, closeHoldingPanel, opener);
  return true;
}

/* Focus after the panel closes. closeModalFocus returns it to the opener when the opener is still on the page. When a repaint replaced it (a row of the
   dashboard or a table), the same holding's control is found again. A focus that already sits outside the panel (the palette's opener) is left alone. */
function _hpRestoreFocus(st, overlay){
  const active = document.activeElement;
  if (active && active !== document.body && !overlay.contains(active)) return false;
  const found = Array.from(document.querySelectorAll('[data-click="openHolding"][data-a0="' + st.table + '"][data-a1="' + st.id + '"]')).find(_modalFocusVisible);
  if (!found){
    // The holding is gone (deleted elsewhere), so there is nothing to return to. A control inside the closing overlay must not keep focus, it is about to be hidden.
    if (active && active !== document.body && typeof active.blur === 'function') active.blur();
    return false;
  }
  _modalFocusElement(found);
  return true;
}

function closeHoldingPanel(){
  const overlay = document.getElementById('holding-panel');
  const st = _hp;
  _hp = null;
  _hpHistSeq++;   // a history answer still on its way is dropped
  if (!overlay || !overlay.classList.contains('open')) return false;
  overlay.classList.remove('open', 'hp-in');
  closeModalFocus(overlay);
  if (st) _hpRestoreFocus(st, overlay);
  return true;
}

/* Repaints the open panel in place from the current data (renderAll and the price refreshes call it). The holding gone from the books closes it, saying so.
   Safe to call at any time and never throws into a render. */
function refreshHoldingPanel(){
  const st = _hp;
  if (!st) return false;
  try {
    const model = _holdingPanelModel(st.table, st.id, _hpNetWorth());
    if (!model){
      closeHoldingPanel();
      showToast('This holding was removed, so its panel was closed');
      return false;
    }
    _hpRender(model);
    return true;
  } catch (err){
    console.error('[holding panel] refresh failed', err);
    return false;
  }
}

/* The panel's four controls. Record trade and Edit holding close the panel first (focus goes back to the opener), then open the entity modal, so closing
   the modal returns focus to the same place. Record trade preselects the stock, and refuses to open a form for a stock that has just gone. */
function holdingPanelAction(name){
  const st = _hp;
  if (!st || HP_ACTIONS.indexOf(name) === -1) return false;
  if (name === 'trades'){
    st.showAll = !st.showAll;
    refreshHoldingPanel();
    return true;
  }
  if (name === 'retry'){
    if (st.table !== 'stocks') return false;
    _hpStartHistory();
    refreshHoldingPanel();
    return true;
  }
  const table = st.table, id = st.id;
  if (name === 'record'){
    if (table !== 'stocks') return false;
    closeHoldingPanel();
    if (!(DB.stocks || []).some(s => s.id === id)){
      showToast('That stock no longer exists, it may have been deleted elsewhere', 'error');
      return false;
    }
    openEntityModal('stockTxns', undefined, { stockId:id });
    return true;
  }
  closeHoldingPanel();
  openEntityModal(table, id);
  return true;
}

/* ═══════════════════════════════════════════════════════════════════════
   COMMAND PALETTE (Step 8a)
   Cmd+K or Ctrl+K, the Search or jump to field in the top bar, or the phone's search button opens a centred dialog: a text field and a listbox of
   results under three small labels, Pages (every live tab), Holdings (stocks and coins, which open the side panel) and Actions (the + Add flows, Refresh
   prices, Hide amounts, the theme and Include CPF). The matching is pure (_paletteResults over _paletteModel). The combobox keeps focus in the field and
   points at the active option with aria-activedescendant, Arrow keys wrap, Enter runs, Escape closes (openModalFocus returns focus to the opener).
   ═══════════════════════════════════════════════════════════════════════ */
const PALETTE_CAP = 8;   // results per group for a typed query. An empty query lists every page and action, they are menus, not search results
const PALETTE_GROUPS = [['pages', 'Pages'], ['holdings', 'Holdings'], ['actions', 'Actions']];
const CP_PLUS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M12 5v14M5 12h14"/></svg>';
const CP_REFRESH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/></svg>';
let _cp = null;   // the open palette: { query, active, items, model }

/* True on a Mac, an iPhone or an iPad, where the shortcut is written Cmd K. */
function _isApplePlatform(nav){
  const n = nav || (typeof navigator !== 'undefined' ? navigator : null);
  if (!n) return false;
  const platform = String((n.userAgentData && n.userAgentData.platform) || n.platform || n.userAgent || '');
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}
function _paletteHint(nav){ return _isApplePlatform(nav) ? '⌘K' : 'Ctrl K'; }
function _syncPaletteHint(){
  const hint = _paletteHint();
  const kbd = document.getElementById('cp-kbd');
  if (kbd) kbd.textContent = hint;
  // The tooltip names the shortcut too, it is the only label the icon-only trigger (769px to 940px) and the phone icon show.
  ['cp-trigger', 'cp-trigger-m'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.title = 'Search or jump to (' + hint + ')';
  });
}

/* What the palette searches, from the live data: every live page in the sidebar's labels, every stock and coin (a parked Stocks or Crypto page takes its
   holdings with it), and the actions. The labels follow the state, so the toggles name what they will do. */
function _paletteModel(){
  const pages = TABS.filter(t => !PHASE_2_TABS.has(t.key)).map(t => {
    const group = NAV_GROUPS.find(g => g.tabs.indexOf(t.key) !== -1);
    return { key:t.key, label:t.label, sub: group ? group.label : '' };
  });
  const holdings = [];
  if (!PHASE_2_TABS.has('stocks')){
    (DB.stocks || []).forEach(s => {
      if (!s || !kjrSafeId(s.id)) return;
      const px = DB._priceCache ? DB._priceCache[yahooSymbol(s)] : null;
      const name = (px && px.shortName) ? String(px.shortName) : '';
      const market = String(s.market || ''), sector = String(s.sector || '');
      holdings.push({ table:'stocks', id:s.id, cls:'stocks', sym:String(s.symbol || '?'), name, sector,
        sub: name ? [name, market].filter(Boolean).join(' · ') : [market, sector].filter(Boolean).join(' · ') });
    });
  }
  if (!PHASE_2_TABS.has('crypto')){
    (DB.crypto || []).forEach(c => {
      if (!c || !kjrSafeId(c.id)) return;
      const slug = String(coinIdFor(c.coingeckoId || c.symbol) || '').replace(/-/g, ' ').trim();
      const name = slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : '';
      holdings.push({ table:'crypto', id:c.id, cls:'crypto', sym:String(c.symbol || '?'), name, sector:'Crypto', sub: name ? name + ' · Crypto' : 'Crypto' });
    });
  }
  const actions = _addMenuModel().map(it => ({ id:'add:' + it.table, op:'add', arg:it.table, label:it.label, sub: it.disabled ? 'Add a stock first' : '', disabled:!!it.disabled }));
  actions.push({ id:'refresh', op:'refresh', label:'Refresh prices', sub:'' });
  actions.push({ id:'privacy', op:'privacy', label: privacyOn() ? 'Show amounts' : 'Hide amounts', sub:'' });
  actions.push({ id:'theme', op:'theme', label: currentTheme() === 'dark' ? 'Switch to light theme' : 'Switch to dark theme', sub:'' });
  actions.push({ id:'cpf', op:'cpf', label: _dashShowCpf ? 'Exclude CPF' : 'Include CPF', sub:'' });
  return { pages, holdings, actions };
}

/* The rank of a query in a list of fields in priority order: null for no match, else a number to sort by. Any prefix match ranks before any substring match,
   and within each kind an earlier field ranks first (a symbol before a name before a sector). lowercase q. */
function _paletteRank(q, fields){
  let best = null;
  fields.forEach((f, i) => {
    const at = String(f == null ? '' : f).toLowerCase().indexOf(q);
    if (at === -1) return;
    const rank = (at === 0 ? 0 : 10) + i;
    if (best === null || rank < best) best = rank;
  });
  return best;
}

/* Pure. The grouped results for a query over a _paletteModel. Case-insensitive substring match, prefix matches first, at most PALETTE_CAP per group. An
   empty query lists every page and action and no holdings. A group with nothing in it is left out. Returns { query (trimmed, lowercase), groups: [{ key,
   label, items }], count }, each item { id, kind, label, sub, ... } holding raw text (the markup builder escapes it). */
function _paletteResults(query, model){
  const q = String(query == null ? '' : query).trim().toLowerCase();
  const m = model || {};
  const lists = {
    pages: (m.pages || []).map(p => ({ fields:[p.label], item:{ id:'page:' + p.key, kind:'page', key:p.key, label:p.label, sub:p.sub || '' } })),
    holdings: (m.holdings || []).map(h => ({ fields:[h.sym, h.name, h.sector], item:{ id:'holding:' + h.table + ':' + h.id, kind:'holding', table:h.table, hid:h.id, cls:h.cls, sym:h.sym, label:h.sym, sub:h.sub || '' } })),
    actions: (m.actions || []).map(a => ({ fields:[a.label], item:{ id:'action:' + a.id, kind:'action', op:a.op, arg:a.arg, label:a.label, sub:a.sub || '', disabled:!!a.disabled } }))
  };
  const groups = [];
  let count = 0;
  PALETTE_GROUPS.forEach(g => {
    let rows = lists[g[0]];
    if (q){
      rows = rows.map((row, i) => ({ row, i, rank:_paletteRank(q, row.fields) })).filter(x => x.rank !== null)
        .sort((a, b) => a.rank - b.rank || a.i - b.i).slice(0, PALETTE_CAP).map(x => x.row);
    } else if (g[0] === 'holdings'){
      rows = [];
    }
    if (!rows.length) return;
    groups.push({ key:g[0], label:g[1], items:rows.map(x => x.item) });
    count += rows.length;
  });
  return { query:q, groups, count };
}

/* A label with the first match of the query marked. Everything is escaped, and a label whose lowercase form changes length is left unmarked. */
function _paletteMark(text, q){
  const t = String(text == null ? '' : text);
  const low = t.toLowerCase();
  const at = (q && low.length === t.length) ? low.indexOf(q) : -1;
  if (at === -1) return kjrEscape(t);
  return kjrEscape(t.slice(0, at)) + '<mark class="cp-mark">' + kjrEscape(t.slice(at, at + q.length)) + '</mark>' + kjrEscape(t.slice(at + q.length));
}

function _paletteActionIcon(it){
  if (it.op === 'add') return CP_PLUS_ICON;
  if (it.op === 'refresh') return CP_REFRESH_ICON;
  if (it.op === 'privacy') return privacyOn() ? EYE_SVG : EYE_OFF_SVG;
  if (it.op === 'theme') return THEME_ICONS;
  return _navIcon('cpf');
}

function _paletteOptHtml(it, n, on, q){
  const lead = it.kind === 'page' ? '<span class="cp-ico">' + _navIcon(it.key) + '</span>'
    : (it.kind === 'holding' ? _monogram(it.sym, it.cls) : '<span class="cp-ico">' + _paletteActionIcon(it) + '</span>');
  return '<div class="cp-opt" role="option" id="cp-o-' + n + '" data-i="' + n + '" data-click="paletteRun" data-a0="' + n + '" aria-selected="' + (on ? 'true' : 'false') + '"' + (it.disabled ? ' aria-disabled="true"' : '') + '>'
    + lead + '<span class="cp-main"><span class="cp-t">' + _paletteMark(it.label, q) + '</span>' + (it.sub ? '<span class="cp-s">' + _paletteMark(it.sub, q) + '</span>' : '') + '</span></div>';
}

/* The listbox markup: one labelled group per result group, options numbered across the groups so the arrow keys and aria-activedescendant walk one list. */
function _paletteHtml(results, active){
  let n = 0;
  return results.groups.map(g => {
    const gid = 'cp-g-' + g.key;
    return '<div class="cp-group" role="group" aria-labelledby="' + gid + '"><div class="cp-label" id="' + gid + '" role="presentation">' + kjrEscape(g.label) + '</div>'
      + g.items.map(it => { const at = n++; return _paletteOptHtml(it, at, at === active, results.query); }).join('') + '</div>';
  }).join('');
}

/* Keeps the field's aria-activedescendant and each option's aria-selected on the active option, and the active option in view. */
function _paletteSyncActive(){
  const cp = _cp, input = document.getElementById('cp-input'), list = document.getElementById('cp-list');
  if (!cp || !input) return;
  const id = cp.items.length ? 'cp-o-' + cp.active : '';
  input.setAttribute('aria-activedescendant', id);
  if (!list) return;
  list.querySelectorAll('.cp-opt').forEach(el => {
    const on = el.id === id;
    el.setAttribute('aria-selected', on ? 'true' : 'false');
    if (on && el.scrollIntoView) el.scrollIntoView({ block:'nearest' });
  });
}

function _paletteRender(){
  const cp = _cp, list = document.getElementById('cp-list'), input = document.getElementById('cp-input');
  if (!cp || !list || !input) return false;
  const results = _paletteResults(cp.query, cp.model);
  cp.items = [].concat.apply([], results.groups.map(g => g.items));
  if (cp.active >= cp.items.length) cp.active = 0;
  list.innerHTML = _paletteHtml(results, cp.active);
  list.hidden = !cp.items.length;
  const none = document.getElementById('cp-empty');
  if (none) none.hidden = cp.items.length > 0;
  const status = document.getElementById('cp-status');
  if (status) status.textContent = cp.items.length ? cp.items.length + (cp.items.length === 1 ? ' result' : ' results') : 'No matches';
  input.setAttribute('aria-expanded', cp.items.length ? 'true' : 'false');
  _paletteSyncActive();
  return true;
}

/* The shortcut and the buttons stay out of the way of the unlock gate (a locked vault has nothing to search), of any open modal or sheet, and of the side panel. */
function _commandPaletteBlocked(){
  const isOpen = id => { const el = document.getElementById(id); return !!(el && el.classList.contains('open')); };
  if (isOpen('vault-gate') || isOpen('nas-auth-gate')) return true;
  if (_vaultManager && _vaultManager.isEnabled() && !_vaultManager.isUnlocked()) return true;
  if (_hp || isOpen('holding-panel')) return true;
  return !!document.querySelector('.overlay.open');
}

function openCommandPalette(opener){
  const overlay = document.getElementById('cmd-palette'), input = document.getElementById('cp-input');
  if (!overlay || !input || _cp || _commandPaletteBlocked()) return false;
  closeShellMenus(false);
  _cp = { query:'', active:0, items:[], model:_paletteModel() };
  input.value = '';
  _paletteRender();
  overlay.classList.add('open');
  openModalFocus(overlay, closeCommandPalette, opener);
  _modalFocusElement(input);   // now, not a frame later, so a fast typist loses no character
  return true;
}

function closeCommandPalette(){
  const overlay = document.getElementById('cmd-palette');
  if (!overlay) return false;
  const was = !!_cp || overlay.classList.contains('open');
  _cp = null;
  overlay.classList.remove('open');
  closeModalFocus(overlay);
  // When the opener could not take focus back (it is gone or hidden), the field must not keep it while the palette is hidden.
  const active = document.activeElement;
  if (active && active !== document.body && overlay.contains(active) && typeof active.blur === 'function') active.blur();
  return was;
}

/* The field's text changed: search again from the top. */
function paletteQuery(value){
  if (!_cp) return false;
  _cp.query = String(value == null ? '' : value).slice(0, 80);
  _cp.active = 0;
  return _paletteRender();
}

/* Moves the active result by delta, wrapping at both ends. */
function _paletteMove(delta){
  const cp = _cp;
  if (!cp || !cp.items.length) return false;
  cp.active = (cp.active + delta + cp.items.length) % cp.items.length;
  _paletteSyncActive();
  return true;
}

/* Hover makes a result active too, so the mouse and the keys never point at two rows. */
function paletteHover(i){
  const cp = _cp, n = _paletteIndex(i);
  if (!cp || n < 0 || n >= cp.items.length || n === cp.active) return false;
  cp.active = n;
  _paletteSyncActive();
  return true;
}

/* A result number from a click or the pointer: a whole number, or a string of digits (a data attribute), else -1. A missing attribute is not result 0. */
function _paletteIndex(i){
  if (typeof i === 'number') return Number.isInteger(i) ? i : -1;
  return (typeof i === 'string' && /^\d+$/.test(i)) ? Number(i) : -1;
}

function _paletteRunAction(it){
  if (it.op === 'add') addMenuPick(it.arg);
  else if (it.op === 'refresh') refreshDashPrices();
  else if (it.op === 'privacy') togglePrivacy();
  else if (it.op === 'theme') toggleTheme();
  else if (it.op === 'cpf'){
    toggleDashCpf();
    showToast(_dashShowCpf ? 'CPF included in net worth' : 'CPF left out of net worth');
  }
}

/* Runs result i. The palette closes first, so focus is back on its opener before a modal or the side panel opens (they return to it in turn). */
function runPaletteItem(i){
  const cp = _cp, n = _paletteIndex(i);
  if (!cp || n < 0 || n >= cp.items.length) return false;
  const it = cp.items[n];
  closeCommandPalette();
  if (it.kind === 'page') navigate(it.key);
  else if (it.kind === 'holding') openHoldingDetail(it.table, it.hid);
  else if (it.kind === 'action') _paletteRunAction(it);
  return true;
}

/* Keys in the field: Arrow Down and Up move (wrapping), Enter runs the active result. Escape and Tab belong to openModalFocus. */
function paletteKeydown(e){
  if (!_cp || e.isComposing) return false;
  if (e.key === 'ArrowDown'){ e.preventDefault(); _paletteMove(1); return true; }
  if (e.key === 'ArrowUp'){ e.preventDefault(); _paletteMove(-1); return true; }
  if (e.key === 'Enter'){ e.preventDefault(); runPaletteItem(_cp.active); return true; }
  return false;
}

/* Cmd+K or Ctrl+K, with no Shift or Alt. */
function _isPaletteShortcut(e){
  return !!e && typeof e.key === 'string' && e.key.toLowerCase() === 'k' && !!(e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

/* The global shortcut. It opens the palette from anywhere, closes it when it is already open, and otherwise leaves the key to the browser (the gate, a modal
   or the side panel is up). True when it handled the key. */
function paletteShortcut(e){
  if (!_isPaletteShortcut(e)) return false;
  if (_cp){
    e.preventDefault();
    closeCommandPalette();
    return true;
  }
  if (_commandPaletteBlocked()) return false;
  e.preventDefault();
  return openCommandPalette();
}

/* ═══════════════════════════════════════════════════════════════════════
   RENDER ALL — top-level redraw
   ═══════════════════════════════════════════════════════════════════════ */
/* Is DB[table]-owning page `key` the one currently on screen? Mirrors the
   existing Settings gate below. Used to skip re-rendering the 8 tabs that
   are display:none on any given call, since their DOM churn was previously
   wasted work on every single save/sync. showPage() (tab switch) calls the
   matching renderer directly so a gated tab is never stale when it becomes
   visible, see the render-on-tab-show calls there. */
function _isPageActive(key){
  const el = document.getElementById('page-' + key);
  return !!(el && el.classList.contains('active'));
}
function renderAll(){
  // Preserve scroll position: renderAll rebuilds table innerHTML, which would
  // otherwise jump the page to the top on a background sync or cross-tab update.
  // Navigation scroll-to-top is handled separately in showPage().
  const sx = window.scrollX, sy = window.scrollY;
  updateCcyToggleUI();
  updateNavCounts(); // sidebar counts follow every save, delete, restore and sync
  renderDashboard(); // self-checks visibility internally (dash-networth lookup), always safe to call
  // renderStocks() also drives renderWatchlist/renderBoard/renderDividendTimeline/
  // renderStockTxns internally, and renderBoard() targets the SEPARATE
  // #page-board (Watchlist+) page, so gate on either page being active.
  if (_isPageActive('stocks') || _isPageActive('board')) renderStocks();
  if (_isPageActive('crypto')) renderCrypto();
  if (_isPageActive('realestate')) renderRealestate();
  if (_isPageActive('cash')) renderCash();
  if (_isPageActive('cpf')) renderCpf();
  if (_isPageActive('cashflow')) renderCashflow();
  if (_isPageActive('insurance')) renderInsurance();
  if (_isPageActive('projections')) renderProjections();
  if (_isPageActive('explore')) renderExplore();
  if (document.getElementById('page-settings').classList.contains('active')) {
    loadSettingsForm();
    renderDiagnostics();
  }
  if (window.scrollTo) window.scrollTo(sx, sy);
  _refreshTblScrollHints();
  refreshHoldingPanel(); // an open holding panel repaints in place, or closes when its holding is gone
}

/* Mobile table scroll hint (F5): every h-scroll .tbl-wrap gets a right-edge
   fade signalling more columns off-screen, hidden once there is nothing
   left to scroll to (either the table never overflowed, or the user
   scrolled it to the end). Initial state is set here after every render
   (innerHTML rebuilds reset scrollLeft to 0); live updates while dragging
   come from the delegated scroll listener in installEventDelegation(). */
function _updateTblScrollHint(wrap){
  const atEnd = wrap.scrollWidth <= wrap.clientWidth + 1
    || wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 1;
  wrap.classList.toggle('tbl-scroll-end', atEnd);
}
function _refreshTblScrollHints(){
  document.querySelectorAll('.tbl-wrap').forEach(_updateTblScrollHint);
}

/* ═══════════════════════════════════════════════════════════════════════
   BOOT
   ═══════════════════════════════════════════════════════════════════════ */
/* Delegated click handler for table actions and Edit buttons.
  We no longer inline data-click="openEntity" data-a0="table" data-a1="${id}" because that
   interpolates user-supplied data into a JS context — even with ids validated
   on save, defence-in-depth says don't put untrusted data into JS strings.
   Instead, the buttons carry data-edit-table + data-edit-id. The handler
   re-validates the id with kjrSafeId before dispatching.
   This listener attaches once at boot and survives every re-render. */
function _restoreSortableFocus(attribute, key){
  requestAnimationFrame(() => {
    const header = Array.from(document.querySelectorAll('th[' + attribute + ']'))
      .find(el => el.getAttribute(attribute) === key);
    const button = header && header.querySelector('button.sort-button');
    _modalFocusElement(button);
  });
}

function _activateSortButton(button){
  const restoreFocus = document.activeElement === button;
  const routes = [
    ['data-board-sort-key', setBoardSort],
    ['data-wl-sort-key', setWatchlistSort],
    ['data-ins-sort-key', setInsuranceSort],
    ['data-sort-key', setStockSort]
  ];
  for (const [attribute, sort] of routes){
    const header = button.closest('th[' + attribute + ']');
    if (!header) continue;
    const key = header.getAttribute(attribute);
    sort(key);
    if (restoreFocus) _restoreSortableFocus(attribute, key);
    return true;
  }
  return false;
}

function installEventDelegation(){
  document.addEventListener('click', (e) => {
    const sortButton = e.target.closest('button.sort-button');
    if (sortButton && _activateSortButton(sortButton)) return;
    const btn = e.target.closest('[data-edit-table][data-edit-id]');
    if (!btn) return;
    const table = btn.getAttribute('data-edit-table');
    const id    = btn.getAttribute('data-edit-id');
    if (!ENTITY_SCHEMAS[table]) return;
    if (!kjrSafeId(id)) { showToast('Invalid entry id', 'error'); return; }
    openEntityModal(table, id, undefined, btn);
  });
  // Info tips: Escape hides a shown tip without moving focus; it can show
  // again once the pointer or focus leaves. A tap elsewhere closes a tapped-open tip.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('.info-tip').forEach(t => {
      if (t.classList.contains('open') || t.matches(':hover, :focus-within')){ t.classList.remove('open'); t.classList.add('dismissed'); }
    });
  });
  document.addEventListener('focusout', (e) => {
    const tip = e.target.closest && e.target.closest('.info-tip');
    if (tip && !tip.contains(e.relatedTarget)) tip.classList.remove('dismissed', 'open');
  });
  document.addEventListener('mouseout', (e) => {
    const tip = e.target.closest && e.target.closest('.info-tip');
    if (tip && !tip.contains(e.relatedTarget)) tip.classList.remove('dismissed');
  });
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.info-tip.open').forEach(t => { if (!t.contains(e.target)) t.classList.remove('open'); });
  });
  // More sheet (mobile): Escape closes it, matching the entity/columns modals.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const sheet = document.getElementById('more-sheet');
    if (sheet && sheet.classList.contains('open')) closeMoreSheet();
  });
  // Workspace switcher and + Add menus: arrow keys, Home, End, Escape and Tab
  // inside an open menu, arrow keys on the button, and a click outside closes.
  document.addEventListener('keydown', shellMenuKeydown);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.menu-wrap')) closeShellMenus(false);
  });
  // Backdrop-close for the four overlays with real teardown work, handed over
  // from the index.html pass: entity-modal/stock-cols-modal/board-cols-modal
  // (focus-trap listener removal + focus restoration, see closeEntityModal/
  // closeColumns) and setup-wizard (sets the wizard-dismissed localStorage
  // flag, see closeSetupWizard). Routing these through the generic
  // overlayBackdropClose ACTION (a bare classList.remove('open')) would skip
  // all of that. These four overlay elements carry no data-click attribute of
  // their own (unlike more-sheet/ibkr-preview-overlay/ins-import-overlay,
  // which do and are fine with the generic handler), so this is a small
  // dedicated id -> close-fn lookup rather than a markup change to index.html.
  // e.target is the deepest element actually under the cursor, so this only
  // fires for a literal click on the overlay's own backdrop area, never a
  // click that landed on the .modal panel or anything inside it.
  const BACKDROP_CLOSE_FNS = {
    'entity-modal':     closeEntityModal,
    'stock-cols-modal': () => closeColumns('stocks'),
    'board-cols-modal': () => closeColumns('board'),
    'setup-wizard':     closeSetupWizard,
    'sync-details-modal': closeSyncDetails,
    // Step 8a: the side panel and the command palette are their own scrim, a click on the backdrop closes them
    'holding-panel':    closeHoldingPanel,
    'cmd-palette':      closeCommandPalette
  };
  document.addEventListener('click', (e) => {
    const fn = BACKDROP_CLOSE_FNS[e.target && e.target.id];
    if (fn) fn();
  });
  // Mobile table scroll hint (F5): scroll doesn't bubble, so this listens on
  // the capture phase at the document root instead of binding one listener
  // per .tbl-wrap (which gets torn down and recreated on every render).
  document.addEventListener('scroll', (e) => {
    const wrap = e.target && e.target.classList && e.target.classList.contains('tbl-wrap') ? e.target : null;
    if (wrap) _updateTblScrollHint(wrap);
  }, true);
  // Undo / Redo — skip when focus is inside a text field (let browser handle).
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const inField = e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
    if (mod && !inField){
      if (e.key === 'z' && !e.shiftKey){ e.preventDefault(); undoAction(); return; }
      if (e.key === 'y' || (e.key === 'z' && e.shiftKey)){ e.preventDefault(); redoAction(); return; }
    }
  });
  // Command palette (Step 8a): Cmd+K or Ctrl+K from anywhere (paletteShortcut leaves the key alone while the unlock gate, a modal or the side panel is up),
  // and Arrow Up, Arrow Down and Enter inside its field. Escape and Tab belong to openModalFocus.
  document.addEventListener('keydown', (e) => {
    if (paletteShortcut(e)) return;
    if (e.target && e.target.id === 'cp-input') paletteKeydown(e);
  });
  // Escape closes the palette or the side panel even when focus sits outside it (openModalFocus handles it, and stops it here, while focus is inside).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (_cp) closeCommandPalette();
    else if (_hp) closeHoldingPanel();
  });
  // The palette's options are not focusable, so a press on one must not take focus from the field, and the pointer makes the option under it the active one.
  document.addEventListener('mousedown', (e) => {
    if (_cp && e.target.closest && e.target.closest('.cp-list')) e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!_cp) return;
    const opt = e.target.closest ? e.target.closest('.cp-opt') : null;
    if (opt) paletteHover(opt.getAttribute('data-i'));
  });
  // ── Delegated action dispatch (CSP: no inline handlers) ────────────────────
  // Every former inline on* handler now carries data-click / data-change /
  // data-input (plus data-a0..a2 for arguments). One set of document-level
  // listeners dispatches them via the ACTIONS map, which is what lets us drop
  // script-src 'unsafe-inline'. Arguments that are entity ids are re-validated
  // with kjrSafeId before use, mirroring the data-edit-id path above.
  const A = (el) => [el.getAttribute('data-a0'), el.getAttribute('data-a1'), el.getAttribute('data-a2')];
  const ACTIONS = {
    // navigation / theme / currency
    navigate:            (el) => navigate(A(el)[0]),
    navLink:             (el, ev) => navLink(el, ev),
    openMoreSheet:       (el) => openMoreSheet(A(el)[0], el),
    closeMoreSheet:      () => closeMoreSheet(),
    toggleShellMenu:     (el) => toggleShellMenu(A(el)[0]),
    addMenuPick:         (el) => addMenuPick(A(el)[0], el),
    toggleTheme:         () => toggleTheme(),
    togglePrivacy:       () => togglePrivacy(),
    setThemeChoice:      (el) => setThemeChoice(A(el)[0]),
    setDisplayCcy:       (el) => setDisplayCcy(A(el)[0]),
    // entity modals
    openEntity:          (el) => { const [a0, a1] = A(el); if (a1 != null && !kjrSafeId(a1)) { showToast('Invalid entry id', 'error'); return; } openEntityModal(a0, a1 == null ? undefined : a1, undefined, el); },
    closeEntityModal:    () => closeEntityModal(),
    entityModalSave:     () => entityModalSave(),
    entityModalDelete:   () => entityModalDelete(),
    // settings / sync
    saveSettings:        () => saveSettingsFromForm(),
    saveSyncUrl:         () => saveSyncUrlFromForm(),
    saveSalaryRules:     () => saveSalaryRulesFromForm(),
    saveCpfBalances:     () => saveCpfBalancesFromForm(),
    toggleSyncUrlReveal: () => toggleSyncUrlReveal(),
    manualSync:          () => manualSync(),
    manualPush:          () => manualPush(),
    manualPull:          () => manualPull(),
    openSyncDetails:     (el) => openSyncDetails(el),
    closeSyncDetails:    () => closeSyncDetails(),
    openSyncSettings:     () => openSyncSettings(),
    refreshFx:           () => refreshFx(),
    testPriceFetch:      () => testPriceFetch(),
    renderDiagnostics:   () => renderDiagnostics(),
    resetLocalConfirm:   () => resetLocalConfirm(),
    activateNasFromForm: () => activateNasFromForm(),
    importLegacySnapshotNas: () => importLegacySnapshotNas(),
    switchNasToReadonly: () => switchNasToReadonly(),
    returnToNas:          () => returnToNas(),
    signOutNas:           () => signOutNas(),
    openLegacyReadonlyEscape: () => openLegacyReadonlyEscape(),
    replaceNasConfigFromBlockedGate: () => replaceNasConfigFromBlockedGate(),
    rebaseNasPending:     () => rebaseNasPending(),
    discardNasPending:    () => discardNasPending(),
    restoreLatestRecoveryNas: () => restoreLatestRecoveryNas(),
    retryNasConflict:     () => retryNasConflict(),
    dismissConflict:     () => { const m = document.getElementById('conflict-modal'); if (m) m.remove(); setSyncStatus('failed', 'Conflict unresolved'); },
    setStrictConflicts:  (el) => setStrictConflicts(el.checked),
    setAutoRefreshEnabled: (el) => setAutoRefreshEnabled(el.checked),
    enableVaultProtection: () => enableVaultProtection(),
    changeVaultPassphrase: () => changeVaultPassphrase(),
    disableVaultProtection: () => disableVaultProtection(),
    lockVaultNow:           () => lockVaultNow(),
    // insurance riders (register expand/collapse + add)
    toggleRiderRow:      (el) => { const id = A(el)[0]; if (!kjrSafeId(id)) { showToast('Invalid entry id', 'error'); return; } toggleRiderRow(id); },
    openRiderForPolicy:  (el) => openRiderForPolicy(A(el)[0], el),
    // insurance coverage targets (Settings)
    setCovDeathMult:     (el) => setCoverageTarget('deathMult', kjrSafeNumber(el.value)),
    setCovTpdMult:       (el) => setCoverageTarget('tpdMult', kjrSafeNumber(el.value)),
    setCovCiMult:        (el) => setCoverageTarget('ciMult', kjrSafeNumber(el.value)),
    setCovIncomePct:     (el) => setCoverageTarget('incomeProtectionPct', kjrSafeNumber(el.value)),
    setCovLtcTarget:     (el) => setCoverageTarget('ltcMonthlyTarget', kjrSafeNumber(el.value)),
    setCovHospWard:      (el) => setCoverageTarget('hospTargetWard', el.value),
    setCovCareshield:    (el) => setCoverageTarget('includeCareShieldBase', el.checked),
    // prices
    refreshStockPrices:  () => refreshStockPrices(),
    refreshCryptoPrices: () => refreshCryptoPrices(),
    // stocks table paging / filtering / ledger
    stocksPrevPage:      () => { _stocksPage--; renderStocks(); },
    stocksNextPage:      () => { _stocksPage++; renderStocks(); },
    stocksClearFilter:   () => { _stocksFilter = { sector:'', market:'' }; _stocksPage = 0; renderStocks(); },
    stocksFilterSector:  (el) => { _stocksFilter.sector = el.value; _stocksPage = 0; renderStocks(); },
    stocksFilterMarket:  (el) => { _stocksFilter.market = el.value; _stocksPage = 0; renderStocks(); },
    // phone list rows, chips and More menus (v2.73)
    openHolding:         (el) => { const [a0, a1] = A(el); openHoldingDetail(a0, a1, el); },
    // holding side panel and command palette (Step 8a)
    closeHoldingPanel:   () => closeHoldingPanel(),
    holdingPanelAction:  (el) => holdingPanelAction(A(el)[0]),
    openCommandPalette:  (el) => openCommandPalette(el),
    closeCommandPalette: () => closeCommandPalette(),
    paletteRun:          (el) => runPaletteItem(A(el)[0]),
    paletteInput:        (el) => paletteQuery(el.value),
    stocksSortPick:      (el) => stocksSortPick(el.value),
    cpfChipFilter:       (el) => cpfChipFilter(el),
    cpfClearFilters:     () => cpfClearFilters(),
    moreMenuPick:        (el) => moreMenuPick(A(el)[0]),
    ledgerViewFlat:      () => { _ledgerView = 'flat'; renderStockTxns(); },
    ledgerViewByStock:   () => { _ledgerView = 'by-stock'; renderStockTxns(); },
    // dashboard
    toggleDashCpf:       () => toggleDashCpf(),
    setHeroRange:        (el) => setHeroRange(A(el)[0]),
    refreshDashPrices:   () => refreshDashPrices(),
    reviewTargets:       () => reviewTargets(),
    toggleInfoTip:       (el) => { const tip = el.closest('.info-tip'); if (!tip) return; tip.classList.remove('dismissed'); tip.classList.toggle('open'); },
    toggleArrange:       () => toggleArrange(),
    moveDashWidget:     (el) => { const [id, direction] = A(el); moveDashWidget(id, Number(direction)); },
    // columns manager
    openStockColumns:    (el) => openStockColumns(el),
    closeStockColumns:   () => closeStockColumns(),
    resetStockColumns:   () => resetStockColumns(),
    openColumns:         (el) => openColumns(A(el)[0], el),
    closeColumns:        (el) => closeColumns(A(el)[0]),
    resetColumns:        (el) => resetColumns(A(el)[0]),
    toggleCol:           (el) => { const [a0, a1] = A(el); toggleCol(a0, a1); },
    moveCol:             (el) => { const [a0, a1, a2] = A(el); moveCol(a0, a1, Number(a2)); },
    // setup wizard
    openSetupWizard:     (el) => openSetupWizard(el),
    closeSetupWizard:    () => closeSetupWizard(),
    setupWizardNext:     () => setupWizardNext(),
    setupWizardBack:     () => setupWizardBack(),
    // salary rules / Income & spending
    addSalaryRule:       () => addSalaryRule(),
    removeSalaryRule:    (el) => removeSalaryRule(Number(A(el)[0])),
    onSalaryRuleInput:   () => onSalaryRuleInput(),
    updateTargetSumHint: () => updateTargetSumHint(),
    renderTaxEstimate:   () => renderTaxEstimate(),
    renderCpf:           () => renderCpf(),
    renderCashflow:      () => renderCashflow(),
    // trash
    restoreFromTrash:    (el) => { const id = A(el)[0]; if (!kjrSafeId(id)) { showToast('Invalid entry id', 'error'); return; } restoreFromTrash(id); },
    purgeTrashItem:      (el) => { const id = A(el)[0]; if (!kjrSafeId(id)) { showToast('Invalid entry id', 'error'); return; } purgeTrashItem(id); },
    emptyTrash:          () => emptyTrash(),
    // import / export / backup
    exportBackup:        () => exportBackup(),
    copyJournalGlance:   () => copyJournalGlance(),
    exportHoldingsCSV:   () => exportHoldingsCSV(),
    exportLedgerCSV:     () => exportLedgerCSV(),
    exportInsuranceCSV:  () => exportInsuranceCSV(),
    exportCryptoCSV:     () => exportCryptoCSV(),
    clickImportFile:     () => { const i = document.getElementById('import-file-input'); if (i) i.click(); },
    importBackupFromFile: (el) => importBackupFromFile(el),
    clickIbkrFile:       () => { const i = document.getElementById('ibkr-file-input'); if (i) i.click(); },
    ibkrFileSelected:    (el) => ibkrFileSelected(el),
    ibkrConfirmImport:   () => ibkrConfirmImport(),
    closeIbkrPreview:    () => { const o = document.getElementById('ibkr-preview-overlay'); if (o) o.classList.remove('open'); },
    // insurance CSV import (manual SGFinDex mapper)
    openInsuranceImport:       () => openInsuranceImport(),
    closeInsuranceImport:      () => closeInsuranceImport(),
    insImportFileSelected:     (el) => insImportFileSelected(el),
    insImportParsePaste:       () => insImportParsePaste(),
    insuranceImportShowMapper: () => insuranceImportShowMapper(),
    insuranceImportShowPreview:() => insuranceImportShowPreview(),
    insuranceImportConfirm:    () => insuranceImportConfirm(),
    // chart builder
    pbRenderChart:       () => pbRenderChart(),
    pbSaveChart:         () => pbSaveChart(),
    pbResetChart:        () => pbResetChart(),
    pbSetMode:           (el) => pbSetMode(A(el)[0]),
    pbSetPeriod:         (el) => pbSetPeriod(A(el)[0]),
    pbSetSource:         (el) => pbSetSource(el.value),
    pbSetSeriesView:     (el) => pbSetSeriesView(el.value),
    pbSetSeriesClass:    (el) => pbSetSeriesClass(el.value),
    pbSetTsValue:        (el) => { pbState.tsValue = el.value; _pbSaveState(); pbRenderChart(); },
    pbToggleAvgCost:     (el) => { pbState.tsAvgCost = el.checked; _pbSaveState(); pbRenderChart(); },
    pbToggleSymbol:      (el) => pbToggleSymbol(el.value, el.checked),
    pbFilterPalette:     (el) => pbFilterPalette(el.value),
    pbAssignField:       (el) => pbAssignField(A(el)[0]),
    pbRemoveField:       (el) => { const [a0, a1] = A(el); pbRemoveField(a0, a1); },
    pbTogglePin:         (el) => pbTogglePin(A(el)[0]),
    pbRefreshSaved:      (el) => pbRefreshSaved(A(el)[0]),
    pbDeleteSaved:       (el) => pbDeleteSaved(A(el)[0]),
    pbToggleOnDashboard: (el) => pbToggleOnDashboard(A(el)[0]),
    pbRemoveFromDashboard:(el) => pbRemoveFromDashboard(A(el)[0]),
    // misc
    overlayBackdropClose: (el, ev) => {
      if (ev.target !== el) return;
      if (el.id === 'more-sheet') closeMoreSheet();
      else el.classList.remove('open');
    },
    callFixFn:           (el) => { const fn = window[A(el)[0]]; if (typeof fn === 'function') fn(); },
  };
  function runAction(attr, el, ev){
    const fn = ACTIONS[el.getAttribute(attr)];
    if (fn) fn(el, ev);
  }
  document.addEventListener('click',  (e) => { const el = e.target.closest('[data-click]');  if (el) runAction('data-click', el, e); });
  document.addEventListener('change', (e) => { const el = e.target.closest('[data-change]'); if (el) runAction('data-change', el, e); });
  document.addEventListener('input',  (e) => { const el = e.target.closest('[data-input]');  if (el) runAction('data-input', el, e); });
  document.addEventListener('submit', (e) => {
    if (e.target && e.target.id === 'nas-auth-form') {
      e.preventDefault();
      submitNasAuth();
    }
  });
  // Chart-builder drag and drop. The tap fallback is data-click="pbAssignField".
  document.addEventListener('dragstart', (e) => {
    const el = e.target.closest('[data-drag-key]');
    if (el) e.dataTransfer.setData('text/plain', el.getAttribute('data-drag-key'));
  });
  document.addEventListener('dragover', (e) => {
    const z = e.target.closest('[data-drop]');
    if (z){ e.preventDefault(); z.classList.add('drag-over'); }
  });
  document.addEventListener('dragleave', (e) => {
    const z = e.target.closest('[data-drop]');
    if (z) z.classList.remove('drag-over');
  });
  document.addEventListener('drop', (e) => {
    const z = e.target.closest('[data-drop]');
    if (z){ e.preventDefault(); z.classList.remove('drag-over'); pbDrop(z.getAttribute('data-drop'), e.dataTransfer.getData('text/plain')); }
  });
  // Dashboard hero chart: scrub by pointer and keys, range tabs by keys.
  installHeroEvents();
}

async function boot(){
  showDecisionNotesPilotLink();
  applyTheme(localStorage.getItem(LK_THEME) || 'dark');
  applyPrivacy(privacyOn());
  // Stamp display version into the logo (matches Collectibles app-ver format)
  const verEl = document.getElementById('logo-version');
  if (verEl) verEl.textContent = APP_DISPLAY_VERSION;
  renderNav();
  _syncPaletteHint(); // the top bar field shows Cmd K on a Mac and Ctrl K elsewhere
  installEventDelegation();
  setInterval(_refreshSyncAge, 60000); // "Synced 2m ago" keeps counting
  installAutoRefreshVisibility();
  _loadNasImportReceipt();
  renderBackendBanner();
  // Never interpret an encrypted profile as an empty first run. Boot stays
  // behind the modal until the user supplies the passphrase. If the vault
  // module failed to load, showVaultUnlockGate fails closed and leaves the
  // encrypted bytes untouched instead of seeding a new blank database.
  if (window.localStorage.getItem(LK_VAULT)) await showVaultUnlockGate();

  /* NAS has a separate owner-gated boot path. It never calls loadLocal(),
     runs migration engines, or inspects a finance cache before sign-in,
     verified TOTP and the controller's owner/AAL2 boundary complete. */
  if (isNasMode()) {
    renderAll();
    if (!location.hash) history.replaceState(null, '', '#dashboard');
    route();
    updateSyncStatusPill();
    await bootNas();
    return;
  }

  /* Rollback is intentionally read-only. Capture the legacy bytes before the
     ordinary loader and skip every automatic engine or Apps Script path. */
  if (isLegacyReadonlyMode()) {
    const hadReadonly = loadLocal();
    if (hadReadonly === 'corrupt') {
      showToast('The legacy rollback snapshot is unreadable and was not replaced.', 'error');
    } else if (!hadReadonly) {
      DB = freshDB();
      _localBase = _cloneLocalValue(localPersistPayload());
      showToast('No legacy rollback snapshot is present. The read-only view is empty.', 'error');
    }
    renderAll();
    if (!location.hash) history.replaceState(null, '', '#dashboard');
    route();
    updateSyncStatusPill();
    return;
  }
  // ── 1. First paint from cached local data ─────────────────────────────────
  // Render immediately so the app is interactive fast. The heavy salary/snapshot
  // engines and the network pull are deferred below — neither blocks first paint.
  const had = loadLocal();
  if (had === 'corrupt'){
    // Do NOT saveLocal() here: that would overwrite LK_DB with the fresh
    // empty DB() and permanently discard whatever was recoverable. The raw
    // string is already stashed under LK_DB_CORRUPT_<timestamp> by
    // loadLocal(); warn the user so they know to ask for help recovering it,
    // and continue running on the in-memory empty DB for this session only.
    showToast('Your local data was unreadable and has been quarantined, not deleted. Check Settings > Diagnostics or contact support to recover it.', 'error');
  } else if (!had) {
    // A synced reset deliberately leaves LK_DB absent until cloud data is
    // pulled back. Local-only users have no cloud write to protect, so clear
    // the stale block and let them start again from an empty portfolio.
    if (localStorage.getItem(LK_RESET_SYNC_BLOCK) && !getSyncUrl()) localStorage.removeItem(LK_RESET_SYNC_BLOCK);
    saveLocal(); // genuinely empty (first run): seed so localStorage has the canonical shape
  }
  migrateDeviceLocalChartState(); // D1: one-time pickup of the old localStorage chart/layout keys
  updateCcyToggleUI();
  renderAll();
  if (!location.hash) history.replaceState(null, '', '#dashboard'); // seed without an extra entry
  route();               // hash is the source of truth (supports deep links like #stocks)
  updateSyncStatusPill();

  // ── 2. Defer heavy compute engines to idle ────────────────────────────────
  // runSalaryEngine + autoSnapshot read and write the DOM, so they must stay on
  // the main thread (a Web Worker has no DOM) — but they run after first paint,
  // off the critical path, so they no longer delay Time to Interactive.
  whenIdle(() => {
    runSalaryEngine({ notify: true }); // backfill auto income + CPF
    autoSnapshot();                    // record today's net worth (once/day)
    renderAll();                       // reflect the backfill (scroll is preserved)
  });

  // ── 3. Stale-while-revalidate network sync ─────────────────────────────────
  // Cached data is already on screen. pullFromRemote() shows the syncing pill,
  // reconciles the DOM on resolve, and sets synced/failed itself, so we fire it
  // in the background rather than awaiting it (no stall on a slow connection).
  if (getSyncUrl()) {
    if (navigator.onLine) {
      revalidateFromRemote({ allowSeed: true });
      startAutoRefresh();
    } else {
      // Offline: stay on the cached dashboard, then catch up once back online.
      updateSyncStatusPill();
      window.addEventListener('online', () => {
        revalidateFromRemote({ allowSeed: true });
        startAutoRefresh();
      }, { once: true });
    }
  } else if (navigator.onLine) {
    // First-launch onboarding configures a backend, so it needs the network.
    maybeShowWizardOnBoot();
  }
}

window.addEventListener('beforeunload', event => {
  if (!_hasLocalUnsaved() && (!_vaultManager || !_vaultManager.hasPendingWrite())) return;
  event.preventDefault();
  event.returnValue = '';
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden' || !_vaultManager || !_vaultManager.isUnlocked()) return;
  _vaultManager.flush().catch(() => {});
});

/* Run after first paint when the main thread is idle; falls back to a macrotask
   where requestIdleCallback is unavailable (e.g. older Safari). */
function whenIdle(fn){
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 2000 });
  else setTimeout(fn, 1);
}

/* Background revalidation for the stale-while-revalidate boot path. The syncing
   pill and the DOM reconcile are handled inside pullFromRemote(); we only chain
   the salary re-run because the remote payload may carry updated salary config. */
function revalidateFromRemote(opts){
  // QA low-priority: no .catch meant a throw inside the .then callback
  // (runSalaryEngine) became an unhandled promise rejection. pullFromRemote
  // itself already resolves rather than rejects in every path, this guards
  // the chained callback too.
  return pullFromRemote(opts)
    .then(ok => { if (ok) runSalaryEngine({ rerender: true }); })
    .catch(err => console.warn('[sync] revalidateFromRemote failed:', err && err.message));
}

document.addEventListener('DOMContentLoaded', boot);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
