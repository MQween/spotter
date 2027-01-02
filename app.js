const { h, app, toastBox } = (() => {
  // Builds elements with text nodes only, so nothing a user types can run as HTML.
  const h = (tag, props, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'css') el.style.setProperty('--c', v);
      else if (k in el && k !== 'list') el[k] = v;
      else el.setAttribute(k, v);
    }
    el.append(...kids.flat().filter(k => k != null && k !== false));
    return el;
  };
  return { h, app: document.getElementById('app'), toastBox: document.getElementById('toast') };
})();

// Category colours follow Olympic plate colours.
const COLOURS = {
  'Push': '#e5383b', 'Pull': '#3b82e0', 'Legs': '#46a758', 'Full Body': '#f3f1ec',
  'Upper Body': '#a35ce6', 'Lower Body': '#f2c230', 'Arms': '#f07f3c', 'Other': '#6d7277'
};
const INTENSITY = ['Chilling!!', 'Maintenance', 'Light Weight Baby'];
const EFFORT_COLOURS = { 'Chilling!!': '#efe2c0', 'Maintenance': '#89cff0', 'Light Weight Baby': '#dc143c' }; // Analysis only
// Chart colours, the same on every phone: the owner is black, the buddy grey, the third person dark green.
// Workout type and intensity bars only start in them, then blend into their own colour over this many pixels.
const PEOPLE = { owner: ['#000', 54], buddy: ['#b4b8bc', 36], third: ['#23803f', 36] };
const MAX_UPLOAD = 50 * 1024 * 1024;
const PAGE = 20;

// Set when the page was opened from an email link. Read before Supabase clears the address.
const link = new URLSearchParams(location.hash.slice(1));
let resetting = link.get('type') === 'recovery' && link.has('access_token');
const cfg = window.SPOTTER || {};
const db = cfg.url && cfg.key ? supabase.createClient(cfg.url, cfg.key) : null;
let me = null, board = null, workouts = [], stickers = [], revivals = [], accounts = [], limit = PAGE, hasMore = false;
let tab = 'workouts', month = '', picked = '', monthWorkouts = [], monthRevivals = [];
let titles = [], worn = new Map(), hidden = new Set(), links = [], companions = []; // worn: who has which title, hidden: people hidden in the calendar
let feedback = [], health = null, extraErrors = {}, recent = [], gymTypes = [], gyms = [], faces = new Map(), history = [], section = 'reactions', period = 30;
const urls = new Map(); // storage path -> { url, until }

// ---------- Helpers ----------

let toastTimer;
function toast(msg) {
  // A dialog covers the page, so show the message inside the open one.
  (document.querySelector('dialog[open]') || document.body).append(toastBox);
  toastBox.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastBox.textContent = ''; }, 5000);
}
const must = ({ data, error }) => { if (error) throw error; return data; };

// Runs an action with its button disabled, so a double tap can't send twice.
async function act(btn, fn) {
  if (btn.disabled) return;
  btn.disabled = true;
  try { await fn(); }
  catch (e) { toast(e.message === 'Failed to fetch' ? 'No connection. Try again.' : e.message || 'Something went wrong.'); }
  finally { btn.disabled = false; }
}
const button = (text, fn, cls) => h('button', { type: 'button', className: cls || '', onclick: e => act(e.currentTarget, fn) }, text);

// Dates are plain YYYY-MM-DD strings from the server, handled as UTC to avoid shifts.
const shift = (iso, n) => { const d = new Date(iso + 'T00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const pretty = iso => new Date(iso + 'T00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const short = iso => new Date(iso + 'T00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const nextMonth = (ym, n) => { const d = new Date(ym + '-01T00:00Z'); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
const dayName = iso => iso === board.today ? 'Today' : iso === shift(board.today, -1) ? 'Yesterday' : pretty(iso);
const days = n => `${n} ${n === 1 ? 'day' : 'days'}`;
const nameOf = id => id === me.id ? 'You' : board.members.find(m => m.id === id)?.name || board.names[id] || 'Former member';

function dialog(title, content, cls) {
  const d = h('dialog', { className: cls || '', ariaLabel: title },
    h('div', { className: 'dhead' }, h('h2', null, title), button('Close', () => d.close(), 'quiet')), content);
  d.addEventListener('close', () => { document.body.append(toastBox); d.remove(); });
  document.body.append(d);
  d.showModal();
  return d;
}
function confirmBox(title, text, yes, fn) {
  const d = dialog(title, h('div', { className: 'stack' }, h('p', null, text),
    h('div', { className: 'row' }, button(yes, async () => { await fn(); d.close(); }, 'primary'), button('Cancel', () => d.close()))));
}

// ---------- Pictures ----------

async function readImage(file) {
  const img = new Image(), url = URL.createObjectURL(file);
  try { img.src = url; await img.decode(); return img; }
  catch { throw new Error(`Your browser can't read "${file.name}". Try a JPG or PNG.`); }
  finally { URL.revokeObjectURL(url); }
}
async function draw(img, [x, y, w, h], outW, outH, type) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(outW)); c.height = Math.max(1, Math.round(outH));
  c.getContext('2d').drawImage(img, x, y, w, h, 0, 0, c.width, c.height);
  const blob = await new Promise(r => c.toBlob(r, type, 0.82));
  if (!blob) throw new Error("That picture couldn't be processed. Try a smaller one.");
  return blob;
}
async function shrink(file, max) {
  const img = await readImage(file), w = img.naturalWidth, h = img.naturalHeight, k = Math.min(1, max / Math.max(w, h));
  return draw(img, [0, 0, w, h], w * k, h * k, 'image/jpeg');
}
// The calendar shows many photos at once, so each workout also gets a small copy.
const thumbOf = path => path.replace(/\.\w+$/, '-s.jpg');
async function saveThumb(file, path) {
  try {
    const blob = await shrink(file, 500);
    must(await db.storage.from('media').upload(thumbOf(path), blob, { contentType: blob.type, cacheControl: '31536000' }));
  } catch { /* the calendar falls back to the full photo */ }
}

// Round crop: drag to move, pinch or use the slider to zoom, arrow keys also move.
function cropper() {
  const VIEW = 240, touches = new Map();
  let img, gif, zoom = 1, x = 0, y = 0, gap = 0;
  const pic = h('img', { alt: '', draggable: false });
  const view = h('div', { className: 'crop', tabIndex: 0, role: 'application', ariaLabel: 'Crop. Arrow keys move the picture.' }, pic);
  const slider = h('input', { id: 'szoom', type: 'range', min: 1, max: 4, step: 0.01, value: 1 });
  const zoomRow = h('label', null, 'Zoom', slider);
  const hint = h('p', { className: 'dim' });
  const el = h('div', { className: 'cropbox', hidden: true }, view, hint, zoomRow);
  const base = () => VIEW / Math.min(img.naturalWidth, img.naturalHeight);
  function place() {
    const k = base() * zoom, w = img.naturalWidth * k, t = img.naturalHeight * k;
    x = Math.min(0, Math.max(VIEW - w, x)); y = Math.min(0, Math.max(VIEW - t, y)); // never show a gap
    Object.assign(pic.style, { width: `${w}px`, height: `${t}px`, transform: `translate(${x}px, ${y}px)` });
  }
  function setZoom(z) { // keeps the middle of the circle still
    z = Math.min(4, Math.max(1, z));
    x = VIEW / 2 - (VIEW / 2 - x) * z / zoom; y = VIEW / 2 - (VIEW / 2 - y) * z / zoom;
    zoom = z; slider.value = z; place();
  }
  const spread = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  slider.oninput = () => setZoom(+slider.value);
  view.onpointerdown = e => {
    if (gif || !img) return;
    view.setPointerCapture(e.pointerId); touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) gap = spread();
  };
  view.onpointermove = e => {
    const was = touches.get(e.pointerId);
    if (!was) return;
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    x += (e.clientX - was.x) / touches.size; y += (e.clientY - was.y) / touches.size;
    if (touches.size === 2) { const now = spread(); if (gap) setZoom(zoom * now / gap); gap = now; }
    place();
  };
  view.onpointerup = view.onpointercancel = e => touches.delete(e.pointerId);
  view.onkeydown = e => {
    const step = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] }[e.key];
    if (!step || gif || !img) return;
    e.preventDefault(); x += step[0]; y += step[1]; place();
  };
  return {
    el,
    async open(file) {
      el.hidden = true; img = null; gif = null; touches.clear();
      if (!file) return;
      const loaded = await readImage(file);
      URL.revokeObjectURL(pic.src); pic.src = URL.createObjectURL(file);
      if (file.type === 'image/gif') gif = file;
      img = loaded; zoom = 1; slider.value = 1;
      x = (VIEW - img.naturalWidth * base()) / 2; y = (VIEW - img.naturalHeight * base()) / 2;
      zoomRow.hidden = Boolean(gif);
      hint.textContent = gif ? 'GIFs keep moving, so they use the middle of the picture.' : 'Drag to move. Pinch or use the slider to zoom.';
      el.hidden = false; place();
    },
    async result() {
      if (!img) throw new Error('Choose a picture first.');
      if (gif) {
        if (gif.size > 2 * 1024 * 1024) throw new Error('That GIF is over 2 MB. Pick a smaller one.');
        return gif;
      }
      const k = base() * zoom;
      return draw(img, [-x / k, -y / k, VIEW / k, VIEW / k], 320, 320, 'image/png');
    }
  };
}
async function upload(blob, folder) {
  if (blob.size > MAX_UPLOAD) throw new Error('That file is over 50 MB. Trim the video or use a photo.');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' }[blob.type];
  if (!ext) throw new Error('Use a photo, or an MP4, MOV or WebM video.');
  const path = `${me.id}/${folder}/${crypto.randomUUID()}.${ext}`;
  must(await db.storage.from('media').upload(path, blob, { contentType: blob.type, cacheControl: '31536000' }));
  return path;
}
const removeFiles = paths => paths.length ? db.storage.from('media').remove(paths) : null;

