// The radio's own settings, on the Radio tab.
import { $, el, postJson } from "./dom.js";
import { changedSettings, duration, PRESETS, settingsNote } from "./view.js";

const BANDWIDTHS = [7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125, 250, 500];
const PARAMS = ["params-frequency", "params-bandwidth", "params-sf", "params-cr"];
let radio = null; // as last reported
let busy = false;
let problem = ""; // stays until the next try
let waiting = null; // {id, form}: the form keeps its text until the radio has it
const filled = {}; // what each form was filled with, so that typing is not overwritten
const touched = { "own-form": false, "params-form": false };

const numberOf = (id) => ($(id).value.trim() === "" ? null : Number($(id).value));
const ticks = () => [...$("own-add").querySelectorAll("input")];

$("params-bandwidth").replaceChildren(...BANDWIDTHS.map((b) => el("option", { value: b }, String(b))));
$("params-preset").replaceChildren(el("option", { value: "" }, "Other values"), ...PRESETS.map(([name], i) => el("option", { value: i }, name)));

function fill(form, value, put) {
  const now = JSON.stringify([radio.radio, value]);
  if (touched[form] || filled[form] === now) return;
  filled[form] = now;
  put();
}

/** Several regions share the same values: keep the one chosen while it still fits. */
function showPreset() {
  const values = PARAMS.map(numberOf);
  const fits = ([, ...preset]) => preset.every((v, i) => v === values[i]);
  const chosen = PRESETS[$("params-preset").value];
  if (!chosen || $("params-preset").value === "" || !fits(chosen)) $("params-preset").value = PRESETS.findIndex(fits) < 0 ? "" : PRESETS.findIndex(fits);
}

function buttons() {
  for (const id of ["own-save", "params-save", "own-restart"]) $(id).disabled = busy || !radio?.online;
}

export function drawSettings(latest) {
  if (radio && latest.radio !== radio.radio) {
    for (const form of Object.keys(touched)) touched[form] = false;
    [problem, waiting] = ["", null];
  }
  radio = latest;
  const { settings: s = {}, settings_change: change } = radio;
  $("settings").hidden = s.frequency_mhz === undefined; // an older bridge does not report them
  if ($("settings").hidden) return;
  if (waiting && change?.id === waiting.id && change.status === "done") {
    touched[waiting.form] = false;
    waiting = null;
  }
  fill("own-form", [radio.name, s.tx_power, s.lat, s.lon, s.share_position, s.auto_add], () => {
    $("own-name").value = radio.name;
    $("own-power").value = s.tx_power ?? "";
    if (s.max_tx_power) $("own-power").max = s.max_tx_power;
    $("own-lat").value = s.lat ?? "";
    $("own-lon").value = s.lon ?? "";
    $("own-share").checked = s.share_position === true;
    $("own-add").hidden = !s.auto_add;
    for (const tick of ticks()) tick.checked = !!s.auto_add?.includes(tick.value);
  });
  fill("params-form", [s.frequency_mhz, s.bandwidth_khz, s.spreading_factor, s.coding_rate], () => {
    [s.frequency_mhz, s.bandwidth_khz, s.spreading_factor, s.coding_rate].forEach((v, i) => { $(PARAMS[i]).value = v; });
    showPreset();
  });
  const state = [
    ["Battery", s.battery_mv && `${(s.battery_mv / 1000).toFixed(2)} V`], ["Running for", s.uptime_secs !== undefined && duration(s.uptime_secs)],
    ["Background noise", s.noise_floor !== undefined && `${s.noise_floor} dBm`],
    ["Last packet heard", s.last_rssi !== undefined && `${s.last_rssi} dBm, SNR ${s.last_snr}`],
    ["Repeats for others", s.repeat !== undefined && (s.repeat ? "Yes" : "No")], ["Model", s.model], ["Firmware", s.firmware],
  ].filter(([, text]) => text);
  $("own-state").replaceChildren(...state.flatMap(([label, text]) => [el("dt", {}, label), el("dd", {}, text)]));
  if (!busy) $("settings-note").textContent = problem || settingsNote(change, radio.now);
  buttons();
}

async function ask(form, what) {
  busy = true;
  problem = "";
  buttons();
  try {
    const answer = await postJson("api/v1/radio/settings", { radio: radio.radio, ...what });
    waiting = { id: answer.id, form };
    $("settings-note").textContent = settingsNote(answer, answer.ts);
  } catch (error) {
    $("settings-note").textContent = problem = error.message;
  }
  busy = false;
  buttons();
}

for (const form of Object.keys(touched)) $(form).addEventListener("input", () => { touched[form] = true; });

$("own-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy || !radio?.online) return;
  const what = changedSettings({
    name: $("own-name").value, tx_power: numberOf("own-power"), lat: numberOf("own-lat"), lon: numberOf("own-lon"),
    share_position: $("own-share").checked, auto_add: ticks().filter((t) => t.checked).map((t) => t.value),
  }, radio.settings, radio.name);
  if (Object.keys(what).length) return ask("own-form", what);
  touched["own-form"] = false;
  $("settings-note").textContent = problem = "Nothing was changed.";
});

$("params-preset").addEventListener("input", () => {
  const preset = PRESETS[$("params-preset").value];
  if ($("params-preset").value !== "") preset.slice(1).forEach((v, i) => { $(PARAMS[i]).value = v; });
});
for (const id of PARAMS) $(id).addEventListener("input", showPreset);

$("params-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (busy || !radio?.online) return;
  const [frequency_mhz, bandwidth_khz, spreading_factor, coding_rate] = PARAMS.map(numberOf);
  const text = `${frequency_mhz} MHz, ${bandwidth_khz} kHz, spreading factor ${spreading_factor}, coding rate ${coding_rate}`;
  if (confirm(`Change this radio to ${text}? It then hears only radios with the same values. You can change it back here.`)) {
    ask("params-form", { params: { frequency_mhz, bandwidth_khz, spreading_factor, coding_rate } });
  }
});

$("own-restart").addEventListener("click", () => {
  if (confirm("Restart the radio? It is away for about a minute, and misses what is sent meanwhile.")) ask(null, { restart: true });
});
