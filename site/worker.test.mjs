import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.mjs';

for (const [agent, expected] of [['curl/8.7.1', '/install.sh'], ['Wget/1.21', '/install.sh'], ['HTTPie/3.2', '/install.sh'], ['Mozilla/5.0', '/'], ['', '/'], ['Mozilla mentioning curl/8', '/']]) {
  test(`root chooses the right asset for ${agent || 'no agent'}`, async () => {
    let seen;
    const env = { ASSETS: { fetch: async req => { seen = req; return new Response('fixture', {headers:{'Content-Type':'text/html'}}); } } };
    const result = await worker.fetch(new Request('https://permanent.sh/', {headers:{'User-Agent':agent}}), env);
    assert.equal(new URL(seen.url).pathname, expected);
    assert.equal(result.headers.get('Vary'), 'User-Agent');
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.equal(result.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(result.headers.get('Content-Type'), expected === '/' ? 'text/html' : 'text/x-shellscript; charset=utf-8');
    assert.equal(await result.text(), 'fixture');
  });
}

test('HEAD keeps its method; non-root requests and POST pass through unchanged', async () => {
  for (const [method, path] of [['HEAD','/'], ['GET','/install'], ['GET','/releases'], ['POST','/']]) {
    const request = new Request(`https://permanent.sh${path}`, {method,headers:{'User-Agent':'curl/8.7.1'}});
    let seen;
    const result = await worker.fetch(request, {ASSETS:{fetch:async req => {seen=req;return new Response(null,{status:200});}}});
    assert.equal(seen.method, method);
    assert.equal(new URL(seen.url).pathname, method === 'HEAD' ? '/install.sh' : path);
    if (method !== 'HEAD') assert.equal(seen, request);
    assert.equal(await result.text(), '');
  }
});
