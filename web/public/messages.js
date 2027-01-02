// The Messages tab: conversations over the radio. All text goes in as text, never as HTML.
import { $, el, getJson, postJson } from "./dom.js";
import { ago, findTalks, firstRadio, link, mergeMessages, messageNote, readReply, writeReply } from "./view.js";

const KINDS = { channel: "Channel", companion: "Person", "room server": "Room", unknown: "Not in contacts" };
let open = null; // {radio, key, messages, more, limit}
let current = null; // the radio on screen; it changes only when the person chooses another
let turn = 0;

const stored = (name) => {
  try {
    return JSON.parse(localStorage.getItem(name));
  } catch {
    return null;
  }
};
const store = (name, value) => {
  try {
    localStorage.setItem(name, JSON.stringify(value));
  } catch { /* storage is off: everything just stays marked new */ }
};
const seen = () => stored("messages-seen") ?? {};
const seenKey = (radio, key) => `${radio} ${key}`;
const markSeen = (radio, key, ts) => store("messages-seen", { ...seen(), [seenKey(radio, key)]: ts });

const time = (ms) => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// The left column folds away to a narrow strip, and stays so until it is opened again.
function fold(folded) {
  $("messages").classList.toggle("folded", folded);
  const button = $("side-toggle");
  button.textContent = folded ? "»" : "«";
  button.title = folded ? "Show contacts" : "Hide contacts";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-expanded", String(!folded));
}
fold(!!stored("messages-folded"));
$("side-toggle").addEventListener("click", () => {
  const folded = !$("messages").classList.contains("folded");
  store("messages-folded", folded);
  fold(folded);
});

function talkLink(state, talk, now, read) {
  const { last } = talk;
  const fresh = last && !last.mine && last.ts > (read[seenKey(state.radio, talk.key)] ?? read[talk.key] ?? 0) && talk.key !== state.talk;
  const reply = last && readReply(last.text);
  const text = last ? `${last.mine ? "You" : last.from ?? talk.name}: ${reply ? `@${reply.to} ${reply.text}` : last.text}` : KINDS[talk.kind] ?? talk.kind;
  return el("a", { href: link(state, { talk: talk.key }), "aria-current": talk.key === state.talk ? "true" : undefined, class: fresh ? "fresh" : undefined },
    el("strong", {}, talk.kind === "channel" ? `# ${talk.name}` : talk.name), el("time", {}, last ? ago(last.ts, now) : ""),
    el("span", {}, text), fresh ? el("em", {}, "New") : null);
}

function answer(name) {
  $("text").value = writeReply(name, $("text").value);
  $("text").focus();
  $("text").setSelectionRange($("text").value.length, $("text").value.length);
  measure();
}

function bubble(m) {
  const reply = readReply(m.text);
  const button = !m.mine && m.from && open.canSend ? el("button", { type: "button", "aria-label": `Reply to ${m.from}` }, "Reply") : null;
  button?.addEventListener("click", () => answer(m.from));
  // Only what the radio heard is in the log; a message sent from here is not.
  const details = m.mine ? null : el("a", { href: `?${new URLSearchParams({ tab: "log", entry: m.id })}`, title: "This message in the log" }, "Details");
  return el("article", { class: `${m.mine ? "mine" : "theirs"} ${m.status ?? ""}` },
    el("header", {}, el("strong", {}, m.mine ? "You" : m.from ?? ""), reply ? el("span", { class: "reply" }, `↩ ${reply.to}`) : null,
      el("span", { class: "meta" }, button, details, el("small", {}, [messageNote(m), time(m.ts)].filter(Boolean).join(" · ")))),
    el("p", {}, (reply ? reply.text : m.text).trim()));
}

function drawThread(toEnd) {
  const box = $("thread");
  const atEnd = toEnd || box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  const fromEnd = box.scrollHeight - box.scrollTop;
  const older = open.more ? el("button", { type: "button" }, "Older messages") : null;
  older?.addEventListener("click", loadOlder);
  box.replaceChildren(...(older ? [older] : []), ...open.messages.map(bubble));
  if (!open.messages.length) box.append(el("p", { class: "seen" }, "No messages yet."));
  box.scrollTop = atEnd ? box.scrollHeight : box.scrollHeight - fromEnd;
}

const fetchRadio = (radio) => getJson(`api/v1/radio?${new URLSearchParams(radio ? { radio } : {})}`);
const fetchMessages = (radio, key, more = {}) => getJson(`api/v1/radio/messages?${new URLSearchParams({ radio, with: key, ...more })}`);

/** One link per radio, shown once there is more than one. */
function radioLink(state, r) {
  const name = r.name || r.radio;
  return el("a", { href: link(state, { radio: r.radio, talk: null, q: "" }), title: r.radio, "aria-current": r.radio === state.radio ? "true" : undefined },
    r.online ? name : `${name} (offline)`);
}

async function loadOlder(event) {
  event.target.disabled = true;
  const talk = open;
  try {
    const page = await fetchMessages(talk.radio, talk.key, { before: talk.messages[0].ts });
    if (talk !== open) return;
    talk.messages = mergeMessages(page.messages, talk.messages);
    talk.more = page.more;
    drawThread(false);
  } catch (error) {
    event.target.disabled = false;
    $("message").textContent = `Could not load older messages: ${error.message}`;
  }
}

function measure() {
  if (!open) return;
  const size = new TextEncoder().encode($("text").value.trim()).length;
  $("room").textContent = `${size} / ${open.limit}`;
  $("room").className = size > open.limit ? "over" : "";
  $("send").disabled = open.busy || !size || size > open.limit;
}

