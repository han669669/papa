import type { ShareDecisionInput } from "@papa/domain";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { ContactMailer } from "../contact.js";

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
const oneLine = (s: string, limit = 80) =>
  // Control characters become a space. Format characters (bidi overrides, invisible marks) are removed: they could
  // reorder or hide the text around the name. The two joiners stay, because emoji and some scripts need them.
  Array.from(
    s
      .replace(/[^\P{Cf}\u200C\u200D]+/gu, "")
      .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, limit)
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

export interface ReviewMail extends Pick<ShareDecisionInput, "decision" | "note" | "changes"> {
  to: string;
  workspaceName: string;
  briefTitle: string;
  shareLabel?: string;
  link: string;
}

export type ReviewMailer = (mail: ReviewMail) => Promise<boolean>;

// The review link is public. Keep client text out of headers and links, even when it looks like a URL.
function reviewText(value: string): string {
  return oneLine(value, 500).replace(/(?:https?:\/\/|s3:\/\/|\bobj\/|papa_(?:inv|sh)_)\S+/gi, "[link removed]");
}

export function renderReviewMail(mail: ReviewMail): { subject: string; text: string; html: string } {
  const approved = mail.decision === "approved";
  const subject = approved ? "A client approved an ad on Papa." : "A client asked for changes on Papa.";
  const action = approved ? "approved an ad" : "asked for changes to an ad";
  const lines = [
    `A client ${action} in the brief “${reviewText(mail.briefTitle)}”.`,
    mail.shareLabel
      ? `They used the review link “${reviewText(mail.shareLabel)}” in ${reviewText(mail.workspaceName)}.`
      : `They signed in to ${reviewText(mail.workspaceName)} to review it.`,
  ];
  if (!approved) {
    // The form sends the same note with each category. Other callers can send a different note per point.
    const note = reviewText(mail.note ?? "");
    for (const point of mail.changes ?? []) {
      const category = point.category.replaceAll("_", " ");
      const label = category.charAt(0).toUpperCase() + category.slice(1);
      const detail = reviewText(point.note ?? "");
      lines.push(detail && detail !== note ? `${label} · “${detail}”` : label);
    }
    if (note) lines.push(`“${note}”`);
  }
  const text = [...lines.map((line) => line.replaceAll("<", "&lt;").replaceAll(">", "&gt;")), "", mail.link].join("\n");
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19;overflow-wrap:anywhere">',
    ...lines.map((line) => `<p>${escapeHtml(line)}</p>`),
    `<p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0B0C0B;color:#FBFAF7;text-decoration:none">Open the workspace</a></p>`,
    "</div>",
  ].join("");
  return { subject, text, html };
}

export function createSesReviewMailer(options: { region: string; fromAddress: string; configurationSet: string }): ReviewMailer {
  const send = createSesSender(options);
  // The worker reports failures together, without exception details or recipients.
  return async (mail) => send(mail.to, renderReviewMail(mail));
}

/** Mail about a person's authenticator app. `link` is the "This was not me" link. */
export type MfaMail =
  | { kind: "transfer_code"; to: string; code: string; targetEmail: string; workspaceName: string }
  | { kind: "ownership_transferred"; to: string; workspaceName: string; role: "owner" | "admin" }
  | { kind: "delete_account"; to: string; code: string }
  | { kind: "owner_reset_code"; to: string; code: string; targetEmail: string }
  | { kind: "owner_reset"; to: string; ownerEmail: string; workspaceName: string }
  | { kind: "inbox_code"; to: string; code: string; link: string }
  | { kind: "app_added"; to: string; link: string }
  | { kind: "undo_link"; to: string; link: string }
  | { kind: "act_code"; to: string; code: string };

/** Sends it. It resolves to false when the mail was not handed to the mail service. */
export type MfaMailer = (mail: MfaMail) => Promise<boolean>;

