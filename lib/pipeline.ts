import { getConfig } from './config';
import { checkCached } from './debrid/torbox';
import { movieInfo, seriesEpisodeNames, seriesTitles } from './ids';
import { matchesEpisode, matchesLooseEpisode, matchesMovieDuration, matchesMovieTitle, matchesSeriesTitle } from './match';
import { isTheaterRecording } from './release';
import { dubMisaligned, findPair, originOf, probe, type Pair, type PairReport, type PairTier } from './pair';
import { pickByResolution, sortByOriginalQuality, sortByQuality, sortByVideoFidelity } from './rank/sort';
import { fetchAllSources, type RelayedSources, type SourceResult } from './sources/fetch';
import { dedupe, normalize } from './sources/normalize';
import type { Stream, StreamRequest } from './stremio';
import type { Candidate } from './types';
import type { PlayPayload } from './play';
import { sealToken } from './token';
import { candidateInfo, pairInfo } from './presentation';
import { scoreText } from './verify/language';
import { dashAudioLanguages, hasPortuguese, isDashManifest } from './verify/dash';
import { verifyDubbed, type VerifyReport } from './verify/dubbed';
import { cleanupProbed, takeSnapshot } from './debrid/cleanup';
import { forgetPlayHash } from './play';

export type PipelineReport = {
  sources: { name: string; ms: number; streams: number; error?: string }[];
  normalized: number;
  deduped: number;
  /** descartados por serem de outra série/episódio ou de outro filme */
  mismatched: number;
  /** descartados por serem gravações de cinema (CAM, TELESYNC, TELECINE) */
  theaterRecordings: number;
  debrid: { total: number; cached: number; error?: string };
  audio: { likely: number; rejected: number };
  /** conferência das faixas de áudio das versões dubladas (ausente quando desligada) */
  verify?: VerifyReport;
  /** busca do "4K + áudio PT-BR" (ausente quando já existe 4K dublado) */
  pair?: PairReport;
  returned: number;
  ms: number;
};

/**
 * fontes → padronização → deduplicação → cache do TorBox → indícios de PT-BR → conferência das
 * faixas de áudio (o que vai para a lista) → ordenação.
 */
/**
 * @param playBase endereço público + segredo ("https://host/<segredo>"): os streams via TorBox
 *   apontam para a rota /play do OminStream, que resolve o link no servidor.
 * @param clientIp IP de quem assiste: a checagem do par resolve os links como o /play faria
 *   (mesmo CDN), e o /play depois reaproveita esses links.
 */
