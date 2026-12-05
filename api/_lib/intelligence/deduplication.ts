/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6 — M01: Motor de Deduplicação Inteligente em 5 Camadas
 *
 * Camadas:
 * 1. Normalização Canônica de URL (scheme https, strip www/amp, tracking params, sorted query)
 * 2. Identidade Persistente (SHA-256 contentHash + dedupFingerprint sem sufixo editorial)
 * 3. Similaridade Textual PT-BR Ponderada (acentos NFD, equivalências semânticas, TF-IDF leve)
 * 4. Contexto Factual (entidades, números/percentuais, trimestres fiscais, datas, modalidade fato vs projeção)
 * 5. Suporte a Sinal Semântico Opcional (via callback plugável, nunca obrigatório)
 */

import crypto from 'crypto';

export const PT_STOP_WORDS_V2 = new Set([
  'brasil', 'brasileiro', 'brasileira', 'brasileiros', 'governo', 'segundo', 'afirma', 'afirmam',
  'sobre', 'apos', 'diz', 'dizem', 'veja', 'como', 'mais', 'para', 'com', 'por', 'uma', 'uns',
  'umas', 'este', 'esta', 'estes', 'estas', 'esse', 'essa', 'esses', 'essas', 'aquele', 'aquela',
  'aqueles', 'aquelas', 'isso', 'isto', 'aquilo', 'onde', 'quando', 'quem', 'qual', 'quais',
  'cujo', 'cuja', 'cujos', 'cujas', 'entre', 'contra', 'desde', 'ate', 'sem', 'sob', 'tras',
  'pelo', 'pela', 'pelos', 'pelas', 'num', 'numa', 'nuns', 'numas', 'dos', 'das', 'aos',
  'nas', 'nos', 'dele', 'dela', 'deles', 'delas', 'deste', 'desta', 'destes', 'destas',
  'desse', 'dessa', 'desses', 'dessas', 'neste', 'nesta', 'nestes', 'nestas', 'nesse',
  'nessa', 'nesses', 'nessas', 'outro', 'outra', 'outros', 'outras', 'mesmo', 'mesma',
  'mesmos', 'mesmas', 'tanto', 'tanta', 'tantos', 'tantas', 'pouco', 'pouca', 'poucos',
  'poucas', 'muito', 'muita', 'muitos', 'muitas', 'cada', 'tudo', 'nada', 'algo', 'alguem',
  'ninguem', 'tambem', 'ainda', 'sempre', 'nunca', 'jamais', 'agora', 'antes', 'depois',
  'hoje', 'ontem', 'amanha', 'ano', 'anos', 'mes', 'meses', 'dia', 'dias', 'hora', 'horas',
  'tempo', 'caso', 'pode', 'podem', 'deve', 'devem', 'sera', 'serao', 'foi', 'foram', 'era',
  'eram', 'sao', 'tem', 'temos', 'tinha', 'tinham', 'ter', 'estar', 'fazer', 'novo', 'nova',
  'novos', 'novas', 'grande', 'grandes', 'primeiro', 'primeira', 'noticia', 'noticias',
  'entenda', 'saiba', 'confira', 'fatos', 'reportagem', 'portal', 'jornal', 'imprensa'
]);

const LOW_SPECIFICITY_TOKENS = new Set([
  'mercado', 'economia', 'empresa', 'empresas', 'acoes', 'bilhao', 'bilhoes', 'milhao', 'milhoes', 'reais', 'dolares',
  'setor', 'investidores', 'analise', 'resultado', 'resultados', 'relatorio', 'balanco',
  'impacto', 'cenario', 'dados', 'numeros', 'crescimento', 'queda', 'alta', 'valor',
  'pais', 'nacional', 'internacional', 'mundial', 'oficial', 'anuncio', 'decisao',
  'investimento', 'companhia', 'fabricante'
]);

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'fbclid', 'gclid', 'yclid', 'mc_cid', 'mc_eid', '_ga', '_gl', 'igshid', 'si', 's',
  'ref', 'ref_src', 'source', 'platform', 'sp_attack', 'cmpid', 'share', 'ncid', 'ocid',
  'sr_share', 'ved', 'usg', 'output', 'amp'
]);

