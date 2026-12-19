// Teste local do serviço: banco SQLite no lugar do D1, Recall e Claude simuladas.
// Uso: node test/teste-local.mjs
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import worker from "../src/index.js";

// ---- D1 simulado ----
const db = new DatabaseSync(":memory:");
class Stmt {
  constructor(sql) { this.sql = sql; this.args = []; }
  bind(...a) { this.args = a.map((v) => (typeof v === "boolean" ? Number(v) : v === undefined ? null : v)); return this; }
  async run() { const r = db.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
  async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
}
const D1 = { prepare: (s) => new Stmt(s), batch: async (ss) => Promise.all(ss.map((s) => s.run())) };

// ---- Ambiente ----
const segredoBytes = crypto.randomBytes(24);
const env = {
  DANTE_SILENCIO_MS: "0",
  DB: D1,
  PAINEL_SENHA: "senha-de-teste",
  RECALL_API_KEY: "rk",
  RECALL_WEBHOOK_SECRET: "whsec_" + segredoBytes.toString("base64"),
  ANTHROPIC_API_KEY: "ak",
  RECALL_REGION: "us-east-1",
};

// ---- fetch simulado ----
const chamadas = [];
let proximaDecisao = { decisao: "responder", motivo: "dúvida de conteúdo", resposta: "Ana, o Product Owner — dono do valor — maximiza o valor do produto." };
globalThis.fetch = async (url, op = {}) => {
  chamadas.push({ url: String(url), corpo: op.body ? JSON.parse(op.body) : null, headers: op.headers });
  if (String(url).includes("recall.ai/api/v1/bot/") && String(url).endsWith("/bot/"))
    return new Response(JSON.stringify({ id: "bot-123" }), { status: 201 });
  if (String(url).includes("/send_chat_message/")) return new Response("{}", { status: 200 });
  if (String(url).includes("/leave_call/")) return new Response("{}", { status: 200 });
  if (String(url).match(/\/bot\/bot-123\/$/))
    return new Response(JSON.stringify({ id: "bot-123", status_changes: [{ code: "joining_call" }, { code: "in_call_not_recording" }] }), { status: 200 });
  if (String(url).includes("api.anthropic.com") && JSON.parse(op.body || "{}").model?.includes("haiku")) {
    globalThis.chamadasTriagem = (globalThis.chamadasTriagem || 0) + 1;
    const txt = JSON.parse(op.body).messages[0].content;
    return new Response(JSON.stringify({ model: "claude-haiku-5-5", content: [{ type: "text", text: /de SP|parab/i.test(txt) ? "SOCIAL" : "ANALISAR" }], usage: { input_tokens: 80, output_tokens: 2 } }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && /Feche essa conversa/.test(JSON.stringify(JSON.parse(op.body).messages || []))) {
    globalThis.replicas = (globalThis.replicas || 0) + 1;
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "v2", name: "decidir", input: { decisao: "responder", motivo: "", resposta: "Faz todo sentido, Gino. E na prova lembre: a Meta da Sprint é o compromisso do Sprint Backlog." } }], usage: {} }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && /CHAMADO EM VOZ|ATALHO silencioso/.test(JSON.stringify(JSON.parse(op.body).messages || []))) {
    globalThis.pedidoMentorVoz = JSON.parse(op.body);
    globalThis.chamadasVoz = (globalThis.chamadasVoz || 0) + 1;
    if (globalThis.vozResposta) return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "v3", name: "decidir", input: { decisao: "responder", motivo: "", resposta: globalThis.vozResposta } }], usage: {} }), { status: 200 });
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "v1", name: "decidir", input: { decisao: "responder", motivo: "PRIVADO: tudo certo por aqui.", resposta: "O principal insight para mim foi que o Scrum Master cuida da eficácia do time — e não das tarefas. Ele serve ao time, à organização e ao Product Owner, e mede o seu sucesso pelo quanto o time melhora a cada Sprint." } }], usage: {} }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && /ACOMPANHAMENTO DA AULA/.test(JSON.stringify(JSON.parse(op.body).messages || []))) {
    globalThis.avaliacoesAula = (globalThis.avaliacoesAula || 0) + 1;
    globalThis.ultimoPedidoAula = JSON.parse(op.body);
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "i1", name: "intervir", input: { decisao: "publicar", texto: "🎯 Dica de prova: o Scrum Master é responsável pela eficácia do Scrum Team — não pela entrega." } }], usage: {} }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && (JSON.parse(op.body).tools || []).some((x) => x.name === "listar_reunioes")) {
    const corpo = JSON.parse(op.body);
    if (corpo.messages.length === 1) return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "b1", name: "buscar_trechos", input: { termos: "proposta BV" } }], usage: {} }), { status: 200 });
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "b2", name: "responder", input: { resposta: "Falamos da proposta do BV na reunião #1.", reunioes: [1] } }], usage: {} }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && /AVALIAÇÃO/.test(JSON.stringify(JSON.parse(op.body).messages || []))) {
    globalThis.avaliacoesDante = (globalThis.avaliacoesDante || 0) + 1;
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "c1", name: "contribuir", input: globalThis.proximaContribuicao || { modo: "nada" } }], usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 500 } }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && (JSON.parse(op.body).tools || []).some((x) => x.name === "responder")) {
    globalThis.chamadasDante = (globalThis.chamadasDante || 0) + 1;
    const deuPalavra = /CHAMADO[^"]*(pode falar|pode perguntar)/.test(JSON.parse(op.body).messages[0].content || "");
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "d1", name: "responder", input: { voz: "A proposta do BV sai na sexta — com o cronograma revisado.", chat: "Arquivo: Proposta_BV_v3.pdf", privado: "Atenção: o cliente pediu desconto ontem.", aprendizado: "A Thais cuida da agenda comercial.", usou_a_mao: deuPalavra } }], usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 500 } }), { status: 200 });
  }
  if (String(url).includes("api.anthropic.com") && (JSON.parse(op.body).tools || []).some((x) => x.name === "ata"))
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "a1", name: "ata", input: { ata: "## Resumo\nReunião interna.", aprendizados: ["O Victor cuida da Pionira."] } }], usage: { input_tokens: 50, output_tokens: 20 } }), { status: 200 });
  if (String(url).includes("api.elevenlabs.io")) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } });
  if (String(url).includes("api.anthropic.com"))
    return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "t1", name: "decidir", input: proximaDecisao }], usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 900 } }), { status: 200 });
  return new Response("não simulado", { status: 500 });
};

// ---- Auxiliares ----
const base = "https://zoom-mentor-ao-vivo.gino-bd3.workers.dev";
let cookie = "";
const pendentes = [];
const ctx = { waitUntil: (p) => pendentes.push(p) };
async function req(caminho, { method = "GET", corpo, headers = {} } = {}) {
  const r = await worker.fetch(new Request(base + caminho, { method, body: corpo ? JSON.stringify(corpo) : undefined, headers: { cookie, "content-type": "application/json", ...headers } }), env, ctx);
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, j };
}
function assinar(corpo, ts = Math.floor(Date.now() / 1000)) {
  const id = "msg_" + crypto.randomUUID();
  const sig = crypto.createHmac("sha256", segredoBytes).update(`${id}.${ts}.${corpo}`).digest("base64");
  return { "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": `v1,${sig}` };
}
async function chat(nome, texto, { to = "everyone", host = false, pid = 7, momento } = {}) {
  const ev = { event: "participant_events.chat_message", data: { data: { participant: { id: pid, name: nome, is_host: host }, timestamp: { absolute: momento || new Date().toISOString(), relative: 1 }, data: { text: texto, to } }, bot: { id: "bot-123", metadata: {} } } };
  const corpo = JSON.stringify(ev);
  const r = await worker.fetch(new Request(base + "/webhook/recall/", { method: "POST", body: corpo, headers: assinar(corpo) }), env, ctx);
  await Promise.all(pendentes.splice(0));
  return r.status;
}

