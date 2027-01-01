// The Repeaters tab: log in to a repeater over the radio, look at it and change it.
import { $, el, getJson, postJson } from "./dom.js";
import { askRadio, showRadio } from "./messages.js";
import { ago, answerRows, isRisky, REPEATER_SETTINGS, requestNote } from "./view.js";

const LOOK = [["Status", "status"], ["Neighbours", "neighbours"], ["Telemetry", "telemetry"]];
const DO = [ // [button, what to send, question to ask first]
  ["Advert, 1 hop", "advert.zerohop"],
  ["Advert, flood", "advert", "Send a flood advert? Every repeater passes it on."],
  ["Set the clock", "clock sync"],
  ["Restart", "reboot", "Restart this repeater? It passes nothing on until it is back."],
];
let state = null; // of the address bar
let shown = null; // {radio, online, repeaters, requests}
let chosen = "";
let busy = false;
let problem = "";
let soon;
let filled = null; // the answer the settings form was filled with
let touched = false;

const repeater = () => shown?.repeaters.find((r) => r.key === chosen);
const pending = () => shown?.requests.some((r) => ["queued", "sending"].includes(r.status));

for (const [text, action] of LOOK) $("rpt-look").append(button(text, () => ask({ action })));
for (const [text, command, question] of DO) $("rpt-do").append(button(text, () => (!question || confirm(question)) && ask({ action: "command", command })));
$("rpt-settings").prepend(...REPEATER_SETTINGS.map(({ name, label, options, wide }) => el("label", { class: wide ? "wide" : undefined }, `${label} `, options
  ? el("select", { name }, ...options.map((o) => el("option", { value: o }, o))) : el("input", { name, autocomplete: "off", spellcheck: "false" }))));

function button(text, press) {
  const node = el("button", { type: "button" }, text);
  node.addEventListener("click", press);
  return node;
}

export async function loadRepeaters(asked) {
  state = asked;
  document.title = $("title").textContent = "Repeaters";
  const radio = await askRadio(asked);
  showRadio({ ...asked, radio: radio.radio }, radio, "Repeaters cannot be reached until it runs.");
  $("repeaters").hidden = !radio.radio;
  if (!radio.radio) return;
  await refresh(radio.radio);
}

async function refresh(radio) {
  const now = await getJson(`api/v1/repeaters/lock`);
  $("rpt-off").hidden = now.on;
  $("rpt-locked").hidden = !now.on || now.open;
  $("rpt-open").hidden = !now.open;
  $("rpt-close").hidden = !now.needed;
  if (!now.open) {
    shown = null;
    return;
  }
  shown = await getJson(`api/v1/radio/repeaters?${new URLSearchParams({ radio })}`);
  draw();
  clearTimeout(soon);
  if (pending()) soon = setTimeout(() => refresh(radio).catch(() => {}), 1500);
}

let listed = "";
function draw() {
  const options = shown.repeaters.map((r) => [r.key, `${r.name || r.key}${r.login ? " (logged in)" : ""}`]);
  if (JSON.stringify(options) !== listed) {
    listed = JSON.stringify(options);
    $("rpt-choice").replaceChildren(el("option", { value: "" }, options.length ? "Choose a repeater" : "The radio knows no repeaters yet"), ...options.map(([value, text]) => el("option", { value }, text)));
  }
  if (!repeater()) chosen = "";
  $("rpt-choice").value = chosen;
  const login = repeater()?.login;
  $("rpt-login").hidden = !chosen || !!login;
  $("rpt-in").hidden = !login;
  $("rpt-admin").hidden = !login?.admin;
  if (login) $("rpt-who").textContent = `Logged in ${login.admin ? "as admin" : "to look only"}. Ends after 10 minutes without use.`;
  const requests = shown.requests.filter((r) => r.repeater === chosen);
  const settings = requests.find((r) => r.answer?.settings);
  $("rpt-settings").hidden = !settings;
  if (settings && settings.id !== filled && !touched) fill(settings);
  $("rpt-answers").replaceChildren(...requests.map(answer));
  if (!busy) $("rpt-note").textContent = problem;
  buttons();
}

