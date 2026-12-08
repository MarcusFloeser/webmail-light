import {
  h, clear, icon, iconButton, toast, modal, confirmDialog, promptDialog, shortDate, fullDate,
  fileSize, formatAddress, avatar, debounce, esc,
} from './ui.js';
import { get, post, patch, del } from './api.js';
import { state, findFolder, folderLabel, loadAccounts, SPECIAL_ICONS, applyFolderCounts, isContact, imagesFromContacts, notify as notifyState, isFavorite, favoriteFolders, toggleFavorite, moveFavorite } from './state.js';
import * as compose from './compose.js';
import * as contactsView from './contacts.js';
import { printMessages, printOptionsDialog } from './print.js';
import { mailBackground } from './appearance.js';
import { parseMailto } from './mailto.js';
import { translateInfo, translateContent, defaultTarget, rememberTarget, languageName } from './translate.js';

const PAGE = 50;

let root = null;
let els = {};
const cur = {
  folderId: null,
  threadId: null,
  threads: [],
  hasMore: false,
  canLoadOlder: false,
  q: '',
  filter: 'all',
  selected: new Set(),
  anchor: null,      // Ausgangspunkt für Shift-Auswahl
  autoBusy: false,   // gerade automatisch weitere Nachrichten laden
  olderDone: null,   // Ordner, in dem der Server keine älteren Nachrichten mehr hat
  thread: null,
  loading: false,
};
const bodyCache = new Map();
const expanded = new Set();
let keyHandler = null;

// ====================================================================== Mount / Render

export function unmount() {
  if (keyHandler) document.removeEventListener('keydown', keyHandler);
  keyHandler = null;
  root = null;
  cur.folderId = null;
  cur.threadId = null;
}

export async function render(main, route) {
  if (!state.accounts.length) {
    clear(main, h('div', { class: 'empty-state' },
      icon('mail', 48),
      h('h2', {}, 'Willkommen!'),
      h('p', {}, 'Füge dein erstes E-Mail-Konto hinzu, um loszulegen.'),
      h('a', { class: 'btn btn-primary', href: '#/settings/accounts/new' }, 'E-Mail-Konto hinzufügen')));
    root = null;
    return;
  }
  if (!root || !main.contains(root)) mountLayout(main);

  const folderId = Number(route.folderId);
  const threadId = route.threadId ? Number(route.threadId) : null;
  const found = findFolder(folderId);
  if (!found) {
    clear(els.list, h('div', { class: 'empty-list' }, 'Ordner nicht gefunden.'));
    return;
  }
  localStorage.setItem('wm.lastFolder', String(folderId));

  if (cur.folderId !== folderId) {
    cur.folderId = folderId;
    cur.selected.clear();
    cur.anchor = null;
    cur.q = '';
    els.search.value = '';
    cur.filter = 'all';
    renderListHead();
    await loadThreads(false);
  }
  if (threadId !== cur.threadId) {
    cur.threadId = threadId;
    root.classList.toggle('reading', !!threadId);
    highlightActive();
    if (threadId) await openThread(threadId);
    else renderReaderEmpty();
  }
}

function mountLayout(main) {
  els = {};
  els.title = h('h1', { class: 'list-title' });
  els.count = h('span', { class: 'list-count' });
  els.search = h('input', {
    type: 'search', placeholder: 'Suchen…', class: 'search-input', 'aria-label': 'Nachrichten durchsuchen',
    onInput: debounce(() => { cur.q = els.search.value.trim(); loadThreads(false); }, 300),
  });
  els.filters = h('div', { class: 'seg', role: 'tablist' });
  els.bulk = h('div', { class: 'bulk-bar', hidden: true });
  els.list = h('ul', { class: 'thread-list', role: 'listbox', 'aria-label': 'Konversationen' });
  els.foot = h('div', { class: 'list-foot' });
  els.reader = h('div', { class: 'reader', tabindex: '-1' });

  const listPane = h('section', { class: 'list-pane' },
    h('header', { class: 'list-head' },
      h('div', { class: 'list-head-row' },
        h('div', { class: 'list-title-wrap' }, els.title, els.count),
        h('div', { class: 'list-head-actions' },
          iconButton('refresh', 'Aktualisieren', () => {
            post(`/folders/${cur.folderId}/sync`).catch((e) => toast(e.message, 'error'));
            loadThreads(true);
          }),
          iconButton('more', 'Ordner-Aktionen', (e) => {
            const f = findFolder(cur.folderId);
            if (f) folderMenu(f.folder, f.account, e);
          }))),
      h('div', { class: 'search-wrap' }, icon('search', 16), els.search),
      els.filters),
    els.bulk,
    els.scroll = h('div', { class: 'list-scroll', onScroll: () => autoLoadCheck() }, els.list, els.foot));

  root = h('div', { class: 'mail-view' }, listPane, h('section', { class: 'reader-pane' }, els.reader));
  clear(main, root);

  keyHandler = onKey;
  document.addEventListener('keydown', keyHandler);
}

function renderListHead() {
  const found = findFolder(cur.folderId);
  if (!found) return;
  els.title.textContent = folderLabel(found.folder);
  els.title.title = `${found.account.name} – ${found.folder.path}`;
  els.count.textContent = found.folder.unseen ? `${found.folder.unseen} ungelesen` : '';
  const mk = (key, label) => h('button', {
    type: 'button', role: 'tab', 'aria-selected': String(cur.filter === key), class: cur.filter === key ? 'on' : '',
    onClick: () => { cur.filter = key; renderListHead(); loadThreads(false); },
  }, label);
  clear(els.filters, mk('all', 'Alle'), mk('unread', 'Ungelesen'), mk('flagged', 'Markiert'));
}

// ====================================================================== Thread-Liste

let listSeq = 0; // nur die jüngste Anfrage darf die Liste setzen (ältere Antworten können später eintreffen)

async function loadThreads(keep) {
  const folderId = cur.folderId;
  const seq = ++listSeq;
  const limit = keep ? Math.max(PAGE, cur.threads.length) : PAGE;
  if (!keep) {
    clear(els.list, h('li', { class: 'list-loading' }, h('span', { class: 'spinner' })));
  }
  try {
    const r = await get(`/folders/${folderId}/threads`, {
      limit, offset: 0, q: cur.q, unread: cur.filter === 'unread' ? 1 : '', flagged: cur.filter === 'flagged' ? 1 : '',
    });
    if (folderId !== cur.folderId || seq !== listSeq) return;
    const fc = findFolder(folderId);
    if (fc) lastCounts = { folderId, total: fc.folder.total, unseen: fc.folder.unseen };
    cur.threads = r.threads;
    cur.hasMore = r.hasMore;
    cur.canLoadOlder = r.canLoadOlder;
    // Auswahl bereinigen
    const valid = new Set(r.threads.map((t) => t.threadId));
    for (const id of [...cur.selected]) if (!valid.has(id)) cur.selected.delete(id);
    renderThreads();
  } catch (err) {
    if (seq !== listSeq) return;
    if (keep && cur.threads.length) { console.warn('Liste aktualisieren:', err.message); return; }
    clear(els.list, h('li', { class: 'empty-list' }, err.message));
  }
}

async function loadMore() {
  const folderId = cur.folderId;
  const seq = listSeq;
  const r = await get(`/folders/${cur.folderId}/threads`, {
    limit: PAGE, offset: cur.threads.length, q: cur.q,
    unread: cur.filter === 'unread' ? 1 : '', flagged: cur.filter === 'flagged' ? 1 : '',
  });
  if (folderId !== cur.folderId || seq !== listSeq) return;
  const known = new Set(cur.threads.map((t) => t.threadId));
  cur.threads.push(...r.threads.filter((t) => !known.has(t.threadId)));
  cur.hasMore = r.hasMore;
  renderThreads();
}

function renderThreads() {
  const found = findFolder(cur.folderId);
  if (found) els.count.textContent = found.folder.unseen ? `${found.folder.unseen} ungelesen` : '';
  if (!cur.threads.length) {
    const syncing = found && !found.folder.lastSync;
    clear(els.list, h('li', { class: 'empty-list' },
      syncing ? [h('span', { class: 'spinner' }), ' Ordner wird synchronisiert…']
        : cur.q ? 'Keine Treffer.' : 'Keine Nachrichten in diesem Ordner.'));
  } else {
    clear(els.list, cur.threads.map(threadItem));
  }
  const btns = [];
  if (cur.hasMore) btns.push(h('button', { class: 'btn btn-small more-btn', dataset: { auto: 'more' }, onClick: () => runLoad('more') }, 'Weitere anzeigen'));
  else if (cur.canLoadOlder && !cur.q && cur.filter === 'all') {
    btns.push(h('button', { class: 'btn btn-small more-btn', dataset: { auto: cur.olderDone === cur.folderId ? '' : 'older' }, onClick: () => runLoad('older', true) },
      'Ältere Nachrichten vom Server laden'));
  }
  clear(els.foot, btns);
  renderBulk();
  requestAnimationFrame(() => autoLoadCheck());
}