// Uploads, then saves. If the save is refused, the uploads are cleaned up.
async function uploadThen(blobs, folder, save) {
  const done = [];
  try {
    for (const b of blobs) done.push(await upload(b, folder));
    return await save(done);
  } catch (e) { await removeFiles(done); throw e; }
}
async function signUrls(paths) {
  const need = [...new Set(paths)].filter(p => !(urls.get(p)?.until > Date.now()));
  if (!need.length) return;
  for (const r of must(await db.storage.from('media').createSignedUrls(need, 3600)))
    if (r.signedUrl) urls.set(r.path, { url: r.signedUrl, until: Date.now() + 50 * 60000 });
}
const src = path => urls.get(path)?.url || '';

// ---------- Loading ----------

const WORKOUT = '*, reactions(id, user_id, sticker_id)';

async function load() {
  const profile = must(await db.from('profiles').select().eq('id', me.id).maybeSingle());
  if (!profile) { await db.auth.signOut(); return; }
  me = { ...me, ...profile };
  if (me.status !== 'approved') return renderWaiting();
  const [b, w, s, r, a, g, pr, tt, gt, fb, used, hp, ln, co] = await Promise.all([
    db.rpc('get_board'),
    db.from('workouts').select(WORKOUT)
      .order('workout_date', { ascending: false }).order('created_at', { ascending: false }).limit(limit + 1),
    db.from('stickers').select().order('created_at'),
    db.from('revivals').select().eq('status', 'pending'),
    me.is_owner ? db.rpc('list_accounts') : { data: [] },
    db.from('gyms').select().order('name').order('location'),
    db.from('profiles').select('id, avatar_path, title_id').eq('status', 'approved'),
    db.from('titles').select().order('min_days').order('name'),
    db.from('gym_types').select(),
    db.from('feedback').select().order('done').order('created_at', { ascending: false }),
    db.from('reactions').select('sticker_id').eq('user_id', me.id).order('created_at', { ascending: false }).limit(200),
    me.is_owner && tab === 'settings' ? db.rpc('app_health') : { data: health },
    me.is_owner ? db.from('links').select() : { data: [] },
    db.from('companions').select('name').order('name')
  ]);
  board = must(b); closesAt = board.closes_in == null ? 0 : Date.now() + board.closes_in * 1000; workouts = must(w); stickers = must(s); revivals = must(r); accounts = must(a);
  gyms = must(g).sort((a, b) => !!a.builtin - !!b.builtin); gymTypes = must(gt);
  // Extras: if one fails, only its own settings section says so.
  extraErrors = { feedback: fb.error, health: hp.error };
  if (!fb.error) feedback = fb.data;
  if (!hp.error) health = hp.data;
  recent = [...new Set(must(used).map(r => r.sticker_id))]; links = must(ln); companions = must(co).map(c => c.name);
  faces = new Map(must(pr).map(x => [x.id, x.avatar_path]));
  titles = must(tt); worn = new Map(pr.data.map(x => [x.id, x.title_id]));
  hasMore = workouts.length > limit;
  workouts = workouts.slice(0, limit);
  month ||= board.today.slice(0, 7);
  picked ||= board.today;
  if (tab === 'calendar') await loadMonth();
  if (tab === 'analysis') await loadHistory();
  await signUrls([...workouts.flatMap(x => x.photos), ...stickers.map(x => x.image_path), ...revivals.map(x => x.proof_path),
    ...[...faces.values()].filter(Boolean)]);
  renderMain();
  clearOldBadges();
}
// Custom streak badges are gone, so delete the pictures each person had uploaded for them. Can go once everyone has updated.
let cleared = false;
async function clearOldBadges() {
  if (cleared) return;
  cleared = true;
  const { data } = await db.storage.from('media').list(`${me.id}/badges`);
  if (data?.length) await removeFiles(data.map(f => `${me.id}/badges/${f.name}`));
}
// Days from the month before that share the first week. Weeks start on Monday.
const daysBefore = () => (new Date(month + '-01T00:00Z').getUTCDay() + 6) % 7;
async function loadMonth() {
  const from = shift(`${month}-01`, -daysBefore()), to = shift(nextMonth(month, 1) + '-01', -1);
  const [w, r] = await Promise.all([
    db.from('workouts').select(WORKOUT).gte('workout_date', from).lte('workout_date', to).order('created_at', { ascending: false }),
    db.from('revivals').select('user_id, revive_date').eq('status', 'approved').gte('revive_date', from).lte('revive_date', to)
  ]);
  monthWorkouts = must(w); monthRevivals = must(r);
  await signUrls(monthWorkouts.flatMap(x => x.photos.length ? [...x.photos, thumbOf(x.photos[0])] : []));
}
async function loadHistory() {
  const rows = [], step = 1000; // the server sends at most 1000 rows at a time
  for (;;) {
    const part = must(await db.from('workouts').select('id, user_id, workout_date, category, intensity, with_people, gym_id')
      .order('workout_date').order('id').range(rows.length, rows.length + step - 1));
    rows.push(...part);
    if (part.length < step) break;
  }
  history = rows;
}
let loading = null;
function refresh() { return loading ||= load().finally(() => { loading = null; }); }
// After a change, wait for any load already running, then fetch again.
async function reload() { if (loading) await loading.catch(() => {}); return refresh(); }
const quietRefresh = () => {
  if (me && document.visibilityState === 'visible' && !document.querySelector('dialog[open]') && !document.querySelector('video')?.currentTime)
    refresh().catch(() => {});
};

// An app left open on a phone keeps running old code, so look for a newer release.
// cache: 'reload' also replaces the browser's saved copy of the page.
const VERSION = document.querySelector('meta[name=version]').content;
async function checkVersion() {
  if (document.visibilityState !== 'visible') return;
  try {
    const page = await (await fetch(location.pathname, { cache: 'reload' })).text();
    const latest = new DOMParser().parseFromString(page, 'text/html').querySelector('meta[name=version]')?.content;
    // Never interrupt someone filling in a form, and try each release only once.
    if (!latest || latest === VERSION || document.querySelector('dialog[open], .gate form') || sessionStorage.updated === latest) return;
    sessionStorage.updated = latest;
    location.reload();
  } catch { /* offline: try again next time */ }
}

// ---------- Sign in, sign up, waiting ----------

function renderGate(signup = false) {
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        const f = new FormData(form), email = f.get('email').trim(), password = f.get('password');
        if (signup) {
          const display_name = f.get('name').trim();
          if (!display_name) throw new Error('Enter your name.');
          const { session } = must(await db.auth.signUp({ email, password, options: { data: { display_name } } }));
          if (!session) renderCheckEmail(email);
        } else must(await db.auth.signInWithPassword({ email, password }));
      });
    }
  },
    signup && h('label', null, 'Your name', h('input', { id: 'name', name: 'name', required: true, maxLength: 30, autocomplete: 'nickname' })),
    h('label', null, 'Email', h('input', { id: 'email', name: 'email', type: 'email', required: true, autocomplete: 'email' })),
    h('label', null, 'Password', h('input', { id: 'password', name: 'password', type: 'password', required: true, minLength: signup ? 8 : 1, autocomplete: signup ? 'new-password' : 'current-password' })),
    signup && h('p', { className: 'dim' }, 'At least 8 characters. The owner approves you before you can see anything.'),
    h('button', { className: 'primary' }, signup ? 'Create account' : 'Sign in'));
  app.replaceChildren(h('div', { className: 'gate' },
    h('div', null, h('h1', null, 'Spotter'), h('p', { className: 'dim' }, 'Log workouts. Keep the streak alive.')),
    form, !signup && button('Forgot password?', () => renderForgot(form.querySelector('#email').value), 'quiet'),
    button(signup ? 'I already have an account' : 'Create an account', () => renderGate(!signup), 'quiet')));
}
function renderForgot(email = '') {
  const form = h('form', { onsubmit: e => {
    e.preventDefault();
    act(form.querySelector('.primary'), async () => {
      const to = form.querySelector('input').value.trim();
      const { error } = await db.auth.resetPasswordForEmail(to, { redirectTo: location.origin + location.pathname });
      if (error) throw error.status === 429 ? new Error('Too many emails sent. Wait an hour and try again.') : error;
      // Says the same whether or not the account exists, so nobody can check who has one.
      app.replaceChildren(h('div', { className: 'gate' }, h('h1', null, 'Check your email'),
        h('p', null, `If ${to} has an account, a link to set a new password is on its way. Look in spam if it isn't there.`),
        h('p', { className: 'dim' }, 'The link opens in your browser. Set the new password there, then sign in to the app with it.'),
        button('Back to sign in', () => renderGate(), 'primary')));
    });
  } }, h('label', null, 'Email', h('input', { id: 'email', type: 'email', required: true, autocomplete: 'email', value: email })),
    h('button', { className: 'primary' }, 'Send reset link'));
  app.replaceChildren(h('div', { className: 'gate' }, h('div', null, h('h1', null, 'Forgot password'),
    h('p', { className: 'dim' }, "We'll email you a link to set a new one.")), form, button('Back to sign in', () => renderGate(), 'quiet')));
}
function renderReset(user) {
  const field = (id, label) => h('label', null, label, h('input', { id, type: 'password', required: true, autocomplete: 'new-password', minLength: 8 }));
  const form = h('form', { onsubmit: e => {
    e.preventDefault();
    act(form.querySelector('.primary'), async () => {
      const [next, again] = [...form.querySelectorAll('input[type=password]')].map(i => i.value);
      if (next !== again) throw new Error("The passwords don't match.");
      must(await db.auth.updateUser({ password: next }));
      await db.auth.signOut({ scope: 'others' });
      resetting = false; me = { id: user.id, email: user.email };
      toast('Password changed.'); await reload();
    });
  } }, h('input', { type: 'email', value: user.email, autocomplete: 'username', hidden: true, readOnly: true }),
    field('pwnew', 'New password (at least 8 characters)'), field('pwagain', 'New password again'),
    h('button', { className: 'primary' }, 'Save new password'));
  app.replaceChildren(h('div', { className: 'gate' }, h('div', null, h('h1', null, 'New password'), h('p', { className: 'dim' }, user.email)), form));
}
function renderCheckEmail(email) {
  app.replaceChildren(h('div', { className: 'gate' }, h('h1', null, 'Check your email'),
    h('p', null, `We sent a link to ${email}. Tap it, then come back here and sign in. Look in spam if it isn't there.`),
    button('Sign in', () => renderGate(), 'primary')));
}
function renderWaiting() {
  const no = me.status === 'rejected';
  app.replaceChildren(h('div', { className: 'gate' },
    h('h1', null, no ? 'No access' : 'Waiting for approval'),
    h('p', null, no ? 'The owner has not given this account access.' : `You're signed up as ${me.display_name}. Tell the owner, and this page opens once they approve you.`),
    button('Check again', reload, 'primary'), button('Sign out', signOut, 'quiet')));
}
const signOut = async () => { must(await db.auth.signOut()); };