// ---- Roteiro ----
let r = await req("/api/cursos");
assert.equal(r.status, 401, "sem login deve bloquear");
r = await req("/api/login", { method: "POST", corpo: { senha: "errada" } });
assert.equal(r.status, 401);
r = await req("/api/login", { method: "POST", corpo: { senha: "senha-de-teste" } });
assert.equal(r.status, 200); assert.ok(cookie.startsWith("mentor_sessao="));

r = await req("/api/estado"); assert.equal(r.j.chaves.recall, true);
r = await req("/api/cursos", { method: "POST", corpo: { nome: "Professional Scrum Product Owner", sigla: "pspo" } });
const cursoId = r.j.id; assert.ok(cursoId);
r = await req(`/api/cursos/${cursoId}`); assert.equal(r.j.curso.nome_robo, "Mentor Gino (IA)"); assert.equal(r.j.curso.modo, "inativo");

r = await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { zoom_link: "https://exemplo.com/x" } });
assert.equal(r.status, 400, "link que não é do Zoom deve ser recusado");
r = await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { zoom_link: "https://us02web.zoom.us/j/123456789?pwd=abc" } });
assert.equal(r.status, 200);
r = await req(`/api/cursos/${cursoId}/caderno`, { method: "PUT", corpo: { caderno: "# PSPO\nO Product Owner é responsável por maximizar o valor do produto." } });
assert.equal(r.j.tamanho > 10, true);

// Foto (JPEG em base64) e apresentação
r = await req(`/api/cursos/${cursoId}/foto`, { method: "PUT", corpo: { b64_data: "nao-jpeg" } });
assert.equal(r.status, 400);
r = await req(`/api/cursos/${cursoId}/foto`, { method: "PUT", corpo: { b64_data: "/9j/4AAQSkZJRg==" } });
assert.equal(r.status, 200);
r = await req(`/api/cursos/${cursoId}`); assert.equal(r.j.curso.tem_foto, true); assert.equal(r.j.curso.foto_b64, undefined);
assert.match(r.j.curso.mensagem_entrada_padrao, /Como falar comigo/);

r = await req(`/api/cursos/${cursoId}/entrar`, { method: "POST", corpo: {} });
assert.equal(r.status, 200, JSON.stringify(r.j)); const sessaoId = r.j.sessao_id;
{
  const c = chamadas.find((x) => x.url.endsWith("/bot/")).corpo;
  assert.equal(c.output_media.camera.kind, "webpage");
  assert.ok(/\/mentor\/agente\.html\?c=\d+&t=/.test(c.output_media.camera.config.url));
  assert.equal(c.variant.zoom, "web_4_core");
  assert.equal(c.automatic_video_output, undefined);
  assert.ok(c.chat.on_participant_join.exclude_host);
  assert.match(c.chat.on_bot_join.message, /Mentor Gino, assistente/);
}
const criar = chamadas.find((c) => c.url.endsWith("/bot/"));
assert.equal(criar.url, "https://us-east-1.recall.ai/api/v1/bot/");
assert.equal(criar.corpo.bot_name, "Mentor Gino (IA)");
assert.equal(criar.corpo.recording_config.realtime_endpoints[0].url, base + "/webhook/recall/");
assert.equal(criar.headers.Authorization, "Token rk");
r = await req(`/api/cursos/${cursoId}/entrar`, { method: "POST", corpo: {} });
assert.equal(r.status, 400, "não deve colocar dois robôs");

// Assinatura inválida
let st = (await worker.fetch(new Request(base + "/webhook/recall/", { method: "POST", body: "{}", headers: { "webhook-id": "x", "webhook-timestamp": String(Math.floor(Date.now() / 1000)), "webhook-signature": "v1,AAAA" } }), env, ctx)).status;
assert.equal(st, 401);

// Modo inativo: registra e não responde
assert.equal(await chat("Ana Souza", "O que faz o Product Owner?"), 200);
let msgs = (await req(`/api/sessoes/${sessaoId}/mensagens`)).j.mensagens;
assert.equal(msgs[0].decisao, "modo_inativo");
assert.equal(chamadas.filter((c) => c.url.includes("send_chat_message")).length, 0);
r = await req(`/api/cursos/${cursoId}`); assert.equal(r.j.sessoes[0].status, "ao_vivo", "mensagem recebida deve marcar ao vivo");

// Ativa
await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { modo: "ativo" } });
assert.equal(await chat("Ana Souza", "Quem maximiza o valor do produto?"), 200);
msgs = (await req(`/api/sessoes/${sessaoId}/mensagens`)).j.mensagens;
const ultima = msgs.at(-1);
assert.equal(ultima.decisao, "responder");
assert.ok(!/[—–]/.test(ultima.resposta), "sem travessão");
const envio = chamadas.filter((c) => c.url.includes("send_chat_message")).at(-1);
assert.equal(envio.corpo.to, "everyone");
assert.equal(ultima.tokens_entrada, 2000); // rascunho + revisão

// Repetição do mesmo evento (a Recall reenvia): não duplica
const momento = new Date().toISOString();
await chat("Bruno", "E o Scrum Master?", { momento });
await chat("Bruno", "E o Scrum Master?", { momento });
msgs = (await req(`/api/sessoes/${sessaoId}/mensagens`)).j.mensagens;
assert.equal(msgs.filter((m) => m.texto === "E o Scrum Master?").length, 1);

// Para o professor: no chat aberto, o robô fica em silêncio
proximaDecisao = { decisao: "professor", motivo: "certificado", resposta: "" };
const envAntesProf = chamadas.filter((c) => c.url.includes("send_chat_message")).length;
await chat("Carla Lima", "Quando sai o certificado?");
msgs = (await req(`/api/sessoes/${sessaoId}/mensagens`)).j.mensagens;
assert.equal(msgs.at(-1).decisao, "professor");
assert.equal(msgs.at(-1).resposta, null);
assert.equal(chamadas.filter((c) => c.url.includes("send_chat_message")).length, envAntesProf);

// Ignorar
proximaDecisao = { decisao: "ignorar", motivo: "cumprimento", resposta: "" };
const antes = chamadas.filter((c) => c.url.includes("send_chat_message")).length;
await chat("Davi", "Bom dia, pessoal!");
assert.equal(chamadas.filter((c) => c.url.includes("send_chat_message")).length, antes);

// Mensagem privada para o robô: resposta em privado
proximaDecisao = { decisao: "responder", motivo: "dúvida", resposta: "Eva, o Sprint Goal dá foco à Sprint." };
await chat("Eva", "Para que serve o Sprint Goal?", { to: "only_bot", pid: 99 });
assert.equal(chamadas.filter((c) => c.url.includes("send_chat_message")).at(-1).corpo.to, "99");

// Mensagem do próprio robô: não analisa
const qtdClaude = chamadas.filter((c) => c.url.includes("anthropic")).length;
await chat("Mentor Gino (IA)", "Olá! Eu sou o Mentor Gino (IA)...", { pid: 1 });
assert.equal(chamadas.filter((c) => c.url.includes("anthropic")).length, qtdClaude);

