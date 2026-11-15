import { createPublicKey, verify as cryptoVerify, constants as cryptoConstants, type JsonWebKey } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * QR Pix dinamico: busca e confere o payload da cobranca.
 *
 * O QR dinamico nao traz a chave nem (quase sempre) o valor: traz a URL da
 * cobranca (tag 26, subtag 25). O PSP do recebedor publica nessa URL um JWS
 * assinado com o valor, a chave, o `txid` e o status. Quem paga precisa
 * desse valor para mostrar, cotar e aplicar limites.
 *
 * A URL vem de um QR, ou seja, de **dado hostil**. Por isso:
 *
 *  - so HTTPS, sem redirecionamento, com timeout e limite de tamanho;
 *  - o host nao pode ser IP literal nem resolver para rede privada (SSRF);
 *  - a assinatura do JWS e conferida com a chave publicada no `jku`, que
 *    precisa estar no mesmo dominio da cobranca (regra do BACEN);
 *  - so cobranca `ATIVA` e dentro da validade passa.
 *
 * Referencia: Manual de Padroes para Iniciacao do Pix (BACEN), secao do
 * payload JSON assinado (`/cob` e `/cobv`).
 */

export class DynamicPixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DynamicPixError';
  }
}

export type DynamicPixCharge = {
  /** Valor a pagar, em centavos. */
  amountBrlCents: bigint;
  /** Chave Pix do recebedor (do payload assinado). */
  key: string | null;
  txid: string | null;
  /** Nome do recebedor, quando o PSP publica. */
  receiverName: string | null;
  /** Fim da validade, quando o payload informa. */
  expiresAt: Date | null;
};

export type DynamicPixResolver = {
  resolve(locationUrl: string): Promise<DynamicPixCharge>;
};

type FetchResponse = { ok: boolean; status: number; text(): Promise<string> };
export type FetchLike = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string>; redirect: 'error' },
) => Promise<FetchResponse>;

/** Algoritmos aceitos no JWS (RFC 7518, so assimetricos). */
const ALGORITHMS: Record<string, { hash: string; kind: 'rsa' | 'pss' | 'ec' }> = {
  RS256: { hash: 'sha256', kind: 'rsa' },
  RS384: { hash: 'sha384', kind: 'rsa' },
  RS512: { hash: 'sha512', kind: 'rsa' },
  PS256: { hash: 'sha256', kind: 'pss' },
  PS384: { hash: 'sha384', kind: 'pss' },
  PS512: { hash: 'sha512', kind: 'pss' },
  ES256: { hash: 'sha256', kind: 'ec' },
  ES384: { hash: 'sha384', kind: 'ec' },
  ES512: { hash: 'sha512', kind: 'ec' },
};

const MAX_BYTES = 64 * 1024;

const b64urlDecode = (part: string): Buffer => {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new DynamicPixError('JWS malformado');
  return Buffer.from(part, 'base64url');
};

const parseJson = (buf: Buffer): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(buf.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // cai no erro abaixo
  }
  throw new DynamicPixError('JWS com JSON invalido');
};

/** IPv4/IPv6 de rede privada, loopback, link-local, CGNAT ou reservada. */
export const isPrivateAddress = (address: string): boolean => {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice(7));
  return lower === '::' || lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80');
};

/** Mesmo dominio: iguais, ou um e subdominio do outro. */
const sameDomain = (a: string, b: string): boolean => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/** "10.00" -> 1000n. So decimal positivo com ate duas casas. */
const toCents = (value: unknown): bigint => {
  if (typeof value !== 'string' || !/^\d{1,13}(\.\d{1,2})?$/.test(value.trim())) {
    throw new DynamicPixError('cobranca sem valor valido');
  }
  const [whole = '0', fraction = ''] = value.trim().split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents <= 0n) throw new DynamicPixError('cobranca sem valor valido');
  return cents;
};

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * Le o payload ja conferido. Exportado para os testes.
 *
 * `/cob` (imediata): `calendario.criacao` + `calendario.expiracao` (segundos).
 * `/cobv` (com vencimento): `calendario.dataDeVencimento` +
 * `validadeAposVencimento` (dias); o valor a pagar e `valor.final`.
 */
export const readChargePayload = (payload: Record<string, unknown>, now: Date): DynamicPixCharge => {
  const status = str(payload.status);
  if (status !== 'ATIVA') {
    throw new DynamicPixError(status ? `cobranca ${status.toLowerCase()}: nao pode ser paga` : 'cobranca sem status');
  }
  const valor = obj(payload.valor);
  const calendario = obj(payload.calendario);
  const amountBrlCents = toCents(valor.final ?? valor.original);

  let expiresAt: Date | null = null;
  const criacao = str(calendario.criacao);
  const expiracao = calendario.expiracao;
  const vencimento = str(calendario.dataDeVencimento);
  if (vencimento && /^\d{4}-\d{2}-\d{2}$/.test(vencimento)) {
    const dias = typeof calendario.validadeAposVencimento === 'number' ? calendario.validadeAposVencimento : 30;
    // Vale ate o fim do ultimo dia (horario de Brasilia, UTC-3).
    expiresAt = new Date(Date.parse(`${vencimento}T23:59:59-03:00`) + dias * 86_400_000);
  } else if (criacao && typeof expiracao === 'number' && Number.isFinite(Date.parse(criacao))) {
    expiresAt = new Date(Date.parse(criacao) + expiracao * 1000);
  }
  if (expiresAt && expiresAt.getTime() <= now.getTime()) {
    throw new DynamicPixError('cobranca vencida');
  }

  const recebedor = obj(payload.recebedor);
  return {
    amountBrlCents,
    key: str(payload.chave),
    txid: str(payload.txid),
    receiverName: str(recebedor.nome) ?? str(recebedor.nomeFantasia),
    expiresAt,
  };
};

