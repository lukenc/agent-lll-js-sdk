// Hand-recorded OpenAI Chat Completions compatibility fixtures.
//
// Keep expected request bodies as literal strings. Deriving them with
// JSON.stringify in the tests would hide property-order or field-presence
// regressions during the protocol-adapter refactor.

export const GOLDEN_URL = 'https://api.openai.com/v1/chat/completions'
export const GOLDEN_API_KEY = 'sk-openai-golden'

export const GOLDEN_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  Authorization: `Bearer ${GOLDEN_API_KEY}`,
})

const LOOKUP_TOOL_CALL = {
  id: 'call_lookup_1',
  type: 'function',
  function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' },
}

const RENDER_TOOL_CALL = {
  id: 'call_render_1',
  type: 'function',
  function: { name: 'render_chart', arguments: '{"series":"sales"}' },
}

export const OPENAI_SYNC_GOLDENS = Object.freeze({
  plaintext: {
    inputBody: {
      model: 'gpt-golden-text',
      messages: [{ role: 'user', content: 'Reply with hello.' }],
    },
    expectedRequestBytes: '{"model":"gpt-golden-text","messages":[{"role":"user","content":"Reply with hello."}],"stream":false}',
    providerResponse: {
      id: 'chatcmpl-golden-text',
      object: 'chat.completion',
      created: 1700000000,
      model: 'gpt-golden-text-2026-01-01',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'hello' },
        finish_reason: 'stop',
        logprobs: null,
      }],
      usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
    },
  },

  tools: {
    inputBody: {
      model: 'gpt-golden-tools',
      messages: [{ role: 'user', content: 'Check the weather in Paris.' }],
      tools: [{
        type: 'function',
        function: {
          name: 'lookup_weather',
          description: 'Look up weather by city.',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      }],
      tool_choice: 'auto',
    },
    expectedRequestBytes: '{"model":"gpt-golden-tools","messages":[{"role":"user","content":"Check the weather in Paris."}],"tools":[{"type":"function","function":{"name":"lookup_weather","description":"Look up weather by city.","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}],"tool_choice":"auto","stream":false}',
    providerResponse: {
      id: 'chatcmpl-golden-tools',
      object: 'chat.completion',
      created: 1700000001,
      model: 'gpt-golden-tools-2026-01-01',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: null, tool_calls: [LOOKUP_TOOL_CALL] },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 31, completion_tokens: 12, total_tokens: 43 },
    },
  },

  reasoningEcho: {
    // This is the canonical history immediately before the existing
    // fillReasoningEcho projection. The second assistant tool turn receives
    // the empty reasoning_content field only on the request copy.
    sourceBody: {
      model: 'gpt-golden-reasoning',
      messages: [
        { role: 'user', content: 'Compare two cities.' },
        {
          role: 'assistant',
          content: null,
          reasoning_content: 'I should inspect Paris first.',
          tool_calls: [LOOKUP_TOOL_CALL],
        },
        { role: 'tool', tool_call_id: 'call_lookup_1', content: 'Paris: sunny' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_lookup_2',
            type: 'function',
            function: { name: 'lookup_weather', arguments: '{"city":"Berlin"}' },
          }],
        },
      ],
    },
    expectedProjectedMessages: [
      { role: 'user', content: 'Compare two cities.' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'I should inspect Paris first.',
        tool_calls: [LOOKUP_TOOL_CALL],
      },
      { role: 'tool', tool_call_id: 'call_lookup_1', content: 'Paris: sunny' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_lookup_2',
          type: 'function',
          function: { name: 'lookup_weather', arguments: '{"city":"Berlin"}' },
        }],
        reasoning_content: '',
      },
    ],
    expectedRequestBytes: '{"model":"gpt-golden-reasoning","messages":[{"role":"user","content":"Compare two cities."},{"role":"assistant","content":null,"reasoning_content":"I should inspect Paris first.","tool_calls":[{"id":"call_lookup_1","type":"function","function":{"name":"lookup_weather","arguments":"{\\"city\\":\\"Paris\\"}"}}]},{"role":"tool","tool_call_id":"call_lookup_1","content":"Paris: sunny"},{"role":"assistant","content":null,"tool_calls":[{"id":"call_lookup_2","type":"function","function":{"name":"lookup_weather","arguments":"{\\"city\\":\\"Berlin\\"}"}}],"reasoning_content":""}],"stream":false}',
    providerResponse: {
      id: 'chatcmpl-golden-reasoning',
      object: 'chat.completion',
      created: 1700000002,
      model: 'gpt-golden-reasoning-2026-01-01',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'Paris is sunnier.',
          reasoning_content: 'The observations are sufficient.',
        },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 52, completion_tokens: 8, total_tokens: 60 },
    },
  },

  toolImage: {
    // This is memory shape before the existing toWireMessages projection.
    sourceBody: {
      model: 'gpt-golden-vision',
      messages: [
        { role: 'user', content: 'Render the sales chart.' },
        { role: 'assistant', content: null, tool_calls: [RENDER_TOOL_CALL] },
        {
          role: 'tool',
          tool_call_id: 'call_render_1',
          content: [
            { type: 'text', text: 'chart ready' },
            {
              type: 'image_url',
              image_url: { url: 'https://example.test/chart.png', detail: 'high' },
            },
          ],
        },
        { role: 'user', content: 'Which bar is highest?' },
      ],
    },
    expectedProjectedMessages: [
      { role: 'user', content: 'Render the sales chart.' },
      { role: 'assistant', content: null, tool_calls: [RENDER_TOOL_CALL] },
      { role: 'tool', tool_call_id: 'call_render_1', content: 'chart ready' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image(s) from tool result:' },
          {
            type: 'image_url',
            image_url: { url: 'https://example.test/chart.png', detail: 'high' },
          },
        ],
      },
      { role: 'user', content: 'Which bar is highest?' },
    ],
    expectedRequestBytes: '{"model":"gpt-golden-vision","messages":[{"role":"user","content":"Render the sales chart."},{"role":"assistant","content":null,"tool_calls":[{"id":"call_render_1","type":"function","function":{"name":"render_chart","arguments":"{\\"series\\":\\"sales\\"}"}}]},{"role":"tool","tool_call_id":"call_render_1","content":"chart ready"},{"role":"user","content":[{"type":"text","text":"Attached image(s) from tool result:"},{"type":"image_url","image_url":{"url":"https://example.test/chart.png","detail":"high"}}]},{"role":"user","content":"Which bar is highest?"}],"stream":false}',
    providerResponse: {
      id: 'chatcmpl-golden-vision',
      object: 'chat.completion',
      created: 1700000003,
      model: 'gpt-golden-vision-2026-01-01',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'The blue bar is highest.' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 211, completion_tokens: 7, total_tokens: 218 },
    },
  },

  explicitMaxTokens: {
    inputBody: {
      model: 'gpt-golden-limit',
      messages: [{ role: 'user', content: 'Be brief.' }],
      max_tokens: 37,
    },
    expectedRequestBytes: '{"model":"gpt-golden-limit","messages":[{"role":"user","content":"Be brief."}],"max_tokens":37,"stream":false}',
    providerResponse: {
      id: 'chatcmpl-golden-limit',
      object: 'chat.completion',
      created: 1700000004,
      model: 'gpt-golden-limit-2026-01-01',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Brief.' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    },
  },
})

