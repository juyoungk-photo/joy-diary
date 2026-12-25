// app.js — the family hub.
//
// Nothing public names the family: this file, the page and the manifest say
// "Joy Diary" (PUBLIC_TITLE). The real title arrives inside the encrypted
// catalog and replaces it once the code opens it.
//
// One page: a lock screen, then every day as a grid of pictures beside an
// index (years and months, collections, photo albums), a page per day or
// collection, and a player that plays a list through. The catalog arrives encrypted (crypto.js) and
// is opened with the family code. Albums the family adds themselves come
// from a separate encrypted store (albums.js).
//
// Where the code lives: in localStorage, and in the address as #code=…
// iOS gives a home-screen web app its own storage, separate from Safari's,
// so the code has to ride along in the URL that 홈 화면에 추가 captures.
// The fragment is never sent to the server.

import { openCatalog, normalizeCode, WrongCodeError } from './crypto.js';
import { createAlbumStore, parseAlbumLink, cleanTitle, StoreError, TITLE_MAX } from './albums.js';

const CODE_KEY = 'familyhub.code';
const PUBLIC_TITLE = 'Joy Diary';
const app = document.getElementById('app');
let catalog = null;
let shownRoute = null;
let configPromise = null;
let albumStore = null;     // null when config.json names no store
let familyAlbums = null;   // decrypted store entries, newest first; null until known
let albumsEl = null;       // the home screen's 사진 앨범 section

// MARK: - Small helpers

function stored(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function store(key, value) {
  try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch (e) {}
}

const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
  || window.navigator.standalone === true;
const isApple = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/// Phones and tablets: the only places where 홈 화면에 추가 means anything.
const isMobile = isApple || /Android/i.test(navigator.userAgent);

/// Element builder. Text is always text — titles come from YouTube.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const k in props) {
      const v = props[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'svg') el.innerHTML = v; // static markup only
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  return fill(el, ...kids);
}

/// Appends children the way h() does: arrays flattened, and null / false
/// (the `cond && node` idiom) skipped. The DOM's own append() would print
/// them as the words "null" and "false".
function fill(el, ...kids) {
  for (const kid of kids.flat(3)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function mount(...nodes) {
  app.textContent = '';
  fill(app, ...nodes);
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
function fmtDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const wd = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  const year = y !== new Date().getFullYear() ? `${y}년 ` : '';
  return `${year}${m}월 ${d}일 ${wd}요일`;
}
/// The day alone, for the grid, where the year stands above.
function fmtDay(iso) { return fmtDate(iso).replace(/^\d+년 /, ''); }
/// 2026-09-26 → '2026-9', the key of a month in the index.
function monthKey(iso) { return iso.split('-').slice(0, 2).map(Number).join('-'); }
function fmtLength(s) {
  s = s || 0;
  return [s >= 60 && `${Math.floor(s / 60)}분`, (s % 60 || !s) && `${s % 60}초`].filter(Boolean).join(' ');
}
function fmtTotal(ids) {
  const s = ids.reduce((sum, id) => sum + ((catalog.videos[id] || {}).duration || 0), 0);
  const m = Math.round(s / 60);
  return m < 1 ? '1분 미만' : `${m}분`;
}

/// Titles are shown without their emoji: in a grid of many they are noise.
/// Built with RegExp() so that a browser without \p{…} skips it instead of
/// refusing the whole file.
let emoji = null;
try { emoji = new RegExp('[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\u{1F1E6}-\\u{1F1FF}\\u200d\\ufe0f]', 'gu'); } catch (e) {}
function plain(title) {
  const t = emoji ? title.replace(emoji, '').replace(/\s+/g, ' ').trim() : title;
  // No line starts with the dot, or with only the number a title ends in.
  return (t || title).replace(/ · /g, '\u00a0· ').replace(/ (\d{1,2})$/, '\u00a0$1');
}

function thumbURL(id, size) {
  return `https://i.ytimg.com/vi/${encodeURIComponent(id)}/${size}.jpg`;
}
/// `large` is the grid's picture. YouTube answers a size it does not have
/// with a 120px grey one, so that falls back to the size every video has.
function thumb(id, large) {
  const img = h('img', { alt: '', loading: 'lazy', decoding: 'async' });
  if (large) {
    const fallback = () => { img.onload = img.onerror = null; img.src = thumbURL(id, 'hqdefault'); };
    img.onload = () => { if (img.naturalWidth <= 120) fallback(); };
    img.onerror = fallback;
  }
  img.src = thumbURL(id, large ? 'sddefault' : 'mqdefault');
  return h('div', { class: 'thumb' }, img);
}

const PLAY_SVG = '<svg viewBox="0 0 14 16" aria-hidden="true"><path d="M0 0v16l14-8z"/></svg>';
const CLOSE_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3 3 13"/></svg>';
const CHEVRON_SVG = '<svg viewBox="0 0 10 18" aria-hidden="true"><path d="m1 1 8 8-8 8"/></svg>';
const BACK_SVG = '<svg viewBox="0 0 10 18" aria-hidden="true"><path d="M9 1 1 9l8 8"/></svg>';

// MARK: - Boot and lock

function inviteCode() {
  const m = /(?:^#|&)code=([^&]*)/.exec(location.hash);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch (e) { return null; }
}

/// Keeps the code in the address, so adding to the home screen carries it.
function remember(code) {
  store(CODE_KEY, code);
  history.replaceState(history.state, '', location.pathname + location.search + '#code=' + encodeURIComponent(code));
}

async function fetchEnvelope() {
  const r = await fetch('data/catalog.enc.json', { cache: 'no-cache' });
  if (!r.ok) throw new Error('catalog ' + r.status);
  return r.json();
}

/// config.json, or null — nothing in it is needed to watch videos.
function fetchConfig() {
  return fetch('config.json', { cache: 'no-cache' })
    .then(r => (r.ok ? r.json() : null))
    .catch(() => null);
}

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  configPromise = fetchConfig();

  let envelope;
  try {
    envelope = await fetchEnvelope();
  } catch (e) {
    return renderOffline();
  }

  const tried = [];
  for (const code of [inviteCode(), stored(CODE_KEY)]) {
    if (!code || tried.indexOf(normalizeCode(code)) >= 0) continue;
    tried.push(normalizeCode(code));
    try {
      catalog = await openCatalog(envelope, code);
      remember(normalizeCode(code));
      return start(normalizeCode(code));
    } catch (e) {
      if (!(e instanceof WrongCodeError)) return renderOffline();
    }
  }
  if (tried.length) store(CODE_KEY, null);
  renderLock(envelope, tried.length > 0);
}

function renderLock(envelope, changed) {
  document.title = PUBLIC_TITLE;
  const input = h('input', {
    type: 'text', inputmode: 'text', autocomplete: 'off', autocapitalize: 'none',
    autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'go',
    placeholder: '가족 코드', 'aria-label': '가족 코드',
  });
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, '열기');

  const unlocked = (code) => {
    window.removeEventListener('hashchange', onInvite);
    remember(code);
    start(code);
  };
  // An invite link opened while this screen is up changes only the
  // fragment, so the page does not start again by itself.
  const onInvite = async () => {
    const code = inviteCode();
    if (!code) return;
    try {
      catalog = await openCatalog(envelope, code);
      unlocked(normalizeCode(code));
    } catch (err) {
      error.textContent = '링크의 코드가 맞지 않아요. 코드를 직접 입력해 주세요.';
    }
  };
  window.addEventListener('hashchange', onInvite);

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const code = normalizeCode(input.value);
      if (!code) { input.focus(); return; }
      button.disabled = true;
      button.textContent = '여는 중…';
      error.textContent = '';
      try {
        catalog = await openCatalog(envelope, code);
        unlocked(code);
      } catch (err) {
        error.textContent = err instanceof WrongCodeError
          ? '코드가 맞지 않아요. 다시 확인해 주세요.'
          : '열지 못했어요. 잠시 후 다시 해 주세요.';
        button.disabled = false;
        button.textContent = '열기';
      }
    },
  }, input, button, error);

  mount(h('div', { class: 'lock' },
    h('img', { class: 'logo', src: 'icons/icon-192.png', alt: '' }),
    h('h1', null, PUBLIC_TITLE),
    h('p', null, changed ? '가족 코드가 바뀌었어요. 새 코드를 입력해 주세요.' : '가족 코드를 입력해 주세요.'),
    form));
  input.focus();
}

