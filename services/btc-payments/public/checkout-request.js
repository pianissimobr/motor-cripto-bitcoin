// Checkout publico do pedido de pagamento (/pay/request/:id).
// Arquivo proprio: o CSP bloqueia script inline.
(function () {
  var root = document.getElementById('checkout');
  var app = document.getElementById('app');
  if (!root || !app) return;
  var id = root.dataset.id;
  var base = '/pay/request/' + encodeURIComponent(id);
  var state = null;
  var tab = null;
  var busy = false;
  var error = null;

  var STATUS = {
    criando: 'Preparando',
    pendente: 'Aguardando pagamento',
    pago: 'Pago',
    parcial: 'Pagamento parcial',
    expirado: 'Expirado',
    cancelado: 'Cancelado',
    falha: 'Falha ao criar',
  };
  var PIX_STATUS = {
    criando: 'Preparando',
    pendente: 'Aguardando pagamento',
    pago: 'Pago',
    liquidado: 'Pago',
    expirado: 'Expirado',
    reembolsado: 'Reembolsado',
    falhou: 'Falhou',
    incerto: 'Em análise',
    manual: 'Em análise',
  };
  var BTC_STATUS = {
    aguardando_deposito: 'Aguardando depósito',
    depositado: 'Recebido, convertendo',
    trocado: 'Convertendo',
    liquidado: 'Pago',
    expirado: 'Expirado',
    reembolsado: 'Reembolsado',
    falhou: 'Falhou',
    incerto: 'Em análise',
    manual: 'Em análise',
  };

  function el(tag, attrs) {
    var node = document.createElement(tag);
    var rest = Array.prototype.slice.call(arguments, 2);
    for (var key in attrs || {}) {
      if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
      var value = attrs[key];
      if (key === 'onclick' || key === 'onsubmit') node[key] = value;
      else if (value !== undefined && value !== null && value !== false) {
        node.setAttribute(key, value === true ? '' : value);
      }
    }
    rest.forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    });
    return node;
  }

  function svgImg(svg, alt) {
    return el('img', {
      class: 'qr',
      alt: alt,
      src: 'data:image/svg+xml;utf8,' + encodeURIComponent(svg),
    });
  }

  function copyRow(value, label) {
    var button = el('button', { type: 'button' }, label || 'Copiar');
    button.onclick = function () {
      navigator.clipboard.writeText(value).then(function () {
        button.textContent = 'Copiado';
        setTimeout(function () { button.textContent = label || 'Copiar'; }, 1500);
      });
    };
    return el('div', { class: 'copy' }, el('code', {}, value), button);
  }

  async function call(path, body) {
    var res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    var data = await res.json().catch(function () { return null; });
    if (!res.ok) {
      throw new Error((data && data.error && data.error.message) || 'Erro ' + res.status);
    }
    return data;
  }

  function remaining() {
    if (!state || !state.expires_at) return null;
    var ms = new Date(state.expires_at).getTime() - Date.now();
    if (ms <= 0) return null;
    var m = Math.floor(ms / 60000);
    var s = Math.floor((ms % 60000) / 1000);
    return m + ':' + String(s).padStart(2, '0');
  }

  function hasPix() {
    return state.rails.indexOf('pix') !== -1;
  }

  function hasPixDirect() {
    return state.rails.indexOf('pix_direto') !== -1 && Boolean(state.pix_direto);
  }

  function hasBitcoin() {
    return state.rails.indexOf('bitcoin') !== -1;
  }

  function defaultTab() {
    if (hasPix() || hasPixDirect()) return 'pix';
    if (hasBitcoin()) return 'bitcoin';
    return null;
  }

  function render() {
    app.replaceChildren();
    if (!state) return;
    if (error) app.append(el('div', { class: 'error', role: 'alert' }, error));

    if (state.status === 'pago') {
      app.append(
        el('div', { class: 'state' },
          el('div', { class: 'big ok' }, 'Pagamento confirmado'),
          el('div', { class: 'muted' }, 'Obrigado! Você já pode fechar esta página.'),
        ),
      );
      return;
    }
    if (state.status !== 'pendente') {
      app.append(
        el('div', { class: 'state' },
          el('div', { class: 'big bad' }, STATUS[state.status] || 'Pagamento indisponível'),
          el('div', { class: 'muted' }, 'Volte à loja e gere um novo pagamento.'),
        ),
      );
      return;
    }

    var left = remaining();
    if (left) app.append(el('div', { class: 'timer', id: 'timer' }, 'Expira em ' + left));

    var pix = hasPix();
    var pixDirect = !pix && hasPixDirect();
    var bitcoin = hasBitcoin();
    if (!tab || (tab === 'pix' && !pix && !pixDirect) || (tab === 'bitcoin' && !bitcoin)) {
      tab = defaultTab();
    }
    if (!tab) {
      app.append(el('p', { class: 'muted' }, 'Nenhum meio de pagamento disponível para este pedido.'));
      return;
    }

    var choices = el('div', { class: 'choices', role: 'tablist' });
    if (pix || pixDirect) {
      var pixButton = el('button', {
        type: 'button',
        class: tab === 'pix' ? 'choice active' : 'choice',
        role: 'tab',
        'aria-selected': tab === 'pix' ? 'true' : 'false',
      }, el('strong', {}, 'Pix'), el('span', {}, 'Pague pelo app do banco'));
      pixButton.onclick = function () { tab = 'pix'; error = null; render(); };
      choices.append(pixButton);
    }
    if (bitcoin) {
      var btcButton = el('button', {
        type: 'button',
        class: tab === 'bitcoin' ? 'choice active' : 'choice',
        role: 'tab',
        'aria-selected': tab === 'bitcoin' ? 'true' : 'false',
      }, el('strong', {}, 'Cripto'), el('span', {}, 'Bitcoin, sem cadastro'));
      btcButton.onclick = function () { tab = 'bitcoin'; error = null; render(); };
      choices.append(btcButton);
    }
    app.append(choices);

    if (tab === 'pix') {
      if (pix) renderPix();
      else renderPixDirect();
    } else {
      renderBitcoin();
    }
  }

  function renderPix() {
    var payment = state.pix.payment;
    var payer = state.pix.payer;
    var needsName = !payer.name_set;
    var needsEmail = !payer.email_set;
    var needsTax = !payment;
    var needsForm = needsName || needsEmail || needsTax;

    if (needsForm) {
      var name = needsName
        ? el('input', { id: 'payer-name', autocomplete: 'name', placeholder: 'Nome completo', required: true, maxlength: 200 })
        : null;
      var email = needsEmail
        ? el('input', { id: 'payer-email', type: 'email', autocomplete: 'email', placeholder: 'voce@email.com', required: true, maxlength: 254 })
        : null;
      var tax = needsTax
        ? el('input', { id: 'tax', inputmode: 'numeric', autocomplete: 'off', placeholder: '000.000.000-00', required: true, maxlength: 18 })
        : null;
      var form = el('form', {});
      if (name) {
        form.append(el('label', { for: 'payer-name' }, 'Nome de quem vai pagar'), name);
      }
      if (email) {
        form.append(el('label', { for: 'payer-email' }, 'E-mail'), email);
      }
      if (tax) {
        form.append(el('label', { for: 'tax' }, 'CPF ou CNPJ de quem vai pagar'), tax);
      }
      if (!tax && payer.tax_number_set) {
        form.append(el('div', { class: 'payer-locked' }, 'CPF/CNPJ já informado pela loja.'));
      }
      var submit = el('button', { class: 'btn', disabled: busy }, busy ? 'Gerando…' : 'Gerar QR Pix');
      form.append(submit);
      form.onsubmit = function (event) {
        event.preventDefault();
        var body = {};
        if (name) body.payer_name = name.value;
        if (email) body.payer_email = email.value;
        if (tax) body.payer_tax_number = tax.value;
        choose('/pix', body);
      };
      app.append(form, el('p', { class: 'hint' }, 'O CPF é exigido pelo Pix para identificar o pagador.'));
      return;
    }

    if (!payment) {
      app.append(el('p', { class: 'muted' }, 'O QR Pix ainda não está disponível.'));
      return;
    }
    if (payment.qr_svg) app.append(svgImg(payment.qr_svg, 'QR Code Pix'));
    if (payment.qr_copypaste) {
      app.append(copyRow(payment.qr_copypaste, 'Copiar Pix'));
      app.append(el('p', { class: 'hint' }, 'Abra o app do seu banco, escolha Pix e leia o QR ou cole o código.'));
    }
    app.append(el('p', { class: 'hint strong' }, PIX_STATUS[payment.status] || payment.status));
  }

  function renderPixDirect() {
    var direct = state.pix_direto;
    if (!direct) return;
    if (direct.qr_svg) app.append(svgImg(direct.qr_svg, 'QR Code Pix'));
    app.append(copyRow(direct.br_code, 'Copiar Pix'));
    app.append(
      el('p', { class: 'hint' },
        'Pix direto na chave da loja. A confirmação não é automática: guarde o comprovante.'),
    );
  }

  function renderBitcoin() {
    if (!state.bitcoin) {
      var generate = el('button', { class: 'btn', disabled: busy }, busy ? 'Gerando…' : 'Gerar QR Bitcoin');
      generate.onclick = function () { choose('/bitcoin', {}); };
      app.append(
        el('p', { class: 'muted' }, 'O QR Bitcoin ainda não está disponível.'),
        generate,
      );
      return;
    }
    var btc = state.bitcoin;
    if (btc.qr_svg) app.append(svgImg(btc.qr_svg, 'QR Code Bitcoin'));
    app.append(
      el('p', { class: 'hint strong' },
        'Envie exatamente ' + btc.amount_btc + ' BTC'),
    );
    if (btc.address) app.append(copyRow(btc.address, 'Copiar endereço'));
    if (btc.bip21) app.append(copyRow(btc.bip21, 'Copiar link'));
    app.append(
      el('p', { class: 'hint' },
        'Não precisa de cadastro. A confirmação pode levar de 10 a 30 minutos.'),
    );
    app.append(el('p', { class: 'hint strong' }, BTC_STATUS[btc.status] || btc.status));
  }

  async function choose(path, body) {
    busy = true;
    error = null;
    render();
    try {
      state = await call(path, body);
    } catch (err) {
      error = err.message.charAt(0).toUpperCase() + err.message.slice(1);
    } finally {
      busy = false;
      render();
    }
  }

  async function refresh() {
    try {
      var next = await call('/state');
      var changed = JSON.stringify(next) !== JSON.stringify(state);
      state = next;
      if (changed) render();
    } catch (err) {
      if (!state) {
        error = err.message;
        render();
      }
    }
  }

  refresh();
  setInterval(function () {
    if (state && state.status === 'pendente') refresh();
  }, 5000);
  setInterval(function () {
    var timer = document.getElementById('timer');
    if (!timer || !state) return;
    var left = remaining();
    if (left) timer.textContent = 'Expira em ' + left;
    else refresh();
  }, 1000);
})();
