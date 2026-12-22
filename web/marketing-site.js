// Public-page interactions: header menus, mobile navigation, card spotlight,
// tabs, copy buttons, scroll reveal and the example handoff session.
// Every page reads correctly without this file; it only adds motion and menus.
import { attachGlideHighlight } from "./design-system.js";

const root = document.documentElement;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const finePointer = matchMedia("(hover: hover) and (pointer: fine)");
root.classList.add("ds-js");

// Header: hairline and blur once the page scrolls.
const header = document.querySelector(".m-header");
if (header) {
  const update = () => header.toggleAttribute("data-scrolled", scrollY > 8);
  update();
  addEventListener("scroll", update, { passive: true });
}

// Header dropdown menus.
const triggers = [...document.querySelectorAll("[data-menu-trigger]")];
const menuFor = trigger => document.getElementById(trigger.getAttribute("aria-controls"));
if (finePointer.matches && !reduceMotion.matches) {
  for (const menu of document.querySelectorAll(".m-nav .ds-menu")) {
    attachGlideHighlight(menu, "a");
  }
}
function setMenu(trigger, open) {
  const menu = menuFor(trigger);
  if (!menu) return;
  trigger.setAttribute("aria-expanded", String(open));
  menu.dataset.open = String(open);
}
function closeMenus(except) { for (const t of triggers) if (t !== except) setMenu(t, false); }
for (const trigger of triggers) {
  const item = trigger.parentElement;
  let timer;
  let hoverOpenedAt = 0;
  trigger.addEventListener("click", () => {
    const currentlyOpen = trigger.getAttribute("aria-expanded") === "true";
    if (currentlyOpen && Date.now() - hoverOpenedAt < 400) return;
    const open = !currentlyOpen;
    closeMenus(trigger);
    setMenu(trigger, open);
  });
  item.addEventListener("pointerenter", () => { if (!finePointer.matches) return; clearTimeout(timer); if (trigger.getAttribute("aria-expanded") !== "true") hoverOpenedAt = Date.now(); closeMenus(trigger); setMenu(trigger, true); });
  item.addEventListener("pointerleave", () => { if (!finePointer.matches) return; timer = setTimeout(() => setMenu(trigger, false), 120); });
  item.addEventListener("focusout", event => { if (!item.contains(event.relatedTarget)) setMenu(trigger, false); });
}
document.addEventListener("click", event => { if (!event.target.closest(".m-nav-item")) closeMenus(); });
document.addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  const open = triggers.find(t => t.getAttribute("aria-expanded") === "true");
  if (open) { setMenu(open, false); open.focus(); }
  if (document.body.dataset.navOpen === "true") toggleNav(false);
});

// Mobile navigation sheet.
const navToggle = document.querySelector("[data-nav-toggle]");
function toggleNav(open) {
  if (!navToggle) return;
  document.body.dataset.navOpen = String(open);
  navToggle.setAttribute("aria-expanded", String(open));
  navToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
}
navToggle?.addEventListener("click", () => toggleNav(document.body.dataset.navOpen !== "true"));
matchMedia("(min-width: 901px)").addEventListener("change", event => { if (event.matches) toggleNav(false); });

// Cursor spotlight on hairline cards.
for (const card of document.querySelectorAll(".ds-spotlight")) {
  card.addEventListener("pointermove", event => {
    const box = card.getBoundingClientRect();
    card.style.setProperty("--mx", `${event.clientX - box.left}px`);
    card.style.setProperty("--my", `${event.clientY - box.top}px`);
  });
}

// Glowing border: the arc turns toward the pointer while it is near the card.
if (finePointer.matches && !reduceMotion.matches) {
  const glowCards = [...document.querySelectorAll(".ds-glow-border")];
  if (glowCards.length) document.addEventListener("pointermove", event => {
    for (const card of glowCards) {
      const box = card.getBoundingClientRect();
      const near = event.clientX > box.left - 80 && event.clientX < box.right + 80 && event.clientY > box.top - 80 && event.clientY < box.bottom + 80;
      card.dataset.glow = String(near);
      if (!near) continue;
      const angle = Math.atan2(event.clientY - (box.top + box.height / 2), event.clientX - (box.left + box.width / 2)) * 180 / Math.PI + 90;
      card.style.setProperty("--ds-glow-angle", `${angle}deg`);
    }
  }, { passive: true });
}

