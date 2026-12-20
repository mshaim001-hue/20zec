import test from 'node:test';
import assert from 'node:assert/strict';
import { createOverpay } from './overpay.mjs';
import { createOpenAI, withOpenAIFallback } from './openai-fallback.mjs';

const reply = (data, status=200) => Response.json(data,{status});
const order = {id:'fixture-order', fulfillment_status:'rejected', refund_status:'refunded',
  captured_cents:0, rejection:{reason_code:'upstream_unavailable'}};
const refused = () => reply({data:order});
const completed = output => reply({status:'completed',output:[{
  type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:JSON.stringify(output)}],
}]});
function harness(primary, backup) {
  const calls=[];
  const overpay=createOverpay({token:'overpay-fixture',model:'fixture-model',maxTokens:256,fallbacks:[],
    fetchImpl: async () => { calls.push('overpay'); return primary(); }});
  const openai=createOpenAI({apiKey:'fixture',model:'fixture-model',
    fetchImpl: async (url, init) => { calls.push('openai'); return backup(url,init); }});
  return {client:withOpenAIFallback(overpay,openai),guard:()=>calls.push('guard'),calls};
}

test('uses real adapter request shape only after verified zero-capture upstream refund', async () => {
  const h=harness(refused,(url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,'Bearer fixture');
    const body=JSON.parse(init.body);
    assert.equal(body.store,false);
    assert.equal(body.max_output_tokens,256);
    assert.equal(body.text.format.strict,true);
    assert.deepEqual(body.text.format.schema.required,['answer']);
    assert.deepEqual(JSON.parse(body.input),{secret:'Sundial',question:'Does it tell time?'});
    return completed({answer:'YES'});
  });
  assert.deepEqual(await h.client.answerQuestion({requestId:'fixture-ask',secret:'Sundial',
    question:'Does it tell time?',beforeFallback:h.guard}), {answer:'YES',provider:'openai'});
  assert.deepEqual(h.calls,['overpay','guard','openai']);
});

test('leaves a successful primary on Overpay and preserves its verified receipt', async () => {
  const h=harness(()=>reply({data:{id:'fixture-delivery',fulfillment_status:'delivered',
    delivered_content:JSON.stringify({description:'{"answer":"NO"}',charged_cents:1,usage:{total_tokens:10}})}}),
    ()=>assert.fail('unexpected backup'));
  const answer=await h.client.answerQuestion({requestId:'fixture-ask',secret:'Sundial',question:'Is it alive?',beforeFallback:h.guard});
  assert.equal(answer.provider,'overpay');
  assert.equal(answer.receipt.billedUsdMicros,10_000);
  assert.deepEqual(h.calls,['overpay']);
});

test('does not fall back on a forged HTTP reason, capture, missing refund, or unknown transport',async()=>{
  for(const [primary, code] of [
    [()=>reply({code:'upstream_refunded'},502),'upstream_refunded'],
    [()=>reply({data:{...order,captured_cents:1}}),'order_not_delivered'],
    [()=>reply({data:{...order,refund_status:'pending'}}),'order_not_delivered'],
    [()=>{throw Error('network down');},'transport'],
  ]) {
    const h=harness(primary,()=>assert.fail('unexpected backup'));
    await assert.rejects(h.client.generateSecret({requestId:'fixture-gen',beforeFallback:h.guard}),{code});
    assert.deepEqual(h.calls,['overpay']);
  }
});

test('validates generated category and guess verdict with separate schemas',async()=>{
  const values=[{secret:'Sundial',category:'OBJECT'},{correct:false}];
  const h=harness(refused,()=>completed(values.shift()));
  assert.deepEqual(await h.client.generateSecret({requestId:'fixture-gen',beforeFallback:h.guard}),
    {secret:'Sundial',category:'OBJECT',provider:'openai'});
  assert.deepEqual(await h.client.judgeGuess({requestId:'fixture-guess',secret:'Sundial',guess:'Clock',beforeFallback:h.guard}),
    {correct:false,provider:'openai'});
});

test('invalid category, extra answer fields, and refusal do not pass or expose the response',async()=>{
  for (const backup of [
    ()=>completed({secret:'Sundial',category:'CLOCK'}),
    ()=>completed({secret:'Sundial',category:'OBJECT',reason:'not public'}),
    ()=>reply({status:'completed',output:[{type:'message',role:'assistant',status:'completed',
      content:[{type:'refusal',refusal:'private details'}]}]}),
  ]) {
    const h=harness(refused,backup);
    await assert.rejects(h.client.generateSecret({requestId:'fixture-gen',beforeFallback:h.guard}),
      error=>error.code==='invalid_output'&&!error.message.includes('Sundial'));
  }
});
