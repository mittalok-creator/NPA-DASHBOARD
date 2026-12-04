/* Login screen — split access panel (branded hero + PIN entry). */
(function () {
  const CORRECT_PIN = '9269';
  const screen = document.getElementById('splashScreen');
  if (!screen || screen.classList.contains('skip')) return;

  // Temporary Access PIN (Alok's request, 2026-12-01 -- replaces the old
  // one-off hardcoded TEMP_PIN/TEMP_PIN_EXPIRES pair from 2026-09-10):
  // Settings -> Update Data -> Access -> "Temporary Access PIN" now lets
  // Alok set this himself (a 4-digit PIN + a start/end date, both
  // inclusive) without any code change or redeploy -- see
  // saveTempAccess()/clearTempAccess() in js/app.js. Lives in its own
  // PLAIN (unencrypted) file, data/temp-access.json, fetched here rather
  // than baked into the script, since it has to be checkable before any
  // PIN -- real or temporary -- is known. Kicked off immediately so it's
  // essentially always resolved by the time a human finishes typing 4
  // digits; a missing file (fresh deploy, nothing ever saved) or any
  // fetch/parse failure both resolve to null, i.e. "no temporary PIN set"
  // -- never blocks the real PIN from working.
  const tempAccessPromise = fetch('data/temp-access.json?t=' + Date.now())
    .then(r => r.ok ? r.json() : null)
    .then(d => (d && typeof d === 'object' && d.pin) ? d : null)
    .catch(() => null);
  function isWithinTempRange(startDate, endDate) {
    if (!startDate || !endDate) return false;
    const now = new Date();
    const start = new Date(startDate + 'T00:00:00');
    const end = new Date(endDate + 'T23:59:59');
    return now >= start && now <= end;
  }
  async function isValidPin(v) {
    if (v === CORRECT_PIN) return true;
    const temp = await tempAccessPromise;
    return !!(temp && v === temp.pin && isWithinTempRange(temp.startDate, temp.endDate));
  }

  // Greets a returning user by their saved person-name (Alok's request,
  // 2026-12-04 -- a companion to the cross-device sync feature's "Your
  // Name" label). Reads the raw localStorage key directly rather than
  // going through UPGBSync.getPersonName() -- js/firebase-sync.js loads
  // AFTER this script in index.html, so window.UPGBSync wouldn't exist
  // yet at this point; the key itself ('upgb-person-name') is simple
  // enough to duplicate here without that dependency. No name saved yet
  // (first-ever visit, or "Skip for Now" was used) just leaves the
  // generic "Welcome" already in the markup.
  try {
    const personName = (localStorage.getItem('upgb-person-name') || '').trim();
    const welcomeEl = document.querySelector('.splash-welcome');
    if (personName && welcomeEl) welcomeEl.textContent = 'Welcome, ' + personName;
  } catch (e) {}

  const wrap = document.getElementById('splashPinWrap');
  const errorEl = document.getElementById('splashPinError');
  const cellsEl = document.getElementById('splashPinCells');
  const padEl = document.getElementById('splashPad');
  const loginBtn = document.getElementById('splashLoginBtn');
  if (!wrap || !cellsEl || !padEl) return;

  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const cells = Array.from(cellsEl.querySelectorAll('.splash-cell'));
  let value = '';
  let locked = false; // true while a wrong PIN is shaking, or after unlock

  function paint() {
    cells.forEach((c, i) => {
      c.textContent = value[i] ? '•' : '';
      c.classList.toggle('filled', !!value[i]);
    });
  }
  function setError(text, ok) {
    errorEl.textContent = text || ' ';
    errorEl.classList.toggle('ok', !!ok);
  }
  // Alok's request, 2026-10-07: every real PIN entry should force a hard
  // refresh, so a long-open tab can never keep running whatever JS/CSS it
  // happened to load before the latest deploy (the exact failure shape
  // behind an earlier "Application Form generating twice" investigation --
  // the fix for that bug was real, but a stale tab that never reloads
  // would still be running the pre-fix code indefinitely). Clears every
  // Cache Storage entry except the dedicated offline-data cache (so
  // "work offline once data has loaded once" -- Alok's own separate,
  // standing request -- survives this), then reloads the page outright.
  // sessionStorage's 'upgb-splash-unlocked' flag is already set by the
  // time this runs, so the reload lands straight back in the app (the
  // inline guard in index.html skips the splash screen on a reload once
  // that flag is present) -- it does not ask for the PIN a second time.
  function hardRefreshAfterLogin() {
    try {
      if ('caches' in window) {
        caches.keys()
          .then(names => Promise.all(names.filter(n => n !== 'upgb-ots-data').map(n => caches.delete(n))))
          .catch(() => {})
          .then(() => location.reload());
        return;
      }
    } catch (e) {}
    location.reload();
  }
  function unlock() {
    locked = true;
    setError('Verified', true);
    try {
      sessionStorage.setItem('upgb-splash-unlocked', '1');
      // Always the real PIN, even when unlock happened via TEMP_PIN --
      // data/latest.json etc. (see js/app.js) are encrypted against
      // CORRECT_PIN only, so a temporary/guest PIN must still hand back a
      // key that actually decrypts, not the guest PIN itself.
      sessionStorage.setItem('upgb-splash-pin', CORRECT_PIN);
    } catch (e) {}
    // app.js's data fetch needs the PIN to decrypt data/latest.json, but
    // app.js finishes executing (and would otherwise kick off that fetch)
    // well before a human finishes typing 4 digits here -- this event is
    // how app.js knows to wait for an actual unlock instead of racing it
    // (see its own listener, registered only when no PIN is in
    // sessionStorage yet at startup). Harmless that this fires even
    // though a reload is coming right behind it -- nothing meaningful
    // depends on it finishing before hardRefreshAfterLogin() navigates
    // away.
    try { window.dispatchEvent(new CustomEvent('upgb-pin-unlocked')); } catch (e) {}
    setTimeout(() => {
      screen.classList.add('unlocked');
      setTimeout(hardRefreshAfterLogin, 700);
    }, reduceMotion ? 0 : 350);
  }
  function reject() {
    locked = true;
    setError('Incorrect PIN. Please try again.');
    wrap.classList.add('shake');
    setTimeout(() => {
      wrap.classList.remove('shake');
      value = ''; paint(); locked = false;
    }, 420);
  }
  function shakeIncomplete() {
    wrap.classList.add('shake');
    setTimeout(() => wrap.classList.remove('shake'), 420);
  }
  async function submit() {
    if (locked || value.length !== 4) { shakeIncomplete(); return; }
    locked = true;
    if (await isValidPin(value)) unlock(); else reject();
  }
  function push(d) {
    if (locked || value.length >= 4) return;
    setError('');
    value += d;
    paint();
    if (value.length === 4) setTimeout(submit, 170);
  }
  function back() {
    if (locked) return;
    setError('');
    value = value.slice(0, -1);
    paint();
  }

  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫'].forEach(k => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'splash-key' + (k === '⌫' || k === '' ? ' ghost' : '');
    b.textContent = k;
    if (k === '') { b.disabled = true; b.style.visibility = 'hidden'; }
    b.setAttribute('aria-label', k === '⌫' ? 'Delete last digit' : k);
    b.addEventListener('click', () => { k === '⌫' ? back() : push(k); });
    padEl.appendChild(b);
  });

  if (loginBtn) loginBtn.addEventListener('click', submit);

  // A physical keyboard still works -- the on-screen pad exists so a phone
  // does not raise its own keyboard over the sheet, not to replace typing.
  document.addEventListener('keydown', e => {
    if (screen.classList.contains('unlocked') || screen.classList.contains('skip')) return;
    if (e.key >= '0' && e.key <= '9') { e.preventDefault(); push(e.key); }
    else if (e.key === 'Backspace') { e.preventDefault(); back(); }
    else if (e.key === 'Enter') { e.preventDefault(); submit(); }
  });

  paint();
  setError('');

  // The whole splash writes itself in once, the first time it actually
  // shows (the early return above already skips all of this on a
  // session that's unlocked and hiding the screen entirely): org name,
  // title and subtitle in the hero, then "Designed and developed by" and
  // Alok's own signature below the login button -- one continuous
  // sequence, top to bottom, in DOM order. Each .splash-wipe segment's
  // clip-path is animated left-to-right, its duration scaled to how much
  // it actually holds (a longer line takes proportionally longer to
  // "write" than a short one), with a small dot riding the reveal edge.
  (function playCredit() {
    const segs = Array.from(document.querySelectorAll('.splash-wipe')).map(wipeEl => {
      const box = wipeEl.closest('.splash-linewrap, .splash-credit-sigwrap');
      const tipEl = box ? box.querySelector('.splash-pen-tip') : null;
      const chars = wipeEl.textContent ? wipeEl.textContent.length : 22; // the signature has no text of its own
      const duration = Math.max(600, chars * 32);
      return { wipeEl, tipEl, duration };
    });
    if (reduceMotion) {
      segs.forEach(seg => seg.wipeEl.classList.add('play'));
      return;
    }
    let t = 260; // small delay so it starts just after the splash itself has appeared
    segs.forEach(seg => {
      seg.wipeEl.style.animationDuration = seg.duration + 'ms';
      if (seg.tipEl) seg.tipEl.style.animationDuration = seg.duration + 'ms';
      setTimeout(() => {
        seg.wipeEl.classList.add('play');
        if (seg.tipEl) seg.tipEl.classList.add('play');
      }, t);
      t += seg.duration + 160;
    });
  })();
})();
