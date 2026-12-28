import { describe, expect, it } from 'vitest';
import { AuthoIssuerClient } from '../src/adapters/autho/client.js';

function client(answer: () => Response | Promise<Response>, seen: Array<{ url: string; body: string }> = []) {
  return new AuthoIssuerClient({
    url: 'https://auth.example.com/',
    tenant: 'motor',
    secret: 's'.repeat(64),
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), body: String(init?.body ?? '') });
      return answer();
    }) as typeof fetch,
  });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('situacao do e-mail do codigo', () => {
  it('devolve a frase quando ha novidade', async () => {
    const seen: Array<{ url: string; body: string }> = [];
    const autho = client(() => json({ requestId: 'r1', delivery: 'refused', reason: 'address', message: 'confira o e-mail' }), seen);
    expect(await autho.codeStatus({ requestId: 'r1', subject: 'user:x' })).toEqual({
      delivery: 'refused',
      message: 'confira o e-mail',
    });
    expect(seen[0]!.url).toBe('https://auth.example.com/issuer/codes/status');
    expect(JSON.parse(seen[0]!.body)).toEqual({ requestId: 'r1', subject: 'user:x' });
  });

  it('fica calada sem novidade, com erro ou com o authO fora do ar', async () => {
    const input = { requestId: 'r1', subject: 'user:x' };
    expect(await client(() => json({ delivery: 'accepted', message: 'x' })).codeStatus(input)).toBeNull();
    expect(await client(() => json({ delivery: 'unknown', message: 'x' })).codeStatus(input)).toBeNull();
    expect(await client(() => json({ error: { code: 'unauthorized' } }, 401)).codeStatus(input)).toBeNull();
    expect(await client(() => new Response('nao e json', { status: 200 })).codeStatus(input)).toBeNull();
    expect(
      await client(() => {
        throw new Error('rede');
      }).codeStatus(input),
    ).toBeNull();
  });
});
