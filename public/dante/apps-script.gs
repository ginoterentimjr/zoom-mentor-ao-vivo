/**
 * Caixa e agenda do Dante · Apps Script da conta dante.ginoterentim@gmail.com
 *
 * Entrega ao sistema do Dante:
 *  - os e-mails novos da caixa, a cada minuto (ou na hora, se o push do Gmail estiver configurado);
 *    o sistema lê cada e-mail, avisa o Gino no celular e responde conforme o nível de delegação do tema;
 *  - as respostas que o Dante tem permissão (ou aprovação) para enviar, que este script envia pela conta do Dante;
 *  - os eventos dos próximos 7 dias da agenda (reuniões com link do Zoom, Meet ou Teams
 *    em que alguém da empresa participa: o Dante se agenda para entrar 1 minuto antes).
 *
 * Instalação (uma vez):
 *  1. Em script.google.com, logado como dante.ginoterentim@gmail.com: Novo projeto, cole este código.
 *  2. Configurações do projeto (engrenagem) › Propriedades do script › Adicionar:
 *       nome DANTE_CHAVE, valor = a chave gerada no painel do Dante (Base e voz › Caixa do Dante).
 *  3. Escolha a função "configurar" e clique em Executar. Autorize o acesso (Gmail e Agenda).
 *  4. Implantar › Nova implantação › App da Web (executar como: eu; acesso: qualquer pessoa).
 *     Cole o endereço que termina em /exec no painel do Dante. Assim o sistema acorda o script na hora.
 *  5. Opcional, push do Gmail (segundos em vez de 1 minuto; exige projeto do Google Cloud com faturamento):
 *     em Serviços (+), adicione "Gmail API"; em Propriedades do script, GMAIL_TOPICO = projects/SEU-PROJETO/topics/dante-gmail;
 *     rode "configurar" de novo.
 * Para parar, apague os gatilhos em "Acionadores".
 */
const URL_DANTE = 'https://zoom-mentor-ao-vivo.gino-bd3.workers.dev';
const ROTULO_LIDO = 'Dante/entregue';

function configurar() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('conferirCaixa').timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger('sincronizar').timeBased().everyMinutes(5).create();
  if (PropertiesService.getScriptProperties().getProperty('GMAIL_TOPICO')) {
    ScriptApp.newTrigger('renovarPush').timeBased().everyDays(1).atHour(4).create();
    renovarPush();
  }
  sincronizar();
}

// A cada minuto: e-mails novos e respostas aprovadas (sem custo; o Claude só entra quando há e-mail novo).
function conferirCaixa() {
  rodarAgora_();
}

// Chamado pelo sistema do Dante (push do Gmail ou resposta aprovada no celular).
function doPost() {
  return rodarAgora_();
}
function doGet() {
  return rodarAgora_();
}
function rodarAgora_() {
  const trava = LockService.getScriptLock();
  if (!trava.tryLock(20000)) return ContentService.createTextOutput('ocupado');
  try {
    const chave = chave_();
    entregarEmails_(chave);
    processarRespostas_(chave);
  } finally {
    trava.releaseLock();
  }
  return ContentService.createTextOutput('ok');
}

function sincronizar() {
  const trava = LockService.getScriptLock();
  if (!trava.tryLock(20000)) return;
  try {
    const chave = chave_();
    entregarEmails_(chave);
    processarRespostas_(chave);
    entregarAgenda_(chave);
  } finally {
    trava.releaseLock();
  }
}

// Pede ao Gmail que avise o tópico do Google Cloud a cada e-mail novo (vale 7 dias; renovado todo dia).
function renovarPush() {
  const topico = PropertiesService.getScriptProperties().getProperty('GMAIL_TOPICO');
  if (!topico) return 'Sem GMAIL_TOPICO: o push do Gmail fica desligado (o script segue a cada 5 minutos).';
  const r = Gmail.Users.watch({ topicName: topico, labelIds: ['INBOX'], labelFilterBehavior: 'include' }, 'me');
  Logger.log('Push do Gmail ativo até ' + new Date(Number(r.expiration)).toISOString());
  return r;
}