export async function getStreams(
  req: StreamRequest,
  playBase: string,
  clientIp?: string,
  relayed: RelayedSources = {},
  onPartial?: (partial: PartialStreams) => void,
): Promise<{ streams: Stream[]; report: PipelineReport; cleanup?: (log?: (line: string) => void) => Promise<void> }> {
  const started = Date.now();
  const config = getConfig();
  // Foto da conta do TorBox antes de qualquer leitura de cabeçalho (base da limpeza)
  const cleanupOn = Boolean(config.TORBOX_API_KEY) && config.TORBOX_CLEANUP !== 'off';
  const snapshot = cleanupOn ? takeSnapshot(config.TORBOX_API_KEY!) : null;
  snapshot?.catch(() => {});

  // Títulos (para descartar outros filmes/episódios) e cache do TorBox: buscados uma vez e reaproveitados
  // pelas listas parciais e pela final
  const titleInfo = loadTitleInfo(req);
  titleInfo.catch(() => {});
  const cachedMemo = new Map<string, boolean>();

  // Rota ao vivo (/stream-live): o app já mostra as opções aos poucos, então a lista final pode esperar mais
  // pela conferência do áudio e pelo par 4K. Com a conta do TorBox enxuta, cada 4K candidato precisa voltar
  // para a conta antes de ser lido, e numa instância nova da Vercel (sem as leituras em cache) 6 s não bastavam
  const live = Boolean(onPartial);
  const pairBudgetMs = live ? Math.max(config.PAIR_BUDGET_MS, LIVE_PAIR_BUDGET_MS) : config.PAIR_BUDGET_MS;
  const verifyBudgetMs = live ? Math.max(config.VERIFY_AUDIO_BUDGET_MS, LIVE_VERIFY_BUDGET_MS) : config.VERIFY_AUDIO_BUDGET_MS;

  // Listas parciais (rota /stream-live): a cada fonte que responde, a lista com o que já chegou, filtrada e
  // ordenada, sem a conferência de áudio nem o par (que precisam de todas). Uma por vez: as que chegam
  // enquanto uma é montada entram na próxima
  const arrived: SourceResult[] = [];
  let partials = Promise.resolve();
  let partialQueued = false;
  // A última lista enviada, sem os links (cada link /play é cifrado com um IV novo: a mesma opção
  // muda de URL a cada montagem). Uma fonte que não trouxe nada novo não gera outra parcial
  let lastPartial = '';
  const onResult = onPartial
    ? (result: SourceResult) => {
      arrived.push(result);
      if (partialQueued) return;
      partialQueued = true;
      partials = partials.then(async () => {
        partialQueued = false;
        const snapshot = [...arrived];
        try {
          const streams = await quickStreams(snapshot, req, playBase, titleInfo, cachedMemo);
          const signature = listSignature(streams);
          if (signature === lastPartial) return;
          lastPartial = signature;
          onPartial({ streams, done: snapshot.length, total: config.SOURCES.length });
        } catch {
          // uma parcial que falha não interrompe nada: a final sai do mesmo jeito
        }
      });
    }
    : undefined;

  const results = await fetchAllSources(config.SOURCES, req, config.SOURCE_TIMEOUT_MS, relayed, onResult);
  await partials;
  const normalized = normalize(results);
  let candidates = dedupe(normalized);

  // Gravações feitas no cinema: fora antes de qualquer consulta ao TorBox
  const beforeTheater = candidates.length;
  candidates = candidates.filter(c => !isTheaterRecording(`${c.filename ?? ''}\n${c.rawText}`));
  const theaterRecordings = beforeTheater - candidates.length;
  // Links diretos que o app tentou abrir de casa e não conseguiu (página no lugar do vídeo): não tocam
  candidates = candidates.filter(c => !c.relayProbe?.failed);

  // Séries: descarta episódios de outras séries (spin-offs com nome parecido) e de outros episódios.
  // Filmes: descarta arquivos de outros filmes que as fontes devolvem por engano
  const beforeMatch = candidates.length;
  candidates = matchTitle(candidates, req, await titleInfo);
  const mismatched = beforeMatch - candidates.length;

  // Torrents: mantém só os que estão no cache do TorBox (tocam na hora)
  const kept = await keepCached(candidates, config.TORBOX_API_KEY, cachedMemo);
  candidates = kept.candidates;
  const debridReport: PipelineReport['debrid'] = kept.report;

  // Indícios de áudio PT-BR no texto: descarta o que não tem indício suficiente
  const scored = scoreAudio(candidates);
  // Streams DASH: o idioma declarado no manifesto vale mais que o nome (que pode dizer "Portuguese" sem ser)
  const likely = await dropUndubbedDash(scored.filter(c => c.audio.score >= config.HEURISTIC_MIN_SCORE));

  const sortedDubbed = sortByQuality(likely);

  // Arquivos lidos nesta busca (cada leitura pode adicionar o torrent à conta)
  const probed = new Map<string, Candidate>();
  const payloadOf = (c: Candidate) => {
    if (c.infoHash) probed.set(c.infoHash.toLowerCase(), c);
    return playPayload(c, req);
  };
  // As leituras só começam depois da foto (ou da falha dela): assim a foto não inclui o que elas adicionam
  if (snapshot) await snapshot.catch(() => null);

  // Pares 4K (vídeo de um 4K sem dublagem + áudio de uma versão dublada) até completar MIN_4K_OPTIONS opções
  // 4K, mesmo que já haja 4K dublado: o 4K dublado pode ser um link direto que não toca (MediaFusion ⏳ cai
  // num aviso de 2 min da ElfHosted) ou um arquivo cuja faixa não dá para conferir.
  // Sem nenhuma opção 4K: o mesmo com o 1080p de melhor imagem, se ele não for pior que o 1080p dublado
  // (corre junto com a conferência: as duas leem cabeçalhos e dividem o mesmo cache)
  const dubbed4k = likely.filter(c => (c.resolution ?? 0) >= 1440);
  const pairSearch = (async (): Promise<{ pairs: Pair[]; tiers: PairTier[]; report?: PairReport }> => {
    if (!config.PAIR_ENABLED || !sortedDubbed.length) return { pairs: [], tiers: [] };
    const undubbed = scored.filter(c => c.audio.score < config.HEURISTIC_MIN_SCORE);
    const want4k = Math.max(0, MIN_4K_OPTIONS - dubbed4k.filter(c => !mayNotPlay(c)).length);
    const uhd = sortByVideoFidelity(undubbed.filter(c => (c.resolution ?? 0) >= 2160));
    const uhdSearch = uhd.length && want4k
      ? await findPair(uhd, sortedDubbed, payloadOf, clientIp, pairBudgetMs, want4k)
      : null;
    // Par Full HD só sem nenhum 4K (dublado ou não): se há 4K e ele não deu par (velocidade ou duração
    // diferentes), um 1080p não melhora nada; a lista fica com o 1080p dublado de verdade (Bom Garoto: o par
    // com um YTS 1080p passava à frente do WEB-DL dublado, com três 4K disponíveis)
    if (uhd.length || dubbed4k.length) return uhdSearch ?? { pairs: [], tiers: [] };

    // Sem 4K nenhum: par Full HD, desde que a imagem venha de uma fonte melhor que a do 1080p dublado
    // (remux > BluRay > WEB). Sem 1080p dublado (só 720p), qualquer 1080p serve
    const sourceTier = (c: Candidate) => (c.remux ? 3 : { bluray: 2, web: 1, hdtv: 0, other: 0 }[originOf(textOf(c))]);
    const dubbedFhd = likely.filter(c => c.resolution === 1080);
    const dubbedTier = Math.max(-1, ...dubbedFhd.map(sourceTier));
    const fhd = sortByVideoFidelity(undubbed.filter(c => c.resolution === 1080 && sourceTier(c) > dubbedTier));
    if (!fhd.length) return uhdSearch ?? { pairs: [], tiers: [] };
    const fhdSearch = await findPair(fhd, sortedDubbed, payloadOf, clientIp, pairBudgetMs, 1);
    if (!uhdSearch) return fhdSearch;
    // Relatório único: as tentativas do 4K e depois as do 1080p
    const { report } = fhdSearch;
    return {
      pairs: fhdSearch.pairs,
      tiers: fhdSearch.tiers,
      report: {
        ...report,
        videos: [...uhdSearch.report.videos, ...report.videos],
        attempts: [...uhdSearch.report.attempts, ...report.attempts],
        ms: uhdSearch.report.ms + report.ms,
      },
    };
  })();

  // O nome pode dizer "Dublado" e o arquivo não ter a faixa: confere o que entraria na lista
  const verification = config.VERIFY_AUDIO_ENABLED && config.TORBOX_API_KEY
    ? await verifyDubbed(sortedDubbed, {
      quotas: config.RESULTS_PER_RESOLUTION,
      maxProbes: config.VERIFY_AUDIO_MAX,
      budgetMs: verifyBudgetMs,
      readAudio: async c => {
        const probed = await probe(c, payloadOf(c), clientIp);
        const { ptAudio, noPtAudio, audio } = probed;
        if (ptAudio && dubMisaligned(probed)) return { verdict: 'misaligned', audio };
        return { verdict: ptAudio ? 'pt-br' : noPtAudio ? 'other' : 'unknown', audio };
      },
    })
    : null;
  const dubbed = verification?.kept ?? sortedDubbed;
  let ranked = pickByResolution(dubbed, config.RESULTS_PER_RESOLUTION);
  let { pairs, tiers, report: pairReport } = await pairSearch;

  // Último recurso: há dublagem, mas nada dela entraria na lista (a cota de resolução barra DVDs e arquivos sem
  // resolução, e os 1080p sem dublagem têm outra velocidade: dublagem a 29,97 qps × vídeo a 25 ou 23,976).
  // A imagem deixa de importar: 1º par com um vídeo de qualquer resolução na velocidade da dublagem, 2º os
  // próprios arquivos dublados (Gumball T1E34)
  let usedLastResort = false;
  if (!ranked.length && !pairs.length && sortedDubbed.length) {
    usedLastResort = true;
    const last = await lastResort();
    ranked = last.ranked;
    pairs = last.pairs;
    tiers = last.tiers;
    if (last.report) pairReport = pairReport ? { ...pairReport, attempts: [...pairReport.attempts, ...last.report.attempts], ms: pairReport.ms + last.report.ms } : last.report;
  }

  async function lastResort() {
    const lowVideos = sortByVideoFidelity(
      scored.filter(c => c.audio.score < config.HEURISTIC_MIN_SCORE && (c.resolution ?? 0) < 1080),
    );
    const search = config.PAIR_ENABLED && lowVideos.length
      ? await findPair(lowVideos, sortedDubbed, payloadOf, clientIp, pairBudgetMs, 1)
      : null;
    // Só par de confiança (tier 0 a 2): um par de reserva, com durações que diferem, sai pior que o arquivo dublado inteiro
    const solid = search ? search.pairs.map((pair, i) => ({ pair, tier: search.tiers[i] })).filter(x => x.tier <= 2) : [];
    if (solid.length) return { ranked: [] as Candidate[], pairs: solid.map(x => x.pair), tiers: solid.map(x => x.tier), report: search!.report };
    // Os próprios arquivos dublados, sem cota de resolução (conferindo as faixas, se der)
    const anyResolution = new Map([[2160, 2], [1080, 2], [720, 2]]);
    const checked = config.VERIFY_AUDIO_ENABLED && config.TORBOX_API_KEY
      ? await verifyDubbed(sortedDubbed, {
        quotas: anyResolution,
        maxProbes: config.VERIFY_AUDIO_MAX,
        budgetMs: verifyBudgetMs,
        readAudio: async c => {
          const probed = await probe(c, payloadOf(c), clientIp);
          const { ptAudio, noPtAudio, audio } = probed;
          if (ptAudio && dubMisaligned(probed)) return { verdict: 'misaligned', audio };
          return { verdict: ptAudio ? 'pt-br' : noPtAudio ? 'other' : 'unknown', audio };
        },
      })
      : null;
    return {
      ranked: pickByResolution(checked?.kept ?? sortedDubbed, anyResolution),
      pairs: [] as Pair[],
      tiers: [] as PairTier[],
      report: search?.report,
    };
  }

  // Bloco 4K, do que dá para garantir mais ao que dá para garantir menos: dublados conferidos, pares exatos,
  // dublados só pelo nome, pares aproximados e links que podem não tocar. Para completar MIN_4K_OPTIONS,
  // 4K com o áudio original, no fim da lista
  const ranked4k = ranked.filter(c => (c.resolution ?? 0) >= 1440);
  const rest = ranked.filter(c => (c.resolution ?? 0) < 1440);
  const pairs4k = pairs.filter(p => (p.video.resolution ?? 0) >= 1440);
  const pairsFhd = pairs.filter(p => (p.video.resolution ?? 0) < 1440);
  type Entry = { rank: number; order: number; build: (recommended: boolean) => Stream };
  const block: Entry[] = [
    ...ranked4k.map((c, i): Entry => ({
      rank: c.audioVerified ? 0 : mayNotPlay(c) ? 4 : 2,
      order: i,
      build: rec => toStream(c, req, playBase, { recommended: rec }),
    })),
    ...pairs4k.map((p, i): Entry => ({
      rank: tiers[pairs.indexOf(p)] <= 1 ? 1 : 3,
      order: i,
      build: rec => toPairStream(p, req, playBase, rec),
    })),
  ];

  // Nenhuma dublagem BR (nem par): uma opção só, a de melhor imagem e melhor áudio no idioma original
  const noDub = !ranked.length && !pairs.length;
  // Último recurso: as dublagens são DVD/stereo, então a melhor imagem e o melhor áudio (5.1) no idioma original
  // seguem na lista, depois delas
  const original = noDub
    ? sortByOriginalQuality(scored).slice(0, 1)
    : usedLastResort
      ? sortByOriginalQuality(scored.filter(c => c.audio.score < config.HEURISTIC_MIN_SCORE)).slice(0, 1)
      : [];

  // 4K sem dublagem, com o áudio original, para completar o bloco 4K (e UNDUBBED_4K_RESULTS, se maior)
  let undubbed: Candidate[] = [];
  if (!noDub) {
    const inPairs = new Set(pairs.map(p => p.video));
    const room = Math.max(config.UNDUBBED_4K_RESULTS, MIN_4K_OPTIONS - block.length);
    undubbed = sortByQuality(
      scored.filter(c => c.audio.score < config.HEURISTIC_MIN_SCORE && (c.resolution ?? 0) >= 2160 && !inPairs.has(c)),
    ).slice(0, room);
  }
  // Par Full HD (só existe sem 4K dublado nem par 4K): dublado, então antes dos 4K com o áudio original
  block.push(...pairsFhd.map((p, i): Entry => ({
    rank: 4.5,
    order: i,
    build: rec => toPairStream(p, req, playBase, rec),
  })));
  block.sort((x, y) => x.rank - y.rank || x.order - y.order);

  // Ordem final: bloco 4K dublado (com o par Full HD), demais dublados e, no fim, o áudio original: um 4K sem
  // dublagem nunca passa à frente de uma opção dublada
  const streams: Stream[] = [];
  const push = (build: (recommended: boolean) => Stream) => streams.push(build(streams.length === 0));
  block.forEach(e => push(e.build));
  rest.forEach(c => push(rec => toStream(c, req, playBase, { recommended: rec })));
  undubbed.forEach(c => push(rec => toStream(c, req, playBase, { undubbed: true, recommended: rec })));
  original.forEach(c => push(rec => toStream(c, req, playBase, { original: true, recommended: rec })));

  // Em segundo plano, depois da resposta: tira da conta o que foi adicionado só para ler e não
  // entrou na lista (o que está na lista fica: o autoplay pode estar tocando)
  const listedHashes = [...ranked, ...original, ...undubbed, ...pairs.flatMap(p => [p.video, p.audio])]
    .map(c => c.infoHash)
    .filter((h): h is string => Boolean(h));
  const cleanup = snapshot
    ? (log?: (line: string) => void) => cleanupProbed({
      apiKey: config.TORBOX_API_KEY!,
      mode: config.TORBOX_CLEANUP,
      snapshot,
      sessionStart: started,
      // As leituras que estouraram o tempo seguem rodando: espera todas (estão no cache do probe)
      probesDone: Promise.allSettled([...probed.values()].map(c => probe(c, playPayload(c, req), clientIp))),
      probedHashes: () => probed.keys(),
      listedHashes,
      protectedHashes: config.TORBOX_PROTECTED_HASHES,
      onRemoved: forgetPlayHash,
      log,
    })
    : undefined;

  return {
    cleanup,
    streams,
    report: {
      sources: results.map(r => ({ name: r.source.name, ms: r.ms, streams: r.streams.length, error: r.error })),
      normalized: normalized.length,
      deduped: dedupe(normalized).length,
      mismatched,
      theaterRecordings,
      debrid: debridReport,
      audio: { likely: likely.length, rejected: scored.length - likely.length },
      verify: verification?.report,
      pair: pairReport,
      returned: streams.length,
      ms: Date.now() - started,
    },
  };
}

