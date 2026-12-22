const channels = new Map([
  ["instagram", "Instagram"], ["tiktok", "TikTok"], ["whatsapp", "WhatsApp"],
  ["web", "Web directa"], ["unknown", "Otro o desconocido"],
]);
const MENU_ORIGIN = "https://obleyorkmenu.netlify.app";
const MAX_BYTES = 12288;
const inFlight = new Map();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const respond = (status, result, origin) => {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Vary": "Origin" };
  if (origin === MENU_ORIGIN) headers["Access-Control-Allow-Origin"] = MENU_ORIGIN;
  return Response.json(result, { status, headers });
};
const rich = (content) => ({ rich_text: [{ text: { content } }] });
const selects = (name) => ({ select: { name } });
const clean = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

export const config = {
  path: "/api/solicitudes-pedido",
  rateLimit: { windowLimit: 8, windowSize: 60, aggregateBy: ["ip"] },
};

function toProperties(order, site) {
  if (typeof order !== "object" || order === null || !uuid.test(order.reference || "") ||
      !["delivery", "pickup"].includes(order.method) || !channels.has(order.source) ||
      !Number.isInteger(order.subtotalCents) || order.subtotalCents < 0 || order.subtotalCents > 250000) return null;
  const customer = clean(order.customer, 120);
  const products = clean(order.products, 1950);
  if (!customer || !products) return null;
  const properties = {
    "Pedido": { title: [{ text: { content: "Pedido web · " + customer } }] },
    "Cliente": rich(customer),
    "Referencia web": rich(order.reference),
    "Estado": { status: { name: "Por confirmar" } },
    "Canal de origen": selects(channels.get(order.source)),
    "Sitio de conversión": selects(site),
    "Modalidad": selects(order.method === "delivery" ? "Delivery" : "Pick-up"),
    "Productos y extras": rich(products),
    "Subtotal": { number: order.subtotalCents / 100 },
    "Pago": selects("Pendiente"),
  };
  if (order.date !== null && order.date !== undefined) {
    if (typeof order.date !== "string" || !validDate(order.date)) return null;
    properties["Fecha de entrega o retiro"] = { date: { start: order.date } };
  }
  const time = clean(order.requestedTime, 30);
  if (time) properties["Notas internas"] = rich("Día/hora solicitados: " + time + ". Confirmar en WhatsApp.");
  return properties;
}

async function save(reference, properties, dataSource, token) {
  const headers = { Authorization: "Bearer " + token, "Notion-Version": "2025-09-03", "Content-Type": "application/json" };
  const call = (path, data) => fetch("https://api.notion.com/v1" + path, {
    method: "POST", headers, body: JSON.stringify(data), signal: AbortSignal.timeout(4000),
  });
  const existing = await call("/data_sources/" + dataSource + "/query", {
    filter: { property: "Referencia web", rich_text: { equals: reference } }, page_size: 1,
  });
  if (!existing.ok) { console.warn("CRM Notion query failed", existing.status); return null; }
  const matches = (await existing.json()).results;
  if (!Array.isArray(matches)) return null;
  if (matches.length) return false;
  const inserted = await call("/pages", {
    parent: { type: "data_source_id", data_source_id: dataSource }, properties,
  });
  if (!inserted.ok) console.warn("CRM Notion insert failed", inserted.status);
  return inserted.ok ? true : null;
}

export default async function handler(request) {
  const origin = request.headers.get("origin");
  const isMenu = origin === MENU_ORIGIN;
  const reply = (status, result) => respond(status, result, origin);
  if ((origin && origin !== new URL(request.url).origin && !isMenu) ||
      (request.headers.get("sec-fetch-site") === "cross-site" && !isMenu)) return reply(403, { ok: false });
  if (request.method === "OPTIONS" && isMenu && request.headers.get("access-control-request-method") === "POST") {
    return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": MENU_ORIGIN,
      "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Vary": "Origin" } });
  }
  if (request.method !== "POST") return reply(405, { ok: false });
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    return reply(415, { ok: false });
  }
  const token = process.env.OBLEYORK_NOTION_TOKEN;
  const dataSource = process.env.OBLEYORK_NOTION_DATA_SOURCE_ID;
  if (process.env.OBLEYORK_CRM_ENABLED !== "true" || !token || !uuid.test(dataSource || "")) {
    return reply(503, { ok: false });
  }
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return reply(413, { ok: false });
  let order;
  try {
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BYTES) return reply(413, { ok: false });
    order = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return reply(400, { ok: false });
  }
  const properties = toProperties(order, isMenu ? "Menú digital" : "obleyork.com");
  if (!properties) return reply(400, { ok: false });
  const reference = order.reference;
  // In-flight retries in one instance share a promise; Notion lookup also catches
  // completed retries. Notion does not enforce unique properties across instances.
  if (!inFlight.has(reference)) {
    inFlight.set(reference, save(reference, properties, dataSource, token)
      .catch((error) => { console.warn("CRM Notion request failed", error?.name || "Error"); return null; }).finally(() => inFlight.delete(reference)));
  }
  const saved = await inFlight.get(reference);
  return saved === null ? reply(502, { ok: false }) : reply(saved ? 201 : 200, { ok: true });
}
