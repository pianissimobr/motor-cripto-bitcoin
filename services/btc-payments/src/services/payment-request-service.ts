import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import type { AppConfig } from '../config.js';
import type { Repositories } from '../db/repositories.js';
import { buildBrCode, maskPixKey } from '../domain/brcode.js';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../domain/errors.js';
import type { PaymentRequest } from '../db/repositories.js';
import type { PixChargeStatus, SwapStatus } from '../domain/types.js';
import type { Logger } from '../logger.js';
import { normalizePayerTax, type PixChargeService } from './pix-charge-service.js';
import type { SwapService } from './swap-service.js';
import { blindIndex } from '../crypto/hmac.js';

export type PaymentRequestRail = 'pix' | 'bitcoin' | 'pix_direto';

export const PAYMENT_REQUEST_RAILS: readonly PaymentRequestRail[] = [
  'pix',
  'bitcoin',
  'pix_direto',
];

export type PaymentRequestServiceDeps = {
  repos: Repositories;
  config: AppConfig;
  logger: Logger;
  pixCharges?: PixChargeService;
  swap?: SwapService;
  now?: () => Date;
};

export type CreatePaymentRequestInput = {
  clientId: string;
  externalId: string;
  amountFiatCents: bigint;
  currency: 'BRL' | 'USD';
  rails?: PaymentRequestRail[];
  payerTaxNumber?: string | null;
  payerName?: string | null;
  payerEmail?: string | null;
  payerPhone?: string | null;
  description?: string | null;
  successUrl?: string | null;
  expiresInSeconds?: number;
  metadata?: Record<string, unknown> | null;
  /** Carteira da loja que recebe o USDC (sem ela, a padrao). */
  destinationAddress?: string | null;
};

export type PaymentRequestDto = {
  id: string;
  external_id: string;
  amount_cents: string;
  currency: 'BRL' | 'USD';
  description: string | null;
  success_url: string | null;
  status: PaymentRequest['status'];
  /** Trilho que o motor viu pago (`pix` ou `bitcoin`); `null` antes disso. */
  paid_rail: 'pix' | 'bitcoin' | null;
  payer_name: string | null;
  payer_email: string | null;
  payer_phone: string | null;
  /** `true` quando o CPF/CNPJ ja foi informado e a cobranca Pix ja existe. */
  payer_tax_number_set: boolean;
  expires_at: string | null;
  options: {
    pix: {
      charge_id: string;
      status: PixChargeStatus;
      qr_copypaste: string | null;
      qr_image_url: string | null;
      qr_svg: string | null;
      expires_at: string | null;
    } | null;
    bitcoin: {
      swap_id: string;
      status: SwapStatus;
      address: string | null;
      amount_btc: string;
      bip21: string | null;
      qr_svg: string | null;
      expires_at: string | null;
    } | null;
    pix_direto: {
      /**
       * Sempre `nao_observado`: o pagamento cai direto na conta do usuario e o
       * motor nao tem como ver. Quem confirma e o extrato do banco.
       */
      status: 'nao_observado';
      br_code: string;
      key_masked: string;
      key_type: string | null;
      amount: string;
      txid: string;
    } | null;
  };
  created_at: string;
  updated_at: string;
};

export type PaymentRequestCheckout = {
  id: string;
  status: PaymentRequest['status'];
  paid_rail: 'pix' | 'bitcoin' | null;
  amount_cents: string;
  currency: 'BRL' | 'USD';
  description: string | null;
  success_url: string | null;
  merchant_name: string;
  rails: string[];
  expires_at: string | null;
  /** Quando o Pix ja foi gerado (CPF informado no painel). */
  pix: {
    payment: {
      status: PixChargeStatus;
      qr_copypaste: string | null;
      qr_svg: string | null;
      expires_at: string | null;
    } | null;
    payer: {
      tax_number_set: boolean;
      name_set: boolean;
      email_set: boolean;
      phone_set: boolean;
      name: string | null;
      email: string | null;
      phone: string | null;
      tax_number_last4: string | null;
    };
  };
  bitcoin: {
    status: SwapStatus;
    address: string | null;
    amount_btc: string;
    bip21: string | null;
    qr_svg: string | null;
    expires_at: string | null;
  } | null;
  pix_direto: {
    br_code: string;
    qr_svg: string | null;
    amount: string;
  } | null;
};

