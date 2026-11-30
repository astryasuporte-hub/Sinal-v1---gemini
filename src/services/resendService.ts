/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { supabase, isSupabaseConfigured } from '../lib/supabase';

export interface ResendWebhookItem {
  id: string;
  type: 'delivered' | 'opened' | 'clicked' | 'bounced' | 'complained' | string;
  rawType: string;
  emailId: string;
  recipient: string;
  subject?: string;
  timestamp: string;
  link?: string;
}

export interface ResendWebhookCounts {
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
}

export interface ResendTelemetry {
  requestsToday: number;
  requestsThisMonth: number;
  emailsSentToday?: number;
  emailsSentThisMonth?: number;
  deliveredCount?: number;
  openedCount?: number;
  clickedCount?: number;
  bouncedCount?: number;
  complainedCount?: number;
  lastRequestAt: string | null;
  lastStatusCode: number;
  lastLatencyMs: number;
  errorCount: number;
  lastErrorMessage: string | null;
  quotaLeft: number;
}

export interface ResendStatusResponse {
  ok: boolean;
  connected: boolean;
  provider: string;
  latencyMs: number;
  sender: string;
  keyMasked: string;
  details?: any;
  providerStats?: {
    resend: ResendTelemetry;
  };
  stats?: ResendTelemetry;
  webhookStats?: {
    delivered: number;
    opened: number;
    clicked: number;
    bounced: number;
    complained: number;
    recentEvents: ResendWebhookItem[];
  };
}

export interface ResendSendResult {
  success: boolean;
  statusCode?: number;
  id?: string;
  recipient?: string;
  template?: string;
  provider?: string;
  message?: string;
  error?: string;
}

const STORAGE_EMAIL_KEY = 'sinal_briefing_subscriber_email';

class ResendService {
  private async getAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (!isSupabaseConfigured) return headers;
    try {
      const { data } = await supabase.auth.getSession();
      const token = data?.session?.access_token;
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {}
    return headers;
  }

  /**
   * Consulta o endpoint do servidor para verificar a integridade da chave do Resend
   */
  async getStatus(): Promise<ResendStatusResponse> {
    try {
      const res = await fetch('/api/resend/status');
      if (!res.ok) {
        return {
          ok: false,
          connected: false,
          provider: 'Resend',
          latencyMs: 0,
          sender: 'onboarding@resend.dev',
          keyMasked: 'Não configurado'
        };
      }
      return await res.json();
    } catch (err: any) {
      return {
        ok: false,
        connected: false,
        provider: 'Resend',
        latencyMs: 0,
        sender: 'onboarding@resend.dev',
        keyMasked: 'Erro de conexão'
      };
    }
  }