/** Confere a assinatura de um JWS compacto com a JWK dada. */
export const verifyJwsSignature = (jws: string, jwk: JsonWebKey, alg: string): boolean => {
  const spec = ALGORITHMS[alg];
  if (!spec) return false;
  const [h = '', p = '', s = ''] = jws.split('.');
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const data = Buffer.from(`${h}.${p}`);
  const signature = b64urlDecode(s);
  if (spec.kind === 'ec') {
    return cryptoVerify(spec.hash, data, { key, dsaEncoding: 'ieee-p1363' }, signature);
  }
  if (spec.kind === 'pss') {
    return cryptoVerify(
      spec.hash,
      data,
      { key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST },
      signature,
    );
  }
  return cryptoVerify(spec.hash, data, key, signature);
};

export class HttpDynamicPixResolver implements DynamicPixResolver {
  private readonly fetchImpl: FetchLike;
  private readonly resolveHost: (host: string) => Promise<string[]>;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(
    options: {
      fetch?: FetchLike;
      /** DNS do host (injetavel nos testes). */
      resolveHost?: (host: string) => Promise<string[]>;
      timeoutMs?: number;
      now?: () => Date;
    } = {},
  ) {
    this.fetchImpl = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.resolveHost =
      options.resolveHost ?? (async host => (await dnsLookup(host, { all: true })).map(entry => entry.address));
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.now = options.now ?? (() => new Date());
  }

  /** URL da cobranca (sem esquema, como vem no QR) -> URL segura para buscar. */
  async safeUrl(raw: string): Promise<URL> {
    const text = raw.trim();
    if (!text || /\s/.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
      throw new DynamicPixError('URL da cobranca invalida');
    }
    let url: URL;
    try {
      url = new URL(`https://${text}`);
    } catch {
      throw new DynamicPixError('URL da cobranca invalida');
    }
    return this.assertPublicHttps(url);
  }

  private async assertPublicHttps(url: URL): Promise<URL> {
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) {
      throw new DynamicPixError('URL da cobranca invalida');
    }
    if (isIP(host.replace(/^\[|\]$/g, '')) !== 0 || !host.includes('.') || /(^|\.)(localhost|local|internal)$/.test(host)) {
      throw new DynamicPixError('URL da cobranca invalida');
    }
    let addresses: string[];
    try {
      addresses = await this.resolveHost(host);
    } catch {
      throw new DynamicPixError('dominio da cobranca nao encontrado');
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      throw new DynamicPixError('URL da cobranca invalida');
    }
    return url;
  }

  private async get(url: URL, accept: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url.toString(), {
        signal: controller.signal,
        headers: { accept },
        redirect: 'error',
      });
      if (!res.ok) throw new DynamicPixError(`PSP do recebedor respondeu ${res.status}`);
      const body = await res.text();
      if (body.length > MAX_BYTES) throw new DynamicPixError('resposta da cobranca grande demais');
      return body.trim();
    } catch (err) {
      if (err instanceof DynamicPixError) throw err;
      throw new DynamicPixError('nao foi possivel consultar a cobranca no PSP do recebedor');
    } finally {
      clearTimeout(timer);
    }
  }

  async resolve(locationUrl: string): Promise<DynamicPixCharge> {
    const location = await this.safeUrl(locationUrl);
    const jws = await this.get(location, 'application/jose');
    const parts = jws.split('.');
    if (parts.length !== 3) throw new DynamicPixError('a cobranca nao veio assinada (JWS)');

    const header = parseJson(b64urlDecode(parts[0] ?? ''));
    const alg = str(header.alg);
    const kid = str(header.kid);
    const jku = str(header.jku);
    if (!alg || !ALGORITHMS[alg] || !kid || !jku) {
      throw new DynamicPixError('assinatura da cobranca incompleta');
    }

    // A chave publica precisa estar no dominio do proprio PSP da cobranca:
    // senao qualquer um assinaria um payload com a chave dele.
    let jkuUrl: URL;
    try {
      jkuUrl = new URL(/^https:\/\//i.test(jku) ? jku : `https://${jku}`);
    } catch {
      throw new DynamicPixError('assinatura da cobranca incompleta');
    }
    if (!sameDomain(jkuUrl.hostname.toLowerCase(), location.hostname.toLowerCase())) {
      throw new DynamicPixError('chave da assinatura fora do dominio da cobranca');
    }
    await this.assertPublicHttps(jkuUrl);

    const jwks = parseJson(Buffer.from(await this.get(jkuUrl, 'application/json')));
    const keys = Array.isArray(jwks.keys) ? (jwks.keys as JsonWebKey[]) : [];
    const jwk = keys.find(entry => entry && (entry as { kid?: unknown }).kid === kid);
    if (!jwk) throw new DynamicPixError('chave da assinatura nao encontrada');

    let valid = false;
    try {
      valid = verifyJwsSignature(jws, jwk, alg);
    } catch {
      valid = false;
    }
    if (!valid) throw new DynamicPixError('assinatura da cobranca invalida');

    return readChargePayload(parseJson(b64urlDecode(parts[1] ?? '')), this.now());
  }
}
