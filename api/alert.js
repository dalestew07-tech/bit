// Runs every minute (called by Supabase, see alert-setup.sql) and sends phone notifications through the free ntfy app.
// Vercel settings: COLLECT_SECRET (you have it), NTFY_TOPIC (your private topic name).
// Optional: MOVE_USD (default 15), NTFY_TOKEN (only if ntfy starts refusing messages).
// Spike forecast and lead/lag maths. Pure functions, shared by the page and api/alert.js.
var SP = (() => {
  const DAY = 86400, S15 = 900, WARN = 0.35, BIG = 0.9;
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const median = a => { const b = [...a].sort((x, y) => x - y); return b.length ? b[b.length >> 1] : 0; };
  const rng = c => Math.max((c.h - c.l) / c.o, 2e-5);

  // Least squares with a small ridge.
  function ols(X, Y) {
    const k = X[0].length, A = Array.from({ length: k }, () => new Float64Array(k + 1));
    for (let i = 0; i < X.length; i++) for (let a = 0; a < k; a++) { for (let b = 0; b < k; b++) A[a][b] += X[i][a] * X[i][b]; A[a][k] += X[i][a] * Y[i]; }
    for (let a = 0; a < k; a++) A[a][a] += 1e-3 * X.length * (a ? 0.01 : 1e-6) + 1e-9;
    for (let a = 0; a < k; a++) {
      let p = a; for (let r = a + 1; r < k; r++) if (Math.abs(A[r][a]) > Math.abs(A[p][a])) p = r;
      [A[a], A[p]] = [A[p], A[a]];
      for (let r = 0; r < k; r++) if (r !== a) { const f = A[r][a] / A[a][a]; for (let c = a; c <= k; c++) A[r][c] -= f * A[a][c]; }
    }
    return A.map((r, i) => r[k] / r[i]);
  }
  // What is known at the start of window T: how wild the last 15 min, 1 h, 6 h and 24 h were, volume, and this time of day on past days.
  function row(m, T) {
    const r = [], v = [];
    for (let i = 1; i <= 96; i++) { const c = m.get(T - i * S15); if (c && c.h != null) { r.push([i, rng(c)]); v.push([i, c.v || 0]); } }
    if (r.length < 80 || r[0][0] !== 1) return null;
    const upto = (a, n) => mean(a.filter(x => x[0] <= n).map(x => x[1])), day = upto(r, 96), tod = [];
    for (let d = 1; d <= 14; d++) for (const k of [-1, 0, 1]) { const c = m.get(T - d * DAY + k * S15); if (c && c.h != null) tod.push(rng(c)); }
    const lv = Math.log((v[0][1] + 1e-9) / (upto(v, 96) + 1e-9));
    return [1, Math.log(r[0][1]), Math.log(upto(r, 4)), Math.log(upto(r, 24)), Math.log(day), Math.max(-3, Math.min(3, lv)), tod.length ? Math.log(mean(tod) / day) : 0];
  }
  function train(rows) {
    if (rows.length < 300) return null;
    const w = ols(rows.map(r => r.x), rows.map(r => r.y)), res = rows.map(r => r.y - r.x.reduce((s, v, i) => s + v * w[i], 0)).sort((a, b) => a - b);
    const ys = rows.map(r => r.y).sort((a, b) => a - b);
    return { w, res, thr: ys[Math.floor(ys.length * BIG)] };
  }
  function prob(fit, x) {
    const need = fit.thr - x.reduce((s, v, i) => s + v * fit.w[i], 0);
    let lo = 0, hi = fit.res.length; while (lo < hi) { const m = (lo + hi) >> 1; if (fit.res[m] > need) hi = m; else lo = m + 1; }
    return { p: 1 - lo / fit.res.length, typical: Math.exp(x.reduce((s, v, i) => s + v * fit.w[i], 0)), big: Math.exp(fit.thr) };
  }
  function rowsOf(m) {
    const out = [];
    for (const T of [...m.keys()].sort((a, b) => a - b)) { const c = m.get(T); if (c.h == null) continue; const x = row(m, T); if (x) out.push({ T, x, y: Math.log(rng(c)) }); }
    return out;
  }
  // Forecast for the window starting at T, using only finished candles before it.
  function forecast(m, T, rows) {
    const fit = train((rows || rowsOf(m)).filter(r => r.T < T)), x = row(m, T);
    return fit && x ? { T, ...prob(fit, x), n: fit.res.length } : null;
  }
  // Replay: refit once a day on earlier windows only.
  function replay(m, rows) {
    const R = rows || rowsOf(m), calls = [];
    let fit = null, next = 0;
    for (let i = 960; i < R.length; i++) {
      if (R[i].T >= next || !fit) { fit = train(R.slice(0, i)); next = R[i].T + DAY; }
      const f = prob(fit, R[i].x);
      calls.push({ T: R[i].T, p: f.p, hit: R[i].y >= fit.thr });
    }
    const w = calls.filter(c => c.p >= WARN), hits = calls.filter(c => c.hit);
    return { n: calls.length, base: calls.length ? hits.length / calls.length : null, warned: w.length, right: w.filter(c => c.hit).length, big: hits.length, days: calls.length / 96, warnedT: new Set(w.map(c => c.T)) };
  }

  // Does `coin` move before `btc`? Takes out the part of the coin's move it shared with Bitcoin, then checks
  // whether what is left lines up with Bitcoin's NEXT candle. Extreme candles are capped so one can't decide it.
  function lead(btc, coin, step, keep) {
    const q = [];
    for (const t of [...btc.keys()].sort((a, b) => a - b)) {
      if (keep && !keep(t + step)) continue;
      const b0 = btc.get(t - step), b1 = btc.get(t), b2 = btc.get(t + step), c0 = coin.get(t - step), c1 = coin.get(t);
      if (b0 && b1 && b2 && c0 && c1) q.push([Math.log(c1.c / c0.c), Math.log(b1.c / b0.c), Math.log(b2.c / b1.c)]);
    }
    if (q.length < 100) return null;
    const cap = j => { const m = mean(q.map(r => r[j])), s = Math.sqrt(mean(q.map(r => (r[j] - m) ** 2))) || 1e-12; return q.map(r => Math.max(-3 * s, Math.min(3 * s, r[j] - m))); };
    const C = cap(0), B = cap(1), N = cap(2), dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0), beta = dot(C, B) / (dot(B, B) || 1e-18);
    const e = C.map((v, i) => v - beta * B[i]);
    const z = (a, b) => dot(a, b) / Math.sqrt((dot(a, a) || 1e-18) * (dot(b, b) || 1e-18)) * Math.sqrt(a.length), h = e.length >> 1;
    const sd = Math.sqrt(dot(e, e) / e.length), all = z(e, N), z1 = z(e.slice(0, h), N.slice(0, h)), z2 = z(e.slice(h), N.slice(h));
    let n = 0, ok = 0; e.forEach((v, i) => { if (Math.abs(v) >= 1.5 * sd && N[i]) { n++; if (Math.sign(v) === Math.sign(N[i])) ok++; } });
    return { n: q.length, z: all, real: all >= 3.3 && z1 >= 1 && z2 >= 1, beta, pass: dot(e, N) / (dot(e, e) || 1e-18), sd, jumps: n, right: ok };
  }
  // One-minute version: is a proven leader jumping right now, before Bitcoin has followed?
  function leadNow(btc, coins, now) {
    const T = Math.floor(now / 60) * 60 - 60, out = [];
    for (const [sym, m] of Object.entries(coins)) {
      const s = lead(btc, m, 60); if (!s) continue;
      const b0 = btc.get(T - 60), b1 = btc.get(T), c0 = m.get(T - 60), c1 = m.get(T);
      const e = b0 && b1 && c0 && c1 ? Math.log(c1.c / c0.c) - s.beta * Math.log(b1.c / b0.c) : 0;
      out.push({ sym, ...s, jump: e, fire: s.real && Math.abs(e) >= 2 * s.sd, dir: e >= 0 ? 1 : -1, expect: s.pass * e });
    }
    return out.sort((a, b) => b.z - a.z);
  }
  // Size of a normal minute, to tell a huge move from an ordinary one.
  function minuteSize(btc) { return median([...btc.values()].map(c => Math.abs(c.c - c.o))); }
  const huge = (d, usual) => usual > 0 && Math.abs(d) >= 5 * usual;
  return { WARN, forecast, replay, rowsOf, lead, leadNow, minuteSize, huge, median };
})();