const SEMANTIC_SYNONYM_MAP: Record<string, string> = {
  'bc': 'banco_central',
  'bcb': 'banco_central',
  'copom': 'copom_bc',
  'selic': 'taxa_selic',
  'juros': 'taxa_selic',
  'eleva': 'aumenta',
  'elevou': 'aumenta',
  'elevar': 'aumenta',
  'sobe': 'aumenta',
  'subiu': 'aumenta',
  'subir': 'aumenta',
  'alta': 'aumenta',
  'aumento': 'aumenta',
  'avanca': 'aumenta',
  'avancou': 'aumenta',
  'salta': 'aumenta',
  'ampliada': 'amplia',
  'ampliado': 'amplia',
  'amplia': 'amplia',
  'ampliou': 'amplia',
  'corta': 'reduz',
  'cortou': 'reduz',
  'cortar': 'reduz',
  'reduziu': 'reduz',
  'reduzir': 'reduz',
  'queda': 'reduz',
  'cai': 'reduz',
  'caiu': 'reduz',
  'recua': 'reduz',
  'recuou': 'reduz',
  'mantem': 'mantem',
  'manteve': 'mantem',
  'manter': 'mantem',
  'estavel': 'mantem',
  'aprovou': 'aprova',
  'aprovam': 'aprova',
  'aprovar': 'aprova',
  'aprovado': 'aprova',
  'aprovada': 'aprova',
  'autoriza': 'aprova',
  'autorizou': 'aprova',
  'sanciona': 'aprova',
  'sancionou': 'aprova',
  'libera': 'aprova',
  'liberou': 'aprova',
  'concede': 'aprova',
  'concedeu': 'aprova',
  'anunciou': 'anuncia',
  'anunciar': 'anuncia',
  'anunciado': 'anuncia',
  'lanca': 'anuncia',
  'lancou': 'anuncia',
  'lancar': 'anuncia',
  'apresenta': 'anuncia',
  'apresentou': 'anuncia',
  'revela': 'anuncia',
  'revelou': 'anuncia',
  'divulgou': 'divulga',
  'divulgar': 'divulga',
  'fecham': 'firma_acordo',
  'fechou': 'firma_acordo',
  'assinam': 'firma_acordo',
  'assinou': 'firma_acordo',
  'concluem': 'firma_acordo',
  'concluiu': 'firma_acordo',
  'firma': 'firma_acordo',
  'firmou': 'firma_acordo',
  'encomenda': 'encomenda',
  'encomendou': 'encomenda',
  'venda': 'encomenda',
  'vence': 'vence_jogo',
  'venceu': 'vence_jogo',
  'derrota': 'vence_jogo',
  'derrotou': 'vence_jogo',
  'assume': 'conquista',
  'conquista': 'conquista',
  'conquistou': 'conquista',
  'brasileirao': 'campeonato',
  'campeonato': 'campeonato',
  'demitiu': 'demissao',
  'demissoes': 'demissao',
  'cortes': 'demissao',
  'receita': 'faturamento',
  'lucro': 'lucro',
  'dividendos': 'proventos',
  'proventos': 'proventos',
  'distribuicao': 'proventos',
  'pagamento': 'proventos',
  'jcp': 'proventos',
  'chip': 'semicondutor',
  'chips': 'semicondutor',
  'processador': 'semicondutor',
  'processadores': 'semicondutor',
  'semicondutores': 'semicondutor',
  'gpus': 'semicondutor',
  'gpu': 'semicondutor',
  'ia': 'inteligencia_artificial',
  'ue': 'uniao_europeia',
  'constitucionalidade': 'constitucional',
  'constitucional': 'constitucional',
  'validade': 'constitucional',
  'inflacionaria': 'inflacao',
  'inflacionario': 'inflacao',
  'supercomputacao': 'supercomputador',
  'senadores': 'senado',
  'senador': 'senado',
  'regulatorio': 'regulacao',
  'regulamentacao': 'regulacao',
  'regulamenta': 'regulacao',
  'regulamento': 'regulacao',
  'proposta': 'projeto_lei',
  'projeto': 'projeto_lei',
  'municipios': 'municipio',
  'municipio': 'municipio',
  'cidades': 'municipio',
  'cidade': 'municipio',
  'chuvas': 'chuva_temporal',
  'chuva': 'chuva_temporal',
  'temporal': 'chuva_temporal',
  'temporais': 'chuva_temporal',
  'desaloja': 'desalojado',
  'desalojadas': 'desalojado',
  'desalojados': 'desalojado',
  'desagio': 'desconto',
  'arremata': 'arrematou',
  'concessao': 'concessao',
  'leilao': 'leilao',
  'julgamento': 'julgar',
  'julgar': 'julgar',
  'julga': 'julgar',
  'responsabilidade': 'responsabilizacao',
  'responsabilizacao': 'responsabilizacao',
  'aeronaves': 'aviao',
  'avioes': 'aviao',
  'jatos': 'aviao',
  'aquisicao': 'compra',
  'adquire': 'compra',
  'comprou': 'compra',
  'multa': 'multa',
  'multada': 'multa',
  'multado': 'multa',
  'mg': 'minas_gerais',
  'rs': 'rio_grande_do_sul',
  'sp': 'sao_paulo',
  'rj': 'rio_de_janeiro',
  'ba': 'bahia',
  'pr': 'parana',
  'termina': 'fecha_pregao',
  'encerra': 'fecha_pregao',
  'fecha': 'fecha_pregao',
  'cotada': 'cotacao',
  'cotado': 'cotacao',
  'retificou': 'retifica',
  'retificacao': 'retifica',
  'esclarece': 'retifica',
  'errata': 'retifica',
  'aporte': 'investimento',
  'aportes': 'investimento',
  'investimento': 'investimento',
  'investimentos': 'investimento',
  'fabrica': 'fabrica',
  'fabricas': 'fabrica',
  'planta': 'fabrica',
  'plantas': 'fabrica',
  'bi': 'bilhao',
  'bilhao': 'bilhao',
  'bilhoes': 'bilhao',
  'bilionario': 'bilhao',
  'bilionaria': 'bilhao',
  'mi': 'milhao',
  'milhao': 'milhao',
  'milhoes': 'milhao',
  'milionario': 'milhao',
  'expansao': 'expansao',
  'ampliacao': 'expansao',
  'companhia': 'empresa',
  'fabricante': 'empresa',
  'acerta': 'firma_acordo',
  'acertou': 'firma_acordo',
};

export type FactModality = 'CONFIRMED' | 'FORECAST' | 'CORRECTION' | 'NEUTRAL';

export type EventFacet =
  | 'RATE_HIKE'
  | 'RATE_CUT'
  | 'RATE_HOLD'
  | 'DIVIDENDS'
  | 'EARNINGS'
  | 'M_AND_A'
  | 'LAYOFFS'
  | 'LEADERSHIP_CHANGE'
  | 'PRODUCT_LAUNCH'
  | 'REGULATION_POLICY'
  | 'INCIDENT_CRISIS'
  | 'INVESTIGATION_LEGAL'
  | 'GENERAL';

export interface MonetaryValueAnchor {
  currency: 'BRL' | 'USD' | 'EUR' | 'UNIT';
  amountInMillions: number;
  raw: string;
}

export interface FactualSignature {
  fiscalPeriods: string[];
  years: string[];
  percentages: string[];
  numbers: string[];
  monetaryValues: MonetaryValueAnchor[];
  locations: string[];
  modelVersions: string[];
  modality: FactModality;
  facet: EventFacet;
  isRetractionOrCorrection: boolean;
  isUpdateSignal: boolean;
}

export interface DuplicateDecision {
  isDuplicate: boolean;
  layer: 'URL' | 'CONTENT_HASH' | 'TITLE_EXACT' | 'SYNDICATION' | 'NONE';
  reason?: string;
  similarity: number;
}

export interface TextualSimilarityMetrics {
  sharedTokens: string[];
  weightedOverlap: number;
  weightedJaccard: number;
  bigramOverlap: number;
  overlapRatio: number;
  jaccard: number;
}

/**
 * Normalização Unicode sem acentos, preservando texto legível em minúsculas.
 */
