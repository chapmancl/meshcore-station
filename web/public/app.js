// The tabs, and which of them is shown and refreshed. Everything from the API goes in as text, never as HTML.
import { $, el } from "./dom.js";
import { loadLog } from "./log.js";
import { loadMessages } from "./messages.js";
import { loadRadio } from "./radio.js";
import { loadRepeaters } from "./repeaters.js";
import { link, readState } from "./view.js";

const SHOW = [["", "Everything"], ["messages", "Messages"], ["adverts", "Adverts"], ["other", "Other packets"]];
const TABS = {
  messages: { title: "Messages", load: loadMessages, search: "Find a person, room or channel", refresh: 5000 },
  radio: { title: "Radio", load: loadRadio, refresh: 5000 },
  repeaters: { title: "Repeaters", load: loadRepeaters, refresh: 5000 },
  log: { title: "Log", load: loadLog, search: "Search the log", refresh: 10000 },
};

const chip = (text, href, current) => el("a", { href, "aria-current": current ? "true" : undefined }, text);

/** What the tabs share: the tabs themselves, the chips on the right and which section is visible. */
function frame(state) {
  const { title, search } = TABS[state.tab];
  document.title = title;
  $("title").textContent = title;
  $("tabs").replaceChildren(
    ...Object.entries(TABS).map(([tab, { title: text }]) =>
      chip(text, link(state, { tab, show: "", q: "", page: 1, talk: null, ...(tab === "log" ? { radio: null } : { size: 0 }) }), tab === state.tab)));
  $("windows").replaceChildren(...(state.tab === "log" ? SHOW.map(([show, text]) => chip(text, link(state, { show, page: 1 }), state.show === show)) : []));
  const home = state.tab === "messages" ? $("talk-find") : null;
  if (home && $("search").parentNode !== home) home.append($("search"));
  else if (!home && $("search").parentNode !== document.body) $("message").before($("search"));
  document.body.classList.toggle("chat", state.tab === "messages");
  $("search").hidden = !search;
  $("search").placeholder = search ?? "";
  $("search").setAttribute("aria-label", search ?? "Search");
  $("log").hidden = $("pager").hidden = state.tab !== "log";
  // The other sections show themselves once they have something to show.
  for (const tab of ["messages", "radio", "repeaters"]) if (tab !== state.tab) $(tab).hidden = true;
}

export async function load() {
  const state = readState(location.search);
  frame(state);
  try {
    await TABS[state.tab].load(state);
  } catch (error) {
    // Leave what was shown last, and say that it is old.
    $("message").textContent = error.silent
      ? "The MeshCore server is not answering. Trying again soon. What is shown may be old."
      : `Could not update: ${error.message}. Trying again soon.`;
  }
}

let typing;
$("search").value = readState(location.search).q;
$("search").addEventListener("input", (event) => {
  history.replaceState(null, "", link(readState(location.search), { q: event.target.value.trim(), page: 1 }));
  clearTimeout(typing);
  typing = setTimeout(load, 300); // the log is searched by the database
});
await load();
// Older pages of the log keep still while they are read; new entries show on the first.
setInterval(() => {
  const { tab, page } = readState(location.search);
  if (!document.hidden && !(tab === "log" && page > 1)) load();
}, TABS[readState(location.search).tab].refresh);