const CB = 'https://api.exchange.coinbase.com', COINS = ['ETH', 'SOL', 'XRP', 'DOGE', 'LINK'];
const get = async path => {
  const r = await fetch(CB + path, { headers: { accept: 'application/json', 'user-agent': 'next-candle-alerts' }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`coinbase ${r.status}`);
  return r.json();
};
const toMap = (rows, before) => new Map(rows.filter(r => r[0] < before).map(r => [Number(r[0]), { l: +r[1], h: +r[2], o: +r[3], c: +r[4], v: +r[5] }]));
const money = v => '$' + Math.round(v).toLocaleString('en-US');
const auth = () => (process.env.NTFY_TOKEN ? { authorization: `Bearer ${process.env.NTFY_TOKEN}` } : {});
const memory = [];

async function recent() { // what was already sent, so the same news isn't sent twice
  try {
    const r = await fetch(`https://ntfy.sh/${process.env.NTFY_TOPIC}/json?poll=1&since=15m`, { headers: auth(), signal: AbortSignal.timeout(4000) });
    if (!r.ok) return memory;
    return (await r.text()).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(m => m.event === 'message').map(m => ({ t: m.time, tags: m.tags || [] }));
  } catch { return memory; }
}
async function push(title, message, priority, tags) {
  const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'content-type': 'application/json', ...auth() }, body: JSON.stringify({ topic: process.env.NTFY_TOPIC, title, message, priority, tags }), signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`ntfy ${r.status}`);
  memory.push({ t: Date.now() / 1000, tags }); while (memory.length > 50) memory.shift();
}