// ---------- Main screen ----------

function streakText(m) {
  const s = m.streak, you = m.id === me.id;
  if (s.state === 'none') return you ? 'Log a workout to start your streak.' : 'No workouts yet.';
  if (s.state === 'broken') return s.lost_length ? `Streak dead after ${days(s.lost_length)}.` : 'Streak dead. The next workout starts a new one.';
  if (s.state === 'done') return `Trained today. Next workout by ${short(s.train_by)}.`;
  if (s.train_by === board.today) return you ? 'Train today or the streak dies.' : 'Has to train today or the streak dies.';
  return `${s.rest_used} of 2 rest days used. Next workout by ${short(s.train_by)}.`;
}
// Profile picture, or the first letter of the name.
function face(id, name) {
  const url = faces.get(id) && src(faces.get(id));
  return url ? h('img', { className: 'face', src: url, alt: '' }) : h('span', { className: 'face', ariaHidden: 'true' }, (name || '?')[0]);
}
// A real flame changes colour as it gets hotter. Here the streak heats it up, one step every 30 days.
const FLAMES = [
  { from: 0, name: 'Red', outer: '#e5383b', inner: '#ff8a7a' }, { from: 30, name: 'Orange', outer: '#f9771c', inner: '#ffc27d' },
  { from: 60, name: 'Yellow', outer: '#f7c325', inner: '#fff2ad' }, { from: 90, name: 'White', outer: '#fffaf0', inner: '#ffd9a0' },
  { from: 120, name: 'Blue', outer: '#2f86ff', inner: '#bfe2ff' }
];
const flame = days => { const f = FLAMES.findLast(x => days >= x.from); return `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="${f.outer}" d="M12.5 1.5c.8 4.200 6.5 6.800 6.5 13a7 7 0 0 1-14 0c0-3.200 1.600-5.200 3-6.800.2 1.900.9 2.900 1.900 3.400C9.5 7.5 10.300 4 12.5 1.5z"/><path fill="${f.inner}" d="M12.300 12c.4 1.900 2.700 2.800 2.700 5.200a3 3 0 0 1-6 0c0-1.400.6-2.300 1.300-3 .2.7.5 1 .9 1.200-.1-1.300.3-2.5 1.100-3.400z"/></svg>`; };
const badge = days => h('span', { className: 'badge flame', innerHTML: flame(days) });
// Last 30 minutes for logging the day before yesterday. The time left comes from the database, not the phone's clock.
let closesAt = 0;
const extraDay = () => shift(board.today, -2);
const weekday = iso => pretty(iso).split(/[ ,]/)[0];
const countdown = () => {
  queueMicrotask(tick); // fill it in as soon as it is on the page
  return h('p', { className: 'countdown', role: 'timer', hidden: true }, h('b'), ` left to log ${weekday(extraDay())}`);
};
function tick() {
  const left = Math.ceil((closesAt - Date.now()) / 1000);
  document.querySelectorAll('.countdown').forEach(c => {
    c.hidden = left <= 0 || left > 1800;
    c.firstChild.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  });
  if (closesAt && left <= 0) {
    // Too late now, so an open form can't pick that day any more.
    document.querySelectorAll('dialog input[name=date]').forEach(i => { if (i.value === extraDay()) { i.checked = false; i.disabled = true; } });
    if (left < 0) { closesAt = 0; quietRefresh(); }
  }
}
const myDays = () => board.members.find(m => m.id === me.id).streak.current;
// A dead streak replaces your title until you train again.
function title(m) {
  if (m.streak.state === 'broken') return h('p', { className: 'title dead' }, 'Skippa Sir!');
  const t = titles.find(x => x.id === worn.get(m.id));
  return t && h('p', { className: `title ${t.look || ''}` }, t.name);
}
function streakPanel(m) {
  const s = m.streak;
  return h('section', { className: 'streak' },
    h('div', { className: 'top' },
      face(m.id, m.name),
      h('div', { className: 'who' }, h('h2', null, m.id === me.id ? `${m.name} (you)` : m.name), title(m), h('p', { className: 'dim' }, streakText(m))),
      badge(s.current), h('div', { className: 'count' }, String(s.current), h('small', null, `best ${s.best}`))),
    h('div', { className: 'bar', role: 'img', ariaLabel: `Last 14 days: ${m.days.filter(d => d.category).length} workout days` },
      m.days.map(d => h('div', {
        className: `plate ${d.category ? '' : d.revived ? 'revived' : 'rest'} ${d.date === board.today ? 'today' : ''}`,
        css: COLOURS[d.category], title: `${short(d.date)}: ${d.category || (d.revived ? '100 push-ups' : d.date === board.today ? 'nothing yet' : 'rest')}`
      }))),
    h('div', { className: 'ends' }, h('span', null, short(m.days[0].date)), h('span', null, 'Today')));
}
function reviveNotice() {
  const s = board.members.find(m => m.id === me.id).streak;
  if (s.pending) return h('section', { className: 'notice' }, h('h2', null, 'Push-ups sent'), h('p', null, 'Your buddy has to approve them before the streak comes back.'));
  if (!s.can_revive && !s.recovery_used) return null;
  const third = shift(s.lost_day, 3), late = third >= board.earliest; // the missed day can still be logged
  const early = s.lost_length < 5;
  if (s.recovery_used && s.state !== 'broken') return null; // already on to a new streak
  return h('section', { className: 'notice' },
    h('h2', null, `Your ${s.lost_length}-day streak died`),
    s.recovery_used && h('p', null, 'It has already used its recovery, so it stays dead. Your next workout starts a new one.'),
    s.can_revive && h('p', null, `Do 100 push-ups by the end of ${dayName(s.revive_by).toLowerCase() === 'today' ? 'today' : pretty(s.revive_by)} and it comes back. ${me.checks_pushups ? 'Your buddy checks the proof.' : 'Send a photo or video as proof.'}`),
    late && h('p', { className: 'dim' }, `Trained ${dayName(third) === 'Yesterday' ? 'yesterday' : `on ${weekday(third)}`} and forgot to log it? Log it ${dayName(third) === 'Yesterday' ? 'now' : 'by 2:30 am'} and the streak survives without push-ups.`),
    s.can_revive && h('p', { className: 'dim' }, early ? 'A streak gets one recovery before it reaches 5 days, and one after.' : 'This is the only recovery a streak gets once it has reached 5 days.'),
    s.can_revive && h('div', { className: 'row' }, button('Send push-up proof', reviveForm, 'primary')));
}
function reviveForm() {
  const file = h('input', { id: 'proof', type: 'file', accept: 'image/*,video/*', required: true });
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        const f = file.files[0];
        const blob = f.type.startsWith('video/') ? f : await shrink(f, 1600);
        await uploadThen([blob], 'proof', async ([p]) => must(await db.rpc('submit_revival', { proof: p })));
        d.close(); await reload();
        toast(board.members[0].streak.pending ? 'Sent to your buddy.' : 'Streak revived.');
      });
    }
  }, h('p', null, 'Upload a photo or a short video, up to 50 MB.'),
    h('label', null, 'Proof', file), h('button', { className: 'primary' }, 'Send proof'));
  const d = dialog('100 push-ups', form);
}
function reviewNotice(r) {
  const review = approve => async () => {
    must(await db.rpc('review_revival', { target: r.id, approve }));
    toast(approve ? 'Streak revived.' : 'Proof rejected.'); await reload();
  };
  const url = src(r.proof_path);
  return h('section', { className: 'notice' },
    h('h2', null, `Did ${nameOf(r.user_id)} do 100 push-ups?`),
    /\.(mp4|mov|webm)$/.test(r.proof_path) ? h('video', { src: url, controls: true, playsInline: true, preload: 'metadata' }) : h('img', { src: url, alt: 'Push-up proof' }),
    h('div', { className: 'row' }, button('Approve', review(true), 'primary'), button('Reject', review(false)),
      h('a', { href: url, target: '_blank', rel: 'noopener', style: 'color:inherit' }, 'Open file')));
}
function requestNotice(a) {
  return h('section', { className: 'notice' }, h('h2', null, `${a.display_name} wants to join`),
    h('p', null, `${a.email}. ${a.verified ? 'They have verified this email.' : 'This email is not verified yet, so check with them that it is theirs.'}`),
    h('div', { className: 'row' }, button('Approve', () => decide(a, true), 'primary'), button('Reject', () => decide(a, false))));
}
async function decide(a, approve) {
  must(await db.rpc('decide_account', { target: a.id, approve }));
  toast(approve ? `${a.display_name} is in.` : `${a.display_name} has no access.`);
  await reload();
}

const ICONS = {
  workouts: '<path d="M2 12h20M6 6v12M9 4v16M15 4v16M18 6v12"/>',
  calendar: '<path d="M4 6h16v14H4zM4 10h16M8 3v5M16 3v5"/>',
  analysis: '<path d="M4 20h16M7 20v-7M12 20V5M17 20v-10"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'
};
const TABS = { workouts: ['Workouts', workoutsTab], calendar: ['Calendar', calendarTab], analysis: ['Analysis', analysisTab], settings: ['Settings', settingsTab] };
const todo = () => accounts.some(a => a.status === 'pending') || revivals.some(r => r.user_id !== me.id);

