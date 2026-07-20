import assert from 'node:assert/strict';
import test from 'node:test';
import { searchWeb, WebSearchError } from '../src/web-search.js';

const fixture = `
  <div class="result">
    <h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fcats%3Fx%3D1&amp;rut=ignored">Cats &amp; Dogs &#x1f63a;</a></h2>
    <a class="result__snippet">First &lt;result&gt; &#39;quoted&#39; &amp; useful.</a>
  </div>
  <div class="result">
    <a href="https://example.com/cats?x=1#duplicate" class="result__a">Duplicate</a>
    <div class="result__snippet">Ignored duplicate.</div>
  </div>
  <div class="result">
    <a href="javascript:alert(1)" class="result__a">Unsafe</a>
    <span class="result__snippet">Ignored protocol.</span>
  </div>
  <div class="result">
    <a href="http://insecure.example/" class="result__a">Insecure</a>
    <span class="result__snippet">Ignored insecure result.</span>
  </div>
  ${Array.from(
    { length: 6 },
    (_, index) => `
      <div class="result">
        <a data-id="${index}" class="foo result__a bar" href="https://result${index}.example/path?a=1&amp;b=2">
          Result <strong>${index}</strong>
        </a>
        <div class="result__snippet">Snippet&nbsp;${index}</div>
      </div>`,
  ).join('')}
`;

function fetchHtml(html, init = {}) {
  return async () => new Response(html, init);
}

test('parses, decodes, unwraps, deduplicates, and limits results', async () => {
  const results = await searchWeb('cats & dogs', { fetch: fetchHtml(fixture) });

  assert.equal(results.length, 5);
  assert.deepEqual(results[0], {
    title: 'Cats & Dogs 😺',
    url: 'https://example.com/cats?x=1',
    snippet: "First <result> 'quoted' & useful.",
  });
  assert.deepEqual(results[1], {
    title: 'Result 0',
    url: 'https://result0.example/path?a=1&b=2',
    snippet: 'Snippet 0',
  });
  assert(results.every(({ url }) => url.startsWith('https://')));
});

test('returns an empty list when no results are present', async () => {
  assert.deepEqual(
    await searchWeb('nothing', {
      fetch: fetchHtml('<html><p>No results.</p></html>'),
    }),
    [],
  );
});

test('uses headers accepted by the public HTML search endpoint', async () => {
  let request;
  await searchWeb('test', {
    fetch: async (url, options) => {
      request = { url, options };
      return new Response('');
    },
  });

  assert.match(request.options.headers['User-Agent'], /^Mozilla\/5\.0/u);
  assert.equal(request.options.headers.Accept, 'text/html');
  assert.match(request.url, /[?&]q=test(?:&|$)/u);
});

test('reports HTTP failures without exposing response content', async () => {
  await assert.rejects(
    searchWeb('test', {
      fetch: fetchHtml('secret upstream failure', { status: 503 }),
    }),
    (error) =>
      error instanceof WebSearchError &&
      error.code === 'HTTP_ERROR' &&
      !error.message.includes('secret'),
  );
});

test('rejects oversized streamed responses', async () => {
  await assert.rejects(
    searchWeb('test', {
      fetch: fetchHtml('x'.repeat(65)),
      maxBytes: 64,
    }),
    (error) =>
      error instanceof WebSearchError &&
      error.code === 'RESPONSE_TOO_LARGE',
  );
});

test('aborts timed-out requests with a safe error', async () => {
  const stalledFetch = (_url, { signal }) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  await assert.rejects(
    searchWeb('test', { fetch: stalledFetch, timeoutMs: 5 }),
    (error) =>
      error instanceof WebSearchError &&
      error.code === 'TIMEOUT' &&
      !error.message.includes('test'),
  );
});

test('supports cancellation from the caller', async () => {
  const controller = new AbortController();
  const stalledFetch = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const pending = searchWeb('test', {
    fetch: stalledFetch,
    signal: controller.signal,
  });

  controller.abort();

  await assert.rejects(pending, {
    name: 'WebSearchError',
    code: 'CANCELLED',
  });
});

test('rejects missing and overlong queries before fetching', async () => {
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    return new Response('');
  };

  await assert.rejects(searchWeb(' ', { fetch }), { code: 'INVALID_QUERY' });
  await assert.rejects(searchWeb('x'.repeat(301), { fetch }), {
    code: 'INVALID_QUERY',
  });
  assert.equal(calls, 0);
});