/** Weitere Nachrichten holen: 'more' = nächste Seite aus der Datenbank, 'older' = ältere vom IMAP-Server */
async function runLoad(kind, manual = false) {
  if (cur.autoBusy) return;
  cur.autoBusy = true;
  const folderId = cur.folderId;
  const btn = els.foot.querySelector('.more-btn');
  if (btn) {
    btn.disabled = true;
    btn.replaceChildren(h('span', { class: 'spinner spinner-small' }), kind === 'older' ? ' Lade ältere Nachrichten vom Server…' : ' Lade weitere…');
  }
  try {
    if (kind === 'more') await loadMore();
    else {
      const r = await post(`/folders/${folderId}/load-older`);
      if (!r.loaded) {
        cur.olderDone = folderId;
        if (manual) toast('Keine älteren Nachrichten vorhanden');
      }
      if (folderId === cur.folderId) await loadThreads(true);
    }
  } catch (err) {
    toast(err.message, 'error');
    // nicht in einer Schleife wiederholen: automatisch erst nach einer Pause wieder versuchen
    cur.autoErrorAt = Date.now();
    if (kind === 'older') cur.olderDone = folderId;
    if (folderId === cur.folderId) renderThreads();
  } finally {
    cur.autoBusy = false;
  }
  if (folderId === cur.folderId) requestAnimationFrame(() => autoLoadCheck());
}

/** Beim Scrollen ans Listenende automatisch nachladen */
function autoLoadCheck() {
  const sc = els.scroll;
  if (!sc || cur.autoBusy || !sc.isConnected) return;
  if (cur.autoErrorAt && Date.now() - cur.autoErrorAt < 30000) return;
  const btn = els.foot && els.foot.querySelector('.more-btn:not([disabled])');
  if (!btn || !btn.dataset.auto) return;
  if (sc.scrollTop + sc.clientHeight < sc.scrollHeight - 300) return;
  runLoad(btn.dataset.auto);
}

function threadItem(t) {
  const who = t.participants.join(', ');
  const checked = cur.selected.has(t.threadId);
  const cb = h('input', {
    type: 'checkbox', class: 'sel', 'aria-label': 'Auswählen', checked,
    onClick: (e) => {
      e.stopPropagation();
      if (e.shiftKey && cur.anchor != null && selectRange(t.threadId, e.currentTarget.checked)) return;
      setSelected(t.threadId, e.currentTarget.checked);
      cur.anchor = t.threadId;
      renderBulk();
    },
  });
  const star = h('button', {
    class: `star ${t.flagged ? 'on' : ''}`, type: 'button', title: t.flagged ? 'Markierung entfernen' : 'Markieren',
    onClick: async (e) => {
      e.stopPropagation();
      t.flagged = !t.flagged;
      star.classList.toggle('on', t.flagged);
      await action(t.messageIds, t.flagged ? 'flag' : 'unflag', null, { keepList: true });
    },
  }, icon('star', 16));
  const li = h('li', {
    class: `thread ${t.unread ? 'unread' : ''} ${checked ? 'selected' : ''} ${cur.threadId === t.threadId ? 'active' : ''}`,
    role: 'option', 'aria-selected': String(cur.threadId === t.threadId),
    draggable: 'true', tabindex: '-1',
    dataset: { threadId: t.threadId },
    onMousedown: (e) => { if (e.shiftKey) e.preventDefault(); }, // keine Textmarkierung bei Shift-Klick
    onClick: (e) => {
      if (e.shiftKey) {
        // Auswahl vom letzten angeklickten (bzw. geöffneten) Eintrag bis hierher erweitern
        const from = cur.anchor != null ? cur.anchor : cur.threadId;
        if (from != null && selectRange(t.threadId, true, from)) return;
      }
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        setSelected(t.threadId, !cur.selected.has(t.threadId));
        cur.anchor = t.threadId;
        renderBulk();
        return;
      }
      cur.anchor = t.threadId;
      location.hash = `#/mail/${cur.folderId}/${t.threadId}`;
    },
    onDragstart: (e) => {
      const ids = cur.selected.has(t.threadId) && cur.selected.size > 1
        ? cur.threads.filter((x) => cur.selected.has(x.threadId)).flatMap((x) => x.messageIds)
        : t.messageIds;
      e.dataTransfer.setData('application/x-wm-ids', JSON.stringify(ids));
      e.dataTransfer.effectAllowed = 'copyMove';
    },
  },
  h('div', { class: 'thread-left' }, avatar(t.fromName, t.fromAddr, 34), cb),
  h('div', { class: 'thread-main' },
    h('div', { class: 'thread-row1' },
      h('span', { class: 'thread-who' }, who || t.fromName || t.fromAddr || '(unbekannt)'),
      t.count > 1 ? h('span', { class: 'thread-count' }, t.count) : null,
      h('span', { class: 'thread-date', title: fullDate(t.date) }, shortDate(t.date))),
    h('div', { class: 'thread-row2' },
      t.answered ? h('span', { class: 'ans', title: 'Beantwortet' }, icon('reply', 13)) : null,
      h('span', { class: 'thread-subject' }, t.subject || '(kein Betreff)'),
      t.hasAttachments ? h('span', { class: 'clip', title: 'Anhang' }, icon('clip', 14)) : null,
      star),
    t.preview ? h('div', { class: 'thread-preview' }, t.preview) : null));
  return li;
}

function setSelected(threadId, on) {
  if (on) cur.selected.add(threadId); else cur.selected.delete(threadId);
  const li = els.list && els.list.querySelector(`.thread[data-thread-id="${threadId}"]`);
  if (li) {
    li.classList.toggle('selected', on);
    const cb = li.querySelector('input.sel');
    if (cb) cb.checked = on;
  }
}

/** Alle Einträge zwischen Anker und threadId (ein)schliessen bzw. abwählen. → false, wenn kein Bereich möglich */
function selectRange(threadId, on, from = cur.anchor) {
  const a = cur.threads.findIndex((x) => x.threadId === from);
  const b = cur.threads.findIndex((x) => x.threadId === threadId);
  if (a < 0 || b < 0) return false;
  // Der geöffnete Ausgangseintrag gehört beim ersten Shift-Klick mit zur Auswahl
  for (let i = Math.min(a, b); i <= Math.max(a, b); i++) setSelected(cur.threads[i].threadId, on);
  renderBulk();
  return true;
}

function highlightActive() {
  if (!els.list) return;
  for (const li of els.list.querySelectorAll('.thread')) {
    const on = Number(li.dataset.threadId) === cur.threadId;
    li.classList.toggle('active', on);
    li.setAttribute('aria-selected', String(on));
  }
}

function renderBulk() {
  const n = cur.selected.size;
  els.bulk.hidden = n === 0;
  if (!n) return;
  const ids = () => cur.threads.filter((t) => cur.selected.has(t.threadId)).flatMap((t) => t.messageIds);
  const done = () => { cur.selected.clear(); };
  clear(els.bulk,
    h('span', { class: 'bulk-n' }, `${n} ausgewählt`),
    iconButton('mailOpen', 'Als gelesen markieren', async () => { await action(ids(), 'seen'); done(); }),
    iconButton('mail', 'Als ungelesen markieren', async () => { await action(ids(), 'unseen'); done(); }),
    iconButton('star', 'Markieren', async () => { await action(ids(), 'flag'); done(); }),
    iconButton('archive', 'Archivieren', async () => { await action(ids(), 'archive'); done(); }),
    iconButton('move', 'Verschieben', () => moveDialog(ids(), done)),
    iconButton('copy', 'Kopieren', () => moveDialog(ids(), done, 'copy')),
    iconButton('print', n > 1 ? `${n} ausgewählte Konversationen drucken` : 'Drucken', () => printSelection()),
    iconButton('trash', 'Löschen', async () => { await action(ids(), 'delete'); done(); }),
    h('button', { class: 'link-btn', type: 'button', onClick: () => { cur.selected.clear(); renderThreads(); } }, 'Aufheben'));
}

// ====================================================================== Aktionen

async function action(ids, act, target, opts = {}) {
  if (!ids.length) return;
  const removing = ['delete', 'archive', 'move', 'spam', 'notspam'].includes(act);
  let nextHash = null;
  if (removing && !opts.keepList) {
    // Optimistisch aus der Liste nehmen und nächsten Thread öffnen
    const idSet = new Set(ids.map(Number));
    const idx = cur.threads.findIndex((t) => t.threadId === cur.threadId);
    const removed = cur.threads.filter((t) => t.messageIds.every((m) => idSet.has(Number(m))));
    if (cur.threadId && removed.some((t) => t.threadId === cur.threadId)) {
      const rest = cur.threads.filter((t) => !removed.includes(t));
      const next = rest[Math.min(idx, rest.length - 1)];
      nextHash = next && window.matchMedia('(min-width: 900px)').matches ? `#/mail/${cur.folderId}/${next.threadId}` : `#/mail/${cur.folderId}`;
    }
    cur.threads = cur.threads.filter((t) => !removed.includes(t));
    renderThreads();
  }
  try {
    const res = await post('/messages/actions', { ids, action: act, target });
    applyFolderCounts(res.folders);
    if (act === 'delete') toast('Gelöscht');
    else if (act === 'archive') toast('Archiviert');
    else if (act === 'move') toast('Verschoben');
    else if (act === 'copy') toast(ids.length === 1 ? 'Kopiert' : `${ids.length} Nachrichten kopiert`);
    else if (act === 'spam') toast('Als Spam markiert');
  } catch (err) {
    toast(err.message, 'error');
    loadThreads(true);
    return;
  }
  if (nextHash) location.hash = nextHash;
  if (!removing) {
    // Flags lokal spiegeln
    for (const t of cur.threads) {
      if (!t.messageIds.some((m) => ids.includes(m))) continue;
      if (act === 'seen') t.unread = false;
      if (act === 'unseen') t.unread = true;
      if (act === 'flag') t.flagged = true;
      if (act === 'unflag') t.flagged = false;
    }
    if (!opts.keepList) renderThreads();
    if (cur.thread) {
      for (const m of cur.thread.messages) {
        if (!ids.includes(m.id)) continue;
        const set = new Set(m.flags);
        if (act === 'seen') set.add('\\Seen');
        if (act === 'unseen') set.delete('\\Seen');
        if (act === 'flag') set.add('\\Flagged');
        if (act === 'unflag') set.delete('\\Flagged');
        m.flags = [...set];
      }
    }
  }
}

