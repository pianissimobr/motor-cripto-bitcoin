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

/**
 * Casca do checkout de pedido de pagamento. O `/checkout-request.js` busca o
 * estado e monta a escolha entre Cripto e Pix.
 */
function paymentRequestCheckoutHtml(state: PaymentRequestCheckout): string {
  const value = formatMoney(state.amount_cents, state.currency);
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
<main class="checkout" id="checkout" data-id="${escapeHtml(state.id)}">
  <header>
    <div class="merchant">${escapeHtml(state.merchant_name)}</div>
    <div class="amount">${escapeHtml(value)}</div>
    ${state.description ? `<div class="desc">${escapeHtml(state.description)}</div>` : ''}
  </header>
  <section id="app"><p class="muted">Carregando…</p></section>
  <footer>Pagamento processado por LibreFlow Pay</footer>
</main>
<script src="/checkout-request.js" defer></script>
</body>
</html>`;
}

const pixPayerSchema = z
  .object({
    payer_name: z.string().trim().min(1).max(200).optional(),
    payer_email: z.string().trim().email().max(254).optional(),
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