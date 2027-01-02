// Runs against a LOCAL Supabase only (it wipes all accounts). See README.
const src = require('node:fs').readFileSync(`${__dirname}/../vendor/supabase.js`, 'utf8');
const { createClient } = new Function(`${src};return supabase`)();
const { execFileSync } = require('child_process');
const test = require('node:test'), assert = require('node:assert');
const URL_ = 'http://127.0.0.1:54321', KEY = process.env.SUPABASE_KEY;
const DB = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const sql = q => execFileSync('psql', [DB, '-v', 'ON_ERROR_STOP=1', '-qAtc', q]).toString().trim();
const setDay = n => sql(`create or replace function private.today() returns date language sql stable set search_path='' as $$ select date '2026-03-01' + ${n - 1} $$`);
const setLate = on => sql(`create or replace function private.is_late_night() returns boolean language sql stable set search_path='' as $$ select ${on} $$`);
const day = n => new Date(Date.UTC(2026, 2, n)).toISOString().slice(0, 10);
const client = () => createClient(URL_, KEY, { auth: { persistSession: false } });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
async function join(name) {
  const c = client();
  const { data, error } = await c.auth.signUp({ email: `${name}@example.com`, password: 'password123', options: { data: { display_name: name } } });
  assert.ifError(error); c.id = data.user.id; return c;
}
const log = (c, n, extra = {}) => c.from('workouts').insert({ workout_date: day(n), title: 'x', category: 'Push', ...extra }).select().single();
const streak = async c => (await c.rpc('get_board')).data.members.find(m => m.id === c.id).streak;
const upload = async c => { const p = `${c.id}/${Math.random()}.png`; const r = await c.storage.from('media').upload(p, png, { contentType: 'image/png' }); return { p, error: r.error }; };
const wipeLogs = () => sql('delete from public.workouts; delete from public.revivals');
let A, B, C, D;

test.before(async () => { sql('delete from auth.users'); setDay(1); setLate(false); A = await join('ana'); B = await join('ben'); C = await join('cat'); D = await join('dan'); });
test.after(() => sql(`create or replace function private.is_late_night() returns boolean language sql stable set search_path='' as $$ select (now() at time zone 'Europe/London')::time <= time '02:30' $$; create or replace function private.today() returns date language sql stable set search_path='' as $$ select (now() at time zone 'Europe/London')::date $$`));