module.exports = async (req, res) => {
  if (!process.env.COLLECT_SECRET || req.headers['x-collect-secret'] !== process.env.COLLECT_SECRET) return res.status(401).json({ error: 'wrong secret' });
  if (!process.env.NTFY_TOPIC) return res.status(500).json({ error: 'NTFY_TOPIC missing' });
  const out = { sent: [], errors: [] }, MOVE = Number(process.env.MOVE_USD) || 15;
  const send = async (...a) => { try { await push(...a); out.sent.push(a[0]); } catch (e) { out.errors.push(String(e.message)); } };
  if (/[?&]test=1/.test(req.url || '')) { await send('Next Candle alerts are on', 'This is a test. Real alerts will look like this.', 4, ['bell']); return res.status(out.errors.length ? 502 : 200).json(out); }

  const now = Math.floor(Date.now() / 1000), minute = Math.floor(now / 60) * 60;
  const [tick, m1, ...alts] = await Promise.allSettled([get('/products/BTC-USD/ticker'), get('/products/BTC-USD/candles?granularity=60'), ...COINS.map(c => get(`/products/${c}-USD/candles?granularity=60`))]);
  if (tick.status === 'rejected' || m1.status === 'rejected') { out.errors.push(String((tick.reason || m1.reason).message)); return res.status(502).json(out); }
  const price = Number(tick.value.price), btc = toMap(m1.value, minute), usual = SP.minuteSize(btc), past = btc.get(minute - 60);
  const sent = await recent(), since = (tag, secs) => sent.some(m => m.tags.includes(tag) && now - m.t < secs);

  // 1. Fast move over about the last minute.
  if (past && price > 0) {
    const d = price - past.o, up = d > 0, big = SP.huge(d, usual), dir = up ? 'up' : 'down';
    out.move = Math.round(d);
    if (Math.abs(d) >= MOVE && !since(`${big ? 'huge' : 'move'}-${dir}`, big ? 170 : 590) && !(!big && since(`huge-${dir}`, 590))) {
      await send(`${big ? 'HUGE move' : 'Move'} ${dir} ${up ? '+' : '-'}${money(Math.abs(d))}`, `${money(past.o)} to ${money(price)} in about a minute. A normal minute is ${money(usual)}.`, big ? 5 : 2, [up ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend', `${big ? 'huge' : 'move'}-${dir}`]);
    }
  }
  // 2. A coin that has been leading Bitcoin just jumped.
  const coins = Object.fromEntries(COINS.map((c, i) => [c, alts[i]]).filter(([, r]) => r.status === 'fulfilled').map(([c, r]) => [c, toMap(r.value, minute)]));
  const lead = SP.leadNow(btc, coins, now).find(l => l.fire);
  if (lead && !since('lead', 590)) await send(`Heads up: ${lead.sym} ${lead.dir > 0 ? 'jumped' : 'dropped'} first`, `Bitcoin hasn't followed yet. Over the last 5 hours Bitcoin went the same way next minute after ${lead.right} of ${lead.jumps} jumps like this.`, 4, ['eyes', 'lead']);
  // 3. Once per 15-minute window: is a big move likely?
  if (Math.floor(now / 60) % 15 === 1) {
    try {
      const T = Math.floor(now / 900) * 900, parts = await Promise.all([0, 1, 2, 3].map(i => get(`/products/BTC-USD/candles?granularity=900&start=${new Date((T - (300 * (i + 1) - 1) * 900) * 1000).toISOString()}&end=${new Date((T - 300 * i * 900) * 1000).toISOString()}`)));
      const f = SP.forecast(toMap(parts.flat(), T), T);
      out.spike = f && Math.round(f.p * 100);
      if (f && f.p >= SP.WARN && !since('spike', 800)) await send(`Spike warning: ${Math.round(f.p * 100)}% chance`, `A big swing (${money(f.big * price)}+) is more likely than usual before ${new Date((T + 900) * 1000).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' })}. Normal is about 10%. Direction is not known.`, 4, ['warning', 'spike']);
    } catch (e) { out.errors.push(String(e.message)); }
  }
  res.status(200).json(out);
};