export function renderMfaMail(mail: MfaMail): { subject: string; text: string; html: string } {
  if (mail.kind === "transfer_code" || mail.kind === "ownership_transferred") {
    const name = oneLine(mail.workspaceName);
    const subject = mail.kind === "transfer_code" ? "Confirm a transfer of ownership on Papa." : "Workspace ownership changed on Papa.";
    const lines = mail.kind === "transfer_code"
      ? [
          `Your Papa. code is ${mail.code}. It works for 10 minutes. Never share it.`,
          `Use it only to hand over “${name}” to ${oneLine(mail.targetEmail, 320)}. You will become an Admin.`,
          "If you did not ask for this, change your password now.",
        ]
      : [
          `Ownership of “${name}” has changed. You are now an ${mail.role === "owner" ? "Owner" : "Admin"}.`,
          "Check People in Settings. If you did not expect this, contact han@heypapa.pro straight away.",
        ];
    return { subject, text: lines.join("\n\n"), html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("") };
  }
  if (mail.kind === "owner_reset_code" || mail.kind === "owner_reset") {
    const subject = mail.kind === "owner_reset_code" ? "Confirm a sign-in app reset on Papa." : "An Owner reset your sign-in app on Papa.";
    const lines = mail.kind === "owner_reset_code"
      ? [
          `Your Papa. code is ${mail.code}. It works for 10 minutes.`,
          `Use it only to reset the sign-in app for ${oneLine(mail.targetEmail, 320)}. Never share this code.`,
          "If you did not ask for this, change your password now.",
        ]
      : [
          `${oneLine(mail.ownerEmail, 320)}, an Owner of “${oneLine(mail.workspaceName)}”, reset your sign-in app.`,
          "Papa. signed you out on all devices and cancelled your recovery codes.",
          "Sign in with your password. In Settings, set up your authenticator app again and save your new recovery codes.",
          "If you did not ask for this, change your password now and contact han@heypapa.pro.",
        ];
    return { subject, text: lines.join("\n\n"), html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("") };
  }
  if (mail.kind === "act_code" || mail.kind === "delete_account") {
    const lines = [
      `Your Papa. code is ${mail.code}. It works for 10 minutes.`,
      mail.kind === "delete_account"
        ? "Use this code only to delete your own Papa. account and leave all your workspaces. Never share it."
        : "Somebody signed in to your Papa. account on a new device and wants to change keys, AI apps or people, or delete the workspace.",
    ];
    const quiet = 'Not you? Do not share the code. Set a new password with "Forgot your password?" on the sign-in page. That also makes every device ask for a new code.';
    return {
      subject: mail.kind === "delete_account" ? "Confirm deletion of your Papa. account" : `${mail.code} is your Papa. code`,
      text: [...lines, "", quiet].join("\n"),
      html: [
        '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19">',
        ...lines.map((line) => `<p>${escapeHtml(line)}</p>`),
        `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(quiet)}</p>`,
        "</div>",
      ].join(""),
    };
  }
  const notMe = "This was not me";
  const subject =
    mail.kind === "inbox_code"
      ? `${mail.code} is your Papa. code`
      : mail.kind === "app_added"
        ? "An authenticator app was added to your Papa. sign-in"
        : "Switch off the authenticator app on your Papa. sign-in";
  const lead =
    mail.kind === "inbox_code"
      ? [`Your Papa. code is ${mail.code}. It works for 10 minutes.`, "Somebody is adding an authenticator app to your Papa. sign-in."]
      : mail.kind === "app_added"
        ? ["An authenticator app was added to your Papa. sign-in, and recovery codes were made."]
        : ["Somebody asked to switch off the authenticator app on your Papa. sign-in."];
  const act =
    mail.kind === "undo_link"
      ? "If that was you, open this link. It switches the app off, signs every device out and asks for a new password. It works for 1 hour."
      : "Not you? Open this link. It switches the app off, signs every device out and asks for a new password. It works for 7 days.";
  const quiet =
    mail.kind === "undo_link"
      ? "If it was not you, ignore this email. Nothing changes."
      : mail.kind === "inbox_code"
        ? "If it was you, type the code in Papa. and leave the link alone."
        : "If it was you, do nothing.";
  const text = [...lead, "", act, mail.link, "", quiet].join("\n");
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19">',
    ...lead.map((line) => `<p>${escapeHtml(line)}</p>`),
    `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(act)}</p>`,
    `<p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0B0C0B;color:#FBFAF7;text-decoration:none">${mail.kind === "undo_link" ? "Switch it off" : notMe}</a></p>`,
    `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(quiet)}</p>`,
    "</div>",
  ].join("");
  return { subject, text, html };
}

