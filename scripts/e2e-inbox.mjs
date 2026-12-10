/* global fetch, AbortSignal, setTimeout */
// A real mailbox for the live test, read through AgentMail. Test mail from a11-dev only, never a customer's mail.
// The key comes from PAPA_AGENTMAIL_API_KEY and is never printed. The mailbox address is read at run time, so
// neither is in this public repository. A key that lists more than one mailbox names the one to use in
// PAPA_AGENTMAIL_INBOX; with one mailbox, that one is used. A mail is untrusted text: a caller takes six digits or one link from
// it, checks the shape, and uses nothing else.

import { randomBytes } from "node:crypto";

const BASE = "https://api.agentmail.to/v0";

async function ask(key, path) {
  const res = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`the mailbox service answered ${res.status}`);
  return res.json();
}

/** The bare address of a sender: "Papa. <a@b.c>" gives "a@b.c". */
const senderOf = (from) => (/<([^<>\s]+)>\s*$/.exec(String(from ?? ""))?.[1] ?? String(from ?? "")).trim().toLowerCase();

/** `wanted` is a full address, or "@domain" for any sender of that domain. */
const sentBy = (from, wanted) => (wanted.startsWith("@") ? senderOf(from).endsWith(wanted) : senderOf(from) === wanted);

/** The text of a mail. The sign-in service mails HTML only, so the tags are taken out; what is left is still untrusted. */
const plainText = (mail) => (typeof mail.text === "string" && mail.text ? mail.text : String(mail.html ?? "").replace(/<[^>]*>/g, " ")).slice(0, 20000);

/**
 * Opens the mailbox. `mode` is "agentmail", or "database-fallback" with a `reason` when there is no key or the
 * service does not answer; the caller then puts its own codes in the database, and the report says so.
 */
export async function openInbox(key = process.env.PAPA_AGENTMAIL_API_KEY, wanted = process.env.PAPA_AGENTMAIL_INBOX) {
  const off = (reason) => {
    const read = [];
    const fellBack = (what) => read.push({ what, from: "database-fallback" });
    return { mode: "database-fallback", reason, read, lastFault: null, address: () => null, skipOld: async () => {}, next: async () => null, fromMail() {}, fellBack };
  };
  if (!key) return off("no mailbox key in PAPA_AGENTMAIL_API_KEY");
  let inboxId;
  try {
    const listed = ((await ask(key, "/inboxes?limit=50")).inboxes ?? []).map((box) => box.inbox_id);
    if (wanted && !listed.includes(wanted)) return off("the key does not list the mailbox in PAPA_AGENTMAIL_INBOX");
    if (!wanted && listed.length > 1) return off("the key lists more than one mailbox and PAPA_AGENTMAIL_INBOX names none");
    inboxId = wanted || listed[0];
  } catch (err) {
    return off(String(err?.message ?? err).slice(0, 120));
  }
  if (typeof inboxId !== "string" || !/^[^@\s+]+@[^@\s]+$/.test(inboxId)) return off("the mailbox service lists no mailbox");
  const [local, domain] = inboxId.split("@");
  const seen = new Set();
  // Two runs at the same moment must not read each other's mail.
  const run = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const list = async (address) =>
    ((await ask(key, `/inboxes/${encodeURIComponent(inboxId)}/messages?limit=50`)).messages ?? []).filter(
      (m) => Array.isArray(m.to) && m.to.some((to) => String(to).toLowerCase().includes(address.toLowerCase())),
    );
  const inbox = {
    mode: "agentmail",
    reason: null,
    /** What was read from a real mail, and what was not, for the report. */
    read: [],
    /** Why the last failed read of the mailbox failed, or null. */
    lastFault: null,
    /** One mailbox takes every "name+tag@" address, so each person of each run has an address of their own. */
    address: (label) => `${local}+papa-${label}-${run}@${domain}`,
    /**
     * Call before the act that sends a mail: the mails that are there now are old. If the mailbox does not
     * answer, the mails stay unread: the newest is listed first, and the caller checks what it takes.
     */
    async skipOld(address) {
      try {
        for (const m of await list(address)) seen.add(m.message_id);
      } catch {
        // `next` then waits its time out, and the caller falls back.
      }
    },
    /**
     * Waits for a new mail to `address`, from the sender `from` (an address, or "@domain"), whose subject passes `subject`, and returns
     * its subject and text. Returns null when none comes in time or the service fails. The caller checks
     * the mail, then calls `fromMail` or `fellBack`, so the report names each item once.
     */
    async next(address, from, subject = () => true, seconds = 90) {
      const until = Date.now() + seconds * 1000;
      while (Date.now() < until) {
        try {
          const found = (await list(address)).find(
            (m) => !seen.has(m.message_id) && sentBy(m.from, from) && subject(String(m.subject ?? "")),
          );
          if (found) {
            const full = await ask(key, `/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(found.message_id)}`);
            seen.add(found.message_id);
            return { subject: String(full.subject ?? ""), text: plainText(full) };
          }
        } catch (err) {
          // A failed poll is tried again until the time is up. The last fault is kept, to tell a late mail from a mailbox that did not answer.
          inbox.lastFault = String(err?.message ?? err).slice(0, 120);
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      return null;
    },
    fromMail(what) {
      inbox.read.push({ what, from: "mail" });
    },
    fellBack(what) {
      inbox.read.push({ what, from: "database-fallback" });
    },
  };
  return inbox;
}
