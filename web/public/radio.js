// The Radio tab: what can be done with the radio itself.
import { $, el, postJson } from "./dom.js";
import { askRadio, showRadio } from "./messages.js";
import { drawContacts } from "./contacts.js";
import { drawSettings } from "./settings.js";
import { advertNote, changeNote } from "./view.js";

const BUTTONS = [["advert-hop", false], ["advert-flood", true]];
let shown = null; // the radio on screen: {radio, online}
let busy = false;
let problem = ""; // stays until the next try
let channelProblem = "";
let joining = null; // the form keeps its text, and the key, until the radio has the channel

function buttons() {
  for (const [id] of BUTTONS) $(id).disabled = busy || !shown?.online;
  $("channel-join").disabled = busy || !shown?.online;
  for (const button of $("channel-list").querySelectorAll("button")) button.disabled = busy || !shown?.online;
}

export async function loadRadio(asked) {
  const radio = await askRadio(asked);
  shown = radio;
  showRadio({ ...asked, radio: radio.radio }, radio, "Nothing can be sent until it runs.");
  document.title = "Radio";
  $("title").textContent = "Radio";
  $("radio").hidden = !radio.radio;
  $("radio-name").textContent = radio.name || radio.radio || "";
  $("radio-key").textContent = radio.public_key ? `Public key ${radio.public_key}` : "";
  if (!busy) $("advert-note").textContent = problem || advertNote(radio.advert, radio.now);
  if (joining && radio.channel_change?.id === joining && radio.channel_change.status === "done") {
    joining = null;
    $("channel-form").reset();
  }
  drawChannels(radio);
  drawContacts(radio);
  drawSettings(radio);
  if (!busy) $("channel-note").textContent = channelProblem || changeNote(radio.channel_change, radio.now);
  buttons();
}

let drawn = "";
function drawChannels({ radio, channel_slots: slots = [] }) {
  const now = JSON.stringify([radio, slots]);
  if (now === drawn) return; // a button that is being pressed stays where it is
  drawn = now;
  $("channel-list").replaceChildren(...slots.map(({ slot, name }) => {
    const leave = el("button", { type: "button", class: "danger", "aria-label": `Leave ${name}` }, "Leave");
    leave.addEventListener("click", () => {
      const back = name.startsWith("#") || name === "Public" ? "" : " You need its key to join again.";
      if (confirm(`Leave ${name}?${back}`)) change({ action: "leave", name, slot });
    });
    return el("li", {}, el("span", {}, name), leave);
  }));
  if (!slots.length) $("channel-list").append(el("li", { class: "seen" }, "The bridge has not listed any channels. An older bridge has to be updated first."));
}

async function change(what) {
  busy = true;
  channelProblem = "";
  buttons();
  try {
    const answer = await postJson("api/v1/radio/channels", { radio: shown.radio, ...what });
    $("channel-note").textContent = changeNote(answer, answer.ts);
    return answer;
  } catch (error) {
    $("channel-note").textContent = channelProblem = error.message;
    return null;
  } finally {
    busy = false;
    buttons();
  }
}

$("channel-new").addEventListener("click", () => {
  $("channel-key").value = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  $("channel-key").select();
});
$("channel-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy || !shown?.online) return;
  const asked = await change({ action: "join", name: $("channel-name").value, key: $("channel-key").value });
  joining = asked?.id ?? null;
});

for (const [id, flood] of BUTTONS) {
  $(id).addEventListener("click", async () => {
    busy = true;
    problem = "";
    buttons();
    try {
      const advert = await postJson("api/v1/radio/adverts", { radio: shown.radio, flood });
      $("advert-note").textContent = advertNote(advert, advert.ts);
    } catch (error) {
      $("advert-note").textContent = problem = error.message;
    }
    busy = false;
    buttons();
  });
}
