import { Hono } from "hono";
import { createHash, randomBytes } from "node:crypto";
import type { D1Database } from "@cloudflare/workers-types";

export interface GuestbookBindings {
  GUESTBOOK_DB: D1Database;
  GUESTBOOK_MAIL_KEY: string;
}

const review = new Hono<{ Bindings: GuestbookBindings }>();

export function looksLikeSpam(name: string, message: string): boolean {
  return /https?:\/\/|www\.|<\s*a\b|\.(com|org|net|ru|xyz|top|info)\b/i.test(`${name} ${message}`);
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

async function notify(key: string, token: string) {
  // The fragment stays out of HTTP access logs. Keep visitor text out of mail.
  const url = "https://ryan-prendergast.com/guestbook/review#" + token;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
      "Idempotency-Key": digest(token),
    },
    body: JSON.stringify({
      from: "Guestbook <noreply@mail.withmethod.ai>",
      to: "rprendergast1121@gmail.com",
      subject: "Review a new guestbook entry on ryan-prendergast.com",
      text: `A guestbook entry needs your approval.\n\nReview it here\n${url}\n\nAnyone with this link can publish or reject the entry. Keep it private.`,
      html: `<p>A guestbook entry needs your approval.</p>
        <p><a href="${url}" style="display:inline-block;background:#173f34;color:white;padding:14px 20px;border-radius:6px">Review entry</a></p>
        <p>Anyone with this link can publish or reject the entry. Keep it private.</p>`,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Email service returned " + response.status);
}

review.post("/api/guestbook", async (c) => {
  const body = await c.req.json().catch(() => null);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!name || !message || name.length > 50 || message.length > 500) {
    return c.json({ error: "Enter a name of up to 50 characters and a message of up to 500 characters." }, 400);
  }
  if (looksLikeSpam(name, message)) {
    return c.json({ error: "Links are not allowed in guestbook entries." }, 400);
  }

  const db = c.env.GUESTBOOK_DB;
  const token = randomBytes(32).toString("hex");
  const hash = digest(token);
  // Limit email bursts and coalesce identical pending submissions.
  const saved = await db.prepare(`
    INSERT INTO guestbook_pending (token_hash, name, message)
    SELECT ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM guestbook_pending WHERE name = ? AND message = ?)
      AND (SELECT COUNT(*) FROM guestbook_pending WHERE created_at > datetime('now', '-1 hour')) < 10
  `).bind(hash, name, message, name, message).run();
  if (!saved.meta.changes) {
    return c.json({ error: "This entry is already waiting for review or the guestbook is busy. Please try again later." }, 429);
  }

  try {
    await notify(c.env.GUESTBOOK_MAIL_KEY, token);
  } catch {
    // Allow a retry instead of silently accepting an entry no one can review.
    await db.prepare("DELETE FROM guestbook_pending WHERE token_hash = ?").bind(hash).run();
    console.error("Guestbook review email failed");
    return c.json({ error: "Could not send your entry for review. Please try again later." }, 503);
  }
  // The one-way digest is a read-only receipt. Review requires the original
  // random token, which is only sent to the owner's inbox.
  c.header("Cache-Control", "private, no-store");
  return c.json({ success: true, status: "pending", receipt: hash }, 202);
});

// Keep receipts out of URLs and public guestbook responses.
review.post("/api/guestbook/pending", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const body = await c.req.json().catch(() => null);
  const receipts: unknown = body?.receipts;
  if (!Array.isArray(receipts) || !receipts.length || receipts.length > 20 ||
      !receipts.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))) {
    return c.json({ error: "Invalid guestbook receipts." }, 400);
  }
  const placeholders = receipts.map(() => "?").join(", ");
  const { results } = await c.env.GUESTBOOK_DB.prepare(`
    SELECT token_hash AS receipt, name, message,
           strftime('%Y-%m-%dT%H:%M:%SZ', created_at) AS submitted
    FROM guestbook_pending
    WHERE token_hash IN (${placeholders}) ORDER BY created_at DESC, rowid DESC
  `).bind(...receipts).all();
  return c.json(results);
});

