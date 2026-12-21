import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStreamRequest, toStreamRequest } from '../lib/stremio';

test('filme só no TMDB (sem ID do IMDb): o pedido segue com "tmdb:<id>" em vez de sair vazio', () => {
  const incoming = parseStreamRequest('movie', 'tmdb:420446.json')!;
  const req = toStreamRequest(incoming, null);
  assert.equal(req.titleId, 'tmdb:420446');
  assert.equal(req.stremioId, 'tmdb:420446');
});

test('episódio só no TMDB: "tmdb:<id>:T:E"', () => {
  const incoming = parseStreamRequest('series', 'tmdb%3A67809%3A1%3A2.json')!;
  const req = toStreamRequest(incoming, null);
  assert.equal(req.stremioId, 'tmdb:67809:1:2');
  assert.equal(req.season, 1);
  assert.equal(req.episode, 2);
});

test('com ID do IMDb, ele continua sendo o usado', () => {
  const incoming = parseStreamRequest('series', 'tmdb:67809:1:1')!;
  assert.equal(toStreamRequest(incoming, 'tt12987664').stremioId, 'tt12987664:1:1');
});