function renderMain() {
  if (!launched) { launched = true; showCounts(7000); }
  app.replaceChildren(
    h('header', null, h('h1', null, 'Spotter')),
    h('main', null, TABS[tab][1]()),
    h('nav', { ariaLabel: 'Sections' }, Object.entries(TABS).map(([k, [label]]) => {
      const b = h('button', { type: 'button', 'aria-current': k === tab ? 'page' : null, onclick: () => { if (k === 'workouts') showCounts(4000); openTab(k); } },
        h('span', { innerHTML: `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[k]}</svg>` }), label);
      if (k === 'workouts' && tab !== k && todo()) b.append(h('i', { title: 'Something needs your approval' }));
      return b;
    })));
}
function openTab(k) {
  tab = k; renderMain(); scrollTo(0, 0);
  reload().catch(e => toast(e.message));
}
function workoutsTab() {
  const groups = workouts.reduce((m, w) => m.set(w.workout_date, [...(m.get(w.workout_date) || []), w]), new Map());
  return [
    ...accounts.filter(a => a.status === 'pending').map(requestNotice),
    h('div', { className: 'streaks' }, board.members.map(streakPanel)),
    closesAt > 0 && !workouts.some(w => w.user_id === me.id && w.workout_date === extraDay()) && countdown(),
    reviveNotice(),
    ...revivals.filter(r => r.user_id !== me.id).map(reviewNotice),
    ...[...groups].flatMap(([d, list]) => [h('h2', { className: 'day' }, dayName(d)), h('div', { className: 'feed' }, list.map(card))]),
    !workouts.length && h('p', { className: 'empty' }, 'No workouts yet. Log the first one.'),
    hasMore && button('Show older', async () => { limit += PAGE; await reload(); }, 'more'),
    button('Log workout', () => workoutForm(), 'primary log')
  ].filter(Boolean);
}

// ---------- Calendar ----------

// How a day is shared when three people trained. Corners in percent, pulled in a little so the borders fit.
const THIRDS = {
  fan: { name: 'fan', where: ['left', 'top right', 'bottom right'],
    parts: ['3.1 1.7, 14.5 1.7, 46.7 50, 14.5 98.3, 3.1 98.3', '21.1 1.7, 96.9 1.7, 96.9 48.3, 52.1 48.3', '52.1 51.7, 96.9 51.7, 96.9 98.3, 21.1 98.3'] },
  strips: { name: 'slanted strips', where: ['bottom left', 'top right', 'in the middle'],
    parts: ['3.1 25, 76.4 98.3, 3.1 98.3', '23.6 1.7, 96.9 1.7, 96.9 75', '3.1 1.7, 16.6 1.7, 96.9 82.1, 96.9 98.3, 83.4 98.3, 3.1 17.9'] }
};
let thirds = 'fan';
try { if (localStorage.getItem('thirds') === 'strips') thirds = 'strips'; } catch {} // remembered on this device
function calendarTab() {
  const first = new Date(month + '-01T00:00Z'), before = daysBefore();
  const total = +shift(nextMonth(month, 1) + '-01', -1).slice(8);
  const move = n => async () => {
    month = nextMonth(month, n);
    picked = month === board.today.slice(0, 7) ? board.today : `${month}-01`;
    await reload();
  };
  const shown = board.members.filter(m => !hidden.has(m.id)), shape = THIRDS[thirds];
  const cell = date => {
    const said = [];
    const found = shown.map(m => {
      const all = monthWorkouts.filter(x => x.user_id === m.id && x.workout_date === date);
      const w = all.find(x => x.photos.length) || all[0];
      if (!w && !monthRevivals.some(r => r.user_id === m.id && r.revive_date === date)) return null;
      said.push(`${nameOf(m.id)}: ${w ? w.category : '100 push-ups'}`);
      return { url: w?.photos.length > 0 && (src(thumbOf(w.photos[0])) || src(w.photos[0])), colour: w && COLOURS[w.category] };
    }).filter(Boolean).slice(0, 3);
    // Two people: bottom left and top right. Three: whichever layout is picked. The first is you, if you trained.
    const split = ['', '', 'split', `trio ${thirds}`][found.length];
    const parts = found.length === 3 ? shape.parts : ['3 8, 3 97, 92 97', '8 3, 97 3, 97 92'];
    const tiles = found.map((f, i) => h('span', { className: `tile who${i} ${f.colour ? '' : 'revived'}`, css: f.colour,
      style: split ? `${f.colour ? `--c:${f.colour};` : ''}clip-path:polygon(${parts[i].replace(/[\d.]+/g, '$&%')})` : null },
    f.url && h('img', { src: f.url, alt: '', draggable: false })));
    if (split) { // clipping cuts off normal borders, so draw each part's edge on top
      tiles.push(h('span', { className: 'edges', innerHTML: `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${
        found.map((f, i) => `<polygon points="${parts[i]}" style="stroke:${f.colour || '#c9cbce'}"/>`).join('')}</svg>` }));
    }
    return h('button', {
      type: 'button', className: `${date === board.today ? 'today' : ''} ${split} ${date < month ? 'before' : ''}`, disabled: date > board.today,
      'aria-pressed': String(date === picked), ariaLabel: `${pretty(date)}. ${said.join(', ') || 'No workouts'}`,
      onclick: () => { picked = date; renderMain(); }
    }, tiles, h('b', null, String(+date.slice(8))));
  };
  const list = monthWorkouts.filter(w => w.workout_date === picked && !hidden.has(w.user_id));
  const push = monthRevivals.filter(r => r.revive_date === picked && !hidden.has(r.user_id));
  const next = button('Next', move(1));
  next.disabled = month >= board.today.slice(0, 7);
  return [
    h('div', { className: 'month' }, button('Previous', move(-1)),
      h('h2', null, first.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })), next),
    board.members.length > 1 && h('div', { className: 'row filters' }, board.members.map(m => button(`${hidden.has(m.id) ? 'Show' : 'Hide'} ${m.name}`, () => {
      if (!hidden.delete(m.id)) hidden.add(m.id);
      renderMain();
    }, hidden.has(m.id) ? 'off' : '')),
    shown.length > 2 && h('button', { type: 'button', className: 'layout', title: 'Switch layout', ariaLabel: `Days with three people: ${shape.name}. Switch layout`,
      innerHTML: `<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${shape.parts.map(p => `<polygon points="${p}"/>`).join('')}</svg>`,
      onclick: () => { thirds = thirds === 'fan' ? 'strips' : 'fan'; try { localStorage.setItem('thirds', thirds); } catch {} renderMain(); } })),
    h('div', { className: 'cal' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => h('small', null, d)),
      Array.from({ length: before + total }, (_, i) => cell(shift(`${month}-01`, i - before)))),
    shown.length > 1 && h('p', { className: 'dim small' }, shown.length > 2 ? `When all three train: ${shown.slice(0, 3).map((m, i) => `${nameOf(m.id)} ${shape.where[i]}`).join(', ')}.` : `When both train: ${nameOf(shown[0].id)} bottom left, ${nameOf(shown[1].id)} top right.`),
    h('div', { className: 'key' }, Object.entries(COLOURS).map(([c, css]) => h('span', { className: 'tag', css }, c))),
    h('h2', { className: 'day' }, dayName(picked)),
    ...push.map(r => h('p', { className: 'dim' }, `${nameOf(r.user_id)} revived a streak with 100 push-ups.`)),
    list.length ? h('div', { className: 'feed' }, list.map(card)) : !push.length && h('p', { className: 'dim' }, 'No workouts this day.')
  ].filter(Boolean);
}

// Reactions sit on the photo and slide in and out. Tucked-away ones stay that way until the app is reopened.
const tucked = new Set();
function tray(id, chips) {
  const list = h('div', { className: 'stuck' }, chips);
  const arrow = h('span'), toggle = h('button', { type: 'button', className: 'pull', onclick: () => {
    if (!tucked.delete(id)) tucked.add(id);
    show();
  } }, arrow);
  const el = h('div', { className: 'tray' }, list, toggle);
  function show() {
    const hide = tucked.has(id);
    el.classList.toggle('in', hide); list.inert = hide;
    arrow.textContent = hide ? '>' : '<';
    toggle.ariaLabel = hide ? 'Show reactions' : 'Hide reactions';
    toggle.ariaExpanded = String(!hide);
  }
  show();
  return el;
}

const partners = w => [...w.with_people.map(id => id === me.id ? 'you' : nameOf(id)), ...w.with_names];
const listOf = x => x.length < 2 ? x.join('') : `${x.slice(0, -1).join(', ')} and ${x.at(-1)}`;
function details(w) {
  const mates = partners(w);
  const parts = [
    w.intensity && `Intensity: ${w.intensity}`,
    gymName(gyms.find(g => g.id === w.gym_id), w.user_id),
    mates.length > 0 && `Trained with ${listOf(mates)}`
  ].filter(Boolean);
  return parts.length > 0 && h('div', { className: 'facts' }, parts.map(x => h('span', null, x)));
}


// ---------- Songs ----------

