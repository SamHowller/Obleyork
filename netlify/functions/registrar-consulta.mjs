import { createHash, timingSafeEqual } from 'node:crypto';

export const config = {
  path: '/api/consultas-manychat',
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip'] },
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inFlight = new Map();
const maxBytes = 4096;
const rich = content => ({ rich_text: [{ text: { content } }] });
const select = name => ({ select: { name } });
const reply = (status, result) => Response.json(result, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
function isAuthorized(request, configuredHash) {
  if (!/^[0-9a-f]{64}$/i.test(configuredHash || '')) return false;
  const match = /^Bearer ([0-9a-f]{64})$/i.exec(request.headers.get('authorization') || '');
  if (!match) return false;
  return timingSafeEqual(Buffer.from(configuredHash, 'hex'), createHash('sha256').update(match[1]).digest());
}
const handle = value => typeof value === 'string' && /^[A-Za-z0-9._]{1,100}$/.test(value.trim()) &&
  !['null', 'undefined', 'none'].includes(value.trim().toLowerCase()) ? value.trim() : '';
function parse(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const id = String(body.contact_id ?? '').trim();
  if (!/^\d{1,30}$/.test(id) || body.interest !== 'Menú y precios') return null;
  const ig = handle(body.instagram), tt = handle(body.tiktok);
  const last = String(body.last_reply ?? '').toLowerCase().trim();
  const channel = /^(instagram|ig)$/.test(last) ? 'Instagram' :
    /^(tiktok|tt)$/.test(last) ? 'TikTok' :
    ig && !tt ? 'Instagram' : tt && !ig ? 'TikTok' : 'Otro o desconocido';
  const username = channel === 'Instagram' ? ig : channel === 'TikTok' ? tt : ig || tt;
  return { id, interest: body.interest, channel, customer: username ? '@'+username : 'Contacto ManyChat '+id };
}

async function upsert(lead, dataSource, token) {
  const headers = { Authorization: 'Bearer ' + token, 'Notion-Version': '2025-09-03', 'Content-Type':'application/json' };
  const call = async (path, method, body) => fetch('https://api.notion.com/v1' + path, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });
  const existing = await call('/data_sources/' + dataSource + '/query', 'POST', {
    filter: { and: [
      { property: 'ID ManyChat', rich_text: { equals: lead.id }},
      { property: 'Tipo de registro', select: { equals: 'Consulta' }},
    ]}, page_size: 2,
  });
  if (!existing.ok) return null;
  const matches = (await existing.json()).results;
  if (!Array.isArray(matches) || matches.length > 1) return null;
  const now = { date: { start: new Date().toISOString() } };
  // Existing orders and a human's notes, status, price, and payment are never changed.
  if (matches.length === 1) {
    if (!uuid.test(matches[0].id || '')) return null;
    const updated = await call('/pages/' + matches[0].id, 'PATCH', {
      properties: { 'Última actividad ManyChat': now, 'Interés': rich(lead.interest) },
    });
    return updated.ok ? 'updated' : null;
  }
  const properties = {
    'Pedido': { title: [{ text: { content: 'Consulta · ' + lead.customer }}] },
    'Cliente': rich(lead.customer),
    'Tipo de registro': select('Consulta'),
    'Estado': { status: { name: 'Consulta' }},
    'Canal de origen': select(lead.channel),
    'ID ManyChat': rich(lead.id),
    'Interés': rich(lead.interest),
    'Última actividad ManyChat': now,
  };
  const inserted = await call('/pages', 'POST', {
    parent: { type: 'data_source_id', data_source_id: dataSource }, properties,
  });
  return inserted.ok ? 'created' : null;
}

export default async function handler(request) {
  if (request.method !== 'POST') return reply(405, { ok: false });
  // SHA-256 verifier only, never the bearer credential. Override through environment for rotation.
  const configuredHash = process.env.OBLEYORK_MANYCHAT_SECRET_SHA256 || 'c082a7d4f01546da52c1463d5ed62808e744ae1190ec728bcfeda6fb095ed47d';
  const token = process.env.OBLEYORK_NOTION_TOKEN;
  const dataSource = process.env.OBLEYORK_NOTION_DATA_SOURCE_ID;
  if (!configuredHash || process.env.OBLEYORK_CRM_ENABLED !== 'true' ||
      !token || !uuid.test(dataSource || '')) return reply(503, { ok: false });
  if (!isAuthorized(request, configuredHash)) return reply(401, { ok: false });
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return reply(415, { ok: false });
  }
  if (Number(request.headers.get('content-length')) > maxBytes) return reply(413, { ok: false });
  let body;
  try {
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > maxBytes) return reply(413, { ok: false });
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch { return reply(400, { ok: false }); }
  const lead = parse(body);
  if (!lead) return reply(400, { ok: false });
  if (!inFlight.has(lead.id)) {
    inFlight.set(lead.id, upsert(lead, dataSource, token)
      .catch(() => null).finally(() => inFlight.delete(lead.id)));
  }
  const result = await inFlight.get(lead.id);
  return result ? reply(result === 'created' ? 201 : 200, { ok: true, result }) : reply(502, { ok: false });
}