function renderOffline() {
  mount(h('div', { class: 'lock' },
    h('img', { class: 'logo', src: 'icons/icon-192.png', alt: '' }),
    h('h1', null, PUBLIC_TITLE),
    h('p', null, '인터넷 연결을 확인해 주세요.'),
    h('button', { class: 'btn btn-primary', type: 'button', onclick: () => location.reload() }, '다시 시도')));
}

async function start(code) {
  FocusPlayer.preload();
  window.addEventListener('popstate', onPopState);
  window.addEventListener('scroll', markMonth, { passive: true });
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  const config = await configPromise;
  albumStore = createAlbumStore(config && config.albumStore, code);
  route();
  loadFamilyAlbums();
}

// MARK: - Routing (?e=<event> | ?c=<collection> | ?p=<post> | ?v=albums|posts;
// the #code stays put)

const scrolls = {};        // where each screen was left, by its address

function go(params) {
  const qs = new URLSearchParams(params).toString();
  scrolls[shownRoute] = window.scrollY;
  history.pushState({ app: true, from: shownRoute }, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
  route();
  window.scrollTo(0, 0);
}

/// Back to every day, where it was left if that is where this came from.
function goHome() {
  if (history.state && history.state.app && history.state.from === '') history.back();
  else { go({}); window.scrollTo(0, scrolls[''] || 0); }
}

function onPopState() {
  if (sheetEl && !(history.state && history.state.sheet)) dropSheet();
  if (player.open && !(history.state && history.state.player)) player.close();
  if (location.search !== shownRoute) {
    scrolls[shownRoute] = window.scrollY;
    route();
    window.scrollTo(0, scrolls[shownRoute] || 0);
  }
  const then = afterBack;
  afterBack = null;
  if (then) then();
}

function route() {
  const p = new URLSearchParams(location.search);
  const key = location.search;
  if (key === shownRoute) return; // e.g. the player closed over the same list
  shownRoute = key;
  albumsEl = null;

  const event = p.get('e') && catalog.events.find(e => e.id === p.get('e'));
  if (event) markSeen(event);
  if (event) {
    // Days run newest first, so the one after this in the list is the day before.
    const older = catalog.events[catalog.events.indexOf(event) + 1];
    return renderList(event.title, fmtDate(event.date), event.videos,
      { month: monthKey(event.date), posts: postsOn(event.date), older });
  }
  const post = p.get('p') && posts().find(x => x.id === p.get('p'));
  if (post) return renderPost(post);
  const col = p.get('c') && catalog.collections.find(c => c.id === p.get('c'));
  if (col) return renderList(col.title, null, col.videos, { nav: col.id, showDates: true });
  if (p.get('v') === 'albums' && hasAlbums()) return renderAlbums();
  if (p.get('v') === 'posts' && posts().length) return renderPosts();
  renderHome();
}

// MARK: - The index beside every screen
//
// On an iPad or a computer it is a column that stays put. On a phone the
// title goes on top, the lists after the page, and the months are left out
// (styles.css).

const RECENT_YEARS = 2;

/// The years and their months. Beside the page, years past the newest few
/// fold behind 이전 해; in a phone's sheet (`all`) every one is open.
function yearsNav(all) {
  const years = {};
  for (const e of catalog.events) {
    const [y, m] = monthKey(e.date).split('-');
    (years[y] = years[y] || {})[m] = true;
  }
  const names = Object.keys(years).sort().reverse();
  const pick = (target) => afterClosing(() => jumpTo(target));
  const nav = h('nav', { class: 'years', 'aria-label': '날짜' },
    names.map((y, n) => h('div', { class: 'year' + (!all && n >= RECENT_YEARS ? ' old' : ''), 'data-year': y },
      h('button', { class: 'year-btn', type: 'button', onclick: () => pick(y) }, `${y}년`),
      h('div', { class: 'months' }, Array.from({ length: 12 }, (_, i) =>
        h('button', {
          type: 'button', 'data-month': `${y}-${i + 1}`, disabled: !years[y][i + 1],
          'aria-label': `${y}년 ${i + 1}월`, onclick: () => pick(`${y}-${i + 1}`),
        }, all ? `${i + 1}월` : i + 1))))),
    !all && names.length > RECENT_YEARS && h('button', {
      class: 'older-btn', type: 'button', onclick: () => nav.classList.add('all'),
    }, '이전 해 보기'));
  return nav;
}

function listsNav(current) {
  const item = (id, label, params) => h('button', {
    type: 'button', 'aria-current': current === id && 'page', onclick: () => afterClosing(() => go(params)),
  }, label);
  return h('nav', { class: 'lists', 'aria-label': '모아 보기' },
    // The year collections hold what the years already show.
    catalog.collections.filter(c => c.kind !== 'year').map(c => item(c.id, plain(c.title), { c: c.id })),
    posts().length > 0 && item('posts', '기록', { v: 'posts' }),
    hasAlbums() && item('albums', '사진 앨범', { v: 'albums' }),
    h('button', { class: 'help-item', type: 'button', onclick: () => afterClosing(openHelp) }, '도움말'));
}

/// A phone has no room for the index: two buttons open it as sheets.
function finder() {
  const open = (title, nav) => openSheet(h('div', { class: 'panel index-panel', role: 'dialog', 'aria-label': title },
    h('h2', null, title), nav));
  return h('div', { class: 'finder' },
    h('button', { type: 'button', onclick: () => open('날짜로 찾기', yearsNav(true)) }, '날짜로 찾기'),
    h('button', { type: 'button', onclick: () => open('모아 보기', listsNav(null)) }, '모아 보기'));
}

/// Puts a screen up: the index, then its own content. `current` marks where
/// in the index this is: { month: '2026-9' } or { nav: <collection id | view> }.
function shell(current, ...content) {
  mount(h('div', { class: 'shell' },
    h('div', { class: 'side' },
      h('header', { class: 'brand' },
        h('h1', null, catalog.title),
        h('button', { class: 'help-btn', type: 'button', onclick: openHelp }, '도움말')),
      yearsNav(false),
      listsNav(current.nav)),
    shownRoute === '' && finder(),
    h('main', { class: 'page' }, content)));
  setMonth(current.month || null);
}

/// Opens the month's year in the index and marks the month. With none, the
/// newest year stays open and nothing is marked.
function setMonth(key) {
  const years = app.querySelectorAll('.year');
  const open = key ? key.split('-')[0] : years.length && years[0].getAttribute('data-year');
  for (const y of years) y.classList.toggle('open', y.getAttribute('data-year') === open);
  for (const b of app.querySelectorAll('[data-month]')) {
    if (b.getAttribute('data-month') === key) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  }
}

let pickedMonth = null;    // the month last tapped; its days stand out until another is

/// The page may have nowhere to scroll, and a row can hold several months,
/// so the tapped month's dates change colour as well.
function pickMonth(key) {
  pickedMonth = key;
  for (const day of app.querySelectorAll('[data-day]')) {
    day.classList.toggle('picked', day.getAttribute('data-day') === key);
  }
}

let heldUntil = 0;         // a tapped month stays marked while the page settles

/// While every day is on screen, marks the month of the top row. A row can
/// hold several months; one already marked there (a tapped one) keeps the mark.
function markMonth() {
  if (shownRoute !== '' || Date.now() < heldUntil) return;
  let top = null, first = null;
  for (const day of app.querySelectorAll('[data-day]')) {
    const box = day.getBoundingClientRect();
    if (top == null) {
      if (box.bottom <= 90) continue;
      top = box.top;
      first = day.getAttribute('data-day');
    }
    if (box.top > top) break;
    const button = app.querySelector(`[data-month="${day.getAttribute('data-day')}"]`);
    if (button && button.hasAttribute('aria-current')) return;
  }
  if (first) setMonth(first);
}

/// `target` is a month ('2026-9') or a whole year ('2026').
function jumpTo(target) {
  if (shownRoute !== '') go({});
  const isYear = target.indexOf('-') < 0;
  const day = Array.from(app.querySelectorAll('[data-day]')).find(el => {
    const key = el.getAttribute('data-day');
    return isYear ? key.split('-')[0] === target : key === target;
  });
  if (!day) return;
  pickMonth(isYear ? null : target);
  const before = day.previousElementSibling;
  heldUntil = Date.now() + 300;
  (before && before.tagName === 'H2' ? before : day).scrollIntoView();
  setMonth(day.getAttribute('data-day'));
}

// MARK: - What is new
//
// A day is new for NEW_DAYS after its latest upload, until it is opened on
// this device. More videos put into it later make it new again.

const SEEN_KEY = 'familyhub.seen';   // { <event id>: <latest upload seen> }
const NEW_DAYS = 30;

function seen() {
  try { return JSON.parse(stored(SEEN_KEY)) || {}; } catch (e) { return {}; }
}

/// The day the event's latest video went up, or '' in a catalog without them.
function latestUpload(event) {
  return event.videos.reduce((latest, id) => {
    const added = (catalog.videos[id] || {}).added || '';
    return added > latest ? added : latest;
  }, '');
}

function isNew(event) {
  const latest = latestUpload(event);
  if (!latest || latest <= (seen()[event.id] || '')) return false;
  return Date.now() - new Date(latest + 'T00:00:00Z').getTime() < NEW_DAYS * 864e5;
}

function markSeen(event) {
  if (!isNew(event)) return;
  const all = seen();
  all[event.id] = latestUpload(event);
  store(SEEN_KEY, JSON.stringify(all));
}

// MARK: - Every day

function renderHome() {
  document.title = catalog.title;
  const cells = [];
  let year = null;
  catalog.events.forEach((e) => {
    const y = e.date.slice(0, 4);
    if (y !== year) { year = y; cells.push(h('h2', { class: 'year-head' }, `${y}년`)); }
    const month = monthKey(e.date);
    cells.push(h('button', { class: 'cell' + (month === pickedMonth ? ' picked' : ''), type: 'button', 'data-day': month, onclick: () => go({ e: e.id }) },
      thumb(e.cover || e.videos[0], true),
      h('div', { class: 'when' }, isNew(e) && h('b', null, '새 영상'), fmtDay(e.date)),
      h('div', { class: 'title' }, plain(e.title))));
  });
  shell({ month: pickedMonth || (catalog.events.length ? monthKey(catalog.events[0].date) : null) },
    h('div', { class: 'grid' }, cells), footer());
}

function footer() {
  const d = new Date(catalog.updatedAt);
  const updated = isNaN(d) ? '' : `${d.getMonth() + 1}월 ${d.getDate()}일 업데이트`;
  // On a computer, or already opened from the home screen, there is nothing to add.
  const showInstall = isMobile && !standalone;
  return h('p', { class: 'foot' },
    updated,
    showInstall && h('button', { type: 'button', onclick: openHelp }, '홈 화면에 추가하는 방법'));
}

/// The top of every screen but the first.
function pageHead(title, info, action) {
  return [
    h('button', { class: 'back', type: 'button', onclick: goHome }, h('span', { svg: BACK_SVG }), '처음 화면'),
    h('div', { class: 'page-head' },
      h('div', null,
        h('h2', null, title),
        info && h('p', { class: 'when' }, info)),
      action),
  ];
}

function playButton(label, ids, older) {
  return h('button', { class: 'btn btn-primary', type: 'button', onclick: () => player.play(ids, 0, older) },
    h('span', { class: 'play-icon', svg: PLAY_SVG }), label);
}

// MARK: - Sheets (help, albums)
//
// A sheet is a step in the history, like the player: the device's own back
// closes it and nothing else.

let sheetEl = null;
let sheetClosed = null;
let afterBack = null;      // what to do once a step back has happened

/// `panel` is the sheet's content; `onClosed` runs however it is closed.
function openSheet(panel, onClosed) {
  const opener = document.activeElement;
  panel.prepend(h('button', { class: 'sheet-close', type: 'button', 'aria-label': '닫기', onclick: closeSheet },
    h('span', { svg: CLOSE_SVG })));
  panel.setAttribute('aria-modal', 'true');
  panel.tabIndex = -1;
  sheetEl = h('div', { class: 'sheet', onclick: (e) => { if (e.target === sheetEl) closeSheet(); } }, panel);
  sheetClosed = () => {
    if (onClosed) onClosed();
    if (opener && opener.focus) opener.focus({ preventScroll: true });
  };
  document.body.append(sheetEl);
  document.body.style.overflow = 'hidden';
  panel.focus({ preventScroll: true });
  history.pushState({ app: true, sheet: true }, '', location.href);
}

function dropSheet() {
  if (!sheetEl) return;
  sheetEl.remove();
  document.body.style.overflow = '';
  const closed = sheetClosed;
  sheetEl = sheetClosed = null;
  closed();
}

/// Safe to call twice: only an open sheet steps back.
function closeSheet() {
  if (!sheetEl) return;
  dropSheet();
  if (history.state && history.state.sheet) history.back();
}

/// Runs `action` at once, or after the open sheet has stepped back: a new
/// address pushed before that would be the one the step leaves.
function afterClosing(action) {
  if (!sheetEl) return action();
  if (history.state && history.state.sheet) afterBack = action;
  closeSheet();
  if (!afterBack) action();
}

// iOS shows a button's pressed look only where something listens for touches.
document.addEventListener('touchstart', () => {}, { passive: true });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });

