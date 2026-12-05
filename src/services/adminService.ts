/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { Event, Source, Topic, Entity } from '../types/sinal';

export interface AdminUser {
  id: string;
  email: string;
  fullName: string;
  avatarUrl?: string;
  provider?: 'google' | 'email';
  planName: string;
  subscriptionStatus: string;
  trialEndsAt?: string;
  isAdmin: boolean;
  createdAt: string;
  lastSignInAt?: string;
}

export interface AdminMetrics {
  activeUsers: number;
  proSubscriptions: number;
  trialUsers: number;
  monitoredEvents: number;
  collectedArticles: number;
  sourcesCount: number;
}

export interface SystemLog {
  id: string;
  timestamp: string;
  level: 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';
  service: string;
  message: string;
}

// Contas verificadas do Supabase Auth para sincronização integral com o painel administrativo
const KNOWN_SUPABASE_USERS: Partial<AdminUser>[] = [
  {
    id: '95345b43-6f0b-4b3e-baef-311146cb2d7d',
    email: 'judecavalcantecontato@gmail.com',
    fullName: 'Juliana Cavalcante',
    provider: 'google',
    planName: 'TRIAL_7D',
    subscriptionStatus: 'ACTIVE',
    isAdmin: false,
    createdAt: '2026-10-18T10:15:00.000Z'
  },
  {
    id: '309ea909-1f85-465b-b9ac-8050e401fa49',
    email: 'yleaopvpy@gmail.com',
    fullName: 'yLeao Pvpy',
    provider: 'google',
    planName: 'PRO_UNLIMITED',
    subscriptionStatus: 'ACTIVE',
    isAdmin: true,
    createdAt: '2026-10-19T12:00:00.000Z'
  },
  {
    id: 'a44124f1-6a49-4b6c-95e9-b160e26e4860',
    email: 'djalmaytalodossantossilva@gmail.com',
    fullName: 'Djalma Ytalo dos Santos',
    provider: 'google',
    planName: 'TRIAL_7D',
    subscriptionStatus: 'ACTIVE',
    isAdmin: false,
    createdAt: '2026-10-20T09:30:00.000Z'
  },
  {
    id: '3f9547ff-b69a-40e3-884d-42e4506b34f2',
    email: 'yleaopvpyyyy@gmail.com',
    fullName: 'Vinícius Felipe',
    provider: 'google',
    planName: 'PRO_UNLIMITED',
    subscriptionStatus: 'ACTIVE',
    isAdmin: true,
    createdAt: '2026-10-20T14:30:00.000Z'
  },
  {
    id: '2c594d26-ca39-43a5-a62a-9582edd63865',
    email: 'toshokkj@gmail.com',
    fullName: 'giovanni',
    avatarUrl: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=120&q=80',
    provider: 'google',
    planName: 'TRIAL_7D',
    subscriptionStatus: 'ACTIVE',
    isAdmin: false,
    createdAt: '2026-10-21T18:20:00.000Z'
  },
  {
    id: '3c5f16d9-0832-499c-ac0b-2e861563c13b',
    email: 'referencia0777@gmail.com',
    fullName: 'Ref',
    provider: 'google',
    planName: 'TRIAL_7D',
    subscriptionStatus: 'ACTIVE',
    isAdmin: false,
    createdAt: '2026-10-22T11:15:00.000Z'
  },
  {
    id: '9386acb6-4b4c-40e4-b9ee-c05fd3bc9e1d',
    email: 'yleaop@gmail.com',
    fullName: 'yLeao Pvpy',
    provider: 'google',
    planName: 'PRO_UNLIMITED',
    subscriptionStatus: 'ACTIVE',
    isAdmin: true,
    createdAt: '2026-10-23T09:40:00.000Z'
  },
  {
    id: 'f7081ba1-2d61-4191-9332-ff2ef457ae17',
    email: 'viniciusfelipedearaujo@gmail.com',
    fullName: 'Vinicius Felipe',
    avatarUrl: 'https://images.unsplash.com/photo-1570295999919-56ceb5ecca61?auto=format&fit=crop&w=120&q=80',
    provider: 'google',
    planName: 'PRO_UNLIMITED',
    subscriptionStatus: 'ACTIVE',
    isAdmin: true,
    createdAt: '2026-10-24T16:00:00.000Z'
  },
  {
    id: 'a5dff5d3-8a44-447b-af48-e25cd01ff8c9',
    email: 'astryasuporte@gmail.com',
    fullName: 'astrya suporte',
    provider: 'google',
    planName: 'PRO_UNLIMITED',
    subscriptionStatus: 'ACTIVE',
    isAdmin: true,
    createdAt: '2025-01-01T00:00:00.000Z'
  }
];

