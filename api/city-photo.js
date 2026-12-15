// Vercel serverless function: /api/city-photo?city=Lisbon&country=Portugal
// Serves a photo of ANY city from your own site (so browser security rules never block it).
// Add &debug=1 to see what happened step by step.
const UA = 'ExperienceTravel/1.0 (https://letsexperiencetravel.com; hello@letsexperiencetravel.com) node-fetch';
const H = { 'User-Agent': UA, 'Api-User-Agent': UA, Accept: 'application/json' };

async function j(url, log) {
  try {
    const r = await fetch(url, { headers: H });
    log.push(r.status + ' ' + url.slice(0, 110));
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { log.push('ERR ' + (e && e.message) + ' ' + url.slice(0, 80)); return null; }
}
const big = (u) => (u ? u.replace(/\/(\d+)px-/, '/960px-') : '');

async function viaSummary(title, log) {
  const d = await j('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_')) + '?redirect=true', log);
  if (!d || d.type === 'disambiguation') return '';
  return big(d.thumbnail && d.thumbnail.source) || (d.originalimage && d.originalimage.source) || '';
}
async function viaSearch(q, log) {
  const d = await j('https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&generator=search&gsrlimit=3&gsrsearch=' + encodeURIComponent(q) + '&prop=pageimages&piprop=thumbnail&pithumbsize=960', log);
  const pages = d && d.query && d.query.pages;
  if (!pages) return '';
  const arr = Object.values(pages).sort((a, b) => (a.index || 9) - (b.index || 9));
  for (const p of arr) if (p.thumbnail && p.thumbnail.source) return p.thumbnail.source;
  return '';
}
async function viaCommons(q, log) {
  const d = await j('https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=5&gsrsearch=' + encodeURIComponent(q + ' skyline') + '&prop=imageinfo&iiprop=url&iiurlwidth=960', log);
  const pages = d && d.query && d.query.pages;
  if (!pages) return '';
  for (const p of Object.values(pages)) {
    const ii = p.imageinfo && p.imageinfo[0];
    if (ii && /\.(jpe?g|png)$/i.test(ii.url || '') && ii.thumburl) return ii.thumburl;
  }
  return '';
}

module.exports = async (req, res) => {
  const q = req.query || {};
  const city = String(q.city || '').slice(0, 80).trim();
  const country = String(q.country || '').slice(0, 80).trim();
  const debug = !!q.debug;
  const log = [];
  if (!city) return res.status(400).send('city required');
  let src = '';
  for (const t of [city, city + ', ' + country, city + ' (city)']) { src = await viaSummary(t, log); if (src) break; }
  if (!src) src = await viaSearch(city + ' ' + country, log);
  if (!src) src = await viaCommons(city + ' ' + country, log);
  if (!src) src = await viaSummary(country, log);
  if (!src) src = await viaCommons(country, log);
  if (!src) return debug ? res.status(200).json({ found: false, log }) : res.status(404).send('no photo');
  try {
    const img = await fetch(src, { headers: { 'User-Agent': UA } });
    log.push(img.status + ' IMG ' + src.slice(0, 100));
    let img2 = img;
    if (!img.ok && /\/\d+px-/.test(src)) { img2 = await fetch(src.replace(/\/\d+px-/, '/500px-'), { headers: { 'User-Agent': UA } }); log.push(img2.status + ' IMG500'); }
    if (!img2.ok) return debug ? res.status(200).json({ found: false, src, log }) : res.status(404).send('no photo');
    if (debug) return res.status(200).json({ found: true, src, log });
    const buf = Buffer.from(await img2.arrayBuffer());
    res.setHeader('Content-Type', img2.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, s-maxage=2592000, max-age=604800, stale-while-revalidate=86400');
    return res.status(200).send(buf);
  } catch (e) { return debug ? res.status(200).json({ found: false, err: String(e), log }) : res.status(404).send('no photo'); }
};
