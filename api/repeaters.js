// What the page may ask of a repeater. Passwords, commands and answers stay in this process's memory for
// a short while: they are never stored in the database or logged.
import { Invalid } from "./entries.js";

const KEEP_MS = 30 * 60 * 1000;
const MAX_ANSWER = 16 * 1024;
const MAX_PASSWORD = 15; // the repeater keeps no more
const MAX_COMMAND = 140;
const LOOKS = { logout: "Log out", status: "Status", neighbours: "Neighbours", telemetry: "Telemetry", settings: "Read the settings" };
// Nobody could undo these over the air.
const NEVER = [
  [/^erase/i, "erasing a repeater"], [/^(get|set)\s+prv\.key/i, "reading or changing a private key"],
  [/^(poweroff|shutdown)/i, "switching a repeater off"], [/^region\s+load/i, "loading a list of regions, which takes several lines,"],
];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isPlain = (v) => typeof v === "string" && !/[\u0000-\u001f\u007f]/.test(v);

const number = (low, high, whole = true) => (v) => /^-?\d+(\.\d+)?$/.test(v) && Number(v) >= low && Number(v) <= high && (!whole || Number.isInteger(Number(v)));
const zeroOr = (check) => (v) => v === "0" || check(v);
const isRadio = (v) => {
  const p = v.split(",");
  return p.length === 4 && number(150, 2500, false)(p[0]) && number(7, 500, false)(p[1]) && number(5, 12)(p[2]) && number(5, 8)(p[3]);
};
const SETTINGS = { // as the repeater names them: [what to call it, is this value fine, what it should be]
  name: ["Name", (v) => v.length > 0 && Buffer.byteLength(v) <= 31, "1 to 31 bytes"],
  radio: ["Frequency", isRadio, "MHz,kHz,spreading factor,coding rate, such as 910.525,62.5,7,5"],
  tx: ["Transmit power", number(1, 30), "a whole number from 1 to 30"],
  repeat: ["Repeating", (v) => v === "on" || v === "off", "on or off"],
  lat: ["Latitude", number(-90, 90, false), "from -90 to 90"], lon: ["Longitude", number(-180, 180, false), "from -180 to 180"],
  "advert.interval": ["1-hop advert interval", zeroOr(number(60, 240)), "0, or 60 to 240 minutes"],
  "flood.advert.interval": ["Flood advert interval", zeroOr(number(3, 168)), "0, or 3 to 168 hours"],
  "flood.max": ["Most hops", number(0, 64), "from 0 to 64"],
  "owner.info": ["Owner", (v) => v.length > 0 && Buffer.byteLength(v) <= 110, "1 to 110 bytes"],
};

/** {action, args, says}: what the bridge needs, and what to call it on the page, without any password. */
export function toRequest(body) {
  const { action } = body;
  if (Object.hasOwn(LOOKS, action)) return { action, args: {}, says: LOOKS[action] };
  if (action === "login") {
    if (!isPlain(body.password) || !body.password) throw new Invalid("the repeater's password is needed");
    if (Buffer.byteLength(body.password) > MAX_PASSWORD) throw new Invalid(`a repeater's password has at most ${MAX_PASSWORD} characters`);
    return { action, args: { password: body.password }, says: "Log in" };
  }
  if (action === "change") {
    const settings = isObject(body.settings) ? Object.entries(body.settings) : [];
    if (!settings.length) throw new Invalid("there is nothing to change");
    for (const [name, value] of settings) {
      if (!Object.hasOwn(SETTINGS, name)) throw new Invalid(`unknown setting ${name.slice(0, 40)}`);
      if (!isPlain(value) || !SETTINGS[name][1](value)) throw new Invalid(`${SETTINGS[name][0]} must be ${SETTINGS[name][2]}`);
    }
    return { action, args: { settings: Object.fromEntries(settings) }, says: `Change ${settings.map(([name]) => SETTINGS[name][0]).join(", ")}` };
  }
  if (action === "command") {
    const command = isPlain(body.command) ? body.command.trim() : "";
    if (command.length < 2) throw new Invalid("the command is empty or holds control characters");
    if (Buffer.byteLength(command) > MAX_COMMAND) throw new Invalid(`the command is longer than ${MAX_COMMAND} bytes`);
    const never = NEVER.find(([pattern]) => pattern.test(command));
    if (never) throw new Invalid(`${never[1]} is not possible here`);
    const secret = command.match(/^(password|set\s+\S*(password|secret))\s/i);
    if (secret?.[1].toLowerCase() === "password" && Buffer.byteLength(command.slice(9)) > MAX_PASSWORD) throw new Invalid(`a repeater's password has at most ${MAX_PASSWORD} characters`);
    return { action, args: { command }, says: secret ? `${secret[1]} •••` : command };
  }
  throw new Invalid(`"action" must be login, change, command, ${Object.keys(LOOKS).join(", ")}`);
}

/** What was asked and answered lately, and which repeaters are logged in. */
export function createMemory() {
  const asked = new Map(); // id: {args, says, repeater, created, answer}
  const logins = new Map(); // "node repeater": {admin, until}
  const place = (node, repeater) => JSON.stringify([node, repeater]);
  return {
    keepMs: KEEP_MS,
    add: (id, request) => asked.set(id, request),
    get: (id) => asked.get(id),
    /** What the bridge needs, once. */
    take(id) {
      const args = asked.get(id)?.args;
      if (args) delete asked.get(id).args;
      return args;
    },
    forget(now, takeWithin) {
      for (const [id, request] of asked) {
        if (now - request.created > takeWithin) delete request.args;
        if (now - request.created > KEEP_MS) asked.delete(id);
      }
      for (const [key, login] of logins) if (login.until <= now) logins.delete(key);
    },
    answered(id, body, now) {
      const request = asked.get(id);
      if (!request) return;
      if (isObject(body.answer) && JSON.stringify(body.answer).length <= MAX_ANSWER) request.answer = body.answer;
      if (body.login === null) logins.delete(place(request.node, request.repeater));
      else if (isObject(body.login) && body.login.seconds > 0 && body.login.seconds <= 3600) {
        logins.set(place(request.node, request.repeater), { admin: body.login.admin === true, until: now.getTime() + body.login.seconds * 1000 });
      }
    },
    login(node, repeater, now) {
      const login = logins.get(place(node, repeater));
      return login && login.until > now ? login : undefined;
    },
  };
}
