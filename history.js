// Read-only: hands the app the market snapshots and results the collector saved. Nothing private in here.
module.exports = async (req, res) => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) return res.status(500).json({ error: 'Supabase settings missing' });
  const days = Math.min(60, Math.max(1, Number(req.query && req.query.days) || 14));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const get = async (table, select, order, filter) => {
    const rows = [];
    for (let page = 0; page < 8; page++) {
      const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/${table}?select=${select}&${filter}&order=${order}&limit=1000&offset=${page * 1000}`, {
        headers: { apikey: process.env.SUPABASE_SERVICE_KEY, authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` }, signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`supabase ${r.status}`);
      const part = await r.json();
      rows.push(...part);
      if (part.length < 1000) break;
    }
    return rows;
  };
  try {
    const [snaps, outcomes] = await Promise.all([
      get('snaps', 't,ticker,close_time,strike,yes_bid,yes_ask,btc,kraken,bitstamp,imb', 't.asc', `t=gte.${since}&ticker=not.is.null`),
      get('outcomes', 'ticker,close_time,strike,result', 'close_time.asc', `close_time=gte.${since}`),
    ]);
    res.setHeader('cache-control', 's-maxage=60, stale-while-revalidate=300');
    res.status(200).json({ snaps, outcomes });
  } catch (e) { res.status(502).json({ error: String(e.message).slice(0, 200) }); }
};
