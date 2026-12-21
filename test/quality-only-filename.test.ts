import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from '../lib/sources/normalize';
import { matchesEpisode, matchesLooseEpisode } from '../lib/match';

const FENIX = { name: 'FenixFlix', url: 'https://fenix.example/manifest.json', weight: 1, trustLanguageTags: true };

// Como o FenixFlix devolve um episódio: filename é só a resolução
const fenixEpisode = {
  name: 'FenixFlix 1080p',
  title: '🐦‍🔥 Mundo Bita\n⏸️ T01 EP01\n🇧🇷 Dublado\n⚡ Zeus',
  url: 'https://stream.fenix.example/ff/r/abc',
  behaviorHints: { notWebReady: true, filename: '1080p' },
};

test('filename que é só a resolução ("1080p") não vale como nome de arquivo', () => {
  const [c] = normalize([{ source: FENIX, streams: [fenixEpisode], ms: 0 }]);
  assert.equal(c.filename, undefined);
  assert.equal(c.resolution, 1080);
});

test('episódio do FenixFlix passa nos filtros de série (antes "108" virava o número do episódio)', () => {
  const [c] = normalize([{ source: FENIX, streams: [fenixEpisode], ms: 0 }]);
  assert.equal(matchesEpisode(c.filename, 1, 1), true);
  assert.equal(matchesLooseEpisode(c.filename, 1, 1, [], c.rawText), true);
});

test('nome de arquivo de verdade continua sendo usado', () => {
  const stream = { ...fenixEpisode, behaviorHints: { filename: 'Mundo.Bita.S01E02.1080p.WEB-DL.mkv' } };
  const [c] = normalize([{ source: FENIX, streams: [stream], ms: 0 }]);
  assert.equal(c.filename, 'Mundo.Bita.S01E02.1080p.WEB-DL.mkv');
  assert.equal(matchesEpisode(c.filename, 1, 1), false);
});
