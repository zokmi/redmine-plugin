import test from 'node:test';
import assert from 'node:assert/strict';
import { createSiteRegistry, requestJson } from '../dist/sites.js';

function setup(limit) {
  const calls = [];
  const sites = new Map(['a','b'].map(name=>[name,{name,maxConcurrentQueries:limit}]));
  const registry = createSiteRegistry({sites},()=>({
    json(method,path) {
      const task = Promise.withResolvers();
      calls.push({path,...task});
      return task.promise;
    },
    close() {},
  }));
  const send = (path, signal, method='GET') => requestJson(registry.resolve().get(path[0]),method,path,{signal});
  return {registry,calls,send};
}

test('same site FIFO skips cancellations, continues after failure and leaves other sites and PUT independent', async () => {
  const {registry,calls,send} = setup();
  const ac = new AbortController();
  const first = send('a1'), cancelled = send('a2',ac.signal), third = send('a3'), fourth = send('a4');
  const other = send('b1'), write = send('a5',undefined,'PUT');
  ac.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  await assert.rejects(send('a6',ac.signal),{name:'AbortError'});
  assert.deepEqual(calls.map(c=>c.path),['a1','b1','a5']);
  calls[0].reject(new Error('failed'));
  await assert.rejects(first,/failed/);
  assert.equal(calls[3].path,'a3');
  assert.equal(calls.length,4);
  calls[3].resolve();
  await third;
  assert.equal(calls[4].path,'a4');
  calls.forEach(c=>c.resolve());
  await Promise.all([fourth,other,write]);
  registry.close();
});

test('configured capacity and shutdown reject pending work before dispatch', async () => {
  const {registry,calls,send} = setup(2);
  const first = send('a1'), second = send('a2'), third = send('a3'), fourth = send('a4');
  assert.equal(calls.length,2);
  registry.close();
  await Promise.all([third,fourth,send('a5')].map(p=>assert.rejects(p,{code:'closed'})));
  assert.equal(calls.length,2);
  calls.forEach(c=>c.resolve());
  await Promise.all([first,second]);
});