function currentThreadIdsInFolder() {
  const t = cur.threads.find((x) => x.threadId === cur.threadId);
  if (t) return t.messageIds;
  return cur.thread ? cur.thread.messages.filter((m) => m.folderId === cur.folderId).map((m) => m.id) : [];
}

const SPECIAL_ORDER = ['\\Inbox', '\\Drafts', '\\Sent', '\\Archive', '\\Junk', '\\Trash', '\\Flagged', '\\Important', '\\All'];

/** Ordner sortiert für Auswahllisten: Standardordner zuerst, dann alphabetisch nach Pfad (Unterordner unter dem Hauptordner). */
export function sortedFolders(folders) {
  const segs = (f) => {
    // Pfad in Teile zerlegen (Trennzeichen aus parentPath ableiten), Standardordner mit deutschem Namen
    const parts = [];
    let x = f;
    const byPath = new Map(folders.map((y) => [y.path, y]));
    while (x) {
      parts.unshift(folderLabel(x));
      x = x.parentPath ? byPath.get(x.parentPath) : null;
    }
    return parts;
  };
  const coll = new Intl.Collator('de', { sensitivity: 'base', numeric: true });
  return folders.map((f) => {
    const parts = segs(f);
    const special = SPECIAL_ORDER.indexOf(f.specialUse);
    return { f, parts, rank: special >= 0 && parts.length === 1 ? special : SPECIAL_ORDER.length };
  }).sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const n = Math.min(a.parts.length, b.parts.length);
    for (let i = 0; i < n; i++) {
      const c = coll.compare(a.parts[i], b.parts[i]);
      if (c) return c;
    }
    return a.parts.length - b.parts.length;
  });
}

export function moveDialog(ids, after, mode = 'move') {
  const list = h('div', { class: 'move-list' });
  const search = h('input', { type: 'search', class: 'move-search', placeholder: 'Ordner suchen …', 'aria-label': 'Ordner suchen' });
  let m;
  const render = () => {
    const q = search.value.trim().toLowerCase();
    clear(list);
    let shown = 0;
    for (const a of state.accounts) {
      const items = sortedFolders(a.folders.filter((x) => x.selectable))
        .filter(({ f, parts }) => f.id !== cur.folderId && (!q || parts.join(' / ').toLowerCase().includes(q)));
      if (!items.length) continue;
      if (state.accounts.length > 1) list.appendChild(h('div', { class: 'move-acc' }, h('span', { class: 'acc-dot', style: { background: a.color } }), a.name));
      for (const { f, parts } of items) {
        shown++;
        list.appendChild(h('button', {
          type: 'button', class: 'move-item', title: parts.join(' / '),
          style: q ? {} : { paddingLeft: `${12 + (parts.length - 1) * 18}px` },
          onClick: async () => { m.close(); await action(ids, mode, f.id); if (after) after(); },
        }, icon(SPECIAL_ICONS[f.specialUse] || 'folder', 16),
        h('span', {}, q ? parts.join(' / ') : parts[parts.length - 1])));
      }
    }
    if (!shown) list.appendChild(h('p', { class: 'muted pad' }, 'Kein passender Ordner.'));
  };
  search.addEventListener('input', render);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const first = list.querySelector('.move-item'); if (first) first.click(); }
  });
  render();
  m = modal({ title: mode === 'copy' ? 'Kopieren nach…' : 'Verschieben nach…', body: h('div', { class: 'move-dialog' }, search, list) });
  setTimeout(() => search.focus(), 50);
}

export function makeDropTarget(el, folder) {
  el.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('application/x-wm-ids')) return;
    e.preventDefault();
    // Strg (Windows/Linux) bzw. Option/Alt (Mac) gedrückt → kopieren statt verschieben
    const copy = e.ctrlKey || e.altKey;
    e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
    el.classList.add('drop');
    el.classList.toggle('drop-copy', copy);
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop', 'drop-copy'));
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    el.classList.remove('drop', 'drop-copy');
    let ids;
    try { ids = JSON.parse(e.dataTransfer.getData('application/x-wm-ids')); } catch { return; }
    if (folder.id === cur.folderId) return;
    const copy = e.ctrlKey || e.altKey || e.dataTransfer.dropEffect === 'copy';
    cur.selected.clear();
    await action(ids, copy ? 'copy' : 'move', folder.id);
  });
}

// ====================================================================== Ordner-Menü

export function popupMenu(e, items) {
  document.querySelectorAll('.popup-menu').forEach((x) => x.remove());
  const menu = h('div', { class: 'popup-menu', role: 'menu' }, items.filter(Boolean).map((it) => h('button', {
    type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '',
    onClick: () => { menu.remove(); it.onClick(); },
  }, it.label)));
  document.body.appendChild(menu);
  const rect = e.currentTarget && e.currentTarget.getBoundingClientRect ? e.currentTarget.getBoundingClientRect() : null;
  let x = e.clientX || (rect ? rect.left : 0);
  let y = e.clientY || (rect ? rect.bottom : 0);
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  x = Math.min(x, window.innerWidth - mw - 8);
  y = Math.min(y, window.innerHeight - mh - 8);
  menu.style.left = `${Math.max(8, x)}px`;
  menu.style.top = `${Math.max(8, y)}px`;
  const close = (ev) => {
    if (ev.type === 'keydown' ? ev.key === 'Escape' : !menu.contains(ev.target)) {
      menu.remove();
      document.removeEventListener('mousedown', close, true);
      document.removeEventListener('keydown', close, true);
    }
  };
  setTimeout(() => {
    document.addEventListener('mousedown', close, true);
    document.addEventListener('keydown', close, true);
  }, 0);
}

export function folderMenu(folder, account, e, { inFavorites = false } = {}) {
  const fav = isFavorite(folder);
  const favs = favoriteFolders();
  const pos = favs.findIndex((x) => x.folder.id === folder.id);
  const favErr = (err) => toast(`Favoriten konnten nicht gespeichert werden: ${err.message}`, 'error');
  popupMenu(e, [
    folder.selectable !== false ? {
      label: fav ? 'Aus Favoriten entfernen' : 'Als Favorit oben anpinnen',
      onClick: () => toggleFavorite(folder, account).then(() => toast(fav ? 'Aus Favoriten entfernt' : `„${folderLabel(folder)}“ oben angepinnt`)).catch(favErr),
    } : null,
    inFavorites && pos > 0 ? { label: 'In Favoriten nach oben', onClick: () => moveFavorite(folder, -1).catch(favErr) } : null,
    inFavorites && pos >= 0 && pos < favs.length - 1 ? { label: 'In Favoriten nach unten', onClick: () => moveFavorite(folder, 1).catch(favErr) } : null,
    { label: 'Alle als gelesen markieren', onClick: async () => { try { const rr = await post(`/folders/${folder.id}/read-all`); applyFolderCounts(rr.folders); if (folder.id === cur.folderId) loadThreads(true); } catch (err) { toast(err.message, 'error'); } } },
    { label: 'Jetzt synchronisieren', onClick: () => post(`/folders/${folder.id}/sync`).then(() => toast('Synchronisierung gestartet')).catch((err) => toast(err.message, 'error')) },
    { label: 'Unterordner anlegen…', onClick: () => createFolderDialog(account, folder) },
    !folder.specialUse ? { label: 'Umbenennen…', onClick: async () => {
      const name = await promptDialog('Ordner umbenennen', 'Neuer Name', folder.name);
      if (!name) return;
      try { await patch(`/folders/${folder.id}`, { name }); toast('Ordner wird umbenannt…'); } catch (err) { toast(err.message, 'error'); }
    } } : null,
    ['\\Trash', '\\Junk'].includes(folder.specialUse) ? { label: 'Ordner leeren…', danger: true, onClick: async () => {
      if (!(await confirmDialog('Ordner leeren', `Alle Nachrichten in „${folderLabel(folder)}“ endgültig löschen?`, { confirmLabel: 'Endgültig löschen' }))) return;
      try { await post(`/folders/${folder.id}/empty`); if (folder.id === cur.folderId) loadThreads(false); toast('Ordner geleert'); } catch (err) { toast(err.message, 'error'); }
    } } : null,
    !folder.specialUse ? { label: 'Ordner löschen…', danger: true, onClick: async () => {
      if (!(await confirmDialog('Ordner löschen', `Ordner „${folder.name}“ samt Inhalt auf dem Server löschen?`, { confirmLabel: 'Löschen' }))) return;
      try { await del(`/folders/${folder.id}`); toast('Ordner wird gelöscht…'); } catch (err) { toast(err.message, 'error'); }
    } } : null,
  ]);
}