// Lista e CSV
r = await req("/api/cursos"); assert.equal(r.j.cursos[0].sessao_aberta_status, "ao_vivo"); assert.equal(r.j.cursos[0].respondidas, 3);
const csv = await worker.fetch(new Request(`${base}/api/sessoes/${sessaoId}/auditoria.csv`, { headers: { cookie } }), env, ctx);
assert.match(await csv.text(), /Quem maximiza o valor/);

// Tira o robô
r = await req(`/api/sessoes/${sessaoId}/sair`, { method: "POST" });
assert.equal(r.status, 200);
r = await req("/api/cursos"); assert.equal(r.j.cursos[0].sessao_aberta_status, null);

// Webhook de estado
await req(`/api/cursos/${cursoId}/entrar`, { method: "POST", corpo: {} });
const evs = { event: "bot.call_ended", data: { data: { code: "call_ended", sub_code: "call_ended_by_host" }, bot: { id: "bot-123" } } };
// (o bot-123 é reaproveitado pelo simulador; a sessão nova é a mais recente)
const corpoSt = JSON.stringify(evs);
st = (await worker.fetch(new Request(base + "/webhook/recall/", { method: "POST", body: corpoSt, headers: assinar(corpoSt) }), env, ctx)).status;
assert.equal(st, 200);