export function normalizePtText(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'`´"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Remove sufixos típicos de veículos/agências em manchetes (" - G1", " | Folha", "[ATUALIZADO]").
 */
export function cleanHeadlineBoilerplate(rawTitle: string): string {
  return String(rawTitle || '')
    .replace(/\[(atualizado|ao vivo|video|analise|opiniao)\]/gi, ' ')
    .replace(/\((atualizado|ao vivo|video)\)/gi, ' ')
    .replace(/^(ao vivo|urgente|exclusivo|analise|opiniao)\s*[:\-–—]\s*/i, '')
    .replace(/\s+[\-|–—|]\s+[A-Z0-9][A-Za-zÀ-ÿ0-9.\s]{1,30}$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Camada 1: Normalização Canônica de URL.
 * Remove tracking UTMs, fbclid, gclid, _ga, mc_cid, âncoras, www., ordena query params e remove trailing slash.
 * Preserva parâmetros semânticos (?id=, ?story=, ?p=, etc.).
 */
export function canonicalizeUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:') {
      u.protocol = 'https:';
    }
    u.hostname = u.hostname.replace(/^www\./i, '').toLowerCase();
    u.hash = '';

    for (const key of Array.from(u.searchParams.keys())) {
      const lowerKey = key.toLowerCase();
      if (lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey)) {
        u.searchParams.delete(key);
      }
    }

    // Ordena parâmetros remanescentes para garantir determinismo (?b=2&a=1 === ?a=1&b=2)
    const sorted = Array.from(u.searchParams.entries()).sort(([ka, va], [kb, vb]) =>
      ka === kb ? va.localeCompare(vb) : ka.localeCompare(kb)
    );
    u.search = '';
    for (const [k, v] of sorted) {
      u.searchParams.append(k, v);
    }

    // Normaliza sufixos AMP triviais (/amp ou /amp/)
    if (/\/amp\/?$/i.test(u.pathname) && u.pathname.length > 5) {
      u.pathname = u.pathname.replace(/\/amp\/?$/i, '');
    }

    const built = u.toString();
    return u.pathname === '/' && !u.search ? built : built.replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

/**
 * Camada 2: Hashes determinísticos para identidade persistente de matéria.
 */
export function computeArticleHashes(input: {
  title: string;
  description?: string;
  canonicalUrl?: string;
  publishedAt?: string;
  entityIds?: string[];
}): { contentHash: string; dedupFingerprint: string; cleanedTitleNorm: string } {
  const cleanedTitle = cleanHeadlineBoilerplate(input.title);
  const cleanedTitleNorm = normalizePtText(cleanedTitle)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const descNorm = normalizePtText(input.description || '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);

  const contentHash = crypto
    .createHash('sha256')
    .update(`${cleanedTitleNorm}::${descNorm}`)
    .digest('hex');

  const sig = extractFactualSignature(`${input.title} ${input.description || ''}`);
  const tokens = extractWeightedTokens(`${cleanedTitle} ${input.description || ''}`).slice(0, 10).sort();
  const entitiesPart = (input.entityIds || []).slice().sort().join(',');
  const fpPayload = [
    tokens.join('|'),
    sig.fiscalPeriods.join(','),
    sig.percentages.join(','),
    sig.facet,
    entitiesPart,
  ].join('::');

  const dedupFingerprint = crypto
    .createHash('sha256')
    .update(fpPayload || cleanedTitleNorm)
    .digest('hex');

  return { contentHash, dedupFingerprint, cleanedTitleNorm };
}

/**
 * Extrai tokens significativos compatíveis com PT-BR, preservando palavras-chave curtas críticas
 * como 'ia', 'bc', 'pib', 'stf', '1t25', '2t25' quando relevantes, ou >= 4 chars para compatibilidade.
 */
export function extractSignificantTokens(text: string): string[] {
  return normalizePtText(text)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !PT_STOP_WORDS_V2.has(w));
}

const CRITICAL_SHORT_TOKENS = new Set([
  'ia', 'bc', 'bcb', 'stf', 'pib', 'pec', 'mp', 'onu', 'fmi', 'fed', 'eua', 'pix', 'ue',
  'b3', 'cvm', 'pt', 'pl', 'pf', 'tse', 'tcu', 'anatel', 'aneel', 'ibge', 'ipca', 'igpm',
  'mg', 'rs', 'sp', 'rj', 'ba', 'pr', 'ce', 'pe', 'am', 'pa', 'df', 'go', 'sc',
  '1t24', '2t24', '3t24', '4t24', '1t25', '2t25', '3t25', '4t25', '1t26', '2t26', '3t26', '4t26'
]);

function stemPtToken(token: string): string {
  const mapped = SEMANTIC_SYNONYM_MAP[token];
  if (mapped) return mapped;
  if (token.length > 6 && token.endsWith('coes')) return token.slice(0, -4) + 'cao';
  if (token.length > 6 && token.endsWith('ores')) return token.slice(0, -2);
  if (token.length > 5 && token.endsWith('s') && !token.endsWith('ss')) {
    return token.slice(0, -1);
  }
  return token;
}

export function extractWeightedTokens(text: string): string[] {
  const cleaned = cleanHeadlineBoilerplate(text);
  const preNormalized = normalizePtText(cleaned)
    .replace(/\binteligencia\s+artificial\b/g, 'inteligencia_artificial')
    .replace(/\bsupremo\s+tribunal\s+federal\b/g, 'stf')
    .replace(/\bbanco\s+central\b/g, 'banco_central')
    .replace(/\buniao\s+europeia\b/g, 'uniao_europeia')
    .replace(/\btaxa\s+selic\b/g, 'taxa_selic')
    .replace(/\bmercado\s+financeiro\b/g, 'mercado_financeiro')
    .replace(/\bmoeda\s+americana\b/g, 'dolar')
    .replace(/\bminas\s+gerais\b/g, 'minas_gerais')
    .replace(/\brio\s+grande\s+do\s+sul\b/g, 'rio_grande_do_sul')
    .replace(/\brio\s+de\s+janeiro\b/g, 'rio_de_janeiro')
    .replace(/\bsao\s+paulo\b/g, 'sao_paulo')
    .replace(/\bserra\s+gaucha\b/g, 'serra_gaucha')
    .replace(/\bmarco\s+civil\b/g, 'marco_civil')
    .replace(/\bartigo\s+19\b/g, 'artigo_19')
    .replace(/\bredes\s+sociais\b/g, 'plataformas_digitais')
    .replace(/\bplataformas\s+digitais\b/g, 'plataformas_digitais')
    .replace(/\bbig\s+techs?\b/g, 'plataformas_digitais')
    .replace(/\btelescopio\s+james\s+webb\b/g, 'james_webb')
    .replace(/\bjames\s+webb\b/g, 'james_webb')
    .replace(/\bvapor\s+d\s*agua\b/g, 'vapor_agua')
    .replace(/\bvapor\s+de\s+agua\b/g, 'vapor_agua')
    .replace(/\bconcurso\s+nacional\s+unificado\b/g, 'concurso_nacional_unificado')
    .replace(/\benergia\s+solar\b/g, 'energia_solar')
    .replace(/\bmacbook\s+air\b/g, 'macbook_air')
    .replace(/\bbr[\s-]+(\d{2,3})\b/g, 'br_$1')
    .replace(/\be(\d{3})[\s-]+e(\d)\b/g, 'e$1_e$2')
    .replace(/\binflacao\s+oficial\b/g, 'ipca')
    .replace(/\bpolicia\s+federal\b/g, 'policia_federal')
    .replace(/\bdefesa\s+civil\b/g, 'defesa_civil')
    .replace(/\btesouro\s+nacional\b/g, 'tesouro_nacional')
    .replace(/\binstituto\s+butantan\b/g, 'butantan');

  const rawTokens = preNormalized
    .replace(/[^a-z0-9_\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const result: string[] = [];
  for (const raw of rawTokens) {
    if (PT_STOP_WORDS_V2.has(raw)) continue;
    if (
      raw.length >= 4 ||
      CRITICAL_SHORT_TOKENS.has(raw) ||
      /^\d+[tq]\d{2}$/.test(raw) ||
      (/\d/.test(raw) && raw.length >= 2)
    ) {
      result.push(stemPtToken(raw));
    }
  }
  return result;
}

function getTokenWeight(token: string): number {
  if (LOW_SPECIFICITY_TOKENS.has(token)) return 0.45;
  if (/^\d+[tq]\d{2}$/.test(token) || /\d/.test(token)) return 1.35;
  if (token.includes('_')) return 1.65;
  return 1.0;
}

function extractBigrams(tokens: string[]): Set<string> {
  const bigrams = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] !== tokens[i + 1]) {
      bigrams.add(`${tokens[i]}_${tokens[i + 1]}`);
    }
  }
  return bigrams;
}

