/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6.1.1 — Motor Determinístico de Matching de Entidades Reais
 *
 * Regras estritas:
 * 1. Vincula acontecimentos APENAS a entidades ativas já registradas em public.entities
 *    (e seus aliases oficiais em public.entity_aliases). Nunca inventa novas entidades.
 * 2. Correspondência por fronteiras de palavra/token após normalização unicode,
 *    com proteção contra falsos positivos em siglas curtas (<= 3 chars exigem caixa alta)
 *    e nomes próprios homônimos de palavras comuns ("Meta", "Vale", "Azul", "Vivo", "Casa").
 * 3. Diagnóstico completo de catálogo, termos descartados e erros (sem swallows silenciosos).
 * 4. Persistência idempotente em lote em public.event_entities (1 query multi-row + ON CONFLICT DO NOTHING).
 */

export interface EntityCatalogEntry {
  id: string;
  name: string;
  slug?: string | null;
  type?: string | null;
  isActive?: boolean;
  aliases?: string[];
}

export interface EntityCatalogDiagnostics {
  catalogTotalEntities: number;
  activeEntities: number;
  inactiveEntities: number;
  aliasesTablePresent: boolean;
  aliasesLoaded: number;
  entitiesWithAliases: number;
  distributionByType: Record<string, number>;
  compiledMatchersCount: number;
  discardedTerms: Array<{ entityName: string; term: string; reason: string }>;
  errors: string[];
}

export interface CompiledEntityPattern {
  normalizedTerm: string;
  originalTerm: string;
  requireCaseSensitive: boolean;
  regex: RegExp;
  ambiguousKey?: string;
}

export interface CompiledEntityMatcher {
  entityId: string;
  name: string;
  patterns: CompiledEntityPattern[];
}

const STOPWORD_ALIASES = new Set([
  'para', 'como', 'mais', 'sobre', 'entre', 'apos', 'antes', 'contra',
  'brasil', 'governo', 'estado', 'mercado', 'grupo', 'banco', 'rede', 'nova', 'novo',
  'nacional', 'federal', 'publico', 'publica', 'social', 'sistema', 'holding',
]);

const SHORT_PT_FUNCTION_WORDS = new Set([
  'com', 'sem', 'por', 'dos', 'das', 'nos', 'nas', 'seu', 'sua', 'uma', 'uns',
  'ate', 'nao', 'sim', 'dia', 'ano', 'mes', 'vez', 'lei', 'ato', 'uso', 'fim',
  'sul', 'luz', 'voz', 'paz', 'mas', 'nem', 'que', 'ser', 'ter', 'ver', 'aos',
  'num', 'ele', 'ela', 'sao', 'foi', 'era', 'tem', 'sob', 'pra', 'pro',
]);

const AMBIGUOUS_SHORT_PROPER_NOUNS = new Set([
  'gol', 'via', 'oi', 'tim', 'rio', 'mar', 'sol', 'lar',
]);

const AMBIGUOUS_COMMON_WORD_PROPER_NOUNS = new Set([
  'vale', 'azul', 'vivo', 'brava', 'aura', 'soma', 'casa', 'meta', 'rede', 'tempo', 'banco', 'gol', 'via',
]);

const AMBIGUOUS_COLLOCATION_EXCLUSIONS: Record<string, RegExp> = {
  meta: /\bmeta\s+(?:fiscal|de\s+inflacao|inflacionaria|ambiental|climatica|anual|de\s+crescimento|para\s+20\d{2}|do\s+governo|primaria)\b/i,
  vale: /\bvale[-\s]+(?:transporte|refeicao|alimentacao|presente|cultura|gas|pedagio|pena)\b/i,
  azul: /\b(?:cor|tom|ceu|caneta)\s+azul\b|\bazul[-\s]+(?:celeste|marinho|claro|escuro|turquesa)\b/i,
  vivo: /\b(?:ao|em)\s+vivo\b/i,
  casa: /\bcasa\s+(?:branca|civil|propria|popular|legislativa|das\s+leis)\b/i,
  gol: /\b(?:marcou|fez|sofreu|goleiro|placar|jogo|partida|campeonato|tempo|chute)\b/i,
};