function expandFolder(key) {
  try {
    const set = new Set(JSON.parse(localStorage.getItem('wm.expandedFolders') || '[]'));
    set.add(key);
    localStorage.setItem('wm.expandedFolders', JSON.stringify([...set]));
  } catch { /* egal */ }
}

export async function createFolderDialog(account, parent) {
  const name = await promptDialog(parent ? `Unterordner in „${folderLabel(parent)}“` : `Neuer Ordner in ${account.name}`, 'Ordnername');
  if (!name) return;
  try {
    const r = await post(`/accounts/${account.id}/folders`, { name, parentId: parent ? parent.id : undefined });
    // Übergeordneten Ordner aufklappen, damit der neue Unterordner sichtbar ist
    if (parent) expandFolder(`${account.id}:${parent.path}`);
    await loadAccounts();
    toast(parent ? `Unterordner „${name}“ in „${folderLabel(parent)}“ angelegt` : `Ordner „${name}“ angelegt`, 'success');
    if (r && r.id) location.hash = `#/mail/${r.id}`;
  } catch (err) { toast(err.message, 'error'); }
}

// ====================================================================== Leser

function renderReaderEmpty() {
  cur.thread = null;
  clear(els.reader, h('div', { class: 'reader-empty' }, icon('mail', 40), h('p', {}, 'Wähle eine Konversation aus')));
}

async function openThread(threadId, { soft = false } = {}) {
  if (!soft) clear(els.reader, h('div', { class: 'reader-loading' }, h('span', { class: 'spinner' })));
  let t;
  try {
    t = await get(`/threads/${threadId}`, { folder: cur.folderId });
  } catch (err) {
    clear(els.reader, h('div', { class: 'reader-empty' }, err.message));
    return;
  }
  if (threadId !== cur.threadId) return;
  if (!t.messages.length) {
    renderReaderEmpty();
    return;
  }
  const prevIds = cur.thread && cur.thread.threadId === threadId ? cur.thread.messages.map((m) => m.id).join(',') : null;
  cur.thread = t;
  if (soft && prevIds === t.messages.map((m) => m.id).join(',')) return; // nichts Neues
  if (!soft || !prevIds) {
    expanded.clear();
    const last = t.messages[t.messages.length - 1];
    expanded.add(last.id);
    for (const m of t.messages) if (!m.flags.includes('\\Seen')) expanded.add(m.id);
  } else {
    for (const m of t.messages) if (!prevIds.split(',').includes(String(m.id))) expanded.add(m.id);
  }
  // Konversation ist geöffnet → alle ihre Nachrichten in diesem Ordner als gelesen markieren
  // (auch Kopien, die die Ansicht als Duplikat ausblendet, und Mails mit zwischengespeichertem Inhalt)
  const lt = cur.threads.find((x) => x.threadId === threadId);
  const unseenShown = t.messages.filter((m) => !m.flags.includes('\\Seen')).map((m) => m.id);
  if ((lt && lt.unread) || unseenShown.length) {
    const ids = [...new Set([...(lt ? lt.messageIds : []), ...unseenShown].map(Number))];
    if (lt) {
      lt.unread = false;
      const li = els.list.querySelector(`[data-thread-id="${threadId}"]`);
      if (li) li.classList.remove('unread');
    }
    for (const m of t.messages) if (!m.flags.includes('\\Seen')) m.flags = [...m.flags, '\\Seen'];
    post('/messages/actions', { ids, action: 'seen' })
      .then((r) => applyFolderCounts(r.folders))
      .catch(() => {});
  }
  renderThread();
}

function renderThread() {
  const t = cur.thread;
  const found = findFolder(cur.folderId);
  const special = found ? found.folder.specialUse : null;
  const anyUnread = t.messages.some((m) => !m.flags.includes('\\Seen'));
  const flagged = t.messages.some((m) => m.flags.includes('\\Flagged'));
  const last = [...t.messages].reverse().find((m) => !m.duplicate && m.folderSpecial !== '\\Sent' && m.folderSpecial !== '\\Drafts') || t.messages[t.messages.length - 1];

  const toolbar = h('div', { class: 'reader-toolbar' },
    iconButton('back', 'Zurück', () => { location.hash = `#/mail/${cur.folderId}`; }, { class: 'only-mobile' }),
    iconButton('reply', 'Antworten (r)', () => replyTo(last, 'reply')),
    iconButton('replyAll', 'Allen antworten (a)', () => replyTo(last, 'replyAll')),
    iconButton('forward', 'Weiterleiten (f)', () => replyTo(last, 'forward')),
    h('span', { class: 'sep' }),
    special !== '\\Archive' ? iconButton('archive', 'Archivieren (e)', () => action(currentThreadIdsInFolder(), 'archive')) : null,
    iconButton('trash', special === '\\Trash' ? 'Endgültig löschen' : 'Löschen (#)', () => deleteCurrent()),
    iconButton('move', 'Verschieben (v)', () => moveDialog(currentThreadIdsInFolder())),
    iconButton('copy', 'Kopieren (Shift+V)', () => moveDialog(currentThreadIdsInFolder(), null, 'copy')),
    iconButton(anyUnread ? 'mailOpen' : 'mail', anyUnread ? 'Als gelesen markieren' : 'Als ungelesen markieren (u)',
      () => action(currentThreadIdsInFolder(), anyUnread ? 'seen' : 'unseen').then(() => renderThread())),
    h('button', {
      class: `icon-btn star ${flagged ? 'on' : ''}`, type: 'button', title: flagged ? 'Markierung entfernen' : 'Markieren (s)',
      onClick: () => action(currentThreadIdsInFolder(), flagged ? 'unflag' : 'flag').then(() => renderThread()),
    }, icon('star')),
    iconButton('print', t.messages.length > 1 ? `Konversation drucken (${t.messages.length} Nachrichten)` : 'Drucken', () => printCurrentThread()),
    iconButton('more', 'Weitere Aktionen', (e) => popupMenu(e, [
      special === '\\Junk'
        ? { label: 'Kein Spam', onClick: () => action(currentThreadIdsInFolder(), 'notspam') }
        : { label: 'Als Spam markieren', onClick: () => action(currentThreadIdsInFolder(), 'spam') },
      { label: 'Quelltext anzeigen', onClick: () => window.open(`/api/messages/${last.id}/source`, '_blank', 'noopener') },
      { label: 'Als .eml herunterladen', onClick: () => { location.href = `/api/messages/${last.id}/source?download=1`; } },
      { label: 'Als Anhang weiterleiten', onClick: () => compose.openCompose({ mode: 'forwardAttachment', message: last, accountId: last.accountId }) },
    ])));

  const list = h('div', { class: 'messages' }, t.messages.map((m, i) => messageCard(m, i === t.messages.length - 1)));
  clear(els.reader, toolbar, h('div', { class: 'reader-scroll' },
    h('h2', { class: 'thread-subject-big' }, t.subject || '(kein Betreff)',
      t.messages.length > 1 ? h('span', { class: 'thread-count' }, t.messages.length) : null),
    list));
  for (const m of t.messages) if (expanded.has(m.id)) loadBody(m);
}

async function deleteCurrent() {
  await action(currentThreadIdsInFolder(), 'delete');
}

