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
  'Push': '#e5383b', 'Pull': '#3b82e0', 'Legs': '#f2c230', 'Upper Body': '#f07f3c',
  'Lower Body': '#46a758', 'Full Body': '#f3f1ec', 'Arms': '#c06be0', 'Other': '#8b9096'
};
const MAX_UPLOAD = 50 * 1024 * 1024;
const PAGE = 20;

const cfg = window.SPOTTER || {};
const db = cfg.url && cfg.key ? supabase.createClient(cfg.url, cfg.key) : null;
let me = null, board = null, workouts = [], stickers = [], revivals = [], accounts = [], limit = PAGE, hasMore = false;
let tab = 'workouts', month = '', picked = '', monthWorkouts = [], monthRevivals = [];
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
const nameOf = id => id === me.id ? 'You' : board.members.find(m => m.id === id)?.name || 'Former member';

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
  const [b, w, s, r, a] = await Promise.all([
    db.rpc('get_board'),
    db.from('workouts').select(WORKOUT)
      .order('workout_date', { ascending: false }).order('created_at', { ascending: false }).limit(limit + 1),
    db.from('stickers').select().order('created_at'),
    db.from('revivals').select().eq('status', 'pending'),
    me.is_owner ? db.rpc('list_accounts') : { data: [] }
  ]);
  board = must(b); workouts = must(w); stickers = must(s); revivals = must(r); accounts = must(a);
  hasMore = workouts.length > limit;
  workouts = workouts.slice(0, limit);
  month ||= board.today.slice(0, 7);
  picked ||= board.today;
  if (tab === 'calendar') await loadMonth();
  await signUrls([...workouts.flatMap(x => x.photos), ...stickers.map(x => x.image_path), ...revivals.map(x => x.proof_path)]);
  renderMain();
}
async function loadMonth() {
  const from = `${month}-01`, to = shift(nextMonth(month, 1) + '-01', -1);
  const [w, r] = await Promise.all([
    db.from('workouts').select(WORKOUT).gte('workout_date', from).lte('workout_date', to).order('created_at', { ascending: false }),
    db.from('revivals').select('user_id, revive_date').eq('status', 'approved').gte('revive_date', from).lte('revive_date', to)
  ]);
  monthWorkouts = must(w); monthRevivals = must(r);
  await signUrls(monthWorkouts.flatMap(x => x.photos.length ? [...x.photos, thumbOf(x.photos[0])] : []));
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
    form, button(signup ? 'I already have an account' : 'Create an account', () => renderGate(!signup), 'quiet')));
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
function streakPanel(m) {
  const s = m.streak;
  return h('section', { className: 'streak' },
    h('div', { className: 'top' },
      h('div', null, h('h2', null, m.id === me.id ? `${m.name} (you)` : m.name), h('p', { className: 'dim' }, streakText(m))),
      h('div', { className: 'count' }, String(s.current), h('small', null, `best ${s.best}`))),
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
  if (!s.can_revive) {
    return s.state === 'broken' && s.next_revival
      ? h('section', { className: 'notice' }, h('p', null, `You've used your revival. The next one unlocks on ${short(s.next_revival)}.`)) : null;
  }
  const late = shift(s.lost_day, 4) === board.today;
  return h('section', { className: 'notice' },
    h('h2', null, `Your ${s.lost_length}-day streak died`),
    h('p', null, `Do 100 push-ups by the end of ${dayName(s.revive_by).toLowerCase() === 'today' ? 'today' : pretty(s.revive_by)} and it comes back. Your buddy checks the proof.`),
    late && h('p', { className: 'dim' }, 'Trained yesterday and forgot to log it? Log it now and the streak survives without push-ups.'),
    h('div', { className: 'row' }, button('Send push-up proof', reviveForm, 'primary')));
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
        d.close(); toast('Sent to your buddy.'); await reload();
      });
    }
  }, h('p', null, 'Upload a photo or a short video, up to 50 MB. You can revive a streak once every 30 days.'),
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
  reactions: '<path d="M4 4h16v10l-6 6H4zM14 20v-6h6M8 9h.01M14 9h.01M8 12.5q2.5 2 5 0"/>'
};
const TABS = { workouts: ['Workouts', workoutsTab], calendar: ['Calendar', calendarTab], reactions: ['Reactions', reactionsTab] };
const todo = () => accounts.some(a => a.status === 'pending') || revivals.some(r => r.user_id !== me.id);

