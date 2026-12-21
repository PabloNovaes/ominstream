import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickRating } from '../lib/meta';

test('nota: TMDB com votos suficientes vale', () => {
  assert.equal(pickRating({ average: 8.46, count: 17000 }, '9.2'), '8.5');
});

test('nota: TMDB sem votos usa a do IMDb ("Mundo Bita": 0 votos, 8.1 no IMDb)', () => {
  assert.equal(pickRating({ average: 0, count: 0 }, '8.1'), '8.1');
  assert.equal(pickRating({ average: 6, count: 8 }, '7.4'), '7.4');
});

test('nota: um voto só não vira nota; com 5+ votos e sem IMDb, vale a do TMDB', () => {
  assert.equal(pickRating({ average: 9, count: 1 }), undefined);
  assert.equal(pickRating({ average: 7.25, count: 6 }), '7.3');
  assert.equal(pickRating({ average: 0, count: 0 }), undefined);
});
