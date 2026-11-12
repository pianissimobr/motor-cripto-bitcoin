import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { NotFoundError, UnauthorizedError, ValidationError } from '../domain/errors.js';
import type { ApiClient } from '../domain/types.js';
import type { InvoiceService, StoreKeyRow } from '../services/invoice-service.js';
import {
  paymentRequestCheckoutHtml,
  paymentRequestConfirmationHtml,
} from './checkout-routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    storeKey?: StoreKeyRow;
    storeClient?: ApiClient;
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ValidationError(`${what} invalido`, result.error.issues);
  return result.data;
}

const createSchema = z
  .object({
    price_amount: z.union([z.string().max(20), z.number().positive().max(1e12)]).transform((v) => String(v)),
    price_currency: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .pipe(z.enum(['BRL', 'USD'])),
    order_id: z.union([z.string().trim().min(1).max(64), z.number().int().nonnegative()]).transform((v) => String(v)),
    order_description: z.string().trim().max(200).optional(),
    customer_email: z.string().trim().email().max(254).optional(),
    success_url: z.string().trim().max(500).optional(),
    cancel_url: z.string().trim().max(500).optional(),
    ipn_callback_url: z.string().trim().max(500).optional(),
    rails: z.array(z.enum(['pix', 'pix_direto', 'bitcoin', 'usdc'])).min(1).max(4).optional(),
    expires_in_minutes: z.number().int().min(15).max(1440).optional(),
  })
  .strict();

const idParams = z.object({ id: z.string().uuid() });

/** Autenticacao das plataformas: so o header `x-api-key` (chave de loja). */
function storeKeyAuth(invoices: InvoiceService) {
  return async (request: FastifyRequest): Promise<void> => {
    const header = request.headers['x-api-key'];
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) throw new UnauthorizedError('envie a chave de loja no header x-api-key');
    const { key, client } = await invoices.authenticate(value.trim());
    request.storeKey = key;
    request.storeClient = client;
  };
}

const PUBLIC_POST = { rateLimit: { max: 10, timeWindow: 60_000 } };

function sendHtml(reply: FastifyReply, html: string) {
  return reply
    .header('cache-control', 'no-store')
    .header('x-robots-tag', 'noindex, nofollow')
    .type('text/html; charset=utf-8')
    .send(html);
}

function safeHttpUrl(value: string | null): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function registerInvoiceRoutes(app: FastifyInstance, deps: { invoices: InvoiceService }): void {
  const { invoices } = deps;
  const auth = { preHandler: storeKeyAuth(invoices) };

  // ---- API das plataformas (x-api-key)

  app.get('/v1/ping', auth, async (request) => ({
    ok: true,
    merchant_name: request.storeClient!.name,
    mode: request.storeKey!.mode,
  }));

  app.post('/v1/invoices', auth, async (request, reply) => {
    const body = parse(createSchema, request.body ?? {}, 'corpo');
    const { invoice, reused } = await invoices.create(request.storeClient!, request.storeKey!, request.storeKey!.mode, {
      priceAmount: body.price_amount,
      priceCurrency: body.price_currency,
      orderId: body.order_id,
      orderDescription: body.order_description,
      customerEmail: body.customer_email,
      successUrl: body.success_url,
      cancelUrl: body.cancel_url,
      ipnCallbackUrl: body.ipn_callback_url,
      rails: body.rails,
      expiresInMinutes: body.expires_in_minutes,
    });
    return reply.status(reused ? 200 : 201).send(invoices.dto(invoice));
  });

  app.get('/v1/invoices/:id', auth, async (request) => {
    const { id } = parse(idParams, request.params, 'fatura');
    const row = await invoices.findForClient(request.storeClient!.id, id);
    // Chave de teste so enxerga fatura de teste (e vice-versa).
    if (!row || row.mode !== request.storeKey!.mode) throw new NotFoundError('fatura nao encontrada');
    return invoices.dto(await invoices.sync(row));
  });

  app.get('/v1/invoices', auth, async (request) => {
    const query = parse(z.object({ order_id: z.string().trim().min(1).max(64) }), request.query, 'consulta');
    const row = await invoices.findByOrder(request.storeClient!.id, request.storeKey!.mode, query.order_id);
    if (!row) throw new NotFoundError('fatura nao encontrada');
    return invoices.dto(await invoices.sync(row));
  });

  // ---- pagina publica do pagador

  app.get('/i/:id', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'fatura');
    const state = await invoices.checkoutState(id);
    return sendHtml(
      reply,
      paymentRequestCheckoutHtml(state, `/i/${id}`, `/i/${id}/checkout-state`),
    );
  });

  // Novo estado no formato do checkout de 3 colunas.
  app.get('/i/:id/checkout-state', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'fatura');
    return reply.header('cache-control', 'no-store').send(await invoices.checkoutState(id));
  });

  app.get('/i/:id/confirmado', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'fatura');
    const state = await invoices.checkoutState(id);
    if (state.status !== 'pago') {
      return reply.header('cache-control', 'no-store').redirect(`/i/${id}`);
    }
    if (safeHttpUrl(state.success_url)) {
      return reply.header('cache-control', 'no-store').redirect(state.success_url);
    }
    return sendHtml(reply, paymentRequestConfirmationHtml(state));
  });

  // Estado antigo, mantido para integrações e testes existentes.
  app.get('/i/:id/state', async (request, reply) => {
    const { id } = parse(idParams, request.params, 'fatura');
    return reply.header('cache-control', 'no-store').send(await invoices.publicState(id));
  });

  app.post('/i/:id/pix', { config: PUBLIC_POST }, async (request) => {
    const { id } = parse(idParams, request.params, 'fatura');
    const body = parse(
      z
        .object({
          payer_tax_number: z.string().trim().min(11).max(18).optional(),
          payer_name: z.string().trim().min(1).max(200).optional(),
          payer_email: z.string().trim().email().max(254).optional(),
          payer_phone: z.string().trim().max(32).optional(),
        })
        .strict(),
      request.body ?? {},
      'corpo',
    );
    return invoices.choosePix(id, body.payer_tax_number ?? null, {
      ...(body.payer_name ? { name: body.payer_name } : {}),
      ...(body.payer_email ? { email: body.payer_email } : {}),
      ...(body.payer_phone !== undefined ? { phone: body.payer_phone } : {}),
    });
  });

  app.post('/i/:id/bitcoin', { config: PUBLIC_POST }, async (request) => {
    const { id } = parse(idParams, request.params, 'fatura');
    return invoices.chooseBitcoin(id);
  });

  app.post('/i/:id/usdc', { config: PUBLIC_POST }, async (request) => {
    const { id } = parse(idParams, request.params, 'fatura');
    return invoices.chooseUsdc(id);
  });

  app.post('/i/:id/pix-direto', { config: PUBLIC_POST }, async (request) => {
    const { id } = parse(idParams, request.params, 'fatura');
    return invoices.choosePixDireto(id);
  });

  app.post('/i/:id/simulate', { config: PUBLIC_POST }, async (request) => {
    const { id } = parse(idParams, request.params, 'fatura');
    const row = await invoices.simulatePayment(id);
    return { status: row.status };
  });
}