/** Uma lista parcial: o que já chegou de `done` das `total` fontes. */
export type PartialStreams = { streams: Stream[]; done: number; total: number };

type TitleInfo =
  | { kind: 'series'; titles: string[]; episodeNames: Awaited<ReturnType<typeof seriesEpisodeNames>> }
  | { kind: 'movie'; info: Awaited<ReturnType<typeof movieInfo>> }
  | { kind: 'none' };

async function loadTitleInfo(req: StreamRequest): Promise<TitleInfo> {
  if (req.type === 'series' && req.season !== undefined && req.episode !== undefined) {
    const [titles, episodeNames] = await Promise.all([seriesTitles(req.titleId), seriesEpisodeNames(req.titleId)]);
    return { kind: 'series', titles, episodeNames };
  }
  if (req.type === 'movie') return { kind: 'movie', info: await movieInfo(req.titleId) };
  return { kind: 'none' };
}

/** Só o que é deste título: o episódio certo da série certa, ou o filme certo. */
function matchTitle(candidates: Candidate[], req: StreamRequest, info: TitleInfo): Candidate[] {
  if (info.kind === 'series') {
    return candidates.filter(
      c =>
        matchesSeriesTitle(c.filename, info.titles) !== false &&
        matchesEpisode(c.filename, req.season!, req.episode!) &&
        matchesLooseEpisode(c.filename, req.season!, req.episode!, info.episodeNames, c.rawText),
    );
  }
  if (info.kind === 'movie') {
    const { titles, year, siblings, runtime, namesakeRuntimes } = info.info;
    return candidates.filter(
      c =>
        matchesMovieTitle(c.filename, titles, { year, siblings }) !== false &&
        // Links diretos com a duração medida pelo app (relay): separa remakes com o mesmo nome, que as fontes
        // brasileiras devolvem só com o título em português, sem ano
        matchesMovieDuration(c.relayProbe?.durationSec, runtime, namesakeRuntimes) !== false &&
        // Há outro filme com o mesmo nome e o link direto não diz qual é (sem ano e sem duração medida)
        !(namesakeRuntimes.length && c.kind === 'http' && !c.relayProbe?.durationSec && !mentionsYear(c, year)),
    );
  }
  return candidates;
}

