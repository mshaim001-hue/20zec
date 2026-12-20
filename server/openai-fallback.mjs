import { gameTask, isRefundedUpstream } from './overpay.mjs';

const methods = ['generateSecret', 'answerQuestion', 'judgeGuess'];
const fail = code => Object.assign(new Error('OpenAI inference: ' + code), {code});

export function createOpenAI({ apiKey, model, reasoningEffort, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw fail('missing_key');
  if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(model)) throw fail('invalid_model');

  if (reasoningEffort && !['none','minimal','low'].includes(reasoningEffort)) throw fail('invalid_reasoning_effort');

  async function run(method, args) {
    const task = gameTask(method, args);
    const schema = {type:'object', properties:task.properties,
      required:Object.keys(task.properties), additionalProperties:false};
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await fetchImpl('https://api.openai.com/v1/responses', {
        method:'POST', redirect:'error', signal,
        headers:{Authorization:'Bearer ' + apiKey, 'Content-Type':'application/json'},
        body:JSON.stringify({model, store:false, max_output_tokens:256,
          instructions:task.instructions, input:JSON.stringify(task.input),
          ...(reasoningEffort ? {reasoning:{effort:reasoningEffort}} : {}),
          text:{format:{type:'json_schema', name:method, strict:true, schema}}}),
      });
    } catch {
      throw fail(signal.aborted ? 'timeout' : 'transport');
    }
    if (!response.ok) throw fail('request_failed');
    try {
      const body = await response.json();
      const messages = body.output.filter(item => item.type === 'message');
      const message = messages[0];
      if (body.status !== 'completed' || messages.length !== 1 || message.role !== 'assistant' ||
          message.status !== 'completed' || message.content?.length !== 1 ||
          message.content[0].type !== 'output_text') throw fail('incomplete');
      const parsed = JSON.parse(message.content[0].text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('shape');
      return task.parse(parsed);
    } catch {
      throw fail('invalid_output');
    }
  }
  return Object.fromEntries(methods.map(method => [method, args => run(method,args)]));
}

export function withOpenAIFallback(overpay, openai) {
  if (!overpay || !openai) return overpay;
  return Object.fromEntries(methods.map(method => [method, async ({beforeFallback, ...args}) => {
    try {
      return {...await overpay[method](args), provider:'overpay'};
    } catch (error) {
      if (!isRefundedUpstream(error)) throw error;
    }
    // Persist intent first. A lost OpenAI reply must not cause a second paid
    // request for the same operation. We do not assume OpenAI deduplicates it.
    if (typeof beforeFallback !== 'function') throw fail('missing_dispatch_guard');
    await beforeFallback();
    return {...await openai[method](args), provider:'openai'};
  }]));
}
