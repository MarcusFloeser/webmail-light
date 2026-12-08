'use strict';

/**
 * Ein AccountWorker pro E-Mail-Konto:
 *  - "cmd"-Verbindung: Sync + Benutzeraktionen (Flags, Verschieben, Body laden ...)
 *  - "idle"-Verbindung: hält INBOX offen, imapflow nutzt IMAP IDLE -> Push
 *  - Polling (STATUS über LIST) für alle anderen Ordner
 */
const { ImapFlow } = require('imapflow');
const db = require('../db');
const config = require('../config');
const hub = require('../hub');
const { decrypt } = require('../crypto');
const { imapConnectOptions, friendlyError } = require('../tls');
const store = require('./store');
const { guessSpecialUse, uidRange, chunk, hasAttachments } = require('./util');

// Version der Anhang-Erkennung; ältere Ordner werden einmalig neu geprüft
const ATTACH_REV = 1;

const FETCH_QUERY = {
  uid: true,
  flags: true,
  envelope: true,
  bodyStructure: true,
  size: true,
  internalDate: true,
  headers: ['references'],
};

const FOLDER_ORDER = { '\\Inbox': 0, '\\Sent': 1, '\\Drafts': 2, '\\Archive': 3, null: 4, '\\All': 6, '\\Junk': 7, '\\Trash': 8 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUOTA_INTERVAL_MS = 15 * 60000;

function imapOptions(acc) {
  return {
    host: acc.imap_host,
    ...imapConnectOptions(acc.imap_port, acc.imap_security, acc.allow_insecure_tls),
    auth: { user: acc.imap_user, pass: decrypt(acc.imap_pass) },
    logger: false,
    emitLogs: false,
    connectionTimeout: 30000,
    greetingTimeout: 20000,
    socketTimeout: 5 * 60000,
    maxIdleTime: 4 * 60000,
  };
}

// Verbindungen regelmässig erneuern: nach einer Postfach-Migration (neuer Server unter gleichem Namen,
// verschobener Speicher) zeigen lange offene Verbindungen sonst weiter den alten Stand.
const MAX_CONN_AGE_MS = Math.max(5, parseInt(process.env.IMAP_MAX_CONNECTION_MINUTES, 10) || 30) * 60000;

class AccountWorker {
  constructor(account) {
    this.account = account;
    this.id = account.id;
    this.userId = account.user_id;
    this.stopped = true;
    this.cmd = null;
    this.cmdConnecting = null;
    this.idle = null;
    this.syncChain = Promise.resolve();
    this.pendingFolders = new Set();
    this.fullSyncPending = false;
    this.debounce = new Map();
    this.pollTimer = null;
    this.initialDone = false;
  }

  log(...args) { console.log(`[imap:${this.id}]`, ...args); }

  // ------------------------------------------------------------------ Lifecycle

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.scheduleFullSync();
    this.idleLoop();
    this.pollTimer = setInterval(() => this.scheduleFullSync(), config.pollIntervalMs);
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.pollTimer);
    for (const t of this.debounce.values()) clearTimeout(t);
    this.debounce.clear();
    const conns = [this.cmd, this.idle].filter(Boolean);
    this.cmd = null;
    this.idle = null;
    await Promise.all(conns.map((c) => c.logout().catch(() => c.close())));
  }

  async setStatus(status, error) {
    this.status = status;
    await db.query(
      `UPDATE mail_accounts SET status = $2, last_error = $3, last_sync = CASE WHEN $2 = 'ok' THEN now() ELSE last_sync END
        WHERE id = $1`, [this.id, status, error || null]).catch(() => {});
    // Verwaltete Konten: Endbenutzer sehen keine Serveradresse/Ports in Fehlermeldungen
    let shown = error || null;
    if (shown && this.account.domain_id) {
      for (const h of [this.account.imap_host, this.account.smtp_host].filter(Boolean)) shown = shown.split(h).join('Mailserver');
      shown = shown.replace(/(Mailserver):\d{2,5}/g, '$1').replace(/\b(Port|port) \d{2,5}\b/g, '$1');
    }
    hub.send(this.userId, { t: 'account', accountId: this.id, status, error: shown });
  }

  // ------------------------------------------------------------------ Connections

  makeClient() {
    const c = new ImapFlow(imapOptions(this.account));
    c.on('error', (err) => this.log('Verbindungsfehler:', err.message));
    return c;
  }

  async client() {
    if (this.stopped) throw new Error('Konto ist deaktiviert');
    if (this.cmd && this.cmd.usable && Date.now() - (this.cmd._wmSince || 0) < MAX_CONN_AGE_MS) return this.cmd;
    if (this.cmdConnecting) return this.cmdConnecting;
    const old = this.cmd && this.cmd.usable ? this.cmd : null;
    this.cmdConnecting = (async () => {
      const c = await this.connectFresh();
      this.useCmd(c);
      return c;
    })().catch((err) => {
      // Erneuerung fehlgeschlagen: alte, noch nutzbare Verbindung weiter verwenden
      if (old && old.usable) return old;
      throw err;
    }).finally(() => { this.cmdConnecting = null; });
    return this.cmdConnecting;
  }

  async connectFresh() {
    const c = this.makeClient();
    c.on('close', () => { if (this.cmd === c) this.cmd = null; });
    await c.connect();
    c._wmSince = Date.now();
    return c;
  }

  /** Neue Befehlsverbindung übernehmen; die alte erst nach einer Minute schliessen (laufende Befehle) */
  useCmd(c) {
    const old = this.cmd;
    this.cmd = c;
    if (old && old !== c) setTimeout(() => { old.logout().catch(() => { try { old.close(); } catch (_) { /* ignore */ } }); }, 60000).unref();
  }

  /** Hält INBOX per IDLE offen und triggert bei Änderungen einen Ordner-Sync. */
  async idleLoop() {
    let backoff = 5000;
    while (!this.stopped) {
      const c = this.makeClient();
      try {
        await c.connect();
        if (this.stopped) { await c.logout().catch(() => {}); break; }
        this.idle = c;
        await c.mailboxOpen('INBOX', { readOnly: true });
        const recycled = backoff === 0;
        backoff = 5000;
        const trigger = () => this.scheduleFolderSync('INBOX', 300);
        c.on('exists', trigger);
        c.on('expunge', trigger);
        c.on('flags', trigger);
        // Nach einer Erneuerung: in der Lücke eingetroffene Mails abholen
        if (recycled) trigger();
        // Nach MAX_CONN_AGE neu verbinden (siehe oben)
        const timer = setTimeout(() => { c._wmRecycle = true; c.logout().catch(() => { try { c.close(); } catch (_) { /* ignore */ } }); }, MAX_CONN_AGE_MS);
        // imapflow geht nach kurzer Inaktivität automatisch in IDLE.
        await new Promise((resolve) => c.once('close', resolve));
        clearTimeout(timer);
        if (c._wmRecycle) { if (this.idle === c) this.idle = null; backoff = 0; continue; }
      } catch (err) {
        this.log('IDLE-Verbindung:', err.message);
        try { c.close(); } catch (_) { /* ignore */ }
      }
      if (this.idle === c) this.idle = null;
      if (this.stopped) break;
      if (backoff < 5000) backoff = 5000; // nach einer Erneuerung nicht in eine schnelle Schleife geraten
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 10 * 60000);
    }
  }

  // ------------------------------------------------------------------ Scheduling

  enqueue(fn) {
    const p = this.syncChain.then(() => (this.stopped ? null : fn()));
    this.syncChain = p.catch(() => {});
    return p;
  }

  scheduleFullSync() {
    if (this.fullSyncPending || this.stopped) return;
    this.fullSyncPending = true;
    this.enqueue(async () => {
      this.fullSyncPending = false;
      await this.fullSync();
    }).catch(() => {});
  }

  scheduleFolderSync(path, delay = 0) {
    if (this.stopped) return;
    clearTimeout(this.debounce.get(path));
    this.debounce.set(path, setTimeout(() => {
      this.debounce.delete(path);
      if (this.pendingFolders.has(path)) return;
      this.pendingFolders.add(path);
      this.enqueue(async () => {
        this.pendingFolders.delete(path);
        try {
          await this.syncFolder(path);
        } catch (err) {
          this.log(`Sync ${path}:`, err.message);
        }
      }).catch(() => {});
    }, delay));
  }

  // ------------------------------------------------------------------ Sync

  async fullSync() {
    const first = !this.initialDone;
    if (first) await this.setStatus('syncing');
    try {
      const c = await this.client();
      const { folders, statuses } = await this.syncFolderList(c);
      const ordered = folders
        .filter((f) => f.selectable)
        .sort((a, b) => (FOLDER_ORDER[a.special_use] ?? 4) - (FOLDER_ORDER[b.special_use] ?? 4));
      for (const f of ordered) {
        if (this.stopped) return;
        const st = statuses.get(f.path);
        const needs = !f.last_sync || !st
          || Number(st.messages) !== f.total
          || Number(st.unseen) !== f.unseen
          || (st.uidNext && Number(st.uidNext) !== Number(f.uidnext))
          || (st.highestModseq && String(st.highestModseq) !== String(f.highestmodseq));
        if (needs) {
          try {
            await this.syncFolder(f.path);
          } catch (err) {
            this.log(`Sync ${f.path}:`, err.message);
          }
        }
      }
      this.initialDone = true;
      // Speicherplatz für Benutzer und Admin-Übersicht (höchstens alle 15 Minuten)
      if (!this.quotaAt || Date.now() - this.quotaAt > QUOTA_INTERVAL_MS) {
        this.quotaAt = Date.now();
        this.updateQuota(c).catch((err) => this.log('Quota:', err.message));
      }
      if (first || this.status !== 'ok') await this.setStatus('ok');
      else db.query('UPDATE mail_accounts SET last_sync = now() WHERE id = $1', [this.id]).catch(() => {});
    } catch (err) {
      this.log('Sync fehlgeschlagen:', err.message);
      const msg = friendlyError(err, { kind: 'imap', port: this.account.imap_port, security: this.account.imap_security });
      await this.setStatus('error', msg);
    }
  }

  /**
   * Belegten Speicher ermitteln: bevorzugt über IMAP QUOTA (z. B. Dovecot mit Quota-Plugin),
   * sonst Schätzung aus dem lokalen Index (Ø Grösse je Ordner × Anzahl Nachrichten laut Server).
   */
  async updateQuota(c) {
    let used = null;
    let limit = null;
    let source = null;
    try {
      const q = typeof c.getQuota === 'function' ? await c.getQuota('INBOX') : null;
      const st = q && q.storage;
      const usage = st ? (st.usage ?? st.used) : undefined; // imapflow: Bytes
      if (st && usage !== undefined && usage !== null && Number.isFinite(Number(usage))) {
        used = Number(usage);
        limit = Number.isFinite(Number(q.storage.limit)) && Number(q.storage.limit) > 0 ? Number(q.storage.limit) : null;
        source = 'quota';
      }
    } catch (err) {
      this.log('QUOTA nicht verfügbar:', err.message);
    }
    if (source === null) {
      const r = await db.one(
        `SELECT coalesce(sum(CASE WHEN x.n > 0 THEN x.bytes::numeric / x.n * greatest(x.total, x.n) ELSE 0 END), 0)::bigint AS est
           FROM (SELECT f.id, f.total, count(m.id) AS n, coalesce(sum(m.size), 0) AS bytes
                   FROM folders f LEFT JOIN messages m ON m.folder_id = f.id
                  WHERE f.account_id = $1 GROUP BY f.id, f.total) x`, [this.id]);
      used = Number(r ? r.est : 0);
      source = 'estimate';
    }
    await db.query(
      `UPDATE mail_accounts SET quota_used = $2, quota_limit = $3, quota_source = $4, quota_checked_at = now() WHERE id = $1`,
      [this.id, used, limit, source]);
    hub.send(this.userId, { t: 'quota', accountId: this.id, used, limit, source, checkedAt: new Date().toISOString() });
    return { used, limit, source };
  }

  /** Speicherplatz sofort abfragen (z. B. nach „Papierkorb leeren“ oder per Knopf) */
  refreshQuota() {
    return this.enqueue(async () => {
      const c = await this.client();
      this.quotaAt = Date.now();
      return this.updateQuota(c);
    });
  }

  async syncFolderList(c, { verified = false } = {}) {
    const LIST_OPTS = { statusQuery: { messages: true, unseen: true, uidNext: true, uidValidity: true, highestModseq: true } };
    let list = await c.list(LIST_OPTS);
    if (!verified) {
      // Fehlen bisher bekannte Ordner, mit einer frischen Verbindung gegenprüfen, bevor sie gelöscht werden:
      // nach einer Migration kann eine alte Verbindung noch den alten (leeren) Stand zeigen.
      const known = (await db.many('SELECT path FROM folders WHERE account_id = $1', [this.id])).map((r) => r.path);
      const seen = new Set(list.map((e) => e.path));
      const missing = known.filter((p) => !seen.has(p));
      if (missing.length) {
        let fresh = null;
        try {
          fresh = await this.connectFresh();
          const list2 = await fresh.list(LIST_OPTS);
          const seen2 = new Set(list2.map((e) => e.path));
          if (missing.some((p) => seen2.has(p))) {
            this.log(`Ordnerliste der bisherigen Verbindung veraltet (${missing.length} Ordner fehlten) – neu verbunden`);
            if (c === this.cmd) { this.useCmd(fresh); fresh = null; }
            list = list2;
            // IDLE-Verbindung ebenfalls erneuern
            if (this.idle) { const ic = this.idle; ic._wmRecycle = true; ic.logout().catch(() => { try { ic.close(); } catch (_) { /* ignore */ } }); }
          }
        } catch (err) {
          this.log('Gegenprüfung der Ordnerliste:', err.message);
          // Im Zweifel nichts löschen
          const folders = await db.many('SELECT * FROM folders WHERE account_id = $1', [this.id]);
          return { folders, statuses: new Map(list.filter((e) => e.status).map((e) => [e.path, e.status])), partial: true };
        } finally {
          if (fresh) fresh.logout().catch(() => { try { fresh.close(); } catch (_) { /* ignore */ } });
        }
      }
    }
    const statuses = new Map();
    const paths = [];
    let structural = false;
    // Nur neue oder geänderte Ordner schreiben – der Abgleich läuft alle paar Minuten für jedes Konto
    const existing = new Map((await db.many(
      'SELECT path, name, delimiter, parent_path, special_use, selectable, subscribed FROM folders WHERE account_id = $1',
      [this.id])).map((r) => [r.path, r]));
    for (const e of list) {
      const flags = e.flags instanceof Set ? e.flags : new Set(e.flags || []);
      const selectable = !flags.has('\\Noselect') && !flags.has('\\NonExistent');
      const v = {
        name: e.name, delimiter: e.delimiter || null, parent_path: e.parentPath || null,
        special_use: guessSpecialUse(e), selectable, subscribed: e.subscribed !== false,
      };
      const old = existing.get(e.path);
      const changed = !old || Object.keys(v).some((k) => (old[k] ?? null) !== (v[k] ?? null));
      if (changed) {
        await db.query(
          `INSERT INTO folders (account_id, path, name, delimiter, parent_path, special_use, selectable, subscribed)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (account_id, path) DO UPDATE
             SET name = EXCLUDED.name, delimiter = EXCLUDED.delimiter, parent_path = EXCLUDED.parent_path,
                 special_use = EXCLUDED.special_use, selectable = EXCLUDED.selectable, subscribed = EXCLUDED.subscribed`,
          [this.id, e.path, v.name, v.delimiter, v.parent_path, v.special_use, v.selectable, v.subscribed]);
        structural = true;
      }
      paths.push(e.path);
      if (e.status) statuses.set(e.path, e.status);
    }
    const del = await db.query('DELETE FROM folders WHERE account_id = $1 AND NOT (path = ANY($2::text[]))', [this.id, paths]);
    if (del.rowCount) structural = true;
    if (structural) hub.send(this.userId, { t: 'folders', accountId: this.id });
    const folders = await db.many('SELECT * FROM folders WHERE account_id = $1', [this.id]);
    return { folders, statuses };
  }

  async syncFolder(path) {
    const c = await this.client();
    const folder = await db.one('SELECT * FROM folders WHERE account_id = $1 AND path = $2', [this.id, path]);
    if (!folder || !folder.selectable) return;
    const isInbox = folder.special_use === '\\Inbox';
    const prevUidNext = folder.uidnext ? Number(folder.uidnext) : null;

    let changed = false;
    let toFetch = [];
    let minUid = folder.min_synced_uid;
    let mbInfo;

    let lock = await c.getMailboxLock(path);
    try {
      // Ist der Ordner auf dieser Verbindung schon ausgewählt (z. B. zweite Mail kurz nach der ersten),
      // kennt der Server-„Blick“ neue Nachrichten erst nach einem Abgleich: NOOP holt sie herein,
      // sonst liefert SEARCH die gerade eingetroffene Mail noch nicht.
      try { await c.noop(); } catch (_) { /* ignore */ }
      const mb = c.mailbox;
      const uidValidity = mb.uidValidity != null ? String(mb.uidValidity) : null;
      if (folder.uidvalidity != null && uidValidity && String(folder.uidvalidity) !== uidValidity) {
        await db.query('DELETE FROM messages WHERE folder_id = $1', [folder.id]);
        minUid = null;
        folder.highestmodseq = null;
        changed = true;
      }
      const serverUids = mb.exists ? ((await c.search({ all: true }, { uid: true })) || []) : [];
      serverUids.sort((a, b) => a - b);
      const serverSet = new Set(serverUids);
      const localRows = await db.many('SELECT uid FROM messages WHERE folder_id = $1', [folder.id]);
      const localSet = new Set(localRows.map((r) => Number(r.uid)));

      // 1) Gelöschte Nachrichten entfernen
      const gone = [...localSet].filter((u) => !serverSet.has(u));
      if (gone.length) {
        await db.query('DELETE FROM messages WHERE folder_id = $1 AND uid = ANY($2::bigint[])', [folder.id, gone]);
        gone.forEach((u) => localSet.delete(u));
        changed = true;
      }

      // 2) Neue Nachrichten bestimmen
      if (minUid == null) {
        const windowUids = serverUids.slice(-config.syncInitialMessages);
        minUid = windowUids.length ? windowUids[0] : (mb.uidNext || 1);
        toFetch = windowUids.filter((u) => !localSet.has(u));
      } else {
        toFetch = serverUids.filter((u) => u >= minUid && !localSet.has(u));
      }

      // 3) Flag-Änderungen bestehender Nachrichten (CONDSTORE wenn möglich)
      if (localSet.size) {
        const modseq = mb.highestModseq ? String(mb.highestModseq) : null;
        const unchanged = modseq && folder.highestmodseq && String(folder.highestmodseq) === modseq;
        if (!unchanged) {
          const opts = { uid: true };
          if (modseq && folder.highestmodseq) opts.changedSince = BigInt(folder.highestmodseq);
          const updates = [];
          for await (const m of c.fetch(`${minUid}:*`, { uid: true, flags: true }, opts)) {
            if (localSet.has(m.uid)) updates.push({ uid: m.uid, flags: [...(m.flags || [])] });
          }
          if (await store.replaceFlags(folder.id, updates)) changed = true;
        }
      }

      // 3b) Einmalig: Anhang-Symbol bestehender Mails mit der verbesserten Erkennung neu bestimmen
      if ((folder.attach_rev || 0) < ATTACH_REV && localSet.size) {
        try {
          if (await this.recheckAttachments(c, folder)) changed = true;
        } catch (err) {
          console.warn(`[imap ${this.id}] Anhang-Prüfung ${path}: ${err.message}`);
        }
      }

      // 3c) Einmalig: Eingangszeit (INTERNALDATE) für ältere, schon gespeicherte Mails nachtragen
      if (localSet.size) {
        try {
          if (await this.backfillReceived(c, folder)) changed = true;
        } catch (err) {
          console.warn(`[imap ${this.id}] Eingangszeit ${path}: ${err.message}`);
        }
      }

      const unseenUids = mb.exists ? ((await c.search({ seen: false }, { uid: true })) || []) : [];
      const maxUid = serverUids.length ? serverUids[serverUids.length - 1] : 0;
      mbInfo = {
        uidValidity,
        // UIDNEXT der Auswahl kann veraltet sein – nie kleiner als die höchste bekannte UID + 1
        uidNext: Math.max(Number(mb.uidNext) || 0, maxUid + 1) || null,
        highestModseq: mb.highestModseq ? String(mb.highestModseq) : null,
        total: Math.max(mb.exists || 0, serverUids.length),
        unseen: unseenUids.length,
      };
    } finally {
      lock.release();
    }

    await db.query(
      `UPDATE folders SET uidvalidity = $2, uidnext = $3, highestmodseq = $4, total = $5, unseen = $6,
                          min_synced_uid = $7, last_sync = now() WHERE id = $1`,
      [folder.id, mbInfo.uidValidity, mbInfo.uidNext, mbInfo.highestModseq, mbInfo.total, mbInfo.unseen, minUid]);

    // 4) Neue Nachrichten laden – neueste zuerst, Lock pro Paket freigeben
    const newForNotify = [];
    const batches = chunk(toFetch.slice().reverse(), 100);
    for (const batch of batches) {
      if (this.stopped) return;
      const fetched = [];
      lock = await c.getMailboxLock(path);
      try {
        for await (const m of c.fetch(uidRange(batch), FETCH_QUERY, { uid: true })) fetched.push(m);
      } finally {
        lock.release();
      }
      await store.insertMessages(this.id, folder.id, fetched);
      changed = true;
      if (isInbox && prevUidNext) {
        for (const m of fetched) {
          if (m.uid >= prevUidNext && !(m.flags && m.flags.has && m.flags.has('\\Seen'))) {
            const from = (m.envelope && m.envelope.from && m.envelope.from[0]) || {};
            newForNotify.push({ subject: (m.envelope && m.envelope.subject) || '', from: from.name || from.address || '' });
          }
        }
      }
      if (batches.length > 1) this.emitFolder(folder.id, mbInfo, true, []);
    }

    if (changed || folder.unseen !== mbInfo.unseen || folder.total !== mbInfo.total) {
      this.emitFolder(folder.id, mbInfo, changed, newForNotify);
    }
    // Sicherheitsnetz: meldet die IDLE-Verbindung mehr Nachrichten als eben gesehen, gleich nochmals abgleichen
    const idleMb = isInbox && this.idle && this.idle.mailbox;
    if (idleMb && Number(idleMb.exists) > mbInfo.total && !this.stopped) this.scheduleFolderSync(path, 1500);
  }

  /** Eingangszeit für Mails ohne received_at vom Server holen (je Durchlauf höchstens 5000). → true bei Änderungen */
  async backfillReceived(c, folder) {
    const rows = await db.many('SELECT uid FROM messages WHERE folder_id = $1 AND received_at IS NULL LIMIT 5000', [folder.id]);
    if (!rows.length) return false;
    const now = Date.now();
    let n = 0;
    for (const part of chunk(rows.map((r) => Number(r.uid)).sort((a, b) => a - b), 500)) {
      const vals = [];
      for await (const m of c.fetch(uidRange(part), { uid: true, internalDate: true }, { uid: true })) {
        const d = m.internalDate instanceof Date && !isNaN(m.internalDate) && m.internalDate.getTime() <= now + 3600000 ? m.internalDate : null;
        if (d) vals.push({ uid: m.uid, d: d.toISOString() });
      }
      if (vals.length) {
        await db.query(
          `UPDATE messages m SET received_at = v.d::timestamptz
             FROM jsonb_to_recordset($2::jsonb) AS v(uid bigint, d text)
            WHERE m.folder_id = $1 AND m.uid = v.uid AND m.received_at IS NULL`,
          [folder.id, JSON.stringify(vals)]);
        n += vals.length;
      }
      // Nicht abrufbare (z. B. inzwischen gelöschte) nicht endlos erneut versuchen
      await db.query('UPDATE messages SET received_at = coalesce(date, now()) WHERE folder_id = $1 AND uid = ANY($2::bigint[]) AND received_at IS NULL', [folder.id, part]);
    }
    if (n) console.log(`[imap ${this.id}] ${folder.path}: Eingangszeit für ${n} Mail(s) nachgetragen`);
    return n > 0;
  }

  /** Bestehende Mails mit Anhang-Symbol neu prüfen (nur Struktur laden, kein Inhalt). → true, wenn sich etwas geändert hat */
  async recheckAttachments(c, folder) {
    const rows = await db.many('SELECT uid FROM messages WHERE folder_id = $1 AND has_attachments', [folder.id]);
    const clear = [];
    for (const part of chunk(rows.map((r) => Number(r.uid)).sort((a, b) => a - b), 500)) {
      for await (const m of c.fetch(uidRange(part), { uid: true, bodyStructure: true }, { uid: true })) {
        if (!hasAttachments(m.bodyStructure)) clear.push(m.uid);
      }
    }
    if (clear.length) {
      await db.query('UPDATE messages SET has_attachments = false WHERE folder_id = $1 AND uid = ANY($2::bigint[])', [folder.id, clear]);
    }
    await db.query('UPDATE folders SET attach_rev = $2 WHERE id = $1', [folder.id, ATTACH_REV]);
    if (clear.length) console.log(`[imap ${this.id}] ${folder.path}: Anhang-Symbol bei ${clear.length} Mail(s) korrigiert`);
    return clear.length > 0;
  }

  emitFolder(folderId, info, changed, newMessages) {
    hub.send(this.userId, {
      t: 'folder', accountId: this.id, folderId, total: info.total, unseen: info.unseen, changed, newMessages,
    });
  }

  /** Lädt ältere Nachrichten (vor dem bisherigen Sync-Fenster) nach. */
  loadOlder(path, count = 500) {
    return this.enqueue(async () => {
      const c = await this.client();
      const folder = await db.one('SELECT * FROM folders WHERE account_id = $1 AND path = $2', [this.id, path]);
      if (!folder || folder.min_synced_uid == null) return 0;
      let uids;
      let lock = await c.getMailboxLock(path);
      try {
        uids = (await c.search({ uid: `1:${Math.max(1, folder.min_synced_uid - 1)}` }, { uid: true })) || [];
      } finally { lock.release(); }
      uids = uids.filter((u) => u < folder.min_synced_uid).sort((a, b) => a - b).slice(-count);
      if (!uids.length) {
        await db.query('UPDATE folders SET min_synced_uid = 1 WHERE id = $1', [folder.id]);
        return 0;
      }
      for (const batch of chunk(uids.slice().reverse(), 100)) {
        const fetched = [];
        lock = await c.getMailboxLock(path);
        try {
          for await (const m of c.fetch(uidRange(batch), FETCH_QUERY, { uid: true })) fetched.push(m);
        } finally { lock.release(); }
        await store.insertMessages(this.id, folder.id, fetched);
      }
      await db.query('UPDATE folders SET min_synced_uid = $2 WHERE id = $1', [folder.id, uids[0]]);
      hub.send(this.userId, { t: 'folder', accountId: this.id, folderId: folder.id, total: folder.total, unseen: folder.unseen, changed: true, newMessages: [] });
      return uids.length;
    });
  }

  // ------------------------------------------------------------------ Aktionen

  async withMailbox(path, fn) {
    const c = await this.client();
    const lock = await c.getMailboxLock(path);
    try {
      return await fn(c);
    } finally {
      lock.release();
    }
  }

  async fetchSource(path, uid) {
    return this.withMailbox(path, async (c) => {
      const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
      if (!m || !m.source) {
        const err = new Error('Nachricht nicht mehr auf dem Server vorhanden');
        err.status = 404;
        throw err;
      }
      return m.source;
    });
  }

  async setFlags(path, uids, flags, add) {
    if (!uids.length) return;
    await this.withMailbox(path, (c) => (add
      ? c.messageFlagsAdd(uidRange(uids), flags, { uid: true })
      : c.messageFlagsRemove(uidRange(uids), flags, { uid: true })));
    this.scheduleFolderSync(path, 1500);
  }

  async move(path, uids, dest) {
    if (!uids.length) return;
    await this.withMailbox(path, (c) => c.messageMove(uidRange(uids), dest, { uid: true }));
    this.scheduleFolderSync(path, 200);
    this.scheduleFolderSync(dest, 500);
  }

  async copy(path, uids, dest) {
    if (!uids.length) return;
    await this.withMailbox(path, (c) => c.messageCopy(uidRange(uids), dest, { uid: true }));
    this.scheduleFolderSync(dest, 500);
  }

  async expunge(path, uids) {
    if (!uids.length) return;
    await this.withMailbox(path, (c) => c.messageDelete(uidRange(uids), { uid: true }));
    this.scheduleFolderSync(path, 200);
  }

  async append(path, raw, flags, date) {
    const c = await this.client();
    const d = date ? new Date(date) : null;
    const res = await c.append(path, raw, flags, d && !isNaN(d) ? d : new Date());
    this.scheduleFolderSync(path, 300);
    return res || {};
  }

  /** Ordner anlegen und gleich in die Ordnerliste übernehmen → Datenbank-Zeile des neuen Ordners */
  async createFolder(path) {
    const c = await this.client();
    const r = await c.mailboxCreate(path);
    const real = (r && r.path) || path;
    await c.mailboxSubscribe(real).catch(() => {});
    // Ordnerliste sofort abgleichen (nicht erst beim nächsten Sync), damit der Ordner gleich erscheint
    await this.syncFolderList(c);
    const row = await db.one('SELECT * FROM folders WHERE account_id = $1 AND path = $2', [this.id, real]);
    this.scheduleFullSync();
    return row;
  }

  async renameFolder(path, newPath) {
    const c = await this.client();
    await c.mailboxRename(path, newPath);
    await c.mailboxSubscribe(newPath).catch(() => {});
    await this.syncFolderList(c);
    this.scheduleFullSync();
  }

  async deleteFolder(path) {
    const c = await this.client();
    await c.mailboxDelete(path);
    this.scheduleFullSync();
  }
}

/** Verbindungstest ohne Worker (für das Konto-Formular). */
async function testImap(account) {
  const c = new ImapFlow({ ...imapOptions(account), connectionTimeout: 15000 });
  c.on('error', () => {});
  try {
    await c.connect();
    const list = await c.list();
    await c.logout();
    return { ok: true, folders: list.length };
  } catch (err) {
    try { c.close(); } catch (_) { /* ignore */ }
    return { ok: false, error: friendlyError(err, { kind: 'imap', port: account.imap_port, security: account.imap_security }) };
  }
}

module.exports = { AccountWorker, testImap };
