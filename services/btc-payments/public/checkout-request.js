// Checkout publico do pedido de pagamento (/pay/request/:id).
// Layout de 3 colunas, dados fixos apos gerar o QR e edicao posterior.
(function () {
  var page = document.getElementById('page');
  if (!page) return;

  var id = page.dataset.id;
  var base = page.dataset.base || '/pay/request/' + encodeURIComponent(id);
  var stateUrl = page.dataset.stateUrl || base + '/state';

  var methodsEl = document.getElementById('methods');
  var action = document.getElementById('action');
  var formError = document.getElementById('form-error');
  var hint = document.getElementById('hint');
  var nome = document.getElementById('nome');
  var email = document.getElementById('email');
  var telefone = document.getElementById('telefone');
  var cpf = document.getElementById('cpf');
  var cpfField = document.getElementById('cpf-field');
  var cpfLocked = document.getElementById('cpf-locked');

  var summaryMethod = document.getElementById('summary-method');
  var trustLabel = document.getElementById('trust-label');
  var statusPill = document.getElementById('pill-text');
  var lockedTitle = document.getElementById('locked-title');
  var lockedSub = document.getElementById('locked-sub');
  var lockedNote = document.getElementById('locked-note');
  var lockedIcon = document.getElementById('locked-icon');
  var lockName = document.getElementById('lock-name');
  var lockEmail = document.getElementById('lock-email');
  var lockPhone = document.getElementById('lock-phone');
  var lockCpf = document.getElementById('lock-cpf');
  var rowPhone = document.getElementById('row-phone');

  var emptyView = document.getElementById('empty-view');
  var emptyTitle = document.getElementById('empty-title');
  var emptyText = document.getElementById('empty-text');
  var pixView = document.getElementById('pix-view');
  var btcView = document.getElementById('btc-view');
  var pixDirectView = document.getElementById('pix-direct-view');
  var paidBox = document.getElementById('paid-box');

  var pixQr = document.getElementById('pix-qr');
  var pixCopyCode = document.getElementById('pix-copy-code');
  var pixCopyButton = document.getElementById('pix-copy-button');
  var timerWrap = document.getElementById('timer-wrap');
  var timerEl = document.getElementById('timer');

  var btcQr = document.getElementById('btc-qr');
  var btcAmount = document.getElementById('btc-amount');
  var btcCopyCode = document.getElementById('btc-copy-code');
  var btcCopyButton = document.getElementById('btc-copy-button');

  var pixDirectQr = document.getElementById('pix-direct-qr');
  var pixDirectCode = document.getElementById('pix-direct-code');
  var pixDirectCopyButton = document.getElementById('pix-direct-copy-button');

  var PIX_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l4 4-4 4-4-4 4-4z"/><path d="M8 11l4 4 4-4"/><path d="M12 15v4"/></svg>';

  var state = null;
  var method = null;
  var generated = false;
  var editing = false;
  var paid = false;
  var terminal = false;
  var busy = false;
  var redirecting = false;
  var pollTimer = null;
  var timerInterval = null;

  function text(el, value) {
    if (el) el.textContent = value == null ? '' : String(value);
  }

  function safeHttp(value) {
    if (!value) return false;
    try {
      var url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  function defaultMethod() {
    var first = methodsEl && methodsEl.querySelector('.method');
    return first ? first.getAttribute('data-method') : 'pix';
  }

  function isTaxSet() {
    return Boolean(state && state.pix && state.pix.payer && state.pix.payer.tax_number_set);
  }

  function label() {
    if (method === 'btc') return 'Bitcoin';
    if (method === 'pix_direto') return 'Pix direto';
    return 'Pix';
  }

  function maskCpf(value, last4) {
    if (last4) return '***.***.***-' + last4;
    var digits = String(value || '').replace(/\D/g, '');
    if (digits.length < 4) return '—';
    return '***.***.***-' + digits.slice(-4);
  }

  async function requestUrl(url, body) {
    var res = await fetch(url, {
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

  async function request(path, body) {
    return requestUrl(base + path, body);
  }

  async function fetchState() {
    return requestUrl(stateUrl);
  }

  function showError(message) {
    if (!formError) return;
    formError.textContent = message;
    formError.classList.add('show');
  }

  function hideError() {
    if (formError) formError.classList.remove('show');
  }

  function prefillPayer() {
    if (!state || !state.pix || !state.pix.payer) return;
    var payer = state.pix.payer;
    if (payer.name) nome.value = payer.name;
    if (payer.email) email.value = payer.email;
    if (payer.phone) telefone.value = payer.phone;
  }

  function fillLocked() {
    var payer = (state && state.pix && state.pix.payer) ? state.pix.payer : {};
    var name = payer.name || nome.value.trim();
    var mail = payer.email || email.value.trim();
    var phone = payer.phone || telefone.value.trim();
    text(lockName, name || '—');
    text(lockEmail, mail || '—');
    text(lockPhone, phone || '—');
    rowPhone.style.display = phone ? 'flex' : 'none';
    text(lockCpf, maskCpf(cpf.value.trim(), payer.tax_number_last4));
  }

  function stopCountdown() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function startCountdown(expiresAt) {
    stopCountdown();
    if (!expiresAt) {
      timerWrap.style.display = 'none';
      return;
    }
    var end = new Date(expiresAt).getTime();
    if (!Number.isFinite(end)) {
      timerWrap.style.display = 'none';
      return;
    }
    timerWrap.style.display = 'flex';
    function tick() {
      var seconds = Math.max(0, Math.floor((end - Date.now()) / 1000));
      var minutes = Math.floor(seconds / 60);
      var rest = seconds % 60;
      timerEl.textContent = String(minutes).padStart(2, '0') + ':' + String(rest).padStart(2, '0');
      var waiting = pixView && pixView.querySelector('.waiting strong');
      if (seconds <= 0) {
        stopCountdown();
        if (waiting) waiting.textContent = 'QR expirado';
      } else if (waiting) {
        waiting.textContent = 'Aguardando pagamento';
      }
    }
    tick();
    timerInterval = setInterval(tick, 1000);
  }

  function renderPayments() {
    if (!state) return;
    if (method === 'pix' && state.pix && state.pix.payment) {
      var payment = state.pix.payment;
      pixQr.innerHTML = payment.qr_svg || '';
      text(pixCopyCode, payment.qr_copypaste || '—');
      var waiting = pixView && pixView.querySelector('.waiting strong');
      if (waiting) {
        waiting.textContent = payment.status === 'expirado' ? 'QR expirado' : 'Aguardando pagamento';
      }
    }
    if (method === 'btc' && state.bitcoin) {
      btcQr.innerHTML = state.bitcoin.qr_svg || '';
      text(btcAmount, (state.bitcoin.amount_btc || '—') + ' BTC');
      text(btcCopyCode, state.bitcoin.address || state.bitcoin.bip21 || '—');
    }
    if (method === 'pix_direto' && state.pix_direto) {
      pixDirectQr.innerHTML = state.pix_direto.qr_svg || '';
      text(pixDirectCode, state.pix_direto.br_code || '—');
    }
  }

  function render() {
    if (!state) return;
    var isPix = method === 'pix';
    var isPixDirect = method === 'pix_direto';
    var isBtc = method === 'btc';
    var showQr = generated && !editing && !paid && !terminal;
    var taxSet = isTaxSet();

    page.classList.toggle('generated', (generated && !editing) || paid);
    page.classList.toggle('method-btc', isBtc);
    page.classList.toggle('method-pix-direct', isPixDirect);
    page.classList.toggle('paid', paid);
    page.classList.toggle('terminal', terminal);

    var buttons = methodsEl ? Array.prototype.slice.call(methodsEl.querySelectorAll('.method')) : [];
    if (methodsEl) methodsEl.classList.toggle('single', buttons.length === 1);
    buttons.forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-method') === method);
    });

    action.disabled = paid || terminal || busy;
    if (busy) action.textContent = 'Gerando…';
    else if (paid) action.textContent = 'Pagamento confirmado';
    else if (terminal) action.textContent = state.status === 'expirado' ? 'Pagamento expirado' : 'Pagamento indisponível';
    else if (generated && !editing) action.textContent = 'Editar dados';
    else action.textContent = isBtc ? 'Gerar QR Bitcoin' : 'Gerar QR Pix';
    action.classList.toggle('btn-secondary', (generated && !editing) || paid || terminal);
    action.classList.toggle('btn-primary', !(generated && !editing) && !paid && !terminal && !busy);

    hint.style.display = generated && !editing ? 'none' : (isPix && !taxSet ? '' : 'none');
    text(summaryMethod, isBtc ? 'Bitcoin' : isPixDirect ? 'Pix direto' : 'Pix');
    text(trustLabel, isBtc ? 'Bitcoin sem cadastro' : isPixDirect ? 'Pix na chave da loja' : 'Pix instantâneo');
    text(statusPill, paid ? 'Pago' : isBtc ? 'Bitcoin' : isPixDirect ? 'Pix direto' : 'Pix');
    text(lockedTitle, isBtc ? 'Bitcoin' : isPixDirect ? 'Pix direto' : 'Pix');
    text(lockedSub, isBtc || isPixDirect ? 'Sem dados pessoais' : 'Dados do pagador');
    lockedIcon.innerHTML = isBtc ? '₿' : PIX_ICON;
    text(lockedNote, isBtc
      ? 'Nenhum dado pessoal necessário para pagar com Bitcoin.'
      : 'Pix direto na chave da loja. A confirmação é feita no extrato bancário.');

    var showCpf = !taxSet;
    cpfField.style.display = showCpf ? '' : 'none';
    cpf.required = showCpf;
    cpf.setAttribute('aria-required', showCpf ? 'true' : 'false');
    cpfLocked.style.display = taxSet && !generated && !paid && !terminal ? 'block' : 'none';

    emptyView.style.display = showQr || paid ? 'none' : 'block';
    pixView.style.display = showQr && isPix ? 'block' : 'none';
    btcView.style.display = showQr && isBtc ? 'block' : 'none';
    pixDirectView.style.display = showQr && isPixDirect ? 'block' : 'none';
    paidBox.style.display = paid ? 'block' : 'none';

    if (showQr) renderPayments();
    if (paid) stopCountdown();
  }

  function validatePix() {
    if (!nome.value.trim() || !email.value.trim() || (!isTaxSet() && !cpf.value.trim())) {
      showError('Preencha nome, e-mail e CPF/CNPJ.');
      (!nome.value.trim() ? nome : !email.value.trim() ? email : cpf).focus();
      return false;
    }
    hideError();
    return true;
  }

  async function generate() {
    if (paid || terminal || busy) return;
    hideError();
    busy = true;
    render();
    try {
      if (method === 'pix') {
        if (!validatePix()) {
          busy = false;
          render();
          return;
        }
        var body = {
          payer_name: nome.value.trim(),
          payer_email: email.value.trim(),
          payer_phone: telefone.value.trim(),
        };
        if (!isTaxSet()) body.payer_tax_number = cpf.value.trim();
        await request('/pix', body);
        state = await fetchState();
        generated = true;
        editing = false;
        paid = state.status === 'pago';
        fillLocked();
        render();
        if (paid) handlePaid();
        else startCountdown(state.pix && state.pix.payment && state.pix.payment.expires_at);
      } else if (method === 'btc') {
        await request('/bitcoin', {});
        state = await fetchState();
        generated = true;
        editing = false;
        paid = state.status === 'pago';
        fillLocked();
        render();
        if (paid) handlePaid();
      } else if (method === 'pix_direto') {
        generated = true;
        editing = false;
        fillLocked();
        render();
      }
    } catch (err) {
      showError(err.message || 'Não foi possível gerar o pagamento.');
    } finally {
      busy = false;
      render();
    }
  }

  function handlePaid() {
    paid = true;
    generated = true;
    editing = false;
    terminal = false;
    stopCountdown();
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    render();
    if (redirecting) return;
    redirecting = true;
    var target = safeHttp(state && state.success_url) ? state.success_url : base + '/confirmado';
    setTimeout(function () {
      window.location.assign(target);
    }, 2500);
  }

  function showTerminal() {
    terminal = true;
    paid = false;
    generated = false;
    editing = false;
    stopCountdown();
    if (state && state.status === 'expirado') {
      text(emptyTitle, 'Pagamento expirado');
      text(emptyText, 'Volte à loja e gere um novo pagamento.');
    } else if (state && state.status === 'cancelado') {
      text(emptyTitle, 'Pagamento cancelado');
      text(emptyText, 'Volte à loja e gere um novo pagamento.');
    } else {
      text(emptyTitle, 'Pagamento indisponível');
      text(emptyText, 'Volte à loja e tente novamente.');
    }
    render();
  }

  function applyInitial(next) {
    state = next;
    if (state.status === 'pago') {
      method = defaultMethod();
      generated = true;
      fillLocked();
      handlePaid();
      return;
    }
    if (state.status === 'expirado' || state.status === 'cancelado' || state.status === 'falha') {
      method = defaultMethod();
      showTerminal();
      return;
    }
    method = defaultMethod();
    prefillPayer();
    var payment = state.pix && state.pix.payment;
    var payer = state.pix && state.pix.payer;
    if (payment && payer && payer.name_set && payer.email_set && payer.tax_number_set) {
      generated = true;
      editing = false;
      fillLocked();
      render();
      startCountdown(payment.expires_at);
    } else {
      generated = false;
      editing = false;
      render();
    }
  }

  function applyRefresh(next) {
    state = next;
    if (state.status === 'pago') {
      if (state.pix && state.pix.payment) method = 'pix';
      fillLocked();
      handlePaid();
      return;
    }
    if (state.status === 'expirado' || state.status === 'cancelado' || state.status === 'falha') {
      showTerminal();
      return;
    }
    if (editing) return;
    var payment = state.pix && state.pix.payment;
    var payer = state.pix && state.pix.payer;
    if (payment && payer && payer.name_set && payer.email_set && payer.tax_number_set) {
      if (!generated || method !== 'pix') {
        method = 'pix';
        generated = true;
        editing = false;
        fillLocked();
        render();
        startCountdown(payment.expires_at);
      } else {
        renderPayments();
        if (!timerInterval && payment.expires_at) startCountdown(payment.expires_at);
      }
    }
  }

  async function refresh() {
    try {
      applyRefresh(await fetchState());
    } catch {
      // rede instavel: tenta de novo no proximo ciclo
    }
  }

  function bindCopy(button, getValue) {
    if (!button) return;
    button.addEventListener('click', function () {
      var value = getValue();
      if (!value) return;
      navigator.clipboard.writeText(value).then(function () {
        var old = button.textContent;
        button.textContent = 'Copiado';
        setTimeout(function () { button.textContent = old; }, 1500);
      });
    });
  }

  if (methodsEl) {
    methodsEl.addEventListener('click', function (event) {
      var button = event.target.closest('.method');
      if (!button || generated || paid || terminal) return;
      method = button.getAttribute('data-method');
      generated = false;
      editing = true;
      hideError();
      if (method === 'pix') prefillPayer();
      render();
    });
  }

  action.addEventListener('click', function () {
    if (paid || terminal || busy) return;
    if (generated && !editing) {
      generated = false;
      editing = true;
      hideError();
      render();
      if (method === 'pix') nome.focus();
      return;
    }
    generate();
  });

  ['nome', 'email', 'telefone', 'cpf'].forEach(function (name) {
    var el = document.getElementById(name);
    if (el) el.addEventListener('input', hideError);
  });

  bindCopy(pixCopyButton, function () {
    return state && state.pix && state.pix.payment && state.pix.payment.qr_copypaste;
  });
  bindCopy(btcCopyButton, function () {
    return state && state.bitcoin && (state.bitcoin.address || state.bitcoin.bip21);
  });
  bindCopy(pixDirectCopyButton, function () {
    return state && state.pix_direto && state.pix_direto.br_code;
  });

  fetchState()
    .then(applyInitial)
    .catch(function (err) { showError(err.message || 'Não foi possível carregar o pagamento.'); });

  pollTimer = setInterval(refresh, 5000);
})();
