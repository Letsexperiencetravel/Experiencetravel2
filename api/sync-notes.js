// Vercel serverless function: /api/sync-notes
// Saves shared trip notes on behalf of ANYONE on the trip (owner or invited person).
// Needed because the database blocks invited people from updating the owner's shared_trips row.
// Required environment variables (already set for notify-trip):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (req.method === 'GET') {
    return res.status(200).json({ deployed: true, build: 'sync-2026-12-15-a', SUPABASE_URL: !!SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: !!SUPABASE_SERVICE_ROLE_KEY });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return res.status(500).json({ error: 'not_configured' });

  try {
    const jwt = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!jwt) return res.status(401).json({ error: 'auth' });
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const token = String(body.token || '').slice(0, 80);
    const notes = body.notes;
    if (!token || !notes || typeof notes !== 'object') return res.status(400).json({ error: 'bad_request' });
    if (JSON.stringify(notes).length > 200000) return res.status(413).json({ error: 'too_large' });

    const sb = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY };
    const uRes = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + jwt } });
    if (!uRes.ok) return res.status(401).json({ error: 'auth' });
    const user = await uRes.json();
    const me = String(user.email || '').toLowerCase();

    const tRes = await fetch(SUPABASE_URL + '/rest/v1/shared_trips?token=eq.' + encodeURIComponent(token) + '&select=token,owner_id,people,shared_notes', { headers: sb });
    const rows = tRes.ok ? await tRes.json() : [];
    const trip = rows && rows[0];
    if (!trip) return res.status(404).json({ error: 'not_found' });

    let people = [];
    try { people = typeof trip.people === 'string' ? JSON.parse(trip.people || '[]') : (trip.people || []); } catch (e) {}
    const allowed = trip.owner_id === user.id || people.some((p) => String(p.email || '').toLowerCase() === me);
    if (!allowed) return res.status(403).json({ error: 'forbidden' });

    // Keep the newest version if two people save at nearly the same time
    let cur = trip.shared_notes;
    try { if (typeof cur === 'string') cur = JSON.parse(cur || '{}'); } catch (e) { cur = {}; }
    const curTs = (cur && cur.updatedAt) || 0;
    if (curTs && notes.updatedAt && notes.updatedAt < curTs) {
      return res.status(200).json({ ok: true, written: false, reason: 'newer_exists' });
    }

    const w = await fetch(SUPABASE_URL + '/rest/v1/shared_trips?token=eq.' + encodeURIComponent(token), {
      method: 'PATCH',
      headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }, sb),
      body: JSON.stringify({ shared_notes: notes }),
    });
    if (!w.ok) return res.status(500).json({ error: 'write_failed', status: w.status });
    return res.status(200).json({ ok: true, written: true });
  } catch (e) {
    return res.status(500).json({ error: 'server', message: String(e && e.message || e) });
  }
};
