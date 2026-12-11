/* Real-time, multi-device sync for the OTS Calculator's shared working
   fields (Alok's request, 2026-12-04): 8-10 Recovery Officers all use this
   app on their own phone/laptop/desktop, all through the same single PIN --
   no per-user login. Before this, OTS Amount and the One Pager's 5
   narrative fields (Purpose of Loan, Property Details, Staff
   Accountability, Recovery Action Taken, Reason for Compromise) were saved
   to each device's own localStorage only (see OTS_AMOUNTS_KEY/ONE_PAGER_KEY
   in js/app.js) -- one officer's entry was invisible to every other
   officer's device until Alok republished. Alok wants these shared
   instantly across every device, "jaise Excel 365 ka realtime save", each
   entry tagged with WHO entered it.

   Firebase Firestore is the backing store (Alok created the free "Spark"
   project himself, 2026-12-04, since this session can't create cloud
   accounts on anyone's behalf) -- one document per account number in the
   "otsWork" collection, each field stored as {value, by, at} so every
   viewer can show both the live value and its attribution. Anonymous
   Firebase Auth (no visible login, just a background sign-in) gates the
   Firestore security rules against the open internet finding this app's
   public Firebase config and writing/reading freely -- it does NOT
   identify which specific officer is on a device; that's the separate,
   purely-local "person name" below.

   "Person name" is NOT a real account -- it's a per-device label (asked
   once, stored in this device's own localStorage) that gets attached to
   every write this device makes, so a Loan Table showing "OTS Amount --
   last entered by Ramesh, 2 min ago" is just going on whatever name was
   typed in on that device. It is not verified, not authenticated, and
   anyone can change it (Settings -> stored in localStorage key below) --
   same trust model as the single shared PIN, intentionally lightweight
   for 8-10 known colleagues, not a security boundary. */
