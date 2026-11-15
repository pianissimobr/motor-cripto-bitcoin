import { generateKeyPairSync, sign, constants, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  HttpDynamicPixResolver,
  isPrivateAddress,
  readChargePayload,
  type FetchLike,
} from '../src/adapters/pix-location/resolver.js';

const NOW = new Date('2026-11-15T12:00:00Z');
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

type Pair = { privateKey: KeyObject; publicKey: KeyObject };
const ec: Pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const rsa: Pair = generateKeyPairSync('rsa', { modulusLength: 2048 });

const payload = (over: Record<string, unknown> = {}) => ({
  revisao: 0,
  calendario: { criacao: '2026-11-15T11:55:00Z', apresentacao: '2026-11-15T11:59:00Z', expiracao: 3600 },
  txid: 'abc123txid',
  valor: { original: '25.90' },
  chave: 'loja@exemplo.com.br',
  status: 'ATIVA',
  ...over,
});

const signJws = (body: unknown, alg: 'ES256' | 'PS256', key: KeyObject, header: Record<string, unknown> = {}) => {
  const h = b64({ alg, kid: 'k1', jku: 'https://pix.psp.com.br/jwks', ...header });
  const p = b64(body);
  const data = Buffer.from(`${h}.${p}`);
  const sig =
    alg === 'ES256'
      ? sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' })
      : sign('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
  return `${h}.${p}.${sig.toString('base64url')}`;
};

const jwks = (pub: KeyObject) => JSON.stringify({ keys: [{ ...pub.export({ format: 'jwk' }), kid: 'k1' }] });

const fakeFetch = (routes: Record<string, string>, seen: string[] = []): FetchLike => async url => {
  seen.push(url);
  const body = routes[url];
  return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? '' };
};

const build = (routes: Record<string, string>, addresses = ['200.1.2.3'], seen: string[] = []) =>
  new HttpDynamicPixResolver({ fetch: fakeFetch(routes, seen), resolveHost: async () => addresses, now: () => NOW });

const LOCATION = 'pix.psp.com.br/qr/v2/9d36b84f';

describe('QR Pix dinamico (payload assinado)', () => {
  it('ES256: confere a assinatura e devolve valor, chave e txid', async () => {
    const resolver = build({
      [`https://${LOCATION}`]: signJws(payload(), 'ES256', ec.privateKey),
      'https://pix.psp.com.br/jwks': jwks(ec.publicKey),
    });
    await expect(resolver.resolve(LOCATION)).resolves.toMatchObject({
      amountBrlCents: 2590n,
      key: 'loja@exemplo.com.br',
      txid: 'abc123txid',
    });
  });

  it('PS256 tambem passa', async () => {
    const resolver = build({
      [`https://${LOCATION}`]: signJws(payload(), 'PS256', rsa.privateKey),
      'https://pix.psp.com.br/jwks': jwks(rsa.publicKey),
    });
    await expect(resolver.resolve(LOCATION)).resolves.toMatchObject({ amountBrlCents: 2590n });
  });

  it('payload adulterado (valor trocado) e recusado', async () => {
    const jws = signJws(payload(), 'ES256', ec.privateKey);
    const [h, , s] = jws.split('.');
    const forged = `${h}.${b64(payload({ valor: { original: '0.01' } }))}.${s}`;
    const resolver = build({ [`https://${LOCATION}`]: forged, 'https://pix.psp.com.br/jwks': jwks(ec.publicKey) });
    await expect(resolver.resolve(LOCATION)).rejects.toThrow(/assinatura da cobranca invalida/);
  });

  it('assinado com outra chave e recusado', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const resolver = build({
      [`https://${LOCATION}`]: signJws(payload(), 'ES256', other.privateKey),
      'https://pix.psp.com.br/jwks': jwks(ec.publicKey),
    });
    await expect(resolver.resolve(LOCATION)).rejects.toThrow(/assinatura da cobranca invalida/);
  });

  it('jku fora do dominio da cobranca e recusado (sem buscar a chave)', async () => {
    const seen: string[] = [];
    const resolver = build(
      {
        [`https://${LOCATION}`]: signJws(payload(), 'ES256', ec.privateKey, { jku: 'https://atacante.com/jwks' }),
        'https://atacante.com/jwks': jwks(ec.publicKey),
      },
      undefined,
      seen,
    );
    await expect(resolver.resolve(LOCATION)).rejects.toThrow(/fora do dominio/);
    expect(seen).not.toContain('https://atacante.com/jwks');
  });

  it('alg "none" ou simetrico e recusado', async () => {
    const h = b64({ alg: 'HS256', kid: 'k1', jku: 'https://pix.psp.com.br/jwks' });
    const resolver = build({ [`https://${LOCATION}`]: `${h}.${b64(payload())}.abc` });
    await expect(resolver.resolve(LOCATION)).rejects.toThrow(/assinatura da cobranca incompleta/);
  });

  it('SSRF: IP literal, localhost, esquema e DNS privado sao recusados', async () => {
    const resolver = build({});
    await expect(resolver.resolve('127.0.0.1/qr')).rejects.toThrow(/URL da cobranca invalida/);
    await expect(resolver.resolve('localhost/qr')).rejects.toThrow(/URL da cobranca invalida/);
    await expect(resolver.resolve('http://pix.psp.com.br/qr')).rejects.toThrow(/URL da cobranca invalida/);
    await expect(resolver.resolve('pix.psp.com.br:8080/qr')).rejects.toThrow(/URL da cobranca invalida/);
    const internal = build({}, ['10.0.0.5']);
    await expect(internal.resolve(LOCATION)).rejects.toThrow(/URL da cobranca invalida/);
  });

  it('PSP fora do ar vira erro claro', async () => {
    await expect(build({}).resolve(LOCATION)).rejects.toThrow(/respondeu 404/);
  });
});

describe('payload da cobranca', () => {
  it('cobranca concluida ou vencida nao pode ser paga', () => {
    expect(() => readChargePayload(payload({ status: 'CONCLUIDA' }), NOW)).toThrow(/concluida/);
    expect(() =>
      readChargePayload(payload({ calendario: { criacao: '2026-11-15T10:00:00Z', expiracao: 600 } }), NOW),
    ).toThrow(/vencida/);
  });

  it('cobv: paga o valor final e vale ate a validade apos o vencimento', () => {
    const cobv = payload({
      calendario: { criacao: '2026-11-01T10:00:00Z', dataDeVencimento: '2026-11-10', validadeAposVencimento: 10 },
      valor: { original: '100.00', final: '102.35' },
    });
    expect(readChargePayload(cobv, NOW).amountBrlCents).toBe(10235n);
    expect(() => readChargePayload(cobv, new Date('2026-11-21T12:00:00Z'))).toThrow(/vencida/);
  });

  it('valor invalido e recusado', () => {
    expect(() => readChargePayload(payload({ valor: { original: '-1' } }), NOW)).toThrow(/valor valido/);
    expect(() => readChargePayload(payload({ valor: { original: '0.00' } }), NOW)).toThrow(/valor valido/);
  });

  it('enderecos privados', () => {
    for (const ip of ['10.1.1.1', '127.0.0.1', '192.168.0.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    expect(isPrivateAddress('200.1.2.3')).toBe(false);
  });
});
