// The Log tab: everything the radio heard, newest first. All text goes in as text, never as HTML.
import { $, el, getJson } from "./dom.js";
import { link, logDetails, logLine, pageNumbers, PAGE_SIZES } from "./view.js";

let turn = 0; // so that a slow answer to an earlier search is not shown
let marked = null; // the entry a message's Details link asked for

function row(entry, open) {
  const time = new Date(entry.ts);
  const { text, signal, tag } = logLine(entry);
  const fields = [["Heard by", entry.node], ...logDetails(entry)].flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, value)]);
  return el("details", { class: `entry ${entry.kind}`, "data-id": entry.id, open: open ? "" : undefined },
    el("summary", {},
      el("time", { datetime: time.toISOString(), title: time.toLocaleString() },
        time.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })),
      el("span", { class: "tag" }, tag), el("span", { class: "text" }, text), el("span", { class: "signal" }, signal)),
    el("dl", { class: "device" }, ...fields));
}

function pager(state, { page, pages, total }) {
  const to = (n, text, label) => el("a", { href: link(state, { page: n }), "aria-label": label, "aria-current": text === String(page) ? "page" : undefined }, text);
  const numbers = pageNumbers(page, pages).map((n) => (n === null ? el("span", {}, "…") : to(n, String(n), `Page ${n}`)));
  const sizes = PAGE_SIZES.map((size) => el("a", { href: link(state, { size, page: 1 }), "aria-label": `${size} per page`, "aria-current": size === state.size ? "true" : undefined }, String(size)));
  return [
    el("nav", { "aria-label": "Log pages" },
      page > 1 ? to(page - 1, "‹ Newer", "Newer entries") : null, ...(pages > 1 ? numbers : []),
      page < pages ? to(page + 1, "Older ›", "Older entries") : null),
    el("nav", { "aria-label": "Entries per page" }, el("span", {}, `${total.toLocaleString()} ${total === 1 ? "entry" : "entries"} · per page`), ...sizes),
  ];
}

export async function loadLog(state) {
  const mine = ++turn;
  const entry = new URLSearchParams(location.search).get("entry");
  if (entry) marked = entry;
  const query = { ...(entry ? { entry } : {}), limit: state.size, page: state.page, ...(state.q ? { q: state.q } : {}), ...(state.show ? { show: state.show } : {}) };
  const data = await getJson(`api/v1/log?${new URLSearchParams(query)}`);
  if (mine !== turn) return;
  const rows = [...$("log").children];
  const same = rows.length === data.entries.length && rows.every((r, i) => r.dataset.id === data.entries[i].id);
  if (!same) {
    const open = new Set(rows.filter((r) => r.open).map((r) => r.dataset.id)); // these stay open
    $("log").replaceChildren(...data.entries.map((e) => row(e, open.has(e.id) || e.id === entry)));
  }
  for (const r of $("log").children) r.classList.toggle("found", r.dataset.id === marked);
  const found = entry && [...$("log").children].find((r) => r.dataset.id === entry);
  found?.scrollIntoView({ block: "center" });
  // From here on it is an ordinary page of the log: an older one keeps still, and nothing scrolls again.
  if (entry) history.replaceState(null, "", link(state, { page: data.page }));
  $("pager").replaceChildren(...(data.total ? pager(state, data) : []));
  $("message").textContent = entry && !found ? "That message was not found in the log." : data.total ? "" : state.q || state.show ? "Nothing in the log matches." : "Nothing heard yet.";
}