function renderMain() {
  app.replaceChildren(
    h('header', null, h('h1', null, 'Spotter'), h('div', { className: 'row' },
      me.is_owner && button('People', peopleBox, 'quiet'), button('Sign out', signOut, 'quiet'))),
    h('main', null, TABS[tab][1]()),
    h('nav', { ariaLabel: 'Sections' }, Object.entries(TABS).map(([k, [label]]) => {
      const b = h('button', { type: 'button', 'aria-current': k === tab ? 'page' : null, onclick: () => openTab(k) },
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
    reviveNotice(),
    ...revivals.filter(r => r.user_id !== me.id).map(reviewNotice),
    ...[...groups].flatMap(([d, list]) => [h('h2', { className: 'day' }, dayName(d)), h('div', { className: 'feed' }, list.map(card))]),
    !workouts.length && h('p', { className: 'empty' }, 'No workouts yet. Log the first one.'),
    hasMore && button('Show older', async () => { limit += PAGE; await reload(); }, 'more'),
    button('Log workout', () => workoutForm(), 'primary log')
  ].filter(Boolean);
}

// ---------- Calendar ----------

function calendarTab() {
  const first = new Date(month + '-01T00:00Z'), blanks = (first.getUTCDay() + 6) % 7;
  const total = +shift(nextMonth(month, 1) + '-01', -1).slice(8);
  const move = n => async () => {
    month = nextMonth(month, n);
    picked = month === board.today.slice(0, 7) ? board.today : `${month}-01`;
    await reload();
  };
  const cell = n => {
    const date = `${month}-${String(n).padStart(2, '0')}`, said = [];
    // On shared days you are always the bottom-left half and your buddy the top-right.
    const tiles = board.members.slice(0, 2).map((m, i) => {
      const all = monthWorkouts.filter(x => x.user_id === m.id && x.workout_date === date);
      const w = all.find(x => x.photos.length) || all[0];
      if (!w && !monthRevivals.some(r => r.user_id === m.id && r.revive_date === date)) return null;
      said.push(`${nameOf(m.id)}: ${w ? w.category : '100 push-ups'}`);
      const url = w?.photos.length > 0 && (src(thumbOf(w.photos[0])) || src(w.photos[0]));
      return h('span', { className: `tile who${i} ${w ? '' : 'revived'}`, css: w && COLOURS[w.category] },
        url && h('img', { src: url, alt: '', draggable: false }));
    }).filter(Boolean);
    const split = tiles.length === 2;
    if (split) { // clipping cuts off normal borders, so draw both triangles' edges on top
      const edges = h('span', { className: 'edges', innerHTML:
        '<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="M3 8V97H92Z"/><path d="M8 3H97V92Z"/></svg>' });
      edges.querySelectorAll('path').forEach((e, i) => { e.style.stroke = tiles[i].style.getPropertyValue('--c') || '#c9cbce'; });
      tiles.push(edges);
    }
    return h('button', {
      type: 'button', className: `${date === board.today ? 'today' : ''} ${split ? 'split' : ''}`, disabled: date > board.today,
      'aria-pressed': String(date === picked), ariaLabel: `${pretty(date)}. ${said.join(', ') || 'No workouts'}`,
      onclick: () => { picked = date; renderMain(); }
    }, tiles, h('b', null, String(n)));
  };
  const list = monthWorkouts.filter(w => w.workout_date === picked);
  const push = monthRevivals.filter(r => r.revive_date === picked);
  const next = button('Next', move(1));
  next.disabled = month >= board.today.slice(0, 7);
  return [
    h('div', { className: 'month' }, button('Previous', move(-1)),
      h('h2', null, first.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })), next),
    h('div', { className: 'cal' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => h('small', null, d)),
      Array.from({ length: blanks }, () => h('span')), Array.from({ length: total }, (_, i) => cell(i + 1))),
    board.members.length > 1 && h('p', { className: 'dim small' }, `When you both train, you are bottom left and ${board.members[1].name} is top right.`),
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
      h('div', { className: 'photos' }, w.photos.map((p, i) => h('button', {
        type: 'button', ariaLabel: `Open photo ${i + 1} of ${w.photos.length}`,
        onclick: () => dialog(w.title, h('img', { src: src(p), alt: w.title }), 'photo')
      }, h('img', { src: src(p), alt: '', loading: 'lazy' })))),
      chips.length > 0 && tray(w.id, chips)),
    h('div', { className: 'body' },
      h('div', { className: 'row' }, h('span', { className: 'tag', css: COLOURS[w.category] }, w.category),
        h('span', { className: 'dim' }, nameOf(w.user_id) + (w.photos.length > 1 ? `, ${w.photos.length} photos` : ''))),
      h('h3', null, w.title), w.note && h('p', { className: 'note' }, w.note),
      h('div', { className: 'row' }, !onPhoto && chips, !mine && button('React', () => reactBox(w))),
      mine && h('div', { className: 'row' }, button('Edit', () => workoutForm(w), 'quiet'), button('Delete', () => confirmBox('Delete workout?',
        'It disappears for both of you, along with its photos and reactions. If it was your only workout that day, your streak may change.', 'Delete', async () => {
          must(await db.from('workouts').delete().eq('id', w.id));
          await removeFiles(w.photos.length ? [...w.photos, thumbOf(w.photos[0])] : []); await reload();
        }), 'quiet'))));
}

// ---------- Logging ----------

function workoutForm(w) {
  const radio = (name, value, text, on, cls, css) => h('label', null,
    h('input', { type: 'radio', name, value, required: true, checked: on }), h('span', { className: cls || '', css }, text));
  const yesterday = shift(board.today, -1);
  const files = h('input', { id: 'photos', type: 'file', accept: 'image/*', multiple: true });
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        const f = new FormData(form);
        const row = { title: f.get('title').trim(), category: f.get('category'), note: f.get('note').trim() || null };
        if (!row.title) throw new Error('Give it a title.');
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
      radio('date', board.today, `Today, ${short(board.today)}`, true), radio('date', yesterday, `Yesterday, ${short(yesterday)}`))),
    h('label', null, 'Title', h('input', { id: 'title', name: 'title', required: true, maxLength: 80, value: w?.title || '', placeholder: 'Heavy push day' })),
    h('fieldset', null, h('legend', null, 'Category'), h('div', { className: 'choices' },
      Object.entries(COLOURS).map(([c, css]) => radio('category', c, c, w?.category === c, 'cat', css)))),
    !w && h('label', null, 'Photos (up to 4)', files),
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
function reactBox(w) {
  if (!stickers.length) return stickerForm(w);
  const d = dialog('React', h('div', { className: 'stack' },
    h('div', { className: 'grid' }, stickers.map(s => {
      const b = button('', async () => { await react(w, s.id); d.close(); }, w.reactions.some(r => r.user_id === me.id && r.sticker_id === s.id) ? 'mine' : '');
      b.append(h('img', { className: 'sticker', src: src(s.image_path), alt: '' }), h('small', null, s.name));
      return b;
    })),
    button('Make a new reaction', () => { d.close(); stickerForm(w); })));
}
// Makes a reaction. With a workout, it is used on that workout straight away.
function stickerForm(w) {
  const name = h('input', { id: 'sname', required: true, maxLength: 24 });
  const file = h('input', { id: 'sfile', type: 'file', accept: 'image/*', required: true });
  const crop = cropper();
  file.onchange = () => crop.open(file.files[0]).catch(e => { file.value = ''; toast(e.message); });
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        if (!name.value.trim()) throw new Error('Name your reaction.');
        const blob = await crop.result();
        const s = await uploadThen([blob], 'stickers', async ([p]) =>
          must(await db.from('stickers').insert({ name: name.value.trim(), image_path: p }).select().single()));
        d.close();
        if (w) await react(w, s.id); else await reload();
      });
    }
  }, h('p', { className: 'dim' }, 'You can both use every reaction either of you makes.'),
    h('label', null, 'Picture or GIF', file), crop.el, h('label', null, 'Name', name),
    h('button', { className: 'primary' }, w ? 'Create and react' : 'Create reaction'));
  const d = dialog('Make a reaction', form);
}
function reactionsTab() {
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
  const d = dialog('People', h('div', null,
    h('p', { className: 'dim' }, 'Room for you and one other person. To swap, remove them first.'),
    accounts.map(a => h('div', { className: 'person' },
      h('div', null, h('strong', null, a.display_name), h('br'), h('span', { className: 'dim' }, `${a.email}, ${a.verified ? '' : 'email not verified, '}${label[a.status].toLowerCase()}`)),
      a.status === 'approved'
        ? button('Remove', () => confirmBox(`Remove ${a.display_name}?`, 'They lose access straight away. Their workouts stay, and you can let them back in later.', 'Remove', async () => { await decide(a, false); d.close(); }))
        : button('Approve', async () => { await decide(a, true); d.close(); }, 'primary'))),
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
        me = null; urls.clear(); limit = PAGE; tab = 'workouts'; month = picked = '';
        document.querySelectorAll('dialog').forEach(d => d.close());
        renderGate();
      }
    } else if (me?.id !== session.user.id) { me = { id: session.user.id }; reload().catch(failed); }
  }));
  document.addEventListener('visibilitychange', quietRefresh);
  setInterval(quietRefresh, 60000);
  document.addEventListener('visibilitychange', checkVersion);
  setInterval(checkVersion, 5 * 60000);
  checkVersion();
}