/** Estados finais em que o trilho nao recebe mais pagamento. */
const PIX_DEAD: readonly PixChargeStatus[] = ['expirado', 'reembolsado', 'falhou'];
const SWAP_DEAD: readonly SwapStatus[] = ['expirado', 'reembolsado', 'falhou'];

/**
 * Estado do pedido a partir dos trilhos que o motor acompanha.
 *
 * - `pago` quando o Pix da LuniumPay foi pago (ou liquidado) ou o swap
 *   entregou o USDC; `paid_rail` diz qual.
 * - `expirado` quando todos os trilhos observaveis morreram **e** nao ha Pix
 *   direto: com Pix direto o pagador pode ter pago na chave do usuario, e o
 *   motor nao sabe; declarar `expirado` ai levaria a loja a cancelar um
 *   pedido pago. O pedido fica `pendente` e a conferencia e no extrato.
 *
 * Estados gravados que nao sao `pendente` (`criando`, `cancelado`, `falha`)
 * passam como estao.
 */
export function deriveRequestStatus(input: {
  stored: PaymentRequest['status'];
  pix: PixChargeStatus | null;
  bitcoin: SwapStatus | null;
  hasPixDirect: boolean;
}): { status: PaymentRequest['status']; paidRail: 'pix' | 'bitcoin' | null } {
  if (input.stored !== 'pendente') return { status: input.stored, paidRail: null };
  if (input.pix === 'pago' || input.pix === 'liquidado') {
    return { status: 'pago', paidRail: 'pix' };
  }
  if (input.bitcoin === 'liquidado') return { status: 'pago', paidRail: 'bitcoin' };
  const observable = [input.pix, input.bitcoin].filter((value) => value !== null);
  const allDead =
    observable.length > 0 &&
    (input.pix === null || PIX_DEAD.includes(input.pix)) &&
    (input.bitcoin === null || SWAP_DEAD.includes(input.bitcoin));
  if (allDead && !input.hasPixDirect) return { status: 'expirado', paidRail: null };
  return { status: 'pendente', paidRail: null };
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

/**
 * Pedido de pagamento com mais de um trilho.
 *
 * O site manda o valor (e o CPF do pagador, quando o trilho e Pix) e o motor
 * devolve as opcoes prontas: o Pix da LuniumPay, o Bitcoin que vira dolar
 * digital e o Pix direto na chave do proprio usuario. O pagador escolhe o QR;
 * o motor acompanha os tres e sabe qual deles foi pago.
 *
 * O `external_id` do site e a chave de idempotencia: repetir a chamada com o
 * mesmo id devolve o mesmo pedido, sem abrir cobrancas novas.
 */
export class PaymentRequestService {
  constructor(private readonly deps: PaymentRequestServiceDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  async create(
    input: CreatePaymentRequestInput,
  ): Promise<{ dto: PaymentRequestDto; reused: boolean }> {
    if (input.amountFiatCents <= 0n) {
      throw new ValidationError('valor invalido');
    }

    const existing = await this.deps.repos.findPaymentRequestByClientAndExternalId(
      input.clientId,
      input.externalId,
    );
    if (existing) {
      return { dto: await this.toDto(existing), reused: true };
    }

    const pixKey = await this.deps.repos.findClientPixKeyByClientId(input.clientId);
    const rails = this.resolveRails(input.rails, pixKey !== null);
    if (rails.length === 0) {
      throw new ValidationError('nenhum trilho disponivel para este pedido');
    }

    const expiresAt = input.expiresInSeconds
      ? new Date(this.now().getTime() + input.expiresInSeconds * 1000)
      : null;
    const created = await this.deps.repos.createPaymentRequest({
      id: randomUUID(),
      clientId: input.clientId,
      externalId: input.externalId,
      amountFiatCents: input.amountFiatCents,
      currency: input.currency,
      description: input.description ?? null,
      successUrl: input.successUrl ?? null,
      destinationAddress: input.destinationAddress ?? null,
      rails,
      payerName: input.payerName ?? null,
      payerEmail: input.payerEmail ?? null,
      payerPhone: input.payerPhone ?? null,
      expiresAt,
      metadata: input.metadata ?? null,
    });

    try {
      const updated = await this.createOptions(created, input, pixKey);
      return { dto: await this.toDto(updated), reused: false };
    } catch (err) {
      // O pedido fica registrado: a retentativa com o mesmo `external_id` nao
      // abre uma segunda cobranca.
      await this.deps.repos.updatePaymentRequest({
        id: created.id,
        status: 'falha',
      });
      throw err;
    }
  }

  /**
   * Trilhos pedidos.
   *
   * O padrao e Pix + Bitcoin. O "Pix direto" entra quando o usuario tem uma
   * chave Pix configurada.
   */
  private resolveRails(
    requested: PaymentRequestRail[] | undefined,
    hasPixKey: boolean,
  ): PaymentRequestRail[] {
    if (requested && requested.length > 0) {
      for (const rail of requested) {
        if (!PAYMENT_REQUEST_RAILS.includes(rail)) {
          throw new ValidationError(`trilho desconhecido: ${rail}`);
        }
      }
      return requested.filter((rail) => rail !== 'pix_direto' || hasPixKey);
    }
    const rails: PaymentRequestRail[] = ['pix', 'bitcoin'];
    if (hasPixKey) rails.push('pix_direto');
    return rails;
  }

  /** Cria o que cada trilho precisa e guarda a ligacao no pedido. */
  private async createOptions(
    request: PaymentRequest,
    input: CreatePaymentRequestInput,
    pixKey: { pixKey: string; pixKeyType: string | null; merchantName: string | null; city: string | null } | null,
  ): Promise<PaymentRequest> {
    let pixChargeId: string | null = null;
    let swapOrderId: string | null = null;
    let pixDirect: PaymentRequest['pixDirect'] = null;

    if (request.rails.includes('pix') && !this.deps.pixCharges) {
      throw new ServiceUnavailableError('PIX indisponivel');
    }

    // O Pix so nasce agora quando o lojista ja informou o CPF. Sem CPF, o
    // checkout pede os dados ao pagador e cria a cobranca naquele momento:
    // quem contrata nem sempre e quem paga o Pix.
    if (request.rails.includes('pix') && input.payerTaxNumber) {
      if (!this.deps.pixCharges) {
        throw new ServiceUnavailableError('PIX indisponivel');
      }
      const charge = await this.deps.pixCharges.create({
        clientId: input.clientId,
        externalId: `${input.externalId}:pix`,
        amountBrlCents: input.amountFiatCents,
        payerTaxNumber: input.payerTaxNumber,
        ...(input.destinationAddress ? { destinationAddress: input.destinationAddress } : {}),
        ...(input.payerName ? { payerName: input.payerName } : {}),
        ...(input.payerEmail ? { payerEmail: input.payerEmail } : {}),
        ...(input.payerPhone ? { payerPhone: input.payerPhone } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
      pixChargeId = charge.dto.id;
    }

    if (request.rails.includes('bitcoin')) {
      if (!this.deps.swap) {
        throw new ServiceUnavailableError('swap indisponivel');
      }
      const swap = await this.deps.swap.create({
        clientId: input.clientId,
        externalId: `${input.externalId}:btc`,
        amountFiatCents: input.amountFiatCents,
        currency: input.currency,
        ...(input.destinationAddress ? { destinationAddress: input.destinationAddress } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
      swapOrderId = swap.dto.id;
    }

    if (request.rails.includes('pix_direto') && pixKey) {
      const txid = `PR${request.id.replace(/-/g, '').slice(0, 18).toUpperCase()}`;
      const reais = (input.amountFiatCents / 100n).toString();
      const cents = (input.amountFiatCents % 100n).toString().padStart(2, '0');
      const amount = `${reais}.${cents}`;
      const brCode = buildBrCode({
        key: pixKey.pixKey,
        ...(pixKey.merchantName ? { merchantName: pixKey.merchantName } : {}),
        ...(pixKey.city ? { city: pixKey.city } : {}),
        amount,
        txid,
      });
      pixDirect = {
        br_code: brCode,
        key_masked: maskPixKey(pixKey.pixKey),
        key_type: pixKey.pixKeyType,
        txid,
        amount,
      };
    }

    const updated = await this.deps.repos.updatePaymentRequest({
      id: request.id,
      status: 'pendente',
      pixChargeId,
      swapOrderId,
      pixDirect,
    });
    return updated ?? request;
  }

  /** Estado do pedido, com o estado de cada trilho. */
  async get(id: string, clientId?: string): Promise<PaymentRequestDto | null> {
    const request = clientId
      ? await this.deps.repos.findPaymentRequestByIdForClient(id, clientId)
      : await this.deps.repos.findPaymentRequestById(id);
    if (!request) return null;
    return this.toDto(request);
  }

  /** Marca o pedido como expirado quando a validade passou. */
  private async expireIfDue(request: PaymentRequest): Promise<PaymentRequest> {
    if (
      request.status !== 'pendente' ||
      !request.expiresAt ||
      request.expiresAt.getTime() > this.now().getTime()
    ) {
      return request;
    }
    const updated = await this.deps.repos.updatePaymentRequest({
      id: request.id,
      status: 'expirado',
    });
    return updated ?? request;
  }

  private assertPayable(request: PaymentRequest): void {
    if (request.status === 'expirado') {
      throw new ConflictError('este pagamento expirou');
    }
    if (request.status !== 'pendente') {
      throw new ConflictError('este pagamento nao aceita mais pagamento');
    }
    if (request.expiresAt && request.expiresAt.getTime() <= this.now().getTime()) {
      throw new ConflictError('este pagamento expirou');
    }
  }

  /**
   * Estado publico do checkout: valor, trilhos e o que ja esta pronto.
   *
   * O CPF nunca volta: so os 4 ultimos digitos, para o resumo fixo. Nome,
   * e-mail e telefone voltam porque o proprio pagador os informou e precisa
   * reve-los ao editar. O link e o token publico do pedido.
   */
  async publicCheckout(id: string): Promise<PaymentRequestCheckout> {
    let request = await this.deps.repos.findPaymentRequestById(id);
    if (!request) throw new NotFoundError('pedido de pagamento nao encontrado');
    request = await this.expireIfDue(request);
    const client = await this.deps.repos.findClientById(request.clientId);

    let pix: PaymentRequestCheckout['pix'] = {
      payment: null,
      payer: {
        tax_number_set: false,
        name_set: false,
        email_set: false,
        phone_set: false,
        name: request.payerName,
        email: request.payerEmail,
        phone: request.payerPhone,
        tax_number_last4: null,
      },
    };
    if (request.rails.includes('pix') && this.deps.pixCharges) {
      if (request.pixChargeId) {
        const charge = await this.deps.pixCharges
          .getPublicById(request.pixChargeId)
          .catch(() => null);
        if (charge) {
          pix.payment = {
            status: charge.status,
            qr_copypaste: charge.pix.qr_copypaste,
            qr_svg: charge.pix.qr_svg,
            expires_at: charge.expires_at,
          };
        }
        const local = await this.deps.repos.findPixChargeById(request.pixChargeId);
        if (local) {
          const name = local.payerName ?? request.payerName;
          const email = local.payerEmail ?? request.payerEmail;
          const phone = local.payerPhone ?? request.payerPhone;
          pix.payer = {
            tax_number_set: Boolean(local.payerTaxHash),
            name_set: Boolean(name),
            email_set: Boolean(email),
            phone_set: Boolean(phone),
            name,
            email,
            phone,
            tax_number_last4: local.payerTaxLast4,
          };
        }
      } else {
        pix.payer = {
          tax_number_set: false,
          name_set: Boolean(request.payerName),
          email_set: Boolean(request.payerEmail),
          phone_set: Boolean(request.payerPhone),
          name: request.payerName,
          email: request.payerEmail,
          phone: request.payerPhone,
          tax_number_last4: null,
        };
      }
    }

    let bitcoin: PaymentRequestCheckout['bitcoin'] = null;
    if (request.rails.includes('bitcoin') && this.deps.swap && request.swapOrderId) {
      const order = await this.deps.swap.get(request.swapOrderId, request.clientId);
      if (order) {
        bitcoin = {
          status: order.status,
          address: order.bitcoin.address,
          amount_btc: order.bitcoin.amount_btc,
          bip21: order.bitcoin.bip21,
          qr_svg: order.bitcoin.qr_svg,
          expires_at: order.bitcoin.expires_at,
        };
      }
    }

    let pixDireto: PaymentRequestCheckout['pix_direto'] = null;
    if (request.rails.includes('pix_direto') && request.pixDirect) {
      pixDireto = {
        br_code: request.pixDirect.br_code,
        qr_svg: await QRCode.toString(request.pixDirect.br_code, {
          type: 'svg',
          margin: 1,
          width: 240,
        }).catch(() => null),
        amount: request.pixDirect.amount,
      };
    }

    // O status gravado do pedido so muda quando o worker/derivacao roda; aqui
    // o checkout precisa enxergar o Pagamento do Pix/Bitcoin no mesmo instante.
    const derived = deriveRequestStatus({
      stored: request.status,
      pix: pix.payment?.status ?? null,
      bitcoin: bitcoin?.status ?? null,
      hasPixDirect: pixDireto !== null,
    });

    return {
      id: request.id,
      status: derived.status,
      paid_rail: derived.paidRail,
      amount_cents: request.amountFiatCents.toString(),
      currency: request.currency,
      description: request.description,
      success_url: request.successUrl,
      merchant_name: client?.name ?? '',
      rails: request.rails,
      expires_at: iso(request.expiresAt),
      pix,
      bitcoin,
      pix_direto: pixDireto,
    };
  }

  /**
   * Pagador escolheu Pix no checkout.
   *
   * Sem CPF previo (o caso do link criado no painel), a cobranca so e criada
   * aqui, com os dados de quem realmente paga. Quando o painel ja informou o
   * CPF, a cobranca existe e este metodo apenas completa nome/e-mail.
   */
  async choosePix(
    id: string,
    input: {
      payerTaxNumber?: string | null;
      payerName?: string | null;
      payerEmail?: string | null;
      payerPhone?: string | null;
    },
  ): Promise<PaymentRequestCheckout> {
    let request = await this.deps.repos.findPaymentRequestById(id);
    if (!request) throw new NotFoundError('pedido de pagamento nao encontrado');
    request = await this.expireIfDue(request);
    this.assertPayable(request);
    if (!request.rails.includes('pix')) {
      throw new ValidationError('Pix indisponivel neste pagamento');
    }
    if (!this.deps.pixCharges) throw new ServiceUnavailableError('PIX indisponivel');

    const existing = request.pixChargeId
      ? await this.deps.repos.findPixChargeById(request.pixChargeId)
      : null;
    const payerName = input.payerName?.trim() || existing?.payerName || request.payerName;
    const payerEmail = input.payerEmail?.trim() || existing?.payerEmail || request.payerEmail;
    const payerPhone = input.payerPhone !== undefined
      ? (input.payerPhone ?? '').trim() || null
      : (existing?.payerPhone ?? request.payerPhone);
    if (!payerName) throw new ValidationError('informe o nome de quem vai pagar');
    if (!payerEmail) throw new ValidationError('informe o e-mail de quem vai pagar');

    if (existing) {
      if (input.payerTaxNumber) {
        const tax = normalizePayerTax(input.payerTaxNumber);
        const hash = blindIndex(this.deps.config.crypto.payerTaxBlindKey, tax);
        if (existing.payerTaxHash && existing.payerTaxHash !== hash) {
          throw new ConflictError('este Pix ja foi gerado com outro CPF/CNPJ');
        }
      }
      await this.deps.pixCharges.updatePayerData(existing.id, {
        payerName,
        payerEmail,
        payerPhone,
      });
      await this.deps.repos.updatePaymentRequest({
        id: request.id,
        payerName,
        payerEmail,
        payerPhone,
      });
      return this.publicCheckout(request.id);
    }

    if (!input.payerTaxNumber) {
      throw new ValidationError('informe o CPF/CNPJ de quem vai pagar');
    }
    const created = await this.deps.pixCharges.create({
      clientId: request.clientId,
      externalId: `${request.externalId}:pix`,
      amountBrlCents: request.amountFiatCents,
      payerTaxNumber: input.payerTaxNumber,
      payerName,
      payerEmail,
      payerPhone,
      ...(request.destinationAddress
        ? { destinationAddress: request.destinationAddress }
        : {}),
      metadata: { payment_request_id: request.id },
    });
    await this.deps.repos.updatePaymentRequest({
      id: request.id,
      pixChargeId: created.dto.id,
      payerName,
      payerEmail,
      payerPhone,
    });
    return this.publicCheckout(request.id);
  }

  /** Pagador escolheu cripto: garante o pedido de swap e devolve o QR. */
  async chooseBitcoin(id: string): Promise<PaymentRequestCheckout> {
    let request = await this.deps.repos.findPaymentRequestById(id);
    if (!request) throw new NotFoundError('pedido de pagamento nao encontrado');
    request = await this.expireIfDue(request);
    this.assertPayable(request);
    if (!request.rails.includes('bitcoin')) {
      throw new ValidationError('Bitcoin indisponivel neste pagamento');
    }
    if (!this.deps.swap) throw new ServiceUnavailableError('swap indisponivel');
    if (!request.swapOrderId) {
      const created = await this.deps.swap.create({
        clientId: request.clientId,
        externalId: `${request.externalId}:btc`,
        amountFiatCents: request.amountFiatCents,
        currency: request.currency,
        ...(request.description ? { description: request.description } : {}),
        metadata: { payment_request_id: request.id },
      });
      await this.deps.repos.updatePaymentRequest({
        id: request.id,
        swapOrderId: created.dto.id,
      });
    }
    return this.publicCheckout(request.id);
  }

  private async toDto(request: PaymentRequest): Promise<PaymentRequestDto> {
    let pix: PaymentRequestDto['options']['pix'] = null;
    let payerName = request.payerName;
    let payerEmail = request.payerEmail;
    let payerPhone = request.payerPhone;
    if (request.pixChargeId && this.deps.pixCharges) {
      const charge = await this.deps.pixCharges.getById(
        request.clientId,
        request.pixChargeId,
      );
      payerName = charge.payer_name ?? payerName;
      payerEmail = charge.payer_email ?? payerEmail;
      payerPhone = charge.payer_phone ?? payerPhone;
      pix = {
        charge_id: charge.id,
        status: charge.status,
        qr_copypaste: charge.pix?.qr_copypaste ?? null,
        qr_image_url: charge.pix?.qr_image_url ?? null,
        qr_svg: charge.pix?.qr_svg ?? null,
        expires_at: charge.pix?.expires_at ?? null,
      };
    }

    let bitcoin: PaymentRequestDto['options']['bitcoin'] = null;
    if (request.swapOrderId && this.deps.swap) {
      const swap = await this.deps.swap.get(request.swapOrderId, request.clientId);
      if (swap) {
        bitcoin = {
          swap_id: swap.id,
          status: swap.status,
          address: swap.bitcoin.address,
          amount_btc: swap.bitcoin.amount_btc,
          bip21: swap.bitcoin.bip21,
          qr_svg: swap.bitcoin.qr_svg,
          expires_at: swap.bitcoin.expires_at,
        };
      }
    }

    let pixDirect: PaymentRequestDto['options']['pix_direto'] = null;
    if (request.pixDirect) {
      pixDirect = {
        status: 'nao_observado',
        br_code: request.pixDirect.br_code,
        key_masked: request.pixDirect.key_masked,
        key_type: request.pixDirect.key_type,
        amount: request.pixDirect.amount,
        txid: request.pixDirect.txid,
      };
    }

    const derived = deriveRequestStatus({
      stored: request.status,
      pix: pix?.status ?? null,
      bitcoin: bitcoin?.status ?? null,
      hasPixDirect: pixDirect !== null,
    });
    return {
      id: request.id,
      external_id: request.externalId,
      amount_cents: request.amountFiatCents.toString(),
      currency: request.currency,
      description: request.description,
      success_url: request.successUrl,
      status: derived.status,
      paid_rail: derived.paidRail,
      payer_name: payerName,
      payer_email: payerEmail,
      payer_phone: payerPhone,
      payer_tax_number_set: request.pixChargeId !== null,
      expires_at: iso(request.expiresAt),
      options: { pix, bitcoin, pix_direto: pixDirect },
      created_at: request.createdAt.toISOString(),
      updated_at: request.updatedAt.toISOString(),
    };
  }
}
