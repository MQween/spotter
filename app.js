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
const EMOJI = ['💪', '🔥', '👏', '😂', '💀', '🐐'];
const MAX_UPLOAD = 50 * 1024 * 1024;
const PAGE = 20;

const cfg = window.SPOTTER || {};
const db = cfg.url && cfg.key ? supabase.createClient(cfg.url, cfg.key) : null;
let me = null, board = null, workouts = [], stickers = [], revivals = [], accounts = [], limit = PAGE, hasMore = false;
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

async function shrink(file, max, type) {
  if (type === 'sticker' && file.type === 'image/gif') {
    if (file.size > 2 * 1024 * 1024) throw new Error('That GIF is over 2 MB. Pick a smaller one.');
    return file; // keep it moving
  }
  const img = new Image(), src = URL.createObjectURL(file);
  try {
    img.src = src;
    await img.decode();
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = h('canvas', { width: Math.max(1, Math.round(img.naturalWidth * k)), height: Math.max(1, Math.round(img.naturalHeight * k)) });
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, type === 'sticker' ? 'image/png' : 'image/jpeg', 0.82));
    if (!blob) throw 0;
    return blob;
  } catch { throw new Error(`Your browser can't read "${file.name}". Try a JPG or PNG.`); }
  finally { URL.revokeObjectURL(src); }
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

async function load() {
  const profile = must(await db.from('profiles').select().eq('id', me.id).maybeSingle());
  if (!profile) { await db.auth.signOut(); return; }
  me = { ...me, ...profile };
  if (me.status !== 'approved') return renderWaiting();
  const [b, w, s, r, a] = await Promise.all([
    db.rpc('get_board'),
    db.from('workouts').select('*, reactions(id, user_id, emoji, sticker_id)')
      .order('workout_date', { ascending: false }).order('created_at', { ascending: false }).limit(limit + 1),
    db.from('stickers').select().order('created_at'),
    db.from('revivals').select().eq('status', 'pending'),
    me.is_owner ? db.rpc('list_accounts') : { data: [] }
  ]);
  board = must(b); workouts = must(w); stickers = must(s); revivals = must(r); accounts = must(a);
  hasMore = workouts.length > limit;
  workouts = workouts.slice(0, limit);
  await signUrls([...workouts.flatMap(x => x.photos), ...stickers.map(x => x.image_path), ...revivals.map(x => x.proof_path)]);
  renderMain();
}
let loading = null;
function refresh() { return loading ||= load().finally(() => { loading = null; }); }
// After a change, wait for any load already running, then fetch again.
async function reload() { if (loading) await loading.catch(() => {}); return refresh(); }
const quietRefresh = () => {
  if (me && document.visibilityState === 'visible' && !document.querySelector('dialog[open]') && !document.querySelector('video')?.currentTime)
    refresh().catch(() => {});
};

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
          if (!session) toast('Account made. Check your email for a link, then sign in.');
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
    h('p', null, `${a.email}. Emails aren't verified, so check with them that this is their account.`),
    h('div', { className: 'row' }, button('Approve', () => decide(a, true), 'primary'), button('Reject', () => decide(a, false))));
}
async function decide(a, approve) {
  must(await db.rpc('decide_account', { target: a.id, approve }));
  toast(approve ? `${a.display_name} is in.` : `${a.display_name} has no access.`);
  await reload();
}

function renderMain() {
  const groups = Map.groupBy ? Map.groupBy(workouts, w => w.workout_date)
    : workouts.reduce((m, w) => m.set(w.workout_date, [...(m.get(w.workout_date) || []), w]), new Map());
  app.replaceChildren(
    h('header', null, h('h1', null, 'Spotter'), h('div', { className: 'row' },
      me.is_owner && button('People', peopleBox, 'quiet'), button('Sign out', signOut, 'quiet'))),
    ...accounts.filter(a => a.status === 'pending').map(requestNotice),
    h('div', { className: 'streaks' }, board.members.map(streakPanel)),
    ...[reviveNotice()].filter(Boolean),
    ...revivals.filter(r => r.user_id !== me.id).map(reviewNotice),
    ...[...groups].flatMap(([d, list]) => [h('h2', { className: 'day' }, dayName(d)), h('div', { className: 'feed' }, list.map(card))]),
    ...(workouts.length ? [] : [h('p', { className: 'empty' }, 'No workouts yet. Log the first one.')]),
    ...(hasMore ? [button('Show older', async () => { limit += PAGE; await reload(); }, 'more')] : []),
    button('Log workout', () => workoutForm(), 'primary log'));
}

