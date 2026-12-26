/* Standby widget iframe app — vanilla JS, no framework, CSP-friendly
   (no inline scripts; bootstrap data fetched from /api/chat/bootstrap).
   Transport: WebSocket first; on error/close retry twice with backoff,
   then fall back permanently to the activity-adaptive poll for this
   page load. The poll is NEVER fixed-interval: a naive 5 s poll costs
   720 requests/hour per open chat — ~139 open-chat-hours would eat the
   ENTIRE 100k/day request budget. Rules: 5 s after own send or any new
   message; each EMPTY response doubles (5→10→20→40 cap); new messages
   reset to 5 s; document.hidden pauses entirely. */
(function () {
  var qs = new URLSearchParams(location.search);
  var siteKey = qs.get('site_key') || '';
  var referrer = qs.get('referrer') || document.referrer || '';
  var base = location.origin;
  var el = {
    title: document.getElementById('title'),
    presence: document.getElementById('presence'),
    messages: document.getElementById('messages'),
    chips: document.getElementById('chips'),
    composer: document.getElementById('composer'),
    text: document.getElementById('text'),
    send: document.getElementById('send'),
    website: document.getElementById('website'),
    close: document.getElementById('close'),
    reconnecting: document.getElementById('reconnecting'),
    leadToggle: document.getElementById('leadtoggle'),
    leadForm: document.getElementById('leadform'),
    leadName: document.getElementById('lead-name'),
    leadEmail: document.getElementById('lead-email'),
    leadPhone: document.getElementById('lead-phone'),
    attach: document.getElementById('attach'),
    file: document.getElementById('file'),
    pdffile: document.getElementById('pdffile'),
    vidfile: document.getElementById('vidfile'),
    attachMenu: document.getElementById('attachmenu'),
    pickPhoto: document.getElementById('pick-photo'),
    pickVideo: document.getElementById('pick-video'),
    pickFile: document.getElementById('pick-file'),
    mic: document.getElementById('mic'),
    rectime: document.getElementById('rectime'),
    typingEl: document.getElementById('typing'),
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightbox-img'),
    brandbar: document.getElementById('brandbar'),
    rateRow: document.getElementById('raterow'),
    rateUp: document.getElementById('rate-up'),
    rateDown: document.getElementById('rate-down'),
    rateThanks: document.getElementById('ratethanks'),
  };

  var state = {
    sessionId: null,
    sessionToken: null, // Pass 24: signed token — the cross-site carrier (cookies are unreliable in a customer-site iframe)
    cursor: '',       // last created_at seen
    lastSeq: 0,       // DO event log cursor
    accent: '#1B7CF7',
    offline: false,
    media: false,     // Pass 22 back-compat bit — true iff any non-photo kind is allowed
    caps: { photo: false, voice: false, file: false, video: false, photoMaxBytes: 1000000 }, // Pass 23 per-kind capabilities
    rated: false,     // the visitor's 👍/👎 for this chat (one POST, re-ratable)
    ownerSeen: false, // an owner message exists → the rate row becomes eligible
    ws: null,
    wsRetries: 0,
    pollTimer: null,
    pollDelay: 5000,
    lead: { name: null, email: null, phone: null }, // optional contact details
    typingTimer: null, // typing-indicator auto-hide (presence is ephemeral)
  };

  document.documentElement.style.setProperty('--accent', state.accent);

  // ---- signed session token (Pass 24) ----
  // The chat lives in an iframe on the CUSTOMER's site — a third-party
  // context where Safari (ITP) blocks and Firefox (Total Cookie Protection)
  // partitions the session cookie, so the conversation used to vanish on
  // refresh. The server now issues a signed token (`sid.exp.sig`) on every
  // bootstrap/chat response; we carry it on every call via X-Standby-Session
  // and on the WebSocket via st=. Storage: localStorage (per top-level site —
  // exactly the survival scope we need), falling back to sessionStorage, then
  // to memory — a blocked store must never crash the widget.
  var LSKEY = 'standby:st:' + siteKey;
  var memStore = {};
  function storeGet(k) {
    try { return window.localStorage.getItem(k); } catch (e) {}
    try { return window.sessionStorage.getItem(k); } catch (e) {}
    return Object.prototype.hasOwnProperty.call(memStore, k) ? memStore[k] : null;
  }
  function storeSet(k, v) {
    try { window.localStorage.setItem(k, v); return; } catch (e) {}
    try { window.sessionStorage.setItem(k, v); return; } catch (e) {}
    memStore[k] = v;
  }
  function storeDel(k) {
    try { window.localStorage.removeItem(k); } catch (e) {}
    try { window.sessionStorage.removeItem(k); } catch (e) {}
    delete memStore[k];
  }
  function saveToken(tok) {
    if (!tok || typeof tok !== 'string') return;
    var parts = tok.split('.');
    var exp = Number(parts[1]) * 1000;
    if (!exp) return;
    state.sessionToken = tok;
    try { storeSet(LSKEY, JSON.stringify({ t: tok, e: exp })); } catch (e) {}
  }
  function loadToken() {
    try {
      var raw = storeGet(LSKEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !o.t) return null;
      if (o.e && o.e < Date.now() + 30000) { storeDel(LSKEY); return null; } // expired locally
      return o.t;
    } catch (e) { return null; }
  }
  function clearToken() {
    storeDel(LSKEY);
    state.sessionToken = null;
    state.sessionId = null;
  }
  function sessionHeaders() {
    return state.sessionToken ? { 'X-Standby-Session': state.sessionToken } : {};
  }
  state.sessionToken = loadToken();

  // ---- optional lead details (name / email / phone) ----
  el.leadToggle.hidden = false;
  el.leadToggle.addEventListener('click', function () {
    el.leadForm.hidden = !el.leadForm.hidden;
    if (!el.leadForm.hidden) el.leadName.focus();
  });
  el.leadForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    state.lead.name = el.leadName.value.trim() || null;
    state.lead.email = el.leadEmail.value.trim() || null;
    state.lead.phone = el.leadPhone.value.trim() || null;
    el.leadForm.hidden = true;
    var saved = state.lead.name || state.lead.email || state.lead.phone;
    el.leadToggle.classList.toggle('saved', !!saved);
    el.leadToggle.textContent = saved
      ? '✓ Contact details saved' + (state.lead.name ? ' — ' + state.lead.name : '')
      : '＋ Contact details (optional — so they can reach you back)';
  });

  // ---- rendering ----
  // seen: server message ids already rendered — one Set guards against the
  // same row arriving twice via poll + WebSocket replay (images especially:
  // a duplicated <img> doubles KV reads for nothing).
  var seen = {};
  // Resolve a media id into a playable URL: optimistic bubbles use the
  // local blob: URL; real ids are 32-hex → /api/media/:id capability URL.
  function mediaSrc(id) {
    if (typeof id !== 'string') return null;
    if (id.indexOf('blob:') === 0) return id;
    return /^[0-9a-f]{32}$/.test(id) ? base + '/api/media/' + id : null;
  }
  function addMsg(m, pending) {
    if (m.id) {
      if (seen[m.id]) return null;
      seen[m.id] = true;
    }
    var div = document.createElement('div');
    div.className = 'msg ' + m.role + (pending ? ' pending' : '');
    if (m.media && typeof m.media.id === 'string') {
      var kind = m.media.kind || 'photo'; // old rows: media without a kind = photo
      var src = mediaSrc(m.media.id);
      if (src && kind === 'photo') {
        div.className += ' media';
        var img = document.createElement('img');
        img.className = 'pic';
        img.alt = 'photo';
        img.loading = 'lazy';
        img.src = src;
        if (m.media.w && m.media.h) {
          img.width = m.media.w;
          img.height = m.media.h;
          img.style.aspectRatio = m.media.w + ' / ' + m.media.h;
        }
        img.addEventListener('click', function () { openLightbox(src); });
        img.addEventListener('error', function () {
          // media expired (90-day KV TTL): keep the caption, drop the box
          img.remove();
          if (!m.text) div.appendChild(document.createTextNode('📷'));
        });
        div.appendChild(img);
      } else if (src && kind === 'voice') {
        div.className += ' media';
        var au = document.createElement('audio');
        au.className = 'voice';
        au.controls = true;
        au.preload = 'metadata';
        au.src = src;
        au.addEventListener('error', function () {
          // Unplayable codec (old Safari has no Ogg/Opus) or expired media:
          // offer the bytes as a download link instead of a broken box.
          au.remove();
          var dlu = document.createElement('a');
          dlu.href = src;
          dlu.target = '_blank';
          dlu.rel = 'noopener';
          dlu.className = 'filecard';
          dlu.textContent = '🎙 Voice message — open';
          div.appendChild(dlu);
        });
        div.appendChild(au);
      } else if (src && kind === 'video') {
        div.className += ' media';
        var vd = document.createElement('video');
        vd.controls = true;
        vd.playsInline = true;
        vd.preload = 'metadata';
        vd.src = src;
        vd.addEventListener('error', function () {
          // Unplayable codec or expired media: keep the caption, offer the
          // bytes as a plain link instead of a broken box.
          vd.remove();
          var vlu = document.createElement('a');
          vlu.href = src;
          vlu.target = '_blank';
          vlu.rel = 'noopener';
          vlu.className = 'filecard';
          vlu.textContent = '🎬 Video — open';
          div.appendChild(vlu);
        });
        div.appendChild(vd);
      } else if (kind === 'file') {
        div.className += ' media';
        var fa = document.createElement('a');
        fa.className = 'filecard';
        if (src) { fa.href = src; fa.target = '_blank'; fa.rel = 'noopener'; }
        fa.textContent = '📄 ' + (m.media.name || 'File.pdf');
        div.appendChild(fa);
      }
    }
    if (m.text) div.appendChild(document.createTextNode(m.text));
    var meta = document.createElement('div');
    meta.className = 'meta';
    var t = new Date(m.created_at || Date.now());
    meta.appendChild(document.createTextNode(
      t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    if (m.role === 'visitor') {
      var marks = document.createElement('span');
      marks.textContent = pending ? '' : marksFor(m.status);
      marks.style.marginLeft = '4px';
      meta.appendChild(marks);
    }
    div.appendChild(meta);
    el.messages.appendChild(div);
    el.messages.scrollTop = el.messages.scrollHeight;
    if (m.role === 'owner' && !pending) maybeShowRate(); // Pass 23: the 👍/👎 row becomes eligible after a real answer
    return div;
  }

  // ---- chat rating (Pass 23, free on every plan) ----
  // Shown once the conversation has a real owner reply; one row at the
  // panel's bottom, 👍/👎, POST /api/chat/rate (the signed session — cookie
  // or Pass 24 token — is the authority). One tap → thanks; the visitor can
  // tap the other thumb to re-rate (INSERT OR REPLACE server-side).
  function maybeShowRate() {
    if (state.rated || !state.sessionId || !el.rateRow) return;
    el.rateRow.hidden = false;
  }
  function sendRating(v) {
    if (state.rated || !state.sessionId) return;
    fetch(base + '/api/chat/rate', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, sessionHeaders()),
      credentials: 'include',
      body: JSON.stringify({ site_key: siteKey, rating: v }),
    }).catch(function () {});
    state.rated = true;
    el.rateUp.disabled = true;
    el.rateDown.disabled = true;
    el.rateThanks.hidden = false;
  }
  el.rateUp.addEventListener('click', function () { sendRating(1); });
  el.rateDown.addEventListener('click', function () { sendRating(-1); });

  function marksFor(status) {
    if (status === 'sent') return ' ✓';
    if (status === 'delivered') return ' ✓✓';
    if (status === 'read') return ' ✓✓';
    return '';
  }

  function styleReadMarks() {
    el.messages.querySelectorAll('.msg.visitor .meta span').forEach(function (s) {
      if ((s.textContent || '').indexOf('✓✓') >= 0) s.classList.add('read');
    });
  }

  // ---- typing indicator (Pass 20) ----
  // Server pushes {type:'typing'} over the live WS: while the owner (or a
  // member) composes a reply in the Mini App, and while an owner's media
  // reply is genuinely being downloaded/processed. Presence is ephemeral:
  // auto-hide after 4 s of silence, and any owner message clears it.
  function showTyping() {
    el.typingEl.classList.add('on');
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(hideTyping, 4000);
  }
  function hideTyping() {
    el.typingEl.classList.remove('on');
    clearTimeout(state.typingTimer);
  }

  function systemLine(text) {
    var div = document.createElement('div');
    div.className = 'msg system';
    div.textContent = text;
    el.messages.appendChild(div);
  }

  // ---- bootstrap ----
  fetch(base + '/api/chat/bootstrap?site_key=' + encodeURIComponent(siteKey), {
    credentials: 'include',
    headers: sessionHeaders(), // Pass 24: restore without relying on the cookie
  })
    .then(function (r) { return r.json(); })
    .then(function (b) {
      if (!b.ok) return;
      state.accent = b.color || '#1B7CF7';
      state.offline = !!b.offline;
      // Plan capabilities (Pass 23, per kind): photos work on EVERY plan now;
      // voice / files / video only when the plan carries them. No upsell
      // text, no disabled/greyed buttons, no plan wording — buttons the plan
      // doesn't include are simply not there. `media` stays the Pass 22
      // back-compat bit (any non-photo kind) for this file's own fallbacks.
      var c = b.capabilities || {};
      state.caps = {
        photo: !!c.photo,
        voice: !!c.voice,
        file: !!c.file,
        video: !!c.video,
        photoMaxBytes: Number(c.photoMaxBytes) || 1000000,
      };
      state.media = !!(c.media || state.caps.voice || state.caps.file || state.caps.video || state.caps.photo);
      var anyAttach = state.caps.photo || state.caps.file || state.caps.video;
      if (anyAttach) {
        el.attach.hidden = false;
        el.pickPhoto.hidden = !state.caps.photo;
        el.pickVideo.hidden = !state.caps.video;
        el.pickFile.hidden = !state.caps.file;
      }
      if (state.caps.voice && rec.mime) el.mic.hidden = false;
      // Premium sites may remove the "Supported by" footer (Pass 23 —
      // enforced server-side at the config write; the flag is a capability,
      // not plan wording).
      if (b.hide_branding && el.brandbar) el.brandbar.hidden = true;
      document.documentElement.style.setProperty('--accent', state.accent);
      el.title.textContent = b.greeting || 'Chat';
      el.presence.className = 'dot' + (state.offline ? ' off' : '');
      if (state.offline) systemLine("We're away — leave a message, we'll reply in the morning.");
      (b.history || []).forEach(function (m) { addMsg(m); if (m.created_at) state.cursor = m.created_at; });
      if ((b.history || []).some(function (m) { return m.role === 'owner'; })) maybeShowRate();
      if (!b.history || b.history.length === 0) {
        el.chips.hidden = false;
        ['What are your hours?', 'Can you help me?'].forEach(function (q) {
          var c = document.createElement('button');
          c.className = 'chip';
          c.type = 'button';
          c.textContent = q;
          c.addEventListener('click', function () { el.text.value = q; el.text.focus(); });
          el.chips.appendChild(c);
        });
      }
      if (b.session_token) saveToken(b.session_token); // provisioned (fresh) or restored (sliding expiry)
      if (b.session_id) {
        state.sessionId = b.session_id;
        // Live transport only when the session actually EXISTS (history came
        // back): a freshly provisioned id has no row yet and the upgrade
        // would 404-loop. The first successful send connects instead.
        if ((b.history || []).length) {
          connectWs();
          schedulePoll(state.pollDelay);
        }
      }
      styleReadMarks();
    })
    .catch(function () { systemLine('Could not reach the chat service.'); });

  // ---- send (optimistic UI, idempotent by client_message_id) ----
  el.composer.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = el.text.value.trim();
    // Pass 24 first-send fix: a first-time visitor has no session yet — the
    // server births one from the provisioned identity this bootstrap handed
    // us (or mints a fresh one) and returns it. Blocking here used to DROP
    // the visitor's very first message silently.
    if (!text) return;
    // Honeypot: bots fill the hidden field; real users never see it.
    if (el.website.value) { el.text.value = ''; return; }
    var clientMessageId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()) + Date.now());
    var optimistic = addMsg({ role: 'visitor', text: text, created_at: new Date().toISOString() }, true);
    el.text.value = '';
    el.send.disabled = true;

    fetch(base + '/api/chat', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, sessionHeaders()),
      credentials: 'include',
      body: JSON.stringify({
        site_key: siteKey,
        session_id: state.sessionId,
        client_message_id: clientMessageId,
        text: text,
        page_url: referrer,
        name: state.lead.name,
        email: state.lead.email,
        phone: state.lead.phone,
      }),
    })
      .then(function (r) { return r.json(); })
      .then(function (b) {
        el.send.disabled = false;
        if (b.ok) {
          optimistic.classList.remove('pending');
          var marks = optimistic.querySelector('.meta span');
          if (marks) marks.textContent = b.delivered ? ' ✓✓' : ' ✓';
          if (b.message_id) seen[b.message_id] = true;
          if (b.session_token) saveToken(b.session_token);
          if (b.session_id) state.sessionId = b.session_id;
          connectWs();
          resetPoll();
        } else if (b.error && b.error.code === 'rate_limited') {
          systemLine("You're sending fast — take a breath.");
          el.send.disabled = true;
          setTimeout(function () { el.send.disabled = false; }, b.retryAfterMs || 5000);
        } else {
          markFailed(optimistic, text, clientMessageId);
        }
      })
      .catch(function () { el.send.disabled = false; markFailed(optimistic, text, clientMessageId); });
  });

  function markFailed(bubble, text, cmid) {
    bubble.classList.add('failed');
    bubble.title = 'Tap to retry';
    var marks = bubble.querySelector('.meta span');
    if (marks) marks.textContent = ' ⚠';
    bubble.style.cursor = 'pointer';
    bubble.addEventListener('click', function retry() {
      bubble.remove();
      el.text.value = text;
      // Re-POST with the SAME client_message_id: server-side idempotency
      // guarantees no duplicate row even if the first POST actually landed.
      var evt = new Event('submit', { cancelable: true });
      el.composer.dispatchEvent(evt);
    }, { once: true });
  }

  // ---- media exchange (Pass 17 photos, Pass 19 voice + PDF files) ----
  // 📎 opens a menu (Photo / File). Photos: canvas-resize to ≤1280px JPEG
  // (strips EXIF). Files: PDF only, ≤2 MB, straight through. Voice: 🎙 below
  // — see the recorder section. All three: POST /api/chat/media (raw bytes,
  // signed session cookie, kind param) → POST /api/chat with {media_id,
  // caption}. The optimistic bubble previews the LOCAL blob — the visitor
  // sees their own media instantly, zero extra KV reads.
  el.attach.addEventListener('click', function (ev) {
    ev.stopPropagation();
    el.attachMenu.hidden = !el.attachMenu.hidden;
  });
  document.addEventListener('click', function (ev) {
    if (!el.attachMenu.hidden && !el.attachMenu.contains(ev.target) && ev.target !== el.attach) {
      el.attachMenu.hidden = true;
    }
  });
  el.pickPhoto.addEventListener('click', function () { el.attachMenu.hidden = true; el.file.click(); });
  el.pickVideo.addEventListener('click', function () { el.attachMenu.hidden = true; el.vidfile.click(); });
  el.pickFile.addEventListener('click', function () { el.attachMenu.hidden = true; el.pdffile.click(); });

  el.vidfile.addEventListener('change', function () {
    var f = el.vidfile.files && el.vidfile.files[0];
    el.vidfile.value = '';
    if (!f || !state.sessionId) return;
    if (!/^video\/(mp4|quicktime|webm)$/.test(f.type) && !/\.(mp4|mov|webm)$/i.test(f.name)) {
      systemLine('Videos only — MP4, MOV or WebM.');
      return;
    }
    if (f.size > 8 * 1024 * 1024) {
      systemLine('That video is too large — 8 MB maximum.');
      return;
    }
    var caption = el.text.value.trim();
    el.text.value = '';
    var localUrl = URL.createObjectURL(f);
    var bubble = addMsg({ role: 'visitor', text: caption, media: { id: localUrl, kind: 'video' }, created_at: new Date().toISOString() }, true);
    el.attach.classList.add('sending');
    el.send.disabled = true;
    uploadMedia(f, 'video', f.name).then(function (r) {
      el.attach.classList.remove('sending');
      el.send.disabled = false;
      if (!r || !r.ok || !r.media_id) { failMedia(bubble, localUrl); return; }
      postChat({ media_id: r.media_id, text: caption }, bubble, localUrl);
    });
  });

  el.file.addEventListener('change', function () {
    var f = el.file.files && el.file.files[0];
    el.file.value = '';
    if (!f || !state.sessionId) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) {
      // HEIC and friends: one honest generic line — no format names, no plan wording.
      systemLine("This photo format isn't supported — please pick a JPG, PNG or WebP.");
      return;
    }
    var cap = state.caps.photoMaxBytes || 1000000;
    if (f.size <= cap) {
      // Already inside the cap: full quality straight through (Premium's
      // "full quality" promise; small Free photos skip recompression too).
      sendPhotoBlob(f, null, null);
      return;
    }
    // Client-side compression (Pass 23): canvas re-encode strips EXIF and
    // walks a quality/size ladder until the photo fits the plan's cap.
    toJpegScaled(f, cap, function (blob, w, h) {
      if (!blob) { systemLine("This photo format isn't supported."); return; }
      if (blob.size > cap) {
        systemLine('That photo is too large even after compressing — try a smaller one or describe it in text.');
        return;
      }
      sendPhotoBlob(blob, w, h);
    });
  });

  function sendPhotoBlob(blob, w, h) {
    var caption = el.text.value.trim();
    el.text.value = '';
    var localUrl = URL.createObjectURL(blob);
    var bubble = addMsg({ role: 'visitor', text: caption, media: { id: localUrl, w: w || 0, h: h || 0, kind: 'photo' }, created_at: new Date().toISOString() }, true);
    el.attach.classList.add('sending');
    el.send.disabled = true;
    uploadMedia(blob, 'photo', null, null, w, h).then(function (r) {
      el.attach.classList.remove('sending');
      el.send.disabled = false;
      if (!r || !r.ok || !r.media_id) {
        failMedia(bubble, localUrl, r && r.error && r.error.message ? r.error.message : null);
        return;
      }
      postChat({ media_id: r.media_id, text: caption }, bubble, localUrl);
    });
  }

  el.pdffile.addEventListener('change', function () {
    var f = el.pdffile.files && el.pdffile.files[0];
    el.pdffile.value = '';
    if (!f || !state.sessionId) return;
    if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) {
      systemLine('PDF files only.');
      return;
    }
    if (f.size > 2 * 1024 * 1024) {
      systemLine('That file is too large — 2 MB maximum.');
      return;
    }
    var caption = el.text.value.trim();
    el.text.value = '';
    var localUrl = URL.createObjectURL(f);
    var bubble = addMsg({ role: 'visitor', text: caption, media: { id: localUrl, kind: 'file', name: f.name } }, true);
    el.attach.classList.add('sending');
    el.send.disabled = true;
    uploadMedia(f, 'file', f.name).then(function (r) {
      el.attach.classList.remove('sending');
      el.send.disabled = false;
      if (!r || !r.ok || !r.media_id) { failMedia(bubble, localUrl); return; }
      postChat({ media_id: r.media_id, text: caption }, bubble, localUrl);
    });
  });

  function uploadMedia(blob, kind, name, dur, w, h) {
    var q = '?site_key=' + encodeURIComponent(siteKey) + '&kind=' + kind;
    if (name) q += '&name=' + encodeURIComponent(name);
    if (dur) q += '&dur=' + dur;
    if (w) q += '&w=' + w + '&h=' + h;
    return fetch(base + '/api/chat/media' + q, {
      method: 'POST',
      credentials: 'include',
      headers: Object.assign({ 'content-type': blob.type || 'application/octet-stream' }, sessionHeaders()),
      body: blob,
    }).then(function (r) {
      if (r.status === 401) clearToken(); // session unknown/expired → fresh start on the next send
      return r.json();
    }).catch(function () { return null; });
  }

  // ---- voice recorder (Pass 19) ----
  // Tap 🎙 → record → tap again (or 120 s auto-stop) → upload → send.
  // The recorder's mime decides what Telegram gets: Firefox's OGG/Opus
  // arrives as a true voice note, Chrome's webm as a playable audio file —
  // the server sniff accepts both. Missing MediaRecorder → the button
  // stays hidden (no broken affordance).
  var rec = { mr: null, stream: null, chunks: [], t0: 0, stopper: null, active: false, mime: '' };
  var MR = window.MediaRecorder;
  if (MR && typeof MR.isTypeSupported === 'function') {
    var mimes = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    for (var mi = 0; mi < mimes.length; mi++) {
      try { if (MR.isTypeSupported(mimes[mi])) { rec.mime = mimes[mi]; break; } } catch (e) {}
    }
  }
  // The mic stays hidden until bootstrap confirms the plan capability too —
  // the provisional show was removed so a free site never flashes the button.
  el.mic.hidden = true;

  el.mic.addEventListener('click', function () {
    if (rec.active) { stopRecording(); return; }
    startRecording();
  });

  function startRecording() {
    if (!state.sessionId) return;
    var finish = function (stream) {
      rec.stream = stream;
      try { rec.mr = new MR(stream, rec.mime ? { mimeType: rec.mime } : undefined); }
      catch (e) { rec.mr = new MR(stream); }
      rec.chunks = [];
      rec.mr.addEventListener('dataavailable', function (ev) {
        if (ev.data && ev.data.size) rec.chunks.push(ev.data);
      });
      rec.mr.addEventListener('stop', function () { finishRecording(); }, { once: true });
      rec.mr.start(250);
      rec.t0 = Date.now();
      rec.active = true;
      el.mic.classList.add('rec');
      el.rectime.classList.add('on');
      rec.stopper = setTimeout(stopRecording, 120000); // hard cap: 2 minutes
    };
    var fail = function () {
      systemLine('Microphone permission is needed for voice notes.');
    };
    try {
      var getUserMedia = (navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
        ? navigator.mediaDevices.getUserMedia({ audio: true })
        : Promise.reject(new Error('no mediaDevices'));
      getUserMedia.then(finish).catch(fail);
    } catch (e) { fail(); }
  }

  function stopRecording() {
    clearTimeout(rec.stopper);
    try { rec.mr && rec.mr.state !== 'inactive' && rec.mr.stop(); } catch (e) {}
  }

  function finishRecording() {
    var durSec = Math.max(0, Math.round((Date.now() - rec.t0) / 1000));
    if (rec.stream) { rec.stream.getTracks().forEach(function (t) { t.stop(); }); rec.stream = null; }
    rec.active = false;
    el.mic.classList.remove('rec');
    el.rectime.classList.remove('on');
    var blob = new Blob(rec.chunks, { type: rec.mime || 'audio/webm' });
    if (durSec < 1 || !blob.size) {
      systemLine('Recording too short — hold the mic a little longer.');
      return;
    }
    if (blob.size > 2 * 1024 * 1024) {
      systemLine('That voice note is too long — keep it under 2 minutes.');
      return;
    }
    var caption = el.text.value.trim();
    el.text.value = '';
    var localUrl = URL.createObjectURL(blob);
    var bubble = addMsg({ role: 'visitor', text: caption, media: { id: localUrl, kind: 'voice', dur: durSec }, created_at: new Date().toISOString() }, true);
    el.mic.disabled = true;
    el.send.disabled = true;
    uploadMedia(blob, 'voice', null, durSec).then(function (r) {
      el.mic.disabled = false;
      el.send.disabled = false;
      if (!r || !r.ok || !r.media_id) { failMedia(bubble, localUrl); return; }
      postChat({ media_id: r.media_id, text: caption }, bubble, localUrl);
    });
  }

  function postChat(extra, bubble, localUrl) {
    var cmid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()) + Date.now());
    var body = {
      site_key: siteKey,
      session_id: state.sessionId,
      client_message_id: cmid,
      page_url: referrer,
      name: state.lead.name,
      email: state.lead.email,
      phone: state.lead.phone,
      website: el.website.value,
    };
    for (var k in extra) body[k] = extra[k];
    return fetch(base + '/api/chat', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, sessionHeaders()),
      credentials: 'include',
      body: JSON.stringify(body),
    })
      .then(function (r) { return r.json(); })
      .then(function (b) {
        el.send.disabled = false;
        if (b.ok) {
          finishOk(bubble, b);
        } else if (b.error && b.error.code === 'rate_limited') {
          bubble.remove();
          if (localUrl) URL.revokeObjectURL(localUrl);
          systemLine("You're sending fast — take a breath.");
          el.send.disabled = true;
          setTimeout(function () { el.send.disabled = false; }, b.retryAfterMs || 5000);
        } else {
          failMedia(bubble, localUrl);
        }
        return b;
      })
      .catch(function () { el.send.disabled = false; failMedia(bubble, localUrl); });
  }

  function finishOk(bubble, b) {
    bubble.classList.remove('pending');
    var marks = bubble.querySelector('.meta span');
    if (marks) marks.textContent = b.delivered ? ' ✓✓' : ' ✓';
    if (b.message_id) seen[b.message_id] = true;
    if (b.session_token) saveToken(b.session_token);
    if (b.session_id) state.sessionId = b.session_id;
    connectWs();
    resetPoll();
  }

  function failMedia(bubble, localUrl, hint) {
    bubble.remove();
    if (localUrl) URL.revokeObjectURL(localUrl);
    systemLine(hint || 'Could not send that attachment — try again.');
  }

  // Photo compression ladder (Pass 23): longest edge ≤1600 px, JPEG ~0.8;
  // over the cap → lower quality, then smaller edges, until it fits. The
  // canvas re-encode always strips EXIF. Undecodable input → cb(null).

  function toJpegScaled(file, capBytes, cb) {
    var img = new Image();
    var url = URL.createObjectURL(file);
    var ladder = [
      { max: 1600, q: 0.8 },
      { max: 1600, q: 0.6 },
      { max: 1280, q: 0.6 },
      { max: 1024, q: 0.55 },
      { max: 800, q: 0.5 },
      { max: 640, q: 0.45 },
    ];
    img.onload = function () {
      URL.revokeObjectURL(url);
      var w = img.naturalWidth || img.width;
      var h = img.naturalHeight || img.height;
      if (!w || !h) { cb(null, 0, 0); return; }
      var i = 0;
      var attempt = function () {
        if (i >= ladder.length) { cb(null, 0, 0); return; }
        var step = ladder[i++];
        try {
          var s = Math.min(1, step.max / Math.max(w, h));
          var cw = Math.max(1, Math.round(w * s));
          var ch = Math.max(1, Math.round(h * s));
          var cv = document.createElement('canvas');
          cv.width = cw;
          cv.height = ch;
          var ctx = cv.getContext('2d');
          ctx.fillStyle = '#ffffff'; // flatten transparency before JPEG encoding
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          cv.toBlob(function (blob) {
            if (blob && blob.size <= capBytes) cb(blob, cw, ch);
            else attempt();
          }, 'image/jpeg', step.q);
        } catch (e) { cb(null, 0, 0); }
      };
      attempt();
    };
    img.onerror = function () { URL.revokeObjectURL(url); cb(null, 0, 0); };
    img.src = url;
  }
  function openLightbox(src) {
    el.lightboxImg.src = src;
    el.lightbox.classList.add('open');
  }
  el.lightbox.addEventListener('click', function () {
    el.lightbox.classList.remove('open');
    el.lightboxImg.src = '';
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && el.lightbox.classList.contains('open')) {
      el.lightbox.classList.remove('open');
      el.lightboxImg.src = '';
    }
  });

  // ---- WebSocket transport (hibernating DO) ----
  // Reconnect policy (Pass 20): retry forever with capped exponential
  // backoff (1s → 15s) — a DO hiccup must not demote the session to
  // polling for the rest of the page's life; the poll stays as the safety
  // net at all times. Retries reset on a successful hello. The reconnect
  // chip shows only during the first two attempts (after that it's noise).
  function connectWs() {
    if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
    if (!state.sessionToken) return; // Pass 24: the WS rides the signed token (st=) — no token, no live transport
    try {
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var ws = new WebSocket(proto + '//' + location.host + '/api/ws?st=' +
        encodeURIComponent(state.sessionToken) + '&site_key=' + encodeURIComponent(siteKey));
      state.ws = ws;
      ws.onmessage = function (ev) {
        var f = {};
        try { f = JSON.parse(ev.data); } catch (e) { return; }
        if (f.type === 'hello') {
          state.wsRetries = 0; // live again
          el.reconnecting.style.display = 'none';
          (f.events || []).forEach(function (e2) { applyEvent(e2); });
        } else if (f.type === 'typing') {
          showTyping();
        } else if (f.type === 'owner_message') {
          hideTyping();
          applyEvent(f);
          resetPoll();
        }
      };
      ws.onclose = function () {
        state.ws = null;
        state.wsRetries++;
        var wait = Math.min(1000 * Math.pow(2, state.wsRetries - 1), 15000);
        if (state.wsRetries <= 2) el.reconnecting.style.display = 'block';
        setTimeout(connectWs, wait);
        resetPoll();
      };
      ws.onerror = function () { try { ws.close(); } catch (e) {} };
      // App-level ping every 30 s: the DO's setWebSocketAutoResponse answers
      // without waking the DO (hibernating sockets stay hibernated).
      var ping = setInterval(function () {
        if (ws.readyState === 1) ws.send('ping');
        else clearInterval(ping);
      }, 30000);
    } catch (e) {
      // Constructors don't throw in practice; nothing to fall back to here.
    }
  }

  function applyEvent(ev) {
    if (ev.seq && ev.seq <= state.lastSeq) return; // exactly-once by seq
    if (ev.seq) state.lastSeq = ev.seq;
    hideTyping(); // any replayed owner message clears stale presence
    addMsg({
      id: ev.message_id || null,
      role: 'owner',
      text: ev.text,
      media: ev.media || null,
      created_at: ev.created_at || new Date().toISOString(),
    });
  }

  // ---- activity-adaptive poll fallback ----
  function schedulePoll(ms) {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(poll, ms);
  }
  function resetPoll() {
    state.pollDelay = 5000;
    schedulePoll(state.pollDelay);
  }
  function poll() {
    if (document.hidden) {          // hidden tab: paused entirely
      schedulePoll(10000);
      return;
    }
    if (!state.sessionId) { schedulePoll(state.pollDelay); return; }
    fetch(base + '/api/chat/poll?site_key=' + encodeURIComponent(siteKey) +
          '&after=' + encodeURIComponent(state.cursor), {
      credentials: 'include',
      headers: sessionHeaders(), // Pass 24: the poll is the no-cookie safety net
    })
      .then(function (r) { return r.json(); })
      .then(function (b) {
        if (!b.ok && b.error && b.error.code === 'not_found') {
          // Session gone (expired token, retention): drop the stored identity
          // and start fresh — no loop (poll self-pauses without a session),
          // no duplicate bubbles (the DOM stays as it is).
          clearToken();
          schedulePoll(state.pollDelay);
          return;
        }
        if (b.ok && b.messages && b.messages.length) {
          b.messages.forEach(function (m) {
            addMsg(m);
            if (m.created_at > state.cursor) state.cursor = m.created_at;
          });
          state.pollDelay = 5000;    // any new message resets to 5 s
        } else {
          state.pollDelay = Math.min(state.pollDelay * 2, 40000); // empty → double, 40 s cap
        }
        schedulePoll(state.pollDelay);
      })
      .catch(function () {
        state.pollDelay = Math.min(state.pollDelay * 2, 40000);
        schedulePoll(state.pollDelay);
      });
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.sessionToken) {
      poll(); // immediate catch-up on show
      connectWs(); // and reattempt the live transport right away
    }
  });

  el.close.addEventListener('click', function () {
    window.parent.postMessage({ standby: 'close' }, '*');
  });
})();