// Agendamento: recusa horário próximo, agenda dois horários, cancela um
r = await req(`/api/cursos/${cursoId}/agendar`, { method: "POST", corpo: { horario: new Date(Date.now() + 5 * 60000).toISOString() } });
assert.equal(r.status, 400, "menos de 10 minutos é recusado");
const t1 = new Date(Date.now() + 2 * 86400000).toISOString(), t2 = new Date(Date.now() + 3 * 86400000).toISOString();
r = await req(`/api/cursos/${cursoId}/agendar`, { method: "POST", corpo: { horarios: [t1, t2] } });
assert.equal(r.status, 200, JSON.stringify(r.j)); assert.equal(r.j.agendadas.length, 2);
{
  const criacoes = chamadas.filter((x) => x.url.endsWith("/bot/")).slice(-2);
  assert.equal(criacoes[0].corpo.join_at, t1);
  assert.equal(criacoes[0].corpo.automatic_leave.recording_permission_denied_timeout, 14400);
  assert.ok(criacoes[0].corpo.output_media, "câmera animada vai junto");
}
r = await req(`/api/cursos/${cursoId}/agendar`, { method: "POST", corpo: { horario: t1 } });
assert.equal(r.j.agendadas[0].repetida, true, "o mesmo horário não duplica");
r = await req(`/api/cursos/${cursoId}`);
const ags = r.j.sessoes.filter((x) => x.status === "agendada");
assert.equal(ags.length, 2, "duas entradas agendadas, sem sincronizar antes da hora");
r = await req("/api/cursos"); assert.equal(r.j.cursos[0].proxima_entrada, t1);
r = await req(`/api/sessoes/${ags[0].id}/cancelar`, { method: "POST" });
assert.equal(r.status, 200);
assert.ok(chamadas.some((x) => x.url.endsWith(`/bot/bot-123/`)));
// Trocar a câmera e renovar as entradas agendadas: cria a nova antes de apagar a antiga
{
  r = await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { avatar_animado: false } });
  assert.equal(r.status, 200);
  const antes = chamadas.length;
  r = await req(`/api/cursos/${cursoId}/renovar`, { method: "POST" });
  assert.equal(r.j.renovadas.filter((x) => x.bot_id).length, 1, "uma entrada renovada");
  const novas = chamadas.slice(antes);
  const iCria = novas.findIndex((x) => x.url.endsWith("/bot/") && x.metodo !== "DELETE");
  assert.ok(iCria >= 0 && novas[iCria].corpo.automatic_video_output && !novas[iCria].corpo.output_media, "volta para a foto");
  r = await req(`/api/cursos/${cursoId}/renovar`, { method: "POST" });
  assert.equal(r.j.renovadas.length, 0, "nada a renovar de novo");
  await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { avatar_animado: true } });
  r = await req(`/api/cursos/${cursoId}/renovar`, { method: "POST" });
  assert.equal(r.j.renovadas.filter((x) => x.avatar === "animado").length, 1, "volta para a animação");
}
// Acompanhar a aula pelo áudio: transcrição ligada e uma contribuição no chat a cada 3 minutos, no máximo
{
  r = await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { acompanhar_aula: true } });
  assert.equal(r.status, 200);
  r = await req(`/api/cursos/${cursoId}/renovar`, { method: "POST" });
  assert.equal(r.j.renovadas.filter((x) => x.config.startsWith("animado|audio|v2")).length, 1, "entrada agendada passa a acompanhar a aula");
  r = await req(`/api/cursos/${cursoId}/entrar`, { method: "POST", corpo: {} });
  const sidAula = r.j.sessao_id;
  const cria = chamadas.filter((x) => x.url.endsWith("/bot/")).at(-1).corpo;
  assert.ok(cria.recording_config.transcript?.provider?.elevenlabs_streaming, "transcrição ligada");
  assert.ok(cria.recording_config.realtime_endpoints[0].events.includes("transcript.data"), "recebe as falas");
  const fala = async (nome, texto, host, i) => {
    const ev = { event: "transcript.data", data: { data: { words: texto.split(" ").map((p, j) => ({ text: p, start_timestamp: { relative: j, absolute: new Date(Date.now() + i * 1000 + j).toISOString() } })), participant: { id: host ? 1 : 9, name: nome, is_host: host } }, bot: { id: "bot-123", metadata: {} } } };
    const corpo = JSON.stringify(ev);
    await worker.fetch(new Request(base + "/webhook/recall/", { method: "POST", body: corpo, headers: assinar(corpo) }), env, ctx);
    await Promise.all(pendentes.splice(0));
  };
  const antes = globalThis.avaliacoesAula || 0;
  const frases = ["Vamos falar do papel do Scrum Master.", "Ele não é gerente do time.", "Ele é responsável pela eficácia.", "Alguém já viu isso na prática?", "Eu já vi o SM virar secretário.", "Pois é, isso é comum.", "O guia fala em liderança que serve.", "Vamos ver o próximo ponto."];
  for (let i = 0; i < frases.length; i++) await fala(i === 4 ? "Ana Souza" : "Gino Terentim", frases[i], i !== 4, i);
  assert.equal((globalThis.avaliacoesAula || 0) - antes, 1, "avaliou uma vez depois de 8 falas");
  assert.match(globalThis.ultimoPedidoAula.messages[0].content, /ACOMPANHAMENTO DA AULA/);
  assert.match(globalThis.ultimoPedidoAula.messages[0].content, /\(professor\)/);
  const env2 = chamadas.filter((x) => x.url.includes("send_chat_message")).at(-1).corpo;
  assert.match(env2.message, /Dica de prova/);
  assert.ok(!/—/.test(env2.message), "sem travessão");
  for (let i = 0; i < 9; i++) await fala("Gino Terentim", `Mais uma fala ${i}.`, true, 20 + i);
  assert.equal((globalThis.avaliacoesAula || 0) - antes, 1, "respeita o intervalo");
  r = await req(`/api/cursos/${cursoId}`);
  assert.ok(r.j.eventos.some((e) => e.tipo === "intervencao_aula"), "registrado nos eventos");
  // Chamado em voz: "E aí, mentor..." vira fala em áudio tocada pela página da câmera
  {
    const urlCam = new URL(cria.output_media.camera.config.url);
    const cid = urlCam.searchParams.get("c"), tk = urlCam.searchParams.get("t");
    let px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala, null);
    assert.equal((await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=errado`)).status, 401, "token errado bloqueado");
    await fala("Gino Terentim", "E aí, mentor, qual foi o principal insight da aula para você?", true, 50);
    assert.match(JSON.stringify(globalThis.pedidoMentorVoz.messages[0].content), /CHAMADO EM VOZ/);
    assert.match(JSON.stringify(globalThis.pedidoMentorVoz.messages[0].content), /eficácia/);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.ok(px.j.fala && /insight/.test(px.j.fala.voz) && !/—/.test(px.j.fala.voz), "fala pronta, sem travessão");
    const falou = await req(`/api/mentor-agente/${cid}/falou/${px.j.fala.id}?t=${encodeURIComponent(tk)}`, { method: "POST" });
    assert.equal(falou.status, 200);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala, null, "não repete a fala");
    // Pergunta ao professor e réplica única
    globalThis.vozResposta = "Boa, Gino! Uma pegadinha clássica: o Sprint Backlog é dos Developers. E você, já viu time tratar a Meta da Sprint como lista de tarefas?";
    await fala("Gino Terentim", "E aí, mentor, traz uma dica pra turma", true, 60);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.ok(/\?$/.test(px.j.fala.voz), "terminou com pergunta");
    await req(`/api/mentor-agente/${cid}/falou/${px.j.fala.id}?t=${encodeURIComponent(tk)}`, { method: "POST" });
    await fala("Gino Terentim", "Já vi sim, muitas vezes, principalmente em times novos.", true, 61);
    assert.equal(globalThis.replicas, 1, "fechou a conversa com uma réplica");
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.ok(px.j.fala && /compromisso/.test(px.j.fala.voz), "réplica pronta");
    await req(`/api/mentor-agente/${cid}/falou/${px.j.fala.id}?t=${encodeURIComponent(tk)}`, { method: "POST" });
    await fala("Gino Terentim", "Então vamos seguir para o próximo tema.", true, 62);
    assert.equal(globalThis.replicas, 1, "não vira conversa longa");
    globalThis.vozResposta = null;
    // Recado de abertura: a mão sobe sozinha e o recado sai sem esperar o modelo
    const recado = "Gino, obrigado pela palavra. Um ajuste rápido de ontem: o livro é do Jeff Sutherland.";
    await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { recado_abertura: recado } });
    for (let k = 0; k < 4; k++) await fala("Gino Terentim", "Seguimos com o conteúdo de hoje, pessoal.", true, 63 + k);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.ok(px.j.mao && /ontem/.test(px.j.mao.tema), "mão levantada para o recado");
    const vozAntes = globalThis.chamadasVoz;
    await fala("Gino Terentim", "E aí, mentor, você levantou a mão, pode falar", true, 70);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala?.voz, recado, "falou o recado combinado");
    assert.equal(globalThis.chamadasVoz, vozAntes, "sem chamar o modelo");
    assert.equal(px.j.mao, null, "mão abaixada");
    // O recado não se repete na aula seguinte
    let cj = await req(`/api/cursos/${cursoId}/ajustes`);
    assert.equal(cj.j.recado, "", "recado apagado depois de dado");
    assert.ok(cj.j.ajustes.length >= 1, "recados reservados viram ajustes");
    // "Mentor, pare": cala na hora
    await req(`/api/mentor-agente/${cid}/falou/${px.j.fala.id}?t=${encodeURIComponent(tk)}`, { method: "POST" });
    globalThis.vozResposta = "Uma dica longa de prova sobre o Sprint Backlog e a Meta da Sprint para a turma inteira.";
    await fala("Gino Terentim", "E aí, mentor, traz outra dica", true, 80);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    const idFala = px.j.fala.id;
    await fala("Gino Terentim", "Mentor, pare.", true, 81);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=${idFala}&t=${encodeURIComponent(tk)}`);
    assert.ok(px.j.parar_ate >= idFala, "a página recebe a ordem de parar");
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala, null, "fala cancelada");
    globalThis.vozResposta = null;
    // Atalho do Stream Deck: tecla chama o mentor sem ninguém ouvir
    let at = await req(`/api/cursos/${cursoId}/atalhos`);
    assert.equal(at.j.atalhos.length, 0, "sem endereços antes de criar");
    at = await req(`/api/cursos/${cursoId}/atalhos`, { method: "POST", corpo: {} });
    assert.equal(at.j.atalhos.length, 7, "cinco comandos, o parar e a mão");
    const urlInsight = new URL(at.j.atalhos.find((a) => a.comando === "insight").url);
    assert.equal((await req(urlInsight.pathname + "?k=errado")).status, 401, "token do atalho conferido");
    const ped = await req(urlInsight.pathname + urlInsight.search);
    assert.equal(ped.j.estado, "preparando", "atalho aceito");
    await Promise.all(pendentes.splice(0));
    assert.match(JSON.stringify(globalThis.pedidoMentorVoz.messages[0].content), /ATALHO silencioso/);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=${idFala}&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala?.origem, "atalho", "a página sabe que veio do atalho (aviso verde)");
    assert.equal((await req(urlInsight.pathname + urlInsight.search)).j.estado, "ocupado", "não empilha falas");
    const urlPare = new URL(at.j.atalhos.find((a) => a.comando === "pare").url);
    assert.equal((await req(urlPare.pathname + urlPare.search)).j.estado, "parou");
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=${idFala}&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala, null, "tecla de parar cancela a fala");
    // Tecla "Levantar a mão": a mão sobe na hora; ao dar a palavra, ele fala o que preparou sem nova espera
    assert.equal(at.j.atalhos.at(-1).comando, "mao", "mão depois do Parar");
    const urlMao = new URL(at.j.atalhos.find((a) => a.comando === "mao").url);
    globalThis.vozResposta = "Obrigado pela palavra, Gino. Um alerta para a turma: o Sprint Goal é o compromisso do Sprint Backlog.";
    const pm = await req(urlMao.pathname + urlMao.search);
    await Promise.all(pendentes.splice(0));
    assert.equal(pm.j.estado, "preparando");
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=${idFala}&t=${encodeURIComponent(tk)}`);
    assert.ok(px.j.mao, "mão levantada pelo atalho");
    assert.ok(chamadas.some((x) => x.url.includes("send_chat_message") && /levantou a mão/.test(x.corpo?.message || "")), "aviso no chat");
    assert.equal((await req(urlMao.pathname + urlMao.search)).j.estado, "mao_levantada", "não levanta duas vezes");
    const antesVoz = globalThis.chamadasVoz;
    await fala("Gino Terentim", "Pode falar, mentor, o que você tem a dizer?", true, 90);
    px = await req(`/api/mentor-agente/${cid}/proxima?depois=${idFala}&t=${encodeURIComponent(tk)}`);
    assert.equal(px.j.fala?.voz, globalThis.vozResposta, "fala o que preparou");
    assert.equal(globalThis.chamadasVoz, antesVoz, "sem nova chamada ao modelo");
    assert.equal(px.j.mao, null, "mão abaixada");
    globalThis.vozResposta = null;
    // Endereço simples sem chave: só depois de liberar o computador
    assert.equal((await req("/atalho/pare", { headers: { "cf-connecting-ip": "200.1.1.1" } })).status, 401, "computador não liberado");
    await req(`/api/cursos/${cursoId}/atalhos_liberar`, { method: "POST", corpo: {}, headers: { "cf-connecting-ip": "200.1.1.9" } });
    const simples = await req("/atalho/pare", { headers: { "cf-connecting-ip": "2804::1" } });
    assert.equal(simples.j.estado, "parou", "primeiro toque após liberar registra o Stream Deck");
    assert.equal((await req("/atalho/pare", { headers: { "cf-connecting-ip": "2804::1" } })).j.estado, "parou", "continua liberado");
  }
  await req(`/api/sessoes/${sidAula}/sair`, { method: "POST" });
  await req(`/api/cursos/${cursoId}`, { method: "PATCH", corpo: { acompanhar_aula: false } });
}
// O relógio de Brasília chega à Claude
{
  const pedidoClaude = chamadas.filter((x) => x.url.includes("anthropic")).at(-1).corpo;
  const conteudo = pedidoClaude.messages[0].content;
  assert.match(typeof conteudo === "string" ? conteudo : conteudo.map((c) => c.text).join("\n"), /Agora: .* \(horário de Brasília\)/);
  assert.match(pedidoClaude.system[0].text, /INSTRUÇÕES DO AGENTE/);
}

// Exclusão: recusa com o robô na reunião e com sigla errada; exclui tudo depois
r = await req(`/api/cursos/${cursoId}/entrar`, { method: "POST", corpo: {} });
const sessaoAberta = r.j.sessao_id;
r = await req(`/api/cursos/${cursoId}`, { method: "DELETE", corpo: { confirmacao: "PSPO" } });
assert.equal(r.status, 400, "robô na reunião bloqueia a exclusão");
r = await req(`/api/sessoes/${sessaoAberta}/sair`, { method: "POST" });
r = await req(`/api/cursos/${cursoId}`, { method: "DELETE", corpo: { confirmacao: "errada" } });
assert.equal(r.status, 400, "sigla errada bloqueia a exclusão");
r = await req(`/api/cursos/${cursoId}`, { method: "DELETE", corpo: { confirmacao: "pspo" } });
assert.equal(r.status, 200, JSON.stringify(r.j));
r = await req("/api/cursos"); assert.equal(r.j.cursos.length, 0);
assert.equal((await req(`/api/sessoes/${sessaoId}/mensagens`)).status, 404);

console.log("Todos os testes passaram.");
console.log("Chamadas simuladas:", chamadas.map((c) => c.url.replace(/https:\/\/[^/]+/, "")).join("  |  "));

// Leitura tolerante: aspas sem escape dentro da resposta
{
  const { lerDecisaoTolerante } = await import("../src/index.js").then((m) => m._teste);
  const r = lerDecisaoTolerante('{"decisao": "responder", "motivo": "teste", "resposta": "Boa pergunta, e o "mito ou fato" vem às 21h48."}');
  assert.equal(r.decisao, "responder");
  assert.match(r.resposta, /"mito ou fato" vem às 21h48\./);
  console.log("Leitura tolerante ok.");
}

// Filtro de mensagens triviais
{
  const { mensagemTrivial } = await import("../src/index.js").then((m) => m._teste);
  for (const t of ["3", "M", "f", "ok!", "Boa noite", "kkkk", "👏👏", "Fato."]) assert.equal(mensagemTrivial(t), true, t);
  for (const t of ["3 ou 4?", "O que é DCAP?", "Mito ou fato: Deming criou o PDCA?", "oi, mentor"]) assert.equal(mensagemTrivial(t), false, t);
  console.log("Filtro de triviais ok.");
}

{
  const { precisaDoModeloPrincipal } = await import("../src/index.js").then((m) => m._teste);
  const ok = (c, m) => { if (!c) { console.error("FALHOU:", m); process.exit(1); } };
  ok(!precisaDoModeloPrincipal({ texto: "O que é DCAP?" }), "pergunta comum passa pela triagem");
  ok(precisaDoModeloPrincipal({ texto: "mentor me explica o pdca" }), "menção ao mentor vai direto");
  ok(precisaDoModeloPrincipal({ texto: "@Mentor Gino (IA) onde fica o material?" }), "@Mentor vai direto");
  ok(!precisaDoModeloPrincipal({ texto: "Boa noite, Gino!" }), "cumprimento ao Gino passa pela triagem");
  ok(precisaDoModeloPrincipal({ texto: "oi", destino: "bot" }), "privada vai direto");
  ok(!precisaDoModeloPrincipal({ texto: "Boa noite, falando de SP" }), "cumprimento passa pela triagem");
  console.log("Triagem ok.");
}

{
  const { pareceDuvida } = await import("../src/index.js").then((m) => m._teste);
  const ok = (c, m) => { if (!c) { console.error("FALHOU:", m); process.exit(1); } };
  for (const x of ["facilitar", "cultura de experimentação", "Irão chegar todos juntos", "eu tenho", "Primeira vez", "segurança pra errar"]) ok(!pareceDuvida(x), "não é dúvida: " + x);
  for (const x of ["Como diagnosticar um problemas", "Vamos ter acesso ao conteúdo gravado", "origem do problema?", "Qual a diferença entre PDCA e DCAP"]) ok(pareceDuvida(x), "parece dúvida: " + x);
  console.log("Filtro de dúvidas ok.");
}

// ---- Dante nas reuniões ----
{
  const ok = (c, m) => { if (!c) { console.error("FALHOU:", m); process.exit(1); } };
  let x = await req("/api/dante/reunioes", { method: "POST", corpo: { titulo: "Interna", link: "https://example.com/x" } });
  ok(x.status === 400, "link inválido recusado");
  x = await req("/api/dante/reunioes", { method: "POST", corpo: { titulo: "Interna", link: "https://meet.google.com/abc-defg-hij", dossie: "Pauta: BV" } });
  ok(x.j.ok && x.j.id, "reunião criada");
  const rid = x.j.id;
  const criar = chamadas.filter((c) => c.url.endsWith("/bot/")).at(-1).corpo;
  ok(criar.output_media.camera.config.url.includes("/dante/agente.html?r="), "câmera é a página do avatar");
  ok(criar.recording_config.transcript.provider.elevenlabs_streaming, "transcrição pela ElevenLabs");
  const urlWebhook = criar.recording_config.realtime_endpoints[0].url;
  const tk = new URL(urlWebhook).searchParams.get("t");
  // Token errado é recusado
  let w = await worker.fetch(new Request(base + `/webhook/dante/?r=${rid}&t=errado`, { method: "POST", body: "{}" }), env, ctx);
  ok(w.status === 401, "token errado recusado");
  const fala = async (nome, pid, texto) => {
    const ev = { event: "transcript.data", data: { data: { words: texto.split(" ").map((p, i) => ({ text: p, start_timestamp: { relative: i, absolute: new Date(Date.now() + i).toISOString() } })), participant: { id: pid, name: nome, is_host: pid === 1 } }, bot: { id: "bot-123" } } };
    const r = await worker.fetch(new Request(urlWebhook, { method: "POST", body: JSON.stringify(ev), headers: { "content-type": "application/json" } }), env, ctx);
    return r.status;
  };
  ok((await fala("Gino Terentim", 1, "Bom dia a todos, vamos começar.")) === 200, "fala gravada");
  ok((await fala("Thais Massini", 2, "A agenda está fechada.")) === 200, "fala 2");
  ok((await fala("Dante (IA)", 9, "Dante falando sozinho")) === 200, "própria voz ignorada");
  const antesDante = globalThis.chamadasDante || 0;
  await fala("Gino Terentim", 1, "Dante, quando sai a proposta do BV?");
  await Promise.all(pendentes.splice(0));
  ok((globalThis.chamadasDante || 0) === antesDante + 1, "Dante pensou uma vez");
  let det = await req(`/api/dante/reunioes/${rid}`);
  ok(det.j.falas.length === 3, "três falas (sem a do próprio Dante): " + det.j.falas.length);
  ok(det.j.reuniao.gino_participante === "1", "identificou o Gino");
  const it = det.j.intervencoes[0];
  ok(it.status === "pronta" && !/—/.test(it.voz), "intervenção pronta e sem travessão: " + JSON.stringify(it));
  const envios = chamadas.filter((c) => c.url.includes("send_chat_message"));
  ok(envios.some((c) => c.corpo.to === "everyone" && /Proposta_BV/.test(c.corpo.message)), "chat para todos");
  ok(envios.some((c) => c.corpo.to === "1" && /desconto/.test(c.corpo.message)), "privado para o Gino");
  // Página do avatar
  let a = await req(`/api/dante-agente/${rid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
  ok(a.j.intervencao && a.j.intervencao.id === it.id, "avatar recebe a fala");
  a = await req(`/api/dante-agente/${rid}/audio/${it.id}?t=${encodeURIComponent(tk)}`);
  ok(a.status !== 200, "sem chave da ElevenLabs, sem áudio");
  env.ELEVENLABS_API_KEY = "xi"; await req("/api/dante/config", { method: "PUT", corpo: { voz_id: "voz1" } });
  const ra = await worker.fetch(new Request(base + `/api/dante-agente/${rid}/audio/${it.id}?t=${encodeURIComponent(tk)}`), env, ctx);
  ok(ra.status === 200 && ra.headers.get("content-type") === "audio/mpeg", "áudio da fala");
  await req(`/api/dante-agente/${rid}/falou/${it.id}?t=${encodeURIComponent(tk)}`, { method: "POST" });
  a = await req(`/api/dante-agente/${rid}/proxima?depois=0&t=${encodeURIComponent(tk)}`);
  ok(!a.j.intervencao, "fala não se repete");
  a = await req(`/api/dante-agente/${rid}/proxima?depois=0&t=errado`);
  ok(a.status === 401, "avatar com token errado");
  // Aprendizado proposto, aprovar
  let est = await req("/api/dante/estado");
  const prop = est.j.aprendizados.find((p) => p.status === "proposto");
  ok(prop, "aprendizado proposto");
  await req(`/api/dante/aprendizados/${prop.id}`, { method: "PATCH", corpo: { status: "aprovado" } });
  est = await req("/api/dante/estado");
  ok(est.j.aprendizados.find((p) => p.id === prop.id).status === "aprovado", "aprovado");
  // Sair e ata
  await req(`/api/dante/reunioes/${rid}/sair`, { method: "POST" });
  await Promise.all(pendentes.splice(0));
  det = await req(`/api/dante/reunioes/${rid}`);
  ok(det.j.reuniao.status === "encerrada" && /Resumo/.test(det.j.reuniao.ata || ""), "ata gerada ao sair");
  ok(!("token" in det.j.reuniao), "token não vaza para o painel");

  // Iniciativa própria: mão levantada
  x = await req("/api/dante/reunioes", { method: "POST", corpo: { titulo: "Mão", link: "https://meet.google.com/abc-defg-hij" } });
  const rid2 = x.j.id;
  const criar2 = chamadas.filter((c) => c.url.endsWith("/bot/")).at(-1).corpo;
  const url2 = criar2.recording_config.realtime_endpoints[0].url;
  const tk2 = new URL(url2).searchParams.get("t");
  let seq = 0;
  const fala2 = async (nome, pid, texto) => {
    seq++;
    const ev = { event: "transcript.data", data: { data: { words: texto.split(" ").map((p, i) => ({ text: p, start_timestamp: { relative: i, absolute: new Date(Date.now() + seq * 1000 + i).toISOString() } })), participant: { id: pid, name: nome } }, bot: { id: "bot-123" } } };
    await worker.fetch(new Request(url2, { method: "POST", body: JSON.stringify(ev), headers: { "content-type": "application/json" } }), env, ctx);
    await Promise.all(pendentes.splice(0));
  };
  globalThis.proximaContribuicao = { modo: "mao", tema: "o prazo da proposta da Câmara", voz: "A proposta da Câmara vence na sexta, e a versão seis já está pronta." };
  const av0 = globalThis.avaliacoesDante || 0;
  await fala2("Gino Terentim", 1, "Vamos falar da Câmara.");
  await fala2("Thais Massini", 2, "Ainda falta revisar.");
  await fala2("Gino Terentim", 1, "Quando precisamos enviar?");
  ok((globalThis.avaliacoesDante || 0) === av0, "não avalia com pouca conversa");
  await fala2("Thais Massini", 2, "Não lembro o prazo.");
  ok((globalThis.avaliacoesDante || 0) === av0 + 1, "avaliou uma vez");
  await fala2("Gino Terentim", 1, "Vamos verificar.");
  ok((globalThis.avaliacoesDante || 0) === av0 + 1, "não avalia de novo antes de um minuto");
  let e2 = chamadas.filter((c) => c.url.includes("send_chat_message")).at(-1).corpo;
  ok(/✋/.test(e2.message) && /Câmara/.test(e2.message), "sinal de mão no chat");
  a = await req(`/api/dante-agente/${rid2}/proxima?depois=0&t=${encodeURIComponent(tk2)}`);
  ok(a.j.mao && /Câmara/.test(a.j.mao.tema) && !a.j.intervencao, "avatar mostra a mão sem falar");
  det = await req(`/api/dante/reunioes/${rid2}`);
  ok(det.j.reuniao.mao_ativa && det.j.intervencoes[0].status === "mao_levantada", "painel vê a mão");
  // Chamado sobre outro assunto: responde e a mão continua levantada
  await fala2("Thais Massini", 2, "Dante, quem cuida da agenda comercial?");
  det = await req(`/api/dante/reunioes/${rid2}`);
  ok(det.j.reuniao.mao_ativa, "chamado sobre outro assunto não baixa a mão");
  a = await req(`/api/dante-agente/${rid2}/proxima?depois=0&t=${encodeURIComponent(tk2)}`);
  ok(a.j.intervencao && a.j.mao, "responde na hora, sem levantar a mão, e a mão segue levantada");
  await req(`/api/dante-agente/${rid2}/falou/${a.j.intervencao.id}?t=${encodeURIComponent(tk2)}`, { method: "POST" });
  const corpoAntes = chamadas.filter((c) => c.url.includes("anthropic")).length;
  await fala2("Gino Terentim", 1, "Dante, pode falar.");
  const pedido = chamadas.filter((c) => c.url.includes("anthropic")).slice(corpoAntes).map((c) => JSON.stringify(c.corpo)).join(" ");
  ok(/mão levantada/.test(pedido) && /versão seis/.test(pedido), "o chamado leva a contribuição preparada");
  det = await req(`/api/dante/reunioes/${rid2}`);
  ok(!det.j.reuniao.mao_ativa && det.j.intervencoes.some((i) => i.status === "mao_atendida"), "mão baixada depois de falar");
  a = await req(`/api/dante-agente/${rid2}/proxima?depois=0&t=${encodeURIComponent(tk2)}`);
  a = await req(`/api/dante-agente/${rid2}/proxima?depois=${a.j.intervencao ? 0 : 0}&t=${encodeURIComponent(tk2)}`);
  ok(!a.j.mao && a.j.intervencao, "avatar fala e baixa a mão");
  // Pergunta para aprender: mão com outro aviso
  x = await req("/api/dante/reunioes", { method: "POST", corpo: { titulo: "Pergunta", link: "https://meet.google.com/abc-defg-hij" } });
  const rid3 = x.j.id;
  const url3 = chamadas.filter((c) => c.url.endsWith("/bot/")).at(-1).corpo.recording_config.realtime_endpoints[0].url;
  globalThis.proximaContribuicao = { modo: "pergunta", tema: "o público do MBA", voz: "Gino, posso perguntar quem é o público principal da Turma 2?" };
  for (const [i, t] of ["Vamos ao MBA.", "A Turma 2 abre em março.", "Precisamos divulgar.", "Ainda falta definir o público."].entries()) {
    const ev = { event: "transcript.data", data: { data: { words: t.split(" ").map((p, j) => ({ text: p, start_timestamp: { relative: j, absolute: new Date(Date.now() + 90000 + i * 1000 + j).toISOString() } })), participant: { id: 1 + (i % 2), name: i % 2 ? "Thais Massini" : "Gino Terentim" } }, bot: { id: "bot-123" } } };
    await worker.fetch(new Request(url3, { method: "POST", body: JSON.stringify(ev), headers: { "content-type": "application/json" } }), env, ctx);
    await Promise.all(pendentes.splice(0));
  }
  e2 = chamadas.filter((c) => c.url.includes("send_chat_message")).at(-1).corpo;
  ok(/Tenho uma pergunta/.test(e2.message) && /pode perguntar/.test(e2.message), "aviso de pergunta no chat");
  det = await req(`/api/dante/reunioes/${rid3}`);
  ok(det.j.reuniao.mao_tipo === "pergunta" && /Pergunta do Dante/.test(det.j.intervencoes[0].pergunta), "pergunta registrada");
  {
    const antesIA = chamadas.filter((c) => c.url.includes("anthropic")).length;
    const ev = { event: "transcript.data", data: { data: { words: "Dante, abaixe a mão, por favor.".split(" ").map((p, j) => ({ text: p, start_timestamp: { relative: j, absolute: new Date(Date.now() + 200000 + j).toISOString() } })), participant: { id: 1, name: "Gino Terentim" } }, bot: { id: "bot-123" } } };
    await worker.fetch(new Request(url3, { method: "POST", body: JSON.stringify(ev), headers: { "content-type": "application/json" } }), env, ctx);
    await Promise.all(pendentes.splice(0));
    det = await req(`/api/dante/reunioes/${rid3}`);
    ok(!det.j.reuniao.mao_ativa, "\"Dante, abaixe a mão\" baixa a mão");
    ok(chamadas.filter((c) => c.url.includes("anthropic")).length === antesIA, "sem chamada ao modelo para baixar a mão");
  }
  // Desligado no painel: não avalia
  await req("/api/dante/config", { method: "PUT", corpo: { proativo: "nao" } });
  est = await req("/api/dante/estado");
  ok(est.j.config.proativo === "nao", "iniciativa desligada");
  await req("/api/dante/config", { method: "PUT", corpo: { proativo: "sim" } });
  r = await req(`/api/dante/reunioes/${rid2}/baixar_mao`, { method: "POST" });
  ok(r.j.ok, "baixar a mão pelo painel");
  // Arquivo, busca com IA e API externa
  let arq = await req("/api/dante/arquivo?q=proposta");
  ok(arq.j.reunioes.some((x) => x.id === rid) && arq.j.reunioes.find((x) => x.id === rid).participantes.includes("Thais Massini"), "arquivo encontra pelo assunto, com participantes");
  arq = await req("/api/dante/arquivo?participante=Thais");
  ok(arq.j.reunioes.length >= 1, "arquivo encontra pelo participante");
  arq = await req("/api/dante/arquivo?q=inexistentexyz");
  ok(arq.j.reunioes.length === 0, "busca vazia");
  const pq = await req("/api/dante/pesquisar", { method: "POST", corpo: { pergunta: "Onde falamos da proposta do BV?" } });
  ok(pq.j.ok && /BV/.test(pq.j.resposta) && pq.j.reunioes[0].id === 1, "pergunte às reuniões");
  const tr = await worker.fetch(new Request(base + `/api/dante/reunioes/${rid}/transcricao`, { headers: { cookie } }), env, ctx);
  const trTxt = await tr.text();
  ok(tr.status === 200 && /Transcrição completa/.test(trTxt) && /proposta do BV/.test(trTxt), "baixar transcrição");
  let ex = await worker.fetch(new Request(base + "/api/dante-externo/reunioes"), env, ctx);
  ok(ex.status === 401, "API externa sem chave");
  ex = await worker.fetch(new Request(base + "/api/dante-externo/openapi.json"), env, ctx);
  ok(ex.status === 200 && (await ex.json()).paths["/pesquisar"], "especificação pública");
  const ch = await req("/api/dante/chave_externa", { method: "POST" });
  ok(/^dante_/.test(ch.j.chave), "chave gerada");
  ex = await worker.fetch(new Request(base + "/api/dante-externo/reunioes?q=BV", { headers: { authorization: `Bearer ${ch.j.chave}` } }), env, ctx);
  const exj = await ex.json();
  ok(ex.status === 200 && exj.reunioes.length >= 1, "API externa lista");
  ex = await worker.fetch(new Request(base + `/api/dante-externo/reunioes/${rid}`, { headers: { authorization: `Bearer ${ch.j.chave}` } }), env, ctx);
  const exd = await ex.json();
  ok(exd.reuniao.transcricao.includes("proposta do BV") && !("token" in exd.reuniao), "API externa detalhe sem token");
  const ch2 = await req("/api/dante/chave_externa", { method: "POST" });
  ex = await worker.fetch(new Request(base + "/api/dante-externo/reunioes", { headers: { authorization: `Bearer ${ch.j.chave}` } }), env, ctx);
  ok(ex.status === 401 && ch2.j.chave !== ch.j.chave, "chave antiga invalidada");
  // Sugestões de evolução
  await req("/api/dante/sugestoes", { method: "POST", corpo: { texto: "Ler o CRM antes de reuniões comerciais." } });
  const sg = await req("/api/dante/sugestoes");
  ok(sg.j.sugestoes.some((x) => x.status === "aprovada"), "sugestão do Gino entra aprovada");
  console.log("Dante ok (com mão levantada, arquivo, busca e API).");
}

