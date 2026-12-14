(() => {
  const form = document.getElementById("guestbookForm");
  if (!form) return;

  const key = "guestbook.pending.v1";
  const details = form.closest("details");
  const template = document.getElementById("guestbook-row");
  // An empty guestbook has no published row to use as a template.
  const sign = document.querySelector(".guestbook-sign");
  const anchor = template || details || sign?.closest(".guestbook-header, header, p") || sign;

  // Store only read-only receipts for this tab. Storage can be disabled.
  let receipts = [];
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "[]");
    if (Array.isArray(saved)) receipts = saved.slice(0, 20);
  } catch {}

  function remember(ids) {
    receipts = ids.slice(0, 20);
    try {
      if (receipts.length) sessionStorage.setItem(key, JSON.stringify(receipts));
      else sessionStorage.removeItem(key);
    } catch {}
  }

  function preview({ name, message, submitted }) {
    const date = submitted ? new Date(submitted) : new Date();
    const format = (month, day) => date.toLocaleDateString("en-US", {
      year: "numeric", month, day, timeZone: "UTC"
    });
    const fields = {
      name, message, initials: name.slice(0, 2).toUpperCase(),
      date: format("long", "numeric"), short: format("short", "2-digit"),
      numeric: format("2-digit", "2-digit"), year: String(date.getUTCFullYear())
    };
    const item = template?.content.firstElementChild.cloneNode(true) || document.createElement("article");
    if (!template) {
      item.className = "guestbook-entry";
      item.innerHTML = '<time><slot name="date"></slot></time><p><slot name="message"></slot></p><strong><slot name="name"></slot></strong>';
    }
    item.classList.add("guestbook-preview");
    const label = document.createElement("span");
    label.className = "guestbook-status";
    label.textContent = "Pending review";
    for (const field of item.querySelectorAll("slot")) {
      const text = document.createTextNode(fields[field.name]);
      if (["date", "short", "numeric", "year"].includes(field.name)) {
        field.replaceWith(text, " ", label);
      } else {
        field.replaceWith(text);
      }
    }
    return item;
  }

  let checking = false;
  async function refresh() {
    if (!receipts.length || checking || document.hidden) return;
    const requested = receipts;
    checking = true;
    try {
      const response = await fetch("/api/guestbook/pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipts: requested })
      });
      if (!response.ok) return;
      const entries = await response.json();
      // A newer submission can arrive while this request is in progress.
      if (requested !== receipts) return;
      const reviewed = entries.length < receipts.length;
      remember(entries.map(entry => entry.receipt));
      const current = document.querySelectorAll(".guestbook-preview");
      if (!reviewed && current.length === entries.length) return;
      current.forEach(item => item.remove());
      anchor.after(...entries.map(preview));
      // Refresh the published list after a decision without losing a draft.
      if (reviewed && !form.elements.name.value && !form.elements.message.value &&
          !details?.open && !document.querySelector("#guestbookModal:not(.hidden)")) {
        location.reload();
      }
    } catch {
      // Keep the receipts and retry when the connection returns.
    } finally {
      checking = false;
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const entry = Object.fromEntries(new FormData(form));
      const response = await fetch("/api/guestbook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry)
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (result.receipt) remember([result.receipt, ...receipts]);
      form.reset();
      if (details) details.open = false;
      else hideGuestbookModal();
      const item = preview({ name: entry.name.trim(), message: entry.message.trim() });
      anchor.after(item);
      item.setAttribute("role", "status");
      item.scrollIntoView({ block: "nearest" });
    } catch (error) {
      alert(error.message || "Please try again later.");
    } finally {
      button.disabled = false;
    }
  });

  window.addEventListener("pageshow", refresh);
  document.addEventListener("visibilitychange", refresh);
  window.setInterval(refresh, 60000);
})();
