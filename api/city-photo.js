// Vercel serverless function: /api/city-photo?city=Lisbon&country=Portugal
// Finds a photo of ANY city (Wikipedia/Wikimedia) and serves it from your own site,
// so browser security rules (CSP) never block it. No keys needed.
const UA = { 'User-Agent': 'ExperienceTravel/1.0 (https://letsexperiencetravel.com)', Accept: 'application/json' };

async function summaryImage(title) {
  try {
    const r = await fetch('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_')), { headers: UA });
    if (!r.ok) return '';
    const d = await r.json();
    if (!d || d.type === 'disambiguation') return '';
    if (d.thumbnail && d.thumbnail.source) return d.thumbnail.source.replace(/\/\d+px-/, '/800px-');
    return (d.originalimage && d.originalimage.source) || '';
  } catch (e) { return ''; }
}
async function searchImage(q) {
  try {
    const u = 'https://en.wikipedia.org/w/api.php?action=query&format=json&generator=search&gsrlimit=1&gsrsearch=' + encodeURIComponent(q) +
      '&prop=pageimages&piprop=thumbnail&pithumbsize=800';
    const r = await fetch(u, { headers: UA });
    const d = await r.json();
    const pages = d && d.query && d.query.pages;
    const p = pages && Object.values(pages)[0];
    return (p && p.thumbnail && p.thumbnail.source) || '';
  } catch (e) { return ''; }
}

module.exports = async (req, res) => {
  const city = String((req.query && req.query.city) || '').slice(0, 80).trim();
  const country = String((req.query && req.query.country) || '').slice(0, 80).trim();
  if (!city) return res.status(400).send('city required');
  let src = '';
  const tries = [city, city + ', ' + country, city + ' (city)'];
  for (const t of tries) { src = await summaryImage(t); if (src) break; }
  if (!src) src = await searchImage(city + ' ' + country + ' city skyline');
  if (!src) src = await searchImage(city + ' ' + country);
  if (!src) src = await summaryImage(country);
  if (!src) return res.status(404).send('no photo');
  try {
    const img = await fetch(src, { headers: { 'User-Agent': UA['User-Agent'] } });
    if (!img.ok) return res.status(404).send('no photo');
    const buf = Buffer.from(await img.arrayBuffer());
    res.setHeader('Content-Type', img.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, s-maxage=2592000, max-age=604800, stale-while-revalidate=86400');
    return res.status(200).send(buf);
  } catch (e) { return res.status(404).send('no photo'); }
};
