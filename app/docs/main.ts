// Boot entry point for the docs page (`/docs/`), bundled by
// scripts/build-web.ts. The page's markup is static (rendered server-side
// by app/docs/content.ts); this module only attaches the theme toggle — the
// same behaviour as app/landing/main.ts, minus the copy buttons and
// waitlist forms (the docs page has neither).
import "../landing/landing.css";
import "../shared/styles.css";
import "../shared/vault-tokens.css";

import { toggleTheme } from "../shared/theme.js";

function initThemeToggle(): void {
  const button = document.getElementById("theme-toggle");
  button?.addEventListener("click", () => {
    toggleTheme();
  });
}

initThemeToggle();