/** O nome ou o texto da fonte traz o ano do filme (±1): "How to Train Your Dragon (2010)". */
function mentionsYear(c: Candidate, year: number | undefined): boolean {
  if (!year) return false;
  const years = `${c.filename ?? ''}\n${c.rawText}`.match(/\b(?:19|20)\d{2}\b/g) ?? [];
  return years.some(y => Math.abs(Number(y) - year) <= 1);
}

/**
 * Torrents: só os que estão no cache do TorBox. [memo] guarda a resposta por hash: as listas parciais e a
 * final consultam cada hash uma vez só.
 */
async function keepCached(
  candidates: Candidate[],
  apiKey: string | undefined,
  memo: Map<string, boolean>,
): Promise<{ candidates: Candidate[]; report: PipelineReport['debrid'] }> {
  const hashes = [...new Set(candidates.filter(c => c.kind === 'debrid' && c.infoHash).map(c => c.infoHash!.toLowerCase()))];
  const report: PipelineReport['debrid'] = { total: hashes.length, cached: 0 };
  if (!apiKey || !hashes.length) return { candidates, report };
  try {
    const unknown = hashes.filter(h => !memo.has(h));
    if (unknown.length) {
      const cached = await checkCached(apiKey, unknown);
      for (const h of unknown) memo.set(h, cached.has(h));
    }
    report.cached = hashes.filter(h => memo.get(h)).length;
    return {
      candidates: candidates
        .map(c => (c.kind === 'debrid' && c.infoHash ? { ...c, cached: memo.get(c.infoHash.toLowerCase()) === true } : c))
        .filter(c => c.kind !== 'debrid' || c.cached),
      report,
    };
  } catch (err) {
    // Sem resposta do TorBox: confia na indicação dos próprios addons
    report.error = err instanceof Error ? err.message : 'erro';
    return { candidates: candidates.filter(c => c.kind !== 'debrid' || c.cachedHint), report };
  }
}