/** The email on day 3 of a free trial to the Owner of a workspace that has made no image. `link` opens the app. */
export interface FirstDraftsMail {
  to: string;
  workspaceName: string;
  /** The end of the trial, as an ISO date. */
  trialEnd: string;
  link: string;
}

/** Sends it. It resolves to false when the mail was not handed to the mail service. */
export type FirstDraftsMailer = (mail: FirstDraftsMail) => Promise<boolean>;

export function renderFirstDraftsMail(mail: FirstDraftsMail): { subject: string; text: string; html: string } {
  const name = oneLine(mail.workspaceName) || "Your workspace";
  const ends = new Date(mail.trialEnd).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const subject = "Your first drafts on Papa. are 3 steps away";
  const lead = `${name} has no ad yet. Your 30 days free end on ${ends}.`;
  const steps = ["Add your fal.ai key.", "Add a brand.", "Make your first drafts."];
  const quiet = "Stuck? Reply to this email and a person answers.";
  const text = [lead, "", ...steps.map((st, i) => `${i + 1}. ${st}`), "", mail.link, "", quiet].join("\n");
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19">',
    `<p>${escapeHtml(lead)}</p>`,
    `<ol>${steps.map((st) => `<li>${escapeHtml(st)}</li>`).join("")}</ol>`,
    `<p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0B0C0B;color:#FBFAF7;text-decoration:none">Open Papa.</a></p>`,
    `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(quiet)}</p>`,
    "</div>",
  ].join("");
  return { subject, text, html };
}

export function createSesFirstDraftsMailer(options: { region: string; fromAddress: string; configurationSet: string }): FirstDraftsMailer {
  const send = createSesSender(options);
  return async (mail) => send(mail.to, renderFirstDraftsMail(mail), "first_drafts_mail_failed");
}

/** The email to the Owner of a read-only workspace on day 60 and day 83 of its 90 days. `link` opens the app. */
export interface ReadOnlyMail {
  to: string;
  workspaceName: string;
  which: "first" | "last";
  /** The day the workspace is deleted, as an ISO date. */
  deleteOn: string;
  link: string;
}

/** Sends it. It resolves to false when the mail was not handed to the mail service. */
export type ReadOnlyMailer = (mail: ReadOnlyMail) => Promise<boolean>;

export function renderReadOnlyMail(mail: ReadOnlyMail): { subject: string; text: string; html: string } {
  const name = oneLine(mail.workspaceName) || "Your workspace";
  const day = new Date(mail.deleteOn).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const subject = mail.which === "last" ? `Your Papa. workspace is deleted on ${day}` : `Your Papa. workspace will be deleted on ${day}`;
  const lead = `${name} has no plan and is read-only. It is deleted on ${day}.`;
  const keep = "To keep it, start a plan again in Settings before that day. You can still download your ads.";
  const after = "After that day an Owner can restore it for 30 days. Then it is removed for good.";
  const quiet = "Questions? Reply to this email and a person answers.";
  const text = [lead, "", keep, "", mail.link, "", after, "", quiet].join("\n");
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19">',
    `<p>${escapeHtml(lead)}</p>`,
    `<p>${escapeHtml(keep)}</p>`,
    `<p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0B0C0B;color:#FBFAF7;text-decoration:none">Open Papa.</a></p>`,
    `<p>${escapeHtml(after)}</p>`,
    `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(quiet)}</p>`,
    "</div>",
  ].join("");
  return { subject, text, html };
}

export function createSesReadOnlyMailer(options: { region: string; fromAddress: string; configurationSet: string }): ReadOnlyMailer {
  const send = createSesSender(options);
  return async (mail) => send(mail.to, renderReadOnlyMail(mail), "read_only_mail_failed");
}

export interface PlanMail {
  kind: "trial_started" | "payment_failed" | "plan_changed" | "plan_canceled" | "dispute_opened" | "charge_soon" | "read_only_soon";
  facts: { plan?: "solo" | "team" | "agency"; extraBrands?: number; trialEnd?: string; endsOn?: string; readOnlyOn?: string };
  to: string;
  workspaceName: string;
  link: string;
}

