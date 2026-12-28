import { useEffect, useState } from 'react';
import { api } from './api';

type Delivery = { delivery?: 'delivered' | 'delayed' | 'refused'; message?: string };

const WAITS = [6000, 15000, 30000, 60000];

/**
 * O que houve com o e-mail do codigo (entregue, atrasado, recusado): pergunta
 * algumas vezes a API e devolve a frase para a tela. Sem novidade, devolve null.
 */
export function useDeliveryNotice(email: string, requestId: string | null | undefined): string | null {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    setMessage(null);
    if (!requestId || !email) return;
    let stopped = false;
    let timer = 0;
    const check = (turn: number) => {
      timer = window.setTimeout(async () => {
        let final = false;
        try {
          const status = await api<Delivery>('/auth/code-status', {
            method: 'POST',
            body: { email, request_id: requestId },
          });
          if (stopped) return;
          if (status.message) setMessage(status.message);
          final = status.delivery === 'delivered' || status.delivery === 'refused';
        } catch {
          // So um aviso a mais: se a pergunta falhar, a tela fica sem ele.
        }
        if (!final && !stopped && turn + 1 < WAITS.length) check(turn + 1);
      }, WAITS[turn]);
    };
    check(0);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // O e-mail so muda junto com o pedido; a pergunta recomeca a cada codigo novo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestId]);
  return message;
}