function card(w) {
  const mine = w.user_id === me.id;
  const seen = new Map();
  for (const r of w.reactions) { const k = r.emoji || r.sticker_id; seen.set(k, [...(seen.get(k) || []), r]); }
  const chips = [...seen.values()].map(rs => {
    const st = stickers.find(s => s.id === rs[0].sticker_id), own = rs.find(r => r.user_id === me.id);
    const inside = [st ? h('img', { src: src(st.image_path), alt: st.name }) : rs[0].emoji || '', h('span', null, rs.map(r => nameOf(r.user_id)).join(', '))];
    if (mine) return h('span', { className: 'chip' }, inside);
    const b = button('', () => react(w, rs[0].emoji, rs[0].sticker_id), `chip ${own ? 'mine' : ''}`);
    b.append(...inside); b.title = own ? 'Remove reaction' : 'React';
    return b;
  });
  return h('article', { className: 'card' },
    w.photos.length > 0 && h('div', { className: 'photos' }, w.photos.map((p, i) => h('button', {
      type: 'button', ariaLabel: `Open photo ${i + 1} of ${w.photos.length}`,
      onclick: () => dialog(w.title, h('img', { src: src(p), alt: w.title }), 'photo')
    }, h('img', { src: src(p), alt: '', loading: 'lazy' })))),
    h('div', { className: 'body' },
      h('div', { className: 'row' }, h('span', { className: 'tag', css: COLOURS[w.category] }, w.category),
        h('span', { className: 'dim' }, nameOf(w.user_id) + (w.photos.length > 1 ? `, ${w.photos.length} photos` : ''))),
      h('h3', null, w.title), w.note && h('p', { className: 'note' }, w.note),
      h('div', { className: 'row' }, chips, !mine && button('React', () => reactBox(w))),
      mine && h('div', { className: 'row' }, button('Edit', () => workoutForm(w), 'quiet'), button('Delete', () => confirmBox('Delete workout?',
        'It disappears for both of you, along with its photos and reactions. If it was your only workout that day, your streak may change.', 'Delete', async () => {
          must(await db.from('workouts').delete().eq('id', w.id));
          await removeFiles(w.photos); await reload();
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
          await uploadThen(blobs, 'workouts', async photos =>
            must(await db.from('workouts').insert({ ...row, workout_date: f.get('date'), photos })));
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

async function react(w, emoji, sticker_id) {
  const own = w.reactions.find(r => r.user_id === me.id && (sticker_id ? r.sticker_id === sticker_id : r.emoji === emoji));
  must(own ? await db.from('reactions').delete().eq('id', own.id)
    : await db.from('reactions').insert({ workout_id: w.id, emoji: emoji || null, sticker_id: sticker_id || null }));
  await reload();
}
function reactBox(w) {
  const has = (e, s) => w.reactions.some(r => r.user_id === me.id && (s ? r.sticker_id === s : r.emoji === e)) ? 'mine' : '';
  const pick = (e, s) => async () => { await react(w, e, s); d.close(); };
  const name = h('input', { id: 'sname', required: true, maxLength: 24, placeholder: 'Beast mode' });
  const file = h('input', { id: 'sfile', type: 'file', accept: 'image/*', required: true });
  const form = h('form', {
    onsubmit: e => {
      e.preventDefault();
      act(form.querySelector('.primary'), async () => {
        if (!name.value.trim()) throw new Error('Name your reaction.');
        const blob = await shrink(file.files[0], 320, 'sticker');
        const s = await uploadThen([blob], 'stickers', async ([p]) =>
          must(await db.from('stickers').insert({ name: name.value.trim(), image_path: p }).select().single()));
        await react(w, null, s.id); d.close();
      });
    }
  }, h('h2', null, 'Make a reaction'), h('label', null, 'Picture or GIF', file), h('label', null, 'Name', name),
    h('button', { className: 'primary' }, 'Create and react'));
  const mine = stickers.filter(s => s.created_by === me.id);
  const d = dialog('React', h('div', { className: 'stack' },
    h('div', { className: 'grid' }, EMOJI.map(e => button(e, pick(e), has(e))),
      stickers.map(s => { const b = button('', pick(null, s.id), has(null, s.id)); b.append(h('img', { src: src(s.image_path), alt: '' }), h('small', null, s.name)); return b; })),
    form,
    mine.length > 0 && h('details', null, h('summary', null, 'Delete one of my reactions'), mine.map(s => h('div', { className: 'person' }, h('div', null, s.name),
      button('Delete', () => confirmBox(`Delete "${s.name}"?`, 'It also disappears from every workout it was used on.', 'Delete', async () => {
        must(await db.from('stickers').delete().eq('id', s.id));
        await removeFiles([s.image_path]); d.close(); await reload();
      })))))));
}

// ---------- People (owner) ----------

function peopleBox() {
  const label = { approved: 'Has access', pending: 'Waiting', rejected: 'No access' };
  const d = dialog('People', h('div', null,
    h('p', { className: 'dim' }, 'Room for you and one other person. To swap, remove them first.'),
    accounts.map(a => h('div', { className: 'person' },
      h('div', null, h('strong', null, a.display_name), h('br'), h('span', { className: 'dim' }, `${a.email}, ${label[a.status].toLowerCase()}`)),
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
        me = null; urls.clear(); limit = PAGE;
        document.querySelectorAll('dialog').forEach(d => d.close());
        renderGate();
      }
    } else if (me?.id !== session.user.id) { me = { id: session.user.id }; reload().catch(failed); }
  }));
  document.addEventListener('visibilitychange', quietRefresh);
  setInterval(quietRefresh, 60000);
}
