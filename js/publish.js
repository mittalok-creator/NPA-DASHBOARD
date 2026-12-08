/* Real one-click publish: commits the Admin's applied data straight to the
   live repo using GitHub's Git Data API, via the Admin's own GitHub OAuth
   token (already granted "repo" scope at sign-in -- see js/auth.js). Only
   the final ref-update step actually changes what's live; every step
   before it can fail with zero visible impact on the deployed site, since
   blobs/trees/commits created but never attached to a ref are just
   orphaned objects GitHub garbage-collects. No separate backend/database
   is involved -- data/latest.json and data/history/ in this same repo are
   the only place NPA data lives. */
(function () {
  const REPO_OWNER = 'mittalok-creator';
  const REPO_NAME = 'NPA-DASHBOARD';
  const REPO_BRANCH = 'main';
  const API_BASE = 'https://api.github.com';
  const AUTH_STORAGE_KEY = 'upgb-gh-auth';
  const MAX_HISTORY_ENTRIES = 60;

  function getToken() {
    try {
      const auth = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY));
      return auth && auth.token ? auth.token : null;
    } catch (e) { return null; }
  }

  async function ghApi(path, options) {
    options = options || {};
    const token = getToken();
    if (!token) throw new Error('Not signed in as Admin -- sign in with GitHub first.');
    const headers = {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
    };
    if (options.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(API_BASE + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = j.message || ''; } catch (e) {}
      const err = new Error(`GitHub API ${res.status} on ${path}${detail ? ': ' + detail : ''}`);
      err.status = res.status;
      err.path = path;
      throw err;
    }
    return res.json();
  }

  // TextEncoder + chunked String.fromCharCode avoids both mangling non-ASCII
  // characters (plain btoa() only handles Latin1) and "Maximum call stack
  // size exceeded" on very large payloads.
  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  function base64ToUtf8(b64) {
    const binary = atob(b64.replace(/\n/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  /* ---------- Encrypted-data helpers (2026-09-17) ----------
     Mirror of the equivalent block in js/app.js (which only needs
     decrypt) -- keep both in sync. data/latest.json, data/pnpa.json and
     data/kcc-overdue.json are now committed encrypted (AES-256-GCM, key
     derived via PBKDF2 from the splash screen's PIN) instead of plain
     JSON -- see js/app.js's own copy of this comment for the full "why".
     Distinct on purpose from utf8ToBase64/base64ToUtf8 above (those
     convert UTF-8 *text* <-> base64 for git blob bodies; these convert
     raw *binary* bytes <-> base64 for salt/iv/ciphertext) -- don't merge. */
  const PIN_STORAGE_KEY = 'upgb-splash-pin';
  const DEFAULT_PBKDF2_ITER = 200000;
  function getStoredPin() {
    try { return sessionStorage.getItem(PIN_STORAGE_KEY) || null; } catch (e) { return null; }
  }
  function bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  async function deriveAesKey(pin, saltBytes, iterations, usage) {
    const pinBytes = new TextEncoder().encode(pin);
    const baseKey = await crypto.subtle.importKey('raw', pinBytes, { name: 'PBKDF2' }, false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage]
    );
  }
  function isEncryptedEnvelope(obj) {
    return !!(obj && typeof obj === 'object' && obj.enc === 1
      && typeof obj.data === 'string' && typeof obj.iv === 'string' && typeof obj.salt === 'string');
  }
  /* Encrypted bytes are high-entropy and don't gzip -- the first shipped
     version of this (2026-09-17) skipped compression and it cost dearly:
     data/latest.json's transfer size over the wire went from ~1.0MB (the
     plain JSON gzips to about a quarter of its size) to ~4.15MB (the
     encrypted+base64 blob barely compresses at all), a 4x regression that
     undid the same day's separate "slow/blank to open" fix. Fixed by
     compressing the plaintext BEFORE encrypting (deflate-raw via
     CompressionStream) -- the envelope's `comp` field records whether
     this happened, so a missing CompressionStream (old/locked-down
     browser) falls back to uncompressed rather than failing to publish
     at all, and decrypt always knows whether to decompress. */
  const hasCompressionStream = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
  async function pumpStream(stream, bytes) {
    const writer = stream.writable.getWriter();
    writer.write(bytes); writer.close();
    const chunks = [];
    const reader = stream.readable.getReader();
    while (true) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); }
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0; for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }
  function compressBytes(bytes) { return pumpStream(new CompressionStream('deflate-raw'), bytes); }
  function decompressBytes(bytes) { return pumpStream(new DecompressionStream('deflate-raw'), bytes); }
  async function decryptEnvelope(envelope) {
    const pin = getStoredPin();
    if (!pin) {
      const e = new Error('Could not unlock data -- PIN session missing.');
      e.isDecryptError = true;
      throw e;
    }
    try {
      const key = await deriveAesKey(pin, base64ToBytes(envelope.salt), envelope.iter || DEFAULT_PBKDF2_ITER, 'decrypt');
      const plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(envelope.iv) }, key, base64ToBytes(envelope.data));
      let bytes = new Uint8Array(plainBuf);
      if (envelope.comp === 'deflate-raw') bytes = await decompressBytes(bytes);
      return JSON.parse(new TextDecoder('utf-8').decode(bytes));
    } catch (err) {
      const e = new Error('Could not unlock data -- it may be corrupted or the PIN session is invalid.');
      e.isDecryptError = true;
      throw e;
    }
  }
  async function sha256Hex(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  /* plainHash (SHA-256 of the ORIGINAL, pre-compression plaintext, stored
     unencrypted in the envelope -- not a secret, git already publicly
     exposes this same content's blob shas today) exists so publishData()'s
     npaChanged check can tell "content genuinely changed" apart from
     "ciphertext changed because every encryption uses a fresh random
     salt/iv" -- without it, every single publish would look like a real
     NPA-book change. */
  async function encryptToEnvelope(plainJsonString, pin) {
    if (!pin) throw new Error('Cannot encrypt: no PIN available.');
    const saltBytes = crypto.getRandomValues(new Uint8Array(16));
    const ivBytes = crypto.getRandomValues(new Uint8Array(12));
    const [key, plainHash] = await Promise.all([
      deriveAesKey(pin, saltBytes, DEFAULT_PBKDF2_ITER, 'encrypt'),
      sha256Hex(plainJsonString),
    ]);
    let bodyBytes = new TextEncoder().encode(plainJsonString);
    let comp = null;
    if (hasCompressionStream) { bodyBytes = await compressBytes(bodyBytes); comp = 'deflate-raw'; }
    const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ivBytes }, key, bodyBytes);
    return {
      enc: 1, kdf: 'PBKDF2-SHA256', iter: DEFAULT_PBKDF2_ITER, comp,
      salt: bytesToBase64(saltBytes), iv: bytesToBase64(ivBytes),
      plainHash, data: bytesToBase64(new Uint8Array(cipherBuf)),
    };
  }

  async function getHistoryIndex() {
    try {
      const res = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/data/history/index.json?ref=${REPO_BRANCH}`);
      return JSON.parse(base64ToUtf8(res.content));
    } catch (e) {
      return [];
    }
  }

  async function getHistoryFileContent(fileName) {
    const res = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/data/${fileName}?ref=${REPO_BRANCH}`);
    return base64ToUtf8(res.content);
  }

  /* meta: { asOnDate, rowCount, commitMessage, publishedBy, isRollback }
     extraFiles: optional [{path, content}] -- additional files committed in
     the SAME commit as data/latest.json (content stringified if not already
     a string). Used for datasets that live in their own file separate from
     the main NPA book (e.g. data/bank-npa.json), so they can go live
     alongside a regular daily Publish without a second commit/step. */
  /* Every publish used to unconditionally stamp a brand-new "version" --
     a new data/history/<date>-<ts>.json snapshot plus a fresh
     data/history/index.json entry, and always the generic commit message
     "Publish NPA data: X accounts, as on Y" -- even when the actual NPA
     book hadn't changed at all and the publish was really just a KCC
     Overdue/Daily PNPA/Bank Dashboard upload going live via extraFiles.
     Alok's own complaint, verified against the real repo history: every
     single publish that day logged as "NPA data" regardless of what was
     actually new. Fixed by comparing the freshly-uploaded data/latest.json
     blob's sha against what's already live (via the Contents API, which
     returns a file's current blob sha directly) -- when they match, the
     NPA snapshot step is skipped entirely (no orphan history entry, no
     misleading "NPA data" commit line), and only the caller-labelled
     pieces that genuinely changed (meta.npaLabel + each extraFile's own
     .label) go into the commit message. */
  // Alok hit this directly (2026-09-23): publishData() reads the live
  // branch's current commit sha up front (below), builds blobs/a tree/a
  // commit against it, then does a fast-forward-only ref update at the very
  // end -- if *anything* else lands on main in between (another Admin
  // publishing, or -- what actually happened here -- a code deploy being
  // merged at the same moment), that final PATCH is rejected with a 422
  // "Update is not a fast forward", even though nothing about his own data
  // was wrong. The error message already said "safe to retry" (nothing had
  // gone live yet at that point -- the commit object was created but never
  // reachable from any ref), and retrying by hand did work, but a non-
  // technical Admin shouldn't have to notice that distinction and retry a
  // multi-step publish himself. Automatically re-runs the whole sequence
  // (re-reading the now-current sha first) up to 3 attempts total, but only
  // for this one specific, safe-to-retry failure -- an auth error, a wrong
  // PIN, or a genuine network failure still surfaces immediately rather
  // than being silently retried into a confusing repeated failure.
  // Alok hit a second distinct "safe to retry" failure (2026-12-08): a 422
  // on /git/trees reading "GitRPC::BadObjectState" -- GitHub's own backend
  // occasionally hasn't finished propagating a just-created blob by the
  // moment the very next call (building a tree that references it) reads
  // it back, a known transient glitch on GitHub's side, not anything wrong
  // with the data being published. Same shape as the ref-race case above
  // (nothing has reached the live ref yet, so retrying from scratch is
  // always safe), just a different endpoint/message -- folded into the
  // same retry loop rather than requiring Alok to notice "safe to retry"
  // in the error text and click Publish again himself.
  function isTransientGitGlitch(err) {
    if (err.status === 422 && /\/git\/refs\/heads\//.test(err.path || '')) return true; // ref race
    if (err.status === 422 && /BadObjectState/i.test(err.message || '')) return true; // object propagation lag
    return false;
  }
  function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
  // First attempt at this (2026-12-08) retried immediately -- the ref-race
  // case needs no delay (the NEXT attempt's own fresh "read current live
  // version" step is what matters there, not elapsed wall-clock time), but
  // a BadObjectState retry immediately re-created brand new blobs and hit
  // the exact same error 3 times in a row for Alok (confirmed: no new
  // "Publish:" commit landed despite the retry wrapper being live) --
  // GitHub's backend genuinely needed more real time to catch up than the
  // normal upload steps alone provide. A real pause between attempts, only
  // for this specific case, gives it that time.
  async function publishDataViaGitDataApi(dataObj, meta, onProgress, extraFiles) {
    const MAX_ATTEMPTS = 4;
    let objectGlitchCount = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // After 2 straight base_tree-based failures on this exact error, the
      // backoff delay alone isn't fixing it (confirmed against Alok's real
      // account, 2026-12-08) -- switch the remaining attempts to the
      // full-tree fallback (see publishDataOnce/fetchFullBlobList above),
      // a structurally different call to the same endpoint.
      const useFullTree = objectGlitchCount >= 2;
      try {
        return await publishDataOnce(dataObj, meta, onProgress, extraFiles, useFullTree);
      } catch (err) {
        const isObjectGlitch = err.status === 422 && /BadObjectState/i.test(err.message || '');
        if (isObjectGlitch) objectGlitchCount++;
        if (!isTransientGitGlitch(err) || attempt === MAX_ATTEMPTS) {
          if (attempt > 1) err.message += ` (failed after ${attempt} attempts${useFullTree ? ', including the full-tree fallback' : ''})`;
          throw err;
        }
        if (isObjectGlitch) {
          const nextIsFullTree = objectGlitchCount >= 2;
          if (onProgress) onProgress(nextIsFullTree
            ? `Still hitting GitHub's glitch -- trying a different method (attempt ${attempt + 1} of ${MAX_ATTEMPTS})…`
            : `GitHub had a brief hiccup -- waiting a moment before retrying (attempt ${attempt + 1} of ${MAX_ATTEMPTS})…`);
          await sleep(3000 * attempt); // 3s, then 6s, then 9s -- back off, don't hammer a backend that's still catching up
        } else if (onProgress) {
          onProgress(`Live site changed at the same moment -- retrying automatically (attempt ${attempt + 1} of ${MAX_ATTEMPTS})…`);
        }
      }
    }
  }
  // Fallback strategy for when base_tree-based tree creation itself is
  // the thing persistently failing (confirmed against Alok's real account,
  // 2026-12-08: even with the backoff above, EVERY attempt hit the exact
  // same "GitRPC::BadObjectState" 422 on /git/trees -- a normal `git push`
  // against this same repo worked instantly, proving the repo itself
  // isn't corrupted, so the fault is specific to the Git Data API's
  // base_tree-based incremental tree creation). Lists every blob already
  // in the live tree (flat, recursive=1 -- this repo is ~137 entries, well
  // under any pagination limit), merges in this publish's own new/changed/
  // deleted paths, and posts the FULL resulting list with no base_tree at
  // all -- a structurally different call to the same endpoint, in case the
  // bug is specifically in how GitHub resolves an incremental diff against
  // an existing tree sha.
  async function fetchFullBlobList(treeSha) {
    const res = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/trees/${treeSha}?recursive=1`);
    if (res.truncated) throw new Error('Repo tree listing too large for the full-tree fallback (unexpected -- contact support).');
    return res.tree.filter(e => e.type === 'blob').map(e => ({ path: e.path, mode: e.mode, type: 'blob', sha: e.sha }));
  }
  async function publishDataOnce(dataObj, meta, onProgress, extraFiles, useFullTree) {
    meta = meta || {};
    const progress = (msg) => { if (onProgress) onProgress(msg); };
    const pin = getStoredPin();
    if (!pin) throw new Error('Cannot publish: PIN session missing or expired. Reload the page, re-enter the PIN, then try again.');
    const dataJsonString = JSON.stringify(dataObj);

    progress('Reading current live version…');
    const ref = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/ref/heads/${REPO_BRANCH}`);
    const baseCommitSha = ref.object.sha;
    const baseCommit = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/commits/${baseCommitSha}`);
    const baseTreeSha = baseCommit.tree.sha;

    progress('Encrypting data…');
    const dataEnvelope = await encryptToEnvelope(dataJsonString, pin);
    const dataEnvelopeString = JSON.stringify(dataEnvelope);

    progress('Uploading data…');
    const dataBlob = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs`, {
      method: 'POST',
      body: { content: utf8ToBase64(dataEnvelopeString), encoding: 'base64' },
    });

    // Ciphertext (and therefore the blob sha) differs on every single
    // publish -- a fresh random salt/iv every time, by design -- even when
    // dataObj itself is byte-identical to what's already live. Comparing
    // blob shas here would therefore always say "changed," spamming a new
    // history snapshot and the "NPA data" commit label on every publish.
    // Compare the plaintext fingerprint instead once the live file is
    // already the new encrypted format; only fall back to the old sha
    // comparison for a still-plaintext live file (pre-migration/local
    // testing).
    let npaChanged = true;
    try {
      const currentFile = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/data/latest.json?ref=${REPO_BRANCH}`);
      const currentParsed = JSON.parse(base64ToUtf8(currentFile.content));
      npaChanged = (isEncryptedEnvelope(currentParsed) && currentParsed.plainHash)
        ? currentParsed.plainHash !== dataEnvelope.plainHash
        : currentFile.sha !== dataBlob.sha;
    } catch (e) { npaChanged = true; } // couldn't tell -- default to treating it as a real change, never silently drop a version

    const treeEntries = [
      { path: 'data/latest.json', mode: '100644', type: 'blob', sha: dataBlob.sha },
    ];
    let historyFileName = null;
    let evicted = [];
    if (npaChanged) {
      progress('Reading version history…');
      let historyIndex = await getHistoryIndex();
      const safeDate = (meta.asOnDate || 'unknown').replace(/[^0-9-]/g, '');
      historyFileName = `history/${safeDate}-${Date.now()}.json`;
      historyIndex.unshift({
        date: meta.asOnDate || null,
        file: historyFileName,
        rowCount: meta.rowCount || null,
        publishedAt: new Date().toISOString(),
        publishedBy: meta.publishedBy || null,
        isRollback: !!meta.isRollback,
      });
      // Evicted entries must also be removed from the tree itself (sha:null
      // deletes a path in the Git Trees API), not just dropped from the
      // index list -- otherwise data/history/ grows unbounded forever.
      if (historyIndex.length > MAX_HISTORY_ENTRIES) {
        evicted = historyIndex.slice(MAX_HISTORY_ENTRIES);
        historyIndex = historyIndex.slice(0, MAX_HISTORY_ENTRIES);
      }
      const historyIndexBlob = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs`, {
        method: 'POST',
        body: { content: utf8ToBase64(JSON.stringify(historyIndex, null, 2)), encoding: 'base64' },
      });
      treeEntries.push({ path: `data/${historyFileName}`, mode: '100644', type: 'blob', sha: dataBlob.sha });
      treeEntries.push({ path: 'data/history/index.json', mode: '100644', type: 'blob', sha: historyIndexBlob.sha });
    }

    progress('Building commit…');
    if (extraFiles && extraFiles.length) {
      progress('Uploading additional data…');
      for (const f of extraFiles) {
        // Every extraFile carries borrower-identifying data (data/pnpa.json,
        // data/kcc-overdue.json, etc.) and gets encrypted, same as
        // data/latest.json -- EXCEPT a file explicitly marked f.plain, which
        // stays raw JSON. That's for data/temp-access.json specifically: the
        // splash screen has to read it to validate a guest PIN *before* any
        // PIN (real or temp) is known, so it can't be behind the same
        // PIN-derived encryption key everything else here is.
        const plainString = typeof f.content === 'string' ? f.content : JSON.stringify(f.content);
        const content = f.plain ? plainString : JSON.stringify(await encryptToEnvelope(plainString, pin));
        const blob = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/blobs`, {
          method: 'POST',
          body: { content: utf8ToBase64(content), encoding: 'base64' },
        });
        treeEntries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
      }
    }
    evicted.forEach(e => { if (e.file) treeEntries.push({ path: `data/${e.file}`, mode: '100644', type: 'blob', sha: null }); });
    let tree;
    if (useFullTree) {
      progress('Rebuilding full file listing (fallback mode)…');
      const byPath = new Map((await fetchFullBlobList(baseTreeSha)).map(e => [e.path, e]));
      treeEntries.forEach(e => { if (e.sha === null) byPath.delete(e.path); else byPath.set(e.path, e); });
      tree = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/trees`, {
        method: 'POST',
        body: { tree: [...byPath.values()] },
      });
    } else {
      tree = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/trees`, {
        method: 'POST',
        body: { base_tree: baseTreeSha, tree: treeEntries },
      });
    }

    const parts = [];
    if (npaChanged) parts.push(meta.npaLabel || `NPA data (${(meta.rowCount || 0).toLocaleString('en-IN')} accounts)`);
    (extraFiles || []).forEach(f => { if (f.label) parts.push(f.label); });
    const commitMessage = meta.isRollback
      ? (meta.commitMessage || 'Rollback NPA data')
      : (parts.length ? `Publish: ${parts.join(' + ')}` : (meta.commitMessage || 'Publish data update'));

    const newCommit = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/commits`, {
      method: 'POST',
      body: {
        message: commitMessage,
        tree: tree.sha,
        parents: [baseCommitSha],
      },
    });

    progress('Going live…');
    await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/git/refs/heads/${REPO_BRANCH}`, {
      method: 'PATCH',
      body: { sha: newCommit.sha, force: false },
    });

    progress('Published.');
    return { commitSha: newCommit.sha, historyFile: historyFileName, versionId: historyFileName, npaChanged, commitMessage };
  }

  // Confirmed against Alok's real account, 2026-12-08: a normal `git push`
  // against this exact repo (bypassing the Git Data API entirely) succeeds
  // instantly, even while EVERY Git-Data-API attempt above -- including
  // the full-tree fallback -- kept failing with the same "BadObjectState"
  // 422, across several different publishes over several days. That
  // pattern (repo stays broken across days, on both the small payload AND
  // an 11k-account one, but only through this one API surface) points at
  // something persistently wrong with this repo's object storage
  // specifically for the Git Data API, not a one-off timing race client
  // retries can out-wait. The Contents API is a different, higher-level
  // GitHub endpoint -- it builds the blob/tree/commit server-side in one
  // call per file instead of our own three-call sequence -- so it doesn't
  // share whatever internal state the Git Data API keeps tripping over.
  // Trade-off: each file becomes its own commit instead of one combined
  // "Publish: X + Y + Z" commit, since the Contents API has no multi-file
  // atomic write -- acceptable given the alternative is Publish not
  // working at all.
  async function getFileSha(path) {
    try {
      const res = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}?ref=${REPO_BRANCH}`);
      return res.sha;
    } catch (e) { return null; } // doesn't exist yet -- fine, this is a create not an update
  }
  async function putFileContents(path, contentStr, message) {
    const existingSha = await getFileSha(path);
    const body = { message, content: utf8ToBase64(contentStr), branch: REPO_BRANCH };
    if (existingSha) body.sha = existingSha;
    const res = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, { method: 'PUT', body });
    return res.commit.sha;
  }
  async function deleteFileContents(path, message) {
    const existingSha = await getFileSha(path);
    if (!existingSha) return null; // already gone -- nothing to evict
    const res = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/${path}`, {
      method: 'DELETE',
      body: { message, sha: existingSha, branch: REPO_BRANCH },
    });
    return res.commit.sha;
  }
  async function publishDataViaContentsApi(dataObj, meta, onProgress, extraFiles) {
    meta = meta || {};
    const progress = (msg) => { if (onProgress) onProgress(msg); };
    const pin = getStoredPin();
    if (!pin) throw new Error('Cannot publish: PIN session missing or expired. Reload the page, re-enter the PIN, then try again.');
    const dataJsonString = JSON.stringify(dataObj);

    progress('Encrypting data…');
    const dataEnvelope = await encryptToEnvelope(dataJsonString, pin);
    const dataEnvelopeString = JSON.stringify(dataEnvelope);

    // Same plaintext-fingerprint comparison as publishDataOnce() above --
    // see its own comment for why (a fresh salt/iv every publish means the
    // ciphertext always differs, even when the underlying data hasn't).
    // The legacy still-plaintext-live-file fallback that function also has
    // doesn't apply here (no blob sha exists yet to compare against before
    // the write), but that path is for pre-migration/local-testing data
    // only -- harmless to just treat it as "changed" like the catch below.
    let npaChanged = true;
    try {
      const currentFile = await ghApi(`/repos/${REPO_OWNER}/${REPO_NAME}/contents/data/latest.json?ref=${REPO_BRANCH}`);
      const currentParsed = JSON.parse(base64ToUtf8(currentFile.content));
      if (isEncryptedEnvelope(currentParsed) && currentParsed.plainHash) {
        npaChanged = currentParsed.plainHash !== dataEnvelope.plainHash;
      }
    } catch (e) { npaChanged = true; }

    const parts = [];
    if (npaChanged) parts.push(meta.npaLabel || `NPA data (${(meta.rowCount || 0).toLocaleString('en-IN')} accounts)`);
    (extraFiles || []).forEach(f => { if (f.label) parts.push(f.label); });
    const commitMessage = meta.isRollback
      ? (meta.commitMessage || 'Rollback NPA data')
      : (parts.length ? `Publish: ${parts.join(' + ')}` : (meta.commitMessage || 'Publish data update'));

    let lastCommitSha = null;
    let historyFileName = null;

    progress('Uploading data…');
    lastCommitSha = await putFileContents('data/latest.json', dataEnvelopeString, commitMessage);

    if (npaChanged) {
      progress('Reading version history…');
      let historyIndex = await getHistoryIndex();
      const safeDate = (meta.asOnDate || 'unknown').replace(/[^0-9-]/g, '');
      historyFileName = `history/${safeDate}-${Date.now()}.json`;
      historyIndex.unshift({
        date: meta.asOnDate || null,
        file: historyFileName,
        rowCount: meta.rowCount || null,
        publishedAt: new Date().toISOString(),
        publishedBy: meta.publishedBy || null,
        isRollback: !!meta.isRollback,
      });
      let evicted = [];
      if (historyIndex.length > MAX_HISTORY_ENTRIES) {
        evicted = historyIndex.slice(MAX_HISTORY_ENTRIES);
        historyIndex = historyIndex.slice(0, MAX_HISTORY_ENTRIES);
      }
      progress('Saving version snapshot…');
      lastCommitSha = await putFileContents(`data/${historyFileName}`, dataEnvelopeString, commitMessage);
      lastCommitSha = await putFileContents('data/history/index.json', JSON.stringify(historyIndex, null, 2), commitMessage);
      for (const e of evicted) {
        if (e.file) lastCommitSha = (await deleteFileContents(`data/${e.file}`, commitMessage)) || lastCommitSha;
      }
    }

    if (extraFiles && extraFiles.length) {
      progress('Uploading additional data…');
      for (const f of extraFiles) {
        const plainString = typeof f.content === 'string' ? f.content : JSON.stringify(f.content);
        const content = f.plain ? plainString : JSON.stringify(await encryptToEnvelope(plainString, pin));
        lastCommitSha = await putFileContents(f.path, content, commitMessage);
      }
    }

    progress('Published.');
    return { commitSha: lastCommitSha, historyFile: historyFileName, versionId: historyFileName, npaChanged, commitMessage };
  }

  // Tries the Contents API FIRST now (proven to work via a normal git push
  // test, while the Git Data API below has failed persistently across
  // several days) -- only falls back to the old Git-Data-API multi-attempt
  // sequence if the Contents API itself has a problem, as a safety net in
  // case this is ever the one having an off day instead.
  async function publishData(dataObj, meta, onProgress, extraFiles) {
    try {
      return await publishDataViaContentsApi(dataObj, meta, onProgress, extraFiles);
    } catch (err) {
      if (onProgress) onProgress(`That method hit a problem (${err.message}) -- trying the other publish method…`);
      try {
        return await publishDataViaGitDataApi(dataObj, meta, onProgress, extraFiles);
      } catch (err2) {
        err2.message = `Both publish methods failed. First: ${err.message}. Second: ${err2.message}`;
        throw err2;
      }
    }
  }

  async function rollbackToVersion(fileName, onProgress) {
    const progress = (msg) => { if (onProgress) onProgress(msg); };
    progress('Reading that version…');
    const content = await getHistoryFileContent(fileName);
    let parsed = JSON.parse(content);
    // Old history snapshots (pre-2026-09-17) are still plain JSON and are
    // not being rewritten -- every new one goes out encrypted, so this has
    // to handle both. Rolling back an old plaintext version naturally
    // upgrades it to encrypted on the way back out, since publishData()
    // above always encrypts on write.
    if (isEncryptedEnvelope(parsed)) {
      progress('Unlocking that version…');
      parsed = await decryptEnvelope(parsed);
    }
    const rowCount = parsed.npa && parsed.npa.rows ? parsed.npa.rows.length : 0;
    return publishData(parsed, {
      asOnDate: parsed.asOnDate || null,
      rowCount,
      commitMessage: `Rollback NPA data to version ${fileName}`,
      isRollback: true,
    }, onProgress);
  }

  window.UPGBPublish = { publishData, getHistoryIndex, rollbackToVersion };
})();
