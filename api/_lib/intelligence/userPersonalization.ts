/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.7 — Resolução Canônica Compartilhada de Preferências, Seguidos e Continuidade
 *
 * Compartilhada entre Feed Intelligence (/api/proxy/events) e Briefing Engine (briefingEngine.ts),
 * garantindo consistência semântica entre Feed Home, Seguindo, Explorar e Briefings.
 * Nunca infere "seguido" a partir de visualizações ou cliques.
 */

import { executeSql } from '../postgres.js';
import { getServerSupabase } from '../db.js';
import { normalizePtText } from './deduplication.js';
import type { UserPersonalizationProfile, ViewedEventState } from './relevanceAndPersonalization.js';

export function normalizeSlugToken(raw: unknown): string {
  const norm = normalizePtText(String(raw || ''));
  return norm.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export interface CanonicalUserPersonalizationProfile extends UserPersonalizationProfile {
  followedTopicIds: Set<string>;
  onboardingThemeSlugs: Set<string>;
  onboardingThemeNames: Set<string>;
  savedEventIds: Set<string>;
  viewedEventsMap: Map<string, ViewedEventState>;
  prefsLoadErrors: number;
}

function createEmptyProfile(userId: string): CanonicalUserPersonalizationProfile {
  return {
    userId,
    followedEntityIds: new Set<string>(),
    followedTopicIds: new Set<string>(),
    followedTopicSlugs: new Set<string>(),
    followedTopicNames: new Set<string>(),
    followedSourceIds: new Set<string>(),
    followedSourceDomains: new Set<string>(),
    onboardingThemeSlugs: new Set<string>(),
    onboardingThemeNames: new Set<string>(),
    savedTopicSlugs: new Set<string>(),
    savedEventIds: new Set<string>(),
    viewedEventIds: new Set<string>(),
    viewedEventsMap: new Map<string, ViewedEventState>(),
    hiddenEventIds: new Set<string>(),
    hasCompletedOnboarding: false,
    prefsLoadErrors: 0,
  };
}

function ingestOnboardingThemes(profile: CanonicalUserPersonalizationProfile, themes: unknown) {
  if (!Array.isArray(themes)) return;
  for (const raw of themes) {
    const label = String(raw || '').trim();
    if (!label) continue;
    const normName = normalizePtText(label);
    const normSlug = normalizeSlugToken(label);
    if (normName) profile.onboardingThemeNames.add(normName);
    if (normSlug) profile.onboardingThemeSlugs.add(normSlug);
  }
}

export function hasAnyPersonalizationSignal(profile?: UserPersonalizationProfile | null): boolean {
  if (!profile) return false;
  return (
    profile.followedEntityIds.size > 0 ||
    (profile.followedTopicIds?.size || 0) > 0 ||
    profile.followedTopicSlugs.size > 0 ||
    profile.followedSourceIds.size > 0 ||
    profile.followedSourceDomains.size > 0 ||
    (profile.onboardingThemeSlugs?.size || 0) > 0 ||
    profile.savedTopicSlugs.size > 0
  );
}

/**
 * Carrega o perfil canônico de personalização via PostgreSQL direto (baixa latência, multi-tabela).
 */
export async function loadCanonicalUserPersonalizationViaSql(
  userId: string,
  sqlExec: typeof executeSql
): Promise<{ profile: CanonicalUserPersonalizationProfile; sqlQueriesCount: number }> {
  const profile = createEmptyProfile(userId);
  let sqlQueriesCount = 0;

  const safeQuery = async (sql: string, params: any[]) => {
    sqlQueriesCount++;
    try {
      return { ok: true, rows: (await sqlExec(sql, params)).rows || [] };
    } catch (err: any) {
      const msg = String(err?.message || '');
      const isMissingRelOrCol =
        err?.code === '42P01' ||
        err?.code === '42703' ||
        /does not exist|relation .* does not exist/i.test(msg);
      if (!isMissingRelOrCol) {
        profile.prefsLoadErrors = (profile.prefsLoadErrors || 0) + 1;
      }
      return { ok: false, rows: [] as any[] };
    }
  };

  const [entRes, topRes, srcRes, savedRes, prefsRes, profRes, viewedRes, hiddenRes] = await Promise.all([
    safeQuery(`SELECT entity_id::text AS id FROM public.user_entity_follows WHERE user_id::text = $1`, [userId]),
    safeQuery(
      `SELECT t.id::text AS id, t.slug, t.name
         FROM public.user_topic_follows utf
         JOIN public.topics t ON t.id = utf.topic_id
        WHERE utf.user_id::text = $1`,
      [userId]
    ),
    safeQuery(
      `SELECT ns.id::text AS id, ns.domain
         FROM public.user_source_follows usf
         JOIN public.news_sources ns ON ns.id = usf.source_id
        WHERE usf.user_id::text = $1`,
      [userId]
    ),
    safeQuery(
      `SELECT usev.event_id::text AS event_id, t.slug AS topic_slug
         FROM public.user_saved_events usev
         LEFT JOIN public.event_topics et ON et.event_id = usev.event_id
         LEFT JOIN public.topics t ON t.id = et.topic_id
        WHERE usev.user_id::text = $1`,
      [userId]
    ),
    safeQuery(
      `SELECT selected_themes FROM public.user_preferences WHERE id::text = $1 LIMIT 1`,
      [userId]
    ),
    safeQuery(
      `SELECT onboarding_status, onboarding_data FROM public.profiles WHERE user_id::text = $1 OR id::text = $1 LIMIT 1`,
      [userId]
    ),
    safeQuery(
      `SELECT event_id::text AS event_id, viewed_at, last_event_updated_at
         FROM public.user_viewed_events
        WHERE user_id::text = $1
        ORDER BY viewed_at DESC
        LIMIT 500`,
      [userId]
    ),
    safeQuery(
      `SELECT event_id::text AS event_id FROM public.user_hidden_events WHERE user_id::text = $1 LIMIT 500`,
      [userId]
    ),
  ]);

  for (const r of entRes.rows) {
    if (r.id) profile.followedEntityIds.add(String(r.id));
  }
  for (const r of topRes.rows) {
    if (r.id) profile.followedTopicIds.add(String(r.id));
    if (r.slug) profile.followedTopicSlugs.add(normalizeSlugToken(r.slug));
    if (r.name) {
      profile.followedTopicNames.add(normalizePtText(r.name));
      profile.followedTopicSlugs.add(normalizeSlugToken(r.name));
    }
  }
  for (const r of srcRes.rows) {
    if (r.id) profile.followedSourceIds.add(String(r.id));
    if (r.domain) profile.followedSourceDomains.add(String(r.domain).toLowerCase());
  }
  for (const r of savedRes.rows) {
    if (r.event_id) profile.savedEventIds.add(String(r.event_id));
    if (r.topic_slug) profile.savedTopicSlugs.add(normalizeSlugToken(r.topic_slug));
  }
  ingestOnboardingThemes(profile, prefsRes.rows?.[0]?.selected_themes);

  const profRow = profRes.rows?.[0];
  if (profRow) {
    profile.hasCompletedOnboarding = String(profRow.onboarding_status || '').toUpperCase() === 'COMPLETED';
    let obData = profRow.onboarding_data;
    if (typeof obData === 'string') {
      try {
        obData = JSON.parse(obData);
      } catch {
        obData = null;
      }
    }
    if (obData && typeof obData === 'object') {
      ingestOnboardingThemes(profile, obData.themes);
      ingestOnboardingThemes(profile, obData.selectedThemes);
    }
  }

  for (const r of viewedRes.rows) {
    if (!r.event_id) continue;
    const eid = String(r.event_id);
    profile.viewedEventIds.add(eid);
    profile.viewedEventsMap.set(eid, {
      viewedAt: r.viewed_at ? new Date(r.viewed_at).toISOString() : new Date().toISOString(),
      lastEventUpdatedAt: r.last_event_updated_at ? new Date(r.last_event_updated_at).toISOString() : null,
    });
  }

  for (const r of hiddenRes.rows) {
    if (r.event_id) profile.hiddenEventIds.add(String(r.event_id));
  }

  return { profile, sqlQueriesCount };
}

/**
 * Carrega o perfil canônico via Supabase Client (para Briefing Engine & fallback server-side).
 */
export async function loadCanonicalUserPersonalizationViaSupabase(
  userId: string,
  supabaseClient?: ReturnType<typeof getServerSupabase>
): Promise<CanonicalUserPersonalizationProfile> {
  const supabase = supabaseClient || getServerSupabase();
  const profile = createEmptyProfile(userId);

  const safeSelect = async (fn: () => Promise<any>) => {
    try {
      const res = await fn();
      if (res?.error) {
        const msg = String(res.error.message || '');
        const code = String(res.error.code || '');
        const isMissing = code === '42P01' || code === '42703' || /does not exist|schema cache/i.test(msg);
        if (!isMissing) {
          profile.prefsLoadErrors = (profile.prefsLoadErrors || 0) + 1;
        }
        return { data: [], error: null };
      }
      return res;
    } catch {
      profile.prefsLoadErrors = (profile.prefsLoadErrors || 0) + 1;
      return { data: [], error: null };
    }
  };

  const [entRes, topRes, srcRes, prefsRes, profRes, savedRes, viewedRes, hiddenRes] = await Promise.all([
    safeSelect(() => (supabase as any).from('user_entity_follows').select('entity_id').eq('user_id', userId)),
    safeSelect(() => (supabase as any).from('user_topic_follows').select('topic_id').eq('user_id', userId)),
    safeSelect(() => (supabase as any).from('user_source_follows').select('source_id').eq('user_id', userId)),
    safeSelect(() => (supabase as any).from('user_preferences').select('selected_themes').eq('id', userId).limit(1)),
    safeSelect(() => (supabase as any).from('profiles').select('onboarding_status, onboarding_data').eq('user_id', userId).limit(1)),
    safeSelect(() => (supabase as any).from('user_saved_events').select('event_id').eq('user_id', userId)),
    safeSelect(() => (supabase as any).from('user_viewed_events').select('event_id, viewed_at, last_event_updated_at').eq('user_id', userId).limit(500)),
    safeSelect(() => (supabase as any).from('user_hidden_events').select('event_id').eq('user_id', userId).limit(500)),
  ]);

  for (const r of entRes?.data || []) {
    if (r?.entity_id) profile.followedEntityIds.add(String(r.entity_id));
  }

  const topicIds = (topRes?.data || []).map((r: any) => String(r?.topic_id || '')).filter(Boolean);
  for (const tid of topicIds) profile.followedTopicIds.add(tid);

  if (topicIds.length > 0) {
    const tMeta = await safeSelect(() => (supabase as any).from('topics').select('id, slug, name').in('id', topicIds));
    for (const t of tMeta?.data || []) {
      if (t?.slug) profile.followedTopicSlugs.add(normalizeSlugToken(t.slug));
      if (t?.name) {
        profile.followedTopicNames.add(normalizePtText(t.name));
        profile.followedTopicSlugs.add(normalizeSlugToken(t.name));
      }
    }
  }

  const sourceIds = (srcRes?.data || []).map((r: any) => String(r?.source_id || '')).filter(Boolean);
  for (const sid of sourceIds) profile.followedSourceIds.add(sid);

  if (sourceIds.length > 0) {
    const sMeta = await safeSelect(() => (supabase as any).from('news_sources').select('id, domain').in('id', sourceIds));
    for (const s of sMeta?.data || []) {
      if (s?.domain) profile.followedSourceDomains.add(String(s.domain).toLowerCase());
    }
  }

  const prefRow = Array.isArray(prefsRes?.data) ? prefsRes.data[0] : prefsRes?.data;
  if (prefRow?.selected_themes) {
    ingestOnboardingThemes(profile, prefRow.selected_themes);
  }

  const profRow = Array.isArray(profRes?.data) ? profRes.data[0] : profRes?.data;
  if (profRow) {
    profile.hasCompletedOnboarding = String(profRow.onboarding_status || '').toUpperCase() === 'COMPLETED';
    const obData = profRow.onboarding_data;
    if (obData && typeof obData === 'object') {
      ingestOnboardingThemes(profile, obData.themes);
      ingestOnboardingThemes(profile, obData.selectedThemes);
    }
  }

  for (const r of savedRes?.data || []) {
    if (r?.event_id) profile.savedEventIds.add(String(r.event_id));
  }
  for (const r of viewedRes?.data || []) {
    if (!r?.event_id) continue;
    const eid = String(r.event_id);
    profile.viewedEventIds.add(eid);
    profile.viewedEventsMap.set(eid, {
      viewedAt: r.viewed_at ? String(r.viewed_at) : new Date().toISOString(),
      lastEventUpdatedAt: r.last_event_updated_at ? String(r.last_event_updated_at) : null,
    });
  }
  for (const r of hiddenRes?.data || []) {
    if (r?.event_id) profile.hiddenEventIds.add(String(r.event_id));
  }

  return profile;
}