// Word reveal: wrap each word of a [data-words] heading once. Screen readers
// keep the original text through aria-label.
if (!reduceMotion.matches) {
  for (const heading of document.querySelectorAll("[data-words]")) {
    let index = 0;
    heading.setAttribute("aria-label", heading.textContent.replace(/\s+/g, " ").trim());
    const walk = node => {
      for (const child of [...node.childNodes]) {
        if (child.nodeType === Node.TEXT_NODE) {
          const parts = child.textContent.split(/(\s+)/);
          const fragment = document.createDocumentFragment();
          for (const part of parts) {
            if (!part) continue;
            if (/^\s+$/.test(part)) { fragment.append(part); continue; }
            const word = document.createElement("span");
            word.className = "ds-word"; word.setAttribute("aria-hidden", "true");
            word.style.setProperty("--ds-i", String(index++)); word.textContent = part;
            fragment.append(word);
          }
          child.replaceWith(fragment);
        } else if (child.nodeType === Node.ELEMENT_NODE) walk(child);
      }
    };
    walk(heading);
  }
}

// Tabs with arrow-key navigation.
for (const list of document.querySelectorAll("[role='tablist']")) {
  const tabs = [...list.querySelectorAll("[role='tab']")];
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(t.getAttribute("aria-controls"));
      if (panel) panel.hidden = !on;
    }
    if (focus) tab.focus();
  };
  list.addEventListener("click", event => { const tab = event.target.closest("[role='tab']"); if (tab) select(tab, false); });
  list.addEventListener("keydown", event => {
    const index = tabs.indexOf(document.activeElement);
    if (index < 0) return;
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select(tabs[(next + tabs.length) % tabs.length], true);
  });
}

// Copy buttons: data-copy holds the exact text, or data-copy-from names an element id.
for (const button of document.querySelectorAll("[data-copy], [data-copy-from]")) {
  const label = button.querySelector("[data-copy-label]");
  button.addEventListener("click", async () => {
    const source = button.dataset.copyFrom ? document.getElementById(button.dataset.copyFrom) : null;
    const panel = source?.querySelector("[role='tabpanel']:not([hidden])") ?? source;
    const text = button.dataset.copy ?? panel?.dataset.command ?? panel?.textContent ?? "";
    try {
      await navigator.clipboard.writeText(text.trim());
      button.dataset.copied = "true";
      if (label) label.textContent = "Copied";
    } catch {
      if (label) label.textContent = "Press ⌘C";
    }
    setTimeout(() => { delete button.dataset.copied; if (label) label.textContent = "Copy"; }, 1600);
  });
}

// Scroll reveal.
const revealed = document.querySelectorAll("[data-reveal]");
for (const element of revealed) if (element.dataset.revealDelay) element.style.setProperty("--ds-reveal-delay", `${Number(element.dataset.revealDelay) || 0}ms`);
if (!reduceMotion.matches && "IntersectionObserver" in window) {
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) { entry.target.classList.add("is-visible"); observer.unobserve(entry.target); }
  }, { rootMargin: "0px 0px 0px 0px", threshold: 0 });
  for (const element of revealed) {
    const rect = element.getBoundingClientRect();
    if (rect.top < window.innerHeight && rect.bottom > 0) element.classList.add("is-visible");
    else observer.observe(element);
  }
} else {
  for (const element of revealed) element.classList.add("is-visible");
}