/** Sends it. It resolves to false when the mail was not handed to the mail service. */
export type PlanMailer = (mail: PlanMail, options?: { timeoutMs?: number }) => Promise<boolean>;

const PLAN_NAME = { solo: "Solo", team: "Team", agency: "Agency" } as const;
const PLAN_USD = { solo: 49, team: 129, agency: 299 } as const;
const EXTRA_BRAND_USD = 25;

export function renderPlanMail(mail: PlanMail): { subject: string; text: string; html: string } {
  const name = oneLine(mail.workspaceName) || "Your workspace";
  const plan = mail.facts.plan ? PLAN_NAME[mail.facts.plan] : "";
  const extra = mail.facts.extraBrands ?? 0;
  const where = "Settings, Plan and billing";
  let subject: string;
  let lines: string[];
  const dayOf = (iso?: string) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "");
  const day = dayOf(mail.facts.trialEnd);
  if (mail.kind === "charge_soon") {
    const total = (mail.facts.plan ? PLAN_USD[mail.facts.plan] : 0) + extra * EXTRA_BRAND_USD;
    subject = `Your free trial on Papa. ends on ${day}`;
    lines = [
      `The free trial of ${name} ends on ${day}. On that day your card is charged for the first month of the ${plan} plan${extra > 0 ? ` with ${extra} extra ${extra === 1 ? "brand" : "brands"}` : ""}: US$${total}, plus tax where it applies.`,
      `To keep the plan, do nothing. To pay nothing, cancel before that day in ${where}.`,
    ];
  } else if (mail.kind === "read_only_soon") {
    // The day and no count of days: an email that goes out late is still true.
    const on = dayOf(mail.facts.readOnlyOn);
    subject = `Your Papa. workspace becomes read-only on ${on}`;
    lines = [
      `The payment for ${name} is still open. If it is not paid by ${on}, the workspace becomes read-only: you can see, download and delete, and nothing is lost.`,
      `To pay now or change the card, open ${where}.`,
    ];
  } else if (mail.kind === "trial_started") {
    subject = "Your 30 days free on Papa. have started";
    lines = [
      `${name} is on the ${plan} plan, free for 30 days.`,
      `The first charge is on ${day}: US$${mail.facts.plan ? PLAN_USD[mail.facts.plan] : ""} a month, plus tax where it applies. Cancel before that day in ${where} and you pay nothing.`,
    ];
  } else if (mail.kind === "payment_failed") {
    subject = "Your payment for Papa. did not go through";
    lines = [
      `The payment for ${name} did not go through. Your card will be tried again.`,
      `To pay now or change the card, open ${where}. If it is not paid in 7 days, the workspace becomes read-only: you can see, download and delete, and nothing is lost.`,
    ];
  } else if (mail.kind === "plan_changed") {
    const total = (mail.facts.plan ? PLAN_USD[mail.facts.plan] : 0) + extra * EXTRA_BRAND_USD;
    subject = "Your Papa. plan has changed";
    lines = [
      `${name} is now on the ${plan} plan${extra > 0 ? ` with ${extra} extra ${extra === 1 ? "brand" : "brands"}` : ""}: US$${total} a month, plus tax where it applies.`,
      `You can see or change the plan in ${where}. If you did not ask for this, reply to this email.`,
    ];
  } else if (mail.kind === "plan_canceled") {
    const on = dayOf(mail.facts.endsOn);
    if (on) {
      subject = "Your Papa. plan is set to end";
      lines = [
        `The ${plan} plan for ${name} is set to end on ${on}. It will not renew after that date. Any overdue invoices still need to be paid.`,
        `If your payments are up to date and there is no open dispute, you keep full access until ${on}. You can reactivate before then in ${where}.`,
      ];
    } else {
      subject = "Your Papa. plan has ended";
      lines = [
        `The ${plan} plan for ${name} has ended. It will not renew. Any overdue invoices still need to be paid.`,
        `The workspace is read-only: you can see, download and delete your work. To start again, open ${where}.`,
      ];
    }
  } else {
    subject = "A payment for Papa. is in dispute";
    lines = [
      `Your bank told us that a payment for ${name} is in dispute. Until the dispute closes the workspace is read-only: you can see, download and delete.`,
      "If this was a mistake, reply to this email and we sort it out with you.",
    ];
  }
  const quiet = "Questions? Reply to this email and a person answers.";
  const text = [lines[0], "", lines[1], "", mail.link, "", quiet].join("\n");
  const html = [
    '<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.5;color:#191B19">',
    `<p>${escapeHtml(lines[0]!)}</p>`,
    `<p>${escapeHtml(lines[1]!)}</p>`,
    `<p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#0B0C0B;color:#FBFAF7;text-decoration:none">Open Papa.</a></p>`,
    `<p style="color:#5b5f5b;font-size:14px">${escapeHtml(quiet)}</p>`,
    "</div>",
  ].join("");
  return { subject, text, html };
}