export const OPENAI_STREAM_GOLDEN = Object.freeze({
  inputBody: {
    model: 'gpt-golden-stream',
    messages: [{ role: 'user', content: 'Use the weather tool.' }],
    stream_options: { include_reasoning: true },
  },
  expectedRequestBytes: '{"model":"gpt-golden-stream","messages":[{"role":"user","content":"Use the weather tool."}],"stream_options":{"include_reasoning":true,"include_usage":true},"stream":true}',
  sseLines: [
    'data: {"id":"chatcmpl-golden-stream","object":"chat.completion.chunk","created":1700000005,"model":"gpt-golden-stream-2026-01-01","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Need weather. ","content":"Checking "},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-golden-stream","object":"chat.completion.chunk","created":1700000005,"model":"gpt-golden-stream-2026-01-01","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_stream_weather","type":"function","function":{"name":"lookup_weather","arguments":"{\\"city\\":\\"Paris\\"}"}}]},"finish_reason":null}]}',
    'data: {"id":"chatcmpl-golden-stream","object":"chat.completion.chunk","created":1700000005,"model":"gpt-golden-stream-2026-01-01","choices":[],"usage":{"prompt_tokens":42,"completion_tokens":13,"total_tokens":55,"prompt_tokens_details":{"cached_tokens":7},"completion_tokens_details":{"reasoning_tokens":5}}}',
    'data: {"id":"chatcmpl-golden-stream","object":"chat.completion.chunk","created":1700000005,"model":"gpt-golden-stream-2026-01-01","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    'data: [DONE]',
  ],
  expectedUsage: {
    input_tokens: 42,
    output_tokens: 13,
    cached_tokens: 7,
    reasoning_tokens: 5,
  },
  expectedEvents: [
    { type: 'reasoning', content: 'Need weather. ' },
    { type: 'delta', content: 'Checking ' },
    {
      type: 'tool_call',
      index: 0,
      toolCall: {
        id: 'call_stream_weather',
        type: 'function',
        name: 'lookup_weather',
        arguments: '{"city":"Paris"}',
      },
    },
    {
      type: 'usage',
      usage: {
        input_tokens: 42,
        output_tokens: 13,
        cached_tokens: 7,
        reasoning_tokens: 5,
      },
    },
    {
      type: 'done',
      response: {
        choices: [{
          message: {
            content: 'Checking ',
            reasoning_content: 'Need weather. ',
            tool_calls: [{
              id: 'call_stream_weather',
              type: 'function',
              function: { name: 'lookup_weather', arguments: '{"city":"Paris"}' },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: {
          input_tokens: 42,
          output_tokens: 13,
          cached_tokens: 7,
          reasoning_tokens: 5,
        },
      },
    },
  ],
  expectedCallbacks: {
    deltas: ['Checking '],
    reasoning: ['Need weather. '],
    toolCalls: [[0, {
      id: 'call_stream_weather',
      type: 'function',
      name: 'lookup_weather',
      arguments: '{"city":"Paris"}',
    }]],
  },
})

export const OPENAI_TOLERANT_STREAM_GOLDEN = Object.freeze({
  inputBody: {
    model: 'gpt-golden-tolerant',
    messages: [{ role: 'user', content: 'Return a partial response.' }],
    stream_options: { include_usage: false },
  },
  expectedRequestBytes: '{"model":"gpt-golden-tolerant","messages":[{"role":"user","content":"Return a partial response."}],"stream_options":{"include_usage":false},"stream":true}',
  sseLines: [
    'data: {"model":"gpt-golden-tolerant-2026-01-01","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}',
  ],
  expectedEvents: [
    { type: 'delta', content: 'partial' },
    {
      type: 'done',
      response: {
        choices: [{ message: { content: 'partial' }, finish_reason: null }],
        usage: {
          input_tokens: null,
          output_tokens: null,
          cached_tokens: null,
          reasoning_tokens: null,
        },
      },
    },
  ],
})

export const OPENAI_INCOMPLETE_STREAM_GOLDEN = Object.freeze({
  inputBody: {
    model: 'gpt-golden-incomplete',
    messages: [{ role: 'user', content: 'Start but do not finish.' }],
  },
  expectedRequestBytes: '{"model":"gpt-golden-incomplete","messages":[{"role":"user","content":"Start but do not finish."}],"stream":true,"stream_options":{"include_usage":true}}',
  sseLines: [
    'data: {"model":"gpt-golden-incomplete-2026-01-01","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}',
  ],
  expectedDeliveredEvents: [{ type: 'delta', content: 'partial' }],
  expectedError: {
    name: 'LlmStreamIncompleteError',
    message: 'LLM stream ended prematurely: no finish_reason received after 1 chunk(s), 7 char(s) of partial content. The connection was likely cut by the server or a proxy — retry the request. If your provider legitimately omits finish_reason, pass { validateStreamCompletion: false } to the Agent (or validateCompletion: false to streamChatIter).',
    chunkCount: 1,
    partialContentLength: 7,
  },
})

export const OPENAI_HTTP_ERROR_GOLDEN = Object.freeze({
  inputBody: {
    model: 'gpt-golden-error',
    messages: [{ role: 'user', content: 'This request should fail.' }],
  },
  expectedSyncRequestBytes: '{"model":"gpt-golden-error","messages":[{"role":"user","content":"This request should fail."}],"stream":false}',
  expectedStreamRequestBytes: '{"model":"gpt-golden-error","messages":[{"role":"user","content":"This request should fail."}],"stream":true,"stream_options":{"include_usage":true}}',
  status: 401,
  responseBody: '{"error":{"message":"bad key","type":"invalid_request_error"}}',
  responseHeaders: { 'content-type': 'application/json', 'request-id': 'req_golden_error' },
  expectedError: {
    name: 'Error',
    message: 'LLM API error 401: {"error":{"message":"bad key","type":"invalid_request_error"}}',
    status: 401,
    body: '{"error":{"message":"bad key","type":"invalid_request_error"}}',
    headers: { 'content-type': 'application/json', 'request-id': 'req_golden_error' },
  },
})

export const OPENAI_RETRY_GOLDEN = Object.freeze({
  inputBody: {
    model: 'gpt-golden-retry',
    messages: [{ role: 'user', content: 'Retry once.' }],
  },
  expectedRequestBytes: '{"model":"gpt-golden-retry","messages":[{"role":"user","content":"Retry once."}],"stream":false}',
  firstResponse: {
    status: 429,
    body: '{"error":{"message":"rate limited","type":"rate_limit_error"}}',
    headers: { 'retry-after-ms': '0', 'request-id': 'req_retry_1' },
  },
  providerResponse: {
    id: 'chatcmpl-golden-retry',
    object: 'chat.completion',
    created: 1700000006,
    model: 'gpt-golden-retry-2026-01-01',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'Retried.' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
  },
})
