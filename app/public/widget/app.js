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
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightbox-img'),
  };

  var state = {
    sessionId: null,
    cursor: '',       // last created_at seen
    lastSeq: 0,       // DO event log cursor
    accent: '#1B7CF7',
    offline: false,
    ws: null,
    wsRetries: 0,
    pollTimer: null,
    pollDelay: 5000,
    lead: { name: null, email: null, phone: null }, // optional contact details
  };

  document.documentElement.style.setProperty('--accent', state.accent);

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
  function addMsg(m, pending) {
    if (m.id) {
      if (seen[m.id]) return null;
      seen[m.id] = true;
    }
    var div = document.createElement('div');
    div.className = 'msg ' + m.role + (pending ? ' pending' : '');
    if (m.media && typeof m.media.id === 'string') {
      div.className += ' media';
      var src = m.media.id.indexOf('blob:') === 0 ? m.media.id
        : (/^[0-9a-f]{32}$/.test(m.media.id) ? base + '/api/media/' + m.media.id : null);
      if (src) {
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
    return div;
  }

  function marksFor(status) {
    if (status === 'sent') return ' ✓';
    if (status === 'delivered') return ' ✓✓';
    if (status === 'read') return ' ✓✓';
    return '';
  }

  function styleReadMarks() {
    el.messages.querySelectorAll('.msg.visitor .meta span').forEach(function (s) {
      if ((s.textContent || '').indexOf('✓✓') >= 0) {
        s.style.color = s.textContent.indexOf('read') >= 0 ? '' : 'inherit';
      }
    });
  }

  function systemLine(text) {
    var div = document.createElement('div');
    div.className = 'msg system';
    div.textContent = text;
    el.messages.appendChild(div);
  }

  // ---- bootstrap ----
  fetch(base + '/api/chat/bootstrap?site_key=' + encodeURIComponent(siteKey))
    .then(function (r) { return r.json(); })
    .then(function (b) {
      if (!b.ok) return;
      state.accent = b.color || '#1B7CF7';
      state.offline = !!b.offline;
      document.documentElement.style.setProperty('--accent', state.accent);
      el.title.textContent = b.greeting || 'Chat';
      el.presence.className = 'dot' + (state.offline ? ' off' : '');
      if (state.offline) systemLine("We're away — leave a message, we'll reply in the morning.");
      (b.history || []).forEach(function (m) { addMsg(m); if (m.created_at) state.cursor = m.created_at; });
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
      if (b.session_id) {
        state.sessionId = b.session_id;
        connectWs();
        schedulePoll(state.pollDelay);
      }
      styleReadMarks();
    })
    .catch(function () { systemLine('Could not reach the chat service.'); });

  // ---- send (optimistic UI, idempotent by client_message_id) ----
  el.composer.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = el.text.value.trim();
    if (!text || !state.sessionId) return;
    // Honeypot: bots fill the hidden field; real users never see it.
    if (el.website.value) { el.text.value = ''; return; }
    var clientMessageId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()) + Date.now());
    var optimistic = addMsg({ role: 'visitor', text: text, created_at: new Date().toISOString() }, true);
    el.text.value = '';
    el.send.disabled = true;

    fetch(base + '/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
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

  // ---- photo exchange (Pass 17) ----
  // 📎 → file → canvas-resize to ≤1280px JPEG (strips EXIF as a side effect)
  // → POST /api/chat/media (raw bytes, signed session cookie) → POST /api/chat
  // with {media_id, caption}. The optimistic bubble previews the LOCAL blob —
  // the visitor sees their own photo instantly, zero extra KV reads.
  el.attach.addEventListener('click', function () { el.file.click(); });
  el.file.addEventListener('change', function () {
    var f = el.file.files && el.file.files[0];
    el.file.value = '';
    if (!f || !state.sessionId) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) {
      systemLine('Images only — JPG, PNG or WebP.');
      return;
    }
    toJpeg(f, function (blob, w, h) {
      if (!blob) { systemLine("Couldn't read that image."); return; }
      if (blob.size > 2 * 1024 * 1024) {
        systemLine('That image is too large even after resizing.');
        return;
      }
      var caption = el.text.value.trim();
      el.text.value = '';
      var localUrl = URL.createObjectURL(blob);
      var bubble = addMsg({ role: 'visitor', text: caption, media: { id: localUrl, w: w, h: h }, created_at: new Date().toISOString() }, true);
      el.attach.classList.add('sending');
      el.send.disabled = true;
      uploadPhoto(blob, w, h).then(function (r) {
        el.attach.classList.remove('sending');
        el.send.disabled = false;
        if (!r || !r.ok || !r.media_id) { failMedia(bubble, localUrl); return; }
        postChat({ media_id: r.media_id, text: caption }, bubble, localUrl);
      });
    });
  });

  function uploadPhoto(blob, w, h) {
    var q = '?site_key=' + encodeURIComponent(siteKey) + '&w=' + w + '&h=' + h;
    return fetch(base + '/api/chat/media' + q, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': blob.type || 'image/jpeg' },
      body: blob,
    }).then(function (r) { return r.json(); }).catch(function () { return null; });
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
      headers: { 'content-type': 'application/json' },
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
    if (b.session_id) state.sessionId = b.session_id;
    connectWs();
    resetPoll();
  }

  function failMedia(bubble, localUrl) {
    bubble.remove();
    if (localUrl) URL.revokeObjectURL(localUrl);
    systemLine('Could not send the photo — try again.');
  }

  function toJpeg(file, cb) {
    var img = new Image();
    var url = URL.createObjectURL(file);
    img.onload = function () {
      try {
        var MAXD = 1280;
        var w = img.naturalWidth || img.width;
        var h = img.naturalHeight || img.height;
        var s = Math.min(1, MAXD / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * s));
        var ch = Math.max(1, Math.round(h * s));
        var cv = document.createElement('canvas');
        cv.width = cw;
        cv.height = ch;
        var ctx = cv.getContext('2d');
        ctx.fillStyle = '#ffffff'; // flatten transparency before JPEG encoding
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        URL.revokeObjectURL(url);
        cv.toBlob(function (blob) { cb(blob, cw, ch); }, 'image/jpeg', 0.8);
      } catch (e) {
        URL.revokeObjectURL(url);
        cb(null, 0, 0);
      }
    };
    img.onerror = function () { URL.revokeObjectURL(url); cb(null, 0, 0); };
    img.src = url;
  }

  // ---- lightbox ----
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
  function connectWs() {
    if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
    if (!state.sessionId || state.wsRetries >= 2) return; // permanent poll fallback
    try {
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var ws = new WebSocket(proto + '//' + location.host + '/api/ws?session_id=' +
        encodeURIComponent(state.sessionId) + '&site_key=' + encodeURIComponent(siteKey));
      state.ws = ws;
      el.reconnecting.style.display = 'none';
      ws.onmessage = function (ev) {
        var f = {};
        try { f = JSON.parse(ev.data); } catch (e) { return; }
        if (f.type === 'hello') {
          (f.events || []).forEach(function (e2) { applyEvent(e2); });
        } else if (f.type === 'owner_message') {
          applyEvent(f);
          resetPoll();
        }
      };
      ws.onclose = function () {
        state.ws = null;
        state.wsRetries++;
        if (state.wsRetries < 3) {
          el.reconnecting.style.display = 'block';
          setTimeout(connectWs, 1000 * state.wsRetries);
        }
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
      state.wsRetries = 3;
    }
  }

  function applyEvent(ev) {
    if (ev.seq && ev.seq <= state.lastSeq) return; // exactly-once by seq
    if (ev.seq) state.lastSeq = ev.seq;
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
          '&after=' + encodeURIComponent(state.cursor), { credentials: 'include' })
      .then(function (r) { return r.json(); })
      .then(function (b) {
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
    if (!document.hidden && state.sessionId) { poll(); } // immediate catch-up on show
  });

  el.close.addEventListener('click', function () {
    window.parent.postMessage({ standby: 'close' }, '*');
  });
})();