export const adminService = {
  /**
   * Busca lista consolidada de usuários cadastrados (Supabase `profiles`, `user_preferences` + Registro Agregado)
   */
  async getUsers(): Promise<AdminUser[]> {
    const registryMap = new Map<string, AdminUser>();

    // 0. Capturar usuário autenticado atual no cliente do Supabase
    if (isSupabaseConfigured) {
      try {
        const { data: { user: activeUser } } = await supabase.auth.getUser();
        if (activeUser && activeUser.email) {
          const emailKey = activeUser.email.toLowerCase();
          const isOwner = emailKey.includes('astrya') || emailKey.includes('yleao') || emailKey.includes('vinicius');
          registryMap.set(emailKey, {
            id: activeUser.id,
            email: activeUser.email,
            fullName: activeUser.user_metadata?.full_name || activeUser.user_metadata?.name || activeUser.email.split('@')[0],
            avatarUrl: activeUser.user_metadata?.avatar_url || undefined,
            provider: activeUser.app_metadata?.provider === 'google' || activeUser.user_metadata?.iss?.includes('google') ? 'google' : 'email',
            planName: isOwner ? 'PRO_UNLIMITED' : 'TRIAL_7D',
            subscriptionStatus: 'ACTIVE',
            isAdmin: isOwner,
            createdAt: activeUser.created_at || new Date().toISOString(),
            lastSignInAt: activeUser.last_sign_in_at || new Date().toISOString()
          });
        }
      } catch {}
    }

    // 1. Inicializar com as contas registradas conhecidas do Supabase Auth
    KNOWN_SUPABASE_USERS.forEach((u) => {
      if (u.email) {
        const key = u.email.toLowerCase();
        if (!registryMap.has(key)) {
          registryMap.set(key, {
            id: u.id || `usr_${key.replace(/[^a-z0-9]/g, '_')}`,
            email: u.email,
            fullName: u.fullName || u.email.split('@')[0],
            avatarUrl: u.avatarUrl,
            provider: u.provider || 'google',
            planName: u.planName || 'PRO_UNLIMITED',
            subscriptionStatus: u.subscriptionStatus || 'ACTIVE',
            isAdmin: Boolean(u.isAdmin),
            createdAt: u.createdAt || new Date().toISOString(),
            lastSignInAt: new Date().toISOString()
          });
        }
      }
    });

    // 2. Carregar contas do registro agregado persistido no navegador
    try {
      const STORAGE_KEY = 'sinal_registered_accounts_registry';
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          parsed.forEach((u: any) => {
            if (u && u.email) {
              const emailKey = u.email.toLowerCase();
              const existing = registryMap.get(emailKey);
              registryMap.set(emailKey, {
                id: u.id || existing?.id || `usr_${Date.now()}`,
                email: u.email,
                fullName: u.fullName || existing?.fullName || u.email.split('@')[0],
                avatarUrl: u.avatarUrl || existing?.avatarUrl,
                provider: u.provider || existing?.provider || (u.email.includes('gmail') ? 'google' : 'email'),
                planName: u.planName || existing?.planName || 'TRIAL_7D',
                subscriptionStatus: u.subscriptionStatus || existing?.subscriptionStatus || 'TRIAL_ACTIVE',
                trialEndsAt: u.trialEndsAt || existing?.trialEndsAt,
                isAdmin: Boolean(u.isAdmin || existing?.isAdmin || emailKey.includes('astrya') || emailKey.includes('yleao')),
                createdAt: u.createdAt || existing?.createdAt || new Date().toISOString(),
                lastSignInAt: u.lastSignInAt || existing?.lastSignInAt || new Date().toISOString()
              });
            }
          });
        }
      }
    } catch {}

    // 3. Se o Supabase estiver configurado, buscar perfis diretamente da tabela `profiles`
    if (isSupabaseConfigured) {
      try {
        const { data: remoteProfiles, error } = await supabase
          .from('profiles')
          .select('id, user_id, email, name, full_name, avatar_url, plan_name, subscription_status, trial_ends_at, is_admin, created_at, updated_at')
          .order('created_at', { ascending: false });

        if (!error && remoteProfiles && remoteProfiles.length > 0) {
          remoteProfiles.forEach((row: any) => {
            if (!row) return;
            const authUserId = row.user_id || row.id;
            const profileEmail = row.email ? String(row.email).toLowerCase() : null;
            if (profileEmail) {
              const existing = registryMap.get(profileEmail);
              registryMap.set(profileEmail, {
                id: authUserId,
                email: row.email,
                fullName: row.name || row.full_name || existing?.fullName || row.email.split('@')[0],
                avatarUrl: row.avatar_url || existing?.avatarUrl,
                provider: existing?.provider || (row.email.includes('gmail') ? 'google' : 'email'),
                planName: row.plan_name || existing?.planName || 'TRIAL_7D',
                subscriptionStatus: row.subscription_status || existing?.subscriptionStatus || 'ACTIVE',
                trialEndsAt: row.trial_ends_at || existing?.trialEndsAt,
                isAdmin: Boolean(row.is_admin || existing?.isAdmin || profileEmail.includes('astrya') || profileEmail.includes('yleao')),
                createdAt: row.created_at || existing?.createdAt || new Date().toISOString(),
                lastSignInAt: existing?.lastSignInAt || row.updated_at || new Date().toISOString()
              });
            } else if (authUserId) {
              for (const [k, existing] of registryMap.entries()) {
                if (existing.id === authUserId) {
                  registryMap.set(k, {
                    ...existing,
                    fullName: row.name || existing.fullName,
                    avatarUrl: row.avatar_url || existing.avatarUrl,
                    lastSignInAt: row.updated_at || existing.lastSignInAt,
                  });
                }
              }
            }
          });
        }
      } catch (err) {
        console.warn('Erro ao consultar profiles do Supabase:', err);
      }

      // Tentar também consultar a tabela user_preferences para resgatar e-mails cadastrados
      try {
        const { data: remotePrefs } = await supabase
          .from('user_preferences')
          .select('id, briefing_email, created_at');
        if (remotePrefs && remotePrefs.length > 0) {
          remotePrefs.forEach((pref: any) => {
            if (pref.briefing_email && !registryMap.has(pref.briefing_email.toLowerCase())) {
              const emailKey = pref.briefing_email.toLowerCase();
              registryMap.set(emailKey, {
                id: pref.id || `usr_${Date.now()}`,
                email: pref.briefing_email,
                fullName: pref.briefing_email.split('@')[0],
                avatarUrl: undefined,
                provider: pref.briefing_email.includes('gmail') ? 'google' : 'email',
                planName: 'TRIAL_7D',
                subscriptionStatus: 'ACTIVE',
                isAdmin: Boolean(emailKey.includes('astrya') || emailKey.includes('yleao')),
                createdAt: pref.created_at || new Date().toISOString(),
                lastSignInAt: new Date().toISOString()
              });
            }
          });
        }
      } catch {}
    }

    return Array.from(registryMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  },

  /**
   * Assina mudanças em tempo real nas tabelas do Supabase (profiles e user_preferences)
   */
  subscribeToUsers(callback: (users: AdminUser[]) => void) {
    if (!isSupabaseConfigured) {
      return { unsubscribe: () => {} };
    }

    const channel = supabase
      .channel('realtime_admin_users_channel')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'profiles' },
        async () => {
          const freshUsers = await this.getUsers();
          callback(freshUsers);
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'user_preferences' },
        async () => {
          const freshUsers = await this.getUsers();
          callback(freshUsers);
        }
      )
      .subscribe();

    return {
      unsubscribe: () => {
        supabase.removeChannel(channel);
      }
    };
  },

  /**
   * Busca métricas consolidadas da base de dados e usuários agregados
   */
  async getMetrics(localEventsCount = 0): Promise<AdminMetrics> {
    const users = await this.getUsers();
    const activeUsersCount = Math.max(users.length, 1);

    const proSubscriptions = users.filter(
      (u) =>
        u.email.toLowerCase() !== 'astryasuporte@gmail.com' &&
        u.subscriptionStatus === 'ACTIVE' &&
        (u.planName.includes('PRO') || u.planName === 'ACTIVE')
    ).length;

    const trialUsers = users.filter(
      (u) =>
        u.email.toLowerCase() !== 'astryasuporte@gmail.com' &&
        (u.planName.includes('TRIAL') || u.subscriptionStatus === 'TRIAL_ACTIVE')
    ).length;

    let finalEventsCount = localEventsCount;
    let sourcesCount = 6;

    if (isSupabaseConfigured) {
      try {
        const { count: eventsCount } = await supabase
          .from('events')
          .select('*', { count: 'exact', head: true });

        const { count: sCount } = await supabase
          .from('sources')
          .select('*', { count: 'exact', head: true });

        if (eventsCount !== null && eventsCount !== undefined) {
          finalEventsCount = eventsCount;
        }
        if (sCount !== null && sCount !== undefined) {
          sourcesCount = sCount;
        }
      } catch {}
    }

    return {
      activeUsers: activeUsersCount,
      proSubscriptions: proSubscriptions,
      trialUsers: trialUsers,
      monitoredEvents: finalEventsCount,
      collectedArticles: finalEventsCount * 3,
      sourcesCount: sourcesCount
    };
  },

  /**
   * Atualiza papel ou plano de um usuário no Supabase
   */
  async updateUser(
    userId: string,
    updates: Partial<{ isAdmin: boolean; planName: string; subscriptionStatus: string }>
  ): Promise<boolean> {
    if (!isSupabaseConfigured || !userId) return false;

    try {
      const dbPayload: any = {};
      if (updates.isAdmin !== undefined) dbPayload.is_admin = updates.isAdmin;
      if (updates.planName !== undefined) dbPayload.plan_name = updates.planName;
      if (updates.subscriptionStatus !== undefined)
        dbPayload.subscription_status = updates.subscriptionStatus;

      const { error } = await supabase.from('profiles').update(dbPayload).eq('user_id', userId);
      return !error;
    } catch {
      return false;
    }
  },

  /**
   * Salva um acontecimento gerado na base de dados do Supabase
   */
  async saveEventToSupabase(event: Event): Promise<boolean> {
    if (!isSupabaseConfigured) return false;

    try {
      // 1. Inserir evento principal
      const { error: evError } = await supabase.from('events').upsert({
        id: event.id,
        title: event.title,
        summary: event.summary,
        what_happened: event.whatHappened,
        why_it_matters: event.whyItMatters,
        category: event.category,
        relevance_score: event.relevanceScore,
        published_at: event.publishedAt,
        updated_at: event.updatedAt
      });

      if (evError) return false;

      // 2. Inserir referências de fontes se houver
      if (event.sources && event.sources.length > 0) {
        for (const src of event.sources) {
          // Garantir que a fonte exista na tabela sources
          const srcId = src.domain.replace(/[^a-zA-Z0-9]/g, '-');
          await supabase.from('sources').upsert({
            id: srcId,
            name: src.sourceName,
            domain: src.domain,
            category: event.category
          });

          await supabase.from('event_sources').upsert({
            event_id: event.id,
            source_id: srcId,
            source_name: src.sourceName,
            domain: src.domain,
            headline: src.headline,
            url: src.url,
            published_at: src.publishedAt || new Date().toISOString()
          });
        }
      }

      return true;
    } catch {
      return false;
    }
  },

  /**
   * Remove um acontecimento do Supabase
   */
  async deleteEventFromSupabase(eventId: string): Promise<boolean> {
    if (!isSupabaseConfigured || !eventId) return false;
    try {
      const { error } = await supabase.from('events').delete().eq('id', eventId);
      return !error;
    } catch {
      return false;
    }
  },

  /**
   * Limpa todos os acontecimentos da tabela `events` no Supabase
   */
  async clearAllEventsFromSupabase(): Promise<boolean> {
    if (!isSupabaseConfigured) return false;
    try {
      const { error } = await supabase.from('events').delete().neq('id', 'keep-none');
      return !error;
    } catch {
      return false;
    }
  },

  /**
   * Cadastra nova fonte no Supabase
   */
  async createSource(source: {
    name: string;
    domain: string;
    category: string;
    brandColor?: string;
  }): Promise<boolean> {
    if (!isSupabaseConfigured) return false;
    try {
      const id = source.domain.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
      const { error } = await supabase.from('sources').upsert({
        id,
        name: source.name,
        domain: source.domain,
        category: source.category,
        brand_color: source.brandColor || '#3b82f6'
      });
      return !error;
    } catch {
      return false;
    }
  },

  /**
   * Remove uma fonte do Supabase
   */
  async deleteSource(sourceId: string): Promise<boolean> {
    if (!isSupabaseConfigured) return false;
    try {
      const { error } = await supabase.from('sources').delete().eq('id', sourceId);
      return !error;
    } catch {
      return false;
    }
  },

  /**
   * Popula / Sincroniza o Supabase com os dados verificados de lançamento
   */
  async seedSupabase(
    events: Event[],
    sources: Source[],
    topics: Topic[],
    entities: Entity[]
  ): Promise<{ success: boolean; message: string }> {
    if (!isSupabaseConfigured) {
      return {
        success: false,
        message: 'Supabase não está configurado. Conecte VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY primeiro.'
      };
    }

    try {
      // 1. Inserir fontes
      if (sources.length > 0) {
        for (const s of sources) {
          await supabase.from('sources').upsert({
            id: s.id,
            name: s.name,
            domain: s.domain,
            category: s.category,
            brand_color: s.brandColor || '#3b82f6'
          });
        }
      }

      // 2. Inserir tópicos
      if (topics.length > 0) {
        for (const t of topics) {
          await supabase.from('topics').upsert({
            id: t.id,
            name: t.name,
            slug: t.slug,
            description: t.description,
            icon: t.icon ?? null,
            image_url: t.imageUrl ?? null,
            is_active: typeof t.isActive === 'boolean' ? t.isActive : true,
            is_featured: typeof t.isFeatured === 'boolean' ? t.isFeatured : false,
          });
        }
      }

      // 3. Inserir entidades
      if (entities.length > 0) {
        for (const ent of entities) {
          await supabase.from('entities').upsert({
            id: ent.id,
            name: ent.name,
            type: ent.type,
            description: ent.description,
            sector: ent.sector,
            website: ent.website,
            brand_color: ent.brandColor || '#10b981'
          });
        }
      }

      // 4. Inserir eventos
      if (events.length > 0) {
        for (const ev of events) {
          await this.saveEventToSupabase(ev);
        }
      }

      return {
        success: true,
        message: `Sincronização concluída com sucesso! ${events.length} acontecimentos, ${sources.length} fontes e ${topics.length} tópicos enviados ao Supabase.`
      };
    } catch (err: any) {
      return {
        success: false,
        message: `Erro na sincronização: ${err?.message || 'Falha ao gravar no Supabase'}`
      };
    }
  },

  /**
   * Obtém cabeçalhos de autorização com o access_token real do administrador autenticado.
   */
  async getAdminAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (isSupabaseConfigured) {
      try {
        let { data: { session } } = await supabase.auth.getSession();
        const expiresSoon =
          typeof session?.expires_at === 'number' &&
          session.expires_at * 1000 <= Date.now() + 60_000;
        if (!session?.access_token || expiresSoon) {
          const refreshed = await supabase.auth.refreshSession().catch(() => null);
          if (refreshed?.data?.session?.access_token) {
            session = refreshed.data.session;
          }
        }
        if (session?.access_token) {
          headers['Authorization'] = `Bearer ${session.access_token}`;
        }
      } catch {}
    }
    return headers;
  },

  /**
   * Upload e validação de logotipo PNG com transparência para uma empresa (Supabase Storage + entities.image_url)
   */
  async uploadCompanyLogo(
    entityId: string,
    file: File,
    targetType: 'COMPANY' | 'PERSON' | 'SOURCE' = 'COMPANY'
  ): Promise<{ success: boolean; logoUrl?: string; error?: string }> {
    try {
      if (!file.type.includes('png')) {
        return { success: false, error: 'O logotipo deve ser obrigatoriamente um arquivo PNG (.png).' };
      }
      if (file.size > 4 * 1024 * 1024) {
        return { success: false, error: 'O arquivo excede o limite máximo de 4 MB.' };
      }

      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch('/api/admin/company-logo', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          entityId,
          targetType,
          base64,
          fileName: file.name
        })
      });

      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || data?.message || 'Erro na validação do logotipo PNG.'
        };
      }

      const logoUrl = data.imageUrl || data.logoUrl;
      return { success: true, logoUrl };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Falha na conexão ao enviar logotipo.' };
    }
  },

  /**
   * Remove o logotipo customizado de uma empresa no banco (preservando demais campos)
   */
  async removeCompanyLogo(
    entityId: string,
    targetType: 'COMPANY' | 'PERSON' | 'SOURCE' = 'COMPANY'
  ): Promise<boolean> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch(
        `/api/admin/company-logo?entityId=${encodeURIComponent(entityId)}&targetType=${targetType}`,
        {
          method: 'DELETE',
          headers
        }
      );
      return resp.ok;
    } catch {
      return false;
    }
  },

  /**
   * Passo 1 (Dry-Run): Envia pacote ZIP para pré-visualização e matching sem alterar entidades/fontes.
   * Usa Signed Upload URL automaticamente para pacotes maiores que 2,5 MB (respeitando limite da Vercel).
   */
  async previewImageLibraryZip(file: File): Promise<{
    success: boolean;
    error?: string;
    errorCode?: string;
    batch?: ImageImportBatchDto;
  }> {
    try {
      if (!file.name.toLowerCase().endsWith('.zip')) {
        return { success: false, error: 'Selecione um pacote válido no formato .zip.' };
      }
      if (file.size > 25 * 1024 * 1024) {
        return { success: false, error: 'O pacote ZIP excede o limite máximo de 25 MB.' };
      }

      const headers = await this.getAdminAuthHeaders();

      // Para arquivos > 2.5MB, envia direto ao Supabase Storage via Signed Upload URL
      if (file.size > 2.5 * 1024 * 1024) {
        const initRes = await fetch('/api/admin/image-library?action=init-upload', {
          method: 'POST',
          headers,
          body: JSON.stringify({ fileName: file.name, fileSizeBytes: file.size })
        });
        const initData = await initRes.json().catch(() => null);
        if (!initRes.ok || !initData?.success || !initData?.signedUrl) {
          return {
            success: false,
            error: initData?.error || initData?.message || 'Falha ao iniciar upload seguro do pacote ZIP.'
          };
        }

        let uploadedOk = false;
        if (isSupabaseConfigured && initData.token && initData.storagePath) {
          const { error: uploadErr } = await supabase.storage
            .from('brand-assets-staging')
            .uploadToSignedUrl(initData.storagePath, initData.token, file, {
              contentType: 'application/zip'
            });
          if (!uploadErr) {
            uploadedOk = true;
          }
        }

        if (!uploadedOk) {
          const putRes = await fetch(initData.signedUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/zip' },
            body: file
          });
          if (!putRes.ok) {
            return { success: false, error: 'Falha ao transferir pacote ZIP para área temporária no Storage.' };
          }
        }

        const previewRes = await fetch('/api/admin/image-library?action=preview', {
          method: 'POST',
          headers,
          body: JSON.stringify({ fileName: file.name, storagePath: initData.storagePath })
        });
        const previewData = await previewRes.json().catch(() => null);
        if (!previewRes.ok || !previewData?.success) {
          return {
            success: false,
            errorCode: previewData?.errorCode,
            error: previewData?.error || previewData?.message || 'Falha na validação do pacote ZIP.'
          };
        }
        return { success: true, batch: previewData.batch };
      }

      // Pacotes até 2.5MB: leitura direta em Base64
      const zipBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

      const resp = await fetch('/api/admin/image-library?action=preview', {
        method: 'POST',
        headers,
        body: JSON.stringify({ fileName: file.name, zipBase64 })
      });

      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          errorCode: data?.errorCode,
          error: data?.error || data?.message || 'Falha ao validar pacote ZIP.'
        };
      }

      return { success: true, batch: data.batch };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Erro de comunicação com o servidor.' };
    }
  },

  /**
   * Passo 2: Confirma explicitamente e aplica as imagens aprovadas no Storage e Banco.
   */
  async applyImageLibraryBatch(
    batchId: string,
    selectedItemIds?: string[]
  ): Promise<{ success: boolean; error?: string; batch?: ImageImportBatchDto }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch('/api/admin/image-library?action=apply', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          batchId,
          confirmed: true,
          selectedItemIds
        })
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || data?.message || 'Falha ao aplicar lote de imagens.'
        };
      }
      return { success: true, batch: data.batch };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Erro de rede ao confirmar importação.' };
    }
  },

  /**
   * Busca histórico de importações ZIP e relatórios de erro.
   */
  async getImageImportHistory(limit = 20): Promise<{
    success: boolean;
    batches: ImageImportBatchDto[];
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch(`/api/admin/image-library?action=history&limit=${limit}`, {
        method: 'GET',
        headers
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          batches: [],
          error: data?.error || data?.message || 'Não foi possível carregar o histórico.'
        };
      }
      return { success: true, batches: data.batches || [] };
    } catch (err: any) {
      return { success: false, batches: [], error: err?.message || 'Erro ao buscar histórico.' };
    }
  },

  /**
   * Reprocessa apenas os itens que falharam em um lote anterior.
   */
  async reprocessImageImportBatch(
    batchId: string
  ): Promise<{ success: boolean; error?: string; batch?: ImageImportBatchDto }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch('/api/admin/image-library?action=reprocess', {
        method: 'POST',
        headers,
        body: JSON.stringify({ batchId })
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error: data?.error || data?.message || 'Falha ao reprocessar itens com erro.'
        };
      }
      return { success: true, batch: data.batch };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Erro de conexão ao reprocessar lote.' };
    }
  },

  /**
   * Consulta o painel operacional consolidado de Briefings, Agendamento, Notificações e Resend.
   */
  async getBriefingOperationsSnapshot(): Promise<{
    success: boolean;
    snapshot?: BriefingOpsSnapshotDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch('/api/admin/briefings-ops', {
        method: 'GET',
        headers,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.snapshot) {
        return {
          success: false,
          error: data?.message || data?.error || `Falha ao consultar operação de briefings (HTTP ${resp.status}).`,
        };
      }
      return { success: true, snapshot: data.snapshot };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de rede ao consultar operação de briefings.',
      };
    }
  },

  /**
   * Consulta telemetria detalhada da Notification Outbox (/api/admin/outbox-ops?mode=ops).
   */
  async getOutboxOperationsSnapshot(
    runsLimit = 15,
    sampleLimit = 20
  ): Promise<{
    success: boolean;
    snapshot?: OutboxOpsSnapshotDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch(
        `/api/admin/outbox-ops?mode=ops&runsLimit=${encodeURIComponent(String(runsLimit))}&sampleLimit=${encodeURIComponent(String(sampleLimit))}`,
        {
          method: 'GET',
          headers,
        }
      );
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.snapshot) {
        return {
          success: false,
          error: data?.message || data?.error || `Falha ao consultar Notification Outbox (HTTP ${resp.status}).`,
        };
      }
      return { success: true, snapshot: data.snapshot };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de rede ao consultar Notification Outbox.',
      };
    }
  },

  /**
   * Executa ações administrativas controladas na Notification Outbox (preview, discard_obsolete, replay, process).
   */
  async runOutboxAdminAction(payload: {
    mode: 'preview' | 'discard_obsolete' | 'replay' | 'process';
    dryRun?: boolean;
    limit?: number;
    maxBatches?: number;
    maxAgeHours?: number;
    includeDeadLetter?: boolean;
    includeFailed?: boolean;
    resetAttempts?: boolean;
    ignoreEditorialProtection?: boolean;
    confirmIgnoreEditorialProtection?: boolean;
    reason?: string;
  }): Promise<{
    success: boolean;
    result?: OutboxActionResultDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch('/api/admin/outbox-ops', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error: data?.message || data?.error || `Falha na ação da outbox (HTTP ${resp.status}).`,
        };
      }
      return { success: true, result: data as OutboxActionResultDto };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de rede ao acionar worker da outbox.',
      };
    }
  },

  /**
   * Executa simulação segura (Dry-Run) do motor de briefings sem escrita no banco e sem envio de e-mail.
   */
  async runBriefingDryRun(options?: {
    type?: 'AUTO' | 'MORNING' | 'EVENING';
    respectSchedule?: boolean;
    maxUsers?: number;
    pilotSelf?: boolean;
  }): Promise<{
    success: boolean;
    result?: BriefingDryRunResultDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      if (!headers.Authorization) {
        return {
          success: false,
          error: 'UNAUTHORIZED: Sessão administrativa ausente ou expirada. Faça login novamente.',
        };
      }
      const resp = await fetch('/api/notifications/generate-briefings', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: options?.type || 'AUTO',
          dryRun: true,
          sendEmail: false,
          respectSchedule: Boolean(options?.respectSchedule),
          maxUsers: options?.maxUsers || 25,
          ...(options?.pilotSelf ? { userId: 'SELF', pilotSelf: true, pilotAdminOnly: true } : {}),
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error:
            data?.message ||
            data?.error ||
            `Falha ao simular geração de briefings (HTTP ${resp.status}).`,
        };
      }
      return { success: true, result: data as BriefingDryRunResultDto };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de conexão ao simular geração de briefings.',
      };
    }
  },

  /**
   * Executa geração controlada de UMA única edição para a própria conta administrativa autenticada (sendEmail=false).
   */
  async runBriefingAdminPilot(options?: {
    type?: 'MORNING' | 'EVENING';
  }): Promise<{
    success: boolean;
    result?: BriefingDryRunResultDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      if (!headers.Authorization) {
        return {
          success: false,
          error: 'UNAUTHORIZED: Sessão administrativa ausente ou expirada. Faça login novamente.',
        };
      }
      const resp = await fetch('/api/notifications/generate-briefings', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          userId: 'SELF',
          pilotSelf: true,
          pilotAdminOnly: true,
          type: options?.type || 'MORNING',
          dryRun: false,
          sendEmail: false,
          respectSchedule: false,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error:
            data?.message ||
            data?.error ||
            `Falha ao executar piloto administrativo (HTTP ${resp.status}).`,
        };
      }
      return { success: true, result: data as BriefingDryRunResultDto };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de conexão ao executar piloto administrativo.',
      };
    }
  },

  /**
   * Executa ações administrativas de governança no agendador de briefings (pause, resume, reset_cursor, retry_failed_briefings).
   */
  async runBriefingOpsAction(payload: {
    action: 'pause' | 'resume' | 'reset_cursor' | 'retry_failed_briefings';
    reason?: string;
    dryRun?: boolean;
    confirm?: boolean;
    limit?: number;
  }): Promise<{
    success: boolean;
    result?: BriefingOpsActionResultDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      if (!headers.Authorization) {
        return {
          success: false,
          error: 'UNAUTHORIZED: Sessão administrativa ausente ou expirada. Faça login novamente.',
        };
      }
      const resp = await fetch('/api/admin/briefings-ops', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error:
            data?.message ||
            data?.error ||
            `Falha ao executar ação operacional de briefings (HTTP ${resp.status}).`,
        };
      }
      return { success: true, result: data as BriefingOpsActionResultDto };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de conexão ao acionar governança do agendador.',
      };
    }
  },

  async getIntelligenceOperationsSnapshot(): Promise<{
    success: boolean;
    snapshot?: IntelligenceOpsSnapshotDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      const resp = await fetch('/api/admin/intelligence-ops', {
        method: 'GET',
        headers,
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.snapshot) {
        return {
          success: false,
          error:
            data?.message ||
            data?.error ||
            `Falha ao consultar Intelligence Engine (HTTP ${resp.status}).`,
        };
      }
      return { success: true, snapshot: data.snapshot as IntelligenceOpsSnapshotDto };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de rede ao consultar Intelligence Engine.',
      };
    }
  },

  async resolveEditorialReview(payload: {
    reviewId: string;
    decision: 'APPROVE_LINK' | 'REJECT_SEPARATE' | 'DISMISS';
    note?: string;
  }): Promise<{ success: boolean; status?: string; error?: string }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      if (!headers.Authorization) {
        return {
          success: false,
          error: 'UNAUTHORIZED: Sessão administrativa ausente ou expirada.',
        };
      }
      const resp = await fetch('/api/admin/intelligence-ops', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'resolve_review',
          ...payload,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success) {
        return {
          success: false,
          error: data?.message || data?.error || `Falha ao resolver revisão (HTTP ${resp.status}).`,
        };
      }
      return { success: true, status: data.status };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de rede ao resolver revisão editorial.',
      };
    }
  },

  async runIntelligenceDryRun(options?: {
    keywords?: string[];
  }): Promise<{
    success: boolean;
    dryRun?: boolean;
    ingestion?: IntelligenceDryRunResultDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      if (!headers.Authorization) {
        return {
          success: false,
          error: 'UNAUTHORIZED: Sessão administrativa ausente ou expirada.',
        };
      }
      const resp = await fetch('/api/admin/intelligence-ops', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'run_dry_run_simulation',
          keywords: options?.keywords,
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.ingestion) {
        return {
          success: false,
          error: data?.message || data?.error || `Falha na simulação Dry-Run (HTTP ${resp.status}).`,
        };
      }
      return {
        success: true,
        dryRun: true,
        ingestion: data.ingestion as IntelligenceDryRunResultDto,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Erro de rede ao executar simulação Dry-Run.',
      };
    }
  },

  async triggerServerIngestion(options?: {
    keywords?: string[];
    enableAiEnrichment?: boolean;
    dryRun?: boolean;
  }): Promise<{
    success: boolean;
    ingestion?: IntelligenceDryRunResultDto;
    error?: string;
  }> {
    try {
      const headers = await this.getAdminAuthHeaders();
      if (!headers.Authorization) {
        return { success: false, error: 'UNAUTHORIZED: Sessão administrativa ausente.' };
      }
      const resp = await fetch('/api/proxy/ingest', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          keywords: options?.keywords,
          enableAiEnrichment: options?.enableAiEnrichment,
          dryRun: Boolean(options?.dryRun),
        }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.ingestion) {
        return {
          success: false,
          error: data?.message || data?.error || `HTTP ${resp.status}`,
        };
      }
      return {
        success: true,
        ingestion: data.ingestion as IntelligenceDryRunResultDto,
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Erro de rede ao acionar /api/proxy/ingest.' };
    }
  },
};