/** For a person or room: the saved route to them, and a button that forgets it. */
function pathControls(radio, talk) {
  if (!radio.can_reset_path || !talk?.can_send || !talk.key.startsWith("contact:")) return [];
  const hops = talk.path_hops;
  const change = radio.path_change?.conversation === talk.key && radio.now - radio.path_change.ts < 120000 ? radio.path_change : null;
  const said = change
    ? { queued: "Clearing the path…", sending: "Clearing the path…", done: "Path cleared" }[change.status] ?? `Path not cleared: ${change.detail ?? change.status}`
    : hops === undefined ? "" : hops < 0 ? "No saved path" : hops === 0 ? "Saved path: direct" : `Saved path: ${hops} hop${hops === 1 ? "" : "s"}`;
  const button = el("button", { type: "button", title: "Forget the saved route; the next message floods" }, "Clear path");
  button.addEventListener("click", async () => {
    button.disabled = true;
    $("send-error").textContent = "";
    try {
      await postJson("api/v1/radio/path", { radio: radio.radio, to: talk.key });
      status.textContent = "Clearing the path…";
    } catch (error) {
      $("send-error").textContent = error.message;
      button.disabled = false;
    }
  });
  const status = el("span", { class: "seen path" }, said);
  return [status, button];
}

/** What the API knows of the radio asked for, else of the one on screen or used last. */
export async function askRadio(asked) {
  const radio = await fetchRadio(asked.radio ?? current);
  return !radio.radio && radio.radios.length ? fetchRadio(firstRadio(radio.radios, stored("messages-radio"))) : radio;
}

/** Remember this radio, offer the others and say what is wrong with it. Returns whether there are others. */
export function showRadio(state, radio, stopped) {
  if (state.radio !== current) store("messages-radio", current = state.radio);
  const several = radio.radios.length > 1;
  $("windows").setAttribute("aria-label", "Radio");
  $("windows").replaceChildren(...(several ? radio.radios.map((r) => radioLink(state, r)) : []));
  const clash = radio.radios.find((r) => r.clash);
  $("message").textContent = [
    radio.online ? "" : radio.seen ? `The bridge of ${radio.name || radio.radio} last reported ${ago(radio.seen, radio.now)}. ${stopped}` : "The radio bridge has not reported yet.",
    clash ? `The radio ${clash.clash} is left out: it calls itself "${clash.radio}", which ${clash.name || "another radio"} already uses. Give it a name of its own in its config.toml.` : "",
  ].filter(Boolean).join(" ");
  return several;
}

export async function loadMessages(asked) {
  const mine = ++turn;
  const radio = await askRadio(asked);
  const state = { ...asked, radio: radio.radio };
  const page = state.talk && state.radio ? await fetchMessages(state.radio, state.talk) : null;
  if (mine !== turn) return;
  const several = showRadio(state, radio, "Messages can't be sent until it runs.");
  $("messages").hidden = false;
  document.title = "Messages";
  $("title").textContent = "Messages";
  const own = radio.name || radio.radio;
  const talk = radio.conversations.find((t) => t.key === state.talk);
  const read = seen();
  const found = findTalks(radio.conversations, state.q);
  $("talks").replaceChildren(...found.map((t) => talkLink(state, t, radio.now, read)));
  if (!state.q) $("talks").append(el("a", { href: `${link(state, { tab: "radio", talk: null })}#contacts` }, "+ Add a contact"));
  if (!found.length) $("talks").append(el("p", { class: "seen" }, "Nobody by that name."));
  $("messages").classList.toggle("open", !!page);
  $("talk").hidden = !page;
  $("talk-none").hidden = !!page;
  if (!page) return;

  const first = open?.key !== state.talk;
  if (first) open = { radio: state.radio, key: state.talk, messages: [], more: page.more, busy: false };
  const before = JSON.stringify([open.canSend, open.messages]);
  open.canSend = !!talk?.can_send;
  open.messages = mergeMessages(open.messages, page.messages);
  const name = talk?.name ?? state.talk;
  // On a channel the radio puts its own name in front, which takes room.
  open.limit = radio.max_bytes - (talk?.kind === "channel" ? new TextEncoder().encode(`${radio.name}: `).length : 0);
  $("talk-head").replaceChildren(el("a", { href: link(state, { talk: null }) }, "‹ All"),
    el("h2", {}, talk?.kind === "channel" ? `# ${name}` : name), el("span", { class: "seen" }, KINDS[talk?.kind] ?? ""),
    ...pathControls(radio, talk));
  $("compose").hidden = !talk?.can_send;
  $("text").placeholder = several ? `Message from ${own}` : "Message";
  if (first || JSON.stringify([open.canSend, open.messages]) !== before) drawThread(first);
  if (open.messages.length) markSeen(open.radio, open.key, open.messages.at(-1).ts);
  measure();
}

$("text").addEventListener("input", measure);
$("text").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!$("send").disabled) $("compose").requestSubmit();
});
$("compose").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!open || open.busy) return;
  const talk = open;
  talk.busy = true;
  measure();
  $("send-error").textContent = "";
  try {
    const sent = await postJson("api/v1/radio/messages", { radio: talk.radio, to: talk.key, text: $("text").value });
    $("text").value = "";
    talk.messages = mergeMessages(talk.messages, [sent]);
    drawThread(true);
  } catch (error) {
    $("send-error").textContent = error.message; // the text stays, to try again
  } finally {
    talk.busy = false;
    measure();
    $("text").focus();
  }
});
