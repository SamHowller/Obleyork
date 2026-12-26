import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import handler from '../netlify/functions/registrar-consulta.mjs';
const secret = 'a'.repeat(64); // synthetic test credential, never deploy
const sourceId = '12345678-1234-1234-1234-123456789abc';
const pageId = 'abcdefab-1234-1234-1234-123456789abc';
process.env.OBLEYORK_MANYCHAT_SECRET_SHA256 = createHash('sha256').update(secret).digest('hex');
process.env.OBLEYORK_NOTION_TOKEN = 'synthetic-notion-token';
process.env.OBLEYORK_NOTION_DATA_SOURCE_ID = sourceId;
process.env.OBLEYORK_CRM_ENABLED = 'true';
const input = {contact_id:'123', last_reply:'instagram', interest:'Menú y precios', instagram:'demo.profile', tiktok:''};
function req(body=input, auth=secret, method='POST') {
  return new Request('https://example.test/api/consultas-manychat', {method, headers: {'Content-Type':'application/json', Authorization:'Bearer '+auth}, ...(method==='POST'?{body:JSON.stringify(body)}:{})});
}
test('fails closed on invalid auth and invalid data; no Notion calls', async () => {
  globalThis.fetch = () => {throw Error('unexpected call')};
  assert.equal((await handler(req(input, 'wrong'))).status, 401);
  assert.equal((await handler(req({...input,contact_id:'invalid'}))).status, 400);
  assert.equal((await handler(req(input,secret,'GET'))).status, 405);
  delete process.env.OBLEYORK_MANYCHAT_SECRET_SHA256;
  assert.equal((await handler(req())).status, 401); // deployed verifier cannot accept the synthetic key
  process.env.OBLEYORK_MANYCHAT_SECRET_SHA256=createHash('sha256').update(secret).digest('hex');
  process.env.OBLEYORK_CRM_ENABLED='false';
  assert.equal((await handler(req())).status, 503);
  process.env.OBLEYORK_CRM_ENABLED='true';
});
test('creates a consultation with no order/payment/amount fields; dedup lookup scoped to consultation', async () => {
  const calls=[];
  globalThis.fetch=async (url,opts)=>{ calls.push([url,opts.method,JSON.parse(opts.body)]); return Response.json(calls.length===1?{results:[]}:{id:pageId}); };
  assert.equal((await handler(req())).status, 201);
  assert.equal(calls[0][2].filter.and[0].rich_text.equals,'123');
  assert.equal(calls[0][2].filter.and[1].select.equals,'Consulta');
  const p=calls[1][2].properties;
  assert.equal(p.Estado.status.name,'Consulta');
  assert.equal(p.Cliente.rich_text[0].text.content,'@demo.profile');
  assert.equal(p['Canal de origen'].select.name,'Instagram');
  for (const k of ['Pago','Subtotal','Total confirmado','Productos y extras','WhatsApp','Referencia web']) assert.equal(p[k],undefined);
});
test('repeated contact updates only interest/activity; does not reset human state or order', async () => {
  const calls=[];
  globalThis.fetch=async (url,opts)=>{ calls.push([url,opts.method,JSON.parse(opts.body)]); return Response.json(calls.length===1?{results:[{id:pageId}]}:{id:pageId}); };
  assert.equal((await handler(req())).status,200);
  assert.equal(calls[1][1],'PATCH');
  assert.deepEqual(Object.keys(calls[1][2].properties).sort(),['Interés','Última actividad ManyChat'].sort());
});
test('unknown channel never guessed from message type and TikTok handle identified', async () => {
  let properties;
  globalThis.fetch=async (url,opts)=>{if(url.endsWith('/query'))return Response.json({results:[]}); properties=JSON.parse(opts.body).properties; return Response.json({id:pageId});};
  await handler(req({...input,last_reply:'text',instagram:'',tiktok:'demo_tiktok'}));
  assert.equal(properties['Canal de origen'].select.name,'TikTok');
  await handler(req({...input,last_reply:'text',instagram:'',tiktok:''}));
  assert.equal(properties['Canal de origen'].select.name,'Otro o desconocido');
});
test('query failure or existing duplicate never creates another entry',async ()=>{
  let calls=0;
  globalThis.fetch=async()=>{calls++; return new Response('',{status:403})};
  assert.equal((await handler(req())).status,502);
  assert.equal(calls,1);
  calls=0;
  globalThis.fetch=async()=>{calls++; return Response.json({results:[{id:pageId},{id:pageId}]})};
  assert.equal((await handler(req())).status,502);
  assert.equal(calls,1);
});
