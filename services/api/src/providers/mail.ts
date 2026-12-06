import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

export interface InviteMail {
  to: string;
  workspaceName: string;
  roleLabel: string;
  link: string;
}

/** Sends the invite. It resolves to false when the mail was not handed to the mail service. */
export type InviteMailer = (mail: InviteMail) => Promise<boolean>;

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** A workspace name is customer text. It goes into mail as one short line, with no line break or control character. */
const oneLine = (s: string) =>
  // Control characters become a space. Format characters (bidi overrides, invisible marks) are removed: they could
  // reorder or hide the text around the name. The two joiners stay, because emoji and some scripts need them.
  Array.from(
    s
      .replace(/[^\P{Cf}\u200C\u200D]+/gu, "")
      .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 80)
    .join("")
    .trim();

export function renderInviteMail(mail: InviteMail): { subject: string; text: string; html: string } {
  const name = oneLine(mail.workspaceName) || "a workspace";
  const subject = `Join ${name} on Papa.`;
  const lines = [
    `You are invited to join ${name} on Papa. as ${mail.roleLabel}.`,
    "The link works once, for this email address, for 7 days.",
    "If you did not expect this, ignore this email. Nothing happens until the link is opened.",
  ];
  const text = [lines[0], "", mail.link, "", lines[1], lines[2]].join("\n");
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19">',
    `<p>${escapeHtml(lines[0]!)}</p>`,
    `<p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0B0C0B;color:#FBFAF7;text-decoration:none">Join the workspace</a></p>`,
    `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(lines[1]!)}<br>${escapeHtml(lines[2]!)}</p>`,
    "</div>",
  ].join("");
  return { subject, text, html };
}

export function createSesInviteMailer(options: {
  region: string;
  fromAddress: string;
  configurationSet: string;
}): InviteMailer {
  // The invite is saved before the mail goes out, so a slow mail service must not hold the answer.
  const client = new SESv2Client({ region: options.region, maxAttempts: 2 });
  return async (mail) => {
    const { subject, text, html } = renderInviteMail(mail);
    try {
      await client.send(
        new SendEmailCommand({
          FromEmailAddress: `Papa. <${options.fromAddress}>`,
          ReplyToAddresses: [options.fromAddress],
          Destination: { ToAddresses: [mail.to] },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: { Data: subject, Charset: "UTF-8" },
              Body: { Text: { Data: text, Charset: "UTF-8" }, Html: { Data: html, Charset: "UTF-8" } },
            },
          },
        }),
        { abortSignal: AbortSignal.timeout(8000) },
      );
      return true;
    } catch (err) {
      // The name of the fault only: the address and the link stay out of the log.
      console.error("invite_mail_failed", err instanceof Error ? err.name : "unknown");
      return false;
    }
  };
}