// Reunião a sós com o Gino: tudo o que ele diz é com o Dante.
{
  const { aSosComGino } = await import("../src/dante.js");
  const cfg = { nome_robo: "Dante", gino_nome: "Gino" };
  const so = { presentes: JSON.stringify({ "1": "Gino Terentim", "2": "Dante" }) };
  assert.equal(aSosComGino(so, { id: 1, name: "Gino Terentim" }, cfg), true);
  const tres = { presentes: JSON.stringify({ "1": "Gino Terentim", "2": "Dante", "3": "Thais Massini" }) };
  assert.equal(aSosComGino(tres, { id: 1, name: "Gino Terentim" }, cfg), false);
  const outro = { presentes: JSON.stringify({ "3": "Thais Massini", "2": "Dante" }) };
  assert.equal(aSosComGino(outro, { id: 3, name: "Thais Massini" }, cfg), false);
  assert.equal(aSosComGino({ presentes: null }, { id: 1, name: "Gino Terentim" }, cfg), false);
  const comNotetaker = { presentes: JSON.stringify({ "1": "Gino Terentim", "2": "Dante", "4": "Read.ai meeting notes" }) };
  assert.equal(aSosComGino(comNotetaker, { id: 1, name: "Gino Terentim" }, cfg), true);
  console.log("Dante a sós ok");
}

