"use strict";
const $ = (id) => document.getElementById(id);
let settings, categories = [], dirty = false;

/** Build an element. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function notice(text, bad = false) {
  $("notice").textContent = text;
  $("notice").className = bad ? "error" : "";
  $("notice").hidden = false;
}

async function api(method, path, body) {
  const response = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body && JSON.stringify(body) });
  if (response.status === 401) { location.assign("/login"); return new Promise(() => {}); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "The server did not answer properly.");
  return data;
}

function setDirty(on) { dirty = on; $("unsaved").hidden = !on; }
const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const money = (n) => new Intl.NumberFormat([], { style: "currency", currency: settings.currency }).format(n);

async function showBudgets() {
  try {
    const data = await api("GET", "/api/overview");
    categories = data.categories;
    $("month").textContent = `${Math.round(data.monthPercent)}% through the month`;
    $("budgets").replaceChildren(...(data.budgets.length ? data.budgets.map((b) => {
      const bar = el("progress", { max: 100, value: Math.max(0, Math.min(100, b.percent)), className: { "🔴": "over", "🟡": "warn" }[b.icon] ?? "" });
      bar.setAttribute("aria-label", b.name);
      return el("div", { className: "budget" },
        el("div", { className: "row" }, el("strong", {}, b.name), el("span", {}, `${money(b.spent)} of ${money(b.budget)} (${Math.round(b.percent)}%)`)), bar,
        el("span", { className: "muted" }, `${b.icon} ${b.status[0].toUpperCase()}${b.status.slice(1)}${b.watched ? "" : " (no alerts)"}`));
    }) : [el("p", {}, "No budgets are set in Lunch Money for this month, so there is nothing to alert on.")]));
  } catch (e) { $("budgets").replaceChildren(el("p", { className: "error" }, e.message)); }
}

function showWatched() {
  const { watched } = settings;
  $("watch").value = watched ? "some" : "all";
  $("categories").hidden = !watched;
  if (!watched) return;
  const known = new Set(categories.map((c) => c.id));
  const rows = [...categories, ...watched.filter((id) => !known.has(id)).map((id) => ({ id, name: `Category ${id}` }))];
  $("categories").replaceChildren(...rows.map((c) => el("label", { className: "tick" },
    el("input", { type: "checkbox", checked: watched.includes(c.id), onchange: (e) => {
      settings.watched = e.target.checked ? [...settings.watched, c.id] : settings.watched.filter((id) => id !== c.id);
    } }), c.group ? `${c.group} / ${c.name}` : c.name)));
}

function showStatus(data) {
  $("last-check").textContent = data.lastCheck ? `Last check: ${when(data.lastCheck)}` : "No check has run yet.";
  $("version").textContent = `Version ${data.version.slice(0, 12)}`;
  $("history").replaceChildren(...(data.history.length ? data.history.slice(0, 20).map((h) =>
    el("li", { className: h.kind === "error" ? "error" : "" }, `${when(h.at)}: ${h.text}`)) : [el("li", { className: "muted" }, "Nothing yet.")]));
}

function showSettings() {
  $("ntfy-on").checked = settings.ntfy.enabled;
  $("topic").value = settings.ntfy.topic;
  const interval = String(settings.checkIntervalMinutes);
  if (![...$("interval").options].some((o) => o.value === interval)) $("interval").append(el("option", { value: interval }, `${interval} minutes`));
  $("interval").value = interval;
  $("quiet-on").checked = !!settings.quietHours;
  $("quiet-start").value = settings.quietHours?.start ?? "22:00";
  $("quiet-end").value = settings.quietHours?.end ?? "08:00";
  $("timezone").value = settings.timezone;
  $("currency").value = settings.currency;
  $("over").value = settings.margins.overspending;
  $("far").value = settings.margins.farOverspending;
  showWatched();
}

/** Run an action with its button disabled, and show what happened. */
async function act(button, work) {
  button.disabled = true;
  try { notice(await work()); } catch (e) { notice(e.message, true); }
  button.disabled = false;
  try { showStatus(await api("GET", "/api/settings")); } catch { /* the notice already says what went wrong */ }
}
const savedFirst = () => { if (dirty) throw new Error("Save your changes first."); };

$("settings").addEventListener("input", () => setDirty(true));
$("settings").addEventListener("submit", (event) => {
  event.preventDefault();
  act(event.submitter, async () => {
    Object.assign(settings, {
      ntfy: { enabled: $("ntfy-on").checked, topic: $("topic").value.trim() },
      margins: { overspending: $("over").valueAsNumber, farOverspending: $("far").valueAsNumber },
      checkIntervalMinutes: Number($("interval").value),
      timezone: $("timezone").value.trim(),
      currency: $("currency").value.trim().toUpperCase(),
      quietHours: $("quiet-on").checked ? { start: $("quiet-start").value, end: $("quiet-end").value } : null,
    });
    await api("PUT", "/api/settings", settings);
    setDirty(false);
    showBudgets();
    return "Saved.";
  });
});
$("watch").addEventListener("change", (e) => { settings.watched = e.target.value === "all" ? null : []; showWatched(); });
$("random-topic").addEventListener("click", () => {
  const ending = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  $("topic").value = `lunchmonitor-${ending}`; setDirty(true);
  notice("Subscribe to this topic in the ntfy app, then save.");
});
$("test").addEventListener("click", (e) => act(e.target, async () => { savedFirst(); await api("POST", "/api/test"); return "Test push sent."; }));
$("preview").addEventListener("click", (e) => act(e.target, async () => {
  savedFirst();
  const r = await api("POST", "/api/preview");
  return r.pending.length ? `Would send: ${r.pending.join(", ")}` : "Nothing new to send.";
}));
$("check").addEventListener("click", (e) => act(e.target, async () => {
  savedFirst();
  const r = await api("POST", "/api/check");
  if (r.failed) throw new Error(`${r.failed} alert(s) could not be sent, ${r.sent} sent. The rest will be tried again.`);
  if (r.pending.length) return `Quiet hours: holding ${r.pending.join(", ")}`;
  return r.sent ? `${r.sent} alert(s) sent.` : "Nothing new to send.";
}));
window.addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });

(async () => {
  try {
    const data = await api("GET", "/api/settings");
    settings = data.settings;
    showStatus(data); showSettings();
    await showBudgets();
    if (!dirty) showWatched(); // now with category names
  } catch (e) { notice(e.message, true); }
})();