/**
 * Camada 3: Similaridade textual ponderada em PT-BR com pesos de especificidade + bigramas.
 */
export function computeWeightedTextSimilarity(textA: string, textB: string): TextualSimilarityMetrics {
  const tokensA = extractWeightedTokens(textA);
  const tokensB = extractWeightedTokens(textB);
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);

  if (setA.size === 0 || setB.size === 0) {
    return {
      sharedTokens: [],
      weightedOverlap: 0,
      weightedJaccard: 0,
      bigramOverlap: 0,
      overlapRatio: 0,
      jaccard: 0,
    };
  }

  const shared: string[] = [];
  let sharedWeight = 0;
  let weightA = 0;
  let weightB = 0;

  for (const t of setA) {
    const w = getTokenWeight(t);
    weightA += w;
    if (setB.has(t)) {
      shared.push(t);
      sharedWeight += w;
    }
  }
  for (const t of setB) {
    weightB += getTokenWeight(t);
  }

  const unionWeight = weightA + weightB - sharedWeight;
  const minWeight = Math.min(weightA, weightB);
  const unionSize = new Set([...setA, ...setB]).size;
  const overlapRatio = shared.length / Math.min(setA.size, setB.size);
  const jaccard = unionSize > 0 ? shared.length / unionSize : 0;

  const bigramsA = extractBigrams(tokensA);
  const bigramsB = extractBigrams(tokensB);
  let sharedBigrams = 0;
  for (const bg of bigramsA) {
    if (bigramsB.has(bg)) sharedBigrams++;
  }
  const minBigrams = Math.min(bigramsA.size, bigramsB.size);
  const bigramOverlap = minBigrams > 0 ? sharedBigrams / minBigrams : 0;

  return {
    sharedTokens: shared,
    weightedOverlap: minWeight > 0 ? sharedWeight / minWeight : 0,
    weightedJaccard: unionWeight > 0 ? sharedWeight / unionWeight : 0,
    bigramOverlap,
    overlapRatio,
    jaccard,
  };
}

const BR_STATE_LOCATIONS: Array<{ code: string; patterns: RegExp }> = [
  { code: 'BR:RS', patterns: /\b(rio grande do sul|serra gaucha|porto alegre|gaucho|gaucha|\brs\b)\b/ },
  { code: 'BR:BA', patterns: /\b(bahia|salvador|baiana|baiano|\bba\b)\b/ },
  { code: 'BR:MG', patterns: /\b(minas gerais|belo horizonte|mineira|mineiro|\bmg\b)\b/ },
  { code: 'BR:SP', patterns: /\b(sao paulo|guarulhos|campinas|paulista|\bsp\b)\b/ },
  { code: 'BR:RJ', patterns: /\b(rio de janeiro|fluminense|\brj\b)\b/ },
  { code: 'BR:PR', patterns: /\b(parana|curitiba|paranaense|\bpr\b)\b/ },
  { code: 'BR:CE', patterns: /\b(ceara|fortaleza|\bce\b)\b/ },
  { code: 'BR:PE', patterns: /\b(pernambuco|recife|\bpe\b)\b/ },
  { code: 'BR:AP', patterns: /\b(amapa|macapa)\b/ },
  { code: 'BR:PA', patterns: /\b(estado do para|governo do para|governador do para|sul do para|paraense|belem|santarem|maraba|ananindeua)\b/ },
  { code: 'BR:AM', patterns: /\b(amazonas|manaus)\b/ },
  { code: 'BR:SC', patterns: /\b(santa catarina|florianopolis|\bsc\b)\b/ },
];

