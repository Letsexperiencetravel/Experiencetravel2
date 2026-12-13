// Vercel serverless function: /api/notify-trip
// Emails everyone on a shared trip (except the person who made the edits).
// Required environment variables (Vercel -> Settings -> Environment Variables):
//   SUPABASE_URL                e.g. https://dttjiokwquspfffjjutv.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY   Supabase -> Project Settings -> API -> service_role (keep secret!)
//   RESEND_API_KEY              from resend.com

let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.warn('web-push not installed'); }

const crypto = require('crypto');
function keysMatch(pub, priv) {
  try {
    const e = crypto.createECDH('prime256v1');
    const pb = Buffer.from(String(priv).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (pb.length !== 32) return false;
    e.setPrivateKey(pb);
    return e.getPublicKey().toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === String(pub).trim();
  } catch (e) { return false; }
}

const SITE = 'https://letsexperiencetravel.com';
const FROM = 'Experience Travel <noreply@letsexperiencetravel.com>';
const cooldown = new Map(); // best-effort spam guard: token|email -> last sent (ms)
const COOLDOWN_MS = 10 * 1000;
const seenBatch = new Map(); // token|batch|email -> true (stops double-sends of the same batch)

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function describe(e) {
  const d = e.detail ? '“' + esc(e.detail) + '”' : '';
  switch (e.type) {
    case 'note': return 'Updated the trip notes';
    case 'todo_add': return 'Added ' + d + ' to the checklist';
    case 'todo_done': return 'Checked off ' + d;
    case 'todo_undone': return 'Unchecked ' + d;
    case 'todo_del': return 'Removed ' + d + ' from the checklist';
    case 'todo_edit': return 'Edited ' + d;
    case 'dates': return 'Changed the trip dates';
    case 'rename': return e.detail ? 'Renamed the trip to ' + d : 'Reset the trip name';
    default: return 'Updated the plan';
  }
}

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY } = process.env;
  // Clean pasted values: strip spaces, line breaks and quotes that break Apple's check
  const clean = (v) => String(v || '').replace(/[\s"'`]+/g, '');
  const VAPID_PUBLIC_KEY = clean(process.env.VAPID_PUBLIC_KEY);
  const VAPID_PRIVATE_KEY = clean(process.env.VAPID_PRIVATE_KEY);
  const VAPID_SUBJECT = SITE; // fixed https address: always accepted by Apple, Google and Mozilla
  // Open https://letsexperiencetravel.com/api/notify-trip in a browser to check setup (shows no secrets).
  if (req.method === 'GET') {
    return res.status(200).json({
      deployed: true,
      build: 'push-2026-12-10-h',
      SUPABASE_URL: !!SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: !!SUPABASE_SERVICE_ROLE_KEY,
      RESEND_API_KEY: !!RESEND_API_KEY,
      VAPID_PUBLIC_KEY: !!VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: !!VAPID_PRIVATE_KEY,
      webPushInstalled: !!webpush,
      keysMatch: !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && keysMatch(VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)),
      subject: VAPID_SUBJECT,
      publicKeyLength: VAPID_PUBLIC_KEY.length,
      privateKeyLength: VAPID_PRIVATE_KEY.length,
      vapidPublicKey: VAPID_PUBLIC_KEY || null,
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !RESEND_API_KEY) {
    return res.status(500).json({ error: 'Server not configured' });
  }
  try {
    const jwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const { token, edits, by, tripName, city, summary, batch, test } = req.body || {};

    // Test mode: send a push to the caller's own devices and report exactly what happened.
    if (test) {
      if (!jwt) return res.status(401).json({ error: 'Not signed in' });
      if (!webpush) return res.status(200).json({ ok: false, step: 'server', error: 'web-push package is not installed (check package.json and redeploy)' });
      if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return res.status(200).json({ ok: false, step: 'server', error: 'VAPID keys missing in Vercel' });
      const tu = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + jwt } });
      if (!tu.ok) return res.status(401).json({ error: 'Not signed in' });
      const tuser = await tu.json();
      const temail = String(tuser.email || '').toLowerCase();
      const tsb = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY };
      if (!keysMatch(VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)) return res.status(200).json({ ok: false, step: 'keys', error: 'The public and private keys do not match (they came from different Make keys clicks). Make one new pair and set both in Vercel.' });
      try { webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:noreply@letsexperiencetravel.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY); }
      catch (e) { return res.status(200).json({ ok: false, step: 'server', error: 'VAPID settings invalid: ' + e.message }); }
      const tr = await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?email=eq.' + encodeURIComponent(temail) + '&select=endpoint,p256dh,auth', { headers: tsb });
      const tsubs = tr.ok ? await tr.json() : [];
      if (!tsubs.length) return res.status(200).json({ ok: false, step: 'subscription', error: 'No device is registered for ' + temail });
      const results = [];
      for (const sub of tsubs) {
        try {
          const r = await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            JSON.stringify({ title: 'Experience Travel', body: 'Test notification — it works! 🎉', url: SITE, tag: 'test' }), { TTL: 600, timeout: 10000 });
          results.push({ host: new URL(sub.endpoint).host, status: r.statusCode });
        } catch (err) {
          results.push({ host: new URL(sub.endpoint).host, status: err.statusCode || 0, error: String(err.body || err.message || err).slice(0, 200) });
        }
      }
      const okAll = results.some((r) => r.status >= 200 && r.status < 300);
      return res.status(200).json({ ok: okAll, step: okAll ? 'sent' : 'push-service', results });
    }

    if (!jwt || !token || !Array.isArray(edits) || edits.length === 0) {
      return res.status(400).json({ error: 'Bad request' });
    }
    const sb = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + SUPABASE_SERVICE_ROLE_KEY };

    // 1. Who is calling? (verify their login token with Supabase)
    const uRes = await fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + jwt },
    });
    if (!uRes.ok) return res.status(401).json({ error: 'Not signed in' });
    const user = await uRes.json();
    const me = String(user.email || '').toLowerCase();

    // 2. Load the shared trip and confirm the caller belongs to it
    const tRes = await fetch(
      SUPABASE_URL + '/rest/v1/shared_trips?token=eq.' + encodeURIComponent(token) +
      '&select=token,owner_id,owner_name,city,people', { headers: sb });
    const rows = tRes.ok ? await tRes.json() : [];
    const trip = rows[0];
    if (!trip) return res.status(404).json({ error: 'Trip not found' });
    let people = [];
    try { people = typeof trip.people === 'string' ? JSON.parse(trip.people || '[]') : (trip.people || []); } catch (e) {}
    const isOwner = trip.owner_id === user.id;
    const isMember = people.some((p) => String(p.email || '').toLowerCase() === me);
    if (!isOwner && !isMember) return res.status(403).json({ error: 'No access to this trip' });

    // 3. Recipients = owner + everyone the trip is shared with, minus the editor
    const recipients = new Set();
    people.forEach((p) => { if (p.email) recipients.add(String(p.email).toLowerCase()); });
    if (isOwner === false && trip.owner_id === undefined) console.warn('notify-trip: trip has no owner_id');
    if (!isOwner && trip.owner_id) {
      const oRes = await fetch(SUPABASE_URL + '/auth/v1/admin/users/' + trip.owner_id, { headers: sb });
      if (oRes.ok) { const o = await oRes.json(); if (o.email) recipients.add(String(o.email).toLowerCase()); }
    }
    recipients.delete(me);
    const now = Date.now();
    const targets = [...recipients].slice(0, 20).filter((e) => {
      const k = token + '|' + e;
      const bk = token + '|' + String(batch || '') + '|' + e;
      if (batch && seenBatch.has(bk)) return false; // same batch already handled
      if (now - (cooldown.get(k) || 0) < COOLDOWN_MS) return false;
      cooldown.set(k, now);
      if (batch) seenBatch.set(bk, true);
      if (seenBatch.size > 500) seenBatch.clear();
      return true;
    });
    console.log('notify-trip: caller', me, 'recipients', [...recipients].length, 'targets', targets.length);
    if (targets.length === 0) return res.status(200).json({ ok: true, sent: 0, recipients: [...recipients].length });

    // 4. Build and send one email per recipient
    const label = esc(String(tripName || city || trip.city || 'your trip').slice(0, 60));
    const who = esc(String(by || 'Someone').slice(0, 40));
    const items = edits.slice(0, 25).map((e) => '<li style="margin:6px 0">' + describe(e) + '</li>').join('');
    const html =
      '<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#f8f6ff;border-radius:16px">' +
      '<div style="font-size:20px;font-weight:800;color:#1a0828">Experience <span style="color:#E535A0">Travel</span></div>' +
      '<h2 style="color:#1a0828;font-size:18px;margin:18px 0 6px">' + who + ' made changes to ' + label + '</h2>' +
      '<ul style="color:#333;font-size:14px;padding-left:20px">' + items + '</ul>' +
      '<a href="' + SITE + '/?trip=' + encodeURIComponent(token) + '" style="display:inline-block;margin-top:14px;padding:12px 22px;background:#E535A0;color:#fff;border-radius:10px;text-decoration:none;font-weight:bold">Open the plan</a>' +
      '<p style="color:#999;font-size:11px;margin-top:22px">You’re getting this because you have access to this trip on Experience Travel.</p></div>';
    let sent = 0;
    for (const to of targets) {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: Object.assign({ Authorization: 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
          batch ? { 'Idempotency-Key': ('trip-' + token + '-' + batch + '-' + to).slice(0, 250) } : {}),
        body: JSON.stringify({ from: FROM, to: [to], subject: who + ' updated ' + label, html }),
      });
      if (r.ok) sent++; else console.error('Resend error', r.status, await r.text());
    }
    console.log('notify-trip: sent', sent, 'of', targets.length);

    // 5. Push notification to every device those people turned notifications on for
    let pushed = 0;
    let subCount = 0;
    const pushErrors = [];
    if (webpush && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
      try {
        webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:noreply@letsexperiencetravel.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
        const list = targets.map((e) => '"' + e.replace(/"/g, '') + '"').join(',');
        const sRes = await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?email=in.(' + encodeURIComponent(list) + ')&select=endpoint,p256dh,auth', { headers: sb });
        const subsAll = sRes.ok ? await sRes.json() : [];
        const seenEp = new Set();
        const subs = subsAll.filter((x) => x && x.endpoint && !seenEp.has(x.endpoint) && seenEp.add(x.endpoint));
        const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
        const quick = String(summary || 'updated the plan').split(', ').map(cap).join(' \u2022 ');
        const text = (String(by || 'Someone').slice(0, 40) + ': ' + quick).slice(0, 160);
        const payload = JSON.stringify({
          title: String(tripName || city || trip.city || 'Your trip').slice(0, 60),
          body: text, url: SITE + '/?trip=' + encodeURIComponent(token), tag: 'trip-' + String(token).slice(0, 12),
        });
        subCount = subs.length;
        await Promise.all(subs.map(async (sub) => {
          try {
            await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, { TTL: 86400, timeout: 10000 });
            pushed++;
          } catch (err) {
            if (err && (err.statusCode === 404 || err.statusCode === 410)) {
              await fetch(SUPABASE_URL + '/rest/v1/push_subscriptions?endpoint=eq.' + encodeURIComponent(sub.endpoint), { method: 'DELETE', headers: sb });
            } else { console.error('push error', err && err.statusCode, err && err.body); pushErrors.push({ status: err && err.statusCode, error: String((err && err.body) || (err && err.message) || '').slice(0, 160) }); }
          }
        }));
      } catch (err) { console.error('push failed', err); }
    }
    return res.status(200).json({ ok: true, sent, attempted: targets.length, devices: subCount, pushed, pushErrors, pushReady: !!(webpush && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) });
  } catch (err) {
    console.error('notify-trip error:', err);
    return res.status(500).json({ error: 'Something went wrong' });
  }
};
