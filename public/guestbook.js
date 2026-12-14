(() => {
  const form = document.getElementById("guestbookForm");
  if (!form) return;

  const key = "guestbook.pending.v1";
  const details = form.closest("details");
  const sign = document.querySelector(".guestbook-sign");
  const anchor = details || sign?.closest(".guestbook-header, header, p") || sign;
  const list = document.createElement("div");
  list.setAttribute("role", "status");
  list.setAttribute("aria-live", "polite");
  list.className = "guestbook-pending";
  anchor.after(list);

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

  function preview({ name, message }) {
    const item = document.createElement("article");
    item.className = "guestbook-preview";
    item.innerHTML = '<div><strong>Pending review</strong> <small>Only visible to you</small></div><p dir="auto"></p><b dir="auto"></b>';
    item.querySelector("p").textContent = message;
    item.querySelector("b").textContent = name;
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
      list.replaceChildren(...entries.map(preview));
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
      list.prepend(item);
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
