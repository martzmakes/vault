// Pure state-mapping for the waitlist form's POST /api/waitlist response.
// Factored out of main.ts so it can be unit tested without a DOM: given the
// HTTP status and parsed response body, decide the message to show and
// whether the form should be replaced with a success line (`ok: true`) or
// left in place with an inline error (`ok: false`).
//
// The backend contract (built separately, in lib/*, not this file): 200
// with `{ ok: true }` on a new signup, `{ ok: true, already: true }` when
// the email was already on the list, 400 for a malformed/missing email, 429
// when the per-network rate limit trips. Anything else (5xx, a network
// failure reported as status 0) falls back to the generic "something went
// wrong" message, naming the deployment's contact address when it has one
// (CONTACT_EMAIL, rendered onto the form by app/landing/content.ts).
export interface WaitlistResult {
  ok: boolean;
  text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function messageFor(status: number, body: unknown, contactEmail?: string): WaitlistResult {
  if (status >= 200 && status < 300) {
    const already = isRecord(body) && body.already === true;
    if (already) {
      return { ok: true, text: "You're already on the list." };
    }
    return { ok: true, text: "You're on the list. We'll email you when billing opens." };
  }
  if (status === 400) {
    return { ok: false, text: "Check the email address." };
  }
  if (status === 429) {
    return { ok: false, text: "Too many signups from this network; try again in an hour." };
  }
  if (contactEmail) {
    return { ok: false, text: `Something went wrong; email ${contactEmail} and we'll add you.` };
  }
  return { ok: false, text: "Something went wrong; try again in a few minutes." };
}
