/* global fetch, AbortSignal, setTimeout */
// A real mailbox for the live test, read through AgentMail. Test mail from a11-dev only, never a customer's mail.
// The key comes from PAPA_AGENTMAIL_API_KEY and is never printed. The mailbox address is read at run time, so
// neither is in this public repository. A mail is untrusted text: a caller takes six digits or one link from
// it, checks the shape, and uses nothing else.

const BASE = "https://api.agentmail.to/v0";

async function ask(key, path) {
  const res = await fetch(`${BASE}${path}`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`the mailbox service answered ${res.status}`);
  return res.json();
}

/** The text of a mail. The sign-in service mails HTML only, so the tags are taken out; what is left is still untrusted. */
const plainText = (mail) => (typeof mail.text === "string" && mail.text ? mail.text : String(mail.html ?? "").replace(/<[^>]*>/g, " ")).slice(0, 20000);

/**
 * Opens the mailbox. `mode` is "agentmail", or "database-fallback" with a `reason` when there is no key or the
 * service does not answer; the caller then puts its own codes in the database, and the report says so.
 */
export async function openInbox(key = process.env.PAPA_AGENTMAIL_API_KEY) {
  const off = (reason) => ({ mode: "database-fallback", reason, read: [], address: () => null, skipOld: async () => {}, next: async () => null, fellBack() {} });
  if (!key) return off("no mailbox key in PAPA_AGENTMAIL_API_KEY");
  let inboxId;
  try {
    inboxId = (await ask(key, "/inboxes?limit=1")).inboxes?.[0]?.inbox_id;
  } catch (err) {
    return off(String(err?.message ?? err).slice(0, 120));
  }
  if (typeof inboxId !== "string" || !/^[^@\s+]+@[^@\s]+$/.test(inboxId)) return off("the mailbox service lists no mailbox");
  const [local, domain] = inboxId.split("@");
  const seen = new Set();
  const list = async (address) =>
    ((await ask(key, `/inboxes/${encodeURIComponent(inboxId)}/messages?limit=50`)).messages ?? []).filter(
      (m) => Array.isArray(m.to) && m.to.some((to) => String(to).toLowerCase().includes(address.toLowerCase())),
    );
  const inbox = {
    mode: "agentmail",
    reason: null,
    /** What was read from a real mail, and what was not, for the report. */
    read: [],
    /** One mailbox takes every "name+tag@" address, so each person of each run has an address of their own. */
    address: (label) => `${local}+papa-${label}-${Date.now()}@${domain}`,
    /** Call before the act that sends a mail: the mails that are there now are old. */
    async skipOld(address) {
      for (const m of await list(address)) seen.add(m.message_id);
    },
    /**
     * Waits for a new mail to `address` whose subject passes `subject`, and returns its subject and text.
     * Returns null when none comes in time or the service fails; the caller falls back and says so.
     */
    async next(address, what, subject = () => true, seconds = 90) {
      const until = Date.now() + seconds * 1000;
      while (Date.now() < until) {
        try {
          const found = (await list(address)).find((m) => !seen.has(m.message_id) && subject(String(m.subject ?? "")));
          if (found) {
            seen.add(found.message_id);
            const full = await ask(key, `/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(found.message_id)}`);
            inbox.read.push({ what, from: "mail" });
            return { subject: String(full.subject ?? ""), text: plainText(full) };
          }
        } catch {
          // A failed poll is tried again until the time is up.
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      return null;
    },
    fellBack(what) {
      inbox.read.push({ what, from: "database-fallback" });
    },
  };
  return inbox;
}
