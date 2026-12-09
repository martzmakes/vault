// Magic-link email delivery, adapted from the author's earlier OAuth server
// and trimmed to the one message this project sends: the sign-in link.
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

const ses = new SESv2Client({});

/** What the user is approving, shown in the email so a link they did not
 * expect (someone else started the flow) is recognisable as such. */
export interface MagicLinkContext {
  clientName: string;
  /** Where the authorization code will be sent, e.g. `claude.ai`. */
  redirectHost: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sends a magic-link sign-in email. The link resolves to this Lambda's
 * `/oauth/callback` endpoint, which (on success) redirects back to the MCP
 * client's redirect_uri with an authorization code. The email names the
 * client and the redirect host ("Approve access for <host>").
 */
export async function sendMagicLinkEmail(
  to: string,
  verifyUrl: string,
  context: MagicLinkContext
): Promise<void> {
  const from = process.env.SES_FROM_ADDRESS!;
  const subject = `Approve vault access for ${context.redirectHost}`;
  const textBody = [
    `Approve access for ${context.redirectHost}`,
    "",
    `"${context.clientName}" asked to connect to your Obsidian vault over MCP.`,
    `Clicking the link below approves it and sends an authorization code to ${context.redirectHost}.`,
    "",
    verifyUrl,
    "",
    "Single-use link. Expires in 15 minutes.",
    "If you didn't just start connecting this app, ignore this email.",
  ].join("\n");

  const clientHtml = escapeHtml(context.clientName);
  const hostHtml = escapeHtml(context.redirectHost);
  const htmlBody = `<!doctype html>
<html>
<body style="margin:0;padding:24px 12px;background:#0b1220;font-family:-apple-system,'Segoe UI',sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#111a2e;border:1px solid #1e293b;border-radius:12px;overflow:hidden;color:#f8fafc;">
  <tr><td style="padding:32px 40px 0 40px">
    <h1 style="font-size:22px;line-height:30px;margin:0 0 12px;color:#f8fafc">Approve access for ${hostHtml}</h1>
    <p style="font-size:14px;line-height:22px;color:#94a3b8;margin:0 0 12px"><strong style="color:#f8fafc">${clientHtml}</strong> asked to connect to your vault. Approving sends an authorization code to <strong style="color:#f8fafc">${hostHtml}</strong>.</p>
    <p style="font-size:14px;line-height:22px;color:#94a3b8;margin:0 0 24px">If you didn't just start connecting this app, ignore this email — the link is single-use and expires shortly.</p>
  </td></tr>
  <tr><td style="padding:0 40px 16px 40px">
    <a href="${verifyUrl}" style="display:inline-block;background:#3b82f6;color:#fff;font-weight:600;font-size:15px;text-decoration:none;padding:13px 28px;border-radius:8px">Approve access</a>
  </td></tr>
  <tr><td style="padding:8px 40px 32px 40px">
    <div style="font-family:ui-monospace,monospace;font-size:12px;color:#64748b;line-height:20px">Or paste this URL:<br>
      <span style="color:#94a3b8;word-break:break-all">${verifyUrl}</span>
    </div>
  </td></tr>
</table>
</body>
</html>`;

  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: textBody, Charset: "UTF-8" },
            Html: { Data: htmlBody, Charset: "UTF-8" },
          },
        },
      },
    })
  );
}