(function () {
  const PERSON_NAME_KEY = 'upgb-person-name';
  // Public by Firebase's own design -- see https://firebase.google.com/docs/projects/api-keys :
  // "unlike how API keys are typically used, API keys for Firebase services
  // are not used to control access to backend resources; that can only be
  // done with Firebase Security Rules". Safe to ship in client JS / commit
  // to the repo, exactly like every other Firebase web app's config.
  const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDzhWKvO0cZLkwGhRxkibvkH0YiW_XEDd8",
    authDomain: "upgb-ots-dashboard.firebaseapp.com",
    projectId: "upgb-ots-dashboard",
    storageBucket: "upgb-ots-dashboard.firebasestorage.app",
    messagingSenderId: "1023665412689",
    appId: "1:1023665412689:web:6e16a36e4d9e6ca12c7670"
  };
  const SDK_VERSION = '10.14.1';
  const SDK_BASE = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';

  const __vendorScriptPromises = {};
  function loadVendorScript(src) {
    if (!__vendorScriptPromises[src]) {
      __vendorScriptPromises[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = () => resolve();
        s.onerror = () => { delete __vendorScriptPromises[src]; reject(new Error('Failed to load ' + src)); };
        document.head.appendChild(s);
      });
    }
    return __vendorScriptPromises[src];
  }

  let __readyPromise = null;
  let __db = null;
  // Firestore doc IDs can't contain '/', and a handful of real account
  // numbers in this app's own data have been seen with stray whitespace --
  // normalized the same defensive way acctNo is normalized elsewhere
  // (String(), trimmed) before using it as a path segment.
  function docIdFor(acctNo) { return String(acctNo).trim().replace(/\//g, '_'); }

  function ensureReady() {
    if (__readyPromise) return __readyPromise;
    __readyPromise = loadVendorScript(SDK_BASE + 'firebase-app-compat.js')
      .then(() => Promise.all([
        loadVendorScript(SDK_BASE + 'firebase-firestore-compat.js'),
        loadVendorScript(SDK_BASE + 'firebase-auth-compat.js'),
      ]))
      .then(() => {
        const app = firebase.initializeApp(FIREBASE_CONFIG);
        __db = firebase.firestore(app);
        return firebase.auth(app).signInAnonymously();
      })
      .then(() => __db);
    return __readyPromise;
  }

  function getPersonName() {
    try { return (localStorage.getItem(PERSON_NAME_KEY) || '').trim(); } catch (e) { return ''; }
  }
  function setPersonName(name) {
    try { localStorage.setItem(PERSON_NAME_KEY, String(name || '').trim()); } catch (e) { /* private mode / quota */ }
  }

  // A borrower can have several linked loan accounts open on screen at
  // once (the Loan Table's own multi-slot layout), each with its own OTS
  // Amount column -- AND, independently, the SAME account's document can
  // have more than one on-screen listener at a time (the Loan Table's own
  // OTS Amount cell, plus the One Pager modal's narrative fields, both
  // watching the same account simultaneously when both happen to be open).
  // So this is a small pub-sub multiplexer, not a single callback slot:
  // one real Firestore listener per account (__subs[key].unsub), fanning
  // out to every caller's own callback (__subs[key].callbacks) -- opening
  // a second watcher on an already-watched account costs no extra
  // Firestore reads, it just adds another callback to the same fan-out.
  // watchAccount() returns an unsubscribe function for THAT ONE callback;
  // the underlying Firestore listener itself is only torn down once every
  // caller watching that account has unsubscribed. stopWatchingAll() is
  // the blunt "tear down everything" version, used when the whole detail
  // pane closes.
  const __subs = {};
  function watchAccount(acctNo, onUpdate) {
    const key = docIdFor(acctNo);
    if (!__subs[key]) __subs[key] = { callbacks: [], unsub: null, lastData: undefined };
    const sub = __subs[key];
    sub.callbacks.push(onUpdate);
    if (sub.lastData !== undefined) onUpdate(sub.lastData); // late joiner gets the latest known state immediately
    if (!sub.unsub) {
      sub.unsub = 'pending'; // placeholder so a second watchAccount() call before the SDK loads doesn't attach twice
      ensureReady().then((db) => {
        if (!__subs[key] || __subs[key] !== sub) return; // torn down before the SDK finished loading
        sub.unsub = db.collection('otsWork').doc(key).onSnapshot(
          (doc) => { const data = doc.exists ? doc.data() : {}; sub.lastData = data; sub.callbacks.forEach((cb) => cb(data)); },
          (err) => console.error('UPGBSync.watchAccount', err)
        );
      });
    }
    return function unwatch() {
      const idx = sub.callbacks.indexOf(onUpdate);
      if (idx >= 0) sub.callbacks.splice(idx, 1);
      if (!sub.callbacks.length) {
        if (typeof sub.unsub === 'function') sub.unsub();
        delete __subs[key];
      }
    };
  }
  // The latest known data for an account without waiting on a fresh
  // snapshot -- used to resync a field the moment it loses focus. A field
  // being actively typed into skips an incoming remote update (see the
  // document.activeElement guard in js/app.js) so a colleague's write
  // never overwrites someone's keystroke in progress; this is what catches
  // that field back up to the true shared value the instant the user
  // steps away, rather than leaving it stale until the NEXT remote write
  // happens to fire a new snapshot.
  function getLatestKnownData(acctNo) {
    const sub = __subs[docIdFor(acctNo)];
    return sub && sub.lastData !== undefined ? sub.lastData : null;
  }
  function stopWatchingAll() {
    Object.keys(__subs).forEach((key) => {
      if (typeof __subs[key].unsub === 'function') __subs[key].unsub();
      delete __subs[key];
    });
  }

  // Debounced per-account-per-field so a fast typist doesn't fire a write
  // on every single keystroke -- the on-screen value/derived figures still
  // update instantly (that part never touches Firestore), only the shared
  // write is held back briefly to coalesce rapid keystrokes into one write.
  const __debounceTimers = {};
  function debouncedWrite(key, fn, delayMs) {
    if (__debounceTimers[key]) clearTimeout(__debounceTimers[key]);
    __debounceTimers[key] = setTimeout(() => { delete __debounceTimers[key]; fn(); }, delayMs);
  }

  function writeOtsAmount(acctNo, value) {
    const key = 'ots:' + acctNo;
    debouncedWrite(key, () => {
      ensureReady().then((db) => {
        db.collection('otsWork').doc(docIdFor(acctNo)).set({
          otsAmount: { value: String(value || ''), by: getPersonName() || 'Unknown', at: firebase.firestore.FieldValue.serverTimestamp() }
        }, { merge: true }).catch((err) => console.error('UPGBSync.writeOtsAmount', err));
      });
    }, 500);
  }

  // One Pager fields are saved as a single unit (on "Generate One Pager",
  // not per-keystroke -- see onePagerReadFields() in js/app.js), so no
  // debounce needed here; this fires once per Generate click.
  function writeOnePager(acctNo, fields) {
    ensureReady().then((db) => {
      db.collection('otsWork').doc(docIdFor(acctNo)).set({
        onePager: Object.assign({}, fields, { by: getPersonName() || 'Unknown', at: firebase.firestore.FieldValue.serverTimestamp() })
      }, { merge: true }).catch((err) => console.error('UPGBSync.writeOnePager', err));
    });
  }

  // Relative-time label for an attribution line ("Ramesh · 2 min ago").
  // Firestore serverTimestamp() resolves to null for one brief instant on
  // the WRITING device itself (the pending-write snapshot, before the
  // server round-trip lands) -- treated as "just now" rather than crashing
  // on a null .toDate().
  function timeAgo(firestoreTimestamp) {
    if (!firestoreTimestamp || typeof firestoreTimestamp.toDate !== 'function') return 'just now';
    const ms = Date.now() - firestoreTimestamp.toDate().getTime();
    if (ms < 60000) return 'just now';
    if (ms < 3600000) return Math.floor(ms / 60000) + ' min ago';
    if (ms < 86400000) return Math.floor(ms / 3600000) + ' hr ago';
    return Math.floor(ms / 86400000) + ' day(s) ago';
  }

  // BDWO Claimed/Finacle/HO Reporting, all scoped per calendar month
  // (Alok's request, 2026-12-11: "har month ki HO ki file alag hoti hai,
  // sare accounts bhi alag hote hain" -- each month is its own closed
  // reconciliation, switchable so a past month can still be checked and
  // corrected, not just the current one). Everything for one month lives
  // under one Firestore doc, "bdwoMonths/{month}" (month = "YYYY-MM"):
  // claims in its "claims" subcollection (one doc per account, exactly
  // the per-account/per-field model from the 2026-12-10 pivot, just with
  // month as an extra path segment), BDWO (Finacle)/HO Reporting as two
  // single-blob docs in its "meta" subcollection ("finacle"/
  // "hoReporting"), replaced wholesale each paste/upload same as before.
  // Watchers below always tear down any previous month's listener before
  // starting the new one -- switching months is a normal, expected
  // action here, not an edge case to guard against.
  let __bdwoClaimsUnsub = null;
  let __bdwoClaimsWatchedMonth = null;
  function watchBdwoClaims(month, onUpdate) {
    ensureReady().then((db) => {
      if (__bdwoClaimsUnsub && __bdwoClaimsWatchedMonth === month) return;
      if (__bdwoClaimsUnsub) __bdwoClaimsUnsub();
      __bdwoClaimsWatchedMonth = month;
      __bdwoClaimsUnsub = db.collection('bdwoMonths').doc(month).collection('claims').onSnapshot(
        (qs) => {
          const map = {};
          qs.forEach((doc) => { map[doc.id] = doc.data(); });
          onUpdate(map);
        },
        (err) => console.error('UPGBSync.watchBdwoClaims:' + month, err)
      );
    });
    return function unwatch() {
      if (__bdwoClaimsUnsub) { __bdwoClaimsUnsub(); __bdwoClaimsUnsub = null; __bdwoClaimsWatchedMonth = null; }
    };
  }
  // Partial, merged writes (set+merge, never overwrites fields the caller
  // didn't pass) -- same debounce convention as writeOtsAmount so a fast
  // typist doesn't spam Firestore on every keystroke, but keyed per
  // MONTH+ACCOUNT+FIELD, not just per account: a BDWO claim row has
  // several independently-editable cells (Amount, Date, Remark, Pending
  // For, Outstanding), and debouncedWrite() cancels whatever's already
  // pending under the same key -- a single per-account key meant editing
  // Amount then tabbing straight into Date within the 500ms window
  // cancelled Amount's own pending write entirely before it ever reached
  // Firestore. That silently lost the Amount edit the moment the next
  // live snapshot arrived and "corrected" the UI back down to what
  // Firestore actually has on file (which never included the cancelled
  // write) -- caught by tracing a real add-amount/add-date/add-remark
  // sequence end to end, not by inspection; the amount visibly reverted
  // a few hundred ms after typing it. `immediate` skips the debounce
  // (used when creating a brand-new claim row) AND returns the write's
  // own promise, so the caller can roll back its optimistic UI update
  // and tell the admin if the write never actually reached Firestore
  // (e.g. a security-rules gap) -- a debounced keystroke write still
  // just logs on failure, same as writeOtsAmount already does, since
  // surfacing every stray keystroke failure would be noisy.
  function writeBdwoClaim(month, acctNo, fields, immediate) {
    const key = docIdFor(acctNo);
    const fire = () => ensureReady().then((db) => db.collection('bdwoMonths').doc(month).collection('claims').doc(key).set(
      Object.assign({}, fields, { by: getPersonName() || 'Unknown', at: firebase.firestore.FieldValue.serverTimestamp() }),
      { merge: true }
    ));
    if (immediate) return fire().catch((err) => { console.error('UPGBSync.writeBdwoClaim', err); throw err; });
    const fieldKey = Object.keys(fields).join(',');
    debouncedWrite('bdwo:' + month + ':' + key + ':' + fieldKey, () => { fire().catch((err) => console.error('UPGBSync.writeBdwoClaim', err)); }, 500);
  }
  function deleteBdwoClaim(month, acctNo) {
    ensureReady().then((db) => {
      db.collection('bdwoMonths').doc(month).collection('claims').doc(docIdFor(acctNo)).delete().catch((err) => console.error('UPGBSync.deleteBdwoClaim', err));
    });
  }

  // BDWO (Finacle)/HO Reporting -- each one whole-document blob per month,
  // replaced wholesale on every paste/upload (same "latest snapshot wins"
  // semantics as before), living in that month's own "meta" subcollection
  // (docId "finacle" or "hoReporting") so clearing or re-uploading one
  // month never touches any other month's data.
  let __bdwoMetaUnsubs = {}; // key = month + ':' + docId
  function watchBdwoMeta(month, docId, onUpdate) {
    const watchKey = month + ':' + docId;
    ensureReady().then((db) => {
      if (__bdwoMetaUnsubs[watchKey]) return;
      __bdwoMetaUnsubs[watchKey] = db.collection('bdwoMonths').doc(month).collection('meta').doc(docId).onSnapshot(
        (doc) => onUpdate(doc.exists ? doc.data() : null),
        (err) => console.error('UPGBSync.watchBdwoMeta:' + watchKey, err)
      );
    });
    return function unwatch() {
      if (__bdwoMetaUnsubs[watchKey]) { __bdwoMetaUnsubs[watchKey](); delete __bdwoMetaUnsubs[watchKey]; }
    };
  }
  function writeBdwoMeta(month, docId, data) {
    return ensureReady().then((db) => db.collection('bdwoMonths').doc(month).collection('meta').doc(docId).set(
      Object.assign({}, data, { by: getPersonName() || 'Unknown', at: firebase.firestore.FieldValue.serverTimestamp() })
    )).catch((err) => { console.error('UPGBSync.writeBdwoMeta:' + month + ':' + docId, err); throw err; });
  }

  window.UPGBSync = {
    ensureReady, getPersonName, setPersonName,
    watchAccount, stopWatchingAll, getLatestKnownData,
    writeOtsAmount, writeOnePager,
    watchBdwoClaims, writeBdwoClaim, deleteBdwoClaim,
    watchBdwoMeta, writeBdwoMeta,
    timeAgo,
  };
})();
