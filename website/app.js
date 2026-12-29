(function () {
  "use strict";

  var REDUCED_MOTION =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Pause SMIL animations inside inline SVGs when reduced motion is requested
  var patchbaySvg = document.getElementById("patchbay-svg");
  var tccSvg = document.getElementById("tcc-svg");
  if (REDUCED_MOTION) {
    if (patchbaySvg && typeof patchbaySvg.pauseAnimations === "function") patchbaySvg.pauseAnimations();
    if (tccSvg && typeof tccSvg.pauseAnimations === "function") tccSvg.pauseAnimations();
  }

  // -------------------------------------------------------------------------
  // Theme toggle (syncs particle canvas palette too)
  // -------------------------------------------------------------------------
  var THEME_KEY = "herald-site-theme";
  var root = document.documentElement;
  var themeBtn = document.getElementById("theme-toggle");
  var themeMeta = document.querySelector('meta[name="theme-color"]');
  var redrawStaticCanvas = null;

  function applyTheme(next) {
    var theme = next === "light" ? "light" : "dark";
    root.setAttribute("data-theme", theme);
    if (themeBtn) themeBtn.textContent = theme === "dark" ? "Light" : "Dark";
    if (themeMeta) themeMeta.setAttribute("content", theme === "light" ? "#f6f8fd" : "#070912");
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch (_) {}
    if (REDUCED_MOTION && typeof redrawStaticCanvas === "function") redrawStaticCanvas();
  }

  try {
    var saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") applyTheme(saved);
  } catch (_) {}

  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      var cur = root.getAttribute("data-theme") === "light" ? "light" : "dark";
      applyTheme(cur === "dark" ? "light" : "dark");
    });
  }

  // -------------------------------------------------------------------------
  // Pointer-tracking spotlight sheen across cards & frames
  // -------------------------------------------------------------------------
  var spotlights = document.querySelectorAll(".spotlight-surface");
  if (!REDUCED_MOTION && typeof window.matchMedia === "function" && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
    for (var sp = 0; sp < spotlights.length; sp += 1) {
      spotlights[sp].addEventListener("pointermove", function (ev) {
        var el = ev.currentTarget;
        var rect = el.getBoundingClientRect();
        el.style.setProperty("--mx", (ev.clientX - rect.left).toFixed(1) + "px");
        el.style.setProperty("--my", (ev.clientY - rect.top).toFixed(1) + "px");
      }, { passive: true });
    }
  }

  // -------------------------------------------------------------------------
  // Choreographed section reveals (visible immediately on reduced motion / no JS)
  // -------------------------------------------------------------------------
  var revealTargets = document.querySelectorAll(".reveal-target");
  var revealObserver = null;
  if (!REDUCED_MOTION && typeof window.IntersectionObserver === "function") {
    revealObserver = new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i += 1) {
        if (entries[i].isIntersecting) {
          entries[i].target.classList.add("is-visible");
          revealObserver.unobserve(entries[i].target);
        }
      }
    }, { threshold: 0.08, rootMargin: "0px 0px -40px 0px" });

    for (var r = 0; r < revealTargets.length; r += 1) {
      var rect = revealTargets[r].getBoundingClientRect();
      revealTargets[r].classList.add("reveal-ready");
      if (rect.top < (window.innerHeight || 800)) {
        revealTargets[r].classList.add("is-visible");
      } else {
        revealObserver.observe(revealTargets[r]);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Single centralized scroll clock (hairline + pipeline + particle morphing)
  // -------------------------------------------------------------------------
  var progressEl = document.getElementById("scroll-progress");
  var pipelineEl = document.getElementById("pipeline-grid");
  var pipelineFill = document.getElementById("pipeline-rail-fill");
  var pipelineSteps = document.querySelectorAll("[data-pipe-step]");
  var scrollTicking = false;
  var scrollRatio = 0;

  function revealVisibleSections() {
    var vh = window.innerHeight || 800;
    for (var i = 0; i < revealTargets.length; i += 1) {
      var target = revealTargets[i];
      if (!target.classList.contains("reveal-ready") || target.classList.contains("is-visible")) continue;
      var r = target.getBoundingClientRect();
      if (r.top < vh * 0.96) {
        target.classList.add("is-visible");
        if (revealObserver) revealObserver.unobserve(target);
      }
    }
  }

  function updateScrollDriven() {
    scrollTicking = false;
    var docHeight = document.documentElement.scrollHeight - window.innerHeight;
    scrollRatio = docHeight > 0 ? Math.min(1, Math.max(0, window.scrollY / docHeight)) : 0;
    revealVisibleSections();
    if (progressEl) {
      progressEl.style.transform = "scaleX(" + scrollRatio.toFixed(4) + ")";
    }
    if (pipelineEl && pipelineSteps.length > 0) {
      var rect = pipelineEl.getBoundingClientRect();
      var vh = window.innerHeight || 800;
      var raw = (vh * 0.78 - rect.top) / Math.max(120, rect.height + vh * 0.35);
      var clamped = Math.min(1, Math.max(0, raw));
      var activeIdx = Math.min(pipelineSteps.length - 1, Math.floor(clamped * pipelineSteps.length));
      if (pipelineFill) {
        var fillScale = (activeIdx + 1) / pipelineSteps.length;
        pipelineFill.style.transform = "scaleX(" + fillScale.toFixed(3) + ")";
      }
      for (var i = 0; i < pipelineSteps.length; i += 1) {
        pipelineSteps[i].classList.toggle("active", i <= activeIdx);
      }
    }
    if (REDUCED_MOTION && typeof redrawStaticCanvas === "function") {
      redrawStaticCanvas();
    }
  }

  function requestScrollUpdate() {
    if (scrollTicking) return;
    scrollTicking = true;
    window.requestAnimationFrame(updateScrollDriven);
  }

  window.addEventListener("scroll", requestScrollUpdate, { passive: true });
  window.addEventListener("resize", requestScrollUpdate, { passive: true });
  updateScrollDriven();

  // Pointer-reactive aura in the Hero
  var heroEl = document.getElementById("hero");
  if (heroEl && !REDUCED_MOTION) {
    heroEl.addEventListener("pointermove", function (ev) {
      var r = heroEl.getBoundingClientRect();
      var px = (((ev.clientX - r.left) / Math.max(1, r.width)) * 100).toFixed(1) + "%";
      var py = (((ev.clientY - r.top) / Math.max(1, r.height)) * 100).toFixed(1) + "%";
      heroEl.style.setProperty("--px", px);
      heroEl.style.setProperty("--py", py);
    }, { passive: true });
  }

  // -------------------------------------------------------------------------
  // Full-bleed scroll-morphing Particle Constellation (SHELEG_DESIGN.md §4–§5)
  // -------------------------------------------------------------------------
  var canvas = document.getElementById("ambient-canvas");
  if (canvas && canvas.getContext) {
    var ctx = canvas.getContext("2d");
    var pointerX = -9999;
    var pointerY = -9999;
    var cw = 1280;
    var ch = 800;
    var rafId = null;

    function mulberry32(seed) {
      var a = seed >>> 0;
      return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        var t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    var rng = mulberry32(0x48455241);
    var MAX_PARTICLES = 68;
    var particles = [];
    for (var pi = 0; pi < MAX_PARTICLES; pi += 1) {
      particles.push({
        idx: pi,
        angle: rng() * Math.PI * 2,
        radiusFactor: 0.18 + rng() * 0.36,
        orbitSpeed: (rng() - 0.5) * 0.18,
        driftX: rng(),
        driftY: rng(),
        arcSign: rng() < 0.5 ? -1 : 1,
        size: 1.5 + rng() * 2.1,
        colorIdx: pi % 4,
        phase: rng() * Math.PI * 2
      });
    }

    function paletteForTheme() {
      if (root.getAttribute("data-theme") === "light") {
        return ["13, 148, 136", "2, 132, 199", "124, 58, 237", "234, 88, 12"];
      }
      return ["0, 229, 204", "56, 189, 248", "167, 139, 250", "255, 123, 84"];
    }

    function resizeCanvas() {
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      cw = window.innerWidth || 1280;
      ch = window.innerHeight || 800;
      canvas.width = Math.floor(cw * dpr);
      canvas.height = Math.floor(ch * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function sceneTarget(p, sceneIdx, timeSec, count) {
      var norm = p.idx / Math.max(1, count - 1);
      if (sceneIdx === 0) {
        // Hero: orbital constellation framing split layout
        var a = p.angle + timeSec * p.orbitSpeed;
        var rx = Math.min(cw, 1180) * p.radiusFactor;
        var ry = ch * (0.2 + (p.radiusFactor * 0.75));
        return {
          x: cw * 0.5 + Math.cos(a) * rx,
          y: ch * 0.46 + Math.sin(a) * ry,
          alpha: 0.72
        };
      }
      if (sceneIdx === 1) {
        // Patchbay & Bento: engineered lattice with gentle shimmer
        var cols = cw < 720 ? 5 : 10;
        var rows = Math.ceil(count / cols);
        var col = p.idx % cols;
        var row = Math.floor(p.idx / cols);
        return {
          x: cw * 0.08 + (col / Math.max(1, cols - 1)) * cw * 0.84,
          y: ch * 0.14 + (row / Math.max(1, rows - 1)) * ch * 0.72 + Math.sin(timeSec * 0.9 + col * 0.6) * 8,
          alpha: 0.42
        };
      }
      if (sceneIdx === 2) {
        // Workbench screenshots: quiet peripheral halo so captures stay crisp
        var edgeAngle = norm * Math.PI * 2 + timeSec * 0.04;
        return {
          x: cw * 0.5 + Math.cos(edgeAngle) * cw * 0.46,
          y: ch * 0.5 + Math.sin(edgeAngle) * ch * 0.44,
          alpha: 0.28
        };
      }
      if (sceneIdx === 3) {
        // Workflow pipeline: horizontal flowing stream
        var sx = ((p.driftX + timeSec * 0.038) % 1) * (cw + 80) - 40;
        var sy = ch * 0.22 + (norm * ch * 0.56) + Math.sin(timeSec * 1.1 + p.phase) * 18;
        return { x: sx, y: sy, alpha: 0.52 };
      }
      // Install: focused converging beacon
      var ba = p.angle + timeSec * 0.14;
      var br = 70 + p.radiusFactor * Math.min(cw, ch) * 0.55;
      return {
        x: cw * 0.5 + Math.cos(ba) * br,
        y: ch * 0.52 + Math.sin(ba) * br * 0.56,
        alpha: 0.62
      };
    }

    function drawFrame(ts) {
      var timeSec = (ts || 0) * 0.001;
      ctx.clearRect(0, 0, cw, ch);

      var count = cw < 720 ? 38 : MAX_PARTICLES;
      var isLight = root.getAttribute("data-theme") === "light";
      var colors = paletteForTheme();

      var scaled = scrollRatio * 4;
      var sceneA = Math.min(4, Math.floor(scaled));
      var sceneB = Math.min(4, sceneA + 1);
      var localT = scaled - sceneA;
      // Smooth cubic ease for morphing between scenes
      var easeT = localT < 0.5
        ? 4 * localT * localT * localT
        : 1 - Math.pow(-2 * localT + 2, 3) / 2;

      var positions = [];
      for (var i = 0; i < count; i += 1) {
        var p = particles[i];
        var tA = sceneTarget(p, sceneA, timeSec, count);
        var tB = sceneTarget(p, sceneB, timeSec, count);
        var x = tA.x + (tB.x - tA.x) * easeT;
        var y = tA.y + (tB.y - tA.y) * easeT;

        // Subtle arc-curved redeployment mid-transition
        var arcBoost = Math.sin(easeT * Math.PI) * 26 * p.arcSign;
        y += arcBoost;

        // Pointer repulsion inside hero/foreground
        if (!REDUCED_MOTION) {
          var dx = x - pointerX;
          var dy = y - pointerY;
          var distSq = dx * dx + dy * dy;
          if (distSq < 22500 && distSq > 4) {
            var dist = Math.sqrt(distSq);
            var push = (1 - dist / 150) * 24;
            x += (dx / dist) * push;
            y += (dy / dist) * push;
          }
        }

        var alpha = (tA.alpha + (tB.alpha - tA.alpha) * easeT) * (isLight ? 0.55 : 0.85);
        positions.push({ x: x, y: y, alpha: alpha, p: p });
      }

      // Draw luminous filaments between nearby particles
      var maxLinkDist = cw < 720 ? 110 : 148;
      var maxLinkDistSq = maxLinkDist * maxLinkDist;
      ctx.lineWidth = 1;
      for (var a = 0; a < positions.length; a += 1) {
        for (var b = a + 1; b < positions.length; b += 1) {
          var pa = positions[a];
          var pb = positions[b];
          var lx = pa.x - pb.x;
          var ly = pa.y - pb.y;
          var lsq = lx * lx + ly * ly;
          if (lsq < maxLinkDistSq) {
            var strength = (1 - Math.sqrt(lsq) / maxLinkDist) * Math.min(pa.alpha, pb.alpha) * (isLight ? 0.24 : 0.28);
            ctx.strokeStyle = "rgba(" + colors[pa.p.colorIdx] + ", " + strength.toFixed(3) + ")";
            ctx.beginPath();
            ctx.moveTo(pa.x, pa.y);
            ctx.lineTo(pb.x, pb.y);
            ctx.stroke();
          }
        }
      }

      // Draw particles with soft outer halo
      for (var d = 0; d < positions.length; d += 1) {
        var item = positions[d];
        var rgb = colors[item.p.colorIdx];
        ctx.fillStyle = "rgba(" + rgb + ", " + (item.alpha * 0.24).toFixed(3) + ")";
        ctx.beginPath();
        ctx.arc(item.x, item.y, item.p.size * 2.8, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "rgba(" + rgb + ", " + Math.min(1, item.alpha).toFixed(3) + ")";
        ctx.beginPath();
        ctx.arc(item.x, item.y, item.p.size, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function loop(ts) {
      if (document.hidden || REDUCED_MOTION) {
        rafId = null;
        return;
      }
      drawFrame(ts);
      rafId = window.requestAnimationFrame(loop);
    }

    redrawStaticCanvas = function () {
      drawFrame(0);
    };

    function onResizeCanvas() {
      resizeCanvas();
      if (REDUCED_MOTION) drawFrame(0);
    }

    resizeCanvas();
    drawFrame(0);

    function syncSvgPause(paused) {
      if (paused) {
        if (patchbaySvg && typeof patchbaySvg.pauseAnimations === "function") patchbaySvg.pauseAnimations();
        if (tccSvg && typeof tccSvg.pauseAnimations === "function") tccSvg.pauseAnimations();
      } else {
        if (patchbaySvg && typeof patchbaySvg.unpauseAnimations === "function") patchbaySvg.unpauseAnimations();
        if (tccSvg && typeof tccSvg.unpauseAnimations === "function") tccSvg.unpauseAnimations();
      }
    }

    if (!REDUCED_MOTION) {
      window.addEventListener("pointermove", function (ev) {
        pointerX = ev.clientX;
        pointerY = ev.clientY;
      }, { passive: true });
      window.addEventListener("resize", onResizeCanvas, { passive: true });
      document.addEventListener("visibilitychange", function () {
        if (document.hidden) {
          syncSvgPause(true);
          if (rafId !== null) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
          }
        } else {
          syncSvgPause(false);
          if (rafId === null) {
            rafId = window.requestAnimationFrame(loop);
          }
        }
      });
      rafId = window.requestAnimationFrame(loop);
    } else {
      window.addEventListener("resize", onResizeCanvas, { passive: true });
    }
  }

  // -------------------------------------------------------------------------
  // Patchbay live topology mode filter
  // -------------------------------------------------------------------------
  var pbBtns = document.querySelectorAll("[data-pb-mode]");
  var pbStatus = document.getElementById("patchbay-status");
  var pbFlowEls = patchbaySvg ? patchbaySvg.querySelectorAll("[data-flows]") : [];
  var PB_LABELS = {
    all: "4 surfaces · 3 worktrees · read-only judge active",
    wave: "Parallel wave · TUI/PWA/MCP → 3 worktrees → read-only judge",
    voice: "Voice → PR · Telegram offline Whisper → parallel worktrees → PR",
    approval: "Approval gate · judge retry / human approval loop back to daemon"
  };

  for (var pbi = 0; pbi < pbBtns.length; pbi += 1) {
    pbBtns[pbi].addEventListener("click", function (ev) {
      var mode = ev.currentTarget.getAttribute("data-pb-mode") || "all";
      for (var q = 0; q < pbBtns.length; q += 1) {
        var active = pbBtns[q].getAttribute("data-pb-mode") === mode;
        pbBtns[q].classList.toggle("active", active);
        pbBtns[q].setAttribute("aria-pressed", active ? "true" : "false");
      }
      for (var f = 0; f < pbFlowEls.length; f += 1) {
        var flows = (pbFlowEls[f].getAttribute("data-flows") || "").split(/\s+/);
        pbFlowEls[f].classList.toggle("pb-dimmed", mode !== "all" && flows.indexOf(mode) === -1);
      }
      if (pbStatus) {
        var spans = pbStatus.getElementsByTagName("span");
        if (spans.length > 1) spans[1].textContent = PB_LABELS[mode] || PB_LABELS.all;
      }
    });
  }

  // -------------------------------------------------------------------------
  // Hero Live Interactive Simulator
  // -------------------------------------------------------------------------
  var SVG_NS = "http://www.w3.org/2000/svg";
  var dagSvg = document.getElementById("sim-dag-svg");
  var simLog = document.getElementById("sim-log");
  var simPill = document.getElementById("sim-status-pill");
  var simProgress = document.getElementById("sim-progress-label");
  var simDagMeta = document.getElementById("sim-dag-meta");
  var simApprovalCard = document.getElementById("sim-approval-card");
  var simApproveBtn = document.getElementById("sim-approve-btn");
  var simDenyBtn = document.getElementById("sim-deny-btn");
  var simReplayBtn = document.getElementById("sim-replay");
  var simTabs = document.querySelectorAll("[data-sim-scenario]");

  var SIM_SCENARIOS = {
    wave: {
      pill: "wave:auth-fix · 3 worktrees",
      meta: "maxInProgress = 2",
      nodes: [
        { id: "a", x: 14, y: 12, w: 136, h: 44, title: "Fix OAuth CSRF" },
        { id: "b", x: 14, y: 72, w: 136, h: 44, title: "Add retry jitter" },
        { id: "c", x: 184, y: 42, w: 130, h: 44, title: "Read-only judge" },
        { id: "d", x: 344, y: 42, w: 122, h: 44, title: "Open PR #482" }
      ],
      edges: [
        ["a", "c"],
        ["b", "c"],
        ["c", "d"]
      ],
      steps: [
        { ts: "00:01", tag: "INFO", cls: "info", msg: "Wave auth-fix queued (2 parallel worktrees, 1 judge gate)", states: { a: "running", b: "running", c: "queued", d: "queued" }, activeEdges: [] },
        { ts: "00:14", tag: "OK", cls: "ok", msg: "t_a1 tests green (18/18); waiting for t_b2", states: { a: "done", b: "running", c: "queued", d: "queued" }, activeEdges: ["a->c"] },
        { ts: "00:22", tag: "INFO", cls: "info", msg: "Judge session started on combined diff (read-only)", states: { a: "done", b: "done", c: "running", d: "queued" }, activeEdges: ["a->c", "b->c"] },
        { ts: "00:31", tag: "OK", cls: "ok", msg: "Judge verdict: PASS · PR #482 linked to Kanban card", states: { a: "done", b: "done", c: "done", d: "done" }, activeEdges: [] }
      ]
    },
    approval: {
      pill: "feat/oauth · gated approval",
      meta: "mode = auto (hard floor)",
      nodes: [
        { id: "a", x: 16, y: 42, w: 124, h: 44, title: "Rebase main" },
        { id: "b", x: 174, y: 42, w: 136, h: 44, title: "Force-with-lease" },
        { id: "c", x: 344, y: 42, w: 120, h: 44, title: "PR updated" }
      ],
      edges: [
        ["a", "b"],
        ["b", "c"]
      ],
      steps: [
        { ts: "00:01", tag: "INFO", cls: "info", msg: "git rebase origin/master inside .worktrees/t_f91a", states: { a: "running", b: "queued", c: "queued" }, activeEdges: [] },
        { ts: "00:08", tag: "OK", cls: "ok", msg: "Conflicts resolved cleanly · bun test 2049/2049 pass", states: { a: "done", b: "waiting", c: "queued" }, activeEdges: ["a->b"], pauseForApproval: true }
      ],
      onApprove: [
        { ts: "00:19", tag: "OK", cls: "ok", msg: "Human approved once -> git push --force-with-lease", states: { a: "done", b: "done", c: "running" }, activeEdges: ["b->c"] },
        { ts: "00:24", tag: "OK", cls: "ok", msg: "Remote feat/oauth updated cleanly · PR #482 synced", states: { a: "done", b: "done", c: "done" }, activeEdges: [] }
      ],
      onDeny: [
        { ts: "00:19", tag: "DENY", cls: "err", msg: "Denied by user — branch untouched locally at .worktrees/t_f91a", states: { a: "done", b: "denied", c: "queued" }, activeEdges: [] }
      ]
    },
    voice: {
      pill: "telegram:voice · mlx_whisper",
      meta: "local STT · 0 cloud bytes",
      nodes: [
        { id: "a", x: 14, y: 42, w: 126, h: 44, title: "Voice 0:09" },
        { id: "b", x: 170, y: 12, w: 132, h: 44, title: "Fix CI image" },
        { id: "c", x: 170, y: 72, w: 132, h: 44, title: "Update e2e" },
        { id: "d", x: 336, y: 42, w: 130, h: 44, title: "Merge + notify" }
      ],
      edges: [
        ["a", "b"],
        ["a", "c"],
        ["b", "d"],
        ["c", "d"]
      ],
      steps: [
        { ts: "00:01", tag: "INFO", cls: "info", msg: "Voice note transcribed locally (1.2s, mlx_whisper)", states: { a: "done", b: "queued", c: "queued", d: "queued" }, activeEdges: ["a->b", "a->c"] },
        { ts: "00:06", tag: "INFO", cls: "info", msg: "Dispatched 2 parallel tasks in isolated worktrees", states: { a: "done", b: "running", c: "running", d: "queued" }, activeEdges: ["a->b", "a->c"] },
        { ts: "00:28", tag: "OK", cls: "ok", msg: "Judge PASS on both diffs · Telegram notified", states: { a: "done", b: "done", c: "done", d: "done" }, activeEdges: [] }
      ]
    }
  };

  var simTimer = null;
  var currentScenario = "wave";

  function clearEl(el) {
    while (el && el.firstChild) el.removeChild(el.firstChild);
  }

  function renderDag(scenario, states, activeEdges) {
    if (!dagSvg) return;
    clearEl(dagSvg);
    var map = {};
    scenario.nodes.forEach(function (n) { map[n.id] = n; });

    scenario.edges.forEach(function (pair) {
      var from = map[pair[0]];
      var to = map[pair[1]];
      if (!from || !to) return;
      var x1 = from.x + from.w;
      var y1 = from.y + from.h / 2;
      var x2 = to.x;
      var y2 = to.y + to.h / 2;
      var mx = (x1 + x2) / 2;
      var p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", "M " + x1 + " " + y1 + " C " + mx + " " + y1 + ", " + mx + " " + y2 + ", " + x2 + " " + y2);
      var key = pair[0] + "->" + pair[1];
      var edgeCls = "dag-edge";
      if (states[pair[0]] === "done" && states[pair[1]] === "done") edgeCls += " done";
      else if (activeEdges.indexOf(key) !== -1) edgeCls += " active";
      p.setAttribute("class", edgeCls);
      dagSvg.appendChild(p);
    });

    scenario.nodes.forEach(function (n) {
      var st = states[n.id] || "queued";
      var g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", "dag-node " + st);
      var rect = document.createElementNS(SVG_NS, "rect");
      rect.setAttribute("x", String(n.x));
      rect.setAttribute("y", String(n.y));
      rect.setAttribute("width", String(n.w));
      rect.setAttribute("height", String(n.h));
      rect.setAttribute("rx", "9");
      g.appendChild(rect);

      if (st === "running") {
        var pulse = document.createElementNS(SVG_NS, "circle");
        pulse.setAttribute("cx", String(n.x + n.w - 13));
        pulse.setAttribute("cy", String(n.y + 13));
        pulse.setAttribute("r", "3.5");
        pulse.setAttribute("fill", "#00e5cc");
        pulse.setAttribute("class", "dag-pulse-dot");
        g.appendChild(pulse);
      }

      var t1 = document.createElementNS(SVG_NS, "text");
      t1.setAttribute("x", String(n.x + 11));
      t1.setAttribute("y", String(n.y + 19));
      t1.setAttribute("class", "dag-node-title");
      t1.textContent = n.title;
      g.appendChild(t1);

      var t2 = document.createElementNS(SVG_NS, "text");
      t2.setAttribute("x", String(n.x + 11));
      t2.setAttribute("y", String(n.y + 34));
      t2.setAttribute("class", "dag-node-status");
      t2.textContent = st === "waiting" ? "approval" : st;
      g.appendChild(t2);

      dagSvg.appendChild(g);
    });
  }

  function appendSimLog(step) {
    if (!simLog) return;
    var row = document.createElement("div");
    row.className = "sim-line";
    var ts = document.createElement("span");
    ts.className = "sim-line-ts";
    ts.textContent = step.ts;
    var tag = document.createElement("span");
    tag.className = "sim-line-tag " + step.cls;
    tag.textContent = step.tag;
    var msg = document.createElement("span");
    msg.textContent = step.msg;
    row.appendChild(ts);
    row.appendChild(tag);
    row.appendChild(msg);
    simLog.appendChild(row);
    simLog.scrollTop = simLog.scrollHeight;
  }

  function playSteps(scenario, list, startIdx, totalCount, stepOffset) {
    var idx = startIdx;
    var offset = stepOffset || 0;
    function tick() {
      if (idx >= list.length) return;
      var step = list[idx];
      renderDag(scenario, step.states, step.activeEdges || []);
      appendSimLog(step);
      if (simProgress) simProgress.textContent = Math.min(totalCount, offset + idx + 1) + " / " + totalCount + " steps";
      if (step.pauseForApproval) {
        if (simApprovalCard) simApprovalCard.hidden = false;
        return;
      }
      idx += 1;
      if (idx < list.length) {
        simTimer = setTimeout(tick, REDUCED_MOTION ? 120 : 880);
      }
    }
    tick();
  }

  function startScenario(key) {
    var scenario = SIM_SCENARIOS[key];
    if (!scenario) return;
    currentScenario = key;
    if (simTimer) {
      clearTimeout(simTimer);
      simTimer = null;
    }
    for (var i = 0; i < simTabs.length; i += 1) {
      var active = simTabs[i].getAttribute("data-sim-scenario") === key;
      simTabs[i].classList.toggle("active", active);
      simTabs[i].setAttribute("aria-selected", active ? "true" : "false");
    }
    if (simPill) simPill.textContent = scenario.pill;
    if (simDagMeta) simDagMeta.textContent = scenario.meta;
    if (simApprovalCard) simApprovalCard.hidden = true;
    clearEl(simLog);

    var total = scenario.steps.length + (scenario.onApprove ? scenario.onApprove.length : 0);
    playSteps(scenario, scenario.steps, 0, total);
  }

  for (var s = 0; s < simTabs.length; s += 1) {
    simTabs[s].addEventListener("click", function (ev) {
      startScenario(ev.currentTarget.getAttribute("data-sim-scenario"));
    });
  }
  if (simReplayBtn) {
    simReplayBtn.addEventListener("click", function () { startScenario(currentScenario); });
  }
  if (simApproveBtn) {
    simApproveBtn.addEventListener("click", function () {
      var sc = SIM_SCENARIOS.approval;
      if (simApprovalCard) simApprovalCard.hidden = true;
      var total = sc.steps.length + sc.onApprove.length;
      playSteps(sc, sc.onApprove, 0, total, sc.steps.length);
    });
  }
  if (simDenyBtn) {
    simDenyBtn.addEventListener("click", function () {
      var sc = SIM_SCENARIOS.approval;
      if (simApprovalCard) simApprovalCard.hidden = true;
      playSteps(sc, sc.onDeny, 0, sc.steps.length + sc.onApprove.length, sc.steps.length);
    });
  }
  startScenario("wave");

  // -------------------------------------------------------------------------
  // Guardrails Sandbox (mirrors v0.9.3 default regexes safely)
  // -------------------------------------------------------------------------
  var GIT_PUSH_PREFIX = "git\\s+(?:-[^\\s]+(?:\\s+[^\\s-]+)?\\s+)*push\\b";
  var FORCE_IND = "(?:--force(?:-with-lease|-if-includes)?|\\s-[a-zA-Z]*f[a-zA-Z]*\\b|\\s\\+[A-Za-z0-9_./:-]+)";
  var GUARD_RULES = {
    deny: [
      { label: "--no-verify", re: /--no-verify/ },
      { label: "force-push -> main/master", re: new RegExp(GIT_PUSH_PREFIX + ".*" + FORCE_IND + ".*\\b(?:main|master)\\b") },
      { label: "main/master <- force-push", re: new RegExp(GIT_PUSH_PREFIX + ".*\\b(?:main|master)\\b.*" + FORCE_IND) },
      { label: "plus-refspec -> main/master", re: new RegExp(GIT_PUSH_PREFIX + ".*\\s\\+(?:[^\\s]*:)?(?:main|master)\\b") }
    ],
    ask: [
      { label: "git push main/master", re: /git\s+push.*\b(main|master)\b/ },
      { label: "feature-branch force-push", re: new RegExp(GIT_PUSH_PREFIX + ".*" + FORCE_IND) },
      { label: "prisma migrate reset", re: /prisma\s+migrate\s+reset/ },
      { label: "DROP TABLE/DATABASE", re: /DROP\s+(TABLE|DATABASE)/ }
    ],
    autoFloor: [
      { label: "git push --delete", re: /git\s+push\b.*--delete\b/ },
      { label: "git push refspec delete", re: /git\s+push\b.*:[^\s]+/ },
      { label: "npm publish", re: /\bnpm\s+publish\b/ },
      { label: "kubectl delete", re: /\bkubectl\s+delete\b/ },
      { label: "terraform destroy", re: /\bterraform\s+destroy\b/ },
      { label: "sudo command", re: /(?:^|[\s;&|])sudo\s+/ },
      { label: "chmod -R 777", re: /\bchmod\s+-R\s+777\b/ },
      { label: "rm -rf / -fr root", re: /\brm\s+-[^\s]*(?:r[^\s]*f|f[^\s]*r)[^\s]*\s+(?:\/|~|\$HOME|\.\.)/ },
      { label: "rm -r -f root", re: /\brm\s+(?:[^\n]*\s)?(?:-r|--recursive)\b[^\n]*\s(?:-f|--force)\b\s+(?:\/|~|\$HOME|\.\.)/ },
      { label: "rm -f -r root", re: /\brm\s+(?:[^\n]*\s)?(?:-f|--force)\b[^\n]*\s(?:-r|--recursive)\b\s+(?:\/|~|\$HOME|\.\.)/ }
    ]
  };

  function normalizeCmd(raw) {
    return raw
      .replace(/\\"/g, "")
      .replace(/""/g, "")
      .replace(/''/g, "")
      .replace(/\\\n/g, "")
      .replace(/(?<=\w)\\(?=\w)/g, "")
      .replace(/(?<=\s)\\+(?=-)|(?<=-)\\+(?=\w)/g, "")
      .replace(/["'`]/g, "");
  }

  var guardInput = document.getElementById("guardrails-input");
  var guardVerdict = document.getElementById("guardrails-verdict");
  var verdictPill = document.getElementById("verdict-pill");
  var verdictSup = document.getElementById("verdict-supervisor");
  var verdictReason = document.getElementById("verdict-reason");
  var verdictRule = document.getElementById("verdict-rule");
  var modeBtns = document.querySelectorAll("[data-guard-mode]");
  var presetBtns = document.querySelectorAll("[data-guard-preset]");
  var guardMode = "auto";

  function evalGuardrails() {
    if (!guardInput || !guardVerdict) return;
    var raw = guardInput.value.trim();
    var norm = normalizeCmd(raw);
    var decision = "allow";
    var pill = "ALLOW";
    var sup = guardMode === "auto" ? "Auto-allowed inside workspace" : "Allowed safe command";
    var reason = "Command does not match any deny or human-approval rule.";
    var rule = "no guardrail hit";

    for (var i = 0; i < GUARD_RULES.deny.length; i += 1) {
      var d = GUARD_RULES.deny[i];
      if (d.re.test(raw) || d.re.test(norm)) {
        decision = "deny";
        pill = "HARD DENY";
        sup = "Supervisor: blocked (never overridable)";
        reason = "Blocked unconditionally in every mode — even after approval.";
        rule = "matched denyPatterns: " + d.label;
        break;
      }
    }
    if (decision === "allow") {
      for (var j = 0; j < GUARD_RULES.ask.length; j += 1) {
        var a = GUARD_RULES.ask[j];
        if (a.re.test(raw) || a.re.test(norm)) {
          decision = "ask";
          pill = "HUMAN APPROVAL";
          sup = "Supervisor: blocked (hard floor)";
          reason = "Prompts the user for a one-time Approve / Deny decision. Never suggests permanent allow.";
          rule = "matched requireApprovalPatterns: " + a.label;
          break;
        }
      }
    }
    if (decision === "allow" && guardMode === "auto") {
      for (var k = 0; k < GUARD_RULES.autoFloor.length; k += 1) {
        var f = GUARD_RULES.autoFloor[k];
        if (f.re.test(raw) || f.re.test(norm)) {
          decision = "ask";
          pill = "HUMAN APPROVAL";
          sup = "Supervisor: blocked (auto floor)";
          reason = "Destructive/external command caught by AUTO_REQUIRE_HUMAN_PATTERNS.";
          rule = "matched AUTO_REQUIRE_HUMAN_PATTERNS: " + f.label;
          break;
        }
      }
    }

    guardVerdict.setAttribute("data-decision", decision);
    if (verdictPill) verdictPill.textContent = pill;
    if (verdictSup) verdictSup.textContent = sup;
    if (verdictReason) verdictReason.textContent = reason;
    if (verdictRule) verdictRule.textContent = rule;
  }

  if (guardInput) guardInput.addEventListener("input", evalGuardrails);
  for (var mb = 0; mb < modeBtns.length; mb += 1) {
    modeBtns[mb].addEventListener("click", function (ev) {
      guardMode = ev.currentTarget.getAttribute("data-guard-mode") || "auto";
      for (var q = 0; q < modeBtns.length; q += 1) {
        var isActive = modeBtns[q].getAttribute("data-guard-mode") === guardMode;
        modeBtns[q].classList.toggle("active", isActive);
        modeBtns[q].setAttribute("aria-pressed", isActive ? "true" : "false");
      }
      evalGuardrails();
    });
  }
  for (var pb = 0; pb < presetBtns.length; pb += 1) {
    presetBtns[pb].addEventListener("click", function (ev) {
      if (!guardInput) return;
      guardInput.value = ev.currentTarget.getAttribute("data-guard-preset") || "";
      evalGuardrails();
    });
  }
  evalGuardrails();

  // -------------------------------------------------------------------------
  // Voice -> Wave visualizer
  // -------------------------------------------------------------------------
  var voiceBtn = document.getElementById("voice-play-btn");
  var waveform = document.getElementById("waveform");
  var voiceStage = document.getElementById("voice-stage");
  var voiceCards = document.querySelectorAll("[data-vstep]");
  var voiceRunning = false;

  if (voiceBtn && waveform) {
    voiceBtn.addEventListener("click", function () {
      if (voiceRunning) return;
      voiceRunning = true;
      voiceBtn.disabled = true;
      voiceBtn.setAttribute("aria-busy", "true");
      voiceBtn.textContent = "Playing…";
      waveform.classList.add("playing");
      if (voiceStage) voiceStage.textContent = "Transcribing locally · mlx_whisper";
      for (var i = 0; i < voiceCards.length; i += 1) {
        voiceCards[i].classList.remove("active", "done");
      }

      var delay = REDUCED_MOTION ? 120 : 650;
      setTimeout(function () {
        if (voiceStage) voiceStage.textContent = "Parsing goals -> 2 parallel tasks + judge";
        if (voiceCards[0]) voiceCards[0].classList.add("active");
        if (voiceCards[1]) voiceCards[1].classList.add("active");
      }, delay);

      setTimeout(function () {
        waveform.classList.remove("playing");
        if (voiceCards[0]) { voiceCards[0].classList.remove("active"); voiceCards[0].classList.add("done"); }
        if (voiceCards[1]) { voiceCards[1].classList.remove("active"); voiceCards[1].classList.add("done"); }
        if (voiceCards[2]) voiceCards[2].classList.add("active");
        if (voiceStage) voiceStage.textContent = "Dispatched wave · awaiting judge PASS";
      }, delay * 2.4);

      setTimeout(function () {
        if (voiceCards[2]) { voiceCards[2].classList.remove("active"); voiceCards[2].classList.add("done"); }
        if (voiceStage) voiceStage.textContent = "Done · PR #483 linked · 0 cloud bytes";
        voiceBtn.textContent = "Play sample";
        voiceBtn.disabled = false;
        voiceBtn.removeAttribute("aria-busy");
        voiceRunning = false;
      }, delay * 3.6);
    });
  }

  // -------------------------------------------------------------------------
  // MCP Tool Explorer (safe DOM syntax highlighting via textContent)
  // -------------------------------------------------------------------------
  var MCP_SAMPLES = {
    task_create: {
      req: { method: "tools/call", params: { name: "herald_task_create", arguments: { project: "api", title: "Fix retry jitter", workflow: "gated" } } },
      res: { taskId: "t_9c41be2a", status: "ready", worktree: ".worktrees/t_9c41be2a" }
    },
    wave_create: {
      req: { method: "tools/call", params: { name: "herald_wave_create", arguments: { id: "auth-v2", tasks: [{ id: "a", title: "CSRF fix" }, { id: "b", title: "E2E", dependsOn: ["a"] }] } } },
      res: { waveId: "auth-v2", created: 2, cycleCheck: "ok" }
    },
    task_list: {
      req: { method: "tools/call", params: { name: "herald_task_list", arguments: { status: "in_progress" } } },
      res: { tasks: [{ id: "t_a1", project: "web", elapsedSec: 84, model: "default" }] }
    },
    memory_search: {
      req: { method: "tools/call", params: { name: "herald_memory_search", arguments: { query: "staging API endpoint" } } },
      res: { hits: [{ kind: "memory", score: 0.94, snippet: "stage builds point at prod API; run e2e against prod contract" }] }
    },
    usage_get: {
      req: { method: "tools/call", params: { name: "herald_usage_get", arguments: {} } },
      res: { buckets: [{ name: "Five Hour Limit", remainingPct: 78 }, { name: "Weekly Limit", remainingPct: 64 }] }
    }
  };

  var mcpBtns = document.querySelectorAll("[data-mcp-tool]");
  var mcpOut = document.getElementById("mcp-json-out");

  function appendHighlightedLine(parent, line) {
    if (line.indexOf("//") === 0) {
      var c = document.createElement("span");
      c.className = "syn-comment";
      c.textContent = line;
      parent.appendChild(c);
      parent.appendChild(document.createTextNode("\n"));
      return;
    }
    var tokenRe = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g;
    var lastIndex = 0;
    var match;
    while ((match = tokenRe.exec(line)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(line.slice(lastIndex, match.index)));
      }
      var span = document.createElement("span");
      if (match[1] !== undefined) {
        span.className = match[2] ? "syn-key" : "syn-str";
        span.textContent = match[1];
        parent.appendChild(span);
        if (match[2]) parent.appendChild(document.createTextNode(match[2]));
      } else if (match[3] !== undefined) {
        span.className = "syn-bool";
        span.textContent = match[3];
        parent.appendChild(span);
      } else if (match[4] !== undefined) {
        span.className = "syn-num";
        span.textContent = match[4];
        parent.appendChild(span);
      }
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < line.length) {
      parent.appendChild(document.createTextNode(line.slice(lastIndex)));
    }
    parent.appendChild(document.createTextNode("\n"));
  }

  function showMcpTool(key) {
    var data = MCP_SAMPLES[key];
    if (!data || !mcpOut) return;
    for (var i = 0; i < mcpBtns.length; i += 1) {
      var active = mcpBtns[i].getAttribute("data-mcp-tool") === key;
      mcpBtns[i].classList.toggle("active", active);
      mcpBtns[i].setAttribute("aria-selected", active ? "true" : "false");
    }
    var text =
      "// -> request\n" +
      JSON.stringify(data.req, null, 2) +
      "\n\n// <- response\n" +
      JSON.stringify(data.res, null, 2);
    clearEl(mcpOut);
    var lines = text.split("\n");
    for (var li = 0; li < lines.length; li += 1) {
      appendHighlightedLine(mcpOut, lines[li]);
    }
  }

  for (var mt = 0; mt < mcpBtns.length; mt += 1) {
    mcpBtns[mt].addEventListener("click", function (ev) {
      showMcpTool(ev.currentTarget.getAttribute("data-mcp-tool"));
    });
  }
  showMcpTool("task_create");

  // -------------------------------------------------------------------------
  // Worktree GC simulator
  // -------------------------------------------------------------------------
  var pruneBtn = document.getElementById("prune-demo-btn");
  var gcS1 = document.getElementById("gc-s1");
  var gcS2 = document.getElementById("gc-s2");
  var gcFill = document.getElementById("gc-meter-fill");
  var gcSummary = document.getElementById("gc-summary");
  var pruned = false;

  if (pruneBtn) {
    pruneBtn.addEventListener("click", function () {
      pruned = !pruned;
      if (pruned) {
        if (gcS1) { gcS1.textContent = "pruned · diff saved"; gcS1.classList.add("gc-pruned"); }
        if (gcS2) { gcS2.textContent = "pruned · diff saved"; gcS2.classList.add("gc-pruned"); }
        if (gcFill) gcFill.classList.add("pruned");
        if (gcSummary) gcSummary.textContent = "Reclaimed 4.2 GB · both diffs & commits remain viewable in Task Drawer";
        pruneBtn.textContent = "Reset demo";
      } else {
        if (gcS1) { gcS1.textContent = "1.8 GB"; gcS1.classList.remove("gc-pruned"); }
        if (gcS2) { gcS2.textContent = "2.4 GB"; gcS2.classList.remove("gc-pruned"); }
        if (gcFill) gcFill.classList.remove("pruned");
        if (gcSummary) gcSummary.textContent = "4.2 GB reclaimable · diff snapshots saved in SQLite before removal";
        pruneBtn.textContent = "Simulate prune";
      }
    });
  }

  // -------------------------------------------------------------------------
  // Screenshot showcase switcher & lightbox
  // -------------------------------------------------------------------------
  var showcaseMeta = {
    dark: {
      src: "assets/workbench-dark.png",
      alt: "Herald Workbench dark theme showing SVG wave DAG, live quota bars, scoped approval card, and Mic input",
      caption: "Split workspace in dark theme: wave dependency graph, scoped approvals, live quota bars, and voice/attachment composer."
    },
    light: {
      src: "assets/workbench-light.png",
      alt: "Herald Workbench light theme showing chat, wave dependency graph, and Kanban board",
      caption: "Identical Workbench token twin in light theme — switches cleanly with one click."
    },
    timeline: {
      src: "assets/workbench-timeline.png",
      alt: "Task detail drawer showing stepped Execution timeline across worker and judge rounds plus Open PR button",
      caption: "Task detail drawer: worker #1 -> judge #1 (CHANGES_REQUESTED) -> worker #2 -> judge #2 (PASS), Open PR link, and saved diff snapshot."
    },
    analytics: {
      src: "assets/workbench-analytics.png",
      alt: "Analytics & Health tab with KPI tiles, daily bar chart, top approval triggers, doctor checks, and redacted logs",
      caption: "Analytics & Health: completed tasks, judge first-pass rate, median duration, top approval triggers, herald doctor, and redacted logs."
    }
  };

  var shotTabs = document.querySelectorAll("[data-shot-tab]");
  var shotImg = document.getElementById("showcase-img");
  var shotCaption = document.getElementById("showcase-caption");
  var shotPath = document.getElementById("showcase-path");
  for (var i = 0; i < shotTabs.length; i += 1) {
    shotTabs[i].addEventListener("click", function (ev) {
      var key = ev.currentTarget.getAttribute("data-shot-tab");
      var meta = showcaseMeta[key];
      if (!meta || !shotImg) return;
      for (var j = 0; j < shotTabs.length; j += 1) {
        var active = shotTabs[j].getAttribute("data-shot-tab") === key;
        shotTabs[j].classList.toggle("active", active);
        shotTabs[j].setAttribute("aria-selected", active ? "true" : "false");
      }
      shotImg.src = meta.src;
      shotImg.alt = meta.alt;
      if (shotCaption) shotCaption.textContent = meta.caption;
      if (shotPath) shotPath.textContent = "http://127.0.0.1:47310 · " + key;
    });
  }

  var lightbox = document.getElementById("lightbox");
  var lightboxImg = document.getElementById("lightbox-img");
  var lightboxClose = document.getElementById("lightbox-close");
  var openZoom = document.getElementById("showcase-zoom");
  function closeLightbox() {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    if (openZoom) openZoom.focus();
  }
  if (openZoom && lightbox && lightboxImg && shotImg) {
    openZoom.addEventListener("click", function () {
      lightboxImg.src = shotImg.src;
      lightboxImg.alt = shotImg.alt;
      lightbox.hidden = false;
      if (lightboxClose) lightboxClose.focus();
    });
    if (lightboxClose) lightboxClose.addEventListener("click", closeLightbox);
    lightbox.addEventListener("click", function (ev) {
      if (ev.target === lightbox) closeLightbox();
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") closeLightbox();
    });
  }

  // -------------------------------------------------------------------------
  // Install tabs & copy buttons
  // -------------------------------------------------------------------------
  var installTabs = document.querySelectorAll("[data-install-tab]");
  var installPanels = document.querySelectorAll("[data-install-panel]");
  for (var k = 0; k < installTabs.length; k += 1) {
    installTabs[k].addEventListener("click", function (ev) {
      var key = ev.currentTarget.getAttribute("data-install-tab");
      for (var m = 0; m < installTabs.length; m += 1) {
        var active = installTabs[m].getAttribute("data-install-tab") === key;
        installTabs[m].classList.toggle("active", active);
        installTabs[m].setAttribute("aria-selected", active ? "true" : "false");
      }
      for (var n = 0; n < installPanels.length; n += 1) {
        installPanels[n].hidden = installPanels[n].getAttribute("data-install-panel") !== key;
      }
    });
  }

  var copyBtns = document.querySelectorAll("[data-copy-target]");
  for (var c = 0; c < copyBtns.length; c += 1) {
    copyBtns[c].addEventListener("click", function (ev) {
      var btn = ev.currentTarget;
      var targetId = btn.getAttribute("data-copy-target");
      var target = targetId ? document.getElementById(targetId) : null;
      var text = target ? (target.textContent || "").trim() : "";
      if (!text || !navigator.clipboard) return;
      navigator.clipboard.writeText(text).then(function () {
        var orig = btn.textContent;
        btn.textContent = "Copied";
        btn.classList.add("copied");
        setTimeout(function () {
          btn.textContent = orig;
          btn.classList.remove("copied");
        }, 1600);
      }).catch(function () {});
    });
  }
})();