// MARK: - Photo albums
//
// The catalog's albums (tools/curation.json) first, then the ones the family
// added, newest first. A device can take out the albums it added. Without
// the store the section is the catalog's albums alone.

function hasAlbums() { return bakedAlbums().length > 0 || !!albumStore; }

function renderAlbums() {
  document.title = `사진 앨범 · ${catalog.title}`;
  const section = h('section', { class: 'albums' });
  shell({ nav: 'albums' }, pageHead('사진 앨범'), section);
  albumsEl = section;
  fillAlbums();
}

function bakedAlbums() { return catalog.albums || []; }

function addedAlbums() {
  const known = bakedAlbums().map(a => a.url);
  return (familyAlbums || []).filter(a => known.indexOf(a.url) < 0);
}

function fillAlbums() {
  if (!albumsEl) return;
  const baked = bakedAlbums();
  const added = addedAlbums();
  albumsEl.textContent = '';
  fill(albumsEl,
    (baked.length > 0 || added.length > 0) && h('div', { class: 'rows' },
      baked.map(a => albumLink(a.title, a.note, a.url)),
      added.map(a => {
        const link = albumLink(a.title, addedNote(a), a.url);
        if (!a.mine) return link;
        return h('div', { class: 'album-row' }, link,
          h('button', { class: 'album-remove', type: 'button', 'aria-label': a.title + ' 빼기', onclick: () => confirmRemove(a) }, '빼기'));
      })),
    isApple && (baked.length > 0 || added.length > 0) &&
      h('button', { class: 'btn btn-soft photos-app', type: 'button', onclick: openPhotosApp }, '사진 앱에서 보기'),
    albumStore && h('button', { class: 'btn btn-soft add-album', type: 'button', onclick: openAddAlbum }, '+ 앨범 추가'));
}

