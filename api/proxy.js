// /api/proxy: signed-in, limited access to Anthropic.
// - Caller must be signed in (Supabase login token).
// - The server decides the model, tools and length. The browser only says "search" or "itinerary".
// - Free-search limit (1 per 24h) is enforced here, not on the phone.
// Env vars: ANTHROPIC_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
const Anthropic = require('@anthropic-ai/sdk');

const ORIGIN = 'https://letsexperiencetravel.com';
const KINDS = {
  search:    { model: 'claude-haiku-5-5',  max_tokens: 8000, maxChars: 30000, perHour: 6,  web: false },
  itinerary: { model: 'claude-haiku-5-5', max_tokens: 2500,  maxChars: 3000,  perHour: 40, web: false },
};

// Picks a model that actually exists on your Anthropic account (newest first), so a retired model name can never break the app again.
let _models = null, _modelsAt = 0;
async function liveModels(apiKey) {
  if (_models && Date.now() - _modelsAt < 6 * 3600 * 1000) return _models;
  try {
    const r = await fetch('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } });
    if (!r.ok) return _models || [];
    const j = await r.json();
    _models = (j.data || []).map((m) => m.id);
    _modelsAt = Date.now();
    return _models;
  } catch (e) { return _models || []; }
}
async function pickModel(apiKey, wanted) {
  const ids = await liveModels(apiKey);
  if (!ids.length || ids.includes(wanted)) return wanted;
  const fam = /haiku/.test(wanted) ? 'haiku' : 'sonnet';
  return ids.find((id) => id.includes(fam)) || wanted;
}
const hits = new Map(); // userId|kind -> [timestamps] (best effort per server instance)
function tooMany(key, max) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < 3600e3);
  if (list.length >= max) { hits.set(key, list); return true; }
  list.push(now); hits.set(key, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !ANTHROPIC_API_KEY) return res.status(500).json({ error: 'Server not configured' });

  try {
    // 1. Who is calling?
    const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!jwt) return res.status(401).json({ error: 'auth' });
    const uRes = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + jwt } });
    if (!uRes.ok) return res.status(401).json({ error: 'auth' });
    const user = await uRes.json();
    if (!user || !user.id) return res.status(401).json({ error: 'auth' });

    // 2. Check the request
    const { kind, messages } = req.body || {};
    const cfg = KINDS[kind];
    if (!cfg) return res.status(400).json({ error: 'bad_request' });
    const prompt = Array.isArray(messages) && messages[0] && messages[0].content;
    if (typeof prompt !== 'string' || !prompt.trim()) return res.status(400).json({ error: 'bad_request' });
    if (prompt.length > cfg.maxChars) return res.status(413).json({ error: 'too_long' });
    if (tooMany(user.id + '|' + kind, cfg.perHour)) return res.status(429).json({ error: 'rate' });

    // 3. Free-plan limit (1 search every 24 hours), checked against the database
    const sb = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY, 'Content-Type': 'application/json' };
    let refund = null;
    if (kind === 'search') {
      const pRes = await fetch(SUPABASE_URL + '/rest/v1/profiles?id=eq.' + encodeURIComponent(user.id) + '&select=is_pro,free_cnt,last_free_search', { headers: sb });
      const rows = pRes.ok ? await pRes.json() : [];
      const prof = rows[0] || null;
      if (!prof || !prof.is_pro) {
        const last = prof && prof.last_free_search ? new Date(prof.last_free_search).getTime() : 0;
        const hoursSince = (Date.now() - last) / 3600e3;
        if (last && hoursSince < 24) return res.status(429).json({ error: 'free_limit', hoursLeft: Math.max(1, Math.ceil(24 - hoursSince)) });
        const nowIso = new Date().toISOString();
        const prevCnt = (prof && prof.free_cnt) || 0;
        const prevLast = prof ? prof.last_free_search : null;
        const newCnt = prevCnt + 1;
        let done = false;
        if (prof) {
          const up = await fetch(SUPABASE_URL + '/rest/v1/profiles?id=eq.' + encodeURIComponent(user.id), {
            method: 'PATCH', headers: Object.assign({ Prefer: 'return=representation' }, sb),
            body: JSON.stringify({ free_cnt: newCnt, last_free_search: nowIso }) });
          done = up.ok;
        }
        if (!done) {
          const ins = await fetch(SUPABASE_URL + '/rest/v1/profiles', {
            method: 'POST', headers: Object.assign({ Prefer: 'resolution=merge-duplicates' }, sb),
            body: JSON.stringify({ id: user.id, email: user.email || '', free_cnt: newCnt, last_free_search: nowIso }) });
          if (!ins.ok) { console.error('proxy: could not record free search', ins.status); return res.status(500).json({ error: 'server' }); }
        }
        refund = { prevCnt, prevLast };
      }
    }

    // 4. Call Anthropic with settings chosen here, not by the browser
    try {
      const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
      const params = { model: cfg.model, max_tokens: cfg.max_tokens, messages: [{ role: 'user', content: prompt }] };
      if (cfg.web) params.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
      // if a model name is not available (404), try other current models in turn
      const FALLBACKS = { 'claude-sonnet-5-5': ['claude-sonnet-4-5', 'claude-opus-5-5'], 'claude-haiku-5-5': ['claude-haiku-4-5', 'claude-sonnet-5-5'] };
      const create = async (p) => {
        try { return await client.messages.create(p); }
        catch (e) {
          if (e && e.status === 404) {
            for (const m of (FALLBACKS[p.model] || [])) {
              try { return await client.messages.create(Object.assign({}, p, { model: m })); } catch (e2) { if (!(e2 && e2.status === 404)) throw e2; }
            }
            if (p.tools) { const q = Object.assign({}, p); delete q.tools; return await client.messages.create(q); }
          }
          throw e;
        }
      };
      params.model = await pickModel(ANTHROPIC_API_KEY, params.model);
      let response;
      try { response = await create(params); }
      catch (e1) {
        // one automatic retry for busy / rate-limited / temporary errors
        const stx = e1 && e1.status;
        if (stx === 429 || stx === 529 || (stx >= 500 && stx < 600)) { await new Promise(r => setTimeout(r, 2500)); response = await create(params); }
        else throw e1;
      }
      return res.status(200).json(response);
    } catch (err) {
      console.error('proxy: Anthropic error', err && (err.status || err.message));
      globalThis.__lastErr = { status: err && err.status, message: String((err && err.message) || err).slice(0, 300) };
      if (refund) { // the search failed, so give the free search back
        await fetch(SUPABASE_URL + '/rest/v1/profiles?id=eq.' + encodeURIComponent(user.id), {
          method: 'PATCH', headers: sb, body: JSON.stringify({ free_cnt: refund.prevCnt, last_free_search: refund.prevLast }) }).catch(() => {});
      }
      return res.status(502).json({ error: 'ai_failed', upstream_status: err && err.status || null, detail: String((err && err.message) || err).replace(/sk-[A-Za-z0-9_-]+/g,'').slice(0, 240) });
    }
  } catch (err) {
    console.error('proxy error:', err);
    return res.status(500).json({ error: 'server' });
  }
};
module.exports.config = { maxDuration: 60 };
