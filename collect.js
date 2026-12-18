// Runs every few minutes (called by Supabase, see supabase-setup.sql).
// Saves a snapshot of Bitcoin, the other coins, the order book, other exchanges and Kalshi's prices,
// and copies in the official results of settled Kalshi 15-minute markets.
const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'PAXG'];
const CB = 'https://api.exchange.coinbase.com', KA = 'https://api.elections.kalshi.com/trade-api/v2';

const getJSON = async url => {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'next-candle-collector' }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
};
const cents = (dollars, c) => (dollars != null && dollars !== '' ? Math.round(Number(dollars) * 100) : c ?? null);

async function sb(path, method, body, extra = {}) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: process.env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`supabase ${r.status} ${await r.text()}`);
}

module.exports = async (req, res) => {
  if (!process.env.COLLECT_SECRET || req.headers['x-collect-secret'] !== process.env.COLLECT_SECRET) return res.status(401).json({ error: 'wrong secret' });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'Supabase settings missing' });

  const [tick, book, kraken, bitstamp, k15, kh, settled] = await Promise.allSettled([
    Promise.all(COINS.map(c => getJSON(`${CB}/products/${c}-USD/ticker`).then(d => [c, Number(d.price)]).catch(() => [c, null]))),
    getJSON(`${CB}/products/BTC-USD/book?level=2`),
    getJSON('https://api.kraken.com/0/public/Ticker?pair=XBTUSD'),
    getJSON('https://www.bitstamp.net/api/v2/ticker/btcusd/'),
    getJSON(`${KA}/markets?series_ticker=KXBTC15M&status=open&limit=10`),
    getJSON(`${KA}/markets?series_ticker=KXBTCD&status=open&limit=1000`),
    getJSON(`${KA}/markets?series_ticker=KXBTC15M&status=settled&limit=100`),
  ]);
  const out = { snap: false, outcomes: 0, errors: [] };
  for (const [name, r] of Object.entries({ tick, book, kraken, bitstamp, k15, kh, settled })) if (r.status === 'rejected') out.errors.push(`${name}: ${String(r.reason).slice(0, 120)}`);

  const px = tick.status === 'fulfilled' ? Object.fromEntries(tick.value.filter(([, v]) => v > 0)) : {};
  let imb = null;
  if (book.status === 'fulfilled') {
    const sum = a => a.slice(0, 20).reduce((t, r) => t + Number(r[1]), 0), b = sum(book.value.bids), a = sum(book.value.asks);
    if (a + b > 0) imb = b / (a + b);
  }
  const num = v => (v > 0 ? v : null);
  const now = Date.now();
  let m = null;
  if (k15.status === 'fulfilled') m = (k15.value.markets || []).filter(x => Date.parse(x.close_time) > now).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time))[0] || null;
  let hourly = null;
  if (kh.status === 'fulfilled' && px.BTC) {
    const ms = (kh.value.markets || []).filter(x => Date.parse(x.close_time) > now);
    if (ms.length) {
      const close = Math.min(...ms.map(x => Date.parse(x.close_time)));
      const rows = ms.filter(x => Date.parse(x.close_time) === close)
        .map(x => [Number(x.floor_strike) || Number(((x.ticker || '').match(/-T([\d.]+)$/) || [])[1]), cents(x.yes_ask_dollars, x.yes_ask), cents(x.yes_bid_dollars, x.yes_bid)])
        .filter(r => r[0] > 0).sort((a, b) => Math.abs(a[0] - px.BTC) - Math.abs(b[0] - px.BTC)).slice(0, 9);
      hourly = { close: new Date(close).toISOString(), rows };
    }
  }
  try {
    if (px.BTC) {
      await sb('snaps', 'POST', {
        ticker: m ? m.ticker : null, close_time: m ? m.close_time : null, strike: m ? Number(m.floor_strike) || null : null,
        yes_bid: m ? cents(m.yes_bid_dollars, m.yes_bid) : null, yes_ask: m ? cents(m.yes_ask_dollars, m.yes_ask) : null,
        btc: px.BTC, px, kraken: kraken.status === 'fulfilled' ? num(Number(Object.values(kraken.value.result)[0].c[0])) : null,
        bitstamp: bitstamp.status === 'fulfilled' ? num(Number(bitstamp.value.last)) : null, imb, hourly,
      }, { prefer: 'return=minimal' });
      out.snap = true;
    }
  } catch (e) { out.errors.push(String(e.message).slice(0, 200)); }
  try {
    if (settled.status === 'fulfilled') {
      const rows = (settled.value.markets || []).filter(x => x.ticker && (x.result === 'yes' || x.result === 'no'))
        .map(x => ({ ticker: x.ticker, close_time: x.close_time, strike: Number(x.floor_strike) || null, result: x.result }));
      if (rows.length) { await sb('outcomes?on_conflict=ticker', 'POST', rows, { prefer: 'resolution=merge-duplicates,return=minimal' }); out.outcomes = rows.length; }
    }
  } catch (e) { out.errors.push(String(e.message).slice(0, 200)); }
  res.status(out.snap ? 200 : 502).json(out);
};
