// What the page shows, worked out from the API's answers. No DOM here, so it can be tested.
export function ago(ms, now) {
  const minutes = Math.round((now - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

/** The page's address holds what is shown: ?tab=messages&talk=channel:Public, ?tab=log&show=messages&q=hill */
export function readState(search) {
  const params = new URLSearchParams(search);
  const tab = params.get("tab");
  const size = Number(params.get("size"));
  return {
    tab: TABS.includes(tab) ? tab : TABS[0], q: params.get("q") ?? "", radio: params.get("radio"), talk: params.get("talk"), show: params.get("show") ?? "",
    page: Math.max(1, Math.trunc(Number(params.get("page"))) || 1), size: PAGE_SIZES.includes(size) ? size : PAGE_SIZES[0],
  };
}

export function link(state, change) {
  const next = { ...state, ...change };
  const params = new URLSearchParams({ tab: next.tab });
  if (next.radio) params.set("radio", next.radio);
  if (next.talk) params.set("talk", next.talk);
  if (next.show) params.set("show", next.show);
  if (next.page > 1) params.set("page", next.page);
  if (next.size && next.size !== PAGE_SIZES[0]) params.set("size", next.size);
  if (next.q) params.set("q", next.q);
  return `?${params}`;
}

export const PAGE_SIZES = [25, 50, 100];
const TABS = ["messages", "radio", "repeaters", "log"];

const STATUS = { queued: "Waiting for the radio", sending: "Sending…", sent: "Sent", delivered: "Delivered", unconfirmed: "Not confirmed", failed: "Not sent", done: "Done" };

/**
 * MeshCore has no field for a reply: its apps start the text with "@[Name] ", so it says who is answered, not which message.
 * {to, text} of such a text, else null.
 */
export function readReply(text) {
  const found = text.match(/^@\[([^\n]{1,40}?)\]\s+(\S[\s\S]*)$/);
  return found && { to: found[1], text: found[2] };
}

/** What is in the message box, turned into a reply to name. A name that was there already is replaced. */
export const writeReply = (name, text) => `@[${name}] ${text.replace(/^@\[[^\n]{1,40}?\](\s+|$)/, "")}`;

/** The line under a message: who sent it, or what became of it. */
export function messageNote(m) {
  if (!m.mine) return typeof m.snr_db === "number" ? `SNR ${m.snr_db}` : "";
  const by = m.via === "api" ? `by ${m.by ?? "another program"}` : "";
  return [STATUS[m.status] ?? m.status, m.detail?.replace(/^Not sent: /, ""), by].filter(Boolean).join(" · ");
}

/** What became of the last advert. */
export function advertNote(advert, now) {
  if (!advert) return "";
  return [advert.flood ? "Flood advert" : "1-hop advert", STATUS[advert.status] ?? advert.status, advert.detail?.replace(/^Not sent: /, ""), ago(advert.ts, now)].filter(Boolean).join(" · ");
}

/** What became of the last channel change. */
export function changeNote(change, now) {
  if (!change) return "";
  const what = `${change.change === "leave" ? "Leave" : "Join"} ${change.name}`;
  const status = change.status === "failed" ? "Failed" : STATUS[change.status] ?? change.status;
  return [what, status, change.detail?.replace(/^Not sent: /, ""), ago(change.ts, now)].filter(Boolean).join(" · ");
}

const HEARD_KINDS = [["companion", "People"], ["room server", "Rooms"], ["repeater", "Repeaters"], ["sensor", "Sensors"]];

/** The adverts heard, in groups for the list: [[title, [[key, text]]]]. The key tells apart two of one name. */
export const heardGroups = (heard, now) => HEARD_KINDS.map(([kind, title]) => [title, heard.filter((c) => c.kind === kind)
  .map((c) => [c.public_key, `${c.name} (${c.public_key.slice(0, 8)}), heard ${ago(c.ts, now)}`])]).filter(([, list]) => list.length);

/** What the form asks for: a pasted link, which holds everything, or a key with a name and a kind. */
export function typedContact({ key, name, kind }) {
  const text = key.trim();
  return /^meshcore:/i.test(text) ? { link: text, ...(name.trim() ? { name } : {}) } : { public_key: text, name, kind };
}

/** What became of the last change to the radio's settings. */
export function settingsNote(change, now) {
  if (!change) return "";
  const status = change.status === "failed" ? "Failed" : STATUS[change.status] ?? change.status;
  return [change.what, status, change.detail?.replace(/^Not sent: /, ""), ago(change.ts, now)].filter(Boolean).join(" · ");
}

// The community's list, from api.meshcore.nz/api/v1/config: MHz, kHz, spreading factor, coding rate.
export const PRESETS = [
  ["Australia", 915.8, 250, 10, 5], ["Australia (Narrow)", 916.575, 62.5, 7, 7], ["Australia (Mid)", 915.075, 125, 9, 5],
  ["Australia: SA, WA", 923.125, 62.5, 8, 8], ["Australia: QLD", 923.125, 62.5, 8, 5], ["Brazil", 923.125, 62.5, 8, 8],
  ["USA, Canada", 910.525, 62.5, 7, 5], ["Costa Rica", 910.525, 125, 11, 5], ["Czech Republic (Narrow)", 869.432, 62.5, 7, 5],
  ["EU/UK (Narrow)", 869.618, 62.5, 8, 8], ["EU 433MHz (Long Range)", 433.65, 250, 11, 5], ["EU 433MHz (Narrow)", 433.65, 62.5, 8, 8],
  ["Hungary", 869.618, 62.5, 7, 5], ["Netherlands", 869.618, 62.5, 7, 5], ["Netherlands (Limburg)", 869.618, 62.5, 8, 8],
  ["New Zealand (Narrow)", 917.375, 62.5, 7, 5], ["New Zealand (Gisborne)", 917.375, 250, 11, 5], ["Portugal 433", 433.375, 62.5, 9, 6],
  ["Portugal 868", 869.618, 62.5, 7, 6], ["Slovakia", 869.618, 62.5, 7, 5], ["Switzerland", 869.618, 62.5, 8, 8], ["Thailand", 921, 62.5, 7, 5],
  ["USA - Southern California", 927.875, 62.5, 7, 5], ["Vietnam (Narrow)", 920.25, 62.5, 8, 5],
];

/** What differs between the form and the radio, as the API takes it. */
export function changedSettings(form, now, name) {
  const out = {};
  if (form.name.trim() !== name) out.name = form.name;
  if (form.tx_power !== now.tx_power) out.tx_power = form.tx_power;
  if (form.lat !== (now.lat ?? null) || form.lon !== (now.lon ?? null)) out.position = form.lat === null && form.lon === null ? null : { lat: form.lat, lon: form.lon };
  if (form.share_position !== now.share_position) out.share_position = form.share_position;
  if (now.auto_add && String(form.auto_add) !== String(now.auto_add)) out.auto_add = form.auto_add;
  return out;
}

// A repeater's settings, by its own names.
export const REPEATER_SETTINGS = [
  { name: "name", label: "Name" }, { name: "tx", label: "Transmit power, dBm" },
  { name: "lat", label: "Latitude" }, { name: "lon", label: "Longitude" },
  { name: "radio", label: "Frequency MHz, bandwidth kHz, spreading factor, coding rate (after a restart)", short: "Frequency", wide: true },
  { name: "repeat", label: "Repeat for others", options: ["on", "off"] }, { name: "flood.max", label: "Most hops of a flood" },
  { name: "advert.interval", label: "1-hop advert every, minutes (0: never)" }, { name: "flood.advert.interval", label: "Flood advert every, hours (0: never)" },
  { name: "owner.info", label: "Owner", wide: true },
];

/** Could this cut the repeater off? */
export const isRisky = (command) => /^(set\s+(radio|freq|tx|repeat|af|dutycycle)\b|tempradio|start\s+ota|password|setperm|region)/i.test(command);

/** What became of something asked of a repeater. */
export function requestNote(r) {
  const status = { queued: "Waiting for the radio", sending: "Asking the repeater…", unconfirmed: "No answer", failed: "Failed" }[r.status] ?? STATUS[r.status] ?? r.status;
  return r.detail ? `${status} · ${r.detail.replace(/^Not sent: /, "")}` : status;
}

const settingName = (name) => {
  const known = REPEATER_SETTINGS.find((s) => s.name === name);
  return known?.short ?? known?.label ?? name;
};
const percent = (part, all) => (all ? ` (${((part / all) * 100).toFixed(1)} %)` : "");

/** A repeater's answer as {text}, {rows: [[label, text]]} or {table: {head, rows}}. */
export function answerRows(answer) {
  if (!answer) return {};
  if (answer.reply !== undefined) return { text: String(answer.reply) };
  if (answer.replies) return { rows: Object.entries(answer.replies).map(([name, reply]) => [settingName(name), String(reply)]) };
  if (answer.settings) return { rows: Object.entries(answer.settings).map(([name, value]) => [settingName(name), String(value)]) };
  if (answer.status) {
    const s = answer.status;
    return { rows: [
      ["Battery", s.bat === undefined ? undefined : `${(s.bat / 1000).toFixed(2)} V`], ["Running for", s.uptime === undefined ? undefined : duration(s.uptime)],
      ["Background noise", s.noise_floor === undefined ? undefined : `${s.noise_floor} dBm`], ["Last packet heard", s.last_rssi === undefined ? undefined : `${s.last_rssi} dBm, SNR ${s.last_snr}`],
      ["Received", s.nb_recv === undefined ? undefined : `${s.nb_recv} packets: ${s.recv_flood} flood, ${s.recv_direct} direct`],
      ["Sent", s.nb_sent === undefined ? undefined : `${s.nb_sent} packets: ${s.sent_flood} flood, ${s.sent_direct} direct`],
      ["Time sending", s.airtime === undefined ? undefined : `${duration(s.airtime)}${percent(s.airtime, s.uptime)}`],
      ["Time receiving", s.rx_airtime === undefined ? undefined : `${duration(s.rx_airtime)}${percent(s.rx_airtime, s.uptime)}`],
      ["Heard twice", s.flood_dups === undefined ? undefined : `${s.flood_dups} flood, ${s.direct_dups} direct`],
      ["Receive errors", s.recv_errors === undefined ? undefined : String(s.recv_errors)], ["Waiting to be sent", s.tx_queue_len === undefined ? undefined : String(s.tx_queue_len)],
    ].filter(([, text]) => text !== undefined) };
  }
  if (answer.neighbours) {
    if (!answer.neighbours.length) return { text: "It has heard no other repeaters." };
    return { table: { head: ["Repeater", "Heard", "SNR"], rows: answer.neighbours.map((n) => [n.name || n.key, `${duration(Math.max(0, n.seconds))} ago`, String(n.snr)]) } };
  }
  if (answer.telemetry) return { rows: answer.telemetry.map((t) => [`${t.type} (${t.channel})`, typeof t.value === "object" ? JSON.stringify(t.value) : String(t.value)]) };
  return {};
}

export function duration(seconds) {
  const [days, hours, minutes] = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60];
  return days ? `${days} d ${hours} h` : hours ? `${hours} h ${minutes} min` : `${minutes} min`;
}

/** The radio to look at first when the address names none: the one used last here, else one that is online. */
export function firstRadio(radios, last) {
  return (radios.find((r) => r.radio === last) ?? radios.find((r) => r.online) ?? radios[0])?.radio ?? null;
}

/** Conversations whose name or last message has every word. Without a search, only those worth listing first. */
export function findTalks(talks, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return talks.filter((t) => words.every((w) => `${t.name} ${t.kind} ${t.last?.text ?? ""}`.toLowerCase().includes(w)));
}

/** Two lists of messages as one, oldest first; the later list has the newer state of a message. */
export function mergeMessages(older, newer) {
  return [...new Map([...older, ...newer].map((m) => [m.id, m])).values()].sort((a, b) => a.ts - b.ts);
}

/** The page links to show: first, last and those around the current one. null is a gap. */
export function pageNumbers(page, pages) {
  const out = [];
  for (let n = 1; n <= pages; n++) {
    if (n === 1 || n === pages || Math.abs(n - page) <= 2) out.push(n);
    else if (out.at(-1) !== null) out.push(null);
  }
  return out;
}

const words = (key) => {
  const text = key.replaceAll("_", " ");
  return text[0].toUpperCase() + text.slice(1);
};

/** One log entry as a line: what it is, what happened and how well it was heard. */
export function logLine(entry) {
  const data = entry.data ?? {};
  const tag = entry.kind === "packet" ? data.type ?? data.payload_typename ?? "packet" : entry.kind;
  const [rssi, snr] = [data.rssi_dbm ?? data.rssi, data.snr_db ?? data.snr ?? data.SNR];
  return {
    tag: words(tag.toLowerCase()),
    text: entry.summary ?? data.adv_name ?? entry.from ?? "No description",
    signal: [typeof rssi === "number" ? `${rssi} dBm` : "", typeof snr === "number" ? `SNR ${snr}` : ""].filter(Boolean).join(" · "),
  };
}

/** Everything else in a log entry, as [label, text]. */
export function logDetails(entry) {
  return Object.entries(entry.data ?? {})
    .filter(([, value]) => value !== null && value !== "" && !(Array.isArray(value) && !value.length))
    .map(([key, value]) => {
      if (key === "advert_time" || key === "sender_timestamp") return [words(key), new Date(value * 1000).toLocaleString()];
      if (Array.isArray(value)) return [words(key), value.map((v) => (typeof v === "object" ? JSON.stringify(v) : v)).join(" → ")];
      return [words(key), typeof value === "object" ? JSON.stringify(value) : String(value)];
    });
}