/// For family invited to a shared album as subscribers: the Photos app is
/// faster than the web page and keeps the pictures. There is no link to one
/// album in Photos — `photos-redirect://` (undocumented, may stop working)
/// opens the app at its start — so the sheet says where to go from there.
function openPhotosApp() {
  const close = closeSheet;
  const status = h('p', { class: 'error', role: 'status' });
  let leftApp = false;
  const left = () => { if (document.hidden) leftApp = true; };

  const open = () => {
    leftApp = false;
    status.textContent = '';
    document.addEventListener('visibilitychange', left);
    window.location.href = 'photos-redirect://';
    setTimeout(() => {
      if (leftApp) { close(); return; }
      status.textContent = '사진 앱이 열리지 않았어요. 홈 화면에서 사진 앱을 직접 열어 주세요.';
    }, 1800);
  };

  const panel = h('div', { class: 'panel', role: 'dialog', 'aria-label': '사진 앱에서 보기' },
      h('h2', null, '사진 앱에서 보기'),
      h('ol', null,
        h('li', null, '아래 버튼을 누르면 사진 앱이 열려요.'),
        h('li', null, "'공유 앨범'을 찾아 누르세요. 화면을 아래로 내리면 있어요."),
        h('li', null, '보고 싶은 앨범 이름을 누르세요.')),
      h('p', { class: 'note' }, '공유 앨범에 초대받은 경우에만 사진 앱에 보여요. 초대받지 않았다면 위의 앨범을 눌러 보세요.'),
      status,
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: open }, '사진 앱 열기'),
        h('button', { class: 'btn btn-soft btn-block', type: 'button', onclick: close }, '닫기')));
  openSheet(panel, () => document.removeEventListener('visibilitychange', left));
}