const SONG_PAGE = /^https:\/\/(open\.spotify\.com|((www|m|on)\.)?soundcloud\.com)\/\S+$/;
const SONG_COVER = /^https:\/\/([a-z0-9-]+\.)*(spotifycdn\.com|scdn\.co|sndcdn\.com)\/\S+$/;
const NO_SONG = { song_url: null, song_title: null, song_artist: null, song_image: null };
const cut = (s, n) => [...s].slice(0, n).join('').trim() || null;
// Spotify's lookup leaves the artist out, so our own function reads it. No answer just means no artist.
async function spotifyArtist(path) {
  const [, type, id] = path.match(/\/(track|album)\/([A-Za-z0-9]{22})$/) || [];
  if (!id) return null;
  try {
    const slow = new Promise(r => setTimeout(r, 9000, {}));
    const { data } = await Promise.race([db.functions.invoke('song-artist', { body: { type, id } }), slow]);
    return data?.artist || null;
  } catch { return null; }
}
// Both services look a link up for free, without an account. Accepts the whole text their share buttons copy.
async function findSong(text) {
  if (!text) return NO_SONG;
  let link;
  try { link = new URL(text.match(/https?:\/\/\S+/)?.[0] || `https://${text}`); } catch { throw new Error("That isn't a link."); }
  if (link.hostname === 'spotify.link') throw new Error("Spotify's short links can't be read. Open it, then copy the link from there.");
  const url = `https://${link.hostname}${link.pathname}`; // drops the tracking on the end
  if (!SONG_PAGE.test(url)) throw new Error('Paste a song link from Spotify or SoundCloud.');
  const from = link.hostname === 'open.spotify.com' ? 'https://open.spotify.com' : 'https://soundcloud.com';
  const spotify = from.includes('spotify'), artist = spotify ? spotifyArtist(link.pathname) : null;
  let info;
  try {
    const res = await fetch(`${from}/oembed?format=json&url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(10000), referrerPolicy: 'no-referrer' });
    if (res.ok) info = await res.json();
  } catch { /* same message below */ }
  let title = info?.title?.trim();
  if (!title) throw new Error("Couldn't find that song. Check the link, or clear it to save without one.");
  const by = spotify ? await artist : info.author_name?.trim();
  // SoundCloud titles read "Song by Artist". The artist gets its own line instead.
  if (!spotify && by && title.endsWith(` by ${by}`)) title = title.slice(0, -` by ${by}`.length).trim() || title;
  return { song_url: url, song_title: cut(title, 200), song_artist: by ? cut(by, 200) : null, song_image: SONG_COVER.test(info.thumbnail_url) ? info.thumbnail_url : null };
}
const NOTE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l11-2v13M9 18a3 3 0 1 1-3-3h3M20 16a3 3 0 1 1-3-3h3" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
function song(s) {
  if (!s.song_url || !SONG_PAGE.test(s.song_url)) return null;
  const blank = () => h('span', { className: 'cover', innerHTML: NOTE_ICON });
  const cover = s.song_image ? h('img', { className: 'cover', src: s.song_image, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: () => cover.replaceWith(blank()) }) : blank();
  return h('a', { className: 'song', href: s.song_url, target: '_blank', rel: 'noopener noreferrer' }, cover,
    h('span', null, h('strong', null, s.song_title), h('span', { className: 'dim' }, s.song_artist || (s.song_url.includes('spotify') ? 'Spotify' : 'SoundCloud'))));
}
// The link box with its preview. ready() gives the columns to save, once the lookup is done.
function songField(w) {
  const kept = w?.song_url ? { song_url: w.song_url, song_title: w.song_title, song_artist: w.song_artist, song_image: w.song_image } : NO_SONG;
  const input = h('input', { id: 'song', type: 'text', inputMode: 'url', autocomplete: 'off', placeholder: 'Paste a Spotify or SoundCloud link', value: kept.song_url || '' });
  const preview = h('div', { className: 'preview', ariaLive: 'polite' });
  let job = { text: input.value, done: Promise.resolve(kept) };
  const show = (...x) => preview.replaceChildren(...x.filter(Boolean));
  const ready = () => {
    const text = input.value.trim();
    if (job.text !== text || job.failed) {
      const mine = job = { text, done: findSong(text) };
      if (text) show(h('p', { className: 'dim' }, 'Finding the song…')); else show();
      mine.done.then(s => { if (job === mine) show(song(s)); }, e => { mine.failed = true; if (job === mine) show(h('p', { className: 'dim' }, e.message)); });
    }
    return job.done;
  };
  let wait;
  input.addEventListener('input', () => { clearTimeout(wait); wait = setTimeout(ready, 400); });
  show(song(kept));
  return { ready, el: h('div', { className: 'songfield' }, h('label', null, 'Song (optional)', input), preview) };
}
// Photo numbers show for a moment, then fade: on every photo after opening the app or the tab, on one after touching it.
let countTimer, launched = false;
function showCounts(ms) {
  clearTimeout(countTimer); document.body.classList.add('counts');
  countTimer = setTimeout(() => document.body.classList.remove('counts'), ms);
}
function touched(e) {
  const p = e.currentTarget;
  clearTimeout(p.fade); p.classList.add('on');
  p.fade = setTimeout(() => p.classList.remove('on'), 4000);
}
function card(w) {
  const mine = w.user_id === me.id;
  const seen = new Map();
  for (const r of w.reactions) { const k = r.sticker_id; seen.set(k, [...(seen.get(k) || []), r]); }
  const onPhoto = w.photos.length > 0;
  const chips = [...seen.values()].filter(rs => stickers.some(s => s.id === rs[0].sticker_id)).map(rs => {
    const st = stickers.find(s => s.id === rs[0].sticker_id), own = rs.find(r => r.user_id === me.id);
    const who = rs.map(r => nameOf(r.user_id)).join(', '), label = `${st.name}, from ${who}`;
    const inside = [h('img', { className: 'sticker', src: src(st.image_path), alt: label }), !onPhoto && h('span', null, who)].filter(Boolean);
    if (mine) return h('span', { className: 'chip', title: label }, inside);
    const b = button('', () => react(w, st.id), `chip ${own ? 'mine' : ''}`);
    b.append(...inside); b.title = own ? `Remove ${st.name}` : `React with ${st.name}`;
    return b;
  });
  return h('article', { className: 'card' },
    onPhoto && h('div', { className: 'shot' },
      h('div', { className: 'photos', onpointerdown: touched, onscroll: touched }, w.photos.map((p, i) => h('button', {
        type: 'button', ariaLabel: `Open photo ${i + 1} of ${w.photos.length}`,
        onclick: () => dialog(w.title, h('img', { src: src(p), alt: w.title }), 'photo')
      }, h('img', { src: src(p), alt: '', loading: 'lazy' }), w.photos.length > 1 && h('span', { className: 'nth', ariaHidden: 'true' }, `${i + 1}/${w.photos.length}`)))),
      chips.length > 0 && tray(w.id, chips)),
    h('div', { className: 'body' },
      h('div', { className: 'row' }, h('span', { className: 'tag', css: COLOURS[w.category] }, w.category),
        face(w.user_id, board.members.find(m => m.id === w.user_id)?.name), h('span', { className: 'dim' }, nameOf(w.user_id) + (w.photos.length > 1 ? `, ${w.photos.length} photos` : ''))),
      h('h3', null, w.title), details(w), song(w), w.note && h('p', { className: 'note' }, w.note),
      h('div', { className: 'row' }, !onPhoto && chips, !mine && h('button', { type: 'button', onclick: e => reactBox(w, e.currentTarget) }, 'React')),
      mine && h('div', { className: 'row' }, button('Edit', () => workoutForm(w), 'quiet'), button('Delete', () => confirmBox('Delete workout?',
        'It disappears for everyone, along with its photos and reactions. If it was your only workout that day, your streak may change.', 'Delete', async () => {
          must(await db.from('workouts').delete().eq('id', w.id));
          await removeFiles(w.photos.length ? [...w.photos, thumbOf(w.photos[0])] : []); await reload();
        }), 'quiet'))));
}

// ---------- Logging ----------

// Small solid symbols, drawn in the text's own colour.
const GYM_ICONS = {
  house: ['Home', '<path d="M12 3 2 11.500h3V21h5.500v-6h3v6H19v-9.500h3z"/>'],
  plane: ['Away', '<path d="M21 16v-2l-8-5V3.500a1.500 1.500 0 0 0-3 0V9l-8 5v2l8-2.500V19l-2 1.500V22l3.500-1 3.500 1v-1.500L13 19v-5.500z"/>'],
  random: ['Random', '<path fill="none" stroke="currentColor" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round" d="M2.500 6.500H5.500C11.500 6.500 11 17.500 17 17.500H21M2.500 17.500H5.500C6.900 17.500 8 16.900 8.800 15.900M13.700 8.100C14.500 7.100 15.600 6.500 17 6.500H21M18.500 3.500 21.500 6.500 18.500 9.500M18.500 14.500 21.500 17.500 18.500 20.500"/>']
};
// For the places that are always there. Not offered as gym types.
const PLACE_ICONS = {
  bed: ['', '<path d="M2 5h2.500v8H11V8h7a4 4 0 0 1 4 4v7h-2.500v-3h-15v3H2z"/><circle cx="7.700" cy="9.700" r="2.200"/>'],
  tree: ['', '<path d="M12 2 5.500 10H8l-4 6.500h6.700V22h2.600v-5.500H20L16 10h2.500z"/>']
};
const gymIcon = key => { const i = GYM_ICONS[key] || PLACE_ICONS[key]; return i && h('span', { className: 'gymicon', innerHTML: `<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">${i[1]}</svg>` }); };
// What a gym is to someone: their own choice, or else the other person's. The other's home is away for them.
function gymType(g, user = me.id) {
  if (g.builtin) return g.builtin;
  const set = gymTypes.filter(t => t.gym_id === g.id && board.members.some(m => m.id === t.user_id));
  const own = set.find(t => t.user_id === user);
  if (own) return own.type;
  return set.some(t => t.type === 'house') ? 'plane' : set[0]?.type;
}
const gymName = (g, user) => g && h('span', { className: 'gymname' }, gymIcon(gymType(g, user)), g.name, g.location && h('span', { className: 'place' }, ` ${g.location}`));
const gymText = g => [g.name, g.location].filter(Boolean).join(', ');
// Adds a gym or edits one. Only the person who added it can rename it, but the type is everyone's own.
function gymForm(g) {
  const mine = !g || g.created_by === me.id, now = g && gymType(g) || '';
  const name = h('input', { id: 'text', required: true, maxLength: 40, value: g?.name || '', placeholder: 'The gym group' });
  const place = h('input', { id: 'place', maxLength: 60, value: g?.location || '' });
  const pick = (key, ...text) => h('label', null, h('input', { type: 'radio', name: 'type', value: key, checked: now === key }), h('span', null, ...text));
  let id = g?.id;
  const form = h('form', { onsubmit: e => {
    e.preventDefault();
    act(form.querySelector('.primary'), async () => {
      const type = new FormData(form).get('type') || null, location = place.value.trim() || null;
      if (!id) {
        const known = gyms.length, added = await addGym(name.value, location);
        if (gyms.length === known) throw new Error('That gym is already on the list.');
        id = added;
      } else if (mine) {
        if (!name.value.trim()) throw new Error('Enter the gym name.');
        const { error } = await db.from('gyms').update({ name: name.value.trim(), location }).eq('id', id);
        if (error) throw error.code === '23505' ? new Error('That gym is already on the list.') : error;
      }
      if (type !== (now || null)) must(await db.from('gym_types').upsert({ gym_id: id, type }, { onConflict: 'gym_id,user_id' }));
      d.close(); await reload();
    });
  } }, mine && h('label', null, 'Gym', name), mine && h('label', null, 'Location (optional)', place),
    h('fieldset', null, h('legend', null, 'Gym type (optional)'), h('div', { className: 'choices' }, pick('', 'None'), Object.entries(GYM_ICONS).map(([k, [text]]) => pick(k, gymIcon(k), text)))),
    h('p', { className: 'dim' }, 'The type is yours. Your home gym shows as Away for the others, unless they choose something else.'),
    g && mine && h('p', { className: 'dim' }, 'A new name also shows on every workout already logged there.'),
    h('button', { className: 'primary' }, g ? 'Save' : 'Add gym'));
  const d = dialog(g ? (mine ? 'Edit gym' : gymText(g)) : 'Add a gym', form);
}
async function addGym(name, location = null) {
  name = name.trim();
  if (!name) throw new Error('Enter the gym name.');
  const same = gyms.find(g => gymText(g).toLowerCase() === gymText({ name, location }).toLowerCase());
  if (same) return same.id;
  const { data, error } = await db.from('gyms').insert({ name, location }).select().single();
  if (error) throw error.code === '23505' ? new Error('That gym is already on the list. Close this and open it again to pick it.') : error;
  gyms.push(data); // so trying again after an error doesn't add it twice
  return data.id;
}

function workoutForm(w) {
  const radio = (name, value, text, on, cls, css) => h('label', null,
    h('input', { type: 'radio', name, value, required: true, checked: on }), h('span', { className: cls || '', css }, text));
  // Today, yesterday and, until 2:30 am, the day before. The database has the final say.
  const open = [0, -1, -2].map(n => shift(board.today, n)).filter(d => d >= board.earliest);
  // Ticks for people in the app and your own extra names, and a box for anyone else. Typed names aren't offered again.
  const tick = (name, value, text, on) => h('label', null, h('input', { type: 'checkbox', name, value, checked: on }), h('span', null, text));
  const mates = [...board.members.filter(m => m.id !== me.id).map(m => tick('mate', m.id, m.name, w?.with_people.includes(m.id))),
    ...companions.map(c => tick('companion', c, c, w?.with_names.includes(c)))];
  const unseen = (w?.with_people || []).filter(id => !board.members.some(m => m.id === id)); // kept as they were
  const typed = h('input', { id: 'others', maxLength: 300, placeholder: 'Other names, separated by commas', ariaLabel: 'Other people you trained with',
    value: (w?.with_names || []).filter(n => !companions.includes(n)).join(', ') });
  // Starts on the gym you used last.
  const gym = w ? w.gym_id : workouts.find(x => x.user_id === me.id)?.gym_id;
  const newGym = h('input', { id: 'newgym', maxLength: 40, placeholder: 'Gym name', ariaLabel: 'New gym name', hidden: true });
  const gymList = h('select', { id: 'gym', onchange: () => {
    newGym.hidden = gymList.value !== 'new'; newGym.required = !newGym.hidden;
    if (!newGym.hidden) newGym.focus();
  } }, h('option', { value: '' }, 'Not set'), gyms.map(g => h('option', { value: g.id, selected: g.id === gym }, gymText(g) + (GYM_ICONS[gymType(g)] ? ` (${GYM_ICONS[gymType(g)][0]})` : ''))), h('option', { value: 'new' }, 'Add a new gym'));
  // Intensity is optional, so tapping the chosen one clears it.
  const effort = x => {
    const input = h('input', { type: 'radio', name: 'intensity', value: x, checked: w?.intensity === x });
    let on = input.checked;
    input.onclick = () => { on = !on; input.checked = on; if (on) form.querySelectorAll('[name=intensity]').forEach(o => { if (o !== input) o.dispatchEvent(new Event('clear')); }); };
    input.addEventListener('clear', () => { on = false; });
    return h('label', null, input, h('span', null, x));
  };
  const music = songField(w);
  const files = h('input', { id: 'photos', type: 'file', accept: 'image/*', multiple: true });
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        const f = new FormData(form);
        const row = { title: f.get('title').trim(), category: f.get('category'), note: f.get('note').trim() || null,
          intensity: f.get('intensity'),
          with_people: [...f.getAll('mate'), ...unseen],
          with_names: [...new Set([...f.getAll('companion'), ...typed.value.split(',').map(n => n.trim()).filter(Boolean)])] };
        if (!row.title) throw new Error('Give it a title.');
        if (row.with_names.length > 10) throw new Error('Up to 10 names.');
        Object.assign(row, await music.ready());
        row.gym_id = gymList.value === 'new' ? await addGym(newGym.value) : gymList.value || null;
        if (w) must(await db.from('workouts').update(row).eq('id', w.id));
        else {
          if (files.files.length > 4) throw new Error('Up to 4 photos per workout.');
          const blobs = [];
          for (const x of files.files) blobs.push(await shrink(x, 1600));
          await uploadThen(blobs, 'workouts', async photos => {
            must(await db.from('workouts').insert({ ...row, workout_date: f.get('date'), photos }));
            if (photos.length) await saveThumb(files.files[0], photos[0]);
          });
        }
        d.close(); toast(w ? 'Saved.' : 'Workout logged.'); await reload();
      });
    }
  },
    !w && h('fieldset', null, h('legend', null, 'When'), h('div', { className: 'choices' },
      open.map((d, i) => radio('date', d, `${i < 2 ? dayName(d) : weekday(d)}, ${short(d)}`, i === 0))), closesAt > 0 && countdown()),
    h('label', null, 'Title', h('input', { id: 'title', name: 'title', required: true, maxLength: 80, value: w?.title || '', placeholder: 'Heavy push day' })),
    h('fieldset', null, h('legend', null, 'Category'), h('div', { className: 'choices' },
      Object.entries(COLOURS).map(([c, css]) => radio('category', c, c, w?.category === c, 'cat', css)))),
    h('fieldset', null, h('legend', null, 'Intensity (optional)'), h('div', { className: 'choices three' }, INTENSITY.map(effort))),
    h('label', null, 'Where did you train?', gymList, newGym),
    h('fieldset', null, h('legend', null, 'Trained with (optional)'), mates.length > 0 && h('div', { className: 'choices' }, mates), typed),
    !w && h('label', null, 'Photos (up to 4)', files),
    music.el,
    h('label', null, 'Note (optional)', h('textarea', { id: 'note', name: 'note', maxLength: 500, value: w?.note || '' })),
    h('button', { className: 'primary' }, w ? 'Save changes' : 'Log workout'));
  const d = dialog(w ? 'Edit workout' : 'Log workout', form);
}

