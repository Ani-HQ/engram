// Zero-flash Light / Dark / System theme bootstrap & controller.
// Loaded synchronously as a same-origin script in <head> (CSP script-src 'self').
(function () {
  var STORAGE_KEY = "edith-theme";
  var VALID = { light: true, dark: true, system: true };
  var LIGHT_BG = "#fafbfa";
  var DARK_BG = "#111313";
  var root = document.documentElement;
  var listeners = [];
  var media = typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null;

  function readPreference() {
    try {
      var stored = window.localStorage.getItem(STORAGE_KEY);
      if (stored && VALID[stored]) return stored;
    } catch (_) {}
    return "system";
  }

  function resolve(pref) {
    if (pref === "light" || pref === "dark") return pref;
    return media && media.matches ? "light" : "dark";
  }

  function updateMeta(resolved) {
    var color = resolved === "light" ? LIGHT_BG : DARK_BG;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute("content", color);
    }
  }

  function updateToggleButton(btn, resolved, pref) {
    var nextMode = resolved === "dark" ? "light" : "dark";
    var label = nextMode === "light" ? "Switch to light mode" : "Switch to dark mode";
    btn.setAttribute("aria-label", label);
    btn.setAttribute("title", label + (pref === "system" ? " (currently following system)" : ""));
    btn.setAttribute("aria-pressed", String(resolved === "light"));
    btn.dataset.themeState = resolved;
    var icon = btn.querySelector(".ds-icon");
    if (icon) {
      // Show sun when dark (click -> light), moon when light (click -> dark).
      icon.setAttribute("data-icon", resolved === "dark" ? "sun" : "moon");
    }
  }

  function syncButtons(resolved, pref) {
    var buttons = document.querySelectorAll("[data-theme-toggle]");
    for (var i = 0; i < buttons.length; i++) {
      updateToggleButton(buttons[i], resolved, pref);
    }
  }

  var currentPref = readPreference();
  var currentResolved = resolve(currentPref);

  function apply(pref, notify) {
    currentPref = VALID[pref] ? pref : "system";
    currentResolved = resolve(currentPref);
    var switching = Boolean(notify);
    if (switching && root.classList) {
      root.classList.add("theme-switching");
    }
    root.dataset.theme = currentResolved;
    root.dataset.themePreference = currentPref;
    updateMeta(currentResolved);
    syncButtons(currentResolved, currentPref);
    if (switching && root.classList) {
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(function () {
          window.requestAnimationFrame(function () {
            root.classList.remove("theme-switching");
          });
        });
      } else {
        root.classList.remove("theme-switching");
      }
    }
    if (notify) {
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](currentResolved, currentPref); } catch (_) {}
      }
    }
  }

  function setPreference(pref) {
    var next = VALID[pref] ? pref : "system";
    try {
      if (next === "system") {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, next);
      }
    } catch (_) {}
    apply(next, true);
  }

  function toggle() {
    var next = currentResolved === "dark" ? "light" : "dark";
    setPreference(next);
    return next;
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return function () {};
    listeners.push(fn);
    return function () {
      var idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  }

  // Apply synchronously before first paint to prevent a flash of wrong theme.
  apply(currentPref, false);

  if (media) {
    var onMediaChange = function () {
      if (currentPref === "system") apply("system", true);
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onMediaChange);
    } else if (typeof media.addListener === "function") {
      media.addListener(onMediaChange);
    }
  }

  window.addEventListener("storage", function (event) {
    if (event.key === STORAGE_KEY) apply(readPreference(), true);
  });

  function wireStaticToggles() {
    updateMeta(currentResolved);
    syncButtons(currentResolved, currentPref);
    document.addEventListener("click", function (event) {
      var target = event.target && event.target.closest
        ? event.target.closest("[data-theme-toggle]")
        : null;
      if (!target || target.dataset.themeManaged === "true") return;
      event.preventDefault();
      toggle();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wireStaticToggles, { once: true });
  } else {
    wireStaticToggles();
  }

  window.__edithTheme = {
    storageKey: STORAGE_KEY,
    getPreference: function () { return currentPref; },
    getResolved: function () { return currentResolved; },
    setPreference: setPreference,
    toggle: toggle,
    subscribe: subscribe,
  };
})();