function albumLink(title, note, url) {
  return h('a', { class: 'album', href: url, target: '_blank', rel: 'noopener' },
    h('div', { class: 'text' },
      h('div', { class: 'name' }, title),
      note && h('div', { class: 'info' }, note)),
    h('span', { class: 'chevron', svg: CHEVRON_SVG }));
}

function addedNote(a) {
  const d = new Date(a.createdAt);
  return isNaN(d) || !a.createdAt ? '가족이 추가한 앨범' : `${d.getMonth() + 1}월 ${d.getDate()}일에 추가`;
}

/// The last list this device saw, then the store's own; quietly keeps the
/// catalog's albums alone when neither comes.
async function loadFamilyAlbums() {
  if (!albumStore) return;
  albumStore.cached().then(list => {
    if (familyAlbums == null) { familyAlbums = list; fillAlbums(); }
  }).catch(() => {});
  try {
    familyAlbums = await albumStore.list();
    fillAlbums();
  } catch (e) {}
}

function storeMessage(err) {
  const kind = err instanceof StoreError ? err.kind : 'server';
  if (kind === 'offline') return '인터넷 연결을 확인하고 다시 눌러 주세요.';
  if (kind === 'unauthorized') return '지금은 바꿀 수 없어요. 가족 코드가 바뀌었는지 확인해 주세요.';
  if (kind === 'not-set-up') return '앨범 저장소가 아직 준비되지 않았어요.';
  if (kind === 'full') return '앨범이 너무 많아요. 안 보는 앨범을 먼저 빼 주세요.';
  return '저장하지 못했어요. 잠시 후 다시 해 주세요.';
}

