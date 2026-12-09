// Repository guard: reject common private-data mistakes in the Git index.
// Prints file names and reasons only, never contents.
import { execFileSync } from "node:child_process";

const PATTERNS = [
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["GitHub credential", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ["provider credential", /\b(?:sk-[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})\b/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["personal path", /\/(?:Users|home)\/[A-Za-z0-9_.-]+\//],
  ["private IP", /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/],
  // The author's own deployment. Contact addresses are deployment settings
  // (CONTACT_EMAIL, SUPPORT_EMAIL; lib/site.ts) and docs use vault.example.com,
  // so either one reappearing in a tracked file is a regression.
  ["author email address", /@martzmakes\.com\b/i],
  ["author deployment host", /\bvault\.martzmakes\.com\b/i],
  // Pointers into the author's private machine or working notes.
  ["private reference", /~\/dev\/|\/Volumes\/|\bmacrovault\b|productization plan/i],
];
const PRIVATE_NAME = /(^|\/)\.env(?!\.example$)|\.(pem|key|p12|pfx)$|cdk-outputs\.json$|cdk\.context\.json$/;

// Per-path allowances for things this repository tracks on purpose. Keep the
// list short and the reasons honest; the default is to flag.
const ALLOW = [
  [/^docs\/screenshots\/.*\.png$/, ["binary or oversized file"]], // product screenshots
  [/^sample-vault\/Files\/.*\.(png|jpg|jpeg|webp)$/, ["binary or oversized file"]], // synthetic sample attachment
  [/^src\/aws\/webhooks\.ts$/, ["private IP"]], // SSRF deny-list literals
  [/^docs\/specs\//, ["private IP"]], // design specs quote the SSRF test cases
  [/^test\//, ["AWS account id", "private IP"]], // synthetic ids and deny-list fixtures
  // The hosted service, named once in the README's hosted-vs-self-host paragraph.
  [/^README\.md$/, ["author deployment host"]],
  // Hash-vector tests: the expected sandbox domain is derived from this host (AGENTS.md).
  [/^test\/mcp\/(?:widget-meta|tools)\.test\.ts$/, ["author deployment host"]],
  // This file names the patterns it looks for.
  [/^scripts\/check-repository\.mjs$/, ["author email address", "author deployment host", "private reference"]],
];
const allowed = (name, label) => ALLOW.some(([re, labels]) => re.test(name) && labels.includes(label));
// 12-digit numbers that are not obvious placeholders (000000000000, 123456789012, ...)
const isAccountIdLike = (v) => !/^(\d)\1{11}$/.test(v) && v !== "123456789012" && v !== "123456789013";

const files = execFileSync("git", ["ls-files", "-z"]).toString().split("\0").filter(Boolean);
const problems = [];
for (const name of files) {
  if (PRIVATE_NAME.test(name)) problems.push([name, "private runtime file"]);
  const data = execFileSync("git", ["show", `:${name}`], { maxBuffer: 64 * 1024 * 1024 });
  if (data.includes(0) || data.length > 2 * 1024 * 1024) {
    if (!allowed(name, "binary or oversized file") || data.length > 5 * 1024 * 1024) {
      problems.push([name, "binary or oversized file"]);
    }
    continue;
  }
  const text = data.toString("utf8");
  for (const [label, re] of PATTERNS) {
    if (re.test(text) && !allowed(name, label)) problems.push([name, label]);
  }
  const ids = (text.match(/\b\d{12}\b/g) ?? []).filter(isAccountIdLike);
  if (ids.length && !allowed(name, "AWS account id")) problems.push([name, "AWS account id"]);
}
for (const [name, reason] of problems) console.error(`${name}: ${reason}`);
if (problems.length) process.exit(1);
console.log(`Repository guard passed: ${files.length} indexed files; no common private-data patterns found.`);
