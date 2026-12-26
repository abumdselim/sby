/* Standby widget loader — ~2 KB gzipped (chat-bubble icon, ✕ morph and the
   spring open/close choreography ride inside that budget).
   Usage: <script>window.STANDBY={siteKey:"...",baseUrl:"https://chat.standby.im"};</script>
          <script src="https://chat.standby.im/widget.js" defer></script> */
(function () {
  var cfg = window.STANDBY;
  if (!cfg || !cfg.siteKey) return;
  var base = cfg.baseUrl || '';
  var open = false;
  var left = cfg.position === 'bottom-left';

  // ---- injected sheet: open/close choreography ----
  // One GPU transform (scale from the launcher corner) + opacity; closed is
  // NOT display:none — the panel stays alive (state, WebSocket, scroll);
  // pointer-events:none while hidden. Reduced motion: opacity only.
  var style = document.createElement('style');
  style.textContent =
    '@media(max-width:768px){#standby-panel{width:100vw!important;max-width:100vw!important;height:100vh!important;max-height:100vh!important;right:0!important;left:0!important;bottom:0!important;border-radius:0!important}}' +
    '#standby-panel{transition:transform .34s cubic-bezier(.22,1.2,.36,1),opacity .22s ease}' +
    '#standby-panel.closed{opacity:0;transform:scale(.72) translateY(16px);pointer-events:none}' +
    '@media(prefers-reduced-motion:reduce){#standby-panel{transition:opacity .12s linear;transform:none!important}}' +
    '#standby-btn svg{transition:transform .2s ease,opacity .2s ease}' +
    '#standby-btn.x #standby-ic-chat{transform:rotate(90deg) scale(.6);opacity:0}' +
    '#standby-btn:not(.x) #standby-ic-x{transform:rotate(-90deg) scale(.6);opacity:0}' +
    '@media(prefers-reduced-motion:reduce){#standby-btn svg{transition:opacity .12s linear;transform:none!important}}';
  document.head.appendChild(style);

  // ---- launcher: a chat-bubble icon (not a logo) that morphs to ✕ ----
  var btn = document.createElement('button');
  btn.id = 'standby-btn';
  btn.setAttribute('aria-label', cfg.ariaLabel || 'Open chat');
  btn.style.cssText =
    'position:fixed;' + (left ? 'left:20px' : 'right:20px') +
    ';bottom:20px;width:44px;height:44px;border-radius:50%;border:0;cursor:pointer;z-index:2147483000;' +
    'background:' + (cfg.color || '#1B7CF7') +
    ';box-shadow:0 4px 14px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;' +
    'padding:0;transition:transform .15s ease;';
  btn.onmouseenter = function () { btn.style.transform = 'scale(1.08)'; };
  btn.onmouseleave = function () { btn.style.transform = 'none'; };

  // Inline SVG icons — render instantly, no network round-trip.
  var NS = 'http://www.w3.org/2000/svg';
  function svgIcon(path, id) {
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', '24');
    s.setAttribute('height', '24');
    s.id = id;
    s.style.cssText = 'position:absolute;width:24px;height:24px;pointer-events:none;fill:#fff;';
    var p = document.createElementNS(NS, 'path');
    p.setAttribute('d', path);
    s.appendChild(p);
    return s;
  }
  // Chat bubble + close, overlaid — the CSS above crossfades them.
  btn.appendChild(svgIcon('M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2Z', 'standby-ic-chat'));
  btn.appendChild(svgIcon('M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12Z', 'standby-ic-x'));
  btn.setAttribute('aria-expanded', 'false');

  var frame = null;

  function mount() {
    frame = document.createElement('div');
    frame.id = 'standby-panel';
    frame.className = 'closed'; // starts closed → the open transition runs once, below
    frame.style.cssText =
      'position:fixed;' + (left ? 'left:20px' : 'right:20px') +
      ';bottom:76px;width:360px;height:520px;max-width:calc(100vw - 40px);max-height:calc(100vh - 96px);' +
      'border-radius:14px;overflow:hidden;z-index:2147483000;box-shadow:0 12px 40px rgba(0,0,0,.28);' +
      'transform-origin:' + (left ? 'left bottom' : 'right bottom') + ';';
    var ifr = document.createElement('iframe');
    ifr.src = base + '/widget/index.html?site_key=' + encodeURIComponent(cfg.siteKey) +
      '&referrer=' + encodeURIComponent(location.href);
    ifr.style.cssText = 'width:100%;height:100%;border:0;';
    ifr.title = 'Chat';
    // Voice notes (Pass 19): the iframe must be granted the mic up front —
    // getUserMedia inside a cross-origin iframe without allow="microphone"
    // is denied by every modern browser, and it cannot be requested later.
    ifr.setAttribute('allow', 'microphone');
    frame.appendChild(ifr);
    document.body.appendChild(frame);
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { frame.className = ''; });
    });
  }

  btn.addEventListener('click', function () {
    open = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('x', open);
    if (open) {
      if (!frame) mount();
      else frame.className = '';
      try { sessionStorage.setItem('standby:opened', '1'); } catch (e) {}
    } else if (frame) {
      frame.className = 'closed'; // stays mounted & alive — instant reopen
    }
  });
  document.body ? document.body.appendChild(btn) : document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(btn); });
})();