function chave_() {
  const chave = PropertiesService.getScriptProperties().getProperty('DANTE_CHAVE');
  if (!chave) throw new Error('Falta a propriedade do script DANTE_CHAVE (gere a chave no painel do Dante).');
  return chave;
}

function chamar_(chave, caminho, metodo, corpo) {
  const opcoes = { method: metodo, headers: { 'x-dante-chave': chave }, muteHttpExceptions: true };
  if (corpo) { opcoes.contentType = 'application/json'; opcoes.payload = JSON.stringify(corpo); }
  const r = UrlFetchApp.fetch(URL_DANTE + caminho, opcoes);
  if (r.getResponseCode() !== 200) throw new Error('Dante respondeu ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  return JSON.parse(r.getContentText());
}

function entregarEmails_(chave) {
  const props = PropertiesService.getScriptProperties();
  const ultimo = Number(props.getProperty('ULTIMO_ENVIO') || 0);
  const desde = ultimo ? ultimo - 15 * 60 * 1000 : 0; // folga de 15 minutos; o sistema ignora repetidos
  const eu = (Session.getActiveUser().getEmail() || 'dante.ginoterentim@gmail.com').toLowerCase();
  const agora = Date.now();
  const rotulo = GmailApp.getUserLabelByName(ROTULO_LIDO) || GmailApp.createLabel(ROTULO_LIDO);
  const conversas = GmailApp.search('in:inbox newer_than:2d', 0, 20);
  const itens = [];
  conversas.forEach(function (c) {
    c.getMessages().forEach(function (m) {
      if (m.getDate().getTime() < desde) return;
      if (String(m.getFrom()).toLowerCase().indexOf(eu) >= 0) return; // as respostas do próprio Dante
      itens.push({
        id: m.getId(),
        conversa: c.getId(),
        de: m.getFrom(),
        para: m.getTo(),
        assunto: m.getSubject(),
        data: m.getDate().toISOString(),
        texto: (m.getPlainBody() || '').slice(0, 20000),
        anexos: m.getAttachments().map(function (a) { return a.getName(); }),
      });
    });
  });
  if (itens.length) chamar_(chave, '/api/dante/entrada', 'post', { tipo: 'email', itens: itens.slice(0, 60) });
  props.setProperty('ULTIMO_ENVIO', String(agora));
  conversas.forEach(function (c) { c.addLabel(rotulo); });
}

// Envia as respostas que o Dante pode mandar (pelo nível de delegação ou aprovadas pelo Gino no celular).
function processarRespostas_(chave) {
  const fila = chamar_(chave, '/api/dante/acoes', 'get').acoes || [];
  fila.forEach(function (a) {
    try {
      const m = GmailApp.getMessageById(a.email_id);
      if (a.tipo === 'rascunho') m.createDraftReply(a.texto);
      else m.reply(a.texto);
      chamar_(chave, '/api/dante/acoes/feito', 'post', { id: a.id, ok: true });
    } catch (e) {
      chamar_(chave, '/api/dante/acoes/feito', 'post', { id: a.id, ok: false, erro: String(e && e.message || e) });
    }
  });
}

function entregarAgenda_(chave) {
  const agora = new Date();
  const ate = new Date(agora.getTime() + 7 * 24 * 3600 * 1000);
  const eventos = CalendarApp.getDefaultCalendar().getEvents(agora, ate);
  const itens = eventos.map(function (e) {
    return {
      id: e.getId(),
      titulo: e.getTitle(),
      inicio: e.getStartTime().toISOString(),
      fim: e.getEndTime().toISOString(),
      local: e.getLocation() || '',
      descricao: (e.getDescription() || '').slice(0, 5000),
      organizador: (e.getCreators() || []).join(','),
      convidados: e.getGuestList(true).map(function (g) { return g.getEmail(); }),
    };
  });
  if (itens.length) chamar_(chave, '/api/dante/entrada', 'post', { tipo: 'agenda', itens: itens.slice(0, 60) });
}
