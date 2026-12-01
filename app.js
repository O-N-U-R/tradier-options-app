/* Tradier Options (mobile) v1.0.0 - standalone: talks to Tradier directly, keeps its own ledger.
 * Same rules as the desktop platform (C:\Bots\Local\TradierOptions):
 *   - every order is tagged (TOPM-...) and tracked by broker id; only THIS app's orders/positions are touched
 *   - fills booked from Tradier exec_quantity / avg_fill_price deltas (exact partial fills, survives restarts)
 *   - sells capped at the qty this ledger owns minus working closes, blocked if the broker shows less
 *   - orders blocked unless the Tradier connection is confirmed
 */
"use strict";
const APP_VERSION = "1.3.0";
const $ = (id) => document.getElementById(id);
const NATIVE = typeof window.Native !== "undefined";

// ------------------------------------------------------------------ storage
const store = {
  get(k, d) {
    try { const v = NATIVE ? Native.getPref(k) : localStorage.getItem(k); return v ? JSON.parse(v) : d; }
    catch (e) { return d; }
  },
  set(k, v) { const s = JSON.stringify(v); if (NATIVE) Native.setPref(k, s); else localStorage.setItem(k, s); },
};

// ------------------------------------------------------------------ settings
const DEFAULTS = { mode: "live", token: "", account: "", commission: 0, strikes: 15, maxct: 50, maxusd: 25000,
  usd: 2000, ticker: "SPY", confirm: true, screen: true, tag_prefix: "TOPM" };
let S = Object.assign({}, DEFAULTS, store.get("settings", {}));
(function importBuildConfig() {
  // token / account etc. baked in from C:\Bots\Local\TradierOptions\config.json when the APK was built
  let bc = {};
  try { bc = JSON.parse(NATIVE ? Native.getBuildConfig() : "{}"); } catch (e) {}
  const seen = store.get("buildcfg_seen", "");
  const sig = JSON.stringify(bc);
  if (sig !== "{}" && sig !== seen) {         // new build -> take its values
    if (bc.tradier_token) S.token = bc.tradier_token;
    if (bc.tradier_account_id) S.account = bc.tradier_account_id;
    if (bc.sandbox !== undefined) S.mode = bc.sandbox ? "sandbox" : "live";
    if (bc.commission_per_contract !== undefined) S.commission = +bc.commission_per_contract;
    if (bc.max_contracts_per_order) S.maxct = +bc.max_contracts_per_order;
    if (bc.max_dollars_per_order) S.maxusd = +bc.max_dollars_per_order;
    if (bc.default_dollars) S.usd = +bc.default_dollars;
    if (bc.strikes_shown) S.strikes = +bc.strikes_shown;
    if (bc.default_ticker) S.ticker = bc.default_ticker;
    store.set("buildcfg_seen", sig);
    store.set("settings", S);
  }
})();
if (!NATIVE && !S.token) S.mode = "demo";      // desktop-browser preview

// ------------------------------------------------------------------ helpers
const num = (x) => { if (x === null || x === undefined || x === "") return null; const v = parseFloat(String(x).replace(/,/g, "")); return isNaN(v) ? null : v; };
const f2 = (x) => { const v = num(x); return v === null ? "-" : v.toFixed(2); };
const money = (v, d = 0) => (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const sgn = (v, d = 2) => (v > 0 ? "+" : v < 0 ? "-" : "") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const cls = (v) => (v > 0 ? "pos" : v < 0 ? "neg" : "dim");
const pad = (n) => String(n).padStart(2, "0");
const nowS = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const today = () => nowS().slice(0, 10);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function parseOcc(sym) {
  const t = sym.slice(-15);
  return { root: sym.slice(0, -15), exp: `20${t.slice(0, 2)}-${t.slice(2, 4)}-${t.slice(4, 6)}`, cp: t[6], strike: parseInt(t.slice(7), 10) / 1000 };
}
const shortName = (sym) => { if (!sym) return "-"; const o = parseOcc(sym); return `${o.root} ${o.exp.slice(5, 7)}/${o.exp.slice(8, 10)} ${o.strike}${o.cp}`; };
const asList = (x) => (x === null || x === undefined || x === "null" ? [] : Array.isArray(x) ? x : [x]);

function fmtNumInput(el) {
  const v = el.value, isInt = el.dataset.num === "int";
  let raw = v.replace(/[^0-9.]/g, "");
  if (isInt) raw = raw.replace(/\./g, "");
  const parts = raw.split("."); let ip = parts[0], dp = parts.length > 1 ? "." + parts.slice(1).join("") : "";
  ip = ip ? parseInt(ip, 10).toLocaleString("en-US") : (dp ? "0" : "");
  const f = ip + dp;
  if (f !== v) { const fromEnd = v.length - (el.selectionStart ?? v.length); el.value = f; const p = Math.max(0, f.length - fromEnd); try { el.setSelectionRange(p, p); } catch (e) {} }
}

// ------------------------------------------------------------------ http (native bridge / demo)
let httpSeq = 0; const httpWait = {};
window.__httpCb = (id, status, body) => { const w = httpWait[id]; if (w) { delete httpWait[id]; w(status, body); } };
const api = {
  lastOk: 0, lastErr: "", latency: 0,
  base() { return S.mode === "sandbox" ? "https://sandbox.tradier.com/v1" : "https://api.tradier.com/v1"; },
  req(method, path, params) {
    if (S.mode === "demo") return demo.req(method, path, params);
    return new Promise((resolve, reject) => {
      if (!NATIVE) return reject(new Error("live mode needs the Android app"));
      const id = "h" + (++httpSeq); const qs = params ? new URLSearchParams(params).toString() : "";
      const isBody = method === "POST";
      const url = this.base() + path + (!isBody && qs ? "?" + qs : "");
      const t0 = Date.now();
      const timer = setTimeout(() => { delete httpWait[id]; this.lastErr = "timeout"; reject(new Error("timeout")); }, 12000);
      httpWait[id] = (status, body) => {
        clearTimeout(timer); this.latency = Date.now() - t0;
        if (status === 0) { this.lastErr = "cannot reach Tradier (" + body.slice(0, 60) + ")"; return reject(new Error(this.lastErr)); }
        if (status === 401) { this.lastErr = "token rejected (401)"; return reject(new Error(this.lastErr)); }
        if (status === 429) { this.lastErr = "rate limited (429)"; return reject(new Error(this.lastErr)); }
        if (status >= 400) { this.lastErr = `HTTP ${status}: ${body.slice(0, 160)}`; return reject(new Error(this.lastErr)); }
        this.lastOk = Date.now(); this.lastErr = "";
        try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(new Error("bad JSON")); }
      };
      Native.http(id, method, url, isBody ? qs : "", S.token);
    });
  },
  async quotes(syms) {
    if (!syms.length) return {};
    const js = await this.req("POST", "/markets/quotes", { symbols: syms.join(","), greeks: "false" });
    const out = {}; asList((js.quotes || {}).quote).forEach((q) => (out[q.symbol] = q)); return out;
  },
  async expirations(sym) {
    const js = await this.req("GET", "/markets/options/expirations", { symbol: sym, includeAllRoots: "true", strikes: "false" });
    return asList((js.expirations || {}).date).map(String);
  },
  async chain(sym, exp) {
    const js = await this.req("GET", "/markets/options/chains", { symbol: sym, expiration: exp, greeks: "false" });
    return asList((js.options || {}).option);
  },
  async place(und, sym, side, qty, type, price, tag) {
    const p = { class: "option", symbol: und, option_symbol: sym, side, quantity: String(qty), type, duration: "day", tag };
    if (type === "limit") p.price = price.toFixed(2);
    const js = await this.req("POST", `/accounts/${S.account}/orders`, p);
    if (js.errors) throw new Error(JSON.stringify(js.errors));
    if (!js.order || !js.order.id) throw new Error("order rejected: " + JSON.stringify(js).slice(0, 160));
    return String(js.order.id);
  },
  async listOrders() {
    const js = await this.req("GET", `/accounts/${S.account}/orders`, { includeTags: "true" });
    const out = {}; asList((js.orders || {}).order).forEach((o) => (out[String(o.id)] = o)); return out;
  },
  async cancel(id) { return this.req("DELETE", `/accounts/${S.account}/orders/${id}`); },
  async positions() {
    const js = await this.req("GET", `/accounts/${S.account}/positions`);
    const out = {}; asList((js.positions || {}).position).forEach((p) => (out[p.symbol] = parseInt(p.quantity, 10))); return out;
  },
  async check() {
    const t0 = Date.now();
    const prof = (await this.req("GET", "/user/profile")).profile || {};
    const accts = asList(prof.account);
    const mine = accts.find((a) => String(a.account_number) === String(S.account));
    if (!mine) throw new Error(`account ${S.account || "(empty)"} not found under this token (token has: ${accts.map((a) => a.account_number).join(", ") || "none"})`);
    const bal = (await this.req("GET", `/accounts/${S.account}/balances`)).balances || {};
    const t = String(bal.account_type || "").toLowerCase();
    const sub = bal[t] || bal.margin || bal.pdt || bal.cash || {};
    const cashAv = num((bal.cash || {}).cash_available);
    return { name: prof.name || "", status: mine.status || "", type: t || mine.type || "",
      equity: num(bal.total_equity), cash: num(bal.total_cash),
      stock_bp: "stock_buying_power" in sub ? num(sub.stock_buying_power) : cashAv,
      option_bp: "option_buying_power" in sub ? num(sub.option_buying_power) : cashAv,
      dt_bp: num(sub.day_trade_buying_power), open_pl: num(bal.open_pl), close_pl: num(bal.close_pl),
      pending: parseInt(bal.pending_orders_count || 0, 10), fed_call: num(sub.fed_call), maint_call: num(sub.maintenance_call),
      latency: (Date.now() - t0) / 2 };
  },
};