export function createSesPlanMailer(options: { region: string; fromAddress: string; configurationSet: string }): PlanMailer {
  const send = createSesSender(options);
  return async (mail, sendOptions) => send(mail.to, renderPlanMail(mail), "plan_mail_failed", sendOptions?.timeoutMs);
}

export function createSesMfaMailer(options: { region: string; fromAddress: string; configurationSet: string }): MfaMailer {
  const send = createSesSender(options);
  // The reset route reports code and notice failures separately, including failed address lookups.
  return async (mail) => send(mail.to, renderMfaMail(mail), mail.kind.startsWith("owner_reset") ? undefined : "mfa_mail_failed");
}

export function createSesInviteMailer(options: { region: string; fromAddress: string; configurationSet: string }): InviteMailer {
  const send = createSesSender(options);
  return async (mail) => send(mail.to, renderInviteMail(mail), "invite_mail_failed");
}

export function createSesContactMailer(options: { region: string; fromAddress: string; configurationSet: string }): ContactMailer {
  const send = createSesSender(options);
  const topics = {
    "agency-scale": "Agency Scale",
    support: "Support",
    billing: "Billing",
    "privacy-security": "Privacy or Security",
    other: "Something else",
  };
  return async (mail) => {
    const name = oneLine(mail.name, 120) || "Website visitor";
    const topic = topics[mail.topic];
    const subject = `[Papa. Contact - ${topic}] ${name}`;
    const text = [
      `Name: ${name}`,
      `Work email: ${mail.email}`,
      `Topic: ${topic}`,
      ...(mail.website ? [`Website: ${oneLine(mail.website, 200)}`] : []),
      "",
      "Message:",
      mail.message,
    ].join("\n");
    return send(options.fromAddress, { subject, text, replyTo: mail.email }, "contact_mail_failed");
  };
}

function createSesSender(options: { region: string; fromAddress: string; configurationSet: string }) {
  // The row is saved before the mail goes out, so a slow mail service must not hold the answer.
  const client = new SESv2Client({ region: options.region, maxAttempts: 2 });
  return async (
    to: string,
    { subject, text, html, replyTo }: { subject: string; text: string; html?: string; replyTo?: string },
    faultName?: string,
    timeoutMs?: number,
  ) => {
    const boundedTimeout = Math.max(500, Math.min(8000, timeoutMs ?? 8000));
    try {
      await client.send(
        new SendEmailCommand({
          FromEmailAddress: `Papa. <${options.fromAddress}>`,
          ReplyToAddresses: [replyTo ?? options.fromAddress],
          Destination: { ToAddresses: [to] },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: { Data: subject, Charset: "UTF-8" },
              Body: {
                Text: { Data: text, Charset: "UTF-8" },
                ...(html !== undefined ? { Html: { Data: html, Charset: "UTF-8" } } : {}),
              },
            },
          },
        }),
        { abortSignal: AbortSignal.timeout(boundedTimeout) },
      );
      return true;
    } catch (err) {
      // The name of the fault only: the address, the code and the link stay out of the log.
      if (faultName) console.error(faultName, err instanceof Error ? err.name : "unknown");
      return false;
    }
  };
}
