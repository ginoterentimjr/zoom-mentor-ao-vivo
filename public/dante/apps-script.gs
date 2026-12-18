/**
 * Caixa e agenda do Dante · Apps Script da conta dante.ginoterentim@gmail.com
 *
 * Entrega ao sistema do Dante, a cada 5 minutos:
 *  - os e-mails novos da caixa (só os remetentes @ginoterentim.com entram na memória dele);
 *  - os eventos dos próximos 7 dias da agenda (reuniões com link do Zoom, Meet ou Teams
 *    em que alguém da empresa participa: o Dante se agenda para entrar 1 minuto antes).
 *
 * Instalação (uma vez):
 *  1. Em script.google.com, logado como dante.ginoterentim@gmail.com: Novo projeto, cole este código.
 *  2. Configurações do projeto (engrenagem) › Propriedades do script › Adicionar:
 *       nome DANTE_CHAVE, valor = a chave gerada no painel do Dante (Base e voz › Caixa do Dante).
 *  3. Escolha a função "configurar" e clique em Executar. Autorize o acesso (Gmail e Agenda).
 * Pronto: o gatilho de 5 minutos fica criado. Para parar, apague o gatilho em "Acionadores".
 */
const URL_DANTE = 'https://zoom-mentor-ao-vivo.gino-bd3.workers.dev/api/dante/entrada';
const ROTULO_LIDO = 'Dante/entregue';

function configurar() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('sincronizar').timeBased().everyMinutes(5).create();
  sincronizar();
}

function sincronizar() {
  const chave = PropertiesService.getScriptProperties().getProperty('DANTE_CHAVE');
  if (!chave) throw new Error('Falta a propriedade do script DANTE_CHAVE (gere a chave no painel do Dante).');
  entregarEmails_(chave);
  entregarAgenda_(chave);
}

function enviar_(chave, corpo) {
  const r = UrlFetchApp.fetch(URL_DANTE, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-dante-chave': chave },
    payload: JSON.stringify(corpo),
    muteHttpExceptions: true,
  });
  if (r.getResponseCode() !== 200) throw new Error('Dante respondeu ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  return JSON.parse(r.getContentText());
}

function entregarEmails_(chave) {
  const rotulo = GmailApp.getUserLabelByName(ROTULO_LIDO) || GmailApp.createLabel(ROTULO_LIDO);
  const conversas = GmailApp.search('in:inbox -label:"' + ROTULO_LIDO + '" newer_than:14d', 0, 15);
  if (!conversas.length) return;
  const itens = [];
  conversas.forEach(function (c) {
    c.getMessages().forEach(function (m) {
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
  enviar_(chave, { tipo: 'email', itens: itens.slice(0, 60) });
  conversas.forEach(function (c) { c.addLabel(rotulo); });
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
  if (itens.length) enviar_(chave, { tipo: 'agenda', itens: itens.slice(0, 60) });
}