function scoreAudio(candidates: Candidate[]) {
  const groups = getConfig().BR_RELEASE_GROUPS;
  return candidates.map(c => ({ ...c, audio: scoreText(`${c.filename ?? ''}\n${c.rawText}`, groups) }));
}

/** A lista com as fontes que já responderam: os mesmos filtros e a mesma ordem da final, sem conferência nem par. */
/**
 * O atraso da dublagem dentro do arquivo de áudio vai no próprio link (?dubLagMs=): o app aplica o valor exato
 * em vez de medir português contra inglês pelo som. O /play ignora o parâmetro; o link sobrevive às novas
 * tentativas e ao cache de links do app.
 */
function withDubLag(url: string, dubLagMs: number | undefined): string {
  if (dubLagMs === undefined) return url;
  return `${url}${url.includes('?') ? '&' : '?'}dubLagMs=${dubLagMs}`;
}

/**
 * Os cabeçalhos do áudio (cookie e Referer de uma CDN assinada, User-Agent) vão no fim do link, num fragmento
 * ("#audioHeaders=" e JSON em base64url): o fragmento nunca sai na requisição, e o app os separa e aplica.
 * Dragon Ball Super Beerus: o .mpd dublado está no CloudFront e, sem eles, o 4K tocava sem o português.
 */