function messageCard(m, isLast) {
  const isOpen = expanded.has(m.id);
  const otherFolder = m.folderId !== cur.folderId;
  const card = h('article', { class: `msg ${isOpen ? 'open' : 'collapsed'} ${m.flags.includes('\\Seen') ? '' : 'unread'}`, dataset: { id: m.id } });
  const head = h('header', {
    class: 'msg-head',
    onClick: (e) => {
      if (e.target.closest('button, a')) return;
      if (expanded.has(m.id) && !isLast) expanded.delete(m.id); else expanded.add(m.id);
      const fresh = messageCard(m, isLast);
      card.replaceWith(fresh);
      if (expanded.has(m.id)) loadBody(m);
    },
  },
  avatar(m.fromName, m.fromAddr, 38),
  h('div', { class: 'msg-meta' },
    h('div', { class: 'msg-from' },
      // Adresse anklickbar (Menü) nur bei geöffneter Nachricht – zugeklappt öffnet ein Klick die Nachricht
      (isOpen ? addrButton : (a, ...label) => h('span', { class: 'addr-plain' }, ...label))({ name: m.fromName, address: m.fromAddr },
        h('strong', {}, m.fromName || m.fromAddr),
        m.fromName ? h('span', { class: 'addr' }, ` <${m.fromAddr}>`) : null),
      otherFolder ? h('span', { class: 'chip' }, m.folderSpecial ? folderLabel({ specialUse: m.folderSpecial, name: m.folderName }) : m.folderName) : null,
      m.duplicate ? h('span', { class: 'chip chip-dup', title: 'Weiteres Exemplar derselben Nachricht in diesem Ordner (z. B. doppelt zugestellt). Über „Mehr → Diese Nachricht löschen“ entfernen.' }, 'Kopie') : null),
    isOpen
      ? h('div', { class: 'msg-to' }, recipientsLine(m))
      : h('div', { class: 'msg-preview' }, m.preview || '')),
  h('div', { class: 'msg-side' },
    m.hasAttachments ? icon('clip', 14) : null,
    h('time', { title: fullDate(m.date) }, shortDate(m.date)),
    isOpen ? translateButton(card, m) : null,
    isOpen ? iconButton('reply', 'Antworten', () => replyTo(m, 'reply'), { class: 'tiny' }) : null,
    isOpen ? iconButton('more', 'Mehr', (e) => popupMenu(e, [
      { label: 'Allen antworten', onClick: () => replyTo(m, 'replyAll') },
      { label: 'Weiterleiten', onClick: () => replyTo(m, 'forward') },
      m.folderSpecial === '\\Drafts' ? { label: 'Entwurf bearbeiten', onClick: () => editDraft(m) } : null,
      !isContact(String(m.fromAddr || '').toLowerCase()) && m.fromAddr
        ? { label: 'Absender zu Kontakten hinzufügen…', onClick: () => contactsView.addAddressToContacts({ name: m.fromName, address: m.fromAddr }) } : null,
      { label: 'Als ungelesen markieren', onClick: () => action([m.id], 'unseen') },
      { label: 'Nur diese Nachricht drucken', onClick: () => printGroups([[m.id]]) },
      { label: 'Diese Nachricht löschen', danger: true, onClick: () => action([m.id], 'delete', null, { keepList: true }).then(() => openThread(cur.threadId, { soft: true })) },
      { label: 'Quelltext anzeigen', onClick: () => window.open(`/api/messages/${m.id}/source`, '_blank', 'noopener') },
    ]), { class: 'tiny' }) : null));
  card.appendChild(head);
  if (isOpen) {
    const body = h('div', { class: 'msg-body' });
    const cached = bodyCache.get(m.id);
    if (cached) fillBody(body, m, cached);
    else body.appendChild(h('div', { class: 'body-loading' }, h('span', { class: 'spinner' })));
    card.appendChild(body);
  }
  return card;
}

function recipientsLine(m) {
  const list = (items) => {
    const out = [];
    (items || []).forEach((a, i) => {
      if (i) out.push(', ');
      out.push(addrButton(a, a.name || a.address));
    });
    return out;
  };
  const parts = [];
  if (m.to && m.to.length) parts.push(h('span', {}, 'an ', list(m.to)));
  if (m.cc && m.cc.length) parts.push(h('span', {}, `${parts.length ? ' · ' : ''}Cc `, list(m.cc)));
  return parts;
}

// ====================================================================== Übersetzen

/** Knopf „Übersetzen“ – erscheint, sobald ein Übersetzer verfügbar ist (Server oder Browser) */
function translateButton(card, m) {
  const btn = iconButton('translate', 'Übersetzen', () => {
    const body = card.querySelector('.msg-body');
    const p = bodyCache.get(m.id);
    // nochmals klicken = zurück zum Original
    if (body && p && body.querySelector('.tr-banner:not(.banner-error)')) { fillBody(body, m, p); return; }
    translateMessage(card, m);
  }, { class: 'tiny tr-btn' });
  btn.hidden = true;
  translateInfo().then((i) => { btn.hidden = !(i.server || i.browser); });
  return btn;
}

async function translateMessage(card, m, target = defaultTarget()) {
  const body = card.querySelector('.msg-body');
  const p = bodyCache.get(m.id);
  if (!body || !p) return;
  // aus einer bereits übersetzten Ansicht: zuerst das Original wiederherstellen
  if (body.querySelector('.tr-banner')) fillBody(body, m, p);
  const info = await translateInfo();
  const status = h('span', { class: 'tr-status' }, 'Übersetze …');
  const banner = h('div', { class: 'banner tr-banner' }, icon('translate', 16), status);
  body.prepend(banner);
  try {
    let doc = null;
    const frame = body.querySelector('iframe.mail-frame');
    if (frame) {
      if (!frame._loaded) await new Promise((r) => frame.addEventListener('load', r, { once: true }));
      doc = frame.contentDocument;
    }
    const r = await translateContent({ target, subject: p.subject, doc, text: frame ? null : p.text, onProgress: (t) => { status.textContent = t; } });
    if (!banner.isConnected) return;
    if (r.same) {
      banner.remove();
      toast(r.detected ? `Die Nachricht ist bereits auf ${languageName(r.detected)}.` : 'Nichts zu übersetzen.');
      return;
    }
    if (!frame && r.text != null) {
      const old = body.querySelector('.text-body');
      if (old) old.replaceWith(textBody(r.text));
    }
    if (frame && frame._remeasure) frame._remeasure();
    rememberTarget(target);
    const sel = h('select', { class: 'tr-lang', 'aria-label': 'Zielsprache',
      onChange: (e) => translateMessage(card, m, e.currentTarget.value) },
    [...new Set([target, ...info.languages])].map((c) => ({ c, n: languageName(c) }))
      .sort((a, b) => a.n.localeCompare(b.n, 'de'))
      .map(({ c, n }) => h('option', { value: c, selected: c === target }, n)));
    const via = { deepl: 'DeepL', libretranslate: 'LibreTranslate', browser: 'im Browser' }[r.provider] || '';
    clear(banner, icon('translate', 16),
      h('div', { class: 'tr-text' },
        h('span', {}, `Übersetzt${r.detected ? ` aus ${languageName(r.detected)}` : ''} nach `), sel,
        via ? h('span', { class: 'muted' }, `· ${via}`) : null,
        h('button', { class: 'link-btn tr-orig', type: 'button', onClick: () => fillBody(body, m, p) }, 'Original anzeigen'),
        r.subject && r.subject !== p.subject ? h('div', { class: 'tr-subject' }, h('strong', {}, 'Betreff: '), r.subject) : null));
  } catch (err) {
    if (!banner.isConnected) return;
    banner.classList.add('banner-error');
    clear(banner, icon('alert', 16), h('span', {}, `Übersetzen nicht möglich: ${err.message}`),
      h('button', { class: 'link-btn', type: 'button', onClick: () => fillBody(body, m, p) }, 'Schliessen'));
  }
}

/** Klickbare Adresse (Absender/Empfänger) → Menü: Mail schreiben, kopieren, zu Kontakten hinzufügen */
function addrButton(a, ...label) {
  if (!a || !a.address) return h('span', {}, ...label);
  return h('button', {
    type: 'button', class: 'addr-link', title: `${a.address} – klicken für Optionen`,
    onClick: (e) => { e.stopPropagation(); addressMenu(e, a); },
  }, ...label);
}

function addressMenu(e, a) {
  const known = isContact(String(a.address).toLowerCase());
  popupMenu(e, [
    { label: `Neue E-Mail an ${a.address}`, onClick: () => compose.openCompose({ to: formatAddress(a) }) },
    { label: 'Adresse kopieren', onClick: () => {
      (navigator.clipboard ? navigator.clipboard.writeText(a.address) : Promise.reject(new Error()))
        .then(() => toast('Adresse kopiert'))
        .catch(() => toast(a.address));
    } },
    known
      ? { label: 'Steht bereits in den Kontakten', onClick: () => { location.hash = '#/contacts'; } }
      : { label: 'Zu Kontakten hinzufügen…', onClick: () => contactsView.addAddressToContacts(a) },
  ]);
}

async function loadBody(m) {
  const card = els.reader.querySelector(`.msg[data-id="${m.id}"]`);
  if (!card) return;
  const body = card.querySelector('.msg-body');
  if (!body) return;
  let payload = bodyCache.get(m.id);
  if (!payload) {
    try {
      payload = await get(`/messages/${m.id}/body`);
      applyFolderCounts(payload.folders);
      bodyCache.set(m.id, payload);
      if (bodyCache.size > 60) bodyCache.delete(bodyCache.keys().next().value);
      if (!m.flags.includes('\\Seen')) m.flags = [...m.flags, '\\Seen'];
    } catch (err) {
      clear(body, h('div', { class: 'body-error' }, err.message));
      return;
    }
  }
  const liveCard = els.reader.querySelector(`.msg[data-id="${m.id}"] .msg-body`);
  if (liveCard) fillBody(liveCard, m, payload);
}

function trustedSenders() {
  try { return new Set(JSON.parse(localStorage.getItem('wm.trusted') || '[]')); } catch { return new Set(); }
}

/** Dürfen externe Bilder dieser Nachricht geladen werden? (ohne einmalige Freigabe) */
function remoteAllowedFor(p) {
  const sender = (p.from && p.from[0] && p.from[0].address || '').toLowerCase();
  return trustedSenders().has(sender) || (imagesFromContacts() && isContact(sender));
}

/** Beispieldaten für die Dateinamen-Vorschau im Druckdialog */
function printSample(groups) {
  const ids = new Set(groups.flat());
  const count = ids.size;
  if (cur.thread && cur.thread.messages.some((m) => ids.has(m.id))) {
    const msgs = cur.thread.messages.filter((m) => ids.has(m.id));
    const newest = msgs.reduce((a, b) => (new Date(b.date) > new Date(a.date) ? b : a), msgs[0]);
    const f = (newest.from || [])[0] || {};
    return { subject: msgs[0].subject || cur.thread.subject, date: newest.date, fromName: f.name, fromAddr: f.address, count };
  }
  const t = cur.threads.find((x) => (x.messageIds || []).some((id) => ids.has(id)));
  return t ? { subject: t.subject, date: t.date, fromName: t.fromName, fromAddr: t.fromAddr, count } : null;
}

