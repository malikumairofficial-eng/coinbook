// CoinBook alert server: all the logic lives here so it can be tested without Netlify.
// Everything that touches the outside world (storage, fetch, clock, env) is passed in.

const BINANCE_HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api1.binance.com'];
const SYM_RE = /^[A-Z0-9]{2,12}$/;
const TIMEOUT_MS = 6000;
export const CHECK_EVERY_MIN = 5; // keep in step with the cron line in check-prices.mjs

const pkr = new Intl.NumberFormat('en-PK', { maximumFractionDigits: 0 });
const pkr2 = new Intl.NumberFormat('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pkr4 = new Intl.NumberFormat('en-PK', { maximumSignificantDigits: 4 });
export function fmt(n) {
  if (!Number.isFinite(n)) return '?';
  const a = Math.abs(n);
  return a >= 1000 ? pkr.format(n) : a >= 1 ? pkr2.format(n) : a === 0 ? '0' : pkr4.format(n);
}
const sgn = n => (n > 1e-9 ? '+' : n < -1e-9 ? '-' : '');
const fmtPct = p => sgn(p) + Math.abs(p).toFixed(Math.abs(p) >= 100 ? 0 : 1) + '%';

/* ---------- config ---------- */
export function cleanConfig(body) {
  const n = v => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; };
  const rules = (Array.isArray(body && body.rules) ? body.rules : []).slice(0, 100).map(r => ({
    sym: String((r && r.sym) || '').toUpperCase(), buyPkr: n(r && r.buyPkr),
    tpPct: n(r && r.tpPct), tpPrice: n(r && r.tpPrice), slPrice: n(r && r.slPrice),
  })).filter(r => SYM_RE.test(r.sym) && r.buyPkr > 0 && (r.tpPct || r.tpPrice || r.slPrice));
  return { rules, rateMode: body && body.rateMode === 'manual' ? 'manual' : 'auto', manualRate: n(body && body.manualRate) };
}
const sameConfig = (a, b) => !!a && !!b && JSON.stringify({ r: a.rules, m: a.rateMode, x: a.manualRate }) === JSON.stringify({ r: b.rules, m: b.rateMode, x: b.manualRate });

export function levelsFor(r) {
  const L = [];
  if (r.tpPct > 0) L.push({ key: 'tpPct', dir: 'up', level: r.buyPkr * (1 + r.tpPct / 100), label: 'profit reaches ' + r.tpPct + '%' });
  if (r.tpPrice > 0) L.push({ key: 'tpPrice', dir: 'up', level: r.tpPrice, label: 'price reaches PKR ' + fmt(r.tpPrice) });
  if (r.slPrice > 0) L.push({ key: 'slPrice', dir: 'down', level: r.slPrice, label: 'price falls to PKR ' + fmt(r.slPrice) });
  return L;
}