function openAddAlbum() {
  const close = closeSheet;
  const name = h('input', {
    type: 'text', id: 'album-name', maxlength: String(TITLE_MAX), autocomplete: 'off',
    enterkeyhint: 'next', placeholder: '예: 2026 가을 소풍',
  });
  const link = h('textarea', {
    id: 'album-link', rows: '3', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off',
    spellcheck: 'false', placeholder: '여기를 길게 눌러 붙여넣기',
  });
  const error = h('p', { class: 'error', role: 'alert' });
  const addBtn = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, '추가하기');

  const canPaste = !!(navigator.clipboard && navigator.clipboard.readText);
  const paste = async () => {
    try {
      link.value = await navigator.clipboard.readText();
      error.textContent = '';
    } catch (e) {
      error.textContent = '붙여넣지 못했어요. 칸을 길게 눌러 붙여넣기를 눌러 주세요.';
    }
  };

  const fail = (message, field) => {
    error.textContent = message;
    if (field) field.focus();
  };

  const submit = async (e) => {
    e.preventDefault();
    const title = cleanTitle(name.value);
    if (!title) return fail('앨범 이름을 적어 주세요.', name);
    const parsed = parseAlbumLink(link.value);
    if (parsed.error === 'empty') return fail('링크를 붙여 넣어 주세요.', link);
    if (parsed.error === 'photoLink') return fail('이 링크는 사진 몇 장만 보내는 링크라 30일 뒤에 사라져요. 공유 앨범의 공개 웹사이트 링크를 넣어 주세요.', link);
    if (parsed.error) return fail('아이폰 공유 앨범 링크가 아니에요. 아래 방법으로 링크를 복사해 주세요.', link);
    const known = bakedAlbums().map(a => a.url).concat((familyAlbums || []).map(a => a.url));
    if (known.indexOf(parsed.url) >= 0) return fail('이미 목록에 있는 앨범이에요.', link);

    addBtn.disabled = true;
    addBtn.textContent = '저장하는 중…';
    error.textContent = '';
    try {
      await albumStore.add(title, parsed.url);
    } catch (err) {
      addBtn.disabled = false;
      addBtn.textContent = '추가하기';
      // The reply can be lost after the script saved it; the fresh list
      // lets the duplicate check catch a second try.
      loadFamilyAlbums();
      return fail(storeMessage(err));
    }
    close();
    loadFamilyAlbums();
  };

  const panel = h('form', { class: 'panel', role: 'dialog', 'aria-label': '사진 앨범 추가', onsubmit: submit, novalidate: true },
      h('h2', null, '사진 앨범 추가'),
      h('p', { class: 'lead' }, "아이폰 공유 앨범의 '공개 웹사이트' 링크를 넣으면 가족 모두에게 보여요."),
      h('label', { class: 'field', for: 'album-name' }, '앨범 이름'),
      name,
      h('label', { class: 'field', for: 'album-link' }, '공유 앨범 링크'),
      link,
      canPaste && h('button', { class: 'btn btn-soft btn-block paste', type: 'button', onclick: paste }, '복사한 링크 붙여넣기'),
      error,
      h('div', { class: 'actions' },
        addBtn,
        h('button', { class: 'btn btn-soft btn-block', type: 'button', onclick: close }, '취소')),
      h('h3', null, '링크는 이렇게 복사해요'),
      h('ol', null,
        h('li', null, "아이폰 '사진' 앱 → 앨범 → 공유 앨범에서 앨범을 여세요."),
        h('li', null, '위쪽의 사람 모양 버튼을 누르세요.'),
        h('li', null, "'공개 웹사이트'를 켜고 '링크 공유' → '복사'를 누르세요."),
        h('li', null, "여기로 돌아와 '복사한 링크 붙여넣기'를 누르세요.")));
  openSheet(panel);
  name.focus();
}

function confirmRemove(album) {
  const close = closeSheet;
  const error = h('p', { class: 'error', role: 'alert' });
  const removeBtn = h('button', {
    class: 'btn btn-primary btn-block', type: 'button',
    onclick: async () => {
      removeBtn.disabled = true;
      removeBtn.textContent = '빼는 중…';
      error.textContent = '';
      try {
        await albumStore.remove(album.id);
      } catch (err) {
        removeBtn.disabled = false;
        removeBtn.textContent = '목록에서 빼기';
        error.textContent = storeMessage(err);
        return;
      }
      familyAlbums = (familyAlbums || []).filter(a => a.id !== album.id);
      fillAlbums();
      close();
    },
  }, '목록에서 빼기');

  const panel = h('div', { class: 'panel', role: 'dialog', 'aria-label': '앨범 빼기' },
      h('h2', null, `'${album.title}' 앨범을 목록에서 뺄까요?`),
      h('p', { class: 'lead' }, '아이폰에 있는 사진은 지워지지 않아요. 이 목록에서만 빠져요.'),
      error,
      h('div', { class: 'actions' },
        removeBtn,
        h('button', { class: 'btn btn-soft btn-block', type: 'button', onclick: close }, '취소')));
  openSheet(panel);
}

// MARK: - Posts
//
// Written in Photo Diary and published there; the build brings the published
// ones in (tools/build_catalog.py → posts). A post shows on its day's event
// page, in 기록, and on a page of its own.

function posts() { return catalog.posts || []; }

function postsOn(date) { return posts().filter(x => x.date === date); }

function postHeading(post) {
  return post.title || post.body.split('\n')[0];
}

function renderPosts() {
  document.title = `기록 · ${catalog.title}`;
  shell({ nav: 'posts' }, pageHead('기록', `글 ${posts().length}개`), postRows(posts()));
}

function postRows(list) {
  return h('div', { class: 'rows' }, list.map(post =>
    h('button', { class: 'row post-row', type: 'button', onclick: () => go({ p: post.id }) },
      h('div', { class: 'text' },
        h('div', { class: 'when' }, fmtDate(post.date)),
        h('div', { class: 'title' }, postHeading(post)),
        post.title && post.body && h('div', { class: 'info excerpt' }, post.body)))));
}

function postCard(post) {
  return h('article', { class: 'post' },
    post.title && h('h3', null, post.title),
    post.body && h('p', { class: 'body' }, post.body));
}

function renderPost(post) {
  const event = catalog.events.find(e => e.date === post.date);
  const video = post.video && catalog.videos[post.video] ? post.video : null;
  document.title = `${postHeading(post)} · ${catalog.title}`;
  shell({ month: monthKey(post.date) },
    pageHead(postHeading(post), fmtDate(post.date), video && playButton('영상 보기', [video])),
    // Without a title of its own, the heading is the text's first line.
    postCard({ body: post.title ? post.body : post.body.split('\n').slice(1).join('\n').trim() }),
    event && h('button', { class: 'btn btn-soft', type: 'button', onclick: () => go({ e: event.id }) },
      `이날 영상 ${event.videos.length}개 보기`));
}

