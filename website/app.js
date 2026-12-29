(function () {
  "use strict";

  var THEME_KEY = "herald-site-theme";
  var root = document.documentElement;
  var themeBtn = document.getElementById("theme-toggle");

  function applyTheme(next) {
    var theme = next === "light" ? "light" : "dark";
    root.setAttribute("data-theme", theme);
    if (themeBtn) themeBtn.textContent = theme === "dark" ? "Light" : "Dark";
    try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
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

  // Screenshot showcase switcher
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

  // Lightbox zoom
  var lightbox = document.getElementById("lightbox");
  var lightboxImg = document.getElementById("lightbox-img");
  var openZoom = document.getElementById("showcase-zoom");
  if (openZoom && lightbox && lightboxImg && shotImg) {
    openZoom.addEventListener("click", function () {
      lightboxImg.src = shotImg.src;
      lightboxImg.alt = shotImg.alt;
      lightbox.hidden = false;
    });
    lightbox.addEventListener("click", function () { lightbox.hidden = true; });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && !lightbox.hidden) lightbox.hidden = true;
    });
  }

  // Install tab switcher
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

  // Clipboard copy buttons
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