// E-mails do Dante: triagem, aviso no celular, autonomia por tema, aprovação e envio pelo Apps Script.
{
  const anterior = globalThis.fetch;
  const avisos = [];
  let acordou = 0;
  let triagemSim = { importante: true, tema: "Materiais, arquivos e links", resumo: "A Thais pede o link dos slides do Encontro 4.", pedido: "Mandar o link dos slides", prazo: "hoje", pendencia: "Enviar o link dos slides do Encontro 4 à Thais", resposta: "Oi, Thais. Segue o link dos slides. Dante · Operações · Gino Terentim", sensivel: false, nivel_sugerido: 5, justificativa_nivel: "É material já publicado." };
  globalThis.fetch = async (url, op = {}) => {
    const u = String(url);
    if (u === "https://ntfy.sh/") { avisos.push(JSON.parse(op.body)); return new Response("{}", { status: 200 }); }
    if (u.startsWith("https://script.google.com/")) { acordou++; return new Response("ok", { status: 200 }); }
    if (u.includes("api.anthropic.com") && (JSON.parse(op.body).tools || []).some((x) => x.name === "triar_email"))
      return new Response(JSON.stringify({ model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "e1", name: "triar_email", input: triagemSim }], usage: { input_tokens: 100, output_tokens: 50 } }), { status: 200 });
    return anterior(url, op);
  };
  let r = await req("/api/dante/chave_entrada", { method: "POST" });
  const chaveScript = r.j.chave;
  r = await req("/api/dante/email/ntfy", { method: "POST" });
  assert.match(r.j.topico, /^dante-[a-z0-9]{8,}$/);
  r = await req("/api/dante/email/config", { method: "PUT", corpo: { webapp_url: "https://script.google.com/macros/s/AKfy_teste-1/exec", temas: [{ tema: "Materiais, arquivos e links", nivel: 4 }, { tema: "Financeiro, contratos e pessoas", nivel: 7 }] } });
  assert.equal(r.j.temas.find((t) => t.tema === "Financeiro, contratos e pessoas").teto, 1, "financeiro tem teto 1");
  const entregar = (itens) => worker.fetch(new Request(base + "/api/dante/entrada", { method: "POST", body: JSON.stringify({ tipo: "email", itens }), headers: { "x-dante-chave": chaveScript, "content-type": "application/json" } }), env, ctx);
  const agoraIso = new Date().toISOString();
  // Nível 4, remetente da empresa: resposta pronta, com botão de aprovar.
  await entregar([{ id: "m1", conversa: "c1", de: "Thais Massini <thais@ginoterentim.com>", para: "dante.ginoterentim@gmail.com", assunto: "Slides do Encontro 4", data: agoraIso, texto: "Dante, me manda o link dos slides?" }]);
  await Promise.all(pendentes.splice(0));
  assert.equal(avisos.length, 1, "um aviso no celular");
  assert.match(avisos[0].message, /Deixei a resposta pronta/);
  assert.match(avisos[0].message, /nível 5/, "diz a autonomia que acha que pode ter");
  const botao = avisos[0].actions.find((a) => a.label === "Enviar a resposta");
  assert.ok(botao, "botão de aprovar");
  r = await req("/api/dante/acoes", { headers: { "x-dante-chave": chaveScript } });
  assert.equal(r.j.acoes.length, 0, "nada na fila antes da aprovação");
  const aprov = new URL(botao.url);
  r = await req(aprov.pathname + aprov.search, { method: "POST", headers: { accept: "application/json" } });
  assert.equal(r.j.ok, true);
  r = await req(aprov.pathname + aprov.search.replace(/k=[^&]+/, "k=errado"), { method: "POST" });
  assert.equal(r.status, 401, "token errado não aprova");
  await Promise.all(pendentes.splice(0));
  assert.ok(acordou >= 1, "aprovação acorda o Apps Script");
  r = await req("/api/dante/acoes", { headers: { "x-dante-chave": chaveScript } });
  assert.equal(r.j.acoes.length, 1);
  assert.equal(r.j.acoes[0].email_id, "m1");
  r = await req("/api/dante/acoes/feito", { method: "POST", corpo: { id: r.j.acoes[0].id, ok: true }, headers: { "x-dante-chave": chaveScript } });
  await Promise.all(pendentes.splice(0));
  assert.match(avisos.at(-1).title, /Resposta enviada/);
  // Remetente de fora: no máximo sugere, nunca responde.
  avisos.length = 0;
  await entregar([{ id: "m2", conversa: "c2", de: "Cliente <alguem@cliente.com.br>", assunto: "Proposta", data: agoraIso, texto: "Podem mandar a proposta?" }]);
  await Promise.all(pendentes.splice(0));
  assert.match(avisos[0].message, /Sugiro a resposta/);
  assert.equal((avisos[0].actions || []).length, 0, "sem botão de envio para gente de fora");
  // Assunto sensível: sempre nível 1, mesmo com o tema em 7.
  avisos.length = 0;
  triagemSim = { ...triagemSim, tema: "Financeiro, contratos e pessoas", sensivel: true };
  await entregar([{ id: "m3", conversa: "c3", de: "Gino <gino@ginoterentim.com>", assunto: "Nota fiscal", data: agoraIso, texto: "Dante, paga a nota?" }]);
  await Promise.all(pendentes.splice(0));
  assert.match(avisos[0].message, /Só avisei você/);
  // E-mail antigo (primeira entrega) e o do próprio Dante não viram aviso.
  avisos.length = 0;
  await entregar([{ id: "m4", de: "thais@ginoterentim.com", assunto: "Antigo", data: new Date(Date.now() - 86400000).toISOString(), texto: "x" }, { id: "m5", de: "dante.ginoterentim@gmail.com", assunto: "Re: Slides", data: agoraIso, texto: "y" }]);
  await Promise.all(pendentes.splice(0));
  assert.equal(avisos.length, 0);
  // Push do Gmail: só acorda o Apps Script.
  const antes = acordou;
  await env.DB.prepare("UPDATE dante_config SET valor = '0' WHERE chave = 'webapp_acordado_em'").run();
  r = await req("/api/dante/gmail-push", { method: "POST", corpo: { message: { data: "e30=" } } });
  assert.equal(r.status, 204);
  await Promise.all(pendentes.splice(0));
  assert.equal(acordou, antes + 1);
  globalThis.fetch = anterior;
  console.log("E-mails do Dante ok (aviso, autonomia, aprovação, fila e push)");
}