// ------------------------------------------------------------------ demo market (no real orders)
const demo = {
  px: { SPY: 600, QQQ: 520, AAPL: 230, TSLA: 340, NVDA: 180, MU: 110 }, open: {}, oo: {}, lo: {}, hi: {}, orders: {}, pos: {}, nid: 1000,
  und(s) { if (!(s in this.px)) this.px[s] = 100; if (!(s in this.open)) this.open[s] = this.px[s]; return s; },
  step() { for (const k in this.px) this.px[k] *= Math.exp((Math.random() - 0.5) * 0.002); },
  exps() { const out = []; const d = new Date(); while (out.length < 8) { if (d.getDay() % 6) out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`); d.setDate(d.getDate() + 1); } return out; },
  occ(u, e, cp, k) { return `${u}${e.slice(2, 4)}${e.slice(5, 7)}${e.slice(8, 10)}${cp}${String(Math.round(k * 1000)).padStart(8, "0")}`; },
  theo(u, cp, k, exp) {
    const S0 = this.px[u], T = Math.max((new Date(exp + "T16:00:00") - new Date()) / (365 * 864e5), 0) + 6.5 / (24 * 365), v = 0.35;
    const N = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
    const d1 = (Math.log(S0 / k) + 0.5 * v * v * T) / (v * Math.sqrt(T)), d2 = d1 - v * Math.sqrt(T);
    const c = S0 * N(d1) - k * N(d2); return Math.max(0.01, cp === "C" ? c : c - S0 + k);
  },
  oq(sym) {
    const o = parseOcc(sym); this.und(o.root); const th = this.theo(o.root, o.cp, o.strike, o.exp);
    const sp = Math.max(0.01, +(th * 0.02).toFixed(2)); const bid = +Math.max(0, th - sp / 2).toFixed(2), ask = +(th + sp / 2).toFixed(2);
    if (!(sym in this.oo)) this.oo[sym] = th * (0.85 + Math.random() * 0.3);
    this.lo[sym] = Math.min(this.lo[sym] ?? th, th); this.hi[sym] = Math.max(this.hi[sym] ?? th, th);
    const last = +th.toFixed(2), op = this.oo[sym];
    return { symbol: sym, underlying: o.root, option_type: o.cp === "C" ? "call" : "put", strike: o.strike, root_symbol: o.root,
      bid, ask, last, change: +(last - op).toFixed(2), change_percentage: +((last - op) / op * 100).toFixed(2),
      low: +Math.min(this.lo[sym], op).toFixed(2), high: +Math.max(this.hi[sym], op).toFixed(2), volume: Math.floor(Math.random() * 9000) };
  },
  match() {
    for (const o of Object.values(this.orders)) {
      if (o.status !== "open" && o.status !== "partially_filled") continue;
      const q = this.oq(o.option_symbol), buy = o.side.startsWith("buy"); let px = null;
      if (o.type === "market") px = buy ? q.ask : q.bid;
      else if (buy && o.price >= q.ask - 0.005) px = o.price;
      else if (!buy && o.price <= q.bid + 0.005) px = o.price;
      else if (((buy && o.price >= q.bid) || (!buy && o.price <= q.ask)) && Math.random() < 0.08) px = o.price;
      if (px === null) continue;
      const rem = o.quantity - o.exec_quantity, fq = rem <= 2 || Math.random() < 0.6 ? rem : Math.max(1, Math.floor(rem / 2));
      { const g = px * fq * 100, fee = +(0.35 * fq + 0.03 * fq + (buy ? 0 : 0.0000278 * g)).toFixed(2);
        (this.hist = this.hist || []).push({ at: Date.now() + 20000, amount: +(buy ? -(g + fee) : g - fee).toFixed(2), date: today() + "T00:00:00Z", type: "trade",
          trade: { commission: +(0.35 * fq).toFixed(2), price: px, quantity: buy ? fq : -fq, symbol: o.option_symbol, trade_type: "Option", description: "demo" } }); }
      const tot = o.avg_fill_price * o.exec_quantity + px * fq; o.exec_quantity += fq; o.avg_fill_price = +(tot / o.exec_quantity).toFixed(4);
      o.status = o.exec_quantity >= o.quantity ? "filled" : "partially_filled";
      this.pos[o.option_symbol] = (this.pos[o.option_symbol] || 0) + (buy ? fq : -fq);
    }
  },
  async req(method, path, p) {
    await new Promise((r) => setTimeout(r, 30)); api.lastOk = Date.now(); api.latency = 30; api.lastErr = "";
    if (path === "/markets/quotes") {
      this.step(); const out = []; for (const s of p.symbols.split(",")) {
        if (s.length > 15 && /\d{6}[CP]\d{8}$/.test(s)) out.push(this.oq(s));
        else { this.und(s); const v = +this.px[s].toFixed(2), o = this.open[s]; out.push({ symbol: s, last: v, bid: v - 0.01, ask: v + 0.01, change: +(v - o).toFixed(2), change_percentage: +((v - o) / o * 100).toFixed(2), low: Math.min(v, o), high: Math.max(v, o) }); }
      } this.match(); return { quotes: { quote: out } };
    }
    if (path === "/markets/options/expirations") { this.und(p.symbol); return { expirations: { date: this.exps() } }; }
    if (path === "/markets/options/chains") {
      const u = this.und(p.symbol), S0 = this.px[u], step = S0 < 300 ? 1 : 5, base = Math.round(S0 / step) * step, out = [];
      for (let i = -30; i <= 30; i++) for (const cp of "CP") out.push(this.oq(this.occ(u, p.expiration, cp, base + i * step)));
      return { options: { option: out } };
    }
    if (path === "/user/profile") return { profile: { name: "DEMO USER", account: [{ account_number: S.account, status: "active", type: "margin" }] } };
    if (path.endsWith("/balances")) {
      let ol = 0; for (const [s, q] of Object.entries(this.pos)) if (q) ol += this.oq(s).bid * q * 100;
      return { balances: { account_type: "margin", total_equity: 100000 + ol, total_cash: 100000 - ol, open_pl: 0, close_pl: 0, pending_orders_count: Object.values(this.orders).filter((o) => o.status === "open").length,
        margin: { stock_buying_power: 200000 - 2 * ol, option_buying_power: 100000 - ol, fed_call: 0, maintenance_call: 0 } } };
    }
    if (path.endsWith("/positions")) return { positions: { position: Object.entries(this.pos).filter(([, q]) => q).map(([symbol, quantity]) => ({ symbol, quantity })) } };
    if (path.endsWith("/orders") && method === "POST") {
      if (p.side === "sell_to_close" && (this.pos[p.option_symbol] || 0) < +p.quantity) throw new Error("DEMO reject: not enough position");
      const id = String(++this.nid);
      this.orders[id] = { id, status: "open", option_symbol: p.option_symbol, side: p.side, quantity: +p.quantity, type: p.type, price: +(p.price || 0), exec_quantity: 0, avg_fill_price: 0, tag: p.tag };
      this.match(); return { order: { id, status: "ok" } };
    }
    if (path.endsWith("/history")) { const ev = (this.hist || []).filter((e) => e.at <= Date.now()); return { history: ev.length ? { event: ev } : "null" }; }
    if (path.endsWith("/orders")) { this.match(); return { orders: { order: Object.values(this.orders).map((o) => Object.assign({}, o)) } }; }
    const m = path.match(/\/orders\/(\d+)$/);
    if (m && method === "DELETE") { const o = this.orders[m[1]]; if (o && (o.status === "open" || o.status === "partially_filled")) o.status = "canceled"; return { order: { id: m[1], status: "ok" } }; }
    return {};
  },
};
function erf(x) { const t = 1 / (1 + 0.3275911 * Math.abs(x)); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496735) * t + 0.254829592) * t * Math.exp(-x * x); return x >= 0 ? y : -y; }

// ------------------------------------------------------------------ ledger (this app's own trades)
// v2: every fill is stored with its fee (estimated at fill, replaced by the ACTUAL fee from Tradier's
// account history when Tradier posts it). Positions are FIFO lots of buy fills; closed trades reference
// the buy fills and the sell fill they consumed, so cost / proceeds / fees / PnL are always recomputed
// from the latest fee data.
const FINAL = new Set(["filled", "canceled", "expired", "rejected", "error"]);
const ledgerKey = () => "ledger_" + (S.mode === "demo" ? "demo" : S.mode + "_" + S.account);
let L, FMAP = {};
const r2 = (v) => Math.round(v * 100) / 100;
// Estimated fee per fill = commission (Pro plan: $0 for equity/ETF options) + Tradier's pass-through fees
// (tradier.com/individuals/pricing, Nov 2026). Each fee is rounded UP to the next penny, as Tradier does.
// Replaced by the ACTUAL fee from Tradier's account history once posted.
const PASS = { clearing: 0.0775, clearingCapPerLeg: 15, orf: 0.02, trfPerShare: 0.000054, taf: 0.00279, tafFreeUntil: "2026-12-31", sec: 0.0000206 };
function estFee(side, qty, price, date) {
  const up = (v) => Math.ceil(v * 100 - 1e-7) / 100, sell = side !== "buy_to_open", d = date || today();
  const comm = up(S.commission * qty);
  const clearing = up(Math.min(PASS.clearing * qty, PASS.clearingCapPerLeg));
  const orf = up(PASS.orf * qty);
  const trf = up(PASS.trfPerShare * 100 * qty);                    // 100 equivalent shares per contract
  const taf = sell && d > PASS.tafFreeUntil ? up(PASS.taf * qty) : 0; // FINRA TAF waived 10/1-12/31/2026
  const sec = sell ? up(PASS.sec * price * qty * 100) : 0;           // SEC fee on sale proceeds
  return r2(comm + clearing + orf + trf + taf + sec);
}
const feeOf = (f) => (f.fee_act !== undefined && f.fee_act !== null ? f.fee_act : f.fee_est);
const feeIsEst = (f) => !(f.fee_act !== undefined && f.fee_act !== null);
function indexFills() { FMAP = {}; for (const f of L.fills) FMAP[f.id] = f; }
function recalcPos(p) {
  p.qty = p.lots.reduce((a, l) => a + l.q, 0);
  p.avg = p.qty ? p.lots.reduce((a, l) => a + FMAP[l.fid].price * l.q, 0) / p.qty : 0;
}
const posFees = (p) => p.lots.reduce((a, l) => { const f = FMAP[l.fid]; return a + feeOf(f) * l.q / f.qty; }, 0);
const posFeesEst = (p) => p.lots.some((l) => feeIsEst(FMAP[l.fid]));
function closedCalc(c) {
  if (c.legacy) return { qty: c.qty, buy: c.entry * c.qty * 100, sell: c.exit * c.qty * 100, fees: c.comm, pnl: c.pnl, pct: c.pct, entry: c.entry, exit: c.exit, est: true };
  const sf = FMAP[c.sellFid]; let buy = 0, fees = 0, est = feeIsEst(sf);
  for (const pt of c.parts) { const f = FMAP[pt.fid]; buy += f.price * pt.q * 100; fees += feeOf(f) * pt.q / f.qty; if (feeIsEst(f)) est = true; }
  const sell = sf.price * c.qty * 100; fees += feeOf(sf) * c.qty / sf.qty;
  const pnl = sell - buy - fees;
  return { qty: c.qty, buy, sell, fees, pnl, pct: buy > 0 ? pnl / buy * 100 : 0, entry: buy / (c.qty * 100), exit: sf.price, est };
}
function loadLedger() {
  L = store.get(ledgerKey(), null) || { v: 2, seq: 0, fseq: 0, cseq: 0, orders: [], fills: [], positions: {}, closed: [], acct: null };
  if (!L.v || L.v < 2) {                     // migrate v1 (avg-cost positions, stored closed PnL)
    L.v = 2; L.fseq = 0; L.cseq = 0; L.fills = []; L.acct = null;
    for (const [sym, p] of Object.entries(L.positions)) {
      const f = { id: ++L.fseq, oid: 0, ts: p.opened, date: p.opened.slice(0, 10), sym, und: p.und, side: "buy_to_open", qty: p.qty, price: p.avg, fee_est: estFee("buy_to_open", p.qty, p.avg, p.opened.slice(0, 10)) };
      L.fills.push(f); L.positions[sym] = { sym, und: p.und, opened: p.opened, lots: [{ fid: f.id, q: p.qty }] };
    }
    L.closed = L.closed.map((c) => Object.assign({ id: ++L.cseq, legacy: true }, c));
  }
  const cutO = Date.now() - 7 * 864e5, cutY = new Date(new Date().getFullYear() - 1, 0, 1);    // keep this + last year for YTD
  L.orders = L.orders.filter((o) => !FINAL.has(o.status) || new Date(o.ts.replace(" ", "T")) >= cutY);   // kept for daily snapshots
  L.closed = L.closed.filter((c) => new Date(c.close_ts.replace(" ", "T")) >= cutY);
  const keep = new Set(); L.closed.forEach((c) => { if (!c.legacy) { keep.add(c.sellFid); c.parts.forEach((pt) => keep.add(pt.fid)); } });
  Object.values(L.positions).forEach((p) => p.lots.forEach((l) => keep.add(l.fid)));
  L.fills = L.fills.filter((f) => keep.has(f.id) || new Date(f.date + "T00:00:00") >= cutY);
  for (const f of L.fills) if (feeIsEst(f)) f.fee_est = estFee(f.side, f.qty, f.price, f.date);   // re-estimate with current fee model
  indexFills(); Object.values(L.positions).forEach(recalcPos);
}
const saveLedger = () => store.set(ledgerKey(), L);
const openOrders = () => L.orders.filter((o) => !FINAL.has(o.status));
const posQty = (s) => (L.positions[s] ? L.positions[s].qty : 0);
const pendingClose = (s) => openOrders().filter((o) => o.sym === s && o.side === "sell_to_close").reduce((a, o) => a + (o.qty - o.exec_qty), 0);

function newOrder(tag, und, sym, side, qty, type, limit, button) {
  const o = { id: ++L.seq, tag, ts: nowS(), und, sym, side, qty, type, limit, button, status: "sending", broker_id: "", exec_qty: 0, avg: 0, reason: "" };
  L.orders.push(o); saveLedger(); return o;
}
function bookFill(o, qty, price) {
  const ts = nowS(), sym = o.sym;
  const f = { id: ++L.fseq, oid: o.id, ts, date: ts.slice(0, 10), sym, und: o.und, side: o.side, qty, price, fee_est: estFee(o.side, qty, price) };
  L.fills.push(f); FMAP[f.id] = f;
  if (o.side === "buy_to_open") {
    const p = L.positions[sym] || (L.positions[sym] = { sym, und: o.und, opened: ts, lots: [] });
    p.lots.push({ fid: f.id, q: qty }); recalcPos(p);
    return [`FILL BUY ${qty} ${shortName(sym)} @ ${price.toFixed(2)}`, "pos"];
  }
  const p = L.positions[sym];
  if (!p || p.qty <= 0) return [`WARNING sell fill ${qty} ${shortName(sym)} with no ledger position`, "neg"];
  let left = Math.min(qty, p.qty); const parts = [];
  while (left > 0 && p.lots.length) {                     // FIFO, same as Tradier gain/loss
    const lot = p.lots[0], q = Math.min(lot.q, left);
    parts.push({ fid: lot.fid, q }); lot.q -= q; left -= q; if (lot.q <= 0) p.lots.shift();
  }
  const cq = parts.reduce((a, x) => a + x.q, 0);
  if (cq < qty) f.qty_unmatched = qty - cq;
  const c = { id: ++L.cseq, sym, und: o.und, qty: cq, sellFid: f.id, parts, open_ts: p.opened, close_ts: ts };
  L.closed.push(c); recalcPos(p); if (p.qty <= 0) delete L.positions[sym];
  const k = closedCalc(c);
  return [`FILL SELL ${cq} ${shortName(sym)} @ ${price.toFixed(2)}  PnL ${sgn(k.pnl)} (${sgn(k.pct, 1)}%) fees est`, k.pnl >= 0 ? "pos" : "neg"];
}
function applyBroker(o, bo) {
  const logs = []; const st = String(bo.status || o.status), ex = parseInt(parseFloat(bo.exec_quantity || 0), 10), avg = parseFloat(bo.avg_fill_price || 0);
  if (ex > o.exec_qty && avg > 0) {
    const dq = ex - o.exec_qty, px = +((avg * ex - o.avg * o.exec_qty) / dq).toFixed(4);   // exact price of the new slice
    logs.push(bookFill(o, dq, px)); o.exec_qty = ex; o.avg = avg;
  }
  o.status = st; o.reason = String(bo.reason_description || "");
  return logs;
}
function closedBetween(d0, d1) {                // close dates d0..d1 inclusive (YYYY-MM-DD)
  return L.closed.filter((c) => { const d = c.close_ts.slice(0, 10); return d >= d0 && d <= d1; });
}
const realizedToday = () => {
  const d = today(), list = closedBetween(d, d), k = list.map(closedCalc);
  return { pnl: k.reduce((a, x) => a + x.pnl, 0), n: list.length, wins: k.filter((x) => x.pnl > 0).length, list };
};

// ------------------------------------------------------------------ actual fees from Tradier
// Tradier posts each execution in account history: amount = net cash (buy: -(price*qty*100 + fees),
// sell: price*qty*100 - fees). So fees = all-in commission + regulatory fees actually charged.
function eventFees(e) {
  const t = e.trade || {}, q = Math.abs(num(t.quantity) || 0), px = num(t.price) || 0, amt = num(e.amount);
  const gross = px * q * 100, comm = num(t.commission) || 0;
  let side = (num(t.quantity) || 0) < 0 ? "sell" : (amt !== null && amt > 0 ? "sell" : "buy");
  let fee = amt === null ? comm : side === "buy" ? -amt - gross : gross - amt;
  if (!(fee >= 0) || fee > q * 10 + 5) fee = comm;           // sanity fallback
  return { sym: String(t.symbol || ""), date: String(e.date || "").slice(0, 10), side, q, fee: r2(Math.max(0, fee)) };
}
async function fetchHistory(start, end) {
  const out = []; const limit = 500;
  for (let page = 1; page <= 40; page++) {
    const js = await api.req("GET", `/accounts/${S.account}/history`, { type: "trade", start, end, page: String(page), limit: String(limit) });
    const ev = asList((js.history || {}).event); out.push(...ev); if (ev.length < limit) break;
  }
  return out;
}
let feesBusy = false;
async function reconcileFees(force) {
  if (feesBusy || !st.connOk || (S.mode !== "demo" && !S.account)) return; feesBusy = true;
  try {
    const pend = L.fills.filter((f) => feeIsEst(f) && Date.now() - new Date(f.date + "T00:00:00") < 14 * 864e5);
    if (pend.length) {
      const start = pend.map((f) => f.date).sort()[0], ev = (await fetchHistory(start, today())).map(eventFees);
      const bucket = {};                                     // sym|date|side -> contracts + fees charged
      for (const e of ev) { const k = `${e.sym}|${e.date}|${e.side}`; (bucket[k] = bucket[k] || { q: 0, fee: 0 }); bucket[k].q += e.q; bucket[k].fee += e.fee; }
      const mine = {};
      for (const f of pend) { const k = `${f.sym}|${f.date}|${f.side === "buy_to_open" ? "buy" : "sell"}`; (mine[k] = mine[k] || []).push(f); }
      let n = 0, diff = 0;
      for (const [k, fs] of Object.entries(mine)) {
        const b = bucket[k], myQ = fs.reduce((a, f) => a + f.qty, 0);
        if (!b || b.q < myQ) continue;                       // not (fully) posted by Tradier yet
        const rate = b.fee / b.q;                            // fee per contract actually charged
        for (const f of fs) { f.fee_act = r2(rate * f.qty); diff += f.fee_act - f.fee_est; n++; }
      }
      if (n) { saveLedger(); log(`Actual Tradier fees applied to ${n} fill(s) (${sgn(diff)} vs estimate)`, "gold"); renderPositions(); renderPnl(); renderFees(); }
    }
    if (force || !L.acct || Date.now() - L.acct.at > 15 * 60e3) {   // whole-account YTD fees
      const y = String(new Date().getFullYear()), ev = (await fetchHistory(`${y}-01-01`, today())).map(eventFees).filter((e) => e.sym.length > 15);
      const t = today(), m = t.slice(0, 7);
      const sum = (arr) => ({ fee: r2(arr.reduce((a, e) => a + e.fee, 0)), q: arr.reduce((a, e) => a + e.q, 0), n: arr.length });
      L.acct = { at: Date.now(), year: y, ytd: sum(ev), mtd: sum(ev.filter((e) => e.date.startsWith(m))), today: sum(ev.filter((e) => e.date === t)) };
      saveLedger(); renderFees();
    }
  } catch (e) { log("Fee lookup failed: " + e.message, "neg"); }
  feesBusy = false;
}

// ------------------------------------------------------------------ state
const st = { ticker: S.ticker, exps: [], expIdx: 0, chain: [], calls: [], puts: [], quotes: {}, und: {}, side: "c", sel: { c: null, p: null },
  selPos: null, selOrd: null, sellPct: "100", pnlDay: null, brokerPos: {}, brokerOk: false, armed: false, conn: { state: "checking", info: null, err: "", at: 0 }, connOk: false,
  busy: {}, lastChain: 0, tab: "trade", lastPress: {}, pendingConfirm: null };

function log(msg, c = "") {
  const d = document.createElement("div"); d.className = c; d.innerHTML = `<span class="dim">${nowS().slice(11)}</span> ${esc(msg)}`;
  const el = $("log"); el.prepend(d); while (el.childNodes.length > 300) el.removeChild(el.lastChild);
}
function toast(msg, ms = 2200) { const t = $("toast"); t.textContent = msg; t.style.display = "block"; clearTimeout(toast.t); toast.t = setTimeout(() => (t.style.display = "none"), ms); }
function buzz(ms) { if (NATIVE) try { Native.vibrate(ms); } catch (e) {} }

// ------------------------------------------------------------------ connection
async function checkConn() {
  if (st.busy.conn) return; st.busy.conn = true;
  try { st.conn.info = await api.check(); st.conn.state = "ok"; st.conn.err = ""; }
  catch (e) { st.conn.state = "down"; st.conn.err = e.message; }
  st.conn.at = Date.now(); st.busy.conn = false; renderHdr();
}
let lastConnState = null;
function renderHdr() {
  let s = st.conn.state; const age = (Date.now() - api.lastOk) / 1000;
  if (s === "ok" && age > 10) s = "stale";
  st.connOk = s === "ok";
  const pill = $("conn");
  pill.className = "pill " + ({ ok: "ok", stale: "stale", down: "down" }[s] || "chk");
  pill.textContent = { ok: "● TRADIER CONNECTED", stale: `● NO RESPONSE ${age.toFixed(0)}s`, down: "● DISCONNECTED" }[s] || "CHECKING";
  const m = S.mode.toUpperCase(); $("mode").textContent = m; $("mode").style.color = m === "LIVE" ? "#ff5c5c" : "#7aa2ff";
  const i = st.conn.info;
  $("acct").textContent = `${S.account || ""}${i ? "  " + i.type + " / " + i.status : ""}  ${api.latency.toFixed(0)}ms`;
  if (i) {
    const parts = [];
    const add = (l, v, c = "") => { if (v !== null && v !== undefined && !isNaN(v)) parts.push(`<span>${l} <b class="${c}">${money(v)}</b></span>`); };
    add("Equity", i.equity); add("Cash", i.cash); add("STOCK BP", i.stock_bp, "sbp"); add("OPTION BP", i.option_bp, "bp");
    if (i.dt_bp) add("DayTrade BP", i.dt_bp, "sbp");
    if (i.open_pl !== null) parts.push(`<span>Open P/L <b class="${cls(i.open_pl)}">${sgn(i.open_pl, 0)}</b></span>`);
    if (i.close_pl !== null) parts.push(`<span>Closed P/L <b class="${cls(i.close_pl)}">${sgn(i.close_pl, 0)}</b></span>`);
    parts.push(`<span>Pending <b>${i.pending}</b></span>`);
    if (i.fed_call > 0) parts.push(`<b class="neg">FED CALL ${money(i.fed_call)}</b>`);
    if (i.maint_call > 0) parts.push(`<b class="neg">MAINT CALL ${money(i.maint_call)}</b>`);
    $("bal").innerHTML = parts.join(" │ ") + (s !== "ok" ? ' <span class="dim">(last known)</span>' : "");
  } else $("bal").textContent = "Account: waiting for balances ...";
  const err = $("err");
  if (s === "down" || s === "stale") { err.style.display = "block"; err.textContent = "✖ " + (st.conn.err || api.lastErr || "no successful API call") + " - ORDERS BLOCKED"; }
  else err.style.display = "none";
  if (s !== lastConnState && s !== "checking") {
    log({ ok: "Tradier connection OK", stale: "Tradier not responding - orders blocked", down: "Tradier DISCONNECTED: " + st.conn.err }[s], s === "ok" ? "pos" : "neg");
    lastConnState = s;
  }
  if (s === "stale" && Date.now() - st.conn.at > 5000) checkConn();
  renderPnl();
}
function renderPnl() {
  const r = realizedToday(); let um = 0, ub = 0, ct = 0;
  for (const p of Object.values(L.positions)) {
    const q = st.quotes[p.sym] || {}, b = num(q.bid), a = num(q.ask); ct += p.qty;
    const fe = posFees(p);
    if (b !== null && a !== null) { um += ((b + a) / 2 - p.avg) * p.qty * 100 - fe; ub += (b - p.avg) * p.qty * 100 - fe; }
  }
  $("pnl").innerHTML = `Day <b class="${cls(r.pnl)}">${sgn(r.pnl)}</b> · Unrl <b class="${cls(um)}">${sgn(um)}</b> <span class="dim">(bid ${sgn(ub)})</span> · <b class="gold">TOTAL</b> <b class="${cls(r.pnl + um)}">${sgn(r.pnl + um)}</b> <span class="dim">· ${r.n} trades${r.n ? " " + Math.round(r.wins / r.n * 100) + "% win" : ""} · ${ct} ct open</span>`;
  $("tabs").children[1].textContent = Object.keys(L.positions).length ? `POS (${Object.keys(L.positions).length})` : "POS";
  const no = openOrders().length; $("tabs").children[2].textContent = no ? `ORDERS (${no})` : "ORDERS";
}

// ------------------------------------------------------------------ chain
async function loadTicker(sym) {
  sym = (sym || "").trim().toUpperCase(); if (!sym || st.busy.chain) return;
  st.ticker = sym; S.ticker = sym; store.set("settings", S); st.sel = { c: null, p: null }; st.busy.chain = true;
  log(`Loading ${sym} ...`);
  try {
    const t = today(); const exps = (await api.expirations(sym)).filter((e) => e >= t);
    if (!exps.length) throw new Error("no option expirations for " + sym);
    st.exps = exps; await loadExp(0, true);
  } catch (e) { log("Chain load failed: " + e.message, "neg"); toast("Chain load failed: " + e.message); }
  st.busy.chain = false;
}
async function loadExp(idx, inner) {
  if (!st.exps.length || (st.busy.chain && !inner)) return;
  idx = Math.max(0, Math.min(idx, st.exps.length - 1)); if (!inner) st.busy.chain = true;
  try {
    const [chain, q] = await Promise.all([api.chain(st.ticker, st.exps[idx]), api.quotes([st.ticker])]);
    st.expIdx = idx; st.und = q[st.ticker] || st.und;
    const weekly = ["SPX", "NDX", "RUT", "VIX", "XSP"].includes(st.ticker), best = {};
    for (const o of chain) {
      const k = o.option_type + "|" + o.strike, score = ((o.root_symbol !== st.ticker) === weekly ? 1e12 : 0) + (+o.volume || 0);
      if (!best[k] || score > best[k][0]) best[k] = [score, o];
    }
    st.chain = Object.values(best).map((x) => x[1]); st.chain.forEach((o) => (st.quotes[o.symbol] = o)); st.lastChain = Date.now();
    const exp = st.exps[idx], dte = Math.round((new Date(exp + "T00:00:00") - new Date(today() + "T00:00:00")) / 864e5);
    $("explabel").textContent = `${exp} (${dte}d) ${idx + 1}/${st.exps.length}`;
    buildStrikes(); log(`${st.ticker} ${exp}: ${st.chain.length} contracts`);
  } catch (e) { log("Chain load failed: " + e.message, "neg"); }
  if (!inner) st.busy.chain = false;
}
const undPx = () => { const q = st.und || {}; let p = num(q.last); if (!p) { const b = num(q.bid), a = num(q.ask); p = b && a ? (b + a) / 2 : null; } return p; };
function pickStrikes() {
  const px = undPx(); const ks = [...new Set(st.chain.map((o) => +o.strike))];
  if (!ks.length || !px) return [];
  return ks.sort((a, b) => Math.abs(a - px) - Math.abs(b - px)).slice(0, S.strikes).sort((a, b) => a - b);
}
function buildStrikes() {
  const ks = pickStrikes(), by = {}; st.chain.forEach((o) => (by[o.option_type + "|" + +o.strike] = o.symbol));
  st.calls = ks.map((k) => by["call|" + k]).filter(Boolean); st.puts = ks.map((k) => by["put|" + k]).filter(Boolean);
  const px = undPx() || 0, atm = ks.length ? ks.reduce((a, b) => (Math.abs(b - px) < Math.abs(a - px) ? b : a)) : null;
  for (const [s, list, t] of [["c", st.calls, "call"], ["p", st.puts, "put"]])
    if (!list.includes(st.sel[s])) st.sel[s] = by[t + "|" + atm] || list[0] || null;
  renderChain(true);
}
function renderChain(force) {
  const list = st.side === "c" ? st.calls : st.puts, px = undPx() || 0, tb = $("chain");
  const ks = list.map((s) => parseOcc(s).strike), atm = ks.length ? ks.reduce((a, b) => (Math.abs(b - px) < Math.abs(a - px) ? b : a)) : null;
  if (force || tb.childElementCount !== list.length || tb.dataset.side !== st.side || tb.dataset.first !== list[0]) {
    tb.innerHTML = list.map((s) => `<tr data-sym="${s}">${"<td></td>".repeat(8)}</tr>`).join("");
    tb.dataset.side = st.side; tb.dataset.first = list[0] || "";
  }
  [...tb.children].forEach((tr) => {
    const s = tr.dataset.sym, q = st.quotes[s] || {}, o = parseOcc(s), itm = o.cp === "C" ? o.strike < px : o.strike > px;
    tr.className = (o.strike === atm ? "atm " : itm ? "itm " : "otm ") + (st.sel[st.side] === s ? "sel" : "");
    const c = tr.children, ch = num(q.change), cp = num(q.change_percentage);
    c[0].textContent = (o.strike === atm ? "► " : "") + o.strike; c[1].textContent = f2(q.bid); c[1].className = "bid";
    c[2].textContent = f2(q.ask); c[2].className = "ask"; c[3].textContent = f2(q.last);
    c[4].textContent = ch === null ? "-" : sgn(ch); c[4].className = cls(ch);
    c[5].textContent = cp === null ? "-" : sgn(cp, 1) + "%"; c[5].className = cls(cp);
    c[6].textContent = f2(q.low); c[7].textContent = f2(q.high);
  });
  // auto re-center when price drifts to the edge
  if (ks.length >= 4) { const ai = ks.indexOf(atm); if ((ai <= 1 || ai >= ks.length - 2) && JSON.stringify(pickStrikes()) !== JSON.stringify(ks)) buildStrikes(); }
}

// ------------------------------------------------------------------ sizing / previews
function calcQty(price) {
  const usd = num($("usd").value) || 0;
  if (usd <= 0) return [0, "enter Position $"];
  if (!price || price <= 0) return [0, "no price"];
  const n = Math.floor(usd / (price * 100));
  return [n, n < 1 ? `${money(usd)} < 1 contract (${money(price * 100)})` : ""];
}
function renderPanels() {
  // underlying
  const u = st.und || {}, ch = num(u.change), cp = num(u.change_percentage);
  $("und").innerHTML = `${esc(st.ticker)} ${f2(u.last)} <span class="${cls(ch)}">${ch === null ? "" : sgn(ch)} (${cp === null ? "-" : sgn(cp)}%)</span> <span class="dim">L ${f2(u.low)} H ${f2(u.high)}</span>`;
  // buy side
  const s = st.sel[st.side], q = st.quotes[s] || {}, b = num(q.bid), a = num(q.ask), mid = b !== null && a !== null ? +((b + a) / 2 + 1e-9).toFixed(2) : null;
  const [n, why] = calcQty(a);
  $("ordtxt").innerHTML = s ? `<b class="gold">${shortName(s)}</b> ${f2(b)} x ${f2(a)} ▸ ` + (n ? `<b class="pos">BUY ${n.toLocaleString()} ct ≈ ${money(n * a * 100)} at ask</b>` : `<b class="neg">${esc(why)}</b>`) : "tap a strike";
  const lbl = { bid: `BUY BID ${f2(b)}`, mid: `BUY MID ${f2(mid)}`, ask: `BUY ASK ${f2(a)}`, mkt: "BUY MKT", cus: num($("bcpx").value) ? `BUY @ ${f2($("bcpx").value)}` : "BUY CUSTOM" };
  document.querySelectorAll("[data-buy]").forEach((el) => { if (!el.classList.contains("confirm")) el.textContent = lbl[el.dataset.buy]; });
  // sell side
  const ps = st.selPos, pq = st.quotes[ps] || {}, pb = num(pq.bid), pa = num(pq.ask), pm = pb !== null && pa !== null ? +((pb + pa) / 2 + 1e-9).toFixed(2) : null;
  if (ps) {
    const [w, held, avail, serr] = sellQty(ps), lab = st.sellPct === "qty" ? "typed qty" : st.sellPct === "100" ? "ALL" : st.sellPct + "%";
    $("sellprev").innerHTML = serr ? `<b class="neg">${esc(serr)}</b>`
      : `<b class="gold">${shortName(ps)}</b> ▸ <b class="neg">SELL ${w} of ${held} ct</b> (${lab})${avail < held ? ` <span class="dim">· ${held - avail} already closing</span>` : ""}${pm !== null ? ` ≈ ${money(w * pm * 100)} at mid` : ""}`;
  } else $("sellprev").textContent = "tap a position";
  const sl = { bid: `SELL BID ${f2(pb)}`, mid: `SELL MID ${f2(pm)}`, ask: `SELL ASK ${f2(pa)}`, mkt: "SELL MKT", cus: num($("xcpx").value) ? `SELL @ ${f2($("xcpx").value)}` : "SELL CUSTOM" };
  document.querySelectorAll("[data-sell]").forEach((el) => { if (!el.classList.contains("confirm")) el.textContent = sl[el.dataset.sell]; });
}
function renderPositions() {
  const ps = Object.values(L.positions).sort((a, b) => (a.opened < b.opened ? -1 : 1));
  if (st.selPos && !L.positions[st.selPos]) st.selPos = null;
  if (!st.selPos && ps.length) st.selPos = ps[0].sym;
  $("poslist").innerHTML = ps.length ? ps.map((p) => {
    const q = st.quotes[p.sym] || {}, b = num(q.bid), a = num(q.ask), mid = b !== null && a !== null ? (b + a) / 2 : null;
    const fe = posFees(p), cost = p.avg * p.qty * 100;
    const u = mid !== null ? (mid - p.avg) * p.qty * 100 - fe : null, up = u !== null && cost ? u / cost * 100 : null;
    const pc = pendingClose(p.sym), bq = st.brokerPos[p.sym] || 0, bad = st.brokerOk && bq < p.qty;
    return `<div class="card ${st.selPos === p.sym ? "sel" : ""}" data-pos="${p.sym}">
      <div class="l1"><span>${shortName(p.sym)}</span><span class="${cls(u)}">${u === null ? "-" : sgn(u)} (${up === null ? "-" : sgn(up, 1)}%)</span></div>
      <div class="l2"><span>Qty <b style="color:#fff">${p.qty}</b> @ ${f2(p.avg)}</span><span>${f2(b)} x ${f2(a)}</span><span>Val ${mid === null ? "-" : money(mid * p.qty * 100)}</span></div>
      <div class="l2"><span>Cost ${money(cost, 2)}</span><span>Buy fees ${money(fe, 2)} <i>${posFeesEst(p) ? "est" : "actual"}</i></span></div>
      <div class="l2"><span>Opened ${p.opened.slice(11)}</span><span>${pc ? "Closing " + pc : ""}</span><span>Broker ${bq}</span></div>
      ${bad ? `<div class="warn">!! Broker shows ${bq} &lt; ledger ${p.qty} - selling blocked, check the account</div>` : ""}</div>`;
  }).join("") : '<div class="empty">No open positions</div>';
  const r = realizedToday();
  $("closedlist").innerHTML = r.list.length ? r.list.slice().reverse().map((c) => { const k = closedCalc(c); return `<div class="card"><div class="l1"><span>${shortName(c.sym)} x${c.qty}</span><span class="${cls(k.pnl)}">${sgn(k.pnl)} (${sgn(k.pct, 1)}%)</span></div>
      <div class="l2"><span>${f2(k.entry)} → ${f2(k.exit)}</span><span>${c.open_ts.slice(11, 16)} → ${c.close_ts.slice(11, 16)}</span></div>
      <div class="l2"><span>Buy ${money(k.buy, 2)}</span><span>Sell ${money(k.sell, 2)}</span><span>Fees ${money(k.fees, 2)} <i class="${k.est ? "gold" : "pos"}">${k.est ? "est" : "actual"}</i></span></div></div>`; }).join("")
    : '<div class="empty">No closed trades today</div>';
}
function feeStats(d0, d1) {
  const fs = L.fills.filter((f) => f.date >= d0 && f.date <= d1), cl = closedBetween(d0, d1).map(closedCalc);
  const act = fs.filter((f) => !feeIsEst(f)), est = fs.filter(feeIsEst);
  return { fees: fs.reduce((a, f) => a + feeOf(f), 0), act: act.reduce((a, f) => a + f.fee_act, 0), est: est.reduce((a, f) => a + f.fee_est, 0),
    ct: fs.reduce((a, f) => a + f.qty, 0), fills: fs.length, trades: cl.length,
    gross: cl.reduce((a, k) => a + k.sell - k.buy, 0), net: cl.reduce((a, k) => a + k.pnl, 0), cfees: cl.reduce((a, k) => a + k.fees, 0) };
}
// ------------------------------------------------------------------ PnL tab: one trading day at a time
const fmtHold = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${pad(m % 60)}`; };
const tsMs = (ts) => new Date(ts.replace(" ", "T")).getTime();
function activityDays() {
  const d = new Set([today()]);
  L.closed.forEach((c) => d.add(c.close_ts.slice(0, 10))); L.fills.forEach((f) => d.add(f.date)); L.orders.forEach((o) => d.add(o.ts.slice(0, 10)));
  return [...d].sort();
}
function stepDay(dir) {
  const days = activityDays(), cur = st.pnlDay || today();
  const nxt = dir < 0 ? days.filter((d) => d < cur).pop() : days.find((d) => d > cur);
  if (nxt) { st.pnlDay = nxt; renderFees(); buzz(10); } else toast(dir < 0 ? "No earlier trading days" : "This is the latest day");
}
function renderDay() {
  const day = st.pnlDay || (st.pnlDay = today()), days = activityDays();
  const dt = new Date(day + "T12:00:00"), lab = dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  $("pl_day").innerHTML = `${lab}<small>${day === today() ? "today · " : ""}swipe ◀ ▶ to change day</small>`;
  $("dayprev").disabled = !days.some((d) => d < day); $("daynext").disabled = !days.some((d) => d > day);
  const cl = closedBetween(day, day).slice().sort((a, b) => (a.close_ts < b.close_ts ? -1 : 1));
  const ks = cl.map((c) => { const k = closedCalc(c);
    const opened = c.legacy ? c.open_ts : c.parts.map((pt) => FMAP[pt.fid].ts).sort()[0];
    return Object.assign(k, { c, opened, hold: tsMs(c.close_ts) - tsMs(opened) }); });
  const net = ks.reduce((a, k) => a + k.pnl, 0), gross = ks.reduce((a, k) => a + k.sell - k.buy, 0), tfees = ks.reduce((a, k) => a + k.fees, 0);
  const wins = ks.filter((k) => k.pnl > 0), losses = ks.filter((k) => k.pnl <= 0);
  const sw = wins.reduce((a, k) => a + k.pnl, 0), sl = losses.reduce((a, k) => a + k.pnl, 0);
  const fills = L.fills.filter((f) => f.date === day), feesPaid = fills.reduce((a, f) => a + feeOf(f), 0);
  const feesAct = fills.filter((f) => !feeIsEst(f)).reduce((a, f) => a + f.fee_act, 0), cts = fills.reduce((a, f) => a + f.qty, 0);
  const ords = L.orders.filter((o) => o.ts.startsWith(day)), oFill = ords.filter((o) => o.exec_qty > 0).length, oCx = ords.filter((o) => o.status === "canceled" || o.status === "expired").length;
  $("pl_net").className = "n " + cls(net); $("pl_net").textContent = ks.length ? (net < 0 ? "-$" : "+$") + Math.abs(net).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "$0.00";
  $("pl_sub").textContent = ks.length ? `net P/L after fees · gross ${sgn(gross)} · trade fees ${money(tfees, 2)}` : "no closed trades this day";
  // running P/L through the session, x = time of each close (09:30-16:00)
  if (ks.length) {
    const W = 372, H = 90, t0 = new Date(day + "T09:30:00").getTime(), t1 = new Date(day + "T16:00:00").getTime();
    let run = 0; const pts = [[t0, 0]]; ks.forEach((k) => { run += k.pnl; pts.push([Math.min(Math.max(tsMs(k.c.close_ts), t0), t1), run]); });
    const vs = pts.map((p) => p[1]), mn = Math.min(...vs, 0), mx = Math.max(...vs, 0), rng = mx - mn || 1;
    const X = (t) => (t - t0) / (t1 - t0) * (W - 8) + 4, Y = (v) => H - 8 - (v - mn) / rng * (H - 20);
    const path = pts.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join(" ");
    const dots = pts.slice(1).map((p, i) => `<circle cx="${X(p[0]).toFixed(1)}" cy="${Y(p[1]).toFixed(1)}" r="3.5" fill="${ks[i].pnl > 0 ? "#3fd47a" : "#ff5c5c"}"/>`).join("");
    $("pl_spark").innerHTML = `<svg width="100%" viewBox="0 0 ${W} ${H}"><line x1="0" x2="${W}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" stroke="#3a3220" stroke-dasharray="4 4"/>
      <path d="${path}" fill="none" stroke="${net >= 0 ? "#3fd47a" : "#ff5c5c"}" stroke-width="2.5"/>${dots}
      <text x="2" y="11" fill="#8f8a7c" font-size="10" font-family="monospace">09:30</text><text x="${W - 40}" y="11" fill="#8f8a7c" font-size="10" font-family="monospace">16:00</text></svg>`;
  } else $("pl_spark").innerHTML = "";
  const kpi = (k, v, c = "", sub = "") => `<div class="kpi"><div class="k">${k}</div><div class="v ${c}">${v}</div>${sub ? `<div class="k">${sub}</div>` : ""}</div>`;
  const n = ks.length, wr = n ? Math.round(wins.length / n * 100) : null;
  const best = n ? Math.max(...ks.map((k) => k.pnl)) : 0, worst = n ? Math.min(...ks.map((k) => k.pnl)) : 0;
  const pf = sl < 0 ? (sw / -sl).toFixed(2) : wins.length ? "∞" : "-";
  $("pl_kpis").innerHTML = [
    kpi("Win rate", wr === null ? "-" : wr + "%", wr === null ? "" : wr >= 50 ? "pos" : "neg"),
    kpi("Wins / Losses", `${wins.length} / ${losses.length}`), kpi("Profit factor", pf),
    kpi("Avg win", wins.length ? "+$" + Math.round(sw / wins.length).toLocaleString() : "-", "pos"),
    kpi("Avg loss", losses.length ? "-$" + Math.round(-sl / losses.length).toLocaleString() : "-", "neg"),
    kpi("Best / Worst", n ? `<span class="pos">${sgn(best, 0)}</span> / <span class="${cls(worst)}">${sgn(worst, 0)}</span>` : "-"),
    kpi("Trades closed", n), kpi("Orders", ords.length, "", `${oFill} filled · ${oCx} cxl`), kpi("Contracts", cts.toLocaleString()),
    kpi("Fees", money(feesPaid, 2), "gold", `${money(feesAct, 2)} actual`), kpi("Fees / ct", cts ? "$" + (feesPaid / cts).toFixed(3) : "-"),
    kpi("Avg hold", n ? fmtHold(ks.reduce((a, k) => a + k.hold, 0) / n) : "-"),
  ].join("");
  $("pl_ttl").textContent = `TRADES · ${dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })} (${n})`;
  $("pl_trades").innerHTML = n ? ks.map((k) => `<div class="card"><div class="l1"><span>${shortName(k.c.sym)} x${k.qty}</span><span class="${cls(k.pnl)}">${sgn(k.pnl)}</span></div>
      <div class="l2"><span>${f2(k.entry)} → ${f2(k.exit)}</span><span>${k.opened.slice(11, 16)} → ${k.c.close_ts.slice(11, 16)} (${fmtHold(k.hold)})</span></div>
      <div class="l2"><span>Buy ${money(k.buy)}</span><span>Sell ${money(k.sell)}</span><span>Fees ${money(k.fees, 2)} <i class="${k.est ? "gold" : "pos"}">${k.est ? "est" : "actual"}</i></span></div></div>`).join("")
    : '<div class="empty">No closed trades on this day</div>';
  // totals (month + YTD of the day being viewed, whole-account YTD fees)
  const M = feeStats(day.slice(0, 7) + "-01", day.slice(0, 7) + "-31"), Yr = feeStats(day.slice(0, 4) + "-01-01", day.slice(0, 4) + "-12-31"), A = L.acct;
  const mName = dt.toLocaleDateString("en-US", { month: "short" });
  $("pl_totals").innerHTML = `<div><div class="k">Month (${mName})</div><div class="v ${cls(M.net)}">${sgn(M.net)}</div><div class="k">fees ${money(M.fees, 2)}</div></div>
    <div><div class="k">YTD ${day.slice(0, 4)}</div><div class="v ${cls(Yr.net)}">${sgn(Yr.net)}</div><div class="k">fees ${money(Yr.fees, 2)}</div></div>
    <div><div class="k">Whole acct YTD fees</div><div class="v gold">${A ? money(A.ytd.fee, 2) : "…"}</div><div class="k">all bots</div></div>`;
}
function renderFees() {
  if (!L || !$("feesum")) return;
  renderDay();
  const t = today(), y = t.slice(0, 4), m = t.slice(0, 7);
  const Y = feeStats(`${y}-01-01`, t), M = feeStats(`${m}-01`, t), D = feeStats(t, t);
  const row = (lab, x) => `<tr><td>${lab}</td><td>${money(x.fees, 2)}</td><td>${x.ct.toLocaleString()}</td><td>${x.ct ? "$" + (x.fees / x.ct).toFixed(3) : "-"}</td><td class="${cls(x.net)}">${sgn(x.net)}</td></tr>`;
  $("feesum").innerHTML = `<div class="big">YTD fees <b class="gold">${money(Y.fees, 2)}</b></div>
    <div class="dim" style="margin:3px 0 8px">actual ${money(Y.act, 2)} · still estimated ${money(Y.est, 2)} (Tradier posts fees to history, usually same/next day)</div>
    <table><thead><tr><th>Period</th><th>Fees</th><th>Contracts</th><th>$/ct</th><th>Net P/L</th></tr></thead>
    <tbody>${row("Today", D)}${row("Month", M)}${row("YTD " + y, Y)}</tbody></table>
    <div class="l2" style="display:flex;justify-content:space-between;margin-top:8px"><span>YTD gross ${sgn(Y.gross)}</span><span>− closed-trade fees ${money(Y.cfees, 2)}</span><span>= net <b class="${cls(Y.net)}">${sgn(Y.net)}</b></span></div>`;
  // monthly table
  const months = {};
  for (const f of L.fills) if (f.date.startsWith(y)) { const k = f.date.slice(0, 7); (months[k] = months[k] || { fees: 0, ct: 0, net: 0 }); months[k].fees += feeOf(f); months[k].ct += f.qty; }
  for (const c of L.closed) if (c.close_ts.startsWith(y)) { const k = c.close_ts.slice(0, 7); (months[k] = months[k] || { fees: 0, ct: 0, net: 0 }); months[k].net += closedCalc(c).pnl; }
  const ks = Object.keys(months).sort().reverse();
  $("feemonths").innerHTML = ks.length ? `<table><thead><tr><th>Month</th><th>Fees</th><th>Contracts</th><th>Net P/L</th></tr></thead><tbody>${ks.map((k) => `<tr><td>${k}</td><td>${money(months[k].fees, 2)}</td><td>${months[k].ct.toLocaleString()}</td><td class="${cls(months[k].net)}">${sgn(months[k].net)}</td></tr>`).join("")}</tbody></table>` : '<div class="empty">No fills this year</div>';
  // whole account (all option trades on the Tradier account: this app, desktop platform, other bots)
  const A = L.acct;
  $("feeacct").innerHTML = A ? `<table><thead><tr><th>Period</th><th>Fees</th><th>Contracts</th><th>Executions</th></tr></thead><tbody>
      <tr><td>Today</td><td>${money(A.today.fee, 2)}</td><td>${A.today.q.toLocaleString()}</td><td>${A.today.n}</td></tr>
      <tr><td>Month</td><td>${money(A.mtd.fee, 2)}</td><td>${A.mtd.q.toLocaleString()}</td><td>${A.mtd.n}</td></tr>
      <tr><td>YTD ${A.year}</td><td><b class="gold">${money(A.ytd.fee, 2)}</b></td><td>${A.ytd.q.toLocaleString()}</td><td>${A.ytd.n}</td></tr></tbody></table>
      <div class="dim" style="margin-top:5px">from Tradier account history · updated ${new Date(A.at).toLocaleTimeString()}</div>` : '<div class="empty">Loading from Tradier history ...</div>';
  // recent fills
  const fs = L.fills.slice(-40).reverse();
  $("feefills").innerHTML = fs.length ? fs.map((f) => `<div class="card"><div class="l1"><span>${f.side === "buy_to_open" ? '<span class="pos">BUY</span>' : '<span class="neg">SELL</span>'} ${f.qty} ${shortName(f.sym)} @ ${f2(f.price)}</span><span>${money(feeOf(f), 2)} <i class="${feeIsEst(f) ? "gold" : "pos"}">${feeIsEst(f) ? "est" : "actual"}</i></span></div>
      <div class="l2"><span>${f.ts}</span><span>${f.side === "buy_to_open" ? "Cost" : "Proceeds"} ${money(f.price * f.qty * 100, 2)}</span></div></div>`).join("") : '<div class="empty">No fills yet</div>';
}
function renderOrders() {
  const t = today(), os = L.orders.filter((o) => o.ts.startsWith(t) || !FINAL.has(o.status)).slice().reverse();
  $("ordlist").innerHTML = os.length ? os.map((o) => `<div class="card ${st.selOrd === o.id ? "sel" : ""}" data-ord="${o.id}">
      <div class="l1"><span>${o.side === "buy_to_open" ? '<span class="pos">BUY</span>' : '<span class="neg">SELL</span>'} ${o.qty} ${shortName(o.sym)}</span><span class="st-${o.status}">${o.status}</span></div>
      <div class="l2"><span>${o.ts.slice(11)}</span><span>${(o.button || o.type).toUpperCase()} ${o.limit ? "@ " + f2(o.limit) : "MKT"}</span><span>Filled ${o.exec_qty}${o.avg ? " @ " + f2(o.avg) : ""}</span></div>
      ${o.reason ? `<div class="warn">${esc(o.reason)}</div>` : ""}</div>`).join("") : '<div class="empty">No orders today</div>';
}

// ------------------------------------------------------------------ polling
async function tickQuotes() {
  if (st.busy.q || document.hidden || !st.ticker) return; st.busy.q = true;
  try {
    const syms = [...new Set([st.ticker, ...st.calls, ...st.puts, ...Object.keys(L.positions)])];
    const q = await api.quotes(syms); Object.assign(st.quotes, q); if (q[st.ticker]) st.und = q[st.ticker];
    renderChain(); renderPanels(); if (st.tab === "pos") renderPositions(); renderPnl();
  } catch (e) { /* shown by the connection bar */ }
  st.busy.q = false;
  if (Date.now() - st.lastChain > 300000 && st.exps.length && !st.busy.chain) loadExp(st.expIdx);
}
async function tickOrders() {
  if (st.busy.o) return; const opens = openOrders(); if (!opens.length) return; st.busy.o = true;
  try {
    const bmap = await api.listOrders(); let changed = false;
    for (const o of opens) {
      if (!o.broker_id) {     // app closed between send and ack -> find it by tag
        const hit = Object.values(bmap).find((b) => b.tag === o.tag);
        if (hit) o.broker_id = String(hit.id);
        else { if (Date.now() - new Date(o.ts.replace(" ", "T")) > 30000) { o.status = "error"; o.reason = "no broker ack"; changed = true; } continue; }
      }
      const bo = bmap[o.broker_id]; if (!bo) continue;
      const before = o.status + "|" + o.exec_qty;
      for (const [m, c] of applyBroker(o, bo)) { log(m, c); toast(m); buzz(c === "neg" ? 120 : 40); }
      if (o.status + "|" + o.exec_qty !== before) {
        changed = true;
        if (o.status === "rejected" || o.status === "error") { log(`Order #${o.id} ${o.status}: ${o.reason}`, "neg"); toast(`Order ${o.status}: ${o.reason}`, 4000); }
        else if (o.status === "canceled" || o.status === "expired") log(`Order #${o.id} ${o.status}`);
      }
    }
    if (changed) { saveLedger(); renderOrders(); renderPositions(); renderPnl(); renderFees(); checkConn(); tickBrokerPos(); }
  } catch (e) { /* connection bar */ }
  st.busy.o = false;
}
async function tickBrokerPos() {
  if (st.busy.bp) return; st.busy.bp = true;
  try { st.brokerPos = await api.positions(); st.brokerOk = true; } catch (e) { st.brokerOk = false; }
  st.busy.bp = false;
}

// ------------------------------------------------------------------ orders
function priceFor(sym, how, inputId) {
  const q = st.quotes[sym] || {}, b = num(q.bid), a = num(q.ask);
  if (how === "mkt") return ["market", null, null];
  if (how === "cus") { const p = num($(inputId).value); return p && p > 0 ? ["limit", +p.toFixed(2), null] : [null, null, "enter a Limit $ price"]; }
  if (b === null || a === null) return [null, null, "no live quote"];
  const p = { bid: b, ask: a, mid: +((b + a) / 2 + 1e-9).toFixed(2) }[how];
  if (p <= 0) return [null, null, `${how} is 0 - not sending`];
  return ["limit", p, null];
}
function guard(btn, key, desc) {
  if (!st.armed) { toast("DISARMED - flip ARM (top right) to trade"); return false; }
  if (!st.connOk) { toast("Blocked: Tradier connection not confirmed"); return false; }
  const now = Date.now(); if (now - (st.lastPress[key] || 0) < 600) return false; st.lastPress[key] = now;
  if (S.confirm) {
    if (st.pendingConfirm && st.pendingConfirm.btn === btn && now - st.pendingConfirm.t < 3500) { clearConfirm(); return true; }
    clearConfirm(); st.pendingConfirm = { btn, t: now }; btn.classList.add("confirm"); btn.textContent = "TAP AGAIN: " + desc; buzz(25);
    st.pendingConfirm.timer = setTimeout(clearConfirm, 3500); return false;
  }
  return true;
}
function clearConfirm() { if (st.pendingConfirm) { clearTimeout(st.pendingConfirm.timer); st.pendingConfirm.btn.classList.remove("confirm"); st.pendingConfirm = null; renderPanels(); } }
function doBuy(btn, how) {
  const sym = st.sel[st.side]; if (!sym) return toast("Tap a strike first");
  const [type, px, err] = priceFor(sym, how, "bcpx"); if (err) return toast("BUY blocked: " + err);
  const ref = px || num((st.quotes[sym] || {}).ask), [n, why] = calcQty(ref);
  if (n < 1) return toast("BUY blocked: " + (why || "qty < 1"));
  if (n > S.maxct) return toast(`BUY blocked: ${n} > max ${S.maxct} contracts`);
  if (ref && n * ref * 100 > S.maxusd) return toast(`BUY blocked: ${money(n * ref * 100)} > max ${money(S.maxusd)}`);
  if (!guard(btn, "buy-" + how, `BUY ${n} ${how === "mkt" ? "MKT" : "@ " + px.toFixed(2)}`)) return;
  send(sym, "buy_to_open", n, type, px, how);
}
// contracts to sell for the chosen exit size: 25/50/75% of contracts held (rounded down, at least 1), ALL, or typed QTY;
// always capped at what is free to close (held minus working close orders)
function sellQty(sym) {
  const held = posQty(sym), avail = held - pendingClose(sym);
  if (avail <= 0) return [0, held, avail, "Nothing free to close (cancel the working close first)"];
  let want;
  if (st.sellPct === "qty") { want = parseInt(num($("xqty").value) || 0, 10); if (want < 1) return [0, held, avail, "Enter Sell qty"]; }
  else if (st.sellPct === "100") want = avail;
  else want = Math.max(1, Math.floor(held * +st.sellPct / 100 + 1e-9));     // round down, at least 1
  return [Math.min(want, avail), held, avail, ""];
}
function doSell(btn, how) {
  const sym = st.selPos; if (!sym) return toast("Tap a position first");
  const [want, , , serr] = sellQty(sym);
  if (serr) return toast(serr);
  if (st.brokerOk && (st.brokerPos[sym] || 0) < want) return toast(`SELL blocked: broker shows ${st.brokerPos[sym] || 0} (ledger ${posQty(sym)})`);
  const [type, px, err] = priceFor(sym, how, "xcpx"); if (err) return toast("SELL blocked: " + err);
  if (!guard(btn, "sell-" + how, `SELL ${want} ${how === "mkt" ? "MKT" : "@ " + px.toFixed(2)}`)) return;
  send(sym, "sell_to_close", want, type, px, how);
}
async function send(sym, side, qty, type, px, how) {
  const und = (st.quotes[sym] || {}).underlying || parseOcc(sym).root;
  const d = new Date(), tag = `${S.tag_prefix}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, "0")}`;
  const o = newOrder(tag, und, sym, side, qty, type, px, how);
  const verb = side === "buy_to_open" ? "BUY" : "SELL";
  log(`${verb} ${qty} ${shortName(sym)} ${how.toUpperCase()} ${px ? "@ " + px.toFixed(2) : "MARKET"} (#${o.id} sending)`);
  toast(`${verb} ${qty} ${shortName(sym)} ${px ? "@ " + px.toFixed(2) : "MKT"} sent`); buzz(40); renderOrders(); renderPnl();
  try { o.broker_id = await api.place(und, sym, side, qty, type, px, tag); o.status = "pending"; log(`#${o.id} accepted by Tradier (id ${o.broker_id})`); }
  catch (e) { o.status = "rejected"; o.reason = e.message; log(`#${o.id} REJECTED: ${e.message}`, "neg"); toast("REJECTED: " + e.message, 4000); buzz(200); }
  saveLedger(); renderOrders(); tickOrders();
}
async function cancelOrders(ids) {
  const targets = openOrders().filter((o) => ids.includes(o.id) && o.broker_id);
  if (!targets.length) return toast("No open order selected");
  for (const o of targets) { try { await api.cancel(o.broker_id); log(`Cancel sent #${o.id} ${shortName(o.sym)}`); } catch (e) { log(`Cancel #${o.id} failed: ${e.message}`, "neg"); } }
  tickOrders();
}

// ------------------------------------------------------------------ settings page
function fillSettings() {
  $("s_token").value = S.token; $("s_acct").value = S.account; $("s_comm").value = S.commission; $("s_strikes").value = S.strikes;
  $("s_maxct").value = S.maxct.toLocaleString(); $("s_maxusd").value = S.maxusd.toLocaleString(); $("s_confirm").checked = S.confirm; $("s_screen").checked = S.screen;
  document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b.dataset.mode === S.mode));
  $("s_info").textContent = `App v${APP_VERSION} · orders tagged ${S.tag_prefix}-… · ledger "${ledgerKey()}" · ${NATIVE ? "Android" : "browser preview"}`;
}
function saveSettings() {
  const oldKey = ledgerKey();
  S.token = $("s_token").value.trim(); S.account = $("s_acct").value.trim().toUpperCase();
  S.commission = num($("s_comm").value) ?? 0; S.strikes = Math.max(4, Math.min(40, parseInt(num($("s_strikes").value) || 15, 10)));
  S.maxct = parseInt(num($("s_maxct").value) || 50, 10); S.maxusd = num($("s_maxusd").value) || 25000;
  S.confirm = $("s_confirm").checked; S.screen = $("s_screen").checked;
  store.set("settings", S); if (NATIVE) Native.keepScreenOn(S.screen);
  loadLedger(); renderPositions(); renderOrders(); renderFees(); renderPnl();
  fillSettings(); st.conn = { state: "checking", info: null, err: "", at: 0 }; renderHdr(); checkConn(); loadTicker(st.ticker);
  toast("Settings saved - testing connection ...");
}