test('pending accounts and signed-out visitors see nothing', async () => {
  assert.ifError((await log(A, 1)).error);
  const mine = await upload(A); assert.ifError(mine.error);
  for (const c of [B, client()]) {
    for (const t of ['workouts', 'stickers', 'reactions', 'revivals']) assert.ok(!(await c.from(t).select()).data?.length, t);
    assert.ok((await c.rpc('get_board')).error);
    assert.ok((await c.storage.from('media').createSignedUrl(mine.p, 60)).error);
    assert.ok((await c.rpc('list_accounts')).error);
  }
  assert.deepEqual((await B.from('profiles').select()).data.map(p => p.id), [B.id]);
  assert.ok((await log(B, 1)).error); assert.ok((await upload(B)).error);
});
test('nobody can approve themselves', async () => {
  assert.ok((await B.rpc('decide_account', { target: B.id, approve: true })).error);
  assert.ok((await B.from('profiles').update({ status: 'approved' }).eq('id', B.id)).error);
});
test('approving twice, even at once, leaves one member', async () => {
  const rs = await Promise.all([1, 2, 3, 4].map(() => A.rpc('decide_account', { target: B.id, approve: true })));
  rs.forEach(r => assert.ifError(r.error));
  assert.equal(sql("select count(*) from public.profiles where status='approved'"), '2');
  assert.ok((await client().auth.signUp({ email: 'BEN@example.com', password: 'password123' })).error);
});
test('only today and yesterday; date cannot be edited', async () => {
  setDay(10);
  assert.ok((await log(A, 8)).error); assert.ok((await log(A, 11)).error);
  assert.ifError((await log(A, 9)).error);
  const w = await log(A, 10); assert.ifError(w.error);
  assert.ok((await A.from('workouts').update({ workout_date: day(1) }).eq('id', w.data.id)).error);
  assert.ok((await log(A, 10, { category: 'Yoga' })).error);
  assert.ok((await log(A, 10, { photos: [`${B.id}/x.png`] })).error);
});
test('the day before yesterday is open only until 2:30 am', async () => {
  setDay(10); setLate(true);
  assert.equal((await A.rpc('get_board')).data.earliest, day(8));
  assert.ifError((await log(A, 8)).error);
  assert.ok((await log(A, 7)).error); assert.ok((await log(A, 11)).error);
  setLate(false);
  assert.equal((await A.rpc('get_board')).data.earliest, day(9));
  assert.match((await log(A, 8)).error.message, /2:30/);
  const at = t => sql(`select (timestamptz '${t}' at time zone 'Europe/London')::time <= time '02:30'`);
  assert.deepEqual(['2026-01-05 02:30Z', '2026-01-05 02:31Z', '2026-07-05 01:30Z', '2026-07-05 01:31Z', '2026-07-04 22:59Z', '2026-07-04 23:00Z'].map(at), ['t', 'f', 't', 'f', 'f', 't'], 'UK time, winter and summer');
});
test('the countdown runs to 2:30 am UK time', async () => {
  setLate(false); assert.equal((await A.rpc('get_board')).data.closes_in, null);
  setLate(true); assert.ok((await A.rpc('get_board')).data.closes_in >= 0);
  const body = sql(`select prosrc from pg_proc where proname = 'log_closes_in'`);
  const at = t => sql(body.replace('now()', `timestamptz '${t}'`));
  assert.deepEqual(['2026-01-05 02:00Z', '2026-07-05 01:00Z', '2026-07-05 01:29:59Z', '2026-01-05 02:30Z', '2026-01-05 00:00Z'].map(at), ['1800', '1800', '1', '0', '9000']);
  setLate(false);
});
test('a late-night log can still save a streak', async () => {
  wipeLogs(); setDay(1); await log(A, 1); setDay(6); setLate(true);
  assert.equal((await streak(A)).state, 'broken');
  assert.ifError((await log(A, 4)).error);
  const s = await streak(A); assert.equal(s.state, 'alive'); assert.equal(s.current, 5); assert.equal(s.can_revive, false);
  setLate(false);
});
test("you cannot change each other's workouts, and can react only to theirs", async () => {
  setDay(10); const w = (await log(A, 10)).data;
  assert.equal((await B.from('workouts').delete().eq('id', w.id).select()).data.length, 0);
  assert.equal((await B.from('workouts').update({ title: 'hacked' }).eq('id', w.id).select()).data.length, 0);
  const { p } = await upload(B);
  const s = (await B.from('stickers').insert({ name: 'beast', image_path: p }).select().single()).data;
  assert.ifError((await B.from('reactions').insert({ workout_id: w.id, sticker_id: s.id })).error);
  assert.ok((await B.from('reactions').insert({ workout_id: w.id, sticker_id: s.id })).error, 'duplicate');
  assert.ok((await A.from('reactions').insert({ workout_id: w.id, sticker_id: s.id })).error, 'own workout');
  assert.ok((await A.storage.from('media').createSignedUrl(p, 60)).data.signedUrl);
});
test('streak: yes no no yes lives and counts rest days', async () => {
  wipeLogs(); setDay(1); await log(A, 1); assert.equal((await streak(A)).current, 1);
  setDay(3); let s = await streak(A); assert.equal(s.state, 'alive'); assert.equal(s.rest_used, 1); assert.equal(s.current, 2);
  setDay(4); s = await streak(A); assert.equal(s.current, 3); assert.equal(s.train_by, day(4));
  await log(A, 4); s = await streak(A); assert.equal(s.state, 'done'); assert.equal(s.current, 4);
});
test('streak: yes no no no dies; late log for yesterday saves it', async () => {
  wipeLogs(); setDay(1); await log(A, 1); setDay(5);
  let s = await streak(A); assert.equal(s.state, 'broken'); assert.equal(s.current, 0); assert.equal(s.can_revive, true); assert.equal(s.lost_length, 3);
  await log(A, 4); s = await streak(A); assert.equal(s.current, 4); assert.equal(s.can_revive, false);
});
test('revival: 48h window, buddy review, one before 5 days and one after', async () => {
  wipeLogs(); setDay(1); await log(A, 1);
  setDay(4); const { p } = await upload(A); assert.ok((await A.rpc('submit_revival', { proof: p })).error, 'not dead yet');
  setDay(7); assert.ok((await A.rpc('submit_revival', { proof: p })).error, 'too late');
  setDay(6); await log(A, 6);
  assert.ok((await A.rpc('submit_revival', { proof: `${A.id}/fake.png` })).error, 'no such upload');
  assert.ifError((await A.rpc('submit_revival', { proof: p })).error);
  assert.ok((await A.rpc('submit_revival', { proof: p })).error, 'already pending');
  const r = (await B.from('revivals').select()).data[0];
  assert.ok((await A.rpc('review_revival', { target: r.id, approve: true })).error, 'own proof');
  assert.equal((await streak(A)).current, 1);
  assert.ifError((await B.rpc('review_revival', { target: r.id, approve: true })).error);
  let s = await streak(A); assert.equal(s.current, 4); assert.equal(s.state, 'done');
  // that was the recovery before 5 days; the same streak gets one more now it is past 5
  const again = async n => { setDay(n); const { p } = await upload(A); return A.rpc('submit_revival', { proof: p }); };
  const approve = async () => B.rpc('review_revival', { target: (await B.from('revivals').select().eq('status', 'pending')).data[0].id, approve: true });
  setDay(10); s = await streak(A); assert.equal(s.lost_length, 6); assert.equal(s.can_revive, true); assert.equal(s.recovery_used, false);
  assert.ifError((await again(10)).error); assert.ifError((await approve()).error);
  assert.equal((await streak(A)).current, 7);
  setDay(14); s = await streak(A); assert.equal(s.can_revive, false); assert.equal(s.recovery_used, true); assert.equal(s.lost_length, 9);
  assert.match((await again(14)).error.message, /once after/);
  // a new streak starts with its recoveries back
  await log(A, 14); s = await streak(A); assert.equal(s.current, 1); assert.equal(s.best, 9);
  setDay(18); s = await streak(A); assert.equal(s.can_revive, true); assert.equal(s.lost_length, 3);
});
test('a streak that dies past 5 days gets one recovery, not two', async () => {
  wipeLogs(); for (const d of [1, 2, 3]) { setDay(d); await log(A, d); }
  setDay(7); assert.equal((await streak(A)).lost_length, 5); const { p } = await upload(A);
  assert.ifError((await A.rpc('submit_revival', { proof: p })).error);
  assert.ifError((await B.rpc('review_revival', { target: (await B.from('revivals').select()).data[0].id, approve: true })).error);
  assert.equal((await streak(A)).current, 6);
  setDay(11); const s = await streak(A); assert.equal(s.recovery_used, true); assert.equal(s.can_revive, false);
});
test('rejected proof can be retried inside the window', async () => {
  wipeLogs(); setDay(1); await log(A, 1); setDay(5); const { p } = await upload(A);
  await A.rpc('submit_revival', { proof: p });
  await B.rpc('review_revival', { target: (await B.from('revivals').select()).data[0].id, approve: false });
  assert.equal((await streak(A)).can_revive, true);
  assert.ifError((await A.rpc('submit_revival', { proof: p })).error);
});
test('gyms are shared, unique, and only their maker can delete them', async () => {
  const g = await A.from('gyms').insert({ name: 'PureGym' }).select().single(); assert.ifError(g.error);
  assert.ok((await B.from('gyms').insert({ name: ' puregym ' })).error, 'same name');
  assert.equal((await B.from('gyms').delete().eq('id', g.data.id).select()).data.length, 0);
  assert.equal((await C.from('gyms').select()).data.length, 0);
  assert.ok((await C.from('gyms').insert({ name: 'x' })).error);
  setDay(20);
  const w = await log(B, 20, { gym_id: g.data.id, intensity: 'Chilling!!', with_people: [A.id] }); assert.ifError(w.error);
  assert.ok((await log(B, 20, { intensity: 'max' })).error);
  assert.equal((await A.from('workouts').select().eq('workout_date', day(20)).eq('user_id', A.id)).data.length, 0, 'a label never logs for the other person');
  assert.ifError((await A.from('gyms').delete().eq('id', g.data.id)).error);
  assert.equal((await B.from('workouts').select().eq('id', w.data.id).single()).data.gym_id, null);
});
test('feedback: you see your own, the owner sees all and ticks them off', async () => {
  const f = (await B.from('feedback').insert({ kind: 'Bug', body: 'It broke' }).select().single()).data;
  await A.from('feedback').insert({ kind: 'Idea', body: 'From the owner' });
  assert.equal((await A.from('feedback').select()).data.length, 2); assert.equal((await B.from('feedback').select()).data.length, 1);
  assert.ok((await C.from('feedback').insert({ kind: 'Bug', body: 'x' })).error); assert.equal((await C.from('feedback').select()).data.length, 0);
  assert.equal((await B.from('feedback').update({ done: true }).eq('id', f.id).select()).data.length, 0);
  assert.equal((await A.from('feedback').update({ done: true }).eq('id', f.id).select()).data[0].done, true);
  assert.ok((await A.from('feedback').update({ body: 'changed' }).eq('id', f.id)).error); assert.ok((await B.from('feedback').insert({ kind: 'Bug', body: ' ' })).error);
  assert.ok((await B.from('feedback').insert({ kind: 'Bug', body: 'x', user_id: A.id })).error);
  await B.from('feedback').delete().neq('kind', ''); assert.equal((await A.from('feedback').select()).data.length, 1);
  await A.from('feedback').delete().neq('kind', '');
});
test('app health is for the owner only and counts the files', async () => {
  assert.match((await B.rpc('app_health')).error.message, /owner/); assert.ok((await C.rpc('app_health')).error); assert.ok((await client().rpc('app_health')).error);
  const before = (await A.rpc('app_health')).data; assert.ifError((await upload(A)).error);
  const after = (await A.rpc('app_health')).data; assert.equal(after.files, before.files + 1); assert.equal(after.file_bytes, before.file_bytes + png.length);
  assert.ok(after.db_bytes > 1e6); assert.equal(after.people.length, 2);
});
test('at home and park are always there, and nobody can change them', async () => {
  const all = (await B.from('gyms').select().not('builtin', 'is', null).order('name')).data; assert.deepEqual(all.map(g => g.name), ['At home', 'Park']);
  for (const who of [A, B]) {
    assert.equal((await who.from('gyms').update({ name: 'x' }).eq('id', all[0].id).select()).data.length, 0);
    assert.equal((await who.from('gyms').delete().eq('id', all[0].id).select()).data.length, 0);
  }
  assert.ok((await A.from('gyms').insert({ name: 'Mine', builtin: 'bed' })).error);
});
test('gyms: only whoever added one renames it, and everyone has their own type', async () => {
  const g = (await A.from('gyms').insert({ name: 'Group', location: 'North' }).select().single()).data;
  assert.ifError((await A.from('gyms').insert({ name: 'Group', location: 'South' })).error, 'another branch');
  assert.ok((await A.from('gyms').insert({ name: 'group', location: ' north' })).error, 'same branch');
  assert.ifError((await A.from('gyms').update({ name: 'The Group', location: 'Centre' }).eq('id', g.id)).error);
  assert.equal((await B.from('gyms').update({ name: 'hacked' }).eq('id', g.id).select()).data.length, 0);
  assert.ok((await A.from('gyms').update({ name: ' ' }).eq('id', g.id)).error);
  const set = (who, type) => who.from('gym_types').upsert({ gym_id: g.id, type }, { onConflict: 'gym_id,user_id' });
  assert.ifError((await set(A, 'house')).error); assert.ifError((await set(B, 'random')).error); assert.ifError((await set(B, null)).error);
  assert.deepEqual((await A.from('gym_types').select('type').order('type')).data.map(t => t.type), ['house', null]);
  assert.ok((await B.from('gym_types').insert({ gym_id: g.id, user_id: A.id, type: 'plane' })).error, "someone else's type");
  assert.ok((await set(C, 'house')).error); assert.equal((await C.from('gym_types').select()).data.length, 0); assert.ok((await set(A, '<svg>')).error);
  await A.from('gyms').delete().eq('name', 'Group'); await A.from('gyms').delete().eq('id', g.id); assert.equal((await A.from('gym_types').select()).data.length, 0);
});
test('songs only link to Spotify or SoundCloud', async () => {
  setDay(20); const w = (await log(A, 20)).data;
  const set = x => A.from('workouts').update({ song_url: null, song_title: null, song_artist: null, song_image: null, ...x }).eq('id', w.id);
  const cover = 'https://image-cdn-ak.spotifycdn.com/image/ab', url = 'https://open.spotify.com/track/abc';
  assert.ifError((await set({ song_url: url, song_title: 'Song', song_artist: 'Artist', song_image: cover })).error);
  for (const ok of ['https://soundcloud.com/a/b', 'https://on.soundcloud.com/x', 'https://m.soundcloud.com/a/b']) assert.ifError((await set({ song_url: ok, song_title: 'Song' })).error);
  for (const bad of ['javascript:alert(1)//https://open.spotify.com/', 'http://soundcloud.com/a', 'https://open.spotify.com.evil.com/x', 'https://evilsoundcloud.com/x', 'https://evil.com/https://soundcloud.com/x', 'https://open.spotify.com/a\njavascript:x'])
    assert.ok((await set({ song_url: bad, song_title: 'Song' })).error, bad);
  assert.ok((await set({ song_url: url, song_title: 'Song', song_image: 'https://evil.com/spotifycdn.com/x' })).error);
  assert.ok((await set({ song_url: url })).error, 'needs a title'); assert.ok((await set({ song_image: cover })).error, 'needs a song'); assert.ok((await set({ song_artist: 'A' })).error, 'needs a song');
  assert.ifError((await set({})).error);
});
test('titles: pick your own from a list nobody can edit in the app', async () => {
  const id = sql("delete from public.titles; insert into public.titles (name) values ('Tester') returning id").split('\n')[0];
  assert.equal((await B.from('titles').select()).data.length, 1); assert.equal((await C.from('titles').select()).data.length, 0, 'not a member');
  assert.ok((await A.from('titles').insert({ name: 'King' })).error); assert.ok((await A.from('titles').update({ name: 'King' }).eq('id', id)).error); assert.ok((await A.from('titles').delete().eq('id', id)).error);
  assert.ifError((await A.from('profiles').update({ title_id: id }).eq('id', A.id)).error);
  await B.from('profiles').update({ title_id: null }).eq('id', A.id);
  assert.equal((await B.from('profiles').select().eq('id', A.id).single()).data.title_id, id, "someone else's title");
  sql('delete from public.titles'); assert.equal((await A.from('profiles').select().eq('id', A.id).single()).data.title_id, null);
});
test('a long-streak title unlocks from your best streak', async () => {
  wipeLogs(); const id = sql("insert into public.titles (name, min_days) values ('Sixty', 5) returning id").split('\n')[0];
  const wear = who => who.from('profiles').update({ title_id: id }).eq('id', who.id);
  for (const d of [1, 2, 3, 4]) { setDay(d); await log(A, d); }
  assert.match((await wear(A)).error.message, /5-day streak/); setDay(5); await log(A, 5);
  assert.ifError((await wear(A)).error); assert.match((await wear(B)).error.message, /5-day streak/);
  setDay(30); assert.equal((await streak(A)).current, 0); assert.ifError((await A.from('profiles').update({ title_id: null }).eq('id', A.id)).error); assert.ifError((await wear(A)).error, 'stays yours');
  sql('delete from public.titles');
});
test('you can change your own name and picture, and nothing else', async () => {
  const { p } = await upload(B);
  assert.ifError((await B.from('profiles').update({ display_name: 'Benny', avatar_path: p }).eq('id', B.id)).error);
  assert.equal((await A.from('profiles').select().eq('id', B.id).single()).data.display_name, 'Benny');
  assert.ok((await B.from('profiles').update({ display_name: '   ' }).eq('id', B.id)).error);
  assert.ok((await A.from('profiles').update({ avatar_path: p }).eq('id', A.id)).error, "someone else's picture");
  assert.ok((await B.from('profiles').update({ is_owner: true }).eq('id', B.id)).error);
  assert.equal((await A.from('profiles').update({ display_name: 'x' }).eq('id', B.id).select()).data.length, 0);
  assert.equal((await C.from('profiles').update({ display_name: 'x' }).eq('id', C.id).select()).data.length, 0, 'not approved');
});
test('trained with: people you can see, and typed names', async () => {
  setDay(21); const w = (await log(A, 21, { with_people: [B.id], with_names: ['Sam', 'Jo'] })); assert.ifError(w.error); assert.deepEqual(w.data.with_names, ['Sam', 'Jo']);
  assert.ok((await log(B, 21, { with_people: [C.id] })).error); assert.ok((await log(B, 21, { with_people: [B.id] })).error, 'yourself');
  assert.ok((await log(A, 21, { with_names: [' '] })).error); assert.ok((await log(A, 21, { with_names: ['x'.repeat(31)] })).error); assert.ok((await log(A, 21, { with_names: Array(11).fill('x') })).error);
  sql(`insert into public.companions values ('${B.id}', 'Pat')`);
  assert.deepEqual((await B.from('companions').select('name')).data, [{ name: 'Pat' }]); assert.equal((await A.from('companions').select()).data.length, 0, 'not even the owner');
  assert.ok((await B.from('companions').insert({ name: 'x' })).error);
});
test('three people: the owner sees both, they do not see each other', async () => {
  wipeLogs(); setDay(22);
  assert.ifError((await A.rpc('decide_account', { target: C.id, approve: true })).error);
  assert.match((await A.rpc('decide_account', { target: D.id, approve: true })).error.message, /full/);
  const pa = await upload(A), pb = await upload(B), sb = await upload(B);
  const a = (await log(A, 22, { photos: [pa.p], with_people: [B.id] })).data, b = (await log(B, 22, { photos: [pb.p] })).data, c = (await log(C, 22)).data;
  const sees = async who => (await who.from('workouts').select()).data.map(w => w.id).sort(), ids = (...x) => x.map(w => w.id).sort();
  const board = async who => (await who.rpc('get_board')).data, url = (who, f) => who.storage.from('media').createSignedUrl(f, 60);
  assert.deepEqual(await sees(A), ids(a, b, c)); assert.deepEqual(await sees(B), ids(a, b)); assert.deepEqual(await sees(C), ids(a, c));
  assert.deepEqual((await board(A)).members.map(m => m.id), [A.id, B.id, C.id]); assert.deepEqual((await board(C)).members.map(m => m.id), [C.id, A.id]);
  assert.deepEqual((await board(B)).members.map(m => m.id), [B.id, A.id]);
  assert.deepEqual((await C.from('profiles').select()).data.map(p => p.id).sort(), [A.id, C.id].sort());
  assert.ifError((await url(C, pa.p)).error); assert.ok((await url(C, pb.p)).error, "a hidden person's photo"); assert.ok((await url(B, pa.p)).data);
  assert.ok(!(await C.storage.from('media').list(B.id)).data.some(f => pb.p.endsWith(f.name)));
  // reactions are shared, and show on the owner's workouts
  const st = (await B.from('stickers').insert({ name: 'mine', image_path: sb.p }).select().single()).data;
  assert.ifError((await url(C, sb.p)).error, 'reaction pictures are shared');
  assert.ifError((await B.from('reactions').insert({ workout_id: a.id, sticker_id: st.id })).error);
  assert.ifError((await C.from('reactions').insert({ workout_id: a.id, sticker_id: st.id })).error);
  assert.ok((await C.from('reactions').insert({ workout_id: b.id, sticker_id: st.id })).error, 'on a hidden workout');
  await A.from('reactions').insert({ workout_id: b.id, sticker_id: st.id });
  assert.equal((await C.from('reactions').select()).data.length, 2); assert.equal((await A.from('reactions').select()).data.length, 3);
  assert.equal((await board(C)).names[B.id], 'Benny');
  // gyms: theirs stay out of sight, even with the same name
  const g = (await B.from('gyms').insert({ name: 'Secret gym' }).select().single()).data;
  const gyms = async who => (await who.from('gyms').select().is('builtin', null)).data.map(x => x.name);
  assert.ok(!(await gyms(C)).includes('Secret gym')); assert.ok((await gyms(A)).includes('Secret gym'));
  assert.ok((await A.from('gyms').insert({ name: 'secret gym' })).error); assert.ifError((await C.from('gyms').insert({ name: 'Secret gym' })).error);
  await B.from('gym_types').insert({ gym_id: g.id, type: 'house' }); assert.equal((await C.from('gym_types').select()).data.length, 0);
  await log(A, 22, { gym_id: g.id }); assert.ok((await C.from('gyms').select().eq('id', g.id)).data.length === 1, 'used on a workout you see');
  // only the owner links people
  const [x, y] = [B.id, C.id].sort();
  assert.ok((await B.from('links').insert({ a: x, b: y })).error); assert.equal((await B.from('links').select()).data.length, 0);
  assert.ifError((await A.from('links').insert({ a: x, b: y })).error);
  assert.ok((await sees(C)).includes(b.id), 'old workouts too'); assert.ok((await sees(B)).includes(c.id)); assert.ifError((await url(C, pb.p)).error);
  assert.ifError((await A.from('links').delete().eq('a', x).eq('b', y)).error); assert.ok(!(await sees(C)).includes(b.id));
});
test('push-ups: the first two check each other, the third needs no approval', async () => {
  wipeLogs(); setDay(1); await log(A, 1); await log(C, 1); setDay(5);
  const send = async who => who.rpc('submit_revival', { proof: (await upload(who)).p });
  assert.ifError((await send(C)).error); let s = await streak(C); assert.equal(s.pending, false); assert.equal(s.state, 'done'); assert.equal(s.current, 4);
  assert.ifError((await send(A)).error); assert.equal((await streak(A)).pending, true);
  assert.equal((await C.from('revivals').select().eq('user_id', A.id)).data.length, 0, 'the third never sees a waiting proof');
  const r = (await B.from('revivals').select()).data; assert.equal(r.length, 1);
  assert.match((await C.rpc('review_revival', { target: r[0].id, approve: true })).error.message, /do not approve/);
  assert.ifError((await B.rpc('review_revival', { target: r[0].id, approve: true })).error); assert.equal((await streak(A)).state, 'done');
  assert.ok((await C.from('profiles').update({ checks_pushups: true }).eq('id', C.id)).error);
});
test('removing someone cuts access straight away and frees the place', async () => {
  assert.ifError((await A.rpc('decide_account', { target: B.id, approve: false })).error);
  assert.equal((await B.from('workouts').select()).data.length, 0);
  assert.ifError((await A.rpc('decide_account', { target: D.id, approve: true })).error);
  wipeLogs(); setDay(1); await log(A, 1); setDay(5); assert.ifError((await A.rpc('submit_revival', { proof: (await upload(A)).p })).error);
  assert.equal((await streak(A)).pending, false, 'nobody left to check it');
  assert.ok((await A.from('workouts').select()).data.length > 0);
});
