import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import type { PaymentIntentService } from '../services/payment-intent-service.js';
import type { PixChargeService } from '../services/pix-charge-service.js';
import type {
  PaymentRequestCheckout,
  PaymentRequestService,
} from '../services/payment-request-service.js';

const STATUS_LABEL: Record<string, string> = {
  criando: 'Preparando',
  pendente: 'Aguardando pagamento',
  pago: 'Pago',
  parcial: 'Parcial',
  expirado: 'Expirado',
  pago_tardio: 'Pago (atrasado)',
  cancelado: 'Cancelado',
  reorg: 'Revertido (reorg)',
  falha_criacao: 'Falha ao criar',
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function checkoutHtml(dto: Awaited<ReturnType<PaymentIntentService['getPublicById']>> & {}): string {
  if (!dto) return '';
  const value = `${dto.amount_sats} sats`;
  const status = STATUS_LABEL[dto.status] ?? dto.status;
  const qr = dto.qr_svg ? dto.qr_svg : '';
  const uri = dto.payment_uri ?? '';
  const address = dto.onchain?.address ?? null;
  const invoice = dto.lightning?.invoice ?? null;
  const railLabel =
    address && invoice
      ? 'Lightning ou on-chain'
      : invoice
        ? 'Lightning'
        : address
          ? 'On-chain'
          : '';

  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Pagamento ${escapeHtml(value)}</title>
<link rel="stylesheet" href="/checkout.css">
</head>
<body>
<main>
<div class="card narrow" style="text-align:center">
  <h1>Pagamento</h1>
  <div class="muted">${escapeHtml(dto.description ?? '')}</div>
  ${railLabel ? `<div class="muted">${escapeHtml(railLabel)}</div>` : ''}
  <div class="kpi"><div class="value">${escapeHtml(value)}</div><div class="label" id="status">${escapeHtml(status)}</div></div>
  ${qr ? `<div class="qr" style="margin:16px auto">${qr}</div>` : ''}
  ${uri ? `<pre class="creds" id="uri">${escapeHtml(uri)}</pre>` : ''}
  ${address ? `<div class="muted">Endereço: <span style="word-break:break-all">${escapeHtml(address)}</span></div>` : ''}
  ${invoice ? `<div class="muted" style="margin-top:8px">Invoice Lightning: <span style="word-break:break-all">${escapeHtml(invoice)}</span></div>` : ''}
</div>
</main>
<script src="/pay-status.js" defer></script>
</body>
</html>`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** O id da cobranca e o token publico; formato invalido e so "nao existe". */
function assertPublicId(id: string): void {
  if (!UUID_RE.test(id)) throw new NotFoundError('cobranca nao encontrada');
}

const PIX_STATUS_LABEL: Record<string, string> = {
  criando: 'Preparando',
  pendente: 'Aguardando pagamento',
  pago: 'Pago',
  liquidado: 'Pago (USDC entregue)',
  expirado: 'Expirado',
  reembolsado: 'Reembolsado',
  falhou: 'Falhou',
  incerto: 'Em analysis',
  manual: 'Em analysis',
};

function centsToBrl(cents: string): string {
  const value = BigInt(cents);
  const whole = value / 100n;
  const fraction = (value % 100n).toString().padStart(2, '0');
  return `R$ ${whole.toString()},${fraction}`;
}

function formatMoney(cents: string, currency: string): string {
  if (currency === 'USD') {
    const value = BigInt(cents);
    return `US$ ${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`;
  }
  return centsToBrl(cents);
}

const PIX_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l4 4-4 4-4-4 4-4z"/><path d="M8 11l4 4 4-4"/><path d="M12 15v4"/></svg>`;

/**
 * Casca do checkout de pedido de pagamento. O `/checkout-request.js` busca o
 * estado e monta as 3 colunas: resumo, pagamento e QR/status.
 */
export function paymentRequestCheckoutHtml(
  state: PaymentRequestCheckout,
  base = `/pay/request/${state.id}`,
  stateUrl = `${base}/state`,
): string {
  const value = formatMoney(state.amount_cents, state.currency);
  const symbol = state.currency === 'USD' ? 'US$' : 'R$';
  const amountOnly = value.slice(symbol.length).trim();
  const hasPix = state.rails.includes('pix');
  const hasPixDirect =
    !hasPix && state.rails.includes('pix_direto') && state.pix_direto !== null;
  const hasBitcoin = state.rails.includes('bitcoin');
  const pixMethod = hasPix ? 'pix' : hasPixDirect ? 'pix_direto' : null;
  const defaultMethod = pixMethod ?? (hasBitcoin ? 'btc' : null);
  const defaultLabel =
    defaultMethod === 'btc' ? 'Bitcoin' : defaultMethod === 'pix_direto' ? 'Pix direto' : 'Pix';
  const defaultAction = defaultMethod === 'btc' ? 'Gerar QR Bitcoin' : 'Gerar QR Pix';
  const pageClass =
    defaultMethod === 'btc' ? 'page method-btc' : defaultMethod === 'pix_direto' ? 'page method-pix-direct' : 'page';
  const pixButton = pixMethod
    ? `<button class="method active" type="button" data-method="${pixMethod}">
          <div class="method-icon">${PIX_ICON}</div>
          <div><strong>Pix</strong><span>${hasPix ? 'Instantâneo' : 'Na chave da loja'}</span></div>
        </button>`
    : '';
  const btcButton = hasBitcoin
    ? `<button class="method${defaultMethod === 'btc' ? ' active' : ''}" type="button" data-method="btc">
          <div class="method-icon">₿</div>
          <div><strong>Cripto</strong><span>Bitcoin</span></div>
        </button>`
    : '';
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>Pagamento ${escapeHtml(value)} · ${escapeHtml(state.merchant_name)}</title>
<link rel="stylesheet" href="/checkout-request.css">
</head>
<body>
<div class="${pageClass}" id="page" data-id="${escapeHtml(state.id)}" data-base="${escapeHtml(base)}" data-state-url="${escapeHtml(stateUrl)}">
  <div class="topbar">
    <div class="brand"><div class="brand-mark">LF</div><div>LibreFlow <span>Pay</span></div></div>
    <div class="secure">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7 3v5c0 4.6-3.1 8-7 10-3.9-2-7-5.4-7-10V6l7-3z"/><path d="M9 12l2 2 4-4"/></svg>
      Ambiente seguro
    </div>
  </div>

  <div class="grid">
    <section class="card summary">
      <div class="eyebrow">Resumo do pedido</div>
      <div class="merchant-row">
        <div class="avatar">LF</div>
        <div>
          <div class="merchant">${escapeHtml(state.merchant_name)}</div>
          ${state.description ? `<div class="muted small">${escapeHtml(state.description)}</div>` : ''}
        </div>
      </div>
      <div class="total-label">Total a pagar</div>
      <div class="amount"><span class="cur">${escapeHtml(symbol)}</span>${escapeHtml(amountOnly)}</div>
      <div class="divider"></div>
      <div class="kv"><span>Pedido</span><b>${escapeHtml(state.id.slice(0, 8))}</b></div>
      <div class="kv"><span>Forma</span><b id="summary-method">${defaultLabel}</b></div>
      <div class="kv"><span>Vencimento</span><b>${state.expires_at ? escapeHtml(new Date(state.expires_at).toLocaleString('pt-BR')) : 'Hoje'}</b></div>
      <ul class="trust">
        <li><span class="tick"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg></span> Ambiente seguro</li>
        <li><span class="tick"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg></span> <span id="trust-label">${defaultMethod === 'btc' ? 'Bitcoin sem cadastro' : defaultMethod === 'pix_direto' ? 'Pix na chave da loja' : 'Pix instantâneo'}</span></li>
        <li><span class="tick"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg></span> Não precisa de cadastro</li>
      </ul>
    </section>

    <section class="card">
      <div class="eyebrow">Forma de pagamento</div>
      <div class="methods" id="methods">${pixButton}${btcButton}</div>

      <div class="form pix-form" id="pix-form">
        <div class="field">
          <label for="nome">Nome completo <span class="req">*</span></label>
          <input class="input" id="nome" placeholder="Como está no documento" required aria-required="true">
        </div>
        <div class="field">
          <label for="email">E-mail <span class="req">*</span></label>
          <input class="input" id="email" type="email" placeholder="voce@email.com" required aria-required="true">
        </div>
        <div class="field">
          <label for="telefone">Telefone <em>opcional</em></label>
          <input class="input" id="telefone" inputmode="tel" maxlength="32">
        </div>
        <div class="field" id="cpf-field">
          <label for="cpf">CPF ou CNPJ <span class="req">*</span></label>
          <input class="input" id="cpf" inputmode="numeric" placeholder="000.000.000-00" required aria-required="true" maxlength="18">
        </div>
        <p class="cpf-locked" id="cpf-locked">CPF/CNPJ já informado e não pode ser alterado.</p>
      </div>

      <div class="btc-note">Nenhum dado pessoal é necessário para pagar com Bitcoin.</div>
      <div class="btc-note pix-direct-note">Pix direto na chave da loja. A confirmação é feita no extrato bancário.</div>

      <div class="locked" id="locked">
        <div class="locked-head">
          <div class="method-icon" id="locked-icon">${PIX_ICON}</div>
          <div>
            <strong id="locked-title">Pix</strong>
            <span id="locked-sub">Dados do pagador</span>
          </div>
        </div>
        <div class="locked-rows locked-payer">
          <div class="locked-row"><span>Nome</span><b id="lock-name">—</b></div>
          <div class="locked-row"><span>E-mail</span><b id="lock-email">—</b></div>
          <div class="locked-row" id="row-phone"><span>Telefone</span><b id="lock-phone">—</b></div>
          <div class="locked-row"><span>CPF/CNPJ</span><b id="lock-cpf">—</b></div>
        </div>
        <div class="locked-note" id="locked-note">Nenhum dado pessoal necessário para pagar com Bitcoin.</div>
      </div>

      <button class="btn btn-primary" id="action" type="button">${defaultAction}</button>
      <p class="form-error" id="form-error">Preencha nome, e-mail e CPF/CNPJ.</p>
      <p class="hint" id="hint">${defaultMethod === 'btc' ? '' : 'O CPF é exigido pelo Pix para identificar o pagador.'}</p>
    </section>

    <section class="card status-card">
      <div class="status-head">
        <div class="eyebrow">Pagamento</div>
        <span class="pill" id="status-pill">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M20 6L9 17l-5-5"/></svg>
          <span id="pill-text">${defaultLabel}</span>
        </span>
      </div>

      <div class="empty-view" id="empty-view">
        <div class="empty-icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h3v3h-3zM19 19h1v1h-1z"/></svg>
        </div>
        <strong id="empty-title">O QR aparece aqui</strong>
        <span id="empty-text">Escolha a forma de pagamento e gere o QR para continuar.</span>
      </div>

      <div class="qr-view" id="pix-view">
        <div class="qr-box" id="pix-qr"></div>
        <div class="copy">
          <code id="pix-copy-code">—</code>
          <button type="button" id="pix-copy-button">Copiar</button>
        </div>
        <div class="timer" id="timer-wrap">
          <span class="left">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
            Expira em
          </span>
          <span class="time" id="timer">--:--</span>
        </div>
        <div class="waiting">
          <div class="spinner"></div>
          <div>
            <strong>Aguardando pagamento</strong>
            <span>A confirmação é automática.</span>
          </div>
        </div>
      </div>

      <div class="qr-view" id="btc-view">
        <div class="qr-box" id="btc-qr"></div>
        <div class="btc-amount">Envie exatamente<strong id="btc-amount">—</strong></div>
        <div class="copy">
          <code id="btc-copy-code">—</code>
          <button type="button" id="btc-copy-button">Copiar</button>
        </div>
        <div class="waiting">
          <div class="spinner"></div>
          <div>
            <strong>Aguardando depósito</strong>
            <span>A confirmação pode levar de 10 a 30 minutos.</span>
          </div>
        </div>
      </div>

      <div class="qr-view" id="pix-direct-view">
        <div class="qr-box" id="pix-direct-qr"></div>
        <div class="copy">
          <code id="pix-direct-code">—</code>
          <button type="button" id="pix-direct-copy-button">Copiar</button>
        </div>
        <div class="waiting">
          <div class="spinner"></div>
          <div>
            <strong>Aguardando pagamento</strong>
            <span>A confirmação é feita no extrato bancário.</span>
          </div>
        </div>
      </div>

      <div class="paid-box" id="paid-box">
        <div class="check">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg>
        </div>
        <strong>Pagamento confirmado</strong>
        <div class="redirectline"><span></span></div>
        <div class="muted small" style="margin-top:8px">Redirecionando para a confirmação…</div>
      </div>

      <div class="footer-note">Pagamento processado por LibreFlow Pay</div>
    </section>
  </div>

  <div class="pagefoot">Ambiente seguro · seus dados são usados apenas para identificar o pagamento.</div>
</div>
<script src="/checkout-request.js" defer></script>
</body>
</html>`;
}

export function paymentRequestConfirmationHtml(state: PaymentRequestCheckout): string {
  const value = formatMoney(state.amount_cents, state.currency);
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>Pagamento confirmado · ${escapeHtml(state.merchant_name)}</title>
<style>
  :root { --ink:#101828; --muted:#667085; --ok:#12b76a; --line:#e4e7ec; --bg:#f4f6fb; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100dvh; display:grid; place-items:center; padding:24px;
    color:var(--ink); font:15px/1.5 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
    background:radial-gradient(900px 500px at 80% 0%,#dfe4ff 0%,transparent 60%),var(--bg); }
  .card { width:100%; max-width:440px; background:#fff; border:1px solid var(--line); border-radius:20px;
    padding:34px 26px; text-align:center; box-shadow:0 24px 60px -38px rgba(16,24,40,.42); }
  .check { width:62px; height:62px; margin:0 auto 16px; border-radius:50%; display:grid; place-items:center;
    background:var(--ok); color:#fff; box-shadow:0 14px 26px -12px rgba(18,183,106,.8); }
  h1 { margin:0; font-size:23px; letter-spacing:-.03em; }
  .merchant { margin-top:6px; color:var(--muted); font-size:13px; }
  .amount { margin-top:20px; font-size:34px; font-weight:820; letter-spacing:-.05em; }
  .ok { margin-top:8px; color:var(--ok); font-weight:700; font-size:13px; }
  .note { margin-top:18px; color:var(--muted); font-size:13px; }
  footer { margin-top:24px; color:#98a2b3; font-size:11px; }
</style>
</head>
<body>
<div class="card">
  <div class="check"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg></div>
  <h1>Pagamento confirmado</h1>
  <div class="merchant">${escapeHtml(state.merchant_name)}</div>
  <div class="amount">${escapeHtml(value)}</div>
  <div class="ok">Tudo certo!</div>
  <div class="note">Obrigado. Você já pode fechar esta página.</div>
  <footer>Pagamento processado por LibreFlow Pay</footer>
</div>
</body>
</html>`;
}

const pixPayerSchema = z
  .object({
    payer_name: z.string().trim().min(1).max(200).optional(),
    payer_email: z.string().trim().email().max(254).optional(),
    payer_phone: z.string().trim().max(32).optional(),
    payer_tax_number: z.string().trim().min(11).max(18).optional(),
  })
  .strict();

function parseBody<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) throw new ValidationError(`${what} invalido`, result.error.issues);
  return result.data;
}

/**
 * Pagina publica do checkout PIX (C9).
 *
 * O pagador nao tem conta: a pagina mostra o QR do Pix, o valor e o estado.
 * Nao expoe `client_id` nem dado do lojista.
 */
export function pixCheckoutHtml(dto: Awaited<ReturnType<PixChargeService['getPublicById']>>): string {
  const value = centsToBrl(dto.amount_brl_cents);
  const status = PIX_STATUS_LABEL[dto.status] ?? dto.status;
  const qr = dto.pix.qr_svg ?? '';
  const copy = dto.pix.qr_copypaste ?? '';
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Pagamento ${escapeHtml(value)}</title>
<link rel="stylesheet" href="/checkout.css">
</head>
<body>
<main>
<div class="card narrow" style="text-align:center">
  <h1>Pagamento Pix</h1>
  <div class="muted">${escapeHtml(value)}</div>
  <div class="kpi"><div class="value">${escapeHtml(value)}</div><div class="label" id="status">${escapeHtml(status)}</div></div>
  ${qr ? `<div class="qr" style="margin:16px auto">${qr}</div>` : ''}
  ${copy ? `<pre class="creds" id="uri">${escapeHtml(copy)}</pre>` : ''}
  ${dto.e2e ? `<div class="muted">Comprovante: <span style="word-break:break-all">${escapeHtml(dto.e2e)}</span></div>` : ''}
</div>
</main>
<script src="/pay-status.js" defer></script>
</body>
</html>`;
}

export function registerCheckoutRoutes(
  app: FastifyInstance,
  deps: {
    paymentIntents: PaymentIntentService;
    pixCharges?: PixChargeService;
    paymentRequests?: PaymentRequestService;
  },
): void {
  const sendCheckout = (reply: FastifyReply, html: string) =>
    reply
      .header('cache-control', 'no-store')
      .header('x-robots-tag', 'noindex, nofollow')
      .type('text/html; charset=utf-8')
      .send(html);

  const safeHttpUrl = (value: string | null): value is string => {
    if (!value) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  };

  app.get('/pay/request/:id/confirmado', async (request, reply) => {
    const params = request.params as { id: string };
    assertPublicId(params.id);
    if (!deps.paymentRequests) throw new NotFoundError('cobranca nao encontrada');
    const state = await deps.paymentRequests.publicCheckout(params.id);
    if (state.status !== 'pago') {
      return reply.header('cache-control', 'no-store').redirect(`/pay/request/${params.id}`);
    }
    if (safeHttpUrl(state.success_url)) {
      return reply.header('cache-control', 'no-store').redirect(state.success_url);
    }
    return sendCheckout(reply, paymentRequestConfirmationHtml(state));
  });

  // Checkout de pedido de pagamento: escolhe Cripto ou Pix. O link gerado
  // pelo painel aponta para ca, mesmo quando o Pix ja nasceu com CPF.
  app.get('/pay/request/:id', async (request, reply) => {
    const params = request.params as { id: string };
    assertPublicId(params.id);
    if (!deps.paymentRequests) throw new NotFoundError('cobranca nao encontrada');
    const state = await deps.paymentRequests.publicCheckout(params.id);
    return sendCheckout(reply, paymentRequestCheckoutHtml(state));
  });

  app.get('/pay/request/:id/state', async (request, reply) => {
    const params = request.params as { id: string };
    assertPublicId(params.id);
    if (!deps.paymentRequests) throw new NotFoundError('cobranca nao encontrada');
    return reply
      .header('cache-control', 'no-store')
      .send(await deps.paymentRequests.publicCheckout(params.id));
  });

  app.post(
    '/pay/request/:id/pix',
    { config: { rateLimit: { max: 20, timeWindow: 60_000 } } },
    async (request) => {
      const params = request.params as { id: string };
      assertPublicId(params.id);
      if (!deps.paymentRequests) throw new NotFoundError('cobranca nao encontrada');
      const body = parseBody(pixPayerSchema, request.body, 'corpo');
      return deps.paymentRequests.choosePix(params.id, {
        ...(body.payer_name ? { payerName: body.payer_name } : {}),
        ...(body.payer_email ? { payerEmail: body.payer_email } : {}),
        ...(body.payer_phone ? { payerPhone: body.payer_phone } : {}),
        ...(body.payer_tax_number ? { payerTaxNumber: body.payer_tax_number } : {}),
      });
    },
  );

  app.post(
    '/pay/request/:id/bitcoin',
    { config: { rateLimit: { max: 20, timeWindow: 60_000 } } },
    async (request) => {
      const params = request.params as { id: string };
      assertPublicId(params.id);
      if (!deps.paymentRequests) throw new NotFoundError('cobranca nao encontrada');
      return deps.paymentRequests.chooseBitcoin(params.id);
    },
  );

  app.get('/pay/:id', async (request, reply) => {
    const params = request.params as { id: string };
    assertPublicId(params.id);
    if (deps.pixCharges) {
      const pix = await deps.pixCharges.getPublicById(params.id).catch(() => null);
      if (pix) return sendCheckout(reply, pixCheckoutHtml(pix));
    }
    const dto = await deps.paymentIntents.getPublicById(params.id);
    if (dto) return sendCheckout(reply, checkoutHtml(dto));
    // Compatibilidade: um id de pedido de pagamento tambem abre o checkout.
    if (deps.paymentRequests) {
      const state = await deps.paymentRequests
        .publicCheckout(params.id)
        .catch(() => null);
      if (state) return sendCheckout(reply, paymentRequestCheckoutHtml(state));
    }
    throw new NotFoundError('cobranca nao encontrada');
  });

  app.get('/pay/:id/status', async (request) => {
    const params = request.params as { id: string };
    assertPublicId(params.id);
    if (deps.pixCharges) {
      const pix = await deps.pixCharges.getPublicById(params.id).catch(() => null);
      if (pix) {
        return {
          status: PIX_STATUS_LABEL[pix.status] ?? pix.status,
          state: pix.status,
          settlement_status: pix.settlement_status,
          amount_brl_cents: pix.amount_brl_cents,
          paid: pix.status === 'pago' || pix.status === 'liquidado',
          paid_at: pix.paid_at,
          settled_at: pix.settled_at,
          e2e: pix.e2e,
        };
      }
    }
    const dto = await deps.paymentIntents.getPublicById(params.id);
    if (!dto) throw new NotFoundError('cobranca nao encontrada');
    const paid = dto.status === 'pago' || dto.status === 'pago_tardio';
    return {
      status: STATUS_LABEL[dto.status] ?? dto.status,
      amount_sats: dto.amount_sats,
      paid,
      paid_amount_sats: dto.paid_amount_sats,
      paid_at: dto.paid_at,
      expires_at: dto.expires_at,
    };
  });
}