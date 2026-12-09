// Optional public-facing settings for a deployment's pages: where visitors
// can write, and where the source lives. Read from the environment like
// everything in lib/config.ts, but kept in its own module with no required
// settings so scripts/build-web.ts (which must not need a full deployment
// config) and lib/config.ts (which feeds the Lambdas) parse them the same way.
//
// Every value is optional. Unset means "say nothing": the page leaves the
// contact link or support line out instead of failing the build, because a
// deployment works without a public inbox. A value that is set but malformed
// fails loudly, the same as a malformed TENANTS entry.

export interface SiteSettings {
  /** Behind the "Contact" and "Request access" links, e.g. "hello@example.com". */
  contactEmail?: string;
  /** On the docs page's Support section. Falls back to contactEmail. */
  supportEmail?: string;
  /** The public source repository, linked from the home page's Open source section. */
  repoUrl?: string;
}

const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function email(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = read(env, name);
  if (value !== undefined && !EMAIL_RE.test(value)) {
    throw new Error(`${name} must be a bare email address like hello@example.com, got "${value}"`);
  }
  return value;
}

export function siteSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): SiteSettings {
  const contactEmail = email(env, "CONTACT_EMAIL");
  const supportEmail = email(env, "SUPPORT_EMAIL") ?? contactEmail;
  const repoUrl = read(env, "REPO_URL");
  if (repoUrl !== undefined && !/^https:\/\/[^\s"'<>]+$/.test(repoUrl)) {
    throw new Error(`REPO_URL must be an https:// URL, got "${repoUrl}"`);
  }
  return { contactEmail, supportEmail, repoUrl };
}