  /**
   * Dispara um e-mail de teste operacional utilizando o template externo test_email.html
   */
  async sendTestEmail(toEmail?: string): Promise<ResendSendResult> {
    const recipient = (toEmail || this.getStoredSubscriberEmail()).trim();
    if (!recipient) {
      return { success: false, recipient: '', error: 'Informe um e-mail válido para teste.' };
    }
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: recipient,
          template: 'test_email',
          subject: 'FatosBR • Teste de Conexão com Resend',
          text: `Validação operacional da chave de API do Resend concluída com sucesso às ${new Date().toLocaleTimeString('pt-BR')}. Sua caixa postal está pronta para receber as sínteses editoriais.`
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return {
          success: true,
          statusCode: res.status,
          id: data.id,
          recipient,
          template: 'test_email',
          provider: 'Resend',
          message: data.message || `E-mail de teste despachado para ${recipient}`
        };
      }
      return {
        success: false,
        statusCode: res.status,
        recipient,
        error: data.message || data.error || `Falha no envio (HTTP ${res.status})`
      };
    } catch (err: any) {
      return {
        success: false,
        recipient,
        error: err.message || 'Falha de comunicação com o servidor'
      };
    }
  }

  /**
   * Dispara um Briefing Executivo utilizando o template externo briefing.html
   */
  async sendBriefing(toEmail: string, title: string, summary: string, rawEventsSummary?: string): Promise<ResendSendResult> {
    const recipient = (toEmail || this.getStoredSubscriberEmail()).trim();
    if (!recipient) {
      return { success: false, recipient: '', error: 'Informe um e-mail válido para envio.' };
    }

    // Constrói blocos elegantes em HTML para a síntese dos acontecimentos
    let eventsHtml = '';
    if (rawEventsSummary) {
      const items = rawEventsSummary.split('\n\n').filter(Boolean);
      eventsHtml = items.map((item, idx) => `
        <div style="background-color: #161820; border: 1px solid #232634; border-radius: 12px; padding: 14px 16px; margin-bottom: 12px;">
          <div style="font-size: 11px; font-weight: 700; color: #60a5fa; text-transform: uppercase; margin-bottom: 4px;">Fato ${idx + 1}</div>
          <div style="font-size: 13px; color: #d4d4d8; line-height: 1.55;">${item}</div>
        </div>
      `).join('');
    } else {
      eventsHtml = `<p style="margin: 0; color: #94a3b8; font-size: 13px;">Síntese apurada em tempo real diretamente dos principais veículos jornalísticos.</p>`;
    }

    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: recipient,
          template: 'briefing',
          subject: `FatosBR • ${title}`,
          summary: summary,
          events_html: eventsHtml,
          text: `${title}\n\n${summary}\n\n${rawEventsSummary || ''}`
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return {
          success: true,
          statusCode: res.status,
          id: data.id,
          recipient,
          template: 'briefing',
          provider: 'Resend',
          message: data.message || `Briefing despachado para ${recipient}`
        };
      }
      return {
        success: false,
        statusCode: res.status,
        recipient,
        error: data.message || data.error || `Falha no envio (HTTP ${res.status})`
      };
    } catch (err: any) {
      return {
        success: false,
        recipient,
        error: err.message || 'Falha de comunicação com o servidor'
      };
    }
  }

  /**
   * Depreciado na Auth V3.0: códigos OTP de autenticação são enviados e validados
   * exclusivamente pelo Supabase Auth (com SMTP configurado no projeto).
   */
  async sendVerificationCode(toEmail: string, _code?: string): Promise<ResendSendResult> {
    return {
      success: false,
      recipient: toEmail,
      error: 'Fluxo paralelo de OTP desativado. Utilize o envio oficial via Supabase Auth.'
    };
  }

  /**
   * Dispara um e-mail genérico ou customizado diretamente pelo servidor Resend
   */
  async sendEmail(params: {
    to: string;
    subject: string;
    html?: string;
    text?: string;
    template?: string;
    events?: any[];
  }): Promise<ResendSendResult> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/send', {
        method: 'POST',
        headers,
        body: JSON.stringify(params)
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return {
          success: true,
          statusCode: res.status,
          id: data.id,
          recipient: params.to,
          message: data.message || `E-mail enviado com sucesso para ${params.to}`
        };
      }
      return {
        success: false,
        statusCode: res.status,
        recipient: params.to,
        error: data.message || data.error || `Falha no envio (HTTP ${res.status})`
      };
    } catch (err: any) {
      return {
        success: false,
        recipient: params.to,
        error: err.message || 'Falha de comunicação com o servidor'
      };
    }
  }

  /**
   * Obtém o HTML compilado da publicação editorial (Resumo Matinal ou Noturno) com os eventos reais
   */
  async getEditorialPreview(
    type: 'morning' | 'evening' = 'morning',
    events?: any[],
    options?: { customTitle?: string; customSubtitle?: string }
  ): Promise<string> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/preview', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type,
          customTitle: options?.customTitle,
          customSubtitle: options?.customSubtitle,
          events: events && events.length > 0 ? events.map(e => ({
            id: e.id,
            title: e.title,
            summary: e.summary,
            whyItMatters: e.whyItMatters,
            category: e.category,
            imageUrl: e.imageUrl,
            relativeTime: e.relativeTime,
            sources: e.sources,
            sourceCountText: e.sourceCountText
          })) : undefined
        })
      });
      if (res.ok) {
        return await res.text();
      }
    } catch (e) {
      console.warn('[ResendService] Falha ao obter preview editorial:', e);
    }
    return '';
  }

  /**
   * Dispara a publicação editorial definitiva (Resumo Matinal 07h00 ou Noturno 20h00)
   * preenchida dinamicamente com os acontecimentos reais da plataforma Sinal.
   */
  async sendEditorialBriefing(options: {
    type?: 'morning' | 'evening';
    toEmail?: string;
    events?: any[];
    customTitle?: string;
    customSubtitle?: string;
  }): Promise<ResendSendResult> {
    const isEvening = options.type === 'evening';
    const recipient = options.toEmail || this.getStoredSubscriberEmail();
    const editionTitle = isEvening ? 'Resumo Noturno (20h00)' : 'Resumo Matinal (07h00)';
    const defaultSubject = `FatosBR • ${editionTitle} — ${new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: 'long' })}`;

    const mappedEvents = options.events && options.events.length > 0
      ? options.events.map(e => ({
          id: e.id,
          title: e.title,
          summary: e.summary,
          category: e.category,
          imageUrl: e.imageUrl,
          relativeTime: e.relativeTime,
          sources: e.sources,
          sourceCountText: e.sourceCountText
        }))
      : undefined;

    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: recipient,
          template: 'briefing',
          type: options.type || 'morning',
          subject: defaultSubject,
          customTitle: options.customTitle,
          customSubtitle: options.customSubtitle,
          events: mappedEvents,
          text: `FatosBR • ${editionTitle}\n${options.customSubtitle || 'Seu resumo com os principais acontecimentos apurados pela FatosBR.'}`
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        return {
          success: true,
          statusCode: res.status,
          id: data.id,
          recipient,
          template: 'briefing',
          provider: 'Resend',
          message: data.message || `${editionTitle} despachado para ${recipient}`
        };
      }
      return {
        success: false,
        statusCode: res.status,
        recipient,
        error: data.message || data.error || `Falha no envio (HTTP ${res.status})`
      };
    } catch (err: any) {
      return {
        success: false,
        recipient,
        error: err.message || 'Falha de comunicação com o servidor'
      };
    }
  }

  /**
   * Dispara um teste do Morning Briefing das 07h00 utilizando a publicação editorial FatosBR
   */
  async sendMorningBriefingTest(toEmail?: string): Promise<ResendSendResult> {
    return this.sendEditorialBriefing({
      type: 'morning',
      toEmail
    });
  }

  getStoredSubscriberEmail(): string {
    try {
      const saved = localStorage.getItem(STORAGE_EMAIL_KEY);
      if (saved && saved.includes('@')) return saved;
    } catch {}
    return '';
  }

  setStoredSubscriberEmail(email: string): void {
    try {
      if (email) {
        localStorage.setItem(STORAGE_EMAIL_KEY, email);
      } else {
        localStorage.removeItem(STORAGE_EMAIL_KEY);
      }
    } catch {}
  }

  /**
   * Consulta os dados agregados e eventos de webhooks do Resend (autenticado e sem PII)
   */
  async getWebhookEvents(): Promise<{
    ok: boolean;
    statusCode?: number;
    error?: string;
    webhookConfigured?: boolean;
    counts: ResendWebhookCounts;
    recentEvents: ResendWebhookItem[];
  }> {
    const emptyCounts: ResendWebhookCounts = {
      delivered: 0,
      opened: 0,
      clicked: 0,
      bounced: 0,
      complained: 0
    };
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/webhook', {
        method: 'GET',
        headers
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return {
          ok: false,
          statusCode: res.status,
          error: data?.message || data?.error || `Falha ao consultar webhooks (HTTP ${res.status})`,
          counts: emptyCounts,
          recentEvents: []
        };
      }

      const rawList = Array.isArray(data?.recentEvents) ? data.recentEvents : [];
      const recentEvents: ResendWebhookItem[] = rawList.map((ev: any) => {
        const rawType = String(ev?.rawType || ev?.type || '').trim();
        const normalizedType = rawType.toLowerCase().replace(/^email\./, '');
        const deliveryStatus = ev?.deliveryStatus ? String(ev.deliveryStatus) : '';
        return {
          id: String(ev?.id || ev?.svixId || `${normalizedType}_${Date.now()}`),
          type: normalizedType || 'unknown',
          rawType: rawType || normalizedType || 'unknown',
          emailId: String(ev?.emailId || ev?.providerMessageId || ev?.id || ''),
          recipient: String(ev?.recipient || 'Protegido (sem PII)'),
          subject: String(
            ev?.subject || (deliveryStatus ? `Status entrega: ${deliveryStatus}` : 'Evento webhook Resend')
          ),
          timestamp: String(ev?.timestamp || new Date().toISOString()),
          link: ev?.link ? String(ev.link) : undefined
        };
      });

      const counts: ResendWebhookCounts = data?.counts
        ? {
            delivered: Number(data.counts.delivered || 0),
            opened: Number(data.counts.opened || 0),
            clicked: Number(data.counts.clicked || 0),
            bounced: Number(data.counts.bounced || 0),
            complained: Number(data.counts.complained || 0)
          }
        : recentEvents.reduce<ResendWebhookCounts>(
            (acc, ev) => {
              if (ev.type === 'delivered') acc.delivered += 1;
              else if (ev.type === 'opened') acc.opened += 1;
              else if (ev.type === 'clicked') acc.clicked += 1;
              else if (ev.type === 'bounced') acc.bounced += 1;
              else if (ev.type === 'complained') acc.complained += 1;
              return acc;
            },
            { ...emptyCounts }
          );

      return {
        ok: Boolean(data?.ok ?? true),
        statusCode: res.status,
        webhookConfigured: typeof data?.webhookConfigured === 'boolean' ? data.webhookConfigured : undefined,
        counts,
        recentEvents
      };
    } catch (e: any) {
      console.warn('[ResendService] Falha ao consultar webhooks:', e);
      return {
        ok: false,
        error: e?.message || 'Erro de comunicação ao consultar webhooks.',
        counts: emptyCounts,
        recentEvents: []
      };
    }
  }

  /**
   * Dispara um evento simulado para o endpoint /api/resend/webhook (respeitando retorno real Svix/HMAC do servidor)
   */
  async simulateWebhookEvent(
    type: 'delivered' | 'opened' | 'clicked' | 'bounced',
    customData?: { emailId?: string; recipient?: string; subject?: string; link?: string }
  ): Promise<{
    success: boolean;
    statusCode?: number;
    eventType: string;
    eventId?: string;
    message?: string;
  }> {
    const recipient = customData?.recipient || this.getStoredSubscriberEmail();
    const emailId = customData?.emailId || `sim_${Date.now()}`;
    const subject = customData?.subject || 'FatosBR • Briefing Executivo';

    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/webhook', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: `email.${type}`,
          created_at: new Date().toISOString(),
          data: {
            email_id: emailId,
            to: recipient ? [recipient] : [],
            subject: subject,
            click: type === 'clicked' ? { link: customData?.link || 'https://app.fatosbr.com.br/?tab=briefings' } : undefined
          }
        })
      });
      const data = await res.json().catch(() => ({}));
      return {
        success: Boolean(res.ok && data?.success !== false),
        statusCode: res.status,
        eventType: type,
        eventId: data?.eventId,
        message: data?.message || data?.error || (res.ok ? undefined : `HTTP ${res.status}`)
      };
    } catch (err: any) {
      return {
        success: false,
        eventType: type,
        message: err?.message || 'Falha de comunicação com o servidor'
      };
    }
  }

  /**
   * Obtém a configuração atual do Resend (remetente e chave mascarada)
   */
  async getConfig(): Promise<{ success: boolean; sender: string; keyMasked: string; hasKey: boolean }> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/config', {
        method: 'GET',
        headers
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.warn('[ResendService] Falha ao obter config:', e);
    }
    return {
      success: false,
      sender: 'FatosBR Briefing <onboarding@resend.dev>',
      keyMasked: 'Não configurado',
      hasKey: false
    };
  }

  /**
   * Atualiza as credenciais e o remetente do Resend no servidor
   */
  async updateConfig(apiKey?: string, sender?: string): Promise<{ success: boolean; message: string; sender?: string; keyMasked?: string }> {
    try {
      const headers = await this.getAuthHeaders();
      const res = await fetch('/api/resend/config', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          apiKey: apiKey?.trim() || undefined,
          sender: sender?.trim() || undefined
        })
      });
      const data = await res.json().catch(() => ({}));
      return {
        success: Boolean(res.ok && data.success),
        message: data.message || data.error || (res.ok ? 'Configurações salvas' : `Falha ao salvar (HTTP ${res.status})`),
        sender: data.sender,
        keyMasked: data.keyMasked
      };
    } catch (e: any) {
      return {
        success: false,
        message: e.message || 'Falha na comunicação com o servidor'
      };
    }
  }
}

export const resendService = new ResendService();