// ---------- Reactions ----------

async function react(w, sticker_id) {
  const own = w.reactions.find(r => r.user_id === me.id && r.sticker_id === sticker_id);
  must(own ? await db.from('reactions').delete().eq('id', own.id)
    : await db.from('reactions').insert({ workout_id: w.id, sticker_id }));
  await reload();
}
// A strip of reactions by the button that opened it, last used first. Pressing anything else closes it.
function reactBox(w, by) {
  if (!stickers.length) return stickerForm(w);
  const rank = s => { const i = recent.indexOf(s.id); return i < 0 ? recent.length : i; };
  // A mouse wheel only turns up and down, so let it move the strip sideways instead of the page.
  const wheel = e => {
    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    e.preventDefault();
    e.currentTarget.scrollLeft += e.deltaY * (e.deltaMode ? 30 : 1);
  };
  const d = h('dialog', { className: 'reactbar', ariaLabel: 'React', onclick: e => { if (!e.target.closest('button')) d.close(); } },
    h('div', { className: 'strip', onwheel: wheel }, [...stickers].sort((a, b) => rank(a) - rank(b)).map(s => {
      const own = w.reactions.some(r => r.user_id === me.id && r.sticker_id === s.id);
      const b = button('', async () => { await react(w, s.id); d.close(); }, own ? 'mine' : '');
      b.append(h('img', { className: 'sticker', src: src(s.image_path), alt: '' }));
      b.title = b.ariaLabel = own ? `Remove ${s.name}` : s.name;
      return b;
    }),
    h('button', { type: 'button', className: 'plus', ariaLabel: 'Make a new reaction', title: 'Make a new reaction', onclick: () => { d.close(); stickerForm(w); } },
      h('span', { innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>' }))));
  const from = scrollY, moved = () => { if (Math.abs(scrollY - from) > 24) d.close(); }; // it would drift away from its button
  d.addEventListener('close', () => { removeEventListener('scroll', moved); document.body.append(toastBox); d.remove(); });
  document.body.append(d);
  d.showModal();
  const at = by.getBoundingClientRect(), box = d.getBoundingClientRect();
  d.style.left = `${Math.max(12, Math.min(at.left, document.documentElement.clientWidth - box.width - 12))}px`;
  d.style.top = `${at.top - box.height - 8 > 8 ? at.top - box.height - 8 : at.bottom + 8}px`;
  addEventListener('scroll', moved, { passive: true });
}
// Pick a picture, crop it to a circle, then save it.
function pictureForm({ title, text, action, folder, named, save }) {
  const name = named && h('input', { id: 'sname', required: true, maxLength: 24 });
  const file = h('input', { id: 'sfile', type: 'file', accept: 'image/*', required: true });
  const crop = cropper();
  file.onchange = () => crop.open(file.files[0]).catch(e => { file.value = ''; toast(e.message); });
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        if (name && !name.value.trim()) throw new Error('Give it a name.');
        const blob = await crop.result();
        await uploadThen([blob], folder, ([path]) => save(path, name && name.value.trim()));
        d.close(); await reload();
      });
    }
  }, h('p', { className: 'dim' }, text), h('label', null, 'Picture or GIF', file), crop.el,
    name && h('label', null, 'Name', name), h('button', { className: 'primary' }, action));
  const d = dialog(title, form);
}
// Makes a reaction. With a workout, it is used on that workout straight away.
const stickerForm = w => pictureForm({
  title: 'Make a reaction', text: 'You can both use every reaction either of you makes.', folder: 'stickers', named: true,
  action: w ? 'Create and react' : 'Create reaction',
  async save(image_path, name) {
    const s = must(await db.from('stickers').insert({ name, image_path }).select().single());
    if (w) must(await db.from('reactions').insert({ workout_id: w.id, sticker_id: s.id }));
  }
});

// ---------- Settings ----------