// ------------------------------------------------------------------ wiring
function showTab(t) {
  st.tab = t; document.querySelectorAll(".page").forEach((p) => p.classList.toggle("on", p.id === "p-" + t));
  [...$("tabs").children].forEach((d) => d.classList.toggle("on", d.dataset.tab === t));
  if (t === "pos") renderPositions(); if (t === "ord") renderOrders(); if (t === "set") fillSettings();
  if (t === "fee") { renderFees(); reconcileFees(); }
  window.scrollTo(0, 0); clearConfirm();
}
function wire() {
  document.querySelectorAll("input[data-num]").forEach((el) => el.addEventListener("input", () => { fmtNumInput(el); renderPanels(); }));
  $("usd").value = Number(S.usd).toLocaleString(); $("ticker").value = st.ticker;
  $("usd").addEventListener("change", () => { S.usd = num($("usd").value) || 0; store.set("settings", S); });
  $("ticker").addEventListener("keydown", (e) => { if (e.key === "Enter") { $("ticker").blur(); loadTicker($("ticker").value); } });
  $("load").onclick = () => { $("ticker").blur(); loadTicker($("ticker").value); };
  $("expprev").onclick = () => loadExp(st.expIdx - 1); $("expnext").onclick = () => loadExp(st.expIdx + 1);
  $("segc").onclick = () => { st.side = "c"; $("segc").classList.add("on"); $("segp").classList.remove("on"); renderChain(true); renderPanels(); clearConfirm(); };
  $("segp").onclick = () => { st.side = "p"; $("segp").classList.add("on"); $("segc").classList.remove("on"); renderChain(true); renderPanels(); clearConfirm(); };
  $("chain").onclick = (e) => { const tr = e.target.closest("tr"); if (tr) { st.sel[st.side] = tr.dataset.sym; clearConfirm(); renderChain(); renderPanels(); } };
  $("arm").onclick = () => { st.armed = !st.armed; $("arm").classList.toggle("on", st.armed); log(st.armed ? "Trading ARMED" : "Trading DISARMED", st.armed ? "pos" : "gold"); buzz(30); clearConfirm(); };
  document.querySelectorAll("[data-buy]").forEach((b) => (b.onclick = () => doBuy(b, b.dataset.buy)));
  document.querySelectorAll("[data-sell]").forEach((b) => (b.onclick = () => doSell(b, b.dataset.sell)));
  $("poslist").onclick = (e) => { const c = e.target.closest("[data-pos]"); if (c) { st.selPos = c.dataset.pos; clearConfirm(); renderPositions(); renderPanels(); } };
  $("ordlist").onclick = (e) => { const c = e.target.closest("[data-ord]"); if (c) { st.selOrd = +c.dataset.ord; renderOrders(); } };
  $("pct").onclick = (e) => {
    const d = e.target.closest("[data-pct]"); if (!d) return;
    st.sellPct = d.dataset.pct; [...$("pct").children].forEach((x) => x.classList.toggle("on", x === d));
    const q = st.sellPct === "qty"; $("xqty").disabled = !q; $("xqtybox").classList.toggle("disabled", !q); if (q) $("xqty").focus();
    clearConfirm(); renderPanels(); buzz(15);
  };
  $("cancelsel").onclick = () => cancelOrders(st.selOrd ? [st.selOrd] : []);
  $("cancelall").onclick = () => cancelOrders(openOrders().map((o) => o.id));
  [...$("tabs").children].forEach((d) => (d.onclick = () => showTab(d.dataset.tab)));
  document.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => { S.mode = b.dataset.mode; document.querySelectorAll("[data-mode]").forEach((x) => x.classList.toggle("on", x === b)); }));
  $("s_save").onclick = saveSettings;
  $("feerefresh").onclick = () => { toast("Fetching fees from Tradier ..."); reconcileFees(true); };
  $("dayprev").onclick = () => stepDay(-1); $("daynext").onclick = () => stepDay(1);
  let sx = null, sy = null;                                   // swipe left/right on the PnL tab
  $("p-fee").addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  $("p-fee").addEventListener("touchend", (e) => {
    if (sx === null) return; const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy; sx = null;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 45) stepDay(dx > 0 ? -1 : 1);   // swipe right = earlier day
  }, { passive: true });
  let lastBack = 0;
  window.onBack = () => { if (st.tab !== "trade") return showTab("trade"); if (Date.now() - lastBack < 2000) { if (NATIVE) Native.exitApp(); } else { lastBack = Date.now(); toast("Press back again to exit"); } };
  window.onAppResume = () => { checkConn(); tickOrders(); tickBrokerPos(); setTimeout(() => reconcileFees(), 3000); };
}

// ------------------------------------------------------------------ start
loadLedger(); wire(); fillSettings(); renderHdr(); renderPositions(); renderOrders();
if (NATIVE) Native.keepScreenOn(!!S.screen);
log(`Tradier Options mobile v${APP_VERSION} - ${S.mode.toUpperCase()} - open positions ${Object.keys(L.positions).length}, working orders ${openOrders().length}`);
if (!S.token && S.mode !== "demo") { toast("Enter your Tradier token in SETTINGS", 4000); showTab("set"); }
checkConn(); loadTicker(st.ticker); tickBrokerPos();
setInterval(tickQuotes, 1000);
setInterval(tickOrders, 1000);
setInterval(tickBrokerPos, 5000);
setInterval(() => { if (!document.hidden) checkConn(); }, 10000);
setInterval(renderHdr, 1000);
setTimeout(() => reconcileFees(), 4000);
setInterval(() => { if (!document.hidden) reconcileFees(); }, 120000);      // pick up actual fees every 2 min