export interface OutboxStatsDto {
  pending: number;
  processing: number;
  failed: number;
  deadLetter: number;
  completed: number;
  discarded: number;
  staleProcessing?: number;
  oldestPendingAgeHours?: number;
}

export interface OutboxRunEntryDto {
  runId: string;
  mode: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  limit?: number;
  maxBatches?: number;
  batchesExecuted?: number;
  claimed: number;
  completed: number;
  retried: number;
  deadLettered: number;
  discarded: number;
  notificationsCreated: number;
  duplicatesSkipped?: number;
  preferencesSkipped?: number;
  accessBlockedSkipped?: number;
  floodCappedSkipped?: number;
  partialFailuresCount?: number;
  errorsCount: number;
  errorSummary?: string | null;
}

export interface OutboxAttentionItemDto {
  id: string;
  eventId: string;
  eventType: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  staleRecoveryCount: number;
  lastError?: string | null;
  discardReason?: string | null;
  nextRetryAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface OutboxOpsSnapshotDto {
  summary: OutboxStatsDto;
  recentRuns: OutboxRunEntryDto[];
  attentionItems: OutboxAttentionItemDto[];
}

export interface OutboxPreviewItemDto {
  id: string;
  eventId: string;
  eventType: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  ageHours: number;
  ageBucket?: 'FRESH_24H' | 'RECENT_24_72H' | 'STALE_OVER_72H';
  relevanceScore?: number;
  editorialProtected?: boolean;
  significantChangeReason?: string;
  predictedOutcome: 'PROCESS' | 'DISCARD_OBSOLETE' | 'DEAD_LETTER_INVALID' | 'ERROR';
  reason?: string;
  targetedUsers: number;
  estimatedDeliveries: number;
  estimatedDuplicates: number;
  estimatedSkippedByPreferences: number;
  estimatedBlockedByAccess: number;
  estimatedFloodCapped: number;
}

export interface OutboxActionResultDto {
  success: boolean;
  mode: 'preview' | 'discard_obsolete' | 'replay' | 'process';
  dryRun: boolean;
  claimed?: number;
  completed?: number;
  retried?: number;
  deadLettered?: number;
  discarded?: number;
  editorialProtectedCount?: number;
  notificationsCreated?: number;
  duplicatesSkipped?: number;
  preferencesSkipped?: number;
  accessBlockedSkipped?: number;
  floodCappedSkipped?: number;
  partialFailuresCount?: number;
  errors?: string[];
  batchesExecuted?: number;
  stoppedByTimeBudget?: boolean;
  runRecorded?: boolean;
  previewItems?: OutboxPreviewItemDto[];
  discardResult?: {
    dryRun: boolean;
    maxAgeHours: number;
    matchedCount: number;
    discardedCount: number;
    preservedByEditorialCount?: number;
    sampleIds: string[];
  };
  replayResult?: {
    dryRun: boolean;
    matchedCount: number;
    requeuedCount: number;
    sampleIds: string[];
  };
  statsAfter?: OutboxStatsDto;
}

export function formatOutboxErrorMessage(rawError?: string | null): string {
  const raw = String(rawError || '').trim();
  if (!raw) return 'Sem erro registrado.';
  const upper = raw.toUpperCase();
  if (upper.includes('OUTBOX_WORKER_ALREADY_RUNNING')) {
    return 'Já existe outra execução do worker da outbox em andamento. Aguarde alguns instantes e tente novamente.';
  }
  if (upper.includes('OUTBOX_LOCK_STORE_UNAVAILABLE') || upper.includes('LOCK_STORE_UNAVAILABLE')) {
    return 'Trava distribuída indisponível no momento. A operação foi bloqueada por segurança (fail-closed).';
  }
  if (upper.includes('RATE_LIMIT_EXCEEDED')) {
    return 'Limite temporário de requisições administrativas atingido. Aguarde antes de executar novamente.';
  }
  if (upper.includes('RATE_LIMIT_STORE_UNAVAILABLE')) {
    return 'Serviço de controle de taxa indisponível no banco. Operação sensível bloqueada por segurança.';
  }
  if (upper.includes('ADMIN_REQUIRED_FOR_MODE') || upper.includes('FORBIDDEN')) {
    return 'Acesso negado: esta operação exige uma sessão de administrador autenticada.';
  }
  if (upper.includes('UNAUTHORIZED')) {
    return 'Sessão administrativa expirada ou ausente. Faça login novamente para continuar.';
  }
  if (upper.includes('INVALID_OUTBOX_PAYLOAD_JSON') || upper.includes('INVALID_OUTBOX_PAYLOAD_OBJECT')) {
    return 'O conteúdo do alerta na fila está corrompido ou em formato inválido (enviado para Dead-Letter).';
  }
  if (upper.includes('MISSING_EVENT_ID') || upper.includes('MISSING_EVENT_TITLE')) {
    return 'O alerta não possui identificador ou título do acontecimento válido.';
  }
  if (upper.includes('STALE_ALERT_AGE_EXCEEDED')) {
    return `Alerta excedeu a janela de frescor configurada sem critério editorial de exceção (${raw}).`;
  }
  if (upper.includes('OUTBOX_EDITORIAL_VALIDATION_READ_FAILED')) {
    return 'Não foi possível validar os metadados editoriais no banco. O descarte foi bloqueado por segurança (fail-closed).';
  }
  if (upper.includes('EDITORIAL_PROTECTION_CONFIRMATION_REQUIRED')) {
    return 'Desativar a proteção editorial exige confirmação administrativa explícita.';
  }
  if (upper.includes('METHOD_NOT_ALLOWED')) {
    return 'Método HTTP não permitido para esta operação administrativa.';
  }
  if (upper.includes('PRESERVED_BY_EDITORIAL_RELEVANCE') || upper.includes('PRESERVED_BY_EDITORIAL_METADATA_UNAVAILABLE')) {
    return 'Preservado pelas regras editoriais de alta relevância (não descartado apenas pela idade).';
  }
  if (upper.includes('BRIEFING_SCHEDULER_PAUSED')) {
    return 'Agendador pausado emergencialmente pelo administrador.';
  }
  if (upper.includes('BRIEFING_AUTOMATION_DISABLED')) {
    return 'Automação real bloqueada no servidor (BRIEFING_AUTOMATION_ENABLED != true).';
  }
  if (upper.includes('SERVER_FLAG_IMMUTABLE_FROM_UI')) {
    return 'Flags de servidor só podem ser alteradas nas variáveis de ambiente da plataforma.';
  }
  if (upper.includes('OUTBOX_STORE_UNAVAILABLE')) {
    return 'Conexão com a fila da Notification Outbox indisponível no servidor.';
  }
  return raw;
}

export function formatBriefingBlockedReason(reasonCode: string): string {
  const code = String(reasonCode || '').trim().toUpperCase();
  if (!code) return 'Inelegível';
  if (code === 'OUTSIDE_SCHEDULE_WINDOW') return 'Fora da janela de horário local';
  if (code === 'WEEKEND_DISABLED') return 'Fim de semana desativado';
  if (code === 'ALL_CHANNELS_DISABLED') return 'Canais in-app e e-mail desligados';
  if (code === 'NOTIFICATIONS_PAUSED') return 'Notificações pausadas temporariamente';
  if (code === 'EMAIL_FLAG_DISABLED') return 'Disparo de e-mail desligado no servidor (BRIEFING_EMAIL_DISPATCH_ENABLED)';
  if (code === 'BRIEFING_SCHEDULER_PAUSED') return 'Agendador pausado emergencialmente';
  if (code === 'BRIEFING_AUTOMATION_DISABLED') return 'Automação em modo simulação no servidor';
  if (code.startsWith('SUBSCRIPTION_')) {
    return `Assinatura/trial (${code.replace('SUBSCRIPTION_', '').toLowerCase()})`;
  }
  if (code.startsWith('ACCOUNT_')) return 'Conta bloqueada, suspensa ou inativa';
  return code;
}

export interface BriefingDryRunResultDto {
  success: boolean;
  mode: 'BATCH_CYCLE' | 'SINGLE_USER';
  type: 'AUTO' | 'MORNING' | 'EVENING';
  dryRun: boolean;
  sendEmail: boolean;
  emailBlockedByFlag?: boolean;
  automationEnabled?: boolean;
  emailDispatchEnabled?: boolean;
  respectScheduleWindow?: boolean;
  localDate?: string;
  runId?: string;
  consideredUsers?: number;
  eligibleUsers?: number;
  eligibleTotalUsers?: number;
  blockedUsers?: number;
  blockedReasons?: Record<string, number>;
  poolEventsCount?: number;
  selectedEventsCount?: number;
  processed?: number;
  ready?: number;
  sent?: number;
  skippedDuplicates?: number;
  skippedNoEvents?: number;
  skippedDisabled?: number;
  missedRecovered?: number;
  failed?: number;
  failedErrors?: string[];
  persisted?: boolean;
  emailsDispatched?: number;
  stoppedByTimeBudget?: boolean;
  hasMore?: boolean;
  nextCursor?: string | null;
  remainingCount?: number;
  durationMs?: number;
  result?: {
    briefingId?: string;
    type?: 'MORNING' | 'EVENING';
    localDate?: string;
    status?: string;
    eventsCount?: number;
    notificationCreated?: boolean;
    emailSent?: boolean;
    emailSkippedReason?: string;
    accessBlockedReason?: string;
    isMissedRecovery?: boolean;
  };
  results?: Array<{
    userId: string;
    type: 'MORNING' | 'EVENING';
    localDate: string;
    status: string;
    eventsCount: number;
    emailStatus?: string;
    emailSkippedReason?: string;
    isMissedRecovery?: boolean;
    reason?: string;
  }>;
}

export interface BriefingSchedulerStateDto {
  paused: boolean;
  pauseReason: string | null;
  pausedAt: string | null;
  pausedBy: string | null;
  hasPendingCursor: boolean;
  cursorMask: string | null;
  cursorEditionType: string | null;
  cursorLocalDate: string | null;
  cursorUpdatedAt: string | null;
  lastAutoRunId: string | null;
  lastAutoRunAt: string | null;
  lastAutoStatus: string | null;
  consecutiveFailures: number;
  stateAvailable: boolean;
}

export interface BriefingOpsActionResultDto {
  success: boolean;
  action: 'pause' | 'resume' | 'reset_cursor' | 'retry_failed_briefings';
  confirmed?: boolean;
  dryRun?: boolean;
  matchedCount?: number;
  processed?: number;
  recovered?: number;
  failed?: number;
  skipped?: number;
  schedulerState?: BriefingSchedulerStateDto;
}

export interface BriefingOpsSnapshotDto {
  generatedAt: string;
  environment: {
    resendConfigured: boolean;
    resendFromEmail?: string;
    resendWebhookSecretConfigured?: boolean;
    cronSecretConfigured: boolean;
    cronBriefingsEnabledInVercel: boolean;
    externalSchedulerConfigured?: boolean;
    automationEnabled?: boolean;
    emailDispatchEnabled?: boolean;
    githubSchedulerEnabled?: boolean;
    schedulerStatus?: 'PAUSED' | 'FAILING' | 'SIMULATION_ONLY' | 'READY';
    configWarnings?: string[];
    outboxWorkerReady?: boolean;
    activeLocks: string[];
  };
  schedulerState?: BriefingSchedulerStateDto;
  briefingsSummary: {
    total: number;
    byStatus: Record<'PENDING' | 'GENERATING' | 'READY' | 'SENT' | 'FAILED' | 'CANCELED', number>;
    byType: Record<'MORNING' | 'EVENING', number>;
    last24hTotal: number;
    last24hFailed: number;
    interruptedRuns24h?: number;
    skippedDisabled24h?: number;
    missedRecovered24h?: number;
    oldestOverdueAgeHours?: number;
    retryableDeliveriesCount?: number;
    averageDurationMs?: number;
    lastRunAt?: string | null;
    recentFailedBriefings?: Array<{
      id: string;
      type: string;
      status: string;
      localDate: string | null;
      updatedAt: string | null;
    }>;
  };
  notificationsSummary: {
    totalProcessed: number;
    unreadTotal: number;
    briefingReadyCount: number;
    highRelevanceCount: number;
  };
  schedulesSummary: {
    eligibleMorningUsers: number;
    eligibleEveningUsers: number;
    inAppMorningUsers?: number;
    inAppEveningUsers?: number;
    weekendSubscribers: number;
    recipientsWithEmailCount: number;
    nextMorningRunUtc?: string;
    nextEveningRunUtc?: string;
  };
  resendSummary?: {
    totalDeliveries: number;
    accepted: number;
    delivered: number;
    failed: number;
    bounced: number;
    retrying: number;
    recentFailedDeliveries?: Array<{
      briefingId: string;
      editionType: string;
      status: string;
      attemptCount: number;
      lastHttpStatus: number | null;
      lastError: string | null;
      nextRetryAt: string | null;
      updatedAt: string | null;
    }>;
  };
  outboxSummary?: OutboxStatsDto;
  recentBriefings: Array<{
    id: string;
    userMask: string;
    type: 'MORNING' | 'EVENING';
    status: string;
    localDate: string | null;
    scheduledFor: string | null;
    sentAt: string | null;
    updatedAt: string | null;
  }>;
  recentRunLogs: Array<{
    runId: string;
    mode: 'BATCH_CYCLE' | 'SINGLE_USER';
    type: 'MORNING' | 'EVENING' | 'AUTO';
    localDate: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    eligibleUsers: number;
    ready: number;
    sent: number;
    skippedDuplicates: number;
    skippedNoEvents: number;
    skippedDisabled?: number;
    missedRecovered?: number;
    failed: number;
    locked: boolean;
    sendEmail: boolean;
    respectScheduleWindow: boolean;
    dryRun?: boolean;
    stoppedByTimeBudget?: boolean;
    hasMore?: boolean;
    nextCursor?: string | null;
    triggerSource?: string;
    pauseBlocked?: boolean;
    error?: string;
  }>;
}

export interface ImageImportItemDto {
  id: string;
  targetType: 'COMPANY' | 'PERSON' | 'SOURCE';
  targetId: string | null;
  targetName: string;
  targetSlug: string | null;
  targetDomain: string | null;
  zipEntryPath: string;
  mimeType: string | null;
  byteSize: number;
  classification: string;
  requiresBrandReview: boolean;
  status: 'APPROVED' | 'PENDING_REVIEW' | 'UNMATCHED' | 'INVALID' | 'APPLIED' | 'FAILED' | 'SKIPPED';
  previousImageUrl: string | null;
  publicImageUrl: string | null;
  previewDataUrl?: string | null;
  errorMessage?: string | null;
  retryCount: number;
}

export interface ImageImportBatchDto {
  batchId: string;
  status: 'PREVIEW' | 'APPLYING' | 'COMPLETED' | 'PARTIAL_FAILURE' | 'FAILED' | 'CANCELLED';
  fileName: string;
  fileSizeBytes: number;
  uploadedByEmail?: string | null;
  counts: {
    totalFound: number;
    approved: number;
    pendingReview: number;
    unmatched: number;
    invalid: number;
    applied: number;
    failed: number;
    skipped: number;
  };
  items: ImageImportItemDto[];
  errorReport: Array<{
    itemId: string;
    zipEntryPath: string;
    targetName: string;
    targetType: 'COMPANY' | 'PERSON' | 'SOURCE';
    error: string;
  }>;
  createdAt: string;
  confirmedAt?: string | null;
  completedAt?: string | null;
}

export interface IntelligenceReviewItemDto {
  id: string;
  executionId: string;
  articleId: string;
  articleTitle: string;
  articleUrl: string | null;
  articleDomain: string | null;
  candidateEventId: string;
  candidateEventTitle: string | null;
  similarityScore: number;
  confidenceScore: number;
  signals: Record<string, unknown>;
  conflictFlags: string[];
  status: string;
  createdAt: string;
}

export interface IntelligenceDryRunResultDto {
  executionId: string;
  dryRun?: boolean;
  articlesFetched: number;
  deduplicatedCount: number;
  articlesPersisted?: number;
  duplicatesRemoved: number;
  ambiguousQueued: number;
  eventsCreated: number;
  eventsUpdated: number;
  eventsUnchanged: number;
  entityLinksCreated: number;
  aiCallsCount?: number;
  sqlQueriesCount: number;
  comparisonsExecuted?: number;
  comparisonsAvoided?: number;
  clusteringDurationMs?: number;
  durationMs: number;
  providers?: Record<string, { configured: boolean; count: number; state?: string; rateLimited429Count?: number; error?: string }>;
  dryRunPreview?: {
    wouldCreateEvents: number;
    wouldUpdateEvents: number;
    wouldAttachOnlyEvents?: number;
    wouldLeaveUnchanged?: number;
    wouldKeepUnchanged?: number;
    wouldQueueAmbiguous: number;
    wouldLinkEntities: number;
    wouldNotifyCount?: number;
    predictedAvgSourcesPerEvent?: number;
    clusters?: Array<{
      title: string;
      action: 'CREATE' | 'UPDATE' | 'ATTACH_NON_MATERIAL' | 'UNCHANGED';
      editorialState: string;
      sourceDiversityCount: number;
      articleCount: number;
      relevanceScore: number;
      confidenceScore: number;
      hasMaterialChange: boolean;
      whatChanged: string | null;
      entityIdsCount: number;
    }>;
    decisions?: Array<{
      clusterKey: string;
      action: 'CREATE_EVENT' | 'UPDATE_EVENT' | 'UNCHANGED';
      matchedEventId?: string | null;
      title: string;
      articlesCount: number;
      domains: string[];
      editorialState: string;
      confidenceScore: number;
      matchedEntityIds: string[];
    }>;
  };
  error?: string;
}

export interface ProviderHealthItemDto {
  configured: boolean;
  state: 'HEALTHY' | 'COOLDOWN' | 'DEGRADED' | 'UNCONFIGURED';
  articles24h: number;
  requests24h: number;
  rateLimited429_24h: number;
  failures24h: number;
  cacheHits24h: number;
  cooldownUntil: string | null;
  nextAllowedAttemptAt: string | null;
  remainingCooldownSeconds: number;
  lastHttpStatus: number | null;
  reason: string | null;
}

export interface FeedModeMetricsDto {
  mode: 'home' | 'explore' | 'following' | 'trending' | 'catalog' | 'reading_state';
  requests24h: number;
  avgDurationMs: number;
  p95DurationMs: number;
  avgSqlQueries: number;
  errorCount: number;
  errorRatePct: number;
  emptyCount: number;
  emptyRatePct: number;
  cursorRequests: number;
  cacheHits: number;
  fallbackCount: number;
  prefsFailures: number;
}

export interface FeedObservabilityDto {
  windowHours: number;
  source: 'postgresql_telemetry' | 'in_memory_ring_buffer' | 'hybrid';
  totalRequests24h: number;
  overallAvgDurationMs: number;
  overallP95DurationMs: number;
  overallErrorRatePct: number;
  overallEmptyRatePct: number;
  cursorPaginationUsagePct: number;
  cacheHitRatePct: number;
  fallbackCount24h: number;
  prefsFailureCount24h: number;
  byMode: FeedModeMetricsDto[];
  alerts: Array<{
    severity: 'CRITICAL' | 'WARN' | 'INFO';
    code: string;
    message: string;
  }>;
}

export interface IntelligenceOpsSnapshotDto {
  generatedAt: string;
  environment: {
    nvidiaConfigured: boolean;
    gnewsConfigured: boolean;
    newsapiConfigured: boolean;
    worldNewsConfigured: boolean;
    hybridAiIngestionEnabled: boolean;
  };
  catalogTotals: {
    totalEvents: number;
    totalArticles: number;
    eventsLast24h: number;
    zeroSourceEvents: number;
    multiSourceEvents?: number;
    eventsWithArticlesCount?: number;
    avgSourcesPerEvent: number;
    totalEntityLinks: number;
    eventsWithoutEntityLinks?: number;
    entityLinkCoveragePct?: number;
    pendingReviews: number;
    oldestEventAt?: string | null;
    newestEventAt?: string | null;
  };
  runsSummary24h: {
    runs24h: number;
    received24h: number;
    valid24h: number;
    duplicatesRemoved24h: number;
    ambiguousQueued24h: number;
    eventsCreated24h: number;
    eventsUpdated24h: number;
    entityLinks24h: number;
    aiCalls24h: number;
    aiFailures24h: number;
    avgDurationMs24h: number;
    avgSqlQueries24h?: number;
    failureRate24h: number;
  };
  providerUsage24h?: {
    gnews: number;
    newsapi: number;
    worldnews: number;
  };
  providerHealth?: {
    gnews: ProviderHealthItemDto;
    newsapi: ProviderHealthItemDto;
    worldnews: ProviderHealthItemDto;
  };
  benchmarkStatus?: {
    status: 'VERIFIED' | 'STALE' | 'NOT_EXECUTED';
    executed: boolean;
    isStale: boolean;
    staleReasons: string[];
    integrityChecked: {
      datasetHashMatched: boolean | null;
      algorithmShaMatched: boolean | null;
    };
    message: string;
    executedAt: string | null;
    algorithmVersion: string | null;
    algorithmSha: string | null;
    datasetVersion: string | null;
    datasetHash: string | null;
  };
  benchmarkSummary?: {
    status?: 'VERIFIED' | 'STALE' | 'NOT_EXECUTED';
    isStale?: boolean;
    executedAt?: string;
    algorithmVersion?: string;
    algorithmSha?: string;
    datasetVersion: string;
    datasetHash?: string;
    totalPairs: number;
    positivesTotal?: number;
    negativesTotal?: number;
    confusionMatrix?: {
      tp: number;
      fp: number;
      fn: number;
      tn: number;
    };
    precisionPct: number;
    recallPct: number;
    f1Pct: number;
    falseMergeRatePct: number;
    residualDuplicatesRatePct?: number;
    ambiguousRatePct?: number;
    baselinePrecisionPct?: number;
    baselineF1Pct: number;
    baselineRecallPct: number;
    errorsCount?: number;
  } | null;
  diagnostics?: {
    entityCatalog: {
      totalEntities: number;
      activeEntities: number;
      aliasesLoaded: number;
    };
    integrity: {
      zeroSourceEvents: number;
      eventsWithoutTopics: number;
      eventsWithoutEntities: number;
    };
    alerts: Array<{
      severity: 'CRITICAL' | 'WARN' | 'INFO';
      code: string;
      message: string;
      recommendation: string;
    }>;
  };
  feedObservability?: FeedObservabilityDto;
  recentRuns: Array<{
    runId: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    articlesReceived: number;
    articlesValid: number;
    duplicatesRemoved: number;
    ambiguousQueued: number;
    eventsCreated: number;
    eventsUpdated: number;
    eventsUnchanged: number;
    entityLinksCreated: number;
    aiCallsCount: number;
    aiFailuresCount: number;
    sqlQueriesCount: number;
    failedCount: number;
    errorMessage: string | null;
  }>;
  pendingReviews: IntelligenceReviewItemDto[];
  recentAudits: Array<{
    id: string;
    reviewId: string | null;
    action: string;
    actorMask: string;
    targetEventId: string | null;
    targetArticleId: string | null;
    note: string | null;
    createdAt: string;
  }>;
}