const SECTIONS = { reactions: ['Reactions', reactionsPart], streak: ['Streak', streakPart], titles: ['Titles', titlesPart], gyms: ['Gyms', gymsPart], feedback: ['Feedback', feedbackPart], health: ['App health', healthPart], account: ['Account', accountPart] };
const openFeedback = () => feedback.filter(f => !f.done).length;
function feedbackForm() {
  const pick = (kind, on) => h('label', null, h('input', { type: 'radio', name: 'kind', value: kind, checked: on }), h('span', null, kind));
  const text = h('textarea', { id: 'fbody', required: true, maxLength: 1000, rows: 5 });
  const form = h('form', { onsubmit: e => {
    e.preventDefault();
    act(form.querySelector('.primary'), async () => {
      if (!text.value.trim()) throw new Error('Write something first.');
      must(await db.from('feedback').insert({ kind: new FormData(form).get('kind'), body: text.value.trim() }));
      d.close(); toast('Sent.'); await reload();
    });
  } }, h('fieldset', null, h('legend', null, 'What is it?'), h('div', { className: 'choices' }, pick('Bug', true), pick('Idea', false))),
    h('label', null, 'Tell us more', text), h('button', { className: 'primary' }, 'Send'));
  const d = dialog('Send feedback', form);
}
const extraFailed = e => h('div', { className: 'stack' }, h('p', null, `Couldn't load this. ${e.message}`), h('div', { className: 'row' }, button('Try again', reload)));
function feedbackPart() {
  const sent = f => new Date(f.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return [
    h('div', { className: 'month' }, h('h2', null, 'Feedback'), button('Send feedback', feedbackForm, 'primary')),
    extraErrors.feedback ? extraFailed(extraErrors.feedback) : feedback.length ? h('div', { className: 'list' }, feedback.map(f => h('div', { className: `person feedback ${f.done ? 'done' : ''}` },
      h('div', null, h('strong', null, f.kind), h('span', { className: 'dim' }, `  ${me.is_owner ? nameOf(f.user_id) + ', ' : ''}${sent(f)}${f.done ? ', done' : ''}`), h('p', null, f.body)),
      h('div', { className: 'row' },
        me.is_owner && button(f.done ? 'Reopen' : 'Done', async () => { must(await db.from('feedback').update({ done: !f.done }).eq('id', f.id)); await reload(); }, f.done ? 'quiet' : ''),
        button('Delete', () => confirmBox('Delete this feedback?', f.body, 'Delete', async () => { must(await db.from('feedback').delete().eq('id', f.id)); await reload(); }), 'quiet')))))
      : h('p', { className: 'empty' }, me.is_owner ? 'Nothing yet. Bugs and ideas you both send show up here.' : 'Found a bug or have an idea? Send it and the owner gets it.')
  ];
}
function healthPart() {
  if (extraErrors.health) return [h('h2', null, 'App health'), extraFailed(extraErrors.health)];
  if (!health) return [h('h2', null, 'App health'), h('p', { className: 'dim' }, 'Loading...')];
  const MB = 1048576, size = b => b >= 1024 * MB ? `${(b / 1024 / MB).toFixed(2)} GB` : `${(b / MB).toFixed(1)} MB`;
  // What Supabase's free plan allows.
  const meter = (title, used, max, maxText, ...more) => {
    const share = used / max * 100;
    return h('section', { className: 'panel' }, h('h2', null, title),
      h('div', { className: 'meter', role: 'img', ariaLabel: `${share.toFixed(1)}% used` }, h('i', { className: share >= 80 ? 'high' : '', style: `width:${Math.min(100, Math.max(1, share))}%` })),
      h('p', null, `${size(used)} of ${maxText} used (${share < 10 ? share.toFixed(1) : Math.round(share)}%)`),
      share >= 80 && h('p', null, 'Getting full. Delete old photos or move to a paid plan before it runs out.'), ...more);
  };
  const each = health.photo_workouts > 0 && health.file_bytes / health.photo_workouts;
  const room = each && Math.floor(Math.max(0, 1024 * MB - health.file_bytes) / each);
  return [
    h('div', { className: 'month' }, h('h2', null, 'App health')),
    h('div', { className: 'panels' },
      meter('Photos and pictures', health.file_bytes, 1024 * MB, '1 GB',
        h('p', { className: 'dim' }, `${health.files} files. ${health.people.map(p => `${p.id === me.id ? 'You' : p.name}: ${size(p.bytes)}`).join(', ')}.`),
        each > 0 && h('p', { className: 'dim' }, `Room for roughly ${(room > 100 ? Math.floor(room / 50) * 50 : room).toLocaleString('en-GB')} more workouts with photos.`)),
      meter('Database', health.db_bytes, 500 * MB, '500 MB', h('p', { className: 'dim' }, 'Workouts, streaks, reactions and accounts. Part of this is Supabase itself.'))),
    h('p', { className: 'dim' }, "Limits are for Supabase's free plan.")
  ];
}
function settingsTab() {
  return [pills(Object.entries(SECTIONS).filter(([k]) => k !== 'health' || me.is_owner)
    .map(([k, [label]]) => [k, k === 'feedback' && me.is_owner && openFeedback() ? `${label} (${openFeedback()})` : label]), section, k => { section = k; }), ...SECTIONS[section][1]()].filter(Boolean);
}
const pills = (list, on, pick) => h('div', { className: 'pills' }, list.map(([k, label]) =>
  h('button', { type: 'button', 'aria-pressed': String(k === on), onclick: () => { pick(k); renderMain(); } }, label)));

function streakPart() {
  return [
    h('h2', null, 'Streak'),
    h('div', { className: 'showcase' }, h('span', { className: 'big flame', innerHTML: flame(myDays()) }), h('p', null, `Your streak is at ${days(myDays())}.`)),
    h('h3', null, 'The flame'),
    h('p', { className: 'dim' }, "It gets hotter as your streak grows: a real flame's colours, coolest to hottest, one step every 30 days."),
    h('div', { className: 'flames' }, FLAMES.map(f => h('div', null, h('span', { className: 'flame', innerHTML: flame(f.from) }), h('strong', null, f.name), h('small', { className: 'dim' }, f.from ? `${f.from} days` : 'Start'))))
  ];
}
function textForm(title, label, value, max, action, save) {
  const input = h('input', { id: 'text', required: true, maxLength: max, value });
  const form = h('form', { onsubmit: e => {
    e.preventDefault();
    act(form.querySelector('.primary'), async () => {
      if (!input.value.trim()) throw new Error(`${label} can't be empty.`);
      await save(input.value.trim()); d.close(); await reload();
    });
  } }, h('label', null, label, input), h('button', { className: 'primary' }, action));
  const d = dialog(title, form);
}
function titlesPart() {
  const mine = worn.get(me.id) || null, best = board.members.find(m => m.id === me.id).streak.best;
  const pick = id => async () => { must(await db.from('profiles').update({ title_id: id }).eq('id', me.id)); toast(id ? 'Title on.' : 'Title off.'); await reload(); };
  const wearer = t => board.members.filter(m => worn.get(m.id) === t.id).map(m => nameOf(m.id)).join(' and ');
  return [
    h('h2', null, 'Titles'),
    h('p', { className: 'dim' }, 'Your title shows under your name. If your streak dies it turns into Skippa Sir! until you train again.'),
    h('div', { className: 'list' },
      h('div', { className: 'person' }, h('strong', null, 'No title'), mine ? button('Choose', pick(null)) : h('span', { className: 'dim' }, 'Wearing')),
      titles.map(t => h('div', { className: 'person' },
        h('div', null, h('p', { className: `title ${t.look || ''}` }, t.name),
          wearer(t) && h('p', { className: 'dim' }, `Worn by ${wearer(t).replace(/^You/, 'you')}`),
          t.min_days > best && h('p', { className: 'dim' }, `Unlocks at a ${t.min_days}-day streak. Your best is ${best}.`)),
        t.id === mine ? h('span', { className: 'dim' }, 'Wearing') : t.min_days > best ? h('span', { className: 'dim' }, 'Locked') : button('Wear', pick(t.id)))),
      h('div', { className: 'person' }, h('div', null, h('p', { className: 'title dead' }, 'Skippa Sir!'), h('p', { className: 'dim' }, "You can't pick this one. A dead streak puts it on.")))
    )
  ];
}
function gymsPart() {
  return [
    h('div', { className: 'month' }, h('h2', null, 'Gyms'), button('Add a gym', () => gymForm(), 'primary')),
    gyms.length ? h('div', { className: 'list' }, gyms.map(g => h('div', { className: 'person' },
      h('div', null, h('strong', null, gymName(g)), g.created_by !== me.id && h('p', { className: 'dim' }, g.builtin ? 'Always on the list' : `Added by ${nameOf(g.created_by)}`)),
      !g.builtin && h('div', { className: 'row' }, button('Edit', () => gymForm(g), 'quiet'),
        g.created_by === me.id && button('Delete', () => confirmBox(`Delete ${gymText(g)}?`, 'Workouts logged there stay, but no longer show a gym.', 'Delete', async () => {
          must(await db.from('gyms').delete().eq('id', g.id)); await reload();
        }), 'quiet')))))
      : h('p', { className: 'empty' }, 'No gyms yet. Add the ones you use and pick them when you log.')
  ];
}
function passwordForm() {
  const field = (id, label, autocomplete, minLength) => h('label', null, label, h('input', { id, type: 'password', required: true, autocomplete, minLength }));
  const form = h('form', { onsubmit: e => {
    e.preventDefault();
    act(form.querySelector('.primary'), async () => {
      const [now, next, again] = [...form.querySelectorAll('input[type=password]')].map(i => i.value);
      if (next !== again) throw new Error("The new passwords don't match.");
      if (next === now) throw new Error('Pick a password you are not using now.');
      const { error } = await db.auth.signInWithPassword({ email: me.email, password: now });
      if (error) throw error.code === 'invalid_credentials' ? new Error('Your current password is wrong.') : error;
      must(await db.auth.updateUser({ password: next }));
      await db.auth.signOut({ scope: 'others' }); // other devices need the new password
      d.close(); toast('Password changed.');
    });
  } }, h('input', { type: 'email', value: me.email, autocomplete: 'username', hidden: true, readOnly: true }), // so password managers update the right login
    field('pwnow', 'Current password', 'current-password', 1), field('pwnew', 'New password (at least 8 characters)', 'new-password', 8), field('pwagain', 'New password again', 'new-password', 8),
    h('p', { className: 'dim' }, 'This signs you out on your other devices.'),
    h('button', { className: 'primary' }, 'Change password'));
  const d = dialog('Change password', form);
}
function accountPart() {
  const picture = async avatar_path => {
    const old = me.avatar_path;
    must(await db.from('profiles').update({ avatar_path }).eq('id', me.id));
    if (old) await removeFiles([old]);
  };
  return [
    h('div', { className: 'showcase' }, face(me.id, me.display_name), h('div', null, h('h2', null, me.display_name), h('p', { className: 'dim' }, me.email))),
    h('div', { className: 'row' },
      button('Change picture', () => pictureForm({ title: 'Profile picture', text: 'It shows next to your streak and workouts.', action: 'Save picture', folder: 'profile', save: picture })),
      me.avatar_path && button('Remove picture', async () => { await picture(null); await reload(); }),
      button('Change name', () => textForm('Change name', 'Your name', me.display_name, 30, 'Save name', async display_name =>
        must(await db.from('profiles').update({ display_name }).eq('id', me.id)))),
      button('Change password', passwordForm),
      me.is_owner && button('People', peopleBox), button('Sign out', signOut))
  ];
}

// ---------- Analysis ----------

function analysisTab() {
  const people = board.members, today = board.today;
  const from = period ? shift(today, 1 - period) : '';
  const rows = history.filter(w => w.workout_date >= from);
  const of = (m, test) => rows.filter(w => w.user_id === m.id && test(w)).length;
  const gap = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1;
  const perWeek = m => { // counted from the first ever workout, so new starters aren't marked down
    const first = history.find(w => w.user_id === m.id)?.workout_date;
    if (!first) return '0';
    const span = Math.max(7, period ? Math.min(period, gap(first, today)) : gap(first, today));
    return (of(m, () => true) / span * 7).toFixed(1).replace('.0', '');
  };
  const together = m => new Set(rows.filter(w => (w.user_id === me.id && w.with_people.includes(m.id)) || (w.user_id === m.id && w.with_people.includes(me.id))).map(w => w.workout_date)).size;
  const look = m => m.owner ? PEOPLE.owner : m.checker ? PEOPLE.buddy : PEOPLE.third;
  const legend = () => h('div', { className: 'legend' }, people.map(m => h('span', { css: look(m)[0] }, nameOf(m.id))));
  const bars = (title, options, colours) => {
    const list = options.map(([label, test, shown]) => [label, people.map(m => of(m, test)), shown]).filter(([, v]) => v.some(Boolean));
    const max = Math.max(1, ...list.flatMap(([, v]) => v));
    return h('section', { className: 'panel' }, h('h2', null, title), list.length > 0 && legend(),
      list.length ? h('div', { className: 'bars' }, list.map(([label, v, shown]) => h('div', { className: 'set' }, h('span', null, shown || label),
        h('div', null, v.map((n, i) => h('div', { className: 'line', title: `${nameOf(people[i].id)}, ${label}: ${n}` },
          h('i', { className: colours ? 'fade' : '', style: `--c:${colours ? colours[label] : look(people[i])[0]};--from:${look(people[i])[0]};--blend:${look(people[i])[1]}px;width:calc((100% - 34px) * ${n / max})` }), h('b', null, String(n))))))))
        : h('p', { className: 'dim' }, 'Nothing logged for this yet.'));
  };
  // Weeks start on Monday.
  const monday = shift(today, -((new Date(today + 'T00:00Z').getUTCDay() + 6) % 7));
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const start = shift(monday, (i - 7) * 7), end = shift(start, 6);
    return { start, n: people.map(m => history.filter(w => w.user_id === m.id && w.workout_date >= start && w.workout_date <= end).length) };
  });
  const top = Math.max(1, ...weeks.flatMap(w => w.n));
  const row = (label, f) => h('tr', null, h('th', { scope: 'row' }, label), people.map(m => h('td', null, String(f(m)))));
  const span = period ? `last ${period} days` : 'all time';
  return [
    h('section', { className: 'panel' }, h('h2', null, 'Workouts per week'), legend(),
      h('div', { className: 'weeks' }, weeks.map(w => h('div', { className: 'week' },
        h('div', { className: 'cols' }, w.n.map((n, i) => h('div', { title: `${nameOf(people[i].id)}, week of ${short(w.start)}: ${n}` },
          n > 0 && h('b', null, String(n)), h('i', { style: `--c:${look(people[i])[0]};height:${n / top * 110}px` })))),
        h('small', null, short(w.start)))))),
    pills([[30, 'Last 30 days'], [90, 'Last 90 days'], [0, 'All time']], period, k => { period = k; }),
    h('div', { className: 'panels' },
      h('section', { className: 'panel' }, h('h2', null, `Totals, ${span}`),
        h('table', null, h('thead', null, h('tr', null, h('td'), people.map(m => h('th', { scope: 'col' }, nameOf(m.id))))), h('tbody', null,
          row('Workouts', m => of(m, () => true)),
          row('Days trained', m => new Set(rows.filter(w => w.user_id === m.id).map(w => w.workout_date)).size),
          row('Workouts per week', perWeek),
          row('Best streak ever', m => m.streak.best))),
        people.length > 1 && h('p', { className: 'dim' }, `You trained ${listOf(people.slice(1).map(m => `with ${m.name} on ${days(together(m))}`))}.`)),
      bars('Workout types', Object.keys(COLOURS).map(c => [c, w => w.category === c]), COLOURS),
      bars('Intensity', INTENSITY.map(x => [x, w => w.intensity === x]), EFFORT_COLOURS),
      bars('Gyms', gyms.map(g => [gymText(g), w => w.gym_id === g.id, gymName(g)])))
  ];
}