// MARK: - A day or a collection

/// `opts`: month or nav for the index, showDates, posts, and the older day
/// to go on to.
function renderList(title, date, ids, opts) {
  document.title = `${plain(title)} · ${catalog.title}`;
  shell(opts,
    pageHead(plain(title), [date, `영상 ${ids.length}개`, fmtTotal(ids)].filter(Boolean).join(', '),
      playButton(ids.length > 1 ? '처음부터 모두 보기' : '영상 보기', ids, opts.older)),
    opts.posts && opts.posts.map(post => postCard(post)),
    h('div', { class: 'grid' }, ids.map((id, i) => {
      const v = catalog.videos[id];
      return h('button', { class: 'cell', type: 'button', onclick: () => player.play(ids, i, opts.older) },
        thumb(id, true),
        // The length ends the first line: the date's, or else the title's.
        h('div', { class: 'line' },
          opts.showDates ? h('div', { class: 'when' }, fmtDate(v.date)) : h('div', { class: 'title' }, plain(v.title)),
          h('div', { class: 'length' }, fmtLength(v.duration))),
        opts.showDates && h('div', { class: 'title' }, plain(v.title)));
    })),
    opts.older && olderDay(opts.older));
  foldLongPosts();
}

/// The way on from the end of a day, without going back to the first screen.
function olderDay(event) {
  return h('button', { class: 'older-day', type: 'button', onclick: () => go({ e: event.id }) },
    thumb(event.cover || event.videos[0], true),
    h('div', { class: 'text' },
      h('div', { class: 'when' }, '지난 행사, ' + fmtDate(event.date)),
      h('div', { class: 'title' }, plain(event.title))),
    h('span', { class: 'chevron', svg: CHEVRON_SVG }));
}

/// On a day's page the videos should not start far down: a long post shows
/// its first lines and opens on a tap.
function foldLongPosts() {
  for (const body of app.querySelectorAll('.post .body')) {
    body.classList.add('folded');
    if (body.scrollHeight <= body.clientHeight + 40) { body.classList.remove('folded'); continue; }
    const more = h('button', { class: 'more-btn', type: 'button', onclick: () => { body.classList.remove('folded'); more.remove(); } }, '더 읽기');
    body.after(more);
  }
}

/// The player's list of what comes next.
function videoRows(ids, onPick, current) {
  return h('div', { class: 'rows' }, ids.map((id, i) => {
    const v = catalog.videos[id];
    return h('button', { class: 'row' + (i === current ? ' current' : ''), type: 'button', onclick: () => onPick(i) },
      thumb(id),
      h('div', { class: 'text' },
        h('div', { class: 'title' }, plain(v.title)),
        h('div', { class: 'info' }, fmtLength(v.duration))));
  }));
}

// MARK: - Player
//
// One FocusPlayer for the whole visit. It is built inside the first tap, so
// that tap counts as permission to play; afterwards loadVideoById swaps
// videos on the same player and they keep playing with sound.

