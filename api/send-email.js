// /api/send-email: sends the trip-invite and access-removed emails.
// - Caller must be signed in and must own the trip.
// - The email text is built HERE from a fixed template. The browser cannot send its own subject or body.
// - Invites can only go to people on that trip's list.
// Env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY
const ORIGIN = 'https://letsexperiencetravel.com';
const FROM = 'Experience Travel <noreply@letsexperiencetravel.com>';
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const hits = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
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

  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !RESEND_API_KEY) return res.status(500).json({ error: 'Server not configured' });

  try {
    const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!jwt) return res.status(401).json({ error: 'auth' });
    const uRes = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + jwt } });
    if (!uRes.ok) return res.status(401).json({ error: 'auth' });
    const user = await uRes.json();
    if (!user || !user.id) return res.status(401).json({ error: 'auth' });

    const { type, to, city, flag, token, note, perm } = req.body || {};
    const email = String(to || '').trim().toLowerCase();
    if (type !== 'invite' && type !== 'removal') return res.status(400).json({ error: 'bad_request' });
    if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email) || email.length > 254) return res.status(400).json({ error: 'bad_email' });
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(String(token || ''))) return res.status(400).json({ error: 'bad_token' });
    if (tooMany(user.id + '|h', 20, 3600e3) || tooMany(user.id + '|d', 60, 86400e3)) return res.status(429).json({ error: 'rate' });

    // The caller must own this trip
    const sb = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY };
    const tRes = await fetch(SUPABASE_URL + '/rest/v1/shared_trips?token=eq.' + encodeURIComponent(token) + '&select=owner_id,owner_name,city,flag,people', { headers: sb });
    const rows = tRes.ok ? await tRes.json() : [];
    const trip = rows[0];
    if (!trip) return res.status(404).json({ error: 'trip_not_found' });
    if (trip.owner_id !== user.id) return res.status(403).json({ error: 'not_owner' });

    let people = [];
    try { people = typeof trip.people === 'string' ? JSON.parse(trip.people || '[]') : (trip.people || []); } catch (e) {}
    if (type === 'invite' && !people.some((p) => String(p.email || '').toLowerCase() === email)) {
      return res.status(403).json({ error: 'not_on_trip' });
    }

    const plain = (v, n) => String(v == null ? '' : v).replace(/[\r\n<>]+/g, ' ').trim().slice(0, n);
    const cityName = esc(String(trip.city || city || 'a trip').slice(0, 80));
    const flagStr = esc(String(trip.flag || flag || '').slice(0, 16));
    const fromName = esc(String(trip.owner_name || (user.user_metadata && user.user_metadata.first_name) || 'Someone').slice(0, 40));
    const shareUrl = ORIGIN + '/share/' + token;
    let subject, html;
    if (type === 'invite') {
      const noteTxt = String(note || '').slice(0, 300);
      subject = plain(trip.owner_name || 'Someone', 40) + ' shared ' + plain(trip.flag || flag, 16) + ' ' + plain(trip.city || city || 'a trip', 80) + ' with you on Experience Travel';
      html = '<div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:20px">'
        + '<h2 style="color:#E535A0">' + flagStr + ' ' + fromName + ' shared ' + cityName + ' with you!</h2>'
        + (noteTxt ? '<p style="background:#f5f5f5;padding:12px;border-radius:8px;font-style:italic">"' + esc(noteTxt) + '"</p>' : '')
        + '<p>You have been given <strong>' + (perm === 'edit' ? 'edit access' : 'view access') + '</strong> to this trip plan.</p>'
        + '<a href="' + shareUrl + '" style="display:inline-block;padding:12px 24px;background:linear-gradient(135deg,#E535A0,#F5E420);color:#111;border-radius:8px;text-decoration:none;font-weight:bold;margin:16px 0">View ' + cityName + ' Plan →</a>'
        + '<p style="color:#888;font-size:12px">Sign up or log in at the link above to see the full plan, notes, and itinerary.</p>'
        + '<hr style="border:none;border-top:1px solid #eee;margin:20px 0">'
        + '<p style="color:#aaa;font-size:11px">Experience Travel · letsexperiencetravel.com</p></div>';
    } else {
      subject = 'Your access to ' + plain(trip.flag || flag, 16) + ' ' + plain(trip.city || city || 'a trip', 80) + ' has been removed';
      html = '<div style="font-family:sans-serif;max-width:500px;margin:0 auto;padding:20px">'
        + '<h2 style="color:#E535A0">' + flagStr + ' Access Removed</h2>'
        + '<p>' + fromName + ' has removed your access to the <strong>' + cityName + '</strong> trip plan on Experience Travel.</p>'
        + '<p style="color:#aaa;font-size:11px">Experience Travel · letsexperiencetravel.com</p></div>';
    }
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [email], subject, html }) });
    if (!r.ok) { console.error('send-email: Resend error', r.status, await r.text()); return res.status(502).json({ error: 'send_failed' }); }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('send-email error:', err);
    return res.status(500).json({ error: 'server' });
  }
};