/**
 * Tira dos dublados os streams DASH cujo manifesto declara o áudio e nenhuma faixa é português. Sem leitura
 * (erro, tempo, CDN recusou) ou sem idioma declarado, fica: na dúvida, vale o nome.
 */
async function dropUndubbedDash(dubbed: Candidate[]): Promise<Candidate[]> {
  const verdicts = await Promise.all(dubbed.map(async c => {
    if (c.kind !== 'http' || !isDashManifest(c.url)) return true;
    const langs = await dashAudioLanguages(c.url!, requestHeadersOf(c));
    return !langs?.length || hasPortuguese(langs);
  }));
  return dubbed.filter((_, i) => verdicts[i]);
}

function requestHeadersOf(c: Candidate): Record<string, string> | undefined {
  const proxy = c.passthroughHints?.proxyHeaders as { request?: Record<string, unknown> } | undefined;
  const request = proxy?.request;
  if (!request) return undefined;
  return Object.fromEntries(Object.entries(request).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function withAudioHeaders(url: string, headers: Record<string, string> | undefined): string {
  if (!headers || !Object.keys(headers).length) return url;
  return `${url}#audioHeaders=${Buffer.from(JSON.stringify(headers)).toString('base64url')}`;
}

const LIVE_PAIR_BUDGET_MS = 15_000;

/** Mínimo de opções 4K na lista (dubladas, pares e, para completar, com o áudio original) */
const MIN_4K_OPTIONS = 3;

/**
 * Link direto que a própria fonte marca como fora do cache (MediaFusion: "⏳"): pode tocar só um aviso de
 * 2 min da ElfHosted em vez do filme (Zootopia, Aranhaverso). Fica na lista, abaixo do que é garantido.
 */
const mayNotPlay = (c: Candidate) => c.kind !== 'debrid' && /⏳/.test(c.rawText);
const LIVE_VERIFY_BUDGET_MS = 10_000;

/** O que o app mostra de cada opção, na ordem: igual = mesma lista (o link fica de fora) */
export function listSignature(streams: Stream[]): string {
  return JSON.stringify(streams.map(s => [s.name, s.title, s.description, s.behaviorHints?.filename, s.behaviorHints?.videoSize]));
}

async function quickStreams(
  results: SourceResult[],
  req: StreamRequest,
  playBase: string,
  titleInfo: Promise<TitleInfo>,
  memo: Map<string, boolean>,
): Promise<Stream[]> {
  const config = getConfig();
  let candidates = dedupe(normalize(results)).filter(c => !isTheaterRecording(`${c.filename ?? ''}\n${c.rawText}`));
  candidates = candidates.filter(c => !c.relayProbe?.failed);
  candidates = matchTitle(candidates, req, await titleInfo);
  candidates = (await keepCached(candidates, config.TORBOX_API_KEY, memo)).candidates;
  const likely = scoreAudio(candidates).filter(c => c.audio.score >= config.HEURISTIC_MIN_SCORE);
  const ranked = pickByResolution(sortByQuality(likely), config.RESULTS_PER_RESOLUTION);
  return ranked.map((c, i) => toStream(c, req, playBase, { recommended: i === 0 }));
}

const RES_LABEL: Record<number, string> = { 2160: '4K', 1440: '1440p', 1080: '1080p', 720: '720p', 576: '576p', 480: '480p' };

/** Base 1024, como os addons e players exibem ("69.5 GB" = 69.5 GiB). */
function formatSize(bytes?: number) {
  if (!bytes) return undefined;
  return bytes >= 2 ** 30 ? `${(bytes / 2 ** 30).toFixed(1)} GB` : `${Math.round(bytes / 2 ** 20)} MB`;
}

/**
 * Link entregue ao app. Torrents via TorBox passam pela rota /play: o servidor resolve o link
 * na hora do play (evita a trava de IP da ElfHosted e esconde a chave do TorBox).
 * Links diretos/HLS seguem como vieram (podem depender de cabeçalhos do próprio app).
 */
function playUrl(c: Candidate, req: StreamRequest, playBase: string): string {
  if (c.kind !== 'debrid') return c.url;
  return `${playBase}/play/${sealToken(playPayload(c, req))}`;
}

function playPayload(c: Candidate, req: StreamRequest): PlayPayload {
  return {
    u: c.url,
    s: c.urlSource,
    h: c.infoHash,
    i: c.fileIdx,
    f: c.filename,
    t: req.type,
    id: req.stremioId,
  };
}

const textOf = (c: Candidate) => c.filename ?? c.rawText;

const qualityLabel = (c: Candidate) =>
  [c.resolution ? RES_LABEL[c.resolution] : '?', ...c.hdr.filter(h => h !== 'HDR' || c.hdr.length === 1)].join(' ');

const techLabel = (c: Candidate) =>
  [formatSize(c.sizeBytes), c.remux ? 'REMUX' : undefined, c.codec?.toUpperCase()].filter(Boolean).join(' · ');

/** Converte para o formato de stream exibido pelo Nuvio/Stremio. */
function toStream(
  c: Candidate,
  req: StreamRequest,
  playBase: string,
  { undubbed = false, recommended = false, original = false } = {},
): Stream {
  const quality = qualityLabel(c);
  const tech = techLabel(c);
  const origin = c.kind === 'debrid' ? '⚡ TorBox' : c.kind === 'hls' ? '📡 HLS' : '🔗 Direto';
  const description = [c.filename, tech && `💾 ${tech}`, `${origin} · ${c.sources.join(', ')}`].filter(Boolean).join('\n');

  const confidence = undubbed || original
    ? '🌐 Sem PT-BR (áudio original)'
    : c.audioVerified ? '🇧🇷 PT-BR conferido'
      : (c.audio?.score ?? 0) >= 70 ? '🇧🇷 PT-BR declarado' : '◉ PT-BR provável';

  return {
    name: `OminStream\n${quality}\n${confidence}`,
    title: description,
    description,
    url: playUrl(c, req, playBase),
    behaviorHints: {
      ...c.passthroughHints,
      bingeGroup: `ominstream|${c.resolution ?? 'na'}|${c.hdr.join('-')}`,
      filename: c.filename,
      videoSize: c.sizeBytes,
      // Sem os dados do cartão o app não mostra a opção: as de áudio original vão marcadas como tal
      ominstream: candidateInfo(c, recommended, original || undubbed),
    },
  };
}

/**
 * Link do áudio de um par. Link direto: o app busca da rede de casa (o site recusa a Vercel, então não passa
 * pelo /play), com o endereço como veio (um parâmetro a mais poderia quebrá-lo) e os cabeçalhos que a fonte
 * mandou para ele, sem os quais uma CDN assinada responde 403.
 */
function pairAudioUrl(pair: Pair, req: StreamRequest, playBase: string): string {
  const { audio } = pair;
  return audio.kind === 'http'
    ? withAudioHeaders(audio.url, requestHeadersOf(audio))
    : withDubLag(playUrl(audio, req, playBase), pair.dubLagMs);
}

/**
 * Stream do par: o vídeo vem do 4K e o áudio PT-BR da versão dublada (behaviorHints.audioUrl,
 * extensão entendida pelo fork do Nuvio TV). Players sem suporte tocam só o 4K, sem dublagem.
 * Com outra dublagem que também serve (pair.alternates), vão todas em behaviorHints.audioUrls: o app
 * as abre junto e cada uma vira uma faixa do seletor de áudio.
 */
function toPairStream(pair: Pair, req: StreamRequest, playBase: string, recommended = true): Stream {
  const { video, audio, diffMs, approximate } = pair;
  const alternates = pair.alternates ?? [];
  const tech = techLabel(video);
  const seconds = (diffMs / 1000).toFixed(1).replace('.', ',');
  const sync = !pair.verified
    ? '⚠️ Duração não conferida (link direto): o player sincroniza pelo som; se precisar, ajuste o atraso'
    : approximate
      ? `⚠️ Durações diferem em ${seconds} s: se o áudio dessincronizar, ajuste o atraso de áudio no player`
      : `⏱ Durações batem (diferença de ${diffMs} ms)`;
  const description = [
    video.filename,
    tech && `💾 ${tech}`,
    `🔊 Áudio PT-BR: ${audio.filename ?? audio.urlSource}`,
    ...alternates.map((alt, i) => `🔊 Dublagem ${i + 2}: ${alt.audio.filename ?? alt.audio.urlSource}`),
    `${sync} · ${video.kind === 'http' ? '🔗 Direto' : '⚡ TorBox'}`,
  ].filter(Boolean).join('\n');

  return {
    name: `OminStream\n${qualityLabel(video)}\n${approximate ? '⚠️' : '🇧🇷'} Áudio de outra fonte`,
    title: description,
    description,
    url: playUrl(video, req, playBase),
    behaviorHints: {
      ...video.passthroughHints,
      bingeGroup: `ominstream|pair|${video.resolution ?? 'na'}|${video.hdr.join('-')}`,
      filename: video.filename,
      videoSize: video.sizeBytes,
      audioUrl: pairAudioUrl(pair, req, playBase),
      ...(alternates.length ? { audioUrls: [pair, ...alternates].map(p => pairAudioUrl(p, req, playBase)) } : {}),
      ominstream: pairInfo(pair, recommended),
    },
  };
}