/** Konversationen drucken: groups = [[messageId, …], …] */
async function printGroups(groups, title) {
  if (!groups.length) return;
  const fields = await printOptionsDialog(groups.length, printSample(groups));
  if (!fields) return;
  return printMessages(groups, { getBody: (id) => bodyCache.get(id), allowRemote: remoteAllowedFor, title, fields });
}

/** Ausgewählte Konversationen (in Listenreihenfolge) */
function selectedGroups() {
  return cur.threads.filter((t) => cur.selected.has(t.threadId)).map((t) => t.messageIds);
}

function printSelection() {
  return printGroups(selectedGroups());
}

/** Druck-Symbol in der Lesespalte / Strg+P: sind Mails ausgewählt, alle ausgewählten drucken, sonst die geöffnete Konversation */
function printCurrentThread() {
  if (selectedGroups().length) return printSelection();
  if (!cur.thread) return;
  printGroups([cur.thread.messages.map((m) => m.id)]);
}

// Nachrichten mit blockierten Bildern – werden neu gezeichnet, falls die Kontakte später nachladen
const blockedBodies = new Set();

/** Kontaktliste hat sich geändert: Bilder bei Mails von (neuen) Kontakten nachträglich laden. */
export function onContactsChanged() {
  for (const b of [...blockedBodies]) {
    if (!b.container.isConnected) { blockedBodies.delete(b); continue; }
    if (imagesFromContacts() && isContact(b.sender)) fillBody(b.container, b.m, b.p);
  }
}

function fillBody(container, m, p, forceRemote = false) {
  clear(container);
  for (const b of blockedBodies) if (b.container === container) blockedBodies.delete(b);
  const sender = (p.from[0] && p.from[0].address || '').toLowerCase();
  // Externe Bilder: einmalig erlaubt, Absender immer erlaubt, oder Absender ist ein Kontakt
  const fromContact = imagesFromContacts() && isContact(sender);
  const allowRemote = forceRemote || trustedSenders().has(sender) || fromContact;

  if (p.hasRemote && !allowRemote) blockedBodies.add({ container, m, p, sender });
  if (p.hasRemote && !allowRemote) {
    container.appendChild(h('div', { class: 'banner' },
      icon('image', 16),
      h('span', {}, 'Externe Bilder wurden zum Schutz deiner Privatsphäre blockiert.'),
      h('button', { class: 'link-btn', type: 'button', onClick: () => fillBody(container, m, p, true) }, 'Anzeigen'),
      sender ? h('button', {
        class: 'link-btn', type: 'button', onClick: () => {
          const s = trustedSenders(); s.add(sender);
          localStorage.setItem('wm.trusted', JSON.stringify([...s]));
          fillBody(container, m, p, true);
        },
      }, `Immer von ${sender}`) : null));
  }

  if (p.calendar && p.calendar.length) {
    const slot = h('div', { class: 'inv-slot' });
    container.appendChild(slot);
    invitationCard(slot, m, p);
  }

  if (p.html) container.appendChild(htmlFrame(p.html, allowRemote));
  else container.appendChild(textBody(p.text));

  const atts = p.attachments || [];
  if (atts.length) {
    container.appendChild(h('div', { class: 'attachments' }, atts.map((a) => {
      const url = `/api/messages/${m.id}/attachments/${a.idx}`;
      const label = [icon('clip', 15), h('span', { class: 'att-name' }, a.filename), h('span', { class: 'att-size' }, fileSize(a.size))];
      if (!viewable(a)) return h('a', { class: 'att', href: url, download: a.filename, title: `${a.filename} herunterladen` }, ...label);
      // PDF, Bilder, Text: Klick öffnet im Browser (neuer Tab), Pfeil lädt herunter
      return h('span', { class: 'att att-split' },
        h('a', {
          class: 'att-open', href: `${url}?inline=1`, target: '_blank', rel: 'noopener', title: `${a.filename} öffnen`,
          // normaler Klick: Vorschau in der Webmail (funktioniert auch als installierte App); Strg/Mittelklick: neuer Tab
          onClick: (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); previewAttachment(a, url); },
        }, ...label),
        h('a', { class: 'att-dl', href: url, download: a.filename, title: 'Herunterladen', 'aria-label': `${a.filename} herunterladen` }, icon('download', 15)));
    })));
  }
  if (p.listUnsubscribe) {
    container.appendChild(h('div', { class: 'unsub' },
      h('a', { href: p.listUnsubscribe, target: '_blank', rel: 'noopener noreferrer' }, 'Newsletter abbestellen')));
  }
}

// Offene HTML-Mails an eine geänderte Hintergrundfarbe anpassen
window.addEventListener('wm-appearance', () => {
  for (const f of document.querySelectorAll('iframe.mail-frame')) {
    try {
      const d = f.contentDocument;
      if (d && d.documentElement) { d.documentElement.style.background = mailBackground(); d.body.style.background = mailBackground(); }
    } catch { /* ignore */ }
  }
});

/** Anhang in einer Vorschau über der Webmail anzeigen (PDF, Bild, Text) */
export function previewAttachment(a, url) {
  const src = `${url}?inline=1`;
  const isImg = /^image\//i.test(a.contentType || '');
  const view = isImg
    ? h('img', { src, alt: a.filename, class: 'pv-img' })
    : h('iframe', { src, class: 'pv-frame', title: a.filename });
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const overlay = h('div', { class: 'pv-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': a.filename },
    h('div', { class: 'pv-bar' },
      icon('clip', 16),
      h('span', { class: 'pv-name', title: a.filename }, a.filename),
      h('span', { class: 'pv-size' }, fileSize(a.size)),
      h('span', { class: 'pv-spacer' }),
      h('a', { class: 'btn btn-small', href: url, download: a.filename }, icon('download', 15), h('span', { class: 'pv-lbl' }, 'Herunterladen')),
      h('a', { class: 'btn btn-small', href: src, target: '_blank', rel: 'noopener', title: 'In eigenem Fenster bzw. Tab öffnen' }, h('span', { class: 'pv-lbl' }, 'Eigenes Fenster')),
      iconButton('close', 'Schliessen (Esc)', close)),
    h('div', { class: 'pv-body', onClick: (e) => { if (e.target === e.currentTarget) close(); } }, view));
  document.body.appendChild(overlay);
  document.addEventListener('keydown', onKey);
}

/** Kann der Browser den Anhang selbst anzeigen? (PDF auch bei falschem Typ an der Endung erkannt; der Server prüft den Inhalt) */
function viewable(a) {
  const t = String(a.contentType || '').toLowerCase();
  return t === 'application/pdf' || /\.pdf$/i.test(a.filename || '') || /^image\/(png|jpe?g|gif|webp)$/.test(t) || t === 'text/plain';
}

