/* Standby widget loader — target ≤ 2 KB gzipped.
   Usage: <script>window.STANDBY={siteKey:"...",baseUrl:"https://chat.standby.im"};</script>
          <script src="https://chat.standby.im/widget.js" defer></script> */
(function () {
  var cfg = window.STANDBY;
  if (!cfg || !cfg.siteKey) return;
  var base = cfg.baseUrl || '';
  var open = false;

  var btn = document.createElement('button');
  btn.setAttribute('aria-label', cfg.ariaLabel || 'Open chat');
  btn.style.cssText =
    'position:fixed;' + (cfg.position === 'bottom-left' ? 'left:20px' : 'right:20px') +
    ';bottom:20px;width:44px;height:44px;border-radius:50%;border:0;cursor:pointer;z-index:2147483000;' +
    'background:' + (cfg.color || '#1B7CF7') +
    ';box-shadow:0 4px 14px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;' +
    'transition:transform 120ms ease;';
  // Brand mark: the Standby logo when served from our origin, else inline SVG.
  var icon = document.createElement('img');
  icon.src = base + '/brand/icon.png';
  icon.alt = '';
  icon.width = 22; icon.height = 22;
  icon.style.cssText = 'width:24px;height:24px;pointer-events:none;';
  btn.appendChild(icon);
  btn.setAttribute('aria-expanded', 'false');

  var frame = null;
  var style = document.createElement('style');
  style.textContent =
    '@media(max-width:768px){#standby-panel{width:100vw!important;height:100vh!important;right:0!important;left:0!important;bottom:0!important;border-radius:0!important}}';
  document.head.appendChild(style);

  function mount() {
    frame = document.createElement('div');
    frame.id = 'standby-panel';
    frame.style.cssText =
      'position:fixed;' + (cfg.position === 'bottom-left' ? 'left:20px' : 'right:20px') +
      ';bottom:76px;width:360px;height:520px;max-width:calc(100vw - 40px);max-height:calc(100vh - 96px);' +
      'border-radius:14px;overflow:hidden;z-index:2147483000;box-shadow:0 12px 40px rgba(0,0,0,.28);' +
      'opacity:0;transform:translateY(12px) scale(.98);transition:opacity 240ms cubic-bezier(.2,.7,.3,1),transform 240ms cubic-bezier(.2,.7,.3,1);';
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
      frame.style.opacity = '1';
      frame.style.transform = 'none';
    });
  }

  btn.addEventListener('click', function () {
    open = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      if (!frame) mount();
      else {
        frame.style.display = 'block';
        requestAnimationFrame(function () {
          frame.style.opacity = '1';
          frame.style.transform = 'none';
        });
      }
      try { sessionStorage.setItem('standby:opened', '1'); } catch (e) {}
    } else if (frame) {
      frame.style.opacity = '0';
      frame.style.transform = 'translateY(12px) scale(.98)';
      setTimeout(function () { if (frame) frame.style.display = 'none'; }, 250);
    }
  });
  document.body ? document.body.appendChild(btn) : document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(btn); });
})();
