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
  assert.equal(c.automatic_video_output.in_call_recording.b64_data, "/9j/4AAQSkZJRg==");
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
assert.equal(ultima.tokens_entrada, 1000);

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
  assert.ok(criacoes[0].corpo.automatic_video_output, "foto padrão vai junto");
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
// O relógio de Brasília chega à Claude
{
  const pedidoClaude = chamadas.filter((x) => x.url.includes("anthropic")).at(-1).corpo;
  assert.match(pedidoClaude.messages[0].content, /^Agora: .* \(horário de Brasília\)/);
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
