const { HttpError } = require('./helpers');

// Short Google Maps links (maps.app.goo.gl) cannot be read by a browser, so the server follows them.
// Only Google Maps hosts are followed (no open redirect / SSRF).
const MAP_HOSTS = /^(maps\.app\.goo\.gl|goo\.gl|www\.google\.[a-z.]+|google\.[a-z.]+|maps\.google\.[a-z.]+)$/i;
const coordsFrom = (t) => {
  t = String(t || ''); try { t = decodeURIComponent(t); } catch { /* use as is */ }
  const n = '(-?\\d{1,3}\\.\\d+)';
  const m = t.match(new RegExp('!3d' + n + '!4d' + n)) || t.match(new RegExp('@' + n + ',' + n)) || t.match(new RegExp('[?&](?:q|ll|query|destination|center)=' + n + '(?:,|%2C)\\s*' + n));
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 98 ? { lat: +lat.toFixed(6), lng: +lng.toFixed(6) } : null;
};
async function resolveMapLink(url) {
  let u = url;
  for (let hop = 0; hop < 6; hop++) {
    let parsed; try { parsed = new URL(u); } catch { throw new HttpError(400, 'That is not a valid link'); }
    if (parsed.protocol !== 'https:' || !MAP_HOSTS.test(parsed.hostname)) throw new HttpError(400, 'Only Google Maps links can be used here');
    const direct = coordsFrom(parsed.href); if (direct) return direct;
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    let resp; try { resp = await fetch(parsed.href, { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KingsLioness/1.0)', 'Accept-Language': 'en' } }); }
    catch { throw new HttpError(502, 'Could not open that link right now. Copy the two numbers from Google Maps instead.'); }
    finally { clearTimeout(t); }
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc) { u = new URL(loc, parsed).href; continue; }
    // Final page: look for the place coordinates inside the page text.
    const body = (await resp.text()).slice(0, 400000);
    const fromPage = coordsFrom(body.match(/https:\/\/www\.google\.[a-z.]+\/maps[^"'\s<\\]*/)?.[0]) || coordsFrom(body.match(/@-?\d{1,3}\.\d+,-?\d{1,3}\.\d+/)?.[0]) || (() => { const m = body.match(/center=(-?\d{1,3}\.\d+)(?:%2C|,)(-?\d{1,3}\.\d+)/); return m ? coordsFrom('?q=' + m[1] + ',' + m[2]) : null; })();
    if (fromPage) return fromPage;
    break;
  }
  throw new HttpError(422, 'Could not find the location in that link. Open it, right-click the spot and copy the two numbers instead.');
}
module.exports = { resolveMapLink, coordsFrom };