review.use("/guestbook/review", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Robots-Tag", "noindex, nofollow");
  c.header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  await next();
});

review.post("/guestbook/review", async (c) => {
  const body = await c.req.json().catch(() => null);
  const { token, action } = body ?? {};
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
      !["preview", "publish", "reject"].includes(action)) {
    return c.json({ error: "Invalid review request." }, 400);
  }
  const db = c.env.GUESTBOOK_DB;
  const hash = digest(token);
  const gone = () => c.json({ error: "This link is invalid or the entry has already been reviewed." }, 410);
  if (action === "preview") {
    const entry = await db.prepare("SELECT name, message FROM guestbook_pending WHERE token_hash = ?")
      .bind(hash).first();
    return entry ? c.json(entry) : gone();
  }

  const remove = db.prepare("DELETE FROM guestbook_pending WHERE token_hash = ?").bind(hash);
  if (action === "reject") {
    return (await remove.run()).meta.changes ? c.json({ status: "rejected" }) : gone();
  }

  // D1 runs a batch in one transaction. A retry cannot publish a second copy.
  const [published] = await db.batch([
    db.prepare(`INSERT INTO guestbook_entries (name, message, created_at)
                SELECT name, message, created_at FROM guestbook_pending WHERE token_hash = ?`).bind(hash),
    remove,
  ]);
  return published.meta.changes ? c.json({ status: "published" }) : gone();
});

review.get("/guestbook/review", (c) => c.html(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Review guestbook entry</title>
<style>
  body { max-width: 32rem; margin: 10vh auto; padding: 0 1.5rem; font: 17px/1.5 system-ui; color: #172d26; background: #faf9f5 }
  header { font-size: .9rem; color: #52635c }
  h1 { font: 2rem Georgia, serif; overflow-wrap: anywhere }
  article { border-block: 1px solid #ccd5ca; padding: 1.5rem 0; margin: 1.5rem 0; white-space: pre-wrap; overflow-wrap: anywhere }
  button { font: inherit; border: 1px solid; border-radius: .4rem; padding: .7rem 1.4rem; background: #174737; color: white; cursor: pointer }
  #reject { background: transparent; color: #8e3030; margin-left: .5rem }
  button:disabled { opacity: .5 }
</style>
<main>
  <header>ryan-prendergast.com / Guestbook</header>
  <p role="status" id="status">Loading entry…</p>
  <section hidden>
    <h1 dir="auto"></h1>
    <article dir="auto"></article>
    <button id="publish">Publish</button><button id="reject">Reject</button>
  </section>
  <noscript>Enable JavaScript to review this entry.</noscript>
</main>
<script>
  const token = location.hash.slice(1);
  const notice = document.querySelector('#status');
  const entry = document.querySelector('section');
  const buttons = document.querySelectorAll('button');
  async function review(action) {
    buttons.forEach(button => button.disabled = true);
    try {
      const response = await fetch('/guestbook/review', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({token, action})
      });
      const data = await response.json();
      if (!response.ok) {
        entry.hidden = true;
        notice.textContent = data.error;
      } else if (action === 'preview') {
        document.querySelector('h1').textContent = data.name;
        document.querySelector('article').textContent = data.message;
        notice.textContent = 'This entry is private. Publish it or reject it.';
        entry.hidden = false;
      } else {
        entry.hidden = true;
        history.replaceState(null, '', location.pathname);
        notice.textContent = action === 'publish' ? 'Published in the guestbook.' : 'Rejected. The entry was deleted.';
      }
    } catch {
      notice.textContent = 'Could not confirm the result. Open the email link again to check.';
    } finally {
      buttons.forEach(button => button.disabled = false);
    }
  }
  buttons.forEach(button => button.onclick = () => review(button.id));
  review('preview');
</script>
</html>`));

export default review;