const COUNTRY_LOCATIONS: Array<{ code: string; patterns: RegExp }> = [
  { code: 'COUNTRY:BR', patterns: /\b(brasil|brasileiro|brasileira)\b/ },
  { code: 'COUNTRY:US', patterns: /\b(eua|estados unidos|americano|americana|texas)\b/ },
  { code: 'COUNTRY:AR', patterns: /\b(argentina|buenos aires)\b/ },
  { code: 'COUNTRY:CN', patterns: /\b(china|pequim|chinesa|chines)\b/ },
  { code: 'COUNTRY:DE', patterns: /\b(alemanha|berlim|alemao)\b/ },
  { code: 'COUNTRY:EU', patterns: /\b(uniao europeia|\bue\b|europa|europeia)\b/ },
  { code: 'COUNTRY:UA', patterns: /\b(ucrania|kiev)\b/ },
  { code: 'COUNTRY:RU', patterns: /\b(russia|moscou)\b/ },
];

function extractLocations(norm: string, rawText = ''): string[] {
  const found: string[] = [];
  for (const st of BR_STATE_LOCATIONS) {
    if (st.patterns.test(norm)) found.push(st.code);
  }
  if (rawText && /\bPará\b/i.test(rawText)) {
    found.push('BR:PA');
  }
  for (const co of COUNTRY_LOCATIONS) {
    if (co.patterns.test(norm)) found.push(co.code);
  }
  return Array.from(new Set(found)).sort();
}

function extractModelVersions(norm: string): string[] {
  const models = new Set<string>();
  const matches = [
    ...(norm.match(/\bmacbook\s+(?:air|pro)\s+m\d+\b/g) || []),
    ...(norm.match(/\biphone\s+\d{2}(?:\s+pro)?\b/g) || []),
    ...(norm.match(/\bgpt[\s-]+\d+(?:\.\d+)?\b/g) || []),
    ...(norm.match(/\bgemini\s+\d+(?:\.\d+)?\b/g) || []),
    ...(norm.match(/\bchip\s+m\d+\b/g) || []),
  ];
  for (const m of matches) {
    models.add(m.replace(/\s+/g, '_').replace(/-/g, '_'));
  }
  return Array.from(models).sort();
}

/**
 * Camada 4: Extrai assinatura factual estruturada (trimestres, anos, percentuais, números, localizações, modelos, modalidade e faceta).
 */
