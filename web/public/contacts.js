// Adding contacts, on the Radio tab.
import { $, el, getJson, postJson } from "./dom.js";
import { heardGroups, settingsNote, typedContact } from "./view.js";

const HEARD_MS = 60000; // the list is searched out of the whole log, so not at every refresh
let radio = null; // as last reported
let busy = false;
let problem = ""; // stays until the next try
let waiting = null; // the form keeps its text until the radio has the contact
let jump = location.hash === "#contacts"; // from "+ Add a contact"; the section was still hidden when the page opened
let heard = { radio: null, at: 0, list: [] };

function buttons() {
  const off = busy || !radio?.online;
  $("heard-form").querySelector("button").disabled = off || !$("heard-choice").value;
  $("contact-form").querySelector("button").disabled = off;
}

function drawHeard(now, failed) {
  const chosen = $("heard-choice").value;
  const groups = heardGroups(heard.list, now);
  const first = failed ? "The list could not be loaded" : groups.length ? "Choose…" : "Nobody new";
  $("heard-choice").replaceChildren(el("option", { value: "" }, first),
    ...groups.map(([label, list]) => el("optgroup", { label }, ...list.map(([key, text]) => el("option", { value: key }, text)))));
  $("heard-choice").value = heard.list.some((c) => c.public_key === chosen) ? chosen : "";
}

async function loadHeard() {
  const asked = radio.radio;
  if (heard.radio === asked && Date.now() - heard.at < HEARD_MS) return;
  if (heard.radio !== asked) $("heard-choice").replaceChildren(el("option", { value: "" }, "Loading…"));
  heard = { radio: asked, at: Date.now(), list: heard.radio === asked ? heard.list : [] };
  try {
    const answer = await getJson(`api/v1/radio/contacts?${new URLSearchParams({ radio: asked })}`);
    if (heard.radio !== asked) return;
    heard.list = answer.heard;
    if (document.activeElement !== $("heard-choice")) drawHeard(answer.now); // an open list stays as it is
  } catch {
    if (heard.radio === asked) drawHeard(Date.now(), true);
  }
  buttons();
}

export function drawContacts(latest) {
  if (radio && latest.radio !== radio.radio) [problem, waiting] = ["", null];
  radio = latest;
  $("contact-new").hidden = !radio.can_add_contacts;
  $("contact-old").hidden = !radio.radio || radio.can_add_contacts;
  if (jump) $("contacts").scrollIntoView();
  jump = false;
  const change = radio.contact_change;
  if (waiting && change?.id === waiting.id && change.status === "done") {
    if (waiting.form) $(waiting.form).reset();
    waiting = null;
    heard.at = 0; // whoever was added leaves the list
  }
  if (!busy) $("contact-note").textContent = problem || settingsNote(change, radio.now);
  buttons();
  if (radio.radio && radio.can_add_contacts) loadHeard();
}

async function add(form, what) {
  if (busy || !radio?.online) return;
  busy = true;
  problem = "";
  buttons();
  try {
    const answer = await postJson("api/v1/radio/contacts", { radio: radio.radio, ...what });
    waiting = { id: answer.id, form };
    $("contact-note").textContent = settingsNote(answer, answer.ts);
  } catch (error) {
    $("contact-note").textContent = problem = error.message;
  }
  busy = false;
  buttons();
}

$("heard-choice").addEventListener("change", buttons);
$("heard-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const one = heard.list.find((c) => c.public_key === $("heard-choice").value);
  if (one) add("heard-form", { public_key: one.public_key, name: one.name, kind: one.kind });
});
$("contact-form").addEventListener("submit", (event) => {
  event.preventDefault();
  add("contact-form", typedContact({ key: $("contact-key").value, name: $("contact-name").value, kind: $("contact-kind").value }));
});
