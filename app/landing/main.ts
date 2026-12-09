// Boot entry point for the landing page (`/`), bundled by
// scripts/build-web.ts. The page's markup is static (rendered server-side
// by app/landing/content.ts); this module only attaches behaviour: the
// "Copy" button beside the server URL, the waitlist form above the footer,
// and the four animated visuals (hero story, "See who wrote what", the live
// widgets story, the how-it-works connectors). Each visual is rendered in its finished state;
// the code here only replays it, and does nothing under reduced motion. The page has one fixed look (app/landing/home.css), so unlike the
// docs page and the web app it has no theme toggle.
import "./home.css";

import { messageFor } from "./waitlist.js";

const COPIED_LABEL = "Copied";
const COPY_RESET_MS = 1400;

function initCopyButtons(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>(".copy-btn")) {
    const label = button.querySelector<HTMLElement>(".copy-label");
    const defaultLabel = label?.textContent ?? "Copy";
    let resetTimer: ReturnType<typeof setTimeout> | undefined;

    button.addEventListener("click", () => {
      const text = button.dataset.copy ?? "";
      navigator.clipboard?.writeText(text).catch(() => {});
      if (label) label.textContent = COPIED_LABEL;
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        if (label) label.textContent = defaultLabel;
      }, COPY_RESET_MS);
    });
  }
}

async function parseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function initWaitlistForms(): void {
  for (const form of document.querySelectorAll<HTMLFormElement>('[data-testid="waitlist-form"]')) {
    const widget = form.closest<HTMLElement>("[data-waitlist]") ?? form;
    const status = form.querySelector<HTMLElement>("[data-waitlist-status]");
    const button = form.querySelector<HTMLButtonElement>(".waitlist-submit");
    const contact = form.dataset.contactEmail || undefined;

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const email = form.querySelector<HTMLInputElement>('input[name="email"]')?.value ?? "";
      const website = form.querySelector<HTMLInputElement>('input[name="website"]')?.value ?? "";

      if (button) button.disabled = true;
      if (status) status.textContent = "";

      fetch("/api/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, website, source: "landing" }),
      })
        .then(async (response) => {
          const body = await parseJson(response);
          const result = messageFor(response.status, body, contact);
          if (result.ok) {
            widget.innerHTML = `<p class="waitlist-success">${result.text}</p>`;
          } else {
            if (status) status.textContent = result.text;
            if (button) button.disabled = false;
          }
        })
        .catch(() => {
          const result = messageFor(0, undefined, contact);
          if (status) status.textContent = result.text;
          if (button) button.disabled = false;
        });
    });
  }
}

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

/** Calls back with whether `el` is on screen, every time that changes. */
function watchVisibility(el: Element, threshold: number, onChange: (visible: boolean) => void): IntersectionObserver {
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) onChange(entry.isIntersecting);
  }, { threshold });
  observer.observe(el);
  return observer;
}

// How long (ms) each story holds each step before the next; the last step
// is the finished state, held longest, and step 0 is the calm reset.
// Hero: 0 an empty note; 1-4 ChatGPT appends the task; 5-7 Claude reads it;
// 8-9 Codex ticks it. About 12.7 s per loop.
const HERO_DWELL = [900, 900, 700, 900, 1400, 900, 1300, 1500, 1000, 3200];
// Live widgets: 1-3 Claude opens the viewer widget; 4-6 ChatGPT appends a
// task and the widget shows it; 7-9 Codex ticks a task and the widget
// follows. About 13.4 s per loop.
const WIDGET_DWELL = [1000, 1000, 900, 1500, 1000, 900, 1700, 1000, 900, 3500];

/**
 * Plays a stepped story: sets `data-step` on `mock` and marks each
 * `[data-at]` part `.is-on` once its step is reached, looping while the
 * story is on screen, the tab is visible, the visitor has not paused it and
 * reduced motion is off. Until then the markup's finished state stands.
 */
function initStory(mock: HTMLElement | null, toggle: HTMLButtonElement | null, dwell: number[]): void {
  if (!mock || !toggle || typeof IntersectionObserver === "undefined") return;
  const end = dwell.length - 1;
  const parts = Array.from(mock.querySelectorAll<HTMLElement>("[data-at]"));
  const label = toggle.querySelector<HTMLElement>(".story-label");
  let step = end;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inView = false;
  let userPaused = false;

  const show = (next: number) => {
    step = next;
    mock.dataset.step = String(step);
    for (const part of parts) part.classList.toggle("is-on", step >= Number(part.dataset.at));
  };
  const advance = () => {
    timer = setTimeout(() => {
      show(step === end ? 0 : step + 1);
      advance();
    }, dwell[step]);
  };
  const update = () => {
    toggle.hidden = reducedMotion.matches;
    const run = inView && !userPaused && !document.hidden && !reducedMotion.matches;
    if (run && timer === undefined) {
      if (!mock.classList.contains("is-live")) {
        mock.classList.add("is-live");
        show(0);
      }
      advance();
    } else if (!run && timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  toggle.addEventListener("click", () => {
    userPaused = !userPaused;
    toggle.toggleAttribute("data-paused", userPaused);
    toggle.setAttribute("aria-label", userPaused ? "Play the animation" : "Pause the animation");
    if (label) label.textContent = userPaused ? "Play" : "Pause";
    update();
  });
  watchVisibility(mock, 0.25, (visible) => {
    inView = visible;
    update();
  });
  document.addEventListener("visibilitychange", update);
  reducedMotion.addEventListener("change", update);
  update();
}

function initHeroStory(): void {
  initStory(
    document.querySelector<HTMLElement>("[data-hero-story]"),
    document.querySelector<HTMLButtonElement>("[data-story-toggle]"),
    HERO_DWELL,
  );
}

/** Live widgets: Claude opens the viewer, then ChatGPT and Codex change the note under it. */
function initWidgetStory(): void {
  initStory(
    document.querySelector<HTMLElement>("[data-widget-story]"),
    document.querySelector<HTMLButtonElement>("[data-widget-toggle]"),
    WIDGET_DWELL,
  );
}

/** "See who wrote what": replays the save-by-save build once, when it scrolls into view. */
function initSaves(): void {
  const saves = document.querySelector<HTMLElement>("[data-saves]");
  if (!saves || reducedMotion.matches || typeof IntersectionObserver === "undefined") return;
  const observer = watchVisibility(saves, 0.5, (visible) => {
    if (!visible) return;
    saves.classList.add("is-playing");
    observer.disconnect();
  });
}

/** How it works: the connector pulses run only while the diagram is on screen. */
function initFlow(): void {
  const flow = document.querySelector<HTMLElement>("[data-flow]");
  if (!flow || typeof IntersectionObserver === "undefined") return;
  watchVisibility(flow, 0, (visible) => flow.classList.toggle("is-live", visible));
}

initCopyButtons();
initWaitlistForms();
initHeroStory();
initWidgetStory();
initSaves();
initFlow();