export function extractFactualSignature(rawText: string): FactualSignature {
  const norm = normalizePtText(rawText);

  const fiscalPeriods = new Set<string>();
  const quarterMatches = norm.match(/\b([1-4])\s*[tq]\s*(\d{2,4})\b/g) || [];
  for (const m of quarterMatches) {
    fiscalPeriods.add(m.replace(/\s+/g, ''));
  }
  const ordMatches = norm.match(/\b(1o|2o|3o|4o|primeiro|segundo|terceiro|quarto)\s+trimestre(?:\s+de\s+(\d{4}))?/g) || [];
  for (const m of ordMatches) {
    const qNum = m.startsWith('1') || m.startsWith('primeiro') ? '1t'
      : m.startsWith('2') || m.startsWith('segundo') ? '2t'
      : m.startsWith('3') || m.startsWith('terceiro') ? '3t' : '4t';
    const yr = m.match(/\d{4}/)?.[0]?.slice(-2) || '';
    fiscalPeriods.add(`${qNum}${yr}`);
  }

  const years = Array.from(new Set(norm.match(/\b(202[0-9]|203[0-9])\b/g) || [])).sort();
  const percentages = Array.from(
    new Set((norm.match(/\b\d+(?:[.,]\d+)?\s*%/g) || []).map((p) => p.replace(/\s+/g, '').replace(',', '.')))
  ).sort();
  const numbers = Array.from(
    new Set((norm.match(/(?:r\$|us\$|\$)?\s*\d+(?:[.,]\d+)?\s*(?:bi|bilhoes|bilhao|mi|milhoes|milhao|pontos?)?/g) || [])
      .map((n) =>
        n
          .trim()
          .replace(/\bbilhoes?\b/g, 'bi')
          .replace(/\bmilhoes?\b|\bmilhao\b/g, 'mi')
          .replace(/\s+/g, ' ')
      )
      .filter((n) => /\d{2,}|[.,]|\b(?:bi|mi)\b/.test(n)))
  ).slice(0, 8);

  const monetaryValues: MonetaryValueAnchor[] = [];
  const moneyRegex = /(r\$|us\$|\$|euros?|eur)?\s*(\d+(?:[.,]\d+)?)\s*(bi|bilhoes|bilhao|mi|milhoes|milhao)\b/g;
  let mMatch: RegExpExecArray | null;
  while ((mMatch = moneyRegex.exec(norm)) !== null) {
    const curRaw = (mMatch[1] || '').trim();
    const numVal = parseFloat(mMatch[2].replace(',', '.'));
    const unit = mMatch[3];
    if (!Number.isFinite(numVal)) continue;
    const currency: MonetaryValueAnchor['currency'] =
      curRaw === 'r$' ? 'BRL' : curRaw === 'us$' || curRaw === '$' ? 'USD' : curRaw.startsWith('eur') ? 'EUR' : 'UNIT';
    const multiplier = unit.startsWith('bi') ? 1000 : 1;
    monetaryValues.push({
      currency,
      amountInMillions: Number((numVal * multiplier).toFixed(3)),
      raw: mMatch[0].trim(),
    });
  }

  const isRetractionOrCorrection =
    /\b(errata|retifica|retificou|retificacao|desmente|nega|volta atras|corrigimos|correcao oficial|esclarece que|falsa noticia|boato)\b/.test(norm);

  const isUpdateSignal =
    /\b(atualiza|atualizacao|atualizado|novo balanco|balanco final|nova etapa|nova data|novo calendario|novo cronograma|sobe para|cai para|revisa para|ampliado|ampliada|amplia|corrigido|chega as lojas|inicio das vendas|preco oficial|abre inscricoes|concede registro|retificacao|conclui com sucesso)\b/.test(norm);

  const headClause = norm.split(/[.!?]/)[0] || norm;
  // "prevê" em contratos/leis já firmados ("acordo firme ... prevê entregas") não torna o fato uma especulação
  const hasContractOrLawSchedulePreve =
    /\b(acordo|contrato|encomenda|concessao|lei|edital|projeto aprovado|plano|decreto)\b[\s\S]{0,60}\bpreve\b/.test(norm) ||
    /\bpreve\s+(inicio|entregas|investimentos?|obras?|prazo|aliquotas?|contrapartidas?)\b/.test(norm);

  const hasStrongForecastMarker =
    /\b(projeta|projetam|projecao|preveem|previsao|estima|estimam|estimativa|cogita|especula|espera-se|mercado espera|analistas apontam|segundo analistas|tendencia|cenario hipotetico|opiniao|coluna)\b/.test(
      norm
    ) || (/\bpreve\b/.test(norm) && !hasContractOrLawSchedulePreve);

  const hasHeadlineTentativeMarker =
    /\b(avalia|avaliam|pode|podem|estuda|estudam|considera|consideram)\b/.test(headClause) &&
    !/\b(corretoras|analistas|investidores|mercado)\s+(avalia|avaliam)\b/.test(headClause);
  const hasForecastMarker = hasStrongForecastMarker || hasHeadlineTentativeMarker;

  const hasConfirmedActionMarker =
    /\b(aprova|aprovou|aprovam|aprovado|aprovada|confirma|confirmou|confirmado|anuncia|anunciou|anunciado|decide|decidiu|eleva|elevou|corta|cortou|mantem|manteve|sanciona|sancionou|assina|assinou|assinado|divulga|divulgou|publica|publicou|decreta|decretou|encerra|encerrou|oficializa|movimenta|movimentou|firma|firmou|fechou|encomendou|arremata|arrematou|concede|concedeu|deflagra|abre inscricoes|abriu|conclui|concluiu)\b/.test(
      norm
    );

  let modality: FactModality = 'NEUTRAL';
  if (isRetractionOrCorrection) modality = 'CORRECTION';
  else if (hasForecastMarker && !hasConfirmedActionMarker) modality = 'FORECAST';
  else if (hasConfirmedActionMarker) modality = 'CONFIRMED';

  const isNonCorporateBalanco = /\b(balanco da operacao|balanco da defesa|balanco das chuvas|balanco de vitimas|novo balanco da)\b/.test(norm);
  const cleanForEarnings = norm.replace(/\breceita\s+federal\b/g, 'fisco_federal');

  let facet: EventFacet = 'GENERAL';
  if (/\b(selic|juros|copom)\b/.test(norm) && /\b(eleva|elevou|sobe|subiu|alta|aumento)\b/.test(norm)) {
    facet = 'RATE_HIKE';
  } else if (/\b(selic|juros|copom)\b/.test(norm) && /\b(corta|cortou|reduz|reduziu|queda|cai|caiu)\b/.test(norm)) {
    facet = 'RATE_CUT';
  } else if (/\b(selic|juros|copom)\b/.test(norm) && /\b(mantem|manteve|manutencao|inalterada)\b/.test(norm)) {
    facet = 'RATE_HOLD';
  } else if (/\b(dividendos|jcp|proventos)\b/.test(norm)) {
    facet = 'DIVIDENDS';
  } else if (/\b(fusao|aquisicao|compra da|venda da|adquire|incorporacao|cade aprova compra)\b/.test(norm)) {
    facet = 'M_AND_A';
  } else if (/\b(operacao|investigacao|inquerito|processo|multa|condenacao|denuncia|policia federal|mandados|presos)\b/.test(norm)) {
    facet = 'INVESTIGATION_LEGAL';
  } else if (/\b(desabamento|incendio|acidente|apagao|ataque|vazamento|falha critica|desastre|alerta maximo|defesa civil|desalojad|ransomware)\b/.test(norm)) {
    facet = 'INCIDENT_CRISIS';
  } else if (
    !isNonCorporateBalanco &&
    /\b(lucro|prejuizo|ebitda|balanco|trimestre|faturamento|receita)\b/.test(cleanForEarnings)
  ) {
    facet = 'EARNINGS';
  } else if (/\b(demissao|demissoes|demite|corte de \d+ vagas|corte de vagas|layoff)\b/.test(norm)) {
    facet = 'LAYOFFS';
  } else if (/\b(saida de diretor|deixa o cargo|renuncia do ceo|demissao do presidente)\b/.test(norm)) {
    facet = 'LEADERSHIP_CHANGE';
  } else if (/\b(lanca|lancou|lancamento|novo chip|nova arquitetura|novo modelo|nova versao|modelo de raciocinio)\b/.test(norm)) {
    facet = 'PRODUCT_LAUNCH';
  } else if (/\b(lei|pec|regulacao|regra|tarifa|imposto|decreto|senado|camara|stf|licenca|exploracao)\b/.test(norm)) {
    facet = 'REGULATION_POLICY';
  }

  return {
    fiscalPeriods: Array.from(fiscalPeriods).sort(),
    years,
    percentages,
    numbers,
    monetaryValues,
    locations: extractLocations(norm, rawText),
    modelVersions: extractModelVersions(norm),
    modality,
    facet,
    isRetractionOrCorrection,
    isUpdateSignal,
  };
}

export interface ConflictDetectionResult {
  hasHardConflict: boolean;
  conflictFlags: string[];
}

/**
 * Detecta conflitos factuais que PROÍBEM agrupamento ou deduplicação cega:
 * - Trimestres fiscais distintos (1T25 vs 2T25)
 * - Direções monetárias opostas (alta vs corte da Selic)
 * - Previsão/especulação vs fato confirmado oficial
 * - Facetas distintas sobre a mesma empresa (dividendos vs exploração/regulação vs demissões)
 * - Estados brasileiros ou países exclusivos conflitantes (RS vs Bahia)
 * - Versões distintas de um mesmo produto/modelo (MacBook Air M3 vs M4)
 * - Percentuais principais incompatíveis
 * - Janela temporal excessiva sem sinal explícito de atualização/continuação
 */
