// Returns the artist of a Spotify song or album. Spotify's own lookup leaves the artist out,
// and browsers may not read its pages, so this reads the public page instead.
// Deployed with JWT verification off because it checks membership itself, below.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });

// Asks the database as the caller: only an approved member gets a row back.
async function isMember(req: Request) {
  const token = req.headers.get('authorization'), apikey = req.headers.get('apikey');
  if (!token || !apikey) return false;
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/profiles?select=id&status=eq.approved&limit=1`,
    { headers: { authorization: token, apikey } });
  return res.ok && (await res.json()).length === 1;
}

const decode = (s: string) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, dec, name) =>
  name ? ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[name.toLowerCase()]
    : String.fromCodePoint(Math.min(hex ? parseInt(hex, 16) : Number(dec), 0x10ffff)));

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  if (!await isMember(req)) return reply({ error: 'Members only' }, 401);
  const { type, id } = await req.json().catch(() => ({}));
  if (!['track', 'album'].includes(type) || !/^[A-Za-z0-9]{22}$/.test(id)) return reply({ error: 'Not a song or album' }, 400);
  try {
    const res = await fetch(`https://open.spotify.com/${type}/${id}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; LinkPreview)' }, signal: AbortSignal.timeout(8000) });
    const page = res.ok ? await res.text() : '';
    const raw = page.match(/<meta name="music:musician_description" content="([^"]*)"/)?.[1]
      ?? page.match(/<meta property="og:description" content="([^"]*?) · /)?.[1];
    return reply({ artist: raw ? decode(raw).trim().slice(0, 200) || null : null });
  } catch {
    return reply({ artist: null });
  }
});