/* ---------- prices ---------- */
async function getJson(fetchFn, url) {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
  return res.json();
}
// Binance first (three hosts), then OKX for anything still missing if Binance could not be reached.
export async function fetchPrices(syms, fetchFn = fetch) {
  const need = [...new Set(syms)].filter(s => s !== 'USDT');
  const prices = {}; const errors = []; let source = '';
  if (syms.includes('USDT')) prices.USDT = 1;
  if (!need.length) return { prices, errors, missing: [], source: 'none' };
  for (const host of BINANCE_HOSTS) {
    try {
      const q = encodeURIComponent(JSON.stringify(need.map(s => s + 'USDT')));
      const arr = await getJson(fetchFn, host + '/api/v3/ticker/price?symbols=' + q);
      for (const t of arr) { const v = parseFloat(t.price); if (v > 0) prices[t.symbol.slice(0, -4)] = v; }
      source = new URL(host).hostname; break;
    } catch (e) {
      if (e.status === 400) { // one symbol is not a Binance market: ask one by one
        const rs = await Promise.allSettled(need.map(s => getJson(fetchFn, host + '/api/v3/ticker/price?symbol=' + s + 'USDT')));
        rs.forEach((r, i) => { if (r.status === 'fulfilled') { const v = parseFloat(r.value.price); if (v > 0) prices[need[i]] = v; } });
        source = new URL(host).hostname; break;
      }
      errors.push(new URL(host).hostname + ' ' + e.message);
    }
  }
  if (!source) { // Binance unreachable from the server: use OKX so alerts still work
    const left = need.filter(s => prices[s] === undefined);
    const rs = await Promise.allSettled(left.map(s => getJson(fetchFn, 'https://www.okx.com/api/v5/market/ticker?instId=' + s + '-USDT')));
    rs.forEach((r, i) => { if (r.status === 'fulfilled') { const v = parseFloat(r.value && r.value.data && r.value.data[0] && r.value.data[0].last); if (v > 0) prices[left[i]] = v; } });
    if (Object.keys(prices).some(k => k !== 'USDT')) source = 'okx.com (Binance unreachable)';
    else errors.push('okx.com unreachable');
  }
  return { prices, errors, missing: need.filter(s => prices[s] === undefined), source };
}
async function getRate(cfg, state, fetchFn, now) {
  if (cfg.rateMode === 'manual' && cfg.manualRate > 0) return cfg.manualRate;
  if (state.rate && now - state.rate.at < 30 * 60 * 1000) return state.rate.value;
  try {
    const j = await getJson(fetchFn, 'https://open.er-api.com/v6/latest/USD');
    if (j && j.rates && j.rates.PKR > 0) { state.rate = { value: j.rates.PKR, at: now }; return state.rate.value; }
  } catch { /* fall through */ }
  return (state.rate && state.rate.value) || cfg.manualRate || 285;
}