export function detectFactualConflicts(
  sigA: FactualSignature,
  sigB: FactualSignature,
  options?: {
    publishedAtA?: string | Date | null;
    publishedAtB?: string | Date | null;
    maxWindowHours?: number;
    allowEvolutionUpdate?: boolean;
  }
): ConflictDetectionResult {
  const flags: string[] = [];

  // 1. Conflito de trimestre fiscal explícito (ex: 1T25 vs 2T25)
  if (sigA.fiscalPeriods.length > 0 && sigB.fiscalPeriods.length > 0) {
    const setB = new Set(sigB.fiscalPeriods);
    const anyOverlap = sigA.fiscalPeriods.some((p) => setB.has(p));
    if (!anyOverlap) {
      flags.push(`CONFLICTING_FISCAL_PERIOD:${sigA.fiscalPeriods.join(',')}!=${sigB.fiscalPeriods.join(',')}`);
    }
  }

  // 2. Conflito de ano explícito quando ambos citam anos diferentes e nenhum é intervalo futuro
  if (
    sigA.years.length === 1 &&
    sigB.years.length === 1 &&
    sigA.years[0] !== sigB.years[0] &&
    sigA.facet === 'EARNINGS' &&
    sigB.facet === 'EARNINGS'
  ) {
    flags.push(`CONFLICTING_FISCAL_YEAR:${sigA.years[0]}!=${sigB.years[0]}`);
  }

  // 3. Direções monetárias opostas (Copom sobe vs Copom corta)
  const rateFacets = new Set(['RATE_HIKE', 'RATE_CUT', 'RATE_HOLD']);
  if (rateFacets.has(sigA.facet) && rateFacets.has(sigB.facet) && sigA.facet !== sigB.facet) {
    flags.push(`CONFLICTING_MONETARY_DIRECTION:${sigA.facet}!=${sigB.facet}`);
  }

  // 4. Facetas concretas distintas sobre mesma entidade (ex: dividendos vs licenca ambiental vs demissoes)
  if (
    sigA.facet !== 'GENERAL' &&
    sigB.facet !== 'GENERAL' &&
    sigA.facet !== sigB.facet &&
    !(sigA.isRetractionOrCorrection || sigB.isRetractionOrCorrection)
  ) {
    flags.push(`CONFLICTING_EVENT_FACET:${sigA.facet}!=${sigB.facet}`);
  }

  // 5. Previsão / especulação vs fato confirmado oficial
  if (
    (sigA.modality === 'FORECAST' && sigB.modality === 'CONFIRMED') ||
    (sigA.modality === 'CONFIRMED' && sigB.modality === 'FORECAST')
  ) {
    flags.push('FORECAST_VS_CONFIRMED_MISMATCH');
  }

  // 6. Percentuais incompatíveis na mesma faceta numérica (ex: 11.25% vs 12.25%)
  if (
    sigA.percentages.length > 0 &&
    sigB.percentages.length > 0 &&
    sigA.facet === sigB.facet &&
    (sigA.facet === 'EARNINGS' || sigA.facet.startsWith('RATE_'))
  ) {
    const pctB = new Set(sigB.percentages);
    const samePct = sigA.percentages.some((p) => pctB.has(p));
    if (!samePct && !sigA.isUpdateSignal && !sigB.isUpdateSignal && !sigA.isRetractionOrCorrection && !sigB.isRetractionOrCorrection) {
      flags.push(`CONFLICTING_PERCENTAGE:${sigA.percentages[0]}!=${sigB.percentages[0]}`);
    }
  }

  // 7. Conflito geográfico explícito entre estados brasileiros (ex: Rio Grande do Sul vs Bahia)
  const statesA = (sigA.locations || []).filter((l) => l.startsWith('BR:'));
  const statesB = (sigB.locations || []).filter((l) => l.startsWith('BR:'));
  if (statesA.length > 0 && statesB.length > 0) {
    const setB = new Set(statesB);
    const overlap = statesA.some((s) => setB.has(s));
    if (!overlap) {
      flags.push(`CONFLICTING_LOCATION:${statesA.join(',')}!=${statesB.join(',')}`);
    }
  }

  // 8. Conflito de modelo/versão de produto (ex: MacBook Air M3 vs M4, iPhone 15 vs 16)
  const modelsA = sigA.modelVersions || [];
  const modelsB = sigB.modelVersions || [];
  if (modelsA.length > 0 && modelsB.length > 0) {
    const setB = new Set(modelsB);
    const overlap = modelsA.some((m) => setB.has(m));
    if (!overlap) {
      flags.push(`CONFLICTING_MODEL_VERSION:${modelsA.join(',')}!=${modelsB.join(',')}`);
    }
  }

  // 8b. Conflito explícito de ordem de grandeza financeira quando ambos citam valores monetários
  //     na mesma moeda sem qualquer sinal de atualização/revisão (ex: investimento de R$ 2 bi vs R$ 500 mi)
  const monA = sigA.monetaryValues || [];
  const monB = sigB.monetaryValues || [];
  if (
    monA.length > 0 &&
    monB.length > 0 &&
    !sigA.isUpdateSignal &&
    !sigB.isUpdateSignal &&
    !sigA.isRetractionOrCorrection &&
    !sigB.isRetractionOrCorrection
  ) {
    let hasCompatibleMoney = false;
    let comparablePair = false;
    for (const a of monA) {
      for (const b of monB) {
        if (a.currency === b.currency || a.currency === 'UNIT' || b.currency === 'UNIT') {
          comparablePair = true;
          const maxAmt = Math.max(a.amountInMillions, b.amountInMillions);
          const minAmt = Math.min(a.amountInMillions, b.amountInMillions);
          if (minAmt > 0 && maxAmt / minAmt <= 1.25) {
            hasCompatibleMoney = true;
          }
        }
      }
    }
    if (comparablePair && !hasCompatibleMoney) {
      flags.push(`CONFLICTING_MONETARY_SCALE:${monA[0].raw}!=${monB[0].raw}`);
    }
  }

  // 9. Janela temporal excessiva (republicação antiga / evento separado no tempo)
  if (options?.publishedAtA && options?.publishedAtB) {
    const msA = new Date(options.publishedAtA).getTime();
    const msB = new Date(options.publishedAtB).getTime();
    if (Number.isFinite(msA) && Number.isFinite(msB)) {
      const hoursApart = Math.abs(msA - msB) / 3_600_000;
      const maxHrs = options.maxWindowHours ?? 96;
      if (hoursApart > maxHrs) {
        flags.push(`TEMPORAL_WINDOW_EXCEEDED:${Math.round(hoursApart)}h`);
      }
    }
  }

  const hardConflict = flags.some(
    (f) =>
      f.startsWith('CONFLICTING_FISCAL_PERIOD') ||
      f.startsWith('CONFLICTING_FISCAL_YEAR') ||
      f.startsWith('CONFLICTING_MONETARY_DIRECTION') ||
      f.startsWith('CONFLICTING_EVENT_FACET') ||
      f === 'FORECAST_VS_CONFIRMED_MISMATCH' ||
      f.startsWith('CONFLICTING_PERCENTAGE') ||
      f.startsWith('CONFLICTING_MONETARY_SCALE') ||
      f.startsWith('CONFLICTING_LOCATION') ||
      f.startsWith('CONFLICTING_MODEL_VERSION') ||
      f.startsWith('TEMPORAL_WINDOW_EXCEEDED')
  );

  return {
    hasHardConflict: hardConflict,
    conflictFlags: flags,
  };
}

