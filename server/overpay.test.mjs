import assert from 'node:assert/strict';
import test from 'node:test';
import {createOverpay, normalizeSecret, OVERPAY_LISTING_ID} from './overpay.mjs';

const json = (body, status=200) => new Response(JSON.stringify(body), {status});
const id = '82b6f326-5795-483a-9841-35af14582de5';
function ready(description, overrides = {}) {
  return {data:{id, fulfillment_status:'delivered', delivered_content:JSON.stringify({
    description, model:'openai/gpt-5-mini', error:false,
    usage:{prompt_tokens:120,completion_tokens:20,total_tokens:140,cost:0.000123},
    charged_cents:0.0123, ...overrides,
  })}};
}
function api(responses, options) {
  const calls = [];
  const client = createOverpay({token:'fixture-not-a-real-key',pollMs:0,
    fetchImpl:async (url, init)=>{
      calls.push({url, init});
      const response = responses.shift();
      assert.ok(response, 'unexpected call');
      return response;
    },...options});
  return {client,calls};
}

test('places one capped idempotent order and polls until delivery', async () => {
  const {client,calls} = api([
    json({data:{id,fulfillment_status:'processing'},payment:{status:'fully_paid',amount_redeemed_cents:25}},201),
    json(ready('{"secret":"Sundial"}')),
  ]);
  const out = await client.generateSecret({requestId:'20zec-vault-1'});
  assert.equal(out.secret, 'Sundial');
  assert.deepEqual(out.receipt,{orderId:id,model:'openai/gpt-5-mini',promptTokens:120,completionTokens:20,totalTokens:140,billedUsdMicros:123});
  assert.equal(calls[0].url, 'https://overpay.com/api/v1/orders');
  assert.equal(calls[0].init.headers['Idempotency-Key'],'20zec-vault-1');
  assert.equal(calls[0].init.redirect,'error');
  const body=JSON.parse(calls[0].init.body);
  assert.equal(body.listing_id, OVERPAY_LISTING_ID);
  assert.equal(body.authorization_cents,25);
  assert.equal(body.pay,'merchant_credits');
  const note = JSON.parse(body.buyer_note);
  assert.equal(note.model,'openai/gpt-5-mini');
  assert.equal(note.max_tokens,1024);
  assert.deepEqual(note.messages.map(m=>m.role),['system','user']);
  assert.equal(calls[1].url, 'https://overpay.com/api/v1/orders/'+id);
});

test('returns a categorical answer and a separate semantic verdict', async () => {
  const {client} = api([json(ready('{"answer":"INVALID"}')),json(ready('{"correct":true}'))]);
  assert.equal((await client.answerQuestion({requestId:'question-0001',secret:'Sundial',question:'What is the name?'})).answer,'INVALID');
  assert.equal((await client.judgeGuess({requestId:'verdict-0001',secret:'Sundial',guess:'solar clock'})).correct,true);
});

test('records real bill from delivery despite malformed model output; reveals no text',async()=>{
  let captured;
  const {client} = api([json(ready('{"answer":"YES","secret":"Sundial"}'))],{onReceipt:r=>{captured=r;}});
  await assert.rejects(client.answerQuestion({requestId:'question-0002',secret:'Sundial',question:'Can it tell time?'}),
    err=>err.code==='invalid_model_output' && err.receipt.billedUsdMicros===123 && !err.message.includes('Sundial'));
  assert.equal(captured.orderId,id);
});

test('rejects refunded/failed order and preserves typed balance error',async()=>{
  const {client} = api([json({error:'private vendor detail',code:'insufficient_credits'},402)]);
  await assert.rejects(client.generateSecret({requestId:'vault-0003'}),
    err=>err.code==='insufficient_credits' && err.httpStatus===402 && !err.message.includes('vendor detail'));
});

test('does not count authorized or estimated cents as charged USD',async()=>{
  const {client} = api([json(ready('{"correct":true}',{charged_cents:undefined,usage:{prompt_tokens:120},estimated_cost_cents:25}))]);
  await assert.rejects(client.judgeGuess({requestId:'verdict-0002',secret:'Sundial',guess:'clock'}),{code:'missing_billing'});
});

test('protects against contradictory settled amounts',async()=>{
  const {client} = api([json(ready('{"correct":true}',{charged_cents:0.0125}))]);
  await assert.rejects(client.judgeGuess({requestId:'verdict-0003',secret:'Sundial',guess:'clock'}),{code:'inconsistent_billing'});
});

test('refuses unknown credentials and missing operation identifier before HTTP',async()=>{
  assert.throws(()=>createOverpay({token:''}),{code:'missing_token'});
  const {client,calls} = api([]);
  await assert.rejects(client.generateSecret({}),{code:'missing_request_id'});
  assert.equal(calls.length,0);
});


test('normalizes a short ASCII secret and rejects unsafe or overlong names', () => {
  assert.equal(normalizeSecret('  Solar  clock '), 'Solar clock');
  assert.equal(normalizeSecret('B-52'), 'B-52');
  assert.equal(normalizeSecret('A'.repeat(20)), 'A'.repeat(20));
  for (const value of ['A'.repeat(21), '123', 'solar\nclock', 'éclair', 'a / b', '- clock', 'a--b']) {
    assert.throws(() => normalizeSecret(value), {code:'invalid_secret'});
  }
});
test('invalid generated names never leave the adapter, but the settled cost is recorded', async () => {
  const {client} = api([json(ready(JSON.stringify({secret:'A'.repeat(21)})))]);
  await assert.rejects(client.generateSecret({requestId:'vault-long'}),
    err=>err.code==='invalid_model_output' && err.receipt.billedUsdMicros===123);
});
test('rejects unexpected answer taxonomy without exposing model text', async () => {
  const {client} = api([json(ready('{"answer":"NOT_APPLICABLE"}'))]);
  await assert.rejects(client.answerQuestion({requestId:'question-old',secret:'Sundial',question:'What?'}),
    err=>err.code==='invalid_model_output' && !err.message.includes('NOT_APPLICABLE'));
});