const player = (() => {
  const $ = (id) => document.getElementById(id);
  const el = $('player'), closeBtn = $('player-close'), pos = $('player-pos');
  const hint = $('player-hint'), cover = $('player-cover');
  const titleEl = $('player-title'), infoEl = $('player-info');
  const prevBtn = $('player-prev'), nextBtn = $('player-next'), queueEl = $('player-queue');
  const navEl = nextBtn.parentNode;

  let queue = [];
  let older = null;        // the day to offer when this one is over
  let index = 0;
  let controller = null;
  let ready = false;
  let pendingId = null;
  let hintTimer = null;
  const state = { open: false };

  closeBtn.addEventListener('click', () => close(true));
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));

  function play(ids, i, olderDay) {
    queue = ids.slice();
    older = olderDay || null;
    navEl.hidden = queue.length < 2;
    index = i;
    if (!state.open) {
      state.open = true;
      el.hidden = false;
      document.body.style.overflow = 'hidden';
      history.pushState({ app: true, player: true }, '', location.href);
    }
    show();
  }

  function close(fromButton) {
    // The button walks history back, so the phone's own back gesture and
    // the button end the same way: popstate → close().
    if (fromButton && history.state && history.state.player) { history.back(); return; }
    if (!state.open) return;
    state.open = false;
    el.hidden = true;
    document.body.style.overflow = '';
    clearHint();
    if (controller) controller.pause();
  }

  function step(delta) {
    const next = index + delta;
    if (next < 0 || next >= queue.length) return;
    index = next;
    show();
  }

  function show() {
    const id = queue[index];
    const v = catalog.videos[id] || { title: '', date: '', duration: 0 };
    cover.hidden = true;
    titleEl.textContent = plain(v.title);
    infoEl.textContent = [v.date && fmtDate(v.date), fmtLength(v.duration)].filter(Boolean).join(', ');
    pos.textContent = queue.length > 1 ? `${index + 1} / ${queue.length}` : '';
    prevBtn.disabled = index === 0;
    nextBtn.disabled = index >= queue.length - 1;
    queueEl.textContent = '';
    if (queue.length > 1) {
      queueEl.append(videoRows(queue, (i) => { index = i; show(); }, index));
      const current = queueEl.querySelector('.current');
      // Only the list moves: the title and the buttons above it stay in sight.
      if (current) queueEl.scrollTop = current.offsetTop;
    }
    if (v.embeddable === false) {
      if (controller) controller.stop();
      return showError(id, 'embedBlocked');
    }
    load(id);
  }

  function load(id) {
    armHint();
    if (!controller) {
      controller = FocusPlayer.create('yt', {
        videoId: id, autoplay: true, fit: 'host', endPolicy: 'stop', post: onEvent,
      });
      return;
    }
    if (ready && controller.load(id)) return;
    pendingId = id;
  }

  function onEvent(m) {
    if (m.event === 'ready') {
      ready = true;
      if (pendingId) { controller.load(pendingId); pendingId = null; }
      return;
    }
    if (!state.open) return;
    if (m.event === 'state') {
      if (m.state === FocusPlayer.STATE.PLAYING || m.state === FocusPlayer.STATE.BUFFERING) clearHint();
      // The player has already stopped (endPolicy 'stop'), so YouTube's
      // suggestion grid never shows; carry on or cover it.
      if (m.state === FocusPlayer.STATE.ENDED) ended();
    } else if (m.event === 'error') {
      showError(queue[index], m.kind);
    }
  }

  function ended() {
    if (index < queue.length - 1) { index++; show(); return; }
    clearHint();
    cover.textContent = '';
    fill(cover,
      h('p', null, '다 봤어요'),
      older && h('p', { class: 'cover-note' }, `지난 행사: ${plain(older.title)}`),
      h('div', { class: 'actions' },
        older && h('button', { class: 'btn btn-primary', type: 'button', onclick: () => {
          const day = older;
          afterBack = () => go({ e: day.id });
          close(true);
        } }, '지난 행사 보기'),
        h('button', { class: 'btn ' + (older ? 'btn-soft' : 'btn-primary'), type: 'button', onclick: () => { index = 0; show(); } }, '다시 보기'),
        h('button', { class: 'btn btn-soft', type: 'button', onclick: () => close(true) }, '목록으로')));
    cover.hidden = false;
  }

  function showError(id, kind) {
    clearHint();
    const message = kind === 'embedBlocked' ? '이 영상은 여기서 재생할 수 없어요.'
      : kind === 'removed' ? '이 영상은 지워졌거나 볼 수 없어요.'
      : '영상을 불러오지 못했어요.';
    cover.textContent = '';
    fill(cover,
      h('p', null, message),
      h('div', { class: 'actions' },
        kind !== 'removed' && h('a', {
          class: 'btn btn-primary', target: '_blank', rel: 'noopener',
          href: 'https://www.youtube.com/watch?v=' + encodeURIComponent(id),
        }, 'YouTube에서 보기'),
        index < queue.length - 1 && h('button', { class: 'btn btn-soft', type: 'button', onclick: () => step(1) }, '다음 영상')));
    cover.hidden = false;
  }

  /// iOS may refuse to start sound without a tap inside the video itself.
  /// If nothing plays after a moment, say where to tap.
  function armHint() {
    clearHint();
    hintTimer = setTimeout(() => { if (state.open && cover.hidden) hint.hidden = false; }, 3500);
  }
  function clearHint() {
    if (hintTimer) { clearTimeout(hintTimer); hintTimer = null; }
    hint.hidden = true;
  }

  return {
    play, close,
    get open() { return state.open; },
  };
})();

// MARK: - Help

function openHelp() {
  const guide = catalog.guide || {};
  const close = closeSheet;
  const inviteURL = location.origin + location.pathname + location.hash;

  const install = standalone
    ? [h('p', null, '이미 홈 화면에 있어요 👍')]
    : isApple
      ? [h('ol', null,
          h('li', null, 'Safari 화면의 공유 버튼(네모에 위쪽 화살표)을 누르세요. 아이폰은 아래쪽, 아이패드는 위쪽에 있어요.'),
          h('li', null, "목록을 내려서 '홈 화면에 추가'를 누르세요."),
          h('li', null, "오른쪽 위 '추가'를 누르면 홈 화면에 아이콘이 생겨요."))]
      : isMobile
        ? [h('ol', null,
            h('li', null, '크롬 오른쪽 위 ⋮ 버튼을 누르세요.'),
            h('li', null, "'홈 화면에 추가' 또는 '앱 설치'를 누르세요."))]
        : [h('p', null, '휴대폰이나 아이패드에서 이 링크를 열면, 앱처럼 홈 화면에 아이콘을 둘 수 있어요. 아래 버튼으로 링크를 보내 보세요.')];

  const share = async () => {
    try {
      if (navigator.share) await navigator.share({ title: catalog.title, url: inviteURL });
      else { await navigator.clipboard.writeText(inviteURL); shareBtn.textContent = '링크를 복사했어요'; }
    } catch (e) {}
  };
  const shareBtn = h('button', { class: 'btn btn-soft btn-block', type: 'button', onclick: share }, '가족에게 이 링크 보내기');

  const panel = h('div', { class: 'panel', role: 'dialog', 'aria-label': '도움말' },
      h('h2', null, '도움말'),
      guide.welcome && h('p', null, guide.welcome),
      (guide.help || []).length > 0 && h('ol', null, guide.help.map(t => h('li', null, t))),
      h('h2', null, '홈 화면에 추가하기'),
      install,
      h('h2', null, '사진 앨범'),
      h('ol', null,
        albumStore && h('li', null, "'+ 앨범 추가'로 아이폰 공유 앨범 링크를 넣으면 가족 모두가 볼 수 있어요."),
        h('li', null, "공유 앨범에 초대를 받았다면 아이폰 '사진' 앱 → 앨범 → '공유 앨범'에서도 볼 수 있어요. 앨범 주인이 허락하면 사진을 직접 올릴 수도 있어요.")),
      h('div', { class: 'actions' },
        shareBtn,
        h('button', { class: 'btn btn-primary btn-block', type: 'button', onclick: close }, '닫기')));
  openSheet(panel);
}

boot();