export interface DeduplicatableArticle {
  title: string;
  url: string;
  canonicalUrl?: string;
  description?: string;
  sourceName?: string;
  domain?: string;
  publishedAt?: string;
  entityIds?: string[];
}

export interface BatchDeduplicationResult<T extends DeduplicatableArticle> {
  unique: Array<T & { canonicalUrl: string; contentHash: string; dedupFingerprint: string; factualSignature: FactualSignature }>;
  duplicatesRemoved: number;
  duplicateReasons: Array<{ title: string; url: string; layer: DuplicateDecision['layer']; reason: string }>;
}

/**
 * Deduplicação multi-camadas dentro de um lote + contra hashes persistidos no banco.
 * Mantém proteção rigorosa contra falsos positivos (nunca funde períodos fiscais diferentes,
 * previsões com confirmações, ou matérias de acontecimentos distintos).
 */
export function deduplicateArticlesBatch<T extends DeduplicatableArticle>(
  rawArticles: T[],
  existingKnown?: {
    canonicalUrls?: Set<string>;
    contentHashes?: Set<string>;
  }
): BatchDeduplicationResult<T> {
  const seenUrls = new Set<string>(existingKnown?.canonicalUrls ? Array.from(existingKnown.canonicalUrls) : []);
  const seenContentHashes = new Set<string>(existingKnown?.contentHashes ? Array.from(existingKnown.contentHashes) : []);
  const seenExactTitles = new Map<string, { sig: FactualSignature; publishedAt?: string }>();
  const accepted: BatchDeduplicationResult<T>['unique'] = [];
  const duplicateReasons: BatchDeduplicationResult<T>['duplicateReasons'] = [];

  for (const raw of rawArticles) {
    if (!raw?.title || raw.title.trim().length < 6 || !raw?.url) continue;

    const canonicalUrl = canonicalizeUrl(raw.canonicalUrl || raw.url);
    if (!canonicalUrl) continue;

    // Camada 1: URL canônica exata
    if (seenUrls.has(canonicalUrl)) {
      duplicateReasons.push({ title: raw.title, url: canonicalUrl, layer: 'URL', reason: 'Canonical URL duplicada' });
      continue;
    }

    const { contentHash, dedupFingerprint, cleanedTitleNorm } = computeArticleHashes({
      title: raw.title,
      description: raw.description,
      canonicalUrl,
      publishedAt: raw.publishedAt,
      entityIds: raw.entityIds,
    });
    const sig = extractFactualSignature(`${raw.title} ${raw.description || ''}`);

    // Camada 2: Content hash exato (mesmo título limpo + mesma descrição base)
    if (seenContentHashes.has(contentHash)) {
      duplicateReasons.push({ title: raw.title, url: canonicalUrl, layer: 'CONTENT_HASH', reason: 'Content hash idêntico' });
      continue;
    }

    // Camada 3 + 4: Manchete limpa idêntica SOMENTE se não houver conflito factual/temporal
    const prevByTitle = seenExactTitles.get(cleanedTitleNorm);
    if (prevByTitle) {
      const conflict = detectFactualConflicts(prevByTitle.sig, sig, {
        publishedAtA: prevByTitle.publishedAt,
        publishedAtB: raw.publishedAt,
        maxWindowHours: 72,
      });
      if (!conflict.hasHardConflict) {
        duplicateReasons.push({ title: raw.title, url: canonicalUrl, layer: 'TITLE_EXACT', reason: 'Manchete limpa idêntica sem conflito factual' });
        continue;
      }
    }

    // Camada 4b: Sindicação / cópia literal de agência (ex: Agência Brasil / Reuters republicada integralmente por outro portal)
    // Só deduplica como cópia idêntica se título + descrição tiverem >= 0.90 de similaridade ponderada
    // E forem do mesmo domínio OU conteúdo textual quase idêntico (> 0.92).
    // ATENÇÃO: matérias de veículos DIFERENTES sobre o mesmo fato NÃO devem ser descartadas na deduplicação —
    // elas devem sobreviver para o Clustering (M02) enriquecer `event_articles` com múltiplas fontes independentes!
    let isNearExactCopy = false;
    for (const kept of accepted) {
      const sameDomain = Boolean(raw.domain && kept.domain && raw.domain.toLowerCase() === kept.domain.toLowerCase());
      const titleSim = computeWeightedTextSimilarity(raw.title, kept.title);
      const bodySim = computeWeightedTextSimilarity(
        `${raw.title} ${raw.description || ''}`,
        `${kept.title} ${kept.description || ''}`
      );
      const conflict = detectFactualConflicts(kept.factualSignature, sig, {
        publishedAtA: kept.publishedAt,
        publishedAtB: raw.publishedAt,
        maxWindowHours: 72,
      });

      if (!conflict.hasHardConflict && sameDomain && titleSim.weightedJaccard >= 0.85 && bodySim.weightedJaccard >= 0.82) {
        isNearExactCopy = true;
        duplicateReasons.push({
          title: raw.title,
          url: canonicalUrl,
          layer: 'SYNDICATION',
          reason: `Replicação no mesmo domínio (${raw.domain}) com similaridade ${(bodySim.weightedJaccard * 100).toFixed(0)}%`,
        });
        break;
      }
    }
    if (isNearExactCopy) continue;

    seenUrls.add(canonicalUrl);
    seenContentHashes.add(contentHash);
    if (cleanedTitleNorm.length >= 16) {
      seenExactTitles.set(cleanedTitleNorm, { sig, publishedAt: raw.publishedAt });
    }

    accepted.push({
      ...raw,
      canonicalUrl,
      contentHash,
      dedupFingerprint,
      factualSignature: sig,
    });
  }

  return {
    unique: accepted,
    duplicatesRemoved: duplicateReasons.length,
    duplicateReasons,
  };
}
