(() => {
  // Token CSRF mantido apenas em memória (nenhuma credencial em localStorage)
  let csrfToken = '';
  let pollTimer = null;

  let state = {
    whatsapp: null,
    scheduler: null,
    config: null,
    messages: [],
    recipients: [],
  };

  // --- Referências do DOM ---
  const alertError = document.getElementById('alert-error');
  const alertInfo = document.getElementById('alert-info');
  const btnLogout = document.getElementById('btn-logout');

  const viewLogin = document.getElementById('view-login');
  const loginHeading = document.getElementById('login-heading');
  const loginForm = document.getElementById('login-form');
  const inputLoginPassword = document.getElementById('login-password');
  const btnTogglePassword = document.getElementById('btn-toggle-password');
  const btnLogin = document.getElementById('btn-login');

  const viewPanel = document.getElementById('view-panel');
  const overviewHeading = document.getElementById('overview-heading');
  const waBadge = document.getElementById('wa-badge');
  const waPhone = document.getElementById('wa-phone');
  const waError = document.getElementById('wa-error');
  const btnWaAction = document.getElementById('btn-wa-action');
  const qrContainer = document.getElementById('qr-container');
  const qrImage = document.getElementById('qr-image');

  const autoBadge = document.getElementById('auto-badge');
  const nextCheckEl = document.getElementById('next-check');
  const btnAutoToggle = document.getElementById('btn-auto-toggle');
  const summaryConfig = document.getElementById('summary-config');
  const summaryLastSent = document.getElementById('summary-last-sent');
  const summaryLastResult = document.getElementById('summary-last-result');

  // Mensagens
  const messageForm = document.getElementById('message-form');
  const inputMsgId = document.getElementById('msg-id');
  const inputMsgName = document.getElementById('msg-name');
  const inputMsgContent = document.getElementById('msg-content');
  const btnSaveMsg = document.getElementById('btn-save-msg');
  const btnCancelMsg = document.getElementById('btn-cancel-msg');
  const messagesList = document.getElementById('messages-list');

  // Destinatários
  const recipientForm = document.getElementById('recipient-form');
  const inputRecId = document.getElementById('rec-id');
  const inputRecName = document.getElementById('rec-name');
  const inputRecPhone = document.getElementById('rec-phone');
  const btnSaveRec = document.getElementById('btn-save-rec');
  const btnCancelRec = document.getElementById('btn-cancel-rec');
  const btnLoadGroups = document.getElementById('btn-load-groups');
  const groupsPicker = document.getElementById('groups-picker');
  const groupSelect = document.getElementById('group-select');
  const btnAddGroup = document.getElementById('btn-add-group');
  const recipientsList = document.getElementById('recipients-list');

  // Automação
  const automationForm = document.getElementById('automation-form');
  const selectCfgRecipient = document.getElementById('cfg-recipient');
  const inputCfgInterval = document.getElementById('cfg-interval');
  const inputCfgProbability = document.getElementById('cfg-probability');
  const probHint = document.getElementById('prob-hint');
  const inputCfgStart = document.getElementById('cfg-start');
  const inputCfgEnd = document.getElementById('cfg-end');
  const inputCfgMinInterval = document.getElementById('cfg-min-interval');
  const inputCfgTimezone = document.getElementById('cfg-timezone');
  const inputCfgRequireReply = document.getElementById('cfg-require-reply');
  const btnSaveConfig = document.getElementById('btn-save-config');

  // --- Alertas ---
  function showError(msg) {
    alertInfo.hidden = true;
    alertError.textContent = msg;
    alertError.hidden = false;
  }

  function showInfo(msg) {
    alertError.hidden = true;
    alertInfo.textContent = msg;
    alertInfo.hidden = false;
  }

  function clearAlerts() {
    alertError.hidden = true;
    alertError.textContent = '';
    alertInfo.hidden = true;
    alertInfo.textContent = '';
  }

  // --- Fetch API com sessão HttpOnly + CSRF ---
  async function api(path, options = {}) {
    const method = options.method || 'GET';
    const headers = {};

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (method !== 'GET' && method !== 'HEAD' && csrfToken) {
      headers['X-CSRF-Token'] = csrfToken;
    }

    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    let data = {};
    try {
      data = await res.json();
    } catch {
      // resposta sem JSON
    }

    if (res.status === 401 && path !== '/api/auth/login') {
      showLoginView('Sessão expirada. Faça login novamente.');
      throw new Error('Sessão expirada.');
    }

    if (!res.ok) {
      throw new Error(data.error || `Erro HTTP ${res.status}`);
    }

    return data;
  }

  // --- Formatação ---
  function formatDateTime(iso, timeZone) {
    if (!iso) return '—';
    try {
      return new Intl.DateTimeFormat('pt-BR', {
        timeZone: timeZone || 'America/Sao_Paulo',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(iso));
    } catch {
      return new Date(iso).toLocaleString('pt-BR');
    }
  }

  function formatProbability(val) {
    const num = Number(val);
    if (!Number.isInteger(num) || num < 1 || num > 30) return '';
    const pct = (100 / num).toFixed(num === 1 || 100 % num === 0 ? 0 : 2).replace('.', ',');
    return `Chance por verificação: ${pct}% (1 em ${num})`;
  }

  function formatTarget(rec) {
    if (rec.type === 'group') return `Grupo (${rec.target})`;
    return rec.target.replace('@s.whatsapp.net', '');
  }

  // --- Navegação ---
  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      try {
        const data = await api('/api/status');
        state.whatsapp = data.whatsapp;
        state.scheduler = data.scheduler;
        state.config = data.config;
        renderOverview();
      } catch {
        // erros de rede transitórios são ignorados no polling
      }
    }, 3000);
  }

  function showLoginView(message) {
    stopPolling();
    csrfToken = '';
    btnLogout.hidden = true;
    viewPanel.hidden = true;
    viewLogin.hidden = false;
    inputLoginPassword.value = '';
    clearAlerts();
    if (message) showError(message);
    loginHeading.focus();
  }

  async function showPanelView() {
    clearAlerts();
    viewLogin.hidden = true;
    viewPanel.hidden = false;
    btnLogout.hidden = false;
    overviewHeading.focus();

    await loadAllData();
    startPolling();
  }

  // --- Carregamento de dados ---
  async function loadAllData() {
    try {
      const [statusData, msgData, recData] = await Promise.all([
        api('/api/status'),
        api('/api/messages'),
        api('/api/recipients'),
      ]);

      state.whatsapp = statusData.whatsapp;
      state.scheduler = statusData.scheduler;
      state.config = statusData.config;
      state.messages = msgData.messages;
      state.recipients = recData.recipients;

      renderOverview();
      renderMessages();
      renderRecipients();
      renderAutomationForm();
    } catch (err) {
      showError(err.message);
    }
  }

  // --- Renderização: Visão geral ---
  function renderOverview() {
    const wa = state.whatsapp;
    const sch = state.scheduler;
    const cfg = state.config;
    if (!wa || !sch || !cfg) return;

    // WhatsApp
    if (wa.status === 'standby') {
      waBadge.textContent = 'Conectado (Offline / em espera)';
      waBadge.className = 'badge badge-ok';
      waPhone.textContent = wa.phoneNumber
        ? `Conta: +${wa.phoneNumber} — fica online apenas ao enviar`
        : 'Sessão salva — fica online apenas ao enviar';
      btnWaAction.textContent = 'Desconectar WhatsApp';
      btnWaAction.className = 'btn btn-danger';
      btnWaAction.disabled = false;
      qrContainer.hidden = true;
    } else if (wa.status === 'connected') {
      waBadge.textContent = 'Conectado (ativo agora)';
      waBadge.className = 'badge badge-ok';
      waPhone.textContent = wa.phoneNumber ? `Conta: +${wa.phoneNumber}` : '';
      btnWaAction.textContent = 'Desconectar WhatsApp';
      btnWaAction.className = 'btn btn-danger';
      btnWaAction.disabled = false;
      qrContainer.hidden = true;
    } else if (wa.status === 'qr') {
      waBadge.textContent = 'Aguardando QR Code';
      waBadge.className = 'badge badge-warn';
      waPhone.textContent = '';
      btnWaAction.textContent = 'Cancelar / Desconectar';
      btnWaAction.className = 'btn btn-secondary';
      btnWaAction.disabled = false;
      if (wa.qrDataUrl) {
        qrImage.src = wa.qrDataUrl;
        qrContainer.hidden = false;
      }
    } else if (wa.status === 'connecting') {
      waBadge.textContent = 'Conectando...';
      waBadge.className = 'badge badge-warn';
      waPhone.textContent = '';
      btnWaAction.textContent = 'Conectando...';
      btnWaAction.className = 'btn btn-secondary';
      btnWaAction.disabled = true;
      qrContainer.hidden = true;
    } else if (wa.status === 'logged_out') {
      waBadge.textContent = 'Sessão encerrada';
      waBadge.className = 'badge badge-off';
      waPhone.textContent = '';
      btnWaAction.textContent = 'Conectar WhatsApp';
      btnWaAction.className = 'btn btn-primary';
      btnWaAction.disabled = false;
      qrContainer.hidden = true;
    } else {
      waBadge.textContent = 'Desconectado';
      waBadge.className = 'badge badge-off';
      waPhone.textContent = '';
      btnWaAction.textContent = 'Conectar WhatsApp';
      btnWaAction.className = 'btn btn-primary';
      btnWaAction.disabled = false;
      qrContainer.hidden = true;
    }

    if (wa.lastError) {
      waError.textContent = wa.lastError;
      waError.hidden = false;
    } else {
      waError.hidden = true;
    }

    btnLoadGroups.disabled = !wa.paired;

    // Automação
    if (cfg.enabled) {
      autoBadge.textContent = 'Ativa';
      autoBadge.className = 'badge badge-ok';
      btnAutoToggle.textContent = 'Pausar automação';
      btnAutoToggle.className = 'btn btn-danger';
      nextCheckEl.textContent = `Próxima verificação: ${formatDateTime(sch.nextCheckAt, cfg.timezone)}`;
    } else {
      autoBadge.textContent = 'Pausada';
      autoBadge.className = 'badge badge-off';
      btnAutoToggle.textContent = 'Ativar automação';
      btnAutoToggle.className = 'btn btn-success';
      nextCheckEl.textContent = 'Próxima verificação: pausada';
    }

    // Resumo
    const selectedRec = state.recipients.find((r) => r.id === cfg.selectedRecipientId);
    const destText = selectedRec ? selectedRec.name : 'Aleatório entre ativos';
    const replyRule = cfg.requireReply ? 'Exige resposta anterior' : 'Sem exigir resposta';
    summaryConfig.textContent =
      `A cada ${cfg.intervalMinutes} min | Chance 1/${cfg.probability} | ` +
      `Janela ${cfg.startTime}–${cfg.endTime} (${cfg.timezone}) | ` +
      `Mín. ${cfg.minSendIntervalMinutes} min entre envios | ${replyRule} | Destino: ${destText}`;

    const lastSent = cfg.lastSent;
    if (lastSent) {
      const lida = lastSent.read ? 'Sim' : 'Não';
      const respondida = lastSent.replied ? 'Sim (próximo envio liberado)' : 'Não (aguardando resposta)';
      summaryLastSent.textContent =
        `"${lastSent.messageName || 'Mensagem'}" para ${lastSent.recipientName || 'destinatário'} ` +
        `(${formatDateTime(lastSent.sentAt, cfg.timezone)}) — Lida: ${lida} | Respondida: ${respondida}`;
    } else {
      summaryLastSent.textContent = 'Nenhuma mensagem enviada ainda.';
    }

    if (sch.lastResult) {
      summaryLastResult.textContent =
        `${formatDateTime(sch.lastCheckAt, cfg.timezone)} — ${sch.lastResult}`;
    } else {
      summaryLastResult.textContent = 'Nenhuma verificação executada ainda.';
    }
  }

  // --- Renderização: Mensagens ---
  function renderMessages() {
    messagesList.innerHTML = '';

    if (state.messages.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent = 'Nenhuma mensagem cadastrada.';
      messagesList.appendChild(empty);
      return;
    }

    state.messages.forEach((msg) => {
      const li = document.createElement('li');
      li.className = 'item-card';

      const head = document.createElement('div');
      head.className = 'item-head';

      const title = document.createElement('span');
      title.className = 'item-title';
      title.textContent = msg.name;

      const badge = document.createElement('span');
      badge.className = msg.active ? 'badge badge-ok' : 'badge badge-off';
      badge.textContent = msg.active ? 'Ativa' : 'Inativa';

      head.append(title, badge);

      const body = document.createElement('p');
      body.className = 'item-body';
      body.textContent = msg.content;

      const actions = document.createElement('div');
      actions.className = 'item-actions';

      const btnToggle = document.createElement('button');
      btnToggle.type = 'button';
      btnToggle.className = 'btn btn-secondary btn-sm';
      btnToggle.textContent = msg.active ? 'Desativar' : 'Ativar';
      btnToggle.addEventListener('click', () => toggleMessage(msg));

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn btn-secondary btn-sm';
      btnEdit.textContent = 'Editar';
      btnEdit.addEventListener('click', () => startEditMessage(msg));

      const btnDelete = document.createElement('button');
      btnDelete.type = 'button';
      btnDelete.className = 'btn btn-danger-ghost btn-sm';
      btnDelete.textContent = 'Excluir';
      btnDelete.addEventListener('click', () => deleteMessage(msg.id));

      actions.append(btnToggle, btnEdit, btnDelete);
      li.append(head, body, actions);
      messagesList.appendChild(li);
    });
  }

  function resetMessageForm() {
    inputMsgId.value = '';
    inputMsgName.value = '';
    inputMsgContent.value = '';
    btnSaveMsg.textContent = 'Adicionar mensagem';
    btnCancelMsg.hidden = true;
  }

  function startEditMessage(msg) {
    inputMsgId.value = msg.id;
    inputMsgName.value = msg.name;
    inputMsgContent.value = msg.content;
    btnSaveMsg.textContent = 'Salvar edição';
    btnCancelMsg.hidden = false;
    inputMsgName.focus();
  }

  async function toggleMessage(msg) {
    clearAlerts();
    try {
      const data = await api(`/api/messages/${encodeURIComponent(msg.id)}`, {
        method: 'PUT',
        body: { active: !msg.active },
      });
      state.messages = data.messages;
      renderMessages();
    } catch (err) {
      showError(err.message);
    }
  }

  async function deleteMessage(id) {
    clearAlerts();
    try {
      const data = await api(`/api/messages/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.messages = data.messages;
      if (inputMsgId.value === id) resetMessageForm();
      renderMessages();
      showInfo('Mensagem excluída.');
    } catch (err) {
      showError(err.message);
    }
  }

  // --- Renderização: Destinatários ---
  function renderRecipients() {
    recipientsList.innerHTML = '';

    if (state.recipients.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent = 'Nenhum destinatário cadastrado.';
      recipientsList.appendChild(empty);
    } else {
      state.recipients.forEach((rec) => {
        const li = document.createElement('li');
        li.className = 'item-card';

        const head = document.createElement('div');
        head.className = 'item-head';

        const title = document.createElement('span');
        title.className = 'item-title';
        title.textContent = rec.name;

        const badge = document.createElement('span');
        badge.className = rec.active ? 'badge badge-ok' : 'badge badge-off';
        badge.textContent = rec.active ? 'Ativo' : 'Inativo';

        head.append(title, badge);

        const meta = document.createElement('span');
        meta.className = 'item-meta';
        meta.textContent = `${rec.type === 'group' ? 'Grupo' : 'Contato'} — ${formatTarget(rec)}`;

        const actions = document.createElement('div');
        actions.className = 'item-actions';

        const btnToggle = document.createElement('button');
        btnToggle.type = 'button';
        btnToggle.className = 'btn btn-secondary btn-sm';
        btnToggle.textContent = rec.active ? 'Desativar' : 'Ativar';
        btnToggle.addEventListener('click', () => toggleRecipient(rec));

        actions.appendChild(btnToggle);

        if (rec.type === 'contact') {
          const btnEdit = document.createElement('button');
          btnEdit.type = 'button';
          btnEdit.className = 'btn btn-secondary btn-sm';
          btnEdit.textContent = 'Editar';
          btnEdit.addEventListener('click', () => startEditRecipient(rec));
          actions.appendChild(btnEdit);
        }

        const btnDelete = document.createElement('button');
        btnDelete.type = 'button';
        btnDelete.className = 'btn btn-danger-ghost btn-sm';
        btnDelete.textContent = 'Excluir';
        btnDelete.addEventListener('click', () => deleteRecipient(rec.id));
        actions.appendChild(btnDelete);

        li.append(head, meta, actions);
        recipientsList.appendChild(li);
      });
    }

    renderRecipientSelect();
    renderOverview();
  }

  function renderRecipientSelect() {
    const currentSelected = state.config?.selectedRecipientId || '';
    selectCfgRecipient.innerHTML = '';

    const optAny = document.createElement('option');
    optAny.value = '';
    optAny.textContent = 'Qualquer destinatário ativo (aleatório)';
    selectCfgRecipient.appendChild(optAny);

    state.recipients.forEach((rec) => {
      const opt = document.createElement('option');
      opt.value = rec.id;
      const tipo = rec.type === 'group' ? 'Grupo' : 'Contato';
      const statusTxt = rec.active ? '' : ' [inativo]';
      opt.textContent = `${rec.name} (${tipo})${statusTxt}`;
      selectCfgRecipient.appendChild(opt);
    });

    selectCfgRecipient.value = currentSelected;
  }

  function resetRecipientForm() {
    inputRecId.value = '';
    inputRecName.value = '';
    inputRecPhone.value = '';
    btnSaveRec.textContent = 'Adicionar contato';
    btnCancelRec.hidden = true;
  }

  function startEditRecipient(rec) {
    inputRecId.value = rec.id;
    inputRecName.value = rec.name;
    inputRecPhone.value = rec.target.replace('@s.whatsapp.net', '');
    btnSaveRec.textContent = 'Salvar edição';
    btnCancelRec.hidden = false;
    inputRecName.focus();
  }

  async function toggleRecipient(rec) {
    clearAlerts();
    try {
      const data = await api(`/api/recipients/${encodeURIComponent(rec.id)}`, {
        method: 'PUT',
        body: { active: !rec.active },
      });
      state.recipients = data.recipients;
      renderRecipients();
    } catch (err) {
      showError(err.message);
    }
  }

  async function deleteRecipient(id) {
    clearAlerts();
    try {
      const data = await api(`/api/recipients/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.recipients = data.recipients;
      if (state.config?.selectedRecipientId === id) {
        state.config.selectedRecipientId = null;
      }
      if (inputRecId.value === id) resetRecipientForm();
      renderRecipients();
      showInfo('Destinatário excluído.');
    } catch (err) {
      showError(err.message);
    }
  }

  // --- Renderização: Automação ---
  function renderAutomationForm() {
    const cfg = state.config;
    if (!cfg) return;

    renderRecipientSelect();
    inputCfgInterval.value = String(cfg.intervalMinutes);
    inputCfgProbability.value = String(cfg.probability);
    probHint.textContent = formatProbability(cfg.probability);
    inputCfgStart.value = cfg.startTime;
    inputCfgEnd.value = cfg.endTime;
    inputCfgMinInterval.value = String(cfg.minSendIntervalMinutes);
    inputCfgTimezone.value = cfg.timezone;
    inputCfgRequireReply.checked = Boolean(cfg.requireReply);
  }

  // --- Eventos ---
  btnTogglePassword.addEventListener('click', () => {
    const isPassword = inputLoginPassword.type === 'password';
    inputLoginPassword.type = isPassword ? 'text' : 'password';
    btnTogglePassword.setAttribute('aria-pressed', String(isPassword));
    btnTogglePassword.setAttribute('aria-label', isPassword ? 'Ocultar senha' : 'Mostrar senha');
    btnTogglePassword.textContent = isPassword ? 'Ocultar' : 'Ver';
  });

  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAlerts();

    const password = inputLoginPassword.value;
    if (!password) {
      showError('Informe a senha administrativa.');
      inputLoginPassword.focus();
      return;
    }

    btnLogin.disabled = true;
    btnLogin.textContent = 'Entrando...';

    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: { password },
      });
      csrfToken = data.csrfToken;
      await showPanelView();
    } catch (err) {
      showError(err.message);
    } finally {
      btnLogin.disabled = false;
      btnLogin.textContent = 'Entrar';
    }
  });

  btnLogout.addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignora erro de logout
    }
    showLoginView();
  });

  btnWaAction.addEventListener('click', async () => {
    clearAlerts();
    const wa = state.whatsapp;
    if (!wa) return;

    btnWaAction.disabled = true;
    try {
      if (wa.status === 'connected' || wa.status === 'standby' || wa.status === 'qr') {
        state.whatsapp = await api('/api/whatsapp/disconnect', { method: 'POST' });
        showInfo('WhatsApp desconectado.');
      } else {
        state.whatsapp = await api('/api/whatsapp/connect', { method: 'POST' });
        showInfo('Iniciando conexão com o WhatsApp...');
      }
      renderOverview();
    } catch (err) {
      showError(err.message);
      btnWaAction.disabled = false;
    }
  });

  btnAutoToggle.addEventListener('click', async () => {
    clearAlerts();
    btnAutoToggle.disabled = true;
    try {
      const data = await api('/api/automation/toggle', { method: 'POST' });
      state.config = data.config;
      state.scheduler = data.scheduler;
      renderOverview();
      showInfo(state.config.enabled ? 'Automação ativada.' : 'Automação pausada.');
    } catch (err) {
      showError(err.message);
    } finally {
      btnAutoToggle.disabled = false;
    }
  });

  messageForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAlerts();

    const id = inputMsgId.value;
    const payload = {
      name: inputMsgName.value.trim(),
      content: inputMsgContent.value.trim(),
    };

    btnSaveMsg.disabled = true;
    try {
      const data = id
        ? await api(`/api/messages/${encodeURIComponent(id)}`, { method: 'PUT', body: payload })
        : await api('/api/messages', { method: 'POST', body: payload });

      state.messages = data.messages;
      resetMessageForm();
      renderMessages();
      showInfo(id ? 'Mensagem atualizada.' : 'Mensagem cadastrada.');
    } catch (err) {
      showError(err.message);
    } finally {
      btnSaveMsg.disabled = false;
    }
  });

  btnCancelMsg.addEventListener('click', resetMessageForm);

  recipientForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAlerts();

    const id = inputRecId.value;
    const payload = {
      name: inputRecName.value.trim(),
      target: inputRecPhone.value.trim(),
      type: 'contact',
    };

    btnSaveRec.disabled = true;
    try {
      const data = id
        ? await api(`/api/recipients/${encodeURIComponent(id)}`, { method: 'PUT', body: payload })
        : await api('/api/recipients', { method: 'POST', body: payload });

      state.recipients = data.recipients;
      resetRecipientForm();
      renderRecipients();
      showInfo(id ? 'Contato atualizado.' : 'Contato cadastrado.');
    } catch (err) {
      showError(err.message);
    } finally {
      btnSaveRec.disabled = false;
    }
  });

  btnCancelRec.addEventListener('click', resetRecipientForm);

  btnLoadGroups.addEventListener('click', async () => {
    clearAlerts();
    btnLoadGroups.disabled = true;
    btnLoadGroups.textContent = 'Carregando grupos...';

    try {
      const data = await api('/api/whatsapp/groups');
      groupSelect.innerHTML = '';

      if (!data.groups.length) {
        groupsPicker.hidden = true;
        showInfo('Nenhum grupo encontrado nesta conta WhatsApp.');
      } else {
        data.groups.forEach((g) => {
          const opt = document.createElement('option');
          opt.value = g.target;
          opt.textContent = g.name;
          groupSelect.appendChild(opt);
        });
        groupsPicker.hidden = false;
      }
    } catch (err) {
      showError(err.message);
    } finally {
      btnLoadGroups.textContent = 'Carregar grupos do WhatsApp conectado';
      btnLoadGroups.disabled = !state.whatsapp?.paired;
    }
  });

  btnAddGroup.addEventListener('click', async () => {
    clearAlerts();
    const selectedOption = groupSelect.options[groupSelect.selectedIndex];
    if (!selectedOption) return;

    btnAddGroup.disabled = true;
    try {
      const data = await api('/api/recipients', {
        method: 'POST',
        body: {
          name: selectedOption.textContent,
          target: selectedOption.value,
          type: 'group',
        },
      });
      state.recipients = data.recipients;
      renderRecipients();
      showInfo('Grupo adicionado aos destinatários.');
    } catch (err) {
      showError(err.message);
    } finally {
      btnAddGroup.disabled = false;
    }
  });

  inputCfgProbability.addEventListener('input', () => {
    probHint.textContent = formatProbability(inputCfgProbability.value);
  });

  automationForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAlerts();

    const payload = {
      selectedRecipientId: selectCfgRecipient.value || null,
      intervalMinutes: Number(inputCfgInterval.value),
      probability: Number(inputCfgProbability.value),
      startTime: inputCfgStart.value,
      endTime: inputCfgEnd.value,
      minSendIntervalMinutes: Number(inputCfgMinInterval.value),
      timezone: inputCfgTimezone.value.trim(),
      requireReply: inputCfgRequireReply.checked,
    };

    btnSaveConfig.disabled = true;
    btnSaveConfig.textContent = 'Salvando...';

    try {
      const data = await api('/api/config', { method: 'PUT', body: payload });
      state.config = data.config;
      state.scheduler = data.scheduler;
      renderOverview();
      renderAutomationForm();
      showInfo('Configurações de automação salvas.');
    } catch (err) {
      showError(err.message);
    } finally {
      btnSaveConfig.disabled = false;
      btnSaveConfig.textContent = 'Salvar configurações';
    }
  });

  // --- Inicialização ---
  async function init() {
    try {
      const auth = await api('/api/auth/me');
      if (auth.authenticated) {
        csrfToken = auth.csrfToken;
        await showPanelView();
      } else {
        showLoginView();
      }
    } catch {
      showLoginView();
    }
  }

  init();
})();
