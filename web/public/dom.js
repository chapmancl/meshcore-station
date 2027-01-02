export const $ = (id) => document.getElementById(id);

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) if (value !== undefined) node.setAttribute(name, value);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

export const postJson = (path, value) =>
  getJson(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });

export async function getJson(path, options) {
  // Nothing came back, or not from our server: say that, not the browser's own words.
  const silent = () => {
    throw Object.assign(new Error("The server is not answering"), { silent: true });
  };
  const response = await fetch(path, options).catch(silent);
  const body = await response.json().catch(silent);
  if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status });
  return body;
}