function fill({ id, answer }) {
  filled = id;
  for (const field of $("rpt-settings").elements) {
    if (!field.name) continue;
    const known = Object.hasOwn(answer.settings, field.name);
    field.closest("label").hidden = !known; // its firmware does not have this one
    field.value = field.dataset.was = known ? answer.settings[field.name] : "";
  }
}

function answer(request) {
  const { rows, table, text } = answerRows(request.answer);
  return el("article", {},
    el("strong", {}, request.what), el("small", {}, [requestNote(request), ago(request.ts, shown.now)].join(" · ")),
    text ? el("pre", {}, text) : null,
    rows ? el("dl", { class: "device" }, ...rows.flatMap(([label, value]) => [el("dt", {}, label), el("dd", {}, value)])) : null,
    table ? el("table", {}, el("thead", {}, el("tr", {}, ...table.head.map((h) => el("th", {}, h)))), el("tbody", {}, ...table.rows.map((r) => el("tr", {}, ...r.map((c) => el("td", {}, c)))))) : null);
}

function buttons() {
  for (const node of $("rpt-open").querySelectorAll("button")) node.disabled = busy || (node.id !== "rpt-close" && (!shown?.online || !!pending()));
}

async function ask(what) {
  if (busy || !shown?.online || !chosen) return false;
  busy = true;
  problem = "";
  buttons();
  try {
    await postJson("api/v1/radio/repeaters", { radio: shown.radio, repeater: chosen, ...what });
    return true;
  } catch (error) {
    problem = error.message;
    return false;
  } finally {
    busy = false;
    $("rpt-note").textContent = problem;
    await refresh(shown.radio).catch(() => buttons());
  }
}

$("rpt-choice").addEventListener("change", (event) => {
  chosen = event.target.value;
  [problem, touched, filled] = ["", false, null];
  $("rpt-password").value = "";
  draw();
});
$("rpt-login").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = $("rpt-password").value;
  $("rpt-password").value = "";
  await ask({ action: "login", password });
});
$("rpt-out").addEventListener("click", () => ask({ action: "logout" }));
$("rpt-read").addEventListener("click", () => {
  touched = false;
  ask({ action: "settings" });
});
$("rpt-settings").addEventListener("input", () => { touched = true; });
$("rpt-settings").addEventListener("submit", async (event) => {
  event.preventDefault();
  const changed = [...event.target.elements].filter((f) => f.name && !f.closest("label").hidden && f.value.trim() !== f.dataset.was);
  if (!changed.length) {
    $("rpt-note").textContent = problem = "Nothing was changed.";
    return;
  }
  const settings = Object.fromEntries(changed.map((f) => [f.name, f.value.trim()]));
  if (Object.keys(settings).some((name) => isRisky(`set ${name}`)) && !confirm("With a wrong frequency, too little power or repeating off, you may no longer reach this repeater from here, and others lose it too. Change it?")) return;
  if (await ask({ action: "change", settings })) for (const f of changed) f.dataset.was = f.value.trim();
});
$("rpt-command-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const command = $("rpt-command").value.trim();
  if (!command || (isRisky(command) && !confirm(`Send "${command}"? If it goes wrong, you may no longer reach this repeater from here.`))) return;
  if (await ask({ action: "command", command })) $("rpt-command").value = "";
});
$("rpt-new-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = $("rpt-new").value;
  if (!password || !confirm("Change this repeater's admin password? Without the new one, it can only be changed over USB.")) return;
  if (await ask({ action: "command", command: `password ${password}` })) $("rpt-new").value = "";
});
$("rpt-unlock").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = $("rpt-page-password").value;
  $("rpt-page-password").value = "";
  try {
    await postJson("api/v1/repeaters/unlock", { password });
    $("rpt-lock-note").textContent = "";
    await loadRepeaters(state);
  } catch (error) {
    $("rpt-lock-note").textContent = error.message;
  }
});
$("rpt-close").addEventListener("click", async () => {
  await postJson("api/v1/repeaters/close", {});
  await loadRepeaters(state);
});