/* ---------- telegram ---------- */
export async function sendTelegram(env, text, fetchFn = fetch) {
  const token = env.TELEGRAM_BOT_TOKEN, chat = env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return { ok: false, error: 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set on the server.' };
  try {
    const res = await fetchFn('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chat).trim(), text }), signal: AbortSignal.timeout(8000) });
    if (res.ok) return { ok: true };
    const j = await res.json().catch(() => ({}));
    return { ok: false, error: 'Telegram refused it: ' + (j.description || 'HTTP ' + res.status) };
  } catch { return { ok: false, error: 'Could not reach Telegram.' }; }
}

/* ---------- the check ---------- */
const nearly = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-9 + 1e-12;
export function evaluate(rules, prices, rate, fired) {
  const messages = [], resets = [];
  for (const r of rules) {
    const usdt = prices[r.sym]; if (!(usdt > 0)) continue;
    const price = usdt * rate, pct = (price / r.buyPkr - 1) * 100, newly = { up: [], down: [] };
    for (const L of levelsFor(r)) {
      const k = r.sym + '|' + L.key, was = fired[k] !== undefined && nearly(fired[k], L.level);
      const hit = L.dir === 'up' ? price >= L.level : price <= L.level;
      const reset = L.dir === 'up' ? price < L.level * 0.98 : price > L.level * 1.02;
      if (fired[k] !== undefined && !was) resets.push(k); // user changed this level: treat as new
      if (hit && !was) newly[L.dir].push({ k, level: L.level, label: L.label });
      else if (reset && fired[k] !== undefined) resets.push(k);
    }
    for (const dir of ['up', 'down']) {
      if (!newly[dir].length) continue;
      messages.push({ sym: r.sym, kind: dir === 'up' ? 'target' : 'stop', keys: newly[dir].map(x => ({ k: x.k, level: x.level })),
        text: (dir === 'up' ? r.sym + ' reached your target' : r.sym + ' hit your stop level') + '\n' +
          r.sym + ' is PKR ' + fmt(price) + ' now, ' + fmtPct(pct) + ' against your buy price of PKR ' + fmt(r.buyPkr) +
          '. Your rule: ' + newly[dir].map(x => x.label).join(' and ') + '.' });
    }
  }
  return { messages, resets };
}

export async function checkOnce({ store, env, fetchFn = fetch, now = Date.now() }) {
  const cfg = await store.get('config', { type: 'json' });
  const state = (await store.get('state', { type: 'json' })) || {};
  state.fired = state.fired || {}; state.fails = state.fails || 0;
  const out = { rules: 0, sent: 0, note: '' };
  state.lastCheck = now;
  if (!cfg || !cfg.rules || !cfg.rules.length) {
    state.lastOk = now; state.lastError = ''; out.note = 'no rules';
    await store.setJSON('state', state); return out;
  }
  out.rules = cfg.rules.length;
  const { prices, errors, missing, source } = await fetchPrices(cfg.rules.map(r => r.sym), fetchFn);
  const gotAny = Object.keys(prices).some(k => k !== 'USDT');
  if (!gotAny) {
    state.fails += 1; state.lastError = 'Could not get prices: ' + (errors.join('; ') || 'no data');
    if (state.fails >= 3 && !state.failNotified) {
      const t = await sendTelegram(env, 'CoinBook warning\nThe server could not fetch coin prices for the last ' + state.fails * CHECK_EVERY_MIN + ' minutes, so alerts are paused. It keeps trying.', fetchFn);
      if (t.ok) state.failNotified = true;
    }
    await store.setJSON('state', state); out.note = 'prices failed'; return out;
  }
  if (state.failNotified) {
    const t = await sendTelegram(env, 'CoinBook\nPrice checks are working again.', fetchFn);
    if (t.ok) state.failNotified = false;
  }
  state.fails = 0; state.source = source; state.lastOk = now;
  state.lastError = missing.length ? 'No Binance price for ' + missing.join(', ') + ' (check the symbol).' : '';
  const rate = await getRate(cfg, state, fetchFn, now);
  state.rateUsed = rate;
  const { messages, resets } = evaluate(cfg.rules, prices, rate, state.fired);
  resets.forEach(k => { delete state.fired[k]; });
  for (const m of messages) {
    const t = await sendTelegram(env, m.text, fetchFn);
    if (t.ok) { m.keys.forEach(x => { state.fired[x.k] = x.level; }); out.sent += 1; }
    else state.lastError = t.error; // not marked as fired, so the next check tries again
  }
  const live = new Set(cfg.rules.flatMap(r => levelsFor(r).map(L => r.sym + '|' + L.key)));
  Object.keys(state.fired).forEach(k => { if (!live.has(k)) delete state.fired[k]; });
  await store.setJSON('state', state);
  return out;
}

/* ---------- http endpoint used by the app ---------- */
function safeEqual(a, b) {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
export async function handleSync(req, { store, env, fetchFn = fetch, now = Date.now() }) {
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  const key = env.SYNC_KEY;
  if (!key || key.length < 12) return json({ ok: false, error: 'SYNC_KEY is not set on the server. Add it in Netlify (at least 12 characters), then redeploy.' }, 503);
  if (!safeEqual(req.headers.get('x-sync-key') || '', key)) return json({ ok: false, error: 'Wrong sync key.' }, 401);
  const telegram = !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
  if (req.method === 'GET') {
    const cfg = await store.get('config', { type: 'json' }), st = (await store.get('state', { type: 'json' })) || {};
    return json({ ok: true, rules: cfg && cfg.rules ? cfg.rules.length : 0, telegram, everyMinutes: CHECK_EVERY_MIN,
      lastCheck: st.lastCheck || 0, lastOk: st.lastOk || 0, lastError: st.lastError || '', source: st.source || '' });
  }
  if (req.method === 'POST') {
    const text = await req.text();
    if (text.length > 200000) return json({ ok: false, error: 'Too much data.' }, 413);
    let body; try { body = JSON.parse(text); } catch { return json({ ok: false, error: 'Bad request.' }, 400); }
    if (body && body.action === 'test') {
      const t = await sendTelegram(env, 'CoinBook test\nThe server can reach you on Telegram. Alerts will arrive here.', fetchFn);
      return json({ ok: t.ok, error: t.error || '', telegram });
    }
    const next = cleanConfig(body), prev = await store.get('config', { type: 'json' });
    if (sameConfig(prev, next)) return json({ ok: true, changed: false, rules: next.rules.length, telegram });
    await store.setJSON('config', { ...next, savedAt: now });
    let checked = null;
    try { checked = await checkOnce({ store, env, fetchFn, now }); } catch { /* the scheduled check will retry */ }
    return json({ ok: true, changed: true, rules: next.rules.length, telegram, checked });
  }
  return json({ ok: false, error: 'Method not allowed.' }, 405);
}