// Example handoff session: types each [data-step] line in order, once, when visible.
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function playHandoff(demo) {
  const steps = [...demo.querySelectorAll("[data-step]")];
  const replay = demo.querySelector("[data-handoff-replay]");
  if (replay) replay.disabled = true;
  for (const step of steps) { step.hidden = true; step.dataset.full ??= step.textContent; }
  for (const pane of demo.querySelectorAll("[data-pane]")) pane.removeAttribute("data-active");
  for (const step of steps) {
    const pane = step.closest("[data-pane]");
    for (const p of demo.querySelectorAll("[data-pane]")) p.toggleAttribute("data-active", p === pane);
    step.hidden = false;
    if (step.dataset.step === "type") {
      const text = step.dataset.full;
      const caret = Object.assign(document.createElement("span"), { className: "ds-caret" });
      step.textContent = "";
      const prompt = step.dataset.prompt ?? "";
      for (let i = 0; i <= text.length - prompt.length; i++) {
        step.textContent = prompt + text.slice(prompt.length, prompt.length + i);
        step.append(caret);
        await wait(18 + Math.random() * 26);
      }
      await wait(380);
      caret.remove();
    } else {
      step.classList.add("m-step-in");
      await wait(Number(step.dataset.delay ?? 420));
    }
  }
  if (replay) replay.disabled = false;
}
for (const demo of document.querySelectorAll("[data-handoff]")) {
  const replay = demo.querySelector("[data-handoff-replay]");
  if (reduceMotion.matches || !("IntersectionObserver" in window)) { replay?.remove(); continue; }
  for (const step of demo.querySelectorAll("[data-step]")) step.hidden = true;
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); playHandoff(demo); }
  }, { threshold: .35 });
  observer.observe(demo);
  replay?.addEventListener("click", () => playHandoff(demo));
}

// Interactive hero command stage: sample Approve once / Deny / Voice steer preview.
for (const stage of document.querySelectorAll("[data-hero-stage]")) {
  const hud = stage.querySelector(".m-stage-hud");
  const pill = stage.querySelector("[data-stage-pill]");
  const status = stage.querySelector("[data-stage-status]");
  const voiceBox = stage.querySelector("[data-stage-voice]");
  const transcript = stage.querySelector("[data-stage-transcript]");
  const queued = stage.querySelector("[data-stage-queued]");
  const resetBtn = stage.querySelector('[data-stage-action="reset"]');
  const actionBtns = [...stage.querySelectorAll("[data-stage-action]")].filter(b => b.dataset.stageAction !== "reset");
  let voiceTimer = null;

  const setState = (mode, pillText, statusText, done = false) => {
    if (voiceTimer) { clearTimeout(voiceTimer); voiceTimer = null; }
    if (hud) hud.dataset.stageState = mode;
    if (pill) pill.textContent = pillText;
    if (status) status.textContent = statusText;
    if (voiceBox) voiceBox.dataset.active = String(mode === "voice");
    if (resetBtn) resetBtn.hidden = !done;
    for (const btn of actionBtns) btn.disabled = false;
  };

  stage.addEventListener("click", event => {
    const btn = event.target.closest("[data-stage-action]");
    if (!btn) return;
    const action = btn.dataset.stageAction;
    if (action === "approve") {
      setState("approved", "Approved", "Decision saved with SHA-256 operation digest. Agent notified.", true);
      if (transcript) transcript.textContent = "“Approved once for this session”";
      if (queued) queued.textContent = "Delivered";
    } else if (action === "deny") {
      setState("denied", "Denied", "Blocked once. The agent stays paused until you steer it next.", true);
      if (transcript) transcript.textContent = "“Denied — wait for my review”";
      if (queued) queued.textContent = "Paused";
    } else if (action === "voice") {
      setState("voice", "Listening", "Simulating live browser voice dictation (no audio uploaded)…", true);
      if (transcript) transcript.textContent = "“Run tests first…”";
      if (queued) queued.textContent = "Listening";
      voiceTimer = setTimeout(() => {
        if (transcript) transcript.textContent = "“Run tests first, skip the prod seed”";
        if (queued) queued.textContent = "Queued to Codex";
        if (status) status.textContent = "Voice note transcribed locally and queued to Codex.";
        if (pill) pill.textContent = "Steered";
        if (voiceBox) voiceBox.dataset.active = "false";
      }, reduceMotion.matches ? 50 : 1200);
    } else if (action === "reset") {
      setState("pending", "Waiting", "Approve once, deny, or send a quick voice steering note.", false);
      if (transcript) transcript.textContent = "“Run tests first, skip the prod seed”";
      if (queued) queued.textContent = "Queued to Codex";
    }
  });
}
