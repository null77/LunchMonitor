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
    $("budgets").replaceChildren(...(data.budgets.length ? data.budgets.map((b) => {
      const bar = el("progress", { max: 100, value: Math.max(0, Math.min(100, b.percent)), className: b.percent >= 100 ? "over" : b.percent >= 80 ? "warn" : "" });
      bar.setAttribute("aria-label", b.name);
      return el("div", { className: "budget" },
        el("div", { className: "row" }, el("strong", {}, b.name), el("span", {}, `${money(b.spent)} of ${money(b.budget)} (${Math.round(b.percent)}%)`)), bar);
    }) : [el("p", {}, "No budgets are set in Lunch Money for this month, so there is nothing to alert on.")]));
  } catch (e) { $("budgets").replaceChildren(el("p", { className: "error" }, e.message)); }
}

function showPolicies() {
  $("policies").replaceChildren(...settings.policies.map((p) => {
    const change = (f) => (event) => { f(event.target); setDirty(true); };
    const redraw = (f) => () => { f(); setDirty(true); showPolicies(); };
    const box = el("div", { className: "policy" },
      el("label", { className: "tick" }, el("input", { type: "checkbox", checked: p.enabled, onchange: change((t) => { p.enabled = t.checked; }) }), "On"),
      el("label", {}, "Name ", el("input", { type: "text", value: p.name, maxLength: 80, oninput: change((t) => { p.name = t.value; }) })));

    const select = (value, options, f) => {
      const node = el("select", { onchange: f }, ...options.map(([v, text]) => el("option", { value: v }, text)));
      node.value = value;
      return node;
    };
    box.append(el("label", {}, "Watch ", select(p.scope.type, [["global", "every budget"], ["category", "only these categories"]], (e) => {
      p.scope = e.target.value === "global" ? { type: "global" } : { type: "category", categoryIds: [] };
      setDirty(true); showPolicies();
    })));
    if (p.scope.type === "category") {
      const known = new Set(categories.map((c) => c.id));
      const rows = [...categories, ...p.scope.categoryIds.filter((id) => !known.has(id)).map((id) => ({ id, name: `Category ${id}` }))];
      box.append(el("div", { className: "categories" }, ...rows.map((c) => el("label", { className: "tick" },
        el("input", { type: "checkbox", checked: p.scope.categoryIds.includes(c.id), onchange: change((t) => {
          p.scope.categoryIds = t.checked ? [...p.scope.categoryIds, c.id] : p.scope.categoryIds.filter((id) => id !== c.id);
        }) }), c.group ? `${c.group} / ${c.name}` : c.name))));
    }
    p.thresholds.forEach((t, i) => {
      const value = el("input", { type: "number", min: "0.01", step: "any", value: t.value, required: true, oninput: change((n) => { t.value = n.valueAsNumber; }) });
      value.setAttribute("aria-label", "Alert at");
      box.append(el("div", { className: "row" }, "Alert at", value,
        select(t.type, [["percentage", "% of the budget"], ["absolute", "spent"]], (e) => { t.type = e.target.value; setDirty(true); }),
        el("button", { type: "button", disabled: p.thresholds.length === 1, onclick: redraw(() => p.thresholds.splice(i, 1)) }, "Remove level")));
    });
    box.append(el("label", {}, "Repeat ", select(p.cooldown.type,
      [["once_per_threshold", "once per level each month"], ["once_per_day", "once a day"], ["every_check", "at every check"]],
      (e) => { p.cooldown.type = e.target.value; setDirty(true); })));
    box.append(el("div", { className: "row" },
      el("button", { type: "button", onclick: redraw(() => p.thresholds.push({ type: "percentage", operator: "gte", value: 90 })) }, "Add a level"),
      el("button", { type: "button", onclick: redraw(() => settings.policies.splice(settings.policies.indexOf(p), 1)) }, "Remove alert")));
    return box;
  }));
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
  showPolicies();
}

/** Run an action with its button disabled, and show what happened. */
async function act(button, work) {
  button.disabled = true;
  try { notice(await work()); } catch (e) { notice(e.message, true); }
  button.disabled = false;
  try { showStatus(await api("GET", "/api/settings")); } catch { /* the notice already says what went wrong */ }
}
const names = (pending) => pending.map((p) => `${p.category} (${Math.round(p.percent)}%)`).join(", ");
const savedFirst = () => { if (dirty) throw new Error("Save your changes first."); };

$("settings").addEventListener("input", () => setDirty(true));
$("settings").addEventListener("submit", (event) => {
  event.preventDefault();
  act(event.submitter, async () => {
    Object.assign(settings, {
      ntfy: { enabled: $("ntfy-on").checked, topic: $("topic").value.trim() },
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
$("add-policy").addEventListener("click", () => {
  settings.policies.push({ id: crypto.randomUUID(), name: "New alert", enabled: true, scope: { type: "global" }, thresholds: [{ type: "percentage", operator: "gte", value: 80 }], cooldown: { type: "once_per_threshold" } });
  setDirty(true); showPolicies();
});
$("random-topic").addEventListener("click", () => {
  const ending = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  $("topic").value = `lunchmonitor-${ending}`; setDirty(true);
  notice("Subscribe to this topic in the ntfy app, then save.");
});
$("test").addEventListener("click", (e) => act(e.target, async () => { savedFirst(); await api("POST", "/api/test"); return "Test push sent."; }));
$("preview").addEventListener("click", (e) => act(e.target, async () => {
  savedFirst();
  const r = await api("POST", "/api/preview");
  return r.pending.length ? `Would alert: ${names(r.pending)}.` : "Nothing new to alert on.";
}));
$("check").addEventListener("click", (e) => act(e.target, async () => {
  savedFirst();
  const r = await api("POST", "/api/check");
  if (r.failed) throw new Error(`${r.failed} alert(s) could not be sent, ${r.sent} sent. The rest will be tried again.`);
  if (r.pending.length) return `Quiet hours: holding ${names(r.pending)}.`;
  return r.sent ? `${r.sent} alert(s) sent.` : "Nothing new to alert on.";
}));
window.addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });

(async () => {
  try {
    const data = await api("GET", "/api/settings");
    settings = data.settings;
    showStatus(data); showSettings();
    await showBudgets();
    if (!dirty) showPolicies(); // now with category names
  } catch (e) { notice(e.message, true); }
})();