const LEGAL_SUFFIX_REGEX = /(?:^|\s)(s\.?a\.?|ltda\.?|inc\.?|corp\.?|llc|plc|s\/a|holdings?|platforms?)(?=\s|$|[.,;:])/gi;

function stripLegalSuffixes(raw: string): string {
  return String(raw || '')
    .replace(LEGAL_SUFFIX_REGEX, ' ')
    .replace(/[.,;:\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeEntityText(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'`´]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSafeDerivedCandidate(rawTerm: string): boolean {
  const clean = String(rawTerm || '').trim();
  if (!clean) return false;
  const norm = normalizeEntityText(clean);
  if (!norm || STOPWORD_ALIASES.has(norm)) return false;
  if (norm.length >= 4) return true;
  return /^[A-Z0-9]{2,5}$/.test(clean);
}

function deriveCandidateTerms(entry: EntityCatalogEntry): Array<{ original: string; normalized: string }> {
  const seen = new Set<string>();
  const terms: Array<{ original: string; normalized: string }> = [];

  const addTerm = (rawTerm: string) => {
    const clean = String(rawTerm || '').trim();
    if (!clean) return;
    const norm = normalizeEntityText(clean);
    if (!norm || norm.length < 2) return;
    if (STOPWORD_ALIASES.has(norm)) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    terms.push({ original: clean, normalized: norm });
  };

  addTerm(entry.name);

  // Variação segura sem sufixo societário (ex: "Petrobras S.A." -> "Petrobras", "Meta Platforms" -> "Meta")
  const strippedLegal = stripLegalSuffixes(entry.name);
  if (strippedLegal && strippedLegal !== entry.name && isSafeDerivedCandidate(strippedLegal)) {
    addTerm(strippedLegal);
  }

  // Variação segura sem parênteses (ex: "Supremo Tribunal Federal (STF)" -> "Supremo Tribunal Federal")
  const withoutParens = String(entry.name || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutParens && withoutParens !== entry.name && isSafeDerivedCandidate(withoutParens)) {
    addTerm(withoutParens);
    const strippedParensLegal = stripLegalSuffixes(withoutParens);
    if (strippedParensLegal && strippedParensLegal !== withoutParens && isSafeDerivedCandidate(strippedParensLegal)) {
      addTerm(strippedParensLegal);
    }
  }

  // Sufixo institucional PT-BR ("Banco Central do Brasil" -> "Banco Central") somente se restar >= 2 tokens e >= 8 chars
  const baseForInst = stripLegalSuffixes(withoutParens || entry.name);
  const withoutDoBrasil = baseForInst
    .replace(/\s+(?:do\s+brasil|da\s+republica)\s*$/i, '')
    .trim();
  if (
    withoutDoBrasil &&
    withoutDoBrasil !== baseForInst &&
    normalizeEntityText(withoutDoBrasil).split(' ').length >= 2 &&
    normalizeEntityText(withoutDoBrasil).length >= 8 &&
    isSafeDerivedCandidate(withoutDoBrasil)
  ) {
    addTerm(withoutDoBrasil);
  }

  // Separadores compostos oficiais ("Petróleo Brasileiro S.A. - Petrobras" ou "Alphabet / Google")
  const segments = String(withoutParens || entry.name)
    .split(/\s+[-\/]\s+/)
    .map((s) => stripLegalSuffixes(s))
    .filter(Boolean);
  if (segments.length > 1) {
    for (const seg of segments) {
      if (isSafeDerivedCandidate(seg) && normalizeEntityText(seg).length >= 5) {
        addTerm(seg);
      } else if (/^[A-Z0-9]{2,5}$/.test(seg)) {
        addTerm(seg);
      }
    }
  }

  // Conteúdo entre parênteses como sigla explícita no nome oficial (ex: "Banco Central (BC)" -> "BC")
  const parenMatches = String(entry.name || '').match(/\(([A-Za-z0-9À-ÿ.\-\s]{2,24})\)/g) || [];
  for (const m of parenMatches) {
    addTerm(m.slice(1, -1));
  }

  for (const alias of entry.aliases || []) {
    addTerm(alias);
  }

  return terms;
}

export function compileEntityMatchersWithDiagnostics(catalog: EntityCatalogEntry[]): {
  matchers: CompiledEntityMatcher[];
  discardedTerms: Array<{ entityName: string; term: string; reason: string }>;
} {
  const matchers: CompiledEntityMatcher[] = [];
  const discardedTerms: Array<{ entityName: string; term: string; reason: string }> = [];

  for (const entry of catalog) {
    if (!entry?.id || !entry?.name) continue;
    if (entry.isActive === false) continue;

    const terms = deriveCandidateTerms(entry);
    const patterns: CompiledEntityPattern[] = [];

    for (const term of terms) {
      const tokens = term.normalized.split(' ').filter(Boolean);
      const trimmedOrig = term.original.trim();
      const isShortSingleToken = tokens.length === 1 && term.normalized.length <= 3;
      const isAcronymOriginal = /^[A-Z0-9]{2,5}$/.test(trimmedOrig);
      const isAmbiguousProperNoun =
        tokens.length === 1 && AMBIGUOUS_COMMON_WORD_PROPER_NOUNS.has(term.normalized);

      if (isShortSingleToken) {
        if (SHORT_PT_FUNCTION_WORDS.has(term.normalized)) {
          discardedTerms.push({
            entityName: entry.name,
            term: trimmedOrig,
            reason: 'SHORT_PT_FUNCTION_WORD',
          });
          continue;
        }
        if (AMBIGUOUS_SHORT_PROPER_NOUNS.has(term.normalized) && !isAcronymOriginal) {
          discardedTerms.push({
            entityName: entry.name,
            term: trimmedOrig,
            reason: 'AMBIGUOUS_SHORT_LOWERCASE',
          });
          continue;
        }
        // Sigla curta válida (mesmo se salva em minúscula no alias, ex: "bc", "stf", "b3"):
        // compila estritamente como sigla em CAIXA ALTA para evitar falso positivo em texto comum.
        const upperAcronym = isAcronymOriginal ? trimmedOrig : trimmedOrig.toUpperCase();
        const escapedUpper = escapeRegExp(upperAcronym);
        patterns.push({
          normalizedTerm: term.normalized,
          originalTerm: upperAcronym,
          requireCaseSensitive: true,
          ambiguousKey: AMBIGUOUS_SHORT_PROPER_NOUNS.has(term.normalized) ? term.normalized : undefined,
          regex: new RegExp(`(^|[^A-Za-z0-9À-ÿ])${escapedUpper}($|[^A-Za-z0-9À-ÿ])`),
        });
      } else if (isAmbiguousProperNoun) {
        // Nomes próprios homônimos (ex: "Vale", "Meta", "Azul", "Vivo", "Casa") exigem inicial maiúscula
        const capForm = trimmedOrig.charAt(0).toUpperCase() + trimmedOrig.slice(1).toLowerCase();
        const upperForm = trimmedOrig.toUpperCase();
        const variants = Array.from(new Set([trimmedOrig, capForm, upperForm])).map(escapeRegExp);
        patterns.push({
          normalizedTerm: term.normalized,
          originalTerm: trimmedOrig,
          requireCaseSensitive: true,
          ambiguousKey: term.normalized,
          regex: new RegExp(`(^|[^A-Za-z0-9À-ÿ])(?:${variants.join('|')})($|[^A-Za-z0-9À-ÿ])`),
        });
      } else {
        const escapedNorm = escapeRegExp(term.normalized);
        patterns.push({
          normalizedTerm: term.normalized,
          originalTerm: term.original,
          requireCaseSensitive: false,
          regex: new RegExp(`(^|[^a-z0-9])${escapedNorm}($|[^a-z0-9])`),
        });
      }
    }

    if (patterns.length > 0) {
      matchers.push({
        entityId: String(entry.id),
        name: entry.name,
        patterns,
      });
    } else {
      discardedTerms.push({
        entityName: entry.name,
        term: entry.name,
        reason: 'NO_VALID_PATTERNS_COMPILED',
      });
    }
  }

  return { matchers, discardedTerms };
}

export function compileEntityMatchers(catalog: EntityCatalogEntry[]): CompiledEntityMatcher[] {
  return compileEntityMatchersWithDiagnostics(catalog).matchers;
}

export function matchCompiledEntities(
  rawText: string,
  matchers: CompiledEntityMatcher[]
): string[] {
  const original = String(rawText || '');
  if (!original.trim() || matchers.length === 0) return [];
  const normalized = normalizeEntityText(original);
  const matchedIds: string[] = [];

  for (const matcher of matchers) {
    for (const p of matcher.patterns) {
      if (p.requireCaseSensitive) {
        if (p.regex.test(original)) {
          if (p.ambiguousKey) {
            const exclusionRe = AMBIGUOUS_COLLOCATION_EXCLUSIONS[p.ambiguousKey];
            if (exclusionRe && exclusionRe.test(normalizeEntityText(original))) {
              continue;
            }
          }
          matchedIds.push(matcher.entityId);
          break;
        }
      } else {
        if (p.regex.test(normalized)) {
          matchedIds.push(matcher.entityId);
          break;
        }
      }
    }
  }

  return matchedIds;
}

export function matchEntitiesInText(rawText: string, catalog: EntityCatalogEntry[]): string[] {
  return matchCompiledEntities(rawText, compileEntityMatchers(catalog));
}

export type SqlQueryExecutor = (sql: string, params?: any[]) => Promise<{ rows: any[] }>;

export async function loadActiveEntityCatalogWithDiagnostics(
  queryFn: SqlQueryExecutor
): Promise<{
  catalog: EntityCatalogEntry[];
  diagnostics: EntityCatalogDiagnostics;
}> {
  const diagnostics: EntityCatalogDiagnostics = {
    catalogTotalEntities: 0,
    activeEntities: 0,
    inactiveEntities: 0,
    aliasesTablePresent: false,
    aliasesLoaded: 0,
    entitiesWithAliases: 0,
    distributionByType: {},
    compiledMatchersCount: 0,
    discardedTerms: [],
    errors: [],
  };

  let entitiesRows: any[] = [];
  try {
    const res = await queryFn(
      `SELECT id, name, slug, type, COALESCE(is_active, TRUE) AS is_active
         FROM public.entities
        ORDER BY name ASC`
    );
    entitiesRows = res.rows || [];
  } catch (err: any) {
    // Fallback somente se a coluna is_active ainda não existir em esquema legado
    if (err?.code === '42703' || /is_active/i.test(String(err?.message || ''))) {
      try {
        const legacyRes = await queryFn(
          `SELECT id, name, slug, type FROM public.entities ORDER BY name ASC`
        );
        entitiesRows = (legacyRes.rows || []).map((r) => ({ ...r, is_active: true }));
      } catch (legacyErr: any) {
        diagnostics.errors.push(`ENTITIES_LOAD_FAILED: ${legacyErr?.message || String(legacyErr)}`);
        return { catalog: [], diagnostics };
      }
    } else {
      diagnostics.errors.push(`ENTITIES_LOAD_FAILED: ${err?.message || String(err)}`);
      return { catalog: [], diagnostics };
    }
  }

  diagnostics.catalogTotalEntities = entitiesRows.length;

  const aliasesByEntity = new Map<string, string[]>();
  try {
    const regCheck = await queryFn(`SELECT to_regclass('public.entity_aliases') AS reg`);
    const hasTable = regCheck.rows?.[0] ? Boolean(regCheck.rows[0].reg) : false;
    diagnostics.aliasesTablePresent = hasTable;
    if (hasTable) {
      const aliasRes = await queryFn(`SELECT entity_id, alias FROM public.entity_aliases`);
      for (const row of aliasRes.rows || []) {
        const eid = String(row.entity_id || '').trim();
        const alias = String(row.alias || '').trim();
        if (!eid || !alias) continue;
        const list = aliasesByEntity.get(eid) || [];
        list.push(alias);
        aliasesByEntity.set(eid, list);
        diagnostics.aliasesLoaded++;
      }
    }
  } catch (aliasErr: any) {
    diagnostics.errors.push(`ENTITY_ALIASES_LOAD_FAILED: ${aliasErr?.message || String(aliasErr)}`);
  }

  const activeRows = entitiesRows.filter((r) => r?.id && r?.name && r.is_active !== false);
  diagnostics.activeEntities = activeRows.length;
  diagnostics.inactiveEntities = Math.max(0, entitiesRows.length - activeRows.length);

  const catalog: EntityCatalogEntry[] = activeRows.map((r) => {
    const id = String(r.id);
    const aliases = aliasesByEntity.get(id) || [];
    if (aliases.length > 0) diagnostics.entitiesWithAliases++;
    const typeKey = String(r.type || 'unknown').toLowerCase();
    diagnostics.distributionByType[typeKey] = (diagnostics.distributionByType[typeKey] || 0) + 1;
    return {
      id,
      name: String(r.name),
      slug: r.slug ? String(r.slug) : null,
      type: r.type ? String(r.type) : null,
      isActive: true,
      aliases,
    };
  });

  const compiled = compileEntityMatchersWithDiagnostics(catalog);
  diagnostics.compiledMatchersCount = compiled.matchers.length;
  diagnostics.discardedTerms = compiled.discardedTerms.slice(0, 40);

  return { catalog, diagnostics };
}

export async function loadActiveEntityCatalog(
  queryFn: SqlQueryExecutor
): Promise<EntityCatalogEntry[]> {
  const { catalog } = await loadActiveEntityCatalogWithDiagnostics(queryFn);
  return catalog;
}

export async function linkEventEntities(
  queryFn: SqlQueryExecutor,
  eventId: string,
  entityIds: string[]
): Promise<number> {
  if (!eventId || entityIds.length === 0) return 0;
  const uniqueIds = Array.from(new Set(entityIds.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;

  let inserted = 0;
  const chunkSize = 100;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `($1, $${idx + 2})`).join(', ');
    const res = await queryFn(
      `INSERT INTO public.event_entities (event_id, entity_id)
       VALUES ${placeholders}
       ON CONFLICT (event_id, entity_id) DO NOTHING
       RETURNING entity_id`,
      [eventId, ...chunk]
    );
    inserted += (res.rows || []).length;
  }
  return inserted;
}

export interface BackfillMatchPreview {
  eventId: string;
  eventTitle: string;
  entityIds: string[];
}

export async function backfillEventEntities(options: {
  queryFn: SqlQueryExecutor;
  batchSize?: number;
  limit?: number;
  dryRun?: boolean;
  onlyMissing?: boolean;
}): Promise<{
  scanned: number;
  eventsWithMatches: number;
  linksInserted: number;
  linksPlanned: number;
  dryRun: boolean;
  matchesPreview: BackfillMatchPreview[];
  diagnostics: EntityCatalogDiagnostics;
  errors: string[];
}> {
  const dryRun = options.dryRun !== false;
  const batchSize = Math.max(1, Math.min(200, Number(options.batchSize ?? 50)));
  const maxEvents = Math.max(1, Math.min(5000, Number(options.limit ?? 500)));
  const onlyMissing = options.onlyMissing !== false;

  const { catalog, diagnostics } = await loadActiveEntityCatalogWithDiagnostics(options.queryFn);
  const compiled = compileEntityMatchersWithDiagnostics(catalog);
  const matchers = compiled.matchers;

  let scanned = 0;
  let eventsWithMatches = 0;
  let linksInserted = 0;
  let linksPlanned = 0;
  let offset = 0;
  let unmatchedSkipped = 0;
  const matchesPreview: BackfillMatchPreview[] = [];
  const errors: string[] = [...diagnostics.errors];

  if (matchers.length === 0) {
    return {
      scanned: 0,
      eventsWithMatches: 0,
      linksInserted: 0,
      linksPlanned: 0,
      dryRun,
      matchesPreview,
      diagnostics,
      errors,
    };
  }

  while (scanned < maxEvents) {
    const fetchLimit = Math.min(batchSize, maxEvents - scanned);
    const whereClause = onlyMissing
      ? `WHERE NOT EXISTS (SELECT 1 FROM public.event_entities ee WHERE ee.event_id::text = e.id::text)`
      : '';

    const queryOffset = onlyMissing && !dryRun ? unmatchedSkipped : offset;
    const eventsRes = await options.queryFn(
      `SELECT e.id, e.title, e.summary, e.why_it_matters
         FROM public.events e
         ${whereClause}
        ORDER BY e.published_at DESC NULLS LAST, e.id ASC
        LIMIT $1 OFFSET $2`,
      [fetchLimit, queryOffset]
    );

    const rows = eventsRes.rows || [];
    if (rows.length === 0) break;

    const batchIds = rows.map((r: any) => String(r.id));
    const articleTextsByEvent = new Map<string, string[]>();
    try {
      const artRes = await options.queryFn(
        `SELECT ea.event_id::text AS event_id, a.title, a.description
           FROM public.event_articles ea
           JOIN public.articles a ON a.id = ea.article_id
          WHERE ea.event_id::text = ANY($1::text[])`,
        [batchIds]
      );
      for (const ar of artRes.rows || []) {
        const list = articleTextsByEvent.get(ar.event_id) || [];
        if (ar.title) list.push(String(ar.title));
        if (ar.description) list.push(String(ar.description));
        articleTextsByEvent.set(ar.event_id, list);
      }
    } catch (artErr: any) {
      errors.push(`BACKFILL_ARTICLES_FETCH_WARN: ${artErr?.message || String(artErr)}`);
    }

    for (const ev of rows) {
      scanned++;
      const eventId = String(ev.id);
      const extraArticles = articleTextsByEvent.get(eventId) || [];
      const text = [ev.title, ev.summary, ev.why_it_matters, ...extraArticles]
        .filter(Boolean)
        .join(' • ');
      const matched = matchCompiledEntities(text, matchers);
      if (matched.length > 0) {
        eventsWithMatches++;
        linksPlanned += matched.length;
        if (matchesPreview.length < 25) {
          matchesPreview.push({
            eventId,
            eventTitle: String(ev.title || ''),
            entityIds: matched,
          });
        }
        if (!dryRun) {
          try {
            const added = await linkEventEntities(options.queryFn, eventId, matched);
            linksInserted += added;
            if (added === 0 && onlyMissing) unmatchedSkipped++;
          } catch (linkErr: any) {
            errors.push(`BACKFILL_LINK_ERROR (${eventId}): ${linkErr?.message || String(linkErr)}`);
            if (onlyMissing) unmatchedSkipped++;
          }
        }
      } else if (!dryRun && onlyMissing) {
        unmatchedSkipped++;
      }
    }

    offset += rows.length;
    if (rows.length < fetchLimit) break;
  }

  return {
    scanned,
    eventsWithMatches,
    linksInserted,
    linksPlanned,
    dryRun,
    matchesPreview,
    diagnostics,
    errors,
  };
}
