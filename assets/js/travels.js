// Travels globe: D3 orthographic projection drawn on a canvas, pins from _data/travels.yml.
// Drag to spin, scroll or pinch to zoom. Picking a place flies the globe to it along the
// great circle and fans its photos out of the pin; a photo opens full size in a lightbox.
// Read-only by default. Add `?edit` to the URL for a local draft mode that keeps
// added/removed pins in localStorage and can copy them out as YAML.
// Each place is linkable as /travels/#<slug of its name>.
(function () {
  var KEY = 'ru-travels-v1';
  var ATLAS = 'https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/';
  var DEFAULTS = JSON.parse(document.getElementById('travels-data').textContent);
  var BASE = document.querySelector('.travels-map').dataset.base || '/';
  var EDIT = new URLSearchParams(location.search).has('edit');
  var STILL = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var KINDS = { home: 0, lived: 1, visited: 2 };
  var LABEL = { home: 'Home', lived: 'Lived', visited: 'Visited' };
  var ZMIN = 0.75, ZMAX = 14, ZPLACE = 4; // zoom is relative to the globe fitting the stage
  var SPIN = 4; // idle rotation, degrees per second

  function load() {
    if (!EDIT) return DEFAULTS.slice();
    try { return JSON.parse(localStorage.getItem(KEY)) || DEFAULTS.slice(); } catch (e) { return DEFAULTS.slice(); }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(places.map(clean))); } catch (e) { /* storage unavailable */ }
  }

  var places = load();
  var sel = -1, adding = false;
  var coarse = [], fine = [], hover = null; // country features: 110m while moving, 50m when still

  var stage = document.getElementById('map-stage');
  var canvas = document.getElementById('globe');
  var ctx = canvas.getContext('2d');
  var pinLayer = document.getElementById('globe-pins');
  var reveal = document.getElementById('globe-reveal');
  var tip = document.getElementById('map-tip');
  var projection = d3.geoOrthographic().clipAngle(90).precision(0.4);
  var path = d3.geoPath(projection, ctx);
  var graticule = d3.geoGraticule10();
  var W = 0, H = 0, R = 1, zoom = 1, rot = [0, 0, 0];

  var esc = function (s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  };
  var kindOf = function (d) { return KINDS.hasOwnProperty(d.kind) ? d.kind : 'visited'; };
  // Same result as Jekyll's `slugify`, so other pages can link to a place.
  var slug = function (s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); };
  var url = function (src) { return /^(https?:)?\/\//.test(src) ? src : BASE + src.replace(/^\//, ''); };
  // Cached on each place; keep the cache out of copied YAML and saved drafts.
  var clean = function (p) { var o = {}; for (var q in p) if (q[0] !== '_') o[q] = p[q]; return o; };
  var clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  var center = function () { return [-rot[0], -rot[1]]; };

  // — colours come from the theme's CSS variables —
  var C = {};
  function rgba(hex, a) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return 'rgba(128,128,128,' + a + ')';
    var n = parseInt(m[1], 16);
    return 'rgba(' + (n >> 16 & 255) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function readColors() {
    var cs = getComputedStyle(document.documentElement), v = function (n) { return cs.getPropertyValue(n).trim(); };
    C = { bg: v('--color-bg'), land: v('--map-land'), landHover: v('--map-land-hover'), visited: v('--map-visited'),
      visitedHover: v('--map-visited-hover'), line: v('--map-line'), light: document.documentElement.getAttribute('data-theme') === 'light' };
  }

  // Midpoint of all pins on the sphere, so the first view faces as many of them as possible.
  function pinsCentre() {
    var x = 0, y = 0, z = 0, r = Math.PI / 180;
    places.forEach(function (d) {
      var la = d.lat * r, lo = d.lng * r;
      x += Math.cos(la) * Math.cos(lo); y += Math.cos(la) * Math.sin(lo); z += Math.sin(la);
    });
    if (!places.length || Math.hypot(x, y, z) < 1e-6) return [0, 20];
    return [Math.atan2(y, x) / r, clamp(Math.atan2(z, Math.hypot(x, y)) / r, -10, 25)];
  }

  // — country lookups —
  function countryOf(p) {
    var set = fine.length ? fine : coarse;
    if (p._c !== undefined && p._cn === set.length) return p._c;
    var c = set.find(function (f) { return d3.geoContains(f, [p.lng, p.lat]); });
    p._cn = set.length; p._c = c ? c.properties.name : null;
    return p._c;
  }
  var visitedNames = new Set();
  var layers = { coarse: null, fine: null };
  function splitLayers() {
    visitedNames = new Set(places.map(countryOf).filter(Boolean));
    var split = function (set) {
      return {
        land: { type: 'FeatureCollection', features: set.filter(function (f) { return !visitedNames.has(f.properties.name); }) },
        visited: { type: 'FeatureCollection', features: set.filter(function (f) { return visitedNames.has(f.properties.name); }) }
      };
    };
    layers.coarse = coarse.length ? split(coarse) : null;
    layers.fine = fine.length ? split(fine) : null;
  }

  // — drawing —
  var moving = false; // dragging or animating: draw coarse outlines to keep frames cheap
  function size() {
    W = stage.clientWidth; H = stage.clientHeight;
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    R = Math.max(40, Math.min(W, H) / 2 - 24);
    reveal.classList.toggle('narrow', W < 560);
    request();
  }
  function draw() {
    projection.translate([W / 2, H / 2]).scale(R * zoom).rotate(rot);
    var r = R * zoom, cx = W / 2, cy = H / 2, g;
    ctx.clearRect(0, 0, W, H);

    // atmosphere
    g = ctx.createRadialGradient(cx, cy, r * 0.98, cx, cy, r * 1.14);
    g.addColorStop(0, rgba(C.line, C.light ? 0.10 : 0.12)); g.addColorStop(1, rgba(C.line, 0));
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, r * 1.14, 0, 2 * Math.PI); ctx.fill();

    // ocean
    // ocean: a shade darker than the land in dark mode, lighter in light mode
    ctx.beginPath(); path({ type: 'Sphere' });
    ctx.fillStyle = C.bg; ctx.fill();
    ctx.fillStyle = C.light ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.28)'; ctx.fill();

    ctx.beginPath(); path(graticule);
    ctx.strokeStyle = rgba(C.line, 0.07); ctx.lineWidth = 0.5; ctx.stroke();

    var L = (!moving && layers.fine) || layers.coarse || layers.fine;
    if (L) {
      ctx.lineWidth = 0.5; ctx.strokeStyle = C.bg;
      ctx.beginPath(); path(L.land); ctx.fillStyle = C.land; ctx.fill(); ctx.stroke();
      ctx.beginPath(); path(L.visited); ctx.fillStyle = C.visited; ctx.fill(); ctx.stroke();
      if (hover) {
        ctx.beginPath(); path(hover);
        ctx.fillStyle = visitedNames.has(hover.properties.name) ? C.visitedHover : C.landHover; ctx.fill();
      }
    }

    // light from the upper left, then darken toward the limb so it reads as a ball
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    g = ctx.createRadialGradient(cx - r * 0.4, cy - r * 0.45, 0, cx - r * 0.4, cy - r * 0.45, r * 1.1);
    g.addColorStop(0, C.light ? 'rgba(255,255,255,0.30)' : 'rgba(255,255,255,0.08)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fill();
    g = ctx.createRadialGradient(cx, cy, r * 0.62, cx, cy, r);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, C.light ? 'rgba(60,40,20,0.14)' : 'rgba(0,0,0,0.42)');
    ctx.fillStyle = g; ctx.fill();
    ctx.strokeStyle = rgba(C.line, 0.22); ctx.lineWidth = 1; ctx.stroke();

    placePins();
  }

  // — pins are buttons over the canvas: focusable, hoverable, styled in CSS —
  var pinEls = [];
  function buildPins() {
    pinLayer.innerHTML = '';
    pinEls = places.map(function (d, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'gpin k-' + kindOf(d);
      b.setAttribute('aria-label', d.name);
      b.innerHTML = '<i class="ring"></i><i class="dot"></i><span class="lbl">' + esc(d.name) + '</span>';
      b.addEventListener('mouseenter', function () { showTip('<b>' + esc(d.name) + '</b>' + esc(d.note || '')); });
      b.addEventListener('mousemove', moveTip);
      b.addEventListener('mouseleave', hideTip);
      b.addEventListener('click', function (e) { e.stopPropagation(); hideTip(); select(i, true); });
      pinLayer.appendChild(b);
      return b;
    });
  }
  function placePins() {
    var c = center(), boxes = [];
    var order = places.map(function (d, i) { return i; }).sort(function (a, b) {
      return (b === sel) - (a === sel) || KINDS[kindOf(places[a])] - KINDS[kindOf(places[b])];
    });
    order.forEach(function (i) {
      var d = places[i], el = pinEls[i];
      if (!el) return;
      var ang = d3.geoDistance([d.lng, d.lat], c) * 180 / Math.PI;
      var alpha = clamp((90 - ang) / 6, 0, 1); // fade out over the limb
      var p = projection([d.lng, d.lat]);
      el.style.transform = 'translate(' + p[0].toFixed(1) + 'px,' + p[1].toFixed(1) + 'px)';
      el.style.opacity = alpha;
      el.style.visibility = alpha > 0 ? 'visible' : 'hidden';
      el.classList.toggle('sel', i === sel);
      // Labels: the selected place always, others once zoomed in, skipping any that would overlap.
      var show = alpha > 0.6 && (i === sel || zoom >= 2.4);
      if (show) {
        var b = [p[0] - 6, p[1] - 8, p[0] + 16 + d.name.length * 6.4, p[1] + 8];
        if (i !== sel && boxes.some(function (o) { return b[0] < o[2] && o[0] < b[2] && b[1] < o[3] && o[1] < b[3]; })) show = false;
        else boxes.push(b);
      }
      el.classList.toggle('show-lbl', show);
    });
    // The open photo stack rides along with its pin.
    if (sel >= 0 && places[sel]) {
      var s = places[sel], ps = projection([s.lng, s.lat]);
      var vis = d3.geoDistance([s.lng, s.lat], c) < Math.PI / 2 - 0.05;
      reveal.style.transform = 'translate(' + ps[0].toFixed(1) + 'px,' + ps[1].toFixed(1) + 'px)';
      reveal.style.visibility = vis ? 'visible' : 'hidden';
    }
  }

  // — animation loop: only runs while something is moving —
  var raf = 0, last = 0, fly = null, inertia = null, auto = !STILL, dragging = false;
  function request() { if (!raf) raf = requestAnimationFrame(frame); }
  function frame(t) {
    raf = 0;
    var dt = last ? Math.min(64, t - last) : 16; last = t;
    var more = false;
    if (fly) {
      var k = fly.dur ? clamp((t - fly.t0) / fly.dur, 0, 1) : 1, e = d3.easeCubicInOut(k);
      var p = fly.interp(e);
      rot = [-p[0], -p[1], 0];
      zoom = (fly.z0 + (fly.z1 - fly.z0) * e) * (1 - fly.hop * Math.sin(Math.PI * k));
      if (k >= 1) { var done = fly.done; fly = null; if (done) done(); } else more = true;
    } else if (inertia) {
      rot[0] += inertia[0] * dt; rot[1] = clamp(rot[1] + inertia[1] * dt, -85, 85);
      inertia[0] *= Math.pow(0.94, dt / 16); inertia[1] *= Math.pow(0.94, dt / 16);
      if (Math.abs(inertia[0]) + Math.abs(inertia[1]) < 0.002) inertia = null; else more = true;
    } else if (auto && visible) {
      rot[0] += SPIN * dt / 1000; more = true;
    }
    moving = more || dragging;
    draw();
    if (more) request(); else { last = 0; if (moving) { moving = false; request(); } }
  }
  // Pause the idle spin while the globe is scrolled out of view.
  var visible = true;
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (es) { visible = es[0].isIntersecting; if (visible) request(); }).observe(stage);
  }

  // Fly along the great circle; on long hops pull out mid-flight so the globe turns underneath.
  function flyTo(lng, lat, z1, done) {
    auto = false; inertia = null;
    var from = center(), to = [lng, lat], dist = d3.geoDistance(from, to);
    var z0 = zoom;
    fly = {
      interp: d3.geoInterpolate(from, to), z0: z0, z1: clamp(z1, ZMIN, ZMAX),
      hop: Math.min(0.6, dist / 2.2) * (Math.max(z0, z1) > 1.5 ? 1 : 0.3),
      dur: STILL ? 0 : clamp(650 + 1100 * dist / Math.PI + 120 * Math.abs(Math.log(z1 / z0)), 600, 2200),
      t0: performance.now(), done: done
    };
    request();
  }
  function zoomBy(f) { var c = center(); flyTo(c[0], c[1], zoom * f); }

  // — selection —
  function select(i, travel) {
    sel = i;
    var d = places[i];
    closeReveal();
    if (d) {
      history.replaceState(null, '', '#' + slug(d.name));
      if (travel) flyTo(d.lng, d.lat, Math.max(zoom, ZPLACE), function () { openReveal(i); });
      else openReveal(i);
    } else {
      history.replaceState(null, '', location.pathname + location.search);
    }
    render();
  }
  function openReveal(i) {
    if (i !== sel) return;
    var d = places[i], photos = d.photos || [];
    if (!photos.length) return;
    var shown = photos.slice(0, 3), n = shown.length;
    reveal.innerHTML = '<div class="stack">' + shown.map(function (p, j) {
      var tilt = n === 1 ? -2 : (j - (n - 1) / 2) * 6;
      var more = j === n - 1 && photos.length > n ? '<span class="more">+' + (photos.length - n) + '</span>' : '';
      return '<button type="button" class="print" data-i="' + j + '" style="--r:' + tilt + 'deg;--x:' + (j * 14) + 'px;--y:' + (-j * 6) + 'px;animation-delay:' + (j * 110) + 'ms">' +
        '<img src="' + esc(url(p.src)) + '" alt="' + esc(p.alt || '') + '" style="animation-delay:' + (j * 110 + 120) + 'ms">' +
        '<span class="cap">' + esc(d.name) + more + '</span></button>';
    }).join('') + '</div>';
    reveal.hidden = false;
    reveal.querySelectorAll('.print').forEach(function (b) {
      b.addEventListener('click', function (e) { e.stopPropagation(); openLightbox(i, +b.dataset.i); });
    });
    placePins();
  }
  function closeReveal() { reveal.hidden = true; reveal.innerHTML = ''; }

  function render() {
    splitLayers();
    document.getElementById('n-places').textContent = places.length;
    if (coarse.length || fine.length) document.getElementById('n-countries').textContent = visitedNames.size;
    var list = document.getElementById('map-list');
    list.innerHTML = '';
    places.forEach(function (d, i) {
      var li = document.createElement('li'), n = (d.photos || []).length;
      li.tabIndex = 0;
      li.className = i === sel ? 'sel' : '';
      li.innerHTML = '<span class="sq k-' + kindOf(d) + '"></span><div class="nm"><b>' + esc(d.name) + '</b><span>' +
        esc([d.note || LABEL[kindOf(d)], d.when].filter(Boolean).join(' · ')) + '</span></div>' +
        '<span class="cam">' + (n ? n + (n > 1 ? ' photos' : ' photo') : '') + '</span>' +
        (EDIT ? '<button type="button" class="x" title="Remove" aria-label="Remove">×</button>' : '');
      li.addEventListener('click', function () { select(i, true); });
      li.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(i, true); } });
      var x = li.querySelector('.x');
      if (x) x.addEventListener('click', function (e) { e.stopPropagation(); places.splice(i, 1); save(); buildPins(); select(-1); });
      list.appendChild(li);
    });
    drawCard();
    request();
  }

  function drawCard() {
    var card = document.getElementById('map-card'), d = places[sel];
    card.hidden = !d;
    if (!d) return;
    var photos = d.photos || [], strip = document.getElementById('card-photos');
    strip.innerHTML = photos.map(function (p, j) {
      return '<button type="button" data-i="' + j + '" aria-label="View photo ' + (j + 1) + ' of ' + photos.length + '">' +
        '<img src="' + esc(url(p.src)) + '" alt="' + esc(p.alt || '') + '" loading="lazy"></button>';
    }).join('');
    strip.hidden = !photos.length;
    strip.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () { openLightbox(sel, +b.dataset.i); });
    });
    document.getElementById('card-meta').textContent = [LABEL[kindOf(d)], countryOf(d), d.when].filter(Boolean).join(' · ');
    document.getElementById('card-name').textContent = d.name;
    document.getElementById('card-note').textContent = d.note || '';
    var album = document.getElementById('card-album');
    album.hidden = !d.album;
    if (d.album) album.href = d.album;
  }

  // — lightbox —
  var box = document.getElementById('lightbox'), boxAt = [0, 0];
  function openLightbox(i, j) {
    var photos = (places[i] && places[i].photos) || [];
    if (!photos.length) return;
    boxAt = [i, (j + photos.length) % photos.length];
    var p = photos[boxAt[1]];
    box.querySelector('img').src = url(p.src);
    box.querySelector('img').alt = p.alt || '';
    box.querySelector('.lb-cap').textContent = [places[i].name, p.alt].filter(Boolean).join(' — ');
    box.querySelector('.lb-count').textContent = photos.length > 1 ? (boxAt[1] + 1) + ' / ' + photos.length : '';
    box.querySelectorAll('.lb-nav').forEach(function (b) { b.hidden = photos.length < 2; });
    if (!box.open) { if (box.showModal) box.showModal(); else box.setAttribute('open', ''); }
  }
  box.querySelector('.lb-close').onclick = function () { box.close(); };
  box.querySelector('.lb-prev').onclick = function () { openLightbox(boxAt[0], boxAt[1] - 1); };
  box.querySelector('.lb-next').onclick = function () { openLightbox(boxAt[0], boxAt[1] + 1); };
  box.addEventListener('click', function (e) { if (e.target === box) box.close(); });
  box.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft') openLightbox(boxAt[0], boxAt[1] - 1);
    if (e.key === 'ArrowRight') openLightbox(boxAt[0], boxAt[1] + 1);
  });

  // — tooltip —
  function showTip(html) { tip.innerHTML = html; tip.style.display = 'block'; }
  function moveTip(e) {
    var r = stage.getBoundingClientRect(), x = e.clientX - r.left + 14, y = e.clientY - r.top + 14;
    tip.style.left = Math.min(x, r.width - tip.offsetWidth - 8) + 'px';
    tip.style.top = Math.min(y, r.height - tip.offsetHeight - 8) + 'px';
  }
  function hideTip() { tip.style.display = 'none'; }

  // — pointer input: one finger spins, two pinch; wheel zooms —
  var ptrs = new Map(), lastPt = null, moved = false, vel = [0, 0], pinch = 0;
  var local = function (e) { var r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  var onGlobe = function (pt) { return Math.hypot(pt[0] - W / 2, pt[1] - H / 2) <= R * zoom; };
  function stopMotion() { auto = false; fly = null; inertia = null; }

  canvas.addEventListener('pointerdown', function (e) {
    canvas.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, local(e));
    stopMotion(); hideTip();
    if (ptrs.size === 1) { lastPt = local(e); moved = false; vel = [0, 0]; }
    if (ptrs.size === 2) { var a = Array.from(ptrs.values()); pinch = Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); moved = true; }
  });
  canvas.addEventListener('pointermove', function (e) {
    var pt = local(e);
    if (!ptrs.has(e.pointerId)) { hoverAt(pt, e); return; }
    ptrs.set(e.pointerId, pt);
    if (ptrs.size === 2) {
      var a = Array.from(ptrs.values()), dd = Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]);
      if (pinch) zoom = clamp(zoom * dd / pinch, ZMIN, ZMAX);
      pinch = dd; dragging = true; request(); return;
    }
    var dx = pt[0] - lastPt[0], dy = pt[1] - lastPt[1];
    if (!moved && Math.hypot(dx, dy) < 3) return;
    moved = true; dragging = true; canvas.classList.add('dragging');
    var deg = 180 / (Math.PI * R * zoom); // surface follows the pointer near the centre
    rot[0] += dx * deg; rot[1] = clamp(rot[1] - dy * deg, -85, 85);
    var now = performance.now(), dtm = Math.max(1, now - (lastPt.t || now - 16));
    vel = [dx * deg / dtm, -dy * deg / dtm];
    lastPt = pt; lastPt.t = now;
    request();
  });
  function release(e) {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (ptrs.size) { lastPt = Array.from(ptrs.values())[0]; pinch = 0; return; }
    dragging = false; canvas.classList.remove('dragging');
    if (!moved) { clickAt(local(e)); return; }
    if (!STILL && lastPt.t && performance.now() - lastPt.t < 80) inertia = vel;
    request();
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', function () { if (!ptrs.size && hover) { hover = null; hideTip(); request(); } });
  canvas.addEventListener('wheel', function (e) {
    e.preventDefault(); stopMotion();
    zoom = clamp(zoom * Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)), ZMIN, ZMAX);
    request();
  }, { passive: false });
  canvas.addEventListener('dblclick', function (e) { e.preventDefault(); zoomBy(1.8); });

  // Country under the cursor (coarse outlines keep this cheap).
  var hoverQueued = false;
  function hoverAt(pt, e) {
    if (hoverQueued || adding) return;
    hoverQueued = true;
    requestAnimationFrame(function () {
      hoverQueued = false;
      var f = null;
      if (onGlobe(pt)) {
        var ll = projection.invert(pt), set = coarse.length ? coarse : fine;
        if (ll) f = set.find(function (c) { return d3.geoContains(c, ll); }) || null;
      }
      var hit = f && (fine.find(function (c) { return c.id === f.id; }) || f);
      if ((hit && hit.id) !== (hover && hover.id)) { hover = hit; request(); }
      if (hit) { showTip('<b>' + esc(hit.properties.name) + '</b>'); moveTip(e); } else hideTip();
    });
  }
  function clickAt(pt) {
    if (adding) {
      if (!onGlobe(pt)) return;
      var ll = projection.invert(pt);
      if (!ll || !isFinite(ll[1])) return;
      document.getElementById('f-lat').value = ll[1].toFixed(4);
      document.getElementById('f-lng').value = ll[0].toFixed(4);
      setAdding(false); document.getElementById('f-name').focus();
      return;
    }
    if (sel >= 0) select(-1);
  }

  document.getElementById('zin').onclick = function () { zoomBy(1.8); };
  document.getElementById('zout').onclick = function () { zoomBy(1 / 1.8); };
  document.getElementById('zreset').onclick = function () {
    if (sel >= 0) select(-1);
    var c = pinsCentre(); flyTo(c[0], c[1], 1);
  };
  document.getElementById('card-close').onclick = function () { select(-1); };
  document.addEventListener('themechange', function () { readColors(); request(); });

  var setAdding = function () {};
  if (EDIT) {
    var form = document.getElementById('map-form');
    var fName = document.getElementById('f-name'), fLat = document.getElementById('f-lat');
    var fLng = document.getElementById('f-lng'), fNote = document.getElementById('f-note');
    var pick = document.getElementById('pick');
    form.hidden = false;
    document.querySelectorAll('.edit-only').forEach(function (el) { el.hidden = false; });
    setAdding = function (v) {
      adding = v; stage.classList.toggle('adding', v); pick.textContent = v ? 'Cancel' : 'Pick on map';
    };
    pick.onclick = function () { setAdding(!adding); };
    form.onsubmit = function (e) {
      e.preventDefault();
      var p = { name: fName.value.trim(), lat: +fLat.value, lng: +fLng.value, note: fNote.value.trim() };
      if (!p.name || !isFinite(p.lat) || !isFinite(p.lng)) return;
      places.push(p); save(); form.reset(); buildPins(); select(places.length - 1, true);
    };
    document.getElementById('copy-yaml').onclick = function () {
      var q = function (s) { return JSON.stringify(String(s)); };
      var yaml = places.map(function (p) {
        var out = '- name: ' + q(p.name) + '\n  lat: ' + p.lat + '\n  lng: ' + p.lng;
        ['kind', 'when', 'note', 'album'].forEach(function (f) { if (p[f]) out += '\n  ' + f + ': ' + q(p[f]); });
        (p.photos || []).forEach(function (ph, i) {
          out += (i ? '' : '\n  photos:') + '\n    - src: ' + q(ph.src) + (ph.alt ? '\n      alt: ' + q(ph.alt) : '');
        });
        return out;
      }).join('\n') + '\n';
      var btn = this;
      navigator.clipboard.writeText(yaml).then(function () {
        btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy as YAML'; }, 1500);
      });
    };
  }

  function countriesFrom(topo) {
    return topojson.feature(topo, topo.objects.countries).features
      .filter(function (f) { return f.id !== '010'; }); // Antarctica
  }

  // — start —
  readColors();
  buildPins();
  // Arriving on /travels/#some-place opens that place; otherwise face the pins and spin slowly.
  var fromHash = places.findIndex(function (d) { return slug(d.name) === decodeURIComponent(location.hash.slice(1)); });
  var start = pinsCentre();
  rot = [-start[0], -start[1], 0];
  if (fromHash >= 0) { sel = fromHash; auto = false; }
  size();
  new ResizeObserver(size).observe(stage);
  render();
  // Coarse outlines first so the globe appears quickly, then sharper coastlines for zooming in.
  d3.json(ATLAS + 'countries-110m.json').then(function (topo) {
    coarse = countriesFrom(topo);
    render();
    if (fromHash >= 0) select(fromHash, true);
    return d3.json(ATLAS + 'countries-50m.json');
  }).then(function (topo) {
    fine = countriesFrom(topo);
    places.forEach(function (p) { delete p._c; });
    render();
  }).catch(function () { /* keep whatever loaded */ });

  // Following a /travels/#place link from elsewhere on the page.
  window.addEventListener('hashchange', function () {
    var i = places.findIndex(function (d) { return slug(d.name) === decodeURIComponent(location.hash.slice(1)); });
    if (i >= 0 && i !== sel) select(i, true);
  });

  // Hook for later games: fly the globe somewhere, or read where a point on it is.
  window.travelsGlobe = { flyTo: flyTo, select: function (i) { select(i, true); }, places: places,
    pointToLngLat: function (pt) { return onGlobe(pt) ? projection.invert(pt) : null; } };
})();