function reactionsPart() {
  return [
    h('div', { className: 'month' }, h('h2', null, 'Your reactions'), button('Make a reaction', () => stickerForm(), 'primary')),
    stickers.length
      ? h('div', { className: 'library' }, stickers.map(s => h('article', { className: 'card' },
        h('img', { className: 'sticker', src: src(s.image_path), alt: '' }), h('h3', null, s.name), h('p', { className: 'dim' }, `Made by ${s.created_by === me.id ? 'you' : nameOf(s.created_by)}`),
        s.created_by === me.id && button('Delete', () => confirmBox(`Delete "${s.name}"?`, 'It also disappears from every workout it was used on.', 'Delete', async () => {
          must(await db.from('stickers').delete().eq('id', s.id));
          await removeFiles([s.image_path]); await reload();
        }), 'quiet'))))
      : h('p', { className: 'empty' }, 'Nothing here yet. Upload a picture or GIF and use it to react to workouts.')
  ];
}

// ---------- People (owner) ----------

function peopleBox() {
  const label = { approved: 'Has access', pending: 'Waiting', rejected: 'No access' };
  const inside = accounts.filter(a => a.status === 'approved');
  const pairs = inside.flatMap((a, i) => inside.slice(i + 1).map(b => [a, b]));
  const d = dialog('People', h('div', null,
    h('p', { className: 'dim' }, 'Room for you and two others. To swap, remove someone first. Everyone sees you, and you see everyone.'),
    accounts.map(a => h('div', { className: 'person' },
      h('div', null, h('strong', null, a.display_name), h('br'), h('span', { className: 'dim' }, `${a.email}, ${a.verified ? '' : 'email not verified, '}${label[a.status].toLowerCase()}`)),
      a.status === 'approved'
        ? button('Remove', () => confirmBox(`Remove ${a.display_name}?`, 'They lose access straight away. Their workouts stay, and you can let them back in later.', 'Remove', async () => { await decide(a, false); d.close(); }))
        : button('Approve', async () => { await decide(a, true); d.close(); }, 'primary'))),
    pairs.map(([a, b]) => {
      const ids = [a.id, b.id].sort(), on = links.some(l => l.a === ids[0] && l.b === ids[1]);
      return h('div', { className: 'person' }, h('div', null, h('strong', null, `${a.display_name} and ${b.display_name}`), h('br'),
        h('span', { className: 'dim' }, on ? 'See each other' : "Don't see each other's workouts")),
      button(on ? 'Separate them' : 'Let them see each other', () => confirmBox(on ? 'Separate them?' : 'Let them see each other?',
        on ? `${a.display_name} and ${b.display_name} stop seeing each other's workouts, photos, streaks and calendar.` : `${a.display_name} and ${b.display_name} will see each other's workouts, photos, streaks and calendar, old ones too.`,
        on ? 'Separate' : 'Let them', async () => {
          must(on ? await db.from('links').delete().eq('a', ids[0]).eq('b', ids[1]) : await db.from('links').insert({ a: ids[0], b: ids[1] }));
          d.close(); await reload();
        })));
    }),
    accounts.length === 0 && h('p', { className: 'empty' }, 'Nobody has signed up yet. Send your buddy the link to this page.')));
}

// ---------- Start ----------

const failed = e => app.replaceChildren(h('div', { className: 'gate' }, h('h1', null, "Can't load"), h('p', null, e.message), button('Try again', reload, 'primary')));
if (!db) {
  app.replaceChildren(h('div', { className: 'gate' }, h('h1', null, 'Spotter'), h('p', null, 'Almost there. Add your Supabase URL and publishable key to config.js.')));
} else {
  // Supabase asks that its client isn't called inside this callback, hence setTimeout.
  db.auth.onAuthStateChange((event, session) => setTimeout(() => {
    if (!session) {
      if (me || event === 'INITIAL_SESSION') {
        me = null; urls.clear(); limit = PAGE; tab = 'workouts'; section = 'reactions'; health = null; feedback = []; month = picked = ''; hidden.clear();
        document.querySelectorAll('dialog').forEach(d => d.close());
        resetting = false;
        renderGate();
        if (link.has('error')) { toast('That link has expired or was already used. Ask for a new one.'); link.delete('error'); }
      }
    } else if (resetting) {
      if (!document.getElementById('pwnew')) renderReset(session.user);
    } else if (me?.id !== session.user.id) { me = { id: session.user.id, email: session.user.email }; reload().catch(failed); }
  }));
  document.addEventListener('visibilitychange', quietRefresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) showCounts(7000); }); // phones reopen the app without reloading it
  setInterval(quietRefresh, 60000);
  setInterval(tick, 1000);
  document.addEventListener('visibilitychange', checkVersion);
  setInterval(checkVersion, 5 * 60000);
  checkVersion();
}