function htmlFrame(html, allowRemote) {
  const csp = `default-src 'none'; style-src 'unsafe-inline' ${allowRemote ? 'https: http:' : ''}; img-src data: blob: ${allowRemote ? 'https: http:' : ''}; font-src data: ${allowRemote ? 'https:' : ''}`;
  const doc = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<base target="_blank">
<style>
html,body{margin:0;padding:0;background:${mailBackground()};color:#1f2328}
/* Die Höhe des Rahmens richtet sich nach dem Inhalt – Angaben wie height:100% am Dokument würden sonst mitwachsen */
html,body{height:auto!important;min-height:0!important;max-height:none!important;overflow:hidden!important}
body{font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:2px 2px 8px;word-wrap:break-word;overflow-wrap:anywhere}
img{max-width:100%;height:auto}
table{max-width:100%}
pre{white-space:pre-wrap}
blockquote{margin:0 0 0 4px;padding-left:12px;border-left:3px solid #d0d7de;color:#57606a}
a{color:#2557c7}
</style></head><body>${html}</body></html>`;
  const frame = h('iframe', {
    class: 'mail-frame', sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox',
    referrerpolicy: 'no-referrer', title: 'Nachrichteninhalt',
  });
  frame.srcdoc = doc;
  // Höhe = Höhe des Inhalts. Schutz gegen Rückkopplung: Mails mit Elementen in Fensterhöhe
  // (100vh, height:100%) wachsen mit dem Rahmen mit – dann nicht endlos nachziehen.
  let last = 0;
  let lastDelta = 0;
  let same = 0;
  let steps = 0;
  let frozen = false;
  let observer = null;
  const started = Date.now();
  const MAX_HEIGHT = 60000;
  const resize = () => {
    if (frozen) return;
    try {
      const d = frame.contentDocument;
      if (!d || !d.documentElement) return;
      const want = Math.min(MAX_HEIGHT, Math.max(d.documentElement.scrollHeight, d.body ? d.body.scrollHeight : 0));
      if (want === last) return;
      const delta = want - last;
      // Rückkopplung: der Inhalt wächst nach jeder Vergrösserung um denselben Betrag nach
      same = last && delta > 0 && Math.abs(delta - lastDelta) <= 2 ? same + 1 : 0;
      lastDelta = delta;
      last = want;
      steps++;
      frame.style.height = `${want}px`;
      // anhalten: gleichbleibendes Nachwachsen, sehr viele Änderungen in kurzer Zeit oder Obergrenze erreicht
      if (same >= 4 || (steps > 40 && Date.now() - started < 4000) || want >= MAX_HEIGHT) {
        frozen = true;
        if (observer) observer.disconnect();
        if (same >= 4) frame.style.height = `${want - delta * same}px`; // auf die Höhe vor dem Nachwachsen zurück
      }
    } catch { /* ignore */ }
  };
  // nach Änderungen am Inhalt (z. B. Übersetzung) die Höhe neu bestimmen
  frame._remeasure = () => { frozen = false; same = 0; steps = 0; lastDelta = 0; resize(); };
  frame.addEventListener('load', () => {
    frame._loaded = true;
    resize();
    try {
      const d = frame.contentDocument;
      for (const img of d.images) img.addEventListener('load', resize);
      observer = new ResizeObserver(resize);
      observer.observe(d.body);
      // mailto:-Links im eigenen Editor öffnen
      d.addEventListener('click', (e) => {
        const a = e.target.closest && e.target.closest('a[href^="mailto:"]');
        if (a) { e.preventDefault(); compose.openCompose(parseMailto(a.getAttribute('href'))); }
      });
    } catch { /* ignore */ }
  });
  return frame;
}

function textBody(text) {
  const lines = String(text || '').split('\n');
  const htmlLines = lines.map((l) => {
    let s = esc(l).replace(/(https?:\/\/[^\s<>"']+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    if (/^\s*&gt;/.test(s)) s = `<span class="q">${s}</span>`;
    return s;
  });
  return h('div', { class: 'text-body', html: htmlLines.join('\n') });
}

// ====================================================================== Einladungen

const INV_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return undefined; } })();
const PS_TEXT = { ACCEPTED: 'Zugesagt', TENTATIVE: 'Vielleicht', DECLINED: 'Abgesagt', 'NEEDS-ACTION': 'Keine Antwort', DELEGATED: 'Delegiert' };
const PS_SYM = { ACCEPTED: ['✓', 'ok'], TENTATIVE: ['?', 'maybe'], DECLINED: ['✕', 'no'], 'NEEDS-ACTION': ['…', 'open'], DELEGATED: ['→', 'open'] };
const psBadge = (ps) => h('span', { class: `ps ps-${(PS_SYM[ps] || PS_SYM['NEEDS-ACTION'])[1]}`, title: PS_TEXT[ps] || ps }, (PS_SYM[ps] || PS_SYM['NEEDS-ACTION'])[0]);

function invWhen(inv) {
  if (!inv.start) return '';
  const df = new Intl.DateTimeFormat('de-CH', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (inv.allDay) {
    const st = new Date(`${inv.start}T12:00:00`);
    const en = inv.end ? new Date(new Date(`${inv.end}T12:00:00`).getTime() - 86400000) : st;
    return en > st ? `${df.format(st)} – ${df.format(en)}, ganztägig` : `${df.format(st)}, ganztägig`;
  }
  const st = new Date(inv.start);
  const en = inv.end ? new Date(inv.end) : st;
  const tf = new Intl.DateTimeFormat('de-CH', { hour: '2-digit', minute: '2-digit' });
  return df.format(st) === df.format(en) ? `${df.format(st)}, ${tf.format(st)} – ${tf.format(en)} Uhr`
    : `${df.format(st)}, ${tf.format(st)} Uhr – ${df.format(en)}, ${tf.format(en)} Uhr`;
}

const personLabel = (x) => (x ? (x.name ? `${x.name} <${x.email}>` : x.email) : '');

/** Karte für Einladung / Antwort / Absage anstelle des einfachen Import-Hinweises */
async function invitationCard(slot, m, p) {
  const fallback = () => clear(slot, h('div', { class: 'banner banner-cal' },
    icon('calendar', 16),
    h('span', {}, 'Diese Nachricht enthält einen Kalendertermin.'),
    h('button', { class: 'btn btn-small', type: 'button', onClick: () => importIcs(m, p.calendar[0]) }, 'In Kalender übernehmen')));
  let inv;
  try { inv = await get(`/messages/${m.id}/invitation`); } catch { fallback(); return; }
  if (!slot.isConnected) return;

  const head = (label, cls) => h('div', { class: `inv-head ${cls || ''}` }, icon('calendar', 16), h('span', {}, label));
  const facts = h('dl', { class: 'inv-facts' },
    h('dt', {}, 'Wann'), h('dd', {}, invWhen(inv)),
    inv.ruleText ? [h('dt', {}, 'Wiederholung'), h('dd', {}, inv.ruleText)] : null,
    inv.location ? [h('dt', {}, 'Ort'), h('dd', {}, inv.location)] : null,
    inv.organizer ? [h('dt', {}, 'Organisator'), h('dd', {}, personLabel(inv.organizer))] : null);
  const title = h('div', { class: 'inv-title' }, inv.title);
  const status = h('div', { class: 'inv-status small' });
  const card = h('div', { class: `inv-card inv-${inv.method.toLowerCase()}` });

  if (inv.method === 'REPLY') {
    const r0 = inv.replies && inv.replies[0];
    const who = r0 ? (r0.name || r0.email) : 'Ein Teilnehmer';
    clear(card, head(`${who}: ${PS_TEXT[r0 && r0.partstat] || 'Antwort'}`, `ps-head-${(PS_SYM[r0 && r0.partstat] || PS_SYM['NEEDS-ACTION'])[1]}`), title, facts, status);
    clear(slot, card);
    if (!inv.stored) { status.textContent = 'Der Termin ist in deinen Kalendern nicht (mehr) vorhanden.'; return; }
    if (inv.stored.replyApplied) { status.textContent = `Antwort ist im Kalender „${inv.stored.calendarName}“ eingetragen.`; return; }
    try {
      const r = await post(`/messages/${m.id}/invitation/apply`, {});
      status.textContent = r.ok ? `Antwort im Kalender „${inv.stored.calendarName}“ eingetragen.` : (r.reason || '');
      if (r.ok && r.changed && r.changed.length) notifyState('events');
    } catch (err) { status.textContent = err.message; }
    return;
  }

  if (inv.method === 'CANCEL') {
    const btn = inv.stored ? h('button', { class: 'btn btn-small btn-danger', type: 'button', onClick: async () => {
      btn.disabled = true;
      try {
        const r = await post(`/messages/${m.id}/invitation/remove`, {});
        status.textContent = r.removed ? (r.occurrence ? 'Der Termin wurde aus der Serie entfernt.' : 'Der Termin wurde aus deinem Kalender entfernt.') : 'Der Termin war nicht mehr im Kalender.';
        btn.remove();
        notifyState('events');
      } catch (err) { toast(err.message, 'error'); btn.disabled = false; }
    } }, 'Aus Kalender entfernen') : null;
    status.textContent = inv.stored ? `Steht noch in deinem Kalender „${inv.stored.calendarName}“.` : 'Dieser Termin ist nicht in deinem Kalender.';
    clear(card, head(inv.recurrenceId ? 'Ein Termin der Serie wurde abgesagt' : 'Termin abgesagt', 'ps-head-no'), title, facts,
      h('div', { class: 'inv-actions' }, btn), status);
    clear(slot, card);
    return;
  }

  if (inv.method !== 'REQUEST' || !inv.me) {
    // Veröffentlichter Termin (PUBLISH) oder Einladung, in der ich nicht stehe (z. B. über eine Verteilerliste)
    clear(card, head(inv.method === 'REQUEST' ? 'Einladung (du stehst nicht auf der Teilnehmerliste)' : 'Kalendertermin'), title, facts,
      h('div', { class: 'inv-actions' },
        h('button', { class: 'btn btn-small', type: 'button', onClick: () => importIcs(m, inv.attachmentIdx) }, 'In Kalender übernehmen')));
    clear(slot, card);
    return;
  }

  // ---- Einladung, auf die ich antworten kann
  const updated = inv.stored && inv.sequence > (inv.stored.sequence || 0);
  let mine = inv.stored ? inv.stored.myStatus : null;
  let cols = [];
  let calSel = null;
  if (!inv.stored) {
    try {
      cols = (await get('/dav/collections')).collections.filter((c) => c.type === 'calendar');
    } catch { cols = []; }
    if (cols.length > 1) calSel = h('select', { class: 'inv-cal', 'aria-label': 'Kalender' }, cols.map((c, i) => h('option', { value: String(i) }, c.name)));
  }
  let calWrap = null;
  if (calSel) calWrap = h('span', { class: 'inv-calwrap' }, h('span', { class: 'small muted' }, 'in'), calSel);
  const sendCb = h('input', { type: 'checkbox', checked: true });
  const people = h('details', { class: 'inv-people' },
    h('summary', {}, `${inv.attendees.length} Teilnehmer`),
    h('ul', { class: 'att-list' }, inv.attendees.map((a) => h('li', {}, psBadge(a.partstat), ' ', a.name || a.email, a.name ? h('span', { class: 'muted' }, ` <${a.email}>`) : null))));
  const showStatus = () => {
    if (inv.stored || mine) {
      status.textContent = mine && mine !== 'NEEDS-ACTION'
        ? `Deine Antwort: ${PS_TEXT[mine]}${inv.stored ? ` · Kalender „${inv.stored.calendarName}“` : ''}`
        : (inv.stored ? `Im Kalender „${inv.stored.calendarName}“ – noch nicht beantwortet` : '');
    } else status.textContent = cols.length || calSel ? '' : 'Noch nicht beantwortet';
    if (updated) status.prepend(h('strong', {}, 'Aktualisierte Einladung. '));
  };
  const answer = async (ps, btn) => {
    btns.forEach((b) => { b.disabled = true; });
    try {
      const body = { partstat: ps, notify: sendCb.checked, tz: INV_TZ };
      if (calSel) { const c = cols[Number(calSel.value)]; body.sourceId = c.sourceId; body.calendar = c.url; }
      else if (cols.length === 1) { body.sourceId = cols[0].sourceId; body.calendar = cols[0].url; }
      const r = await post(`/messages/${m.id}/invitation/respond`, body);
      mine = ps;
      if (r.calendarName) inv.stored = { ...(inv.stored || {}), calendarName: r.calendarName, myStatus: ps, sequence: inv.sequence };
      else if (ps === 'DECLINED') inv.stored = null;
      if (calWrap && inv.stored) { calWrap.remove(); calWrap = null; calSel = null; }
      btns.forEach((b) => b.classList.toggle('on', b.dataset.ps === ps));
      showStatus();
      const sent = r.notified && r.notified.sent;
      if (r.notified && r.notified.error) toast(`Antwort gespeichert, aber nicht verschickt: ${r.notified.error}`, 'error');
      else toast(`${PS_TEXT[ps]}${sent ? ` – Antwort an ${inv.organizer ? (inv.organizer.name || inv.organizer.email) : 'den Organisator'} gesendet` : ''}`, 'success');
      notifyState('events');
    } catch (err) { toast(err.message, 'error'); } finally { btns.forEach((b) => { b.disabled = false; }); }
    return btn;
  };
  const btns = [['ACCEPTED', 'Zusagen'], ['TENTATIVE', 'Vielleicht'], ['DECLINED', 'Absagen']].map(([ps, label]) => {
    const b = h('button', { class: `btn btn-small ans ans-${PS_SYM[ps][1]}${mine === ps ? ' on' : ''}`, type: 'button', dataset: { ps },
      onClick: () => answer(ps, b) }, label);
    return b;
  });
  clear(card, head(updated ? 'Geänderte Einladung' : 'Einladung'), title, facts, people,
    h('div', { class: 'inv-actions' }, btns, calWrap),
    h('label', { class: 'check small inv-send' }, sendCb, ` Antwort an ${inv.organizer ? (inv.organizer.name || inv.organizer.email) : 'den Organisator'} senden`),
    status);
  showStatus();
  clear(slot, card);
}

async function importIcs(m, idx) {
  let cols;
  try {
    cols = (await get('/dav/collections')).collections.filter((c) => c.type === 'calendar');
  } catch (err) { toast(err.message, 'error'); return; }
  if (!cols.length) { toast('Kein Kalender verfügbar', 'error'); return; }
  const sel = h('select', {}, cols.map((c, i) => h('option', { value: String(i) }, `${c.name} (${c.sourceName})`)));
  modal({
    title: 'Termin übernehmen',
    body: h('label', { class: 'field' }, h('span', {}, 'Kalender'), sel),
    actions: [
      { label: 'Abbrechen' },
      { label: 'Übernehmen', primary: true, onClick: async () => {
        const c = cols[Number(sel.value)];
        const r = await post(`/messages/${m.id}/import-ics`, { attachmentIdx: idx, sourceId: c.sourceId, calendar: c.url });
        toast(`„${r.summary || 'Termin'}“ eingetragen`, 'success');
      } },
    ],
  });
}

// ====================================================================== Antworten

async function ensureBody(m) {
  if (bodyCache.has(m.id)) return bodyCache.get(m.id);
  const p = await get(`/messages/${m.id}/body`, { markSeen: 0 });
  bodyCache.set(m.id, p);
  return p;
}

async function replyTo(m, mode) {
  try {
    const p = await ensureBody(m);
    compose.openCompose({ mode, message: m, body: p, accountId: m.accountId });
  } catch (err) { toast(err.message, 'error'); }
}

async function editDraft(m) {
  try {
    const p = await ensureBody(m);
    compose.openCompose({ mode: 'draft', message: m, body: p, accountId: m.accountId });
  } catch (err) { toast(err.message, 'error'); }
}

// ====================================================================== Push

const reloadList = debounce(() => { if (root) loadThreads(true); }, 400);
const reloadThread = debounce(() => { if (root && cur.threadId) openThread(cur.threadId, { soft: true }); }, 600);

/** Seitenleisten-Zähler haben sich geändert -> Kopf der Liste aktualisieren */
// Letzter bekannter Stand des offenen Ordners (Anzahl/ungelesen) – ändert er sich, Liste neu laden
let lastCounts = { folderId: null, total: null, unseen: null };

export function onCountsChanged() {
  if (!root || !els.count) return;
  const f = findFolder(cur.folderId);
  if (!f) return;
  els.count.textContent = f.folder.unseen ? `${f.folder.unseen} ungelesen` : '';
  // Ohne Live-Verbindung kommen neue Mails nur über die Zähler (Abfrage alle 20 s) –
  // dann auch die Liste aktualisieren, nicht nur die Zahl am Ordner
  const same = lastCounts.folderId === cur.folderId;
  const totalMoved = same && lastCounts.total !== f.folder.total;
  const unseenMoved = same && lastCounts.unseen !== f.folder.unseen;
  lastCounts = { folderId: cur.folderId, total: f.folder.total, unseen: f.folder.unseen };
  if (totalMoved || unseenMoved) reloadList();
  // geöffnete Konversation nur bei neuen/entfernten Mails neu laden, nicht beim Lesen
  if (totalMoved && cur.thread) reloadThread();
}

export function onFolderEvent(msg) {
  if (!root) return;
  if (msg.folderId === cur.folderId) {
    els.count.textContent = msg.unseen ? `${msg.unseen} ungelesen` : '';
    const countsMoved = lastCounts.folderId === cur.folderId && (lastCounts.total !== msg.total || lastCounts.unseen !== msg.unseen);
    lastCounts = { folderId: cur.folderId, total: msg.total, unseen: msg.unseen };
    if (msg.changed || countsMoved) reloadList();
  }
  if (msg.changed && cur.thread && cur.thread.messages.some((m) => m.accountId === msg.accountId)) reloadThread();
}

// ====================================================================== Tastatur

function onKey(e) {
  if (!root) return;
  // Strg/Cmd+P: geöffnete Konversation bzw. Auswahl sauber drucken statt der ganzen Oberfläche
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'p'
    && !document.querySelector('.modal-overlay, .compose.open:not(.minimized)')) {
    if (selectedGroups().length) {
      e.preventDefault();
      printSelection();
    } else if (cur.thread) {
      e.preventDefault();
      printCurrentThread();
    }
    return;
  }
  if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector('.modal-overlay, .compose.open:not(.minimized)')) return;
  const idx = cur.threads.findIndex((t) => t.threadId === cur.threadId);
  const go = (i) => {
    const t = cur.threads[i];
    if (!t) return;
    location.hash = `#/mail/${cur.folderId}/${t.threadId}`;
    const li = els.list.querySelector(`[data-thread-id="${t.threadId}"]`);
    if (li) li.scrollIntoView({ block: 'nearest' });
  };
  const last = cur.thread && ([...cur.thread.messages].reverse().find((m) => !m.duplicate) || cur.thread.messages[cur.thread.messages.length - 1]);
  switch (e.key) {
    case 'j': case 'ArrowDown': e.preventDefault(); go(idx + 1); break;
    case 'k': case 'ArrowUp': e.preventDefault(); go(Math.max(0, idx - 1)); break;
    case '/': e.preventDefault(); els.search.focus(); break;
    case 'Escape': if (cur.threadId) location.hash = `#/mail/${cur.folderId}`; break;
    default:
      if (!cur.thread) return;
      if (e.key === 'r') { e.preventDefault(); replyTo(last, 'reply'); }
      else if (e.key === 'a') { e.preventDefault(); replyTo(last, 'replyAll'); }
      else if (e.key === 'f') { e.preventDefault(); replyTo(last, 'forward'); }
      else if (e.key === 'e') action(currentThreadIdsInFolder(), 'archive');
      else if (e.key === '#' || e.key === 'Delete') deleteCurrent();
      else if (e.key === 'u') action(currentThreadIdsInFolder(), 'unseen').then(() => { location.hash = `#/mail/${cur.folderId}`; });
      else if (e.key === 's') {
        const flagged = cur.thread.messages.some((m) => m.flags.includes('\\Flagged'));
        action(currentThreadIdsInFolder(), flagged ? 'unflag' : 'flag').then(() => renderThread());
      } else if (e.key === 'v') moveDialog(currentThreadIdsInFolder());
      else if (e.key === 'V') moveDialog(currentThreadIdsInFolder(), null, 'copy');
  }
}

export { formatAddress };