// Leitura que ficou pela metade é retomada pelo cron.
{
  const anterior = globalThis.fetch;
  const avisos = [];
  globalThis.fetch = async (url, op = {}) => {
    const u = String(url);
    if (u === "https://ntfy.sh/") { avisos.push(JSON.parse(op.body)); return new Response("{}", { status: 200 }); }
    if (u.startsWith("https://script.google.com/")) return new Response("ok", { status: 200 });
    if (u.includes("api.anthropic.com") && (JSON.parse(op.body).tools || []).some((x) => x.name === "triar_email"))
      return new Response(JSON.stringify({ content: [{ type: "tool_use", id: "e9", name: "triar_email", input: { importante: true, tema: "Outros", resumo: "Teste.", pedido: "", prazo: "", pendencia: "", resposta: "", sensivel: false, nivel_sugerido: 2, justificativa_nivel: "x" } }], usage: {} }), { status: 200 });
    return anterior(url, op);
  };
  const velho = new Date(Date.now() - 5 * 60000).toISOString();
  await env.DB.prepare("INSERT INTO dante_emails (id, de, assunto, data, texto, confiavel, recebido_em, triado_em) VALUES ('m9', 'gino@ginoterentim.com', 'Parado', ?, 'x', 1, ?, ?)").bind(velho, velho, velho).run();
  const { retomarTriagens } = await import("../src/dante.js");
  await retomarTriagens(env);
  assert.equal(avisos.length, 1, "aviso enviado na retomada");
  await retomarTriagens(env);
  assert.equal(avisos.length, 1, "não repete");
  globalThis.fetch = anterior;
  console.log("Retomada da leitura de e-mail ok");
}
