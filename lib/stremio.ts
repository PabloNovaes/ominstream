import type { OminInfo } from './presentation';
/**
 * Tipos e utilitários do protocolo de addons do Stremio (usado também pelo Nuvio).
 */

import { CATALOGS, PAGE_SIZE, SEARCH_CATALOGS } from "./catalog";

export type ContentType = "movie" | "series" | "undefined";

export const MANIFEST = {
  id: "dev.pablonovaes.ominstream",
  version: "0.12.0",
  name: "OminStream",
  description:
    "Agrega seus addons de stream, confirma o áudio em português (PT-BR) e mostra só os melhores links dublados.",
  resources: [
    // "tmdb:" para títulos vindos do catálogo do TMDB (convertidos para IMDb antes de consultar as fontes)
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] },
    // Metadados com a lista de episódios. "tt" é essencial: o Nuvio converte "tmdb:" para IMDb
    // antes de procurar quem fornece metadados
    { name: "meta", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] },
    // Seções da tela inicial e busca (itens com IDs "tmdb:")
    { name: "catalog", types: ["movie", "series", "principais", "mais resultados"] },
  ],
  // "principais" e "mais resultados": tipos dos catálogos de busca (rótulos das fileiras)
  types: ["movie", "series", "principais", "mais resultados"],
  catalogs: [
    // Seções da tela inicial, com rolagem infinita (skip)
    ...CATALOGS.map((c) => ({
      type: c.type,
      id: c.id,
      name: c.name,
      // Catálogos só da tela Descobrir não viram seção da tela inicial
      ...(c.discoverOnly ? { showInHome: false } : {}),
      // Listas fechadas (Top 10) não têm próxima página. O tamanho da página vai declarado:
      // sem ele o app pula de 100 em 100 e perde 4 de cada 5 páginas
      ...(c.limit ? {} : { pageSize: PAGE_SIZE }),
      extra: c.limit
        ? []
        : [
          { name: "skip", isRequired: false },
          // Filtro de gênero da tela Descobrir (o app monta o seletor com estas opções)
          ...(c.genres ? [{ name: "genre", isRequired: false, options: c.genres.map((g) => g.name) }] : []),
          // Filtro "Ordenar" da tela Descobrir (a primeira opção é a padrão)
          ...(c.sorts
            ? [{ name: "sort", isRequired: false, options: c.sorts.map((o) => o.name), default: c.sorts[0].name }]
            : []),
        ],
    })),
    // Busca: só aparece quando há termo (não vira seção na tela inicial)
    ...SEARCH_CATALOGS.map((c) => ({
      type: c.type,
      id: c.id,
      name: c.name,
      extra: [{ name: "search", isRequired: true }],
    })),
  ],
  behaviorHints: { configurable: false, configurationRequired: false },
};

export type StreamRequest = {
  type: ContentType;
  /** O título: "tt123" (IMDb) ou, quando ele não tem ID do IMDb, "tmdb:456" */
  titleId: string;
  season?: number;
  episode?: number;
  /** id no formato que as fontes entendem: "tt123", "tt123:1:2" ou "tmdb:456" (só as fontes que aceitam TMDB acham) */
  stremioId: string;
};

/** Pedido ainda com o ID como chegou do app (IMDb ou TMDB). */
export type IncomingRequest = {
  type: ContentType;
  idType: "imdb" | "tmdb";
  baseId: string;
  season?: number;
  episode?: number;
};

/**
 * Interpreta o pedido de stream. Filme: "tt1234567" ou "tmdb:693134";
 * episódio: "tt1234567:1:2" ou "tmdb:1396:1:2".
 * O segmento da URL chega com ".json" no fim e com ":" possivelmente codificado.
 */
export function parseStreamRequest(
  rawType: string,
  rawId: string,
): IncomingRequest | null {
  // Alguns clientes usam "tv"/"show" para séries
  const type = ["tv", "show", "tvshow"].includes(rawType) ? "series" : rawType;
  if (type !== "movie" && type !== "series") return null;
  const id = decodeURIComponent(rawId).replace(/\.json$/, "");
  const match = id.match(/^(tt\d{5,}|tmdb:\d+)(?::(\d{1,4}):(\d{1,5}))?$/);
  if (!match) return null;

  const [, base, season, episode] = match;
  if (type === "series" && !season) return null; // série sem episódio não tem stream
  const isTmdb = base.startsWith("tmdb:");
  return {
    type,
    idType: isTmdb ? "tmdb" : "imdb",
    baseId: isTmdb ? base.slice(5) : base,
    season: season ? Number(season) : undefined,
    episode: episode ? Number(episode) : undefined,
  };
}

/**
 * Monta o pedido final, com o ID do IMDb que todas as fontes usam. Sem ele (filmes e séries pequenos, como os do
 * Mundo Bita, só estão no TMDB), segue com "tmdb:<id>", que parte das fontes aceita (FenixFlix, BestCine...).
 */
export function toStreamRequest(
  incoming: IncomingRequest,
  imdbId: string | null,
): StreamRequest {
  const titleId = imdbId ?? `tmdb:${incoming.baseId}`;
  const suffix =
    incoming.season !== undefined
      ? `:${incoming.season}:${incoming.episode}`
      : "";
  return {
    type: incoming.type,
    titleId,
    season: incoming.season,
    episode: incoming.episode,
    stremioId: `${titleId}${suffix}`,
  };
}

/** Stream no formato que os apps entendem. */
export type Stream = {
  name: string;
  title?: string;
  description?: string;
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  behaviorHints?: {
    bingeGroup?: string;
    notWebReady?: boolean;
    filename?: string;
    videoSize?: number;
    /** áudio de outro arquivo, tocado junto com o vídeo (extensão do fork do Nuvio TV) */
    audioUrl?: string;
    /** todas as dublagens de outros arquivos, a melhor primeiro: o app lista cada uma no seletor de áudio */
    audioUrls?: string[];
    /** dados estruturados para os selos da tela de reprodução do fork do Nuvio TV */
    ominstream?: OminInfo;
  };
};
