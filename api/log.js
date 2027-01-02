// The read side of the radio log: newest first, searched and paged by the database.
const MAX_LIMIT = 500;
const MAX_TIME_MS = 15000;

const MESSAGES = ["direct_message", "channel_message"];
const SHOW = {
  messages: { kind: { $in: MESSAGES } },
  adverts: { "data.type": "advert" },
  other: { kind: { $nin: MESSAGES }, "data.type": { $ne: "advert" } },
};

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Query parameters to a MongoDB filter. Every word has to appear in the summary, sender or path. */
export function logQuery(params) {
  const and = [];
  const show = params.get("show");
  if (show && Object.hasOwn(SHOW, show)) and.push(SHOW[show]);
  for (const word of (params.get("q") ?? "").slice(0, 200).split(/\s+/).filter(Boolean)) {
    const like = { $regex: escape(word), $options: "i" };
    and.push({ $or: ["summary", "from", "kind", "node", "data.path"].map((field) => ({ [field]: like })) });
  }
  const whole = (name) => (/^\d{1,9}$/.test(params.get(name) ?? "") ? Number(params.get(name)) : 0);
  return {
    filter: and.length ? { $and: and } : {},
    limit: whole("limit") ? Math.min(whole("limit"), MAX_LIMIT) : 25,
    page: whole("page") || 1,
  };
}

/** Of the entries the filter gives, those listed before this one: newer ones, and at the same time those sorted first. */
const ahead = (filter, { _id, ts }) => ({ $and: [filter, { $or: [{ ts: { $gt: ts } }, { ts, _id: { $lt: _id } }] }] });

/** One page of the log. A page past the end gives the last one. ?entry=<id> gives the page that holds that entry. */
export async function readLog(collection, params) {
  const { filter, limit, page: asked } = logQuery(params);
  const total = await collection.countDocuments(filter, { maxTimeMS: MAX_TIME_MS });
  const pages = Math.max(1, Math.ceil(total / limit));
  const id = params.get("entry");
  const entry = id ? await collection.findOne({ _id: id }, { projection: { ts: 1 }, maxTimeMS: MAX_TIME_MS }) : null;
  const page = entry
    ? Math.floor((await collection.countDocuments(ahead(filter, entry), { maxTimeMS: MAX_TIME_MS })) / limit) + 1
    : Math.min(asked, pages);
  const found = await collection.find(filter, { maxTimeMS: MAX_TIME_MS })
    .sort({ ts: -1, _id: 1 }).skip((page - 1) * limit).limit(limit).toArray();
  return {
    now: Date.now(), total, page, pages,
    entries: found.map(({ _id, ts, ...rest }) => ({ id: String(_id), ts: ts.getTime(), ...rest })),
  };
}
