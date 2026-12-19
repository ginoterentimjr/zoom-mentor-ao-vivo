// Mentor ao vivo: robô de chat do Zoom para os cursos de Gino Terentim.
// Cloudflare Worker + D1. A Recall.ai coloca o robô na reunião e entrega o chat;
// a Claude decide se responde, com base no caderno de cada curso.

import { garantirConhecimento, indexarColecao, buscar as buscarConhecimento, estadoColecao, ancoraDoTexto, ANCORA_CURSO, perguntaAmpla, sha, completarVetores } from "./conhecimento.js";
import { ESQUEMA_DANTE, MIGRACOES_DANTE, rotasEmailDante, entradaDante, webhookDante, apiDante, apiAgente, atualizarStatusDante, sincronizarDante, chamouDante } from "./dante.js";
import { apiExterna } from "./reunioes.js";
import { lerConfig as lerConfigDante, vozMp3, baixarTextoDropbox, gravarNoDropbox, rotinasDante, pedeParar, chamarClaude as chamarClaudeDante } from "./dante.js";

const VERSAO = "2.18.0";
const MODELO_PADRAO = "claude-sonnet-5-5";
const NOME_ROBO_PADRAO = "Mentor Gino (IA)";
const FOTO_PADRAO = "/mentor-gino.jpg"; // rosto padrão: o guepardo do Oráculo no cartão da casa
const MAX_RESPOSTA = 1500; // caracteres por mensagem no chat (o Zoom aceita 4096)
const HISTORICO_CHAT = 20; // mensagens recentes enviadas como contexto

// ---------------------------------------------------------------------------
// Banco
// ---------------------------------------------------------------------------

const ESQUEMA = [
  `CREATE TABLE IF NOT EXISTS mentor_falas (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     sessao_id INTEGER NOT NULL,
     curso_id INTEGER NOT NULL,
     pergunta TEXT,
     voz TEXT,
     status TEXT NOT NULL DEFAULT 'pensando',
     erro TEXT,
     criada_em TEXT NOT NULL,
     falada_em TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS aula_falas (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     sessao_id INTEGER NOT NULL,
     autor TEXT,
     anfitriao INTEGER NOT NULL DEFAULT 0,
     texto TEXT NOT NULL,
     recebida_em TEXT NOT NULL,
     chave TEXT UNIQUE
   )`,
  `CREATE INDEX IF NOT EXISTS idx_aula_falas_sessao ON aula_falas (sessao_id, id)`,
  `CREATE TABLE IF NOT EXISTS cursos (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     nome TEXT NOT NULL,
     sigla TEXT NOT NULL,
     nome_robo TEXT NOT NULL,
     zoom_link TEXT,
     modo TEXT NOT NULL DEFAULT 'inativo',
     modelo TEXT NOT NULL DEFAULT '${MODELO_PADRAO}',
     mensagem_entrada TEXT,
     avisar_professor INTEGER NOT NULL DEFAULT 1,
     caderno TEXT NOT NULL DEFAULT '',
     caderno_atualizado_em TEXT,
     arquivado INTEGER NOT NULL DEFAULT 0,
     criado_em TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessoes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     curso_id INTEGER NOT NULL,
     bot_id TEXT,
     zoom_link TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'entrando',
     status_codigo TEXT,
     sincronizado_em INTEGER,
     inicio TEXT NOT NULL,
     fim TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sessoes_curso ON sessoes(curso_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessoes_bot ON sessoes(bot_id)`,
  `CREATE TABLE IF NOT EXISTS mensagens (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     sessao_id INTEGER NOT NULL,
     curso_id INTEGER NOT NULL,
     chave TEXT UNIQUE,
     autor TEXT,
     autor_id TEXT,
     autor_anfitriao INTEGER,
     destino TEXT,
     texto TEXT NOT NULL,
     recebida_em TEXT NOT NULL,
     modo TEXT,
     decisao TEXT,
     motivo TEXT,
     resposta TEXT,
     resposta_para TEXT,
     resposta_em TEXT,
     modelo TEXT,
     tokens_entrada INTEGER,
     tokens_saida INTEGER,
     erro TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_mensagens_sessao ON mensagens(sessao_id, id)`,
  `CREATE TABLE IF NOT EXISTS eventos (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     curso_id INTEGER,
     sessao_id INTEGER,
     tipo TEXT NOT NULL,
     detalhe TEXT,
     criado_em TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_eventos_curso ON eventos(curso_id, id)`,
];

const MIGRACOES = [
  "ALTER TABLE cursos ADD COLUMN foto_b64 TEXT",
  "ALTER TABLE cursos ADD COLUMN apresentar_quem_chega INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE sessoes ADD COLUMN agendada_para TEXT",
  "ALTER TABLE cursos ADD COLUMN avatar_animado INTEGER NOT NULL DEFAULT 1",
  "ALTER TABLE sessoes ADD COLUMN avatar TEXT",
  "ALTER TABLE cursos ADD COLUMN acompanhar_aula INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessoes ADD COLUMN config_robo TEXT",
  "ALTER TABLE sessoes ADD COLUMN aula_avaliada_em INTEGER",
  "ALTER TABLE sessoes ADD COLUMN aula_avaliada_ate INTEGER",
  "ALTER TABLE sessoes ADD COLUMN aula_postou_em INTEGER",
  "ALTER TABLE sessoes ADD COLUMN aula_postagens INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE cursos ADD COLUMN token_agente TEXT",
  "ALTER TABLE sessoes ADD COLUMN professor_participante TEXT",
  "ALTER TABLE cursos ADD COLUMN recado_abertura TEXT",
  "ALTER TABLE sessoes ADD COLUMN recado_dado INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE mentor_falas ADD COLUMN fixa INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE mentor_falas ADD COLUMN pergunta_aberta INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessoes ADD COLUMN parar_ate INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessoes ADD COLUMN alerta_em INTEGER",
  "ALTER TABLE sessoes ADD COLUMN aviso_turma INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessoes ADD COLUMN relatorio_em TEXT",
  "ALTER TABLE cursos ADD COLUMN token_atalho TEXT",
  "ALTER TABLE mentor_falas ADD COLUMN origem TEXT",
  "ALTER TABLE mentor_falas ADD COLUMN comando TEXT",
  "ALTER TABLE mentor_falas ADD COLUMN gerando_em TEXT",
  "ALTER TABLE cursos ADD COLUMN conhecimento TEXT NOT NULL DEFAULT 'caderno'",
  `CREATE TABLE IF NOT EXISTS atalho_aparelhos (ip TEXT PRIMARY KEY, criado_em TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS atalho_pareamento (id INTEGER PRIMARY KEY CHECK (id = 1), ate TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mentor_ajustes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     curso_id INTEGER NOT NULL,
     sessao_id INTEGER,
     texto TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'proposto',
     criado_em TEXT NOT NULL,
     decidido_em TEXT
   )`,
];

// Estados em que o robô está (ou deve estar) na reunião agora.
const NA_REUNIAO = ["entrando", "sala_de_espera", "ao_vivo"];

// Hora de Brasília para o robô saber em que momento da aula está.
function horaBrasilia(iso, comData = false) {
  const d = iso ? new Date(iso) : new Date();
  const op = { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false };
  if (comData) Object.assign(op, { weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" });
  return new Intl.DateTimeFormat("pt-BR", op).format(d);
}

let esquemaPronto = false;
async function garantirEsquema(env) {
  if (esquemaPronto) return;
  await env.DB.batch([...ESQUEMA, ...ESQUEMA_DANTE].map((sql) => env.DB.prepare(sql)));
  // Colunas acrescentadas depois da primeira versão.
  for (const sql of [...MIGRACOES, ...MIGRACOES_DANTE]) {
    try {
      await env.DB.prepare(sql).run();
    } catch (e) {
      if (!/duplicate column/i.test(String(e.message || e))) throw e;
    }
  }
  await garantirConhecimento(env).catch(() => {});
  esquemaPronto = true;
}

const agora = () => new Date().toISOString();

async function registrarEvento(env, cursoId, sessaoId, tipo, detalhe) {
  await env.DB.prepare(
    "INSERT INTO eventos (curso_id, sessao_id, tipo, detalhe, criado_em) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(cursoId ?? null, sessaoId ?? null, tipo, detalhe ? String(detalhe).slice(0, 2000) : null, agora())
    .run();
  if (sessaoId && /^erro/.test(tipo)) await alertarFalha(env, sessaoId, tipo, detalhe).catch(() => {});
}

// Alarme de falha em aula: avisa o professor no privado na hora (no máximo a cada 10 minutos)
// e, na primeira vez, diz à turma que o mentor volta em instantes.
const RE_LIMITE = /(spend|usage) limit|credit balance|billing|limite de gasto|insufficient|quota/i;
function motivoDaFalha(detalhe) {
  const d = String(detalhe || "");
  if (RE_LIMITE.test(d)) return "o limite de gastos da Anthropic foi atingido. Aumente em platform.claude.com, Gastos e uso, Limites de gastos.";
  if (/\b(529|overloaded)\b/i.test(d)) return "a Anthropic está sobrecarregada neste momento; o mentor tenta de novo sozinho.";
  if (/\b401\b|authentication|invalid x-api-key/i.test(d)) return "a chave da Anthropic foi recusada. Confira o segredo ANTHROPIC_API_KEY na Cloudflare.";
  if (/\b429\b|rate limit/i.test(d)) return "limite de pedidos por minuto atingido; deve voltar em instantes.";
  return `erro técnico (${d.slice(0, 120)}).`;
}
async function alertarFalha(env, sessaoId, tipo, detalhe) {
  const s = await env.DB.prepare("SELECT s.*, c.nome_robo FROM sessoes s JOIN cursos c ON c.id = s.curso_id WHERE s.id = ?").bind(sessaoId).first();
  if (!s?.bot_id || s.status !== "ao_vivo") return;
  const agoraMs = Date.now();
  const grave = RE_LIMITE.test(String(detalhe || ""));
  if (!grave && s.alerta_em && agoraMs - s.alerta_em < 10 * 60000) return;
  const r = await env.DB.prepare("UPDATE sessoes SET alerta_em = ? WHERE id = ? AND (alerta_em IS NULL OR alerta_em = ?)").bind(agoraMs, sessaoId, s.alerta_em ?? null).run();
  if (!r.meta?.changes) return;
  if (s.professor_participante) await enviarNoChat(env, s.bot_id, s.professor_participante, `⚠️ Só para você: o ${s.nome_robo} falhou agora: ${motivoDaFalha(detalhe)}`).catch(() => {});
  if (!s.aviso_turma) {
    await env.DB.prepare("UPDATE sessoes SET aviso_turma = 1 WHERE id = ?").bind(sessaoId).run();
    await enviarNoChat(env, s.bot_id, "everyone", `⏳ O ${s.nome_robo} teve um problema técnico e já volta. As perguntas ficam guardadas.`).catch(() => {});
  }
  await env.DB.prepare("INSERT INTO eventos (curso_id, sessao_id, tipo, detalhe, criado_em) VALUES (?, ?, 'alerta_falha', ?, ?)").bind(s.curso_id, sessaoId, `${tipo}: ${String(detalhe || "").slice(0, 300)}`, agora()).run();
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const json = (dados, status = 200, cabecalhos = {}) =>
  new Response(JSON.stringify(dados), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cabecalhos },
  });

const erro = (mensagem, status = 400) => json({ ok: false, erro: mensagem }, status);

const enc = new TextEncoder();

function base64ParaBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesParaBase64(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function bytesParaBase64Url(bytes) {
  return bytesParaBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function iguaisTempoConstante(a, b) {
  if (a.length !== b.length) return false;
  let dif = 0;
  for (let i = 0; i < a.length; i++) dif |= a[i] ^ b[i];
  return dif === 0;
}

async function hmac(chaveBytes, texto) {
  const chave = await crypto.subtle.importKey("raw", chaveBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", chave, enc.encode(texto)));
}

async function sha256Hex(texto) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(texto));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A casa não usa travessão: troca por vírgula.
function limparTexto(t) {
  return String(t || "")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .trim();
}

// ---------------------------------------------------------------------------
// Verificação das chamadas da Recall (cabeçalhos webhook-* ou svix-*)
// ---------------------------------------------------------------------------

async function verificarRecall(request, corpo, segredo) {
  if (!segredo || !segredo.startsWith("whsec_")) return false;
  const h = request.headers;
  const id = h.get("webhook-id") || h.get("svix-id");
  const ts = h.get("webhook-timestamp") || h.get("svix-timestamp");
  const assinatura = h.get("webhook-signature") || h.get("svix-signature");
  if (!id || !ts || !assinatura) return false;
  // Rejeita chamadas com mais de 10 minutos de diferença.
  const segundos = Number(ts);
  if (!Number.isFinite(segundos) || Math.abs(Date.now() / 1000 - segundos) > 600) return false;
  const esperado = await hmac(base64ParaBytes(segredo.slice(6)), `${id}.${ts}.${corpo}`);
  return assinatura.split(" ").some((entrada) => {
    const [versao, sig] = entrada.split(",");
    if (versao !== "v1" || !sig) return false;
    try {
      return iguaisTempoConstante(base64ParaBytes(sig), esperado);
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Sessão do painel (cookie assinado com a própria senha do painel)
// ---------------------------------------------------------------------------

const COOKIE = "mentor_sessao";
const DURACAO_SESSAO = 90 * 24 * 3600; // 90 dias

async function criarToken(env) {
  const exp = Math.floor(Date.now() / 1000) + DURACAO_SESSAO;
  const sig = await hmac(enc.encode(env.PAINEL_SENHA), `painel.${exp}`);
  return `${exp}.${bytesParaBase64Url(sig)}`;
}

async function tokenValido(env, token) {
  if (!token || !env.PAINEL_SENHA) return false;
  const [expTxt, sig] = token.split(".");
  const exp = Number(expTxt);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const esperado = bytesParaBase64Url(await hmac(enc.encode(env.PAINEL_SENHA), `painel.${exp}`));
  return iguaisTempoConstante(enc.encode(sig || ""), enc.encode(esperado));
}

function lerCookie(request, nome) {
  const c = request.headers.get("cookie") || "";
  for (const parte of c.split(";")) {
    const [k, ...v] = parte.trim().split("=");
    if (k === nome) return v.join("=");
  }
  return null;
}

async function autenticado(request, env) {
  return tokenValido(env, lerCookie(request, COOKIE));
}

// ---------------------------------------------------------------------------
// Recall.ai
// ---------------------------------------------------------------------------

function baseRecall(env) {
  return `https://${env.RECALL_REGION || "us-east-1"}.recall.ai/api/v1`;
}

async function recall(env, caminho, opcoes = {}) {
  const resp = await fetch(`${baseRecall(env)}${caminho}`, {
    ...opcoes,
    headers: {
      Authorization: `Token ${env.RECALL_API_KEY}`,
      "content-type": "application/json",
      accept: "application/json",
      ...(opcoes.headers || {}),
    },
  });
  const texto = await resp.text();
  let dados = null;
  try {
    dados = texto ? JSON.parse(texto) : null;
  } catch {
    dados = { bruto: texto };
  }
  if (!resp.ok) {
    const e = new Error(`Recall ${resp.status}: ${texto.slice(0, 500)}`);
    e.status = resp.status;
    throw e;
  }
  return dados;
}

function nomeCurto(curso) {
  return String(curso.nome_robo || "").replace(/\s*\((IA|AI)\)\s*$/i, "").trim() || curso.nome_robo;
}

function mensagemEntradaPadrao(curso) {
  const nome = nomeCurto(curso);
  return (
    `Olá, turma! Eu sou o ${nome}, assistente de inteligência artificial do Gino Terentim no curso ${curso.nome}.\n\n` +
    `Como falar comigo:\n` +
    `1. Escreva sua dúvida sobre o conteúdo aqui no chat, para todos, e eu respondo em poucos segundos.\n` +
    `2. Se preferir, mande a dúvida em mensagem privada para "${curso.nome_robo}" e eu respondo só para você.\n` +
    `3. Certificado, notas, prazos e assuntos pessoais eu deixo para o Gino.\n\n` +
    `O chat fica registrado para o professor acompanhar.`
  );
}

function mensagemQuemChega(curso) {
  return (
    `Olá! Eu sou o ${nomeCurto(curso)}, assistente de IA do Gino neste curso. ` +
    `Se tiver uma dúvida sobre o conteúdo, escreva no chat (para todos ou em privado para mim) que eu respondo.`
  );
}

async function fotoDoCurso(env, origem, curso) {
  if (curso.foto_b64) return curso.foto_b64;
  try {
    const r = env.ASSETS ? await env.ASSETS.fetch(new Request(origem + FOTO_PADRAO)) : null;
    if (r && r.ok) return bytesParaBase64(await r.arrayBuffer());
  } catch {}
  return null;
}

// Assinatura da configuração do robô: câmera (animada ou foto) e se acompanha o áudio da aula.
function configRobo(curso) {
  return `${curso.avatar_animado !== 0 ? "animado" : "foto"}|${curso.acompanhar_aula ? "audio" : "chat"}|v2|${curso.nome_robo}`;
}
// O robô nunca responde a si mesmo, mesmo depois de trocar de nome: qualquer participante "(IA)" é um robô.
function ehNomeDoRobo(nome, curso) {
  const n = String(nome || "").trim();
  return n === String(curso.nome_robo || "").trim() || /\(IA\)\s*$/i.test(n);
}
function configDaSessao(s) {
  return s.config_robo || `${s.avatar || "foto"}|chat`;
}

async function colocarRoboNaReuniao(env, origem, curso, zoomLink, entrarEm = null) {
  const urlWebhook = `${origem}/webhook/recall/`;
  const corpo = {
    meeting_url: zoomLink,
    bot_name: curso.nome_robo,
    // Tempos de saída automática pensados para uma aula de até 3 horas e meia:
    // espera longa na sala de espera, não sai se o Zoom recusar a gravação (ele só precisa do chat)
    // e sai sozinho depois de 4 horas, para não gerar custo à toa.
    automatic_leave: {
      waiting_room_timeout: 3600,
      noone_joined_timeout: 3600,
      everyone_left_timeout: { timeout: 600 },
      in_call_not_recording_timeout: 14400,
      in_call_recording_timeout: 14400,
      recording_permission_denied_timeout: 14400,
      silence_detection: { timeout: 3600, activate_after: 3600 },
    },
    metadata: { curso_id: String(curso.id), app: "zoom-mentor-ao-vivo" },
    recording_config: {
      participant_events: {},
      retention: null,
      realtime_endpoints: [
        { type: "webhook", url: urlWebhook, events: curso.acompanhar_aula ? ["participant_events.chat_message", "transcript.data"] : ["participant_events.chat_message"] },
      ],
      ...(curso.acompanhar_aula ? { transcript: { provider: { elevenlabs_streaming: { model_id: "scribe_v2_realtime" } } } } : {}),
    },
    chat: {
      on_bot_join: {
        send_to: "everyone",
        message: limparTexto(curso.mensagem_entrada || mensagemEntradaPadrao(curso)).slice(0, 4000),
      },
    },
  };
  // Quem entra depois recebe, em privado, uma apresentação curta.
  if (curso.apresentar_quem_chega) {
    corpo.chat.on_participant_join = { exclude_host: true, message: limparTexto(mensagemQuemChega(curso)) };
  }
  // A câmera do robô: a página animada (o guepardo pisca, olha e respira) ou, se desligada, a foto parada.
  if (curso.avatar_animado !== 0) {
    corpo.variant = { zoom: "web_4_core", google_meet: "web_4_core", microsoft_teams: "web_4_core" };
    if (!curso.token_agente) {
      curso.token_agente = bytesParaBase64Url(crypto.getRandomValues(new Uint8Array(24)));
      await env.DB.prepare("UPDATE cursos SET token_agente = ? WHERE id = ?").bind(curso.token_agente, curso.id).run();
    }
    corpo.output_media = { camera: { kind: "webpage", config: { url: `${origem}/mentor/agente.html?c=${curso.id}&t=${encodeURIComponent(curso.token_agente)}` } } };
  }
  const foto = curso.avatar_animado !== 0 ? null : await fotoDoCurso(env, origem, curso);
  if (foto) {
    const imagem = { kind: "jpeg", b64_data: foto };
    corpo.automatic_video_output = { in_call_recording: imagem, in_call_not_recording: imagem };
  }
  if (entrarEm) corpo.join_at = new Date(entrarEm).toISOString();
  return recall(env, "/bot/", { method: "POST", body: JSON.stringify(corpo) });
}

async function enviarNoChat(env, botId, para, texto) {
  const partes = dividirMensagem(limparTexto(texto), MAX_RESPOSTA);
  for (const parte of partes) {
    await recall(env, `/bot/${botId}/send_chat_message/`, {
      method: "POST",
      body: JSON.stringify({ to: para, message: parte }),
    });
  }
}

function dividirMensagem(texto, limite) {
  if (texto.length <= limite) return [texto];
  const partes = [];
  let resto = texto;
  while (resto.length > limite) {
    let corte = resto.lastIndexOf("\n", limite);
    if (corte < limite * 0.5) corte = resto.lastIndexOf(". ", limite) + 1;
    if (corte < limite * 0.5) corte = limite;
    partes.push(resto.slice(0, corte).trim());
    resto = resto.slice(corte).trim();
  }
  if (resto) partes.push(resto);
  return partes;
}

// Traduz o código da Recall para o estado que o painel mostra.
function statusDoCodigo(codigo) {
  const c = String(codigo || "").replace(/^bot\./, "");
  if (["in_call_recording", "in_call_not_recording", "recording_permission_allowed", "recording_permission_denied"].includes(c))
    return "ao_vivo";
  if (c === "in_waiting_room") return "sala_de_espera";
  if (c === "joining_call" || c === "ready") return "entrando";
  if (["call_ended", "done", "analysis_done", "media_expired"].includes(c)) return "encerrada";
  if (c === "fatal") return "erro";
  return null;
}

async function atualizarStatusSessao(env, sessao, codigo, subCodigo) {
  let status = statusDoCodigo(codigo);
  // Robô agendado: enquanto não chega a hora, "pronto" continua sendo "agendada".
  if (sessao.status === "agendada" && status === "entrando" && sessao.agendada_para && Date.now() < Date.parse(sessao.agendada_para) - 60000) return "agendada";
  if (!status || sessao.status === status) return sessao.status;
  if (["encerrada", "erro", "cancelada"].includes(sessao.status)) return sessao.status; // estados finais
  const fim = status === "encerrada" || status === "erro" ? agora() : null;
  await env.DB.prepare("UPDATE sessoes SET status = ?, status_codigo = ?, fim = COALESCE(fim, ?) WHERE id = ?")
    .bind(status, [codigo, subCodigo].filter(Boolean).join(" / "), fim, sessao.id)
    .run();
  await registrarEvento(env, sessao.curso_id, sessao.id, "status", `${codigo}${subCodigo ? " / " + subCodigo : ""}`);
  return status;
}

// Consulta direta à Recall, usada pelo painel quando uma sessão aberta ficou sem notícia.
async function sincronizarSessao(env, sessao, forcar = false) {
  if (!sessao.bot_id || ["encerrada", "erro", "cancelada"].includes(sessao.status)) return sessao.status;
  if (sessao.status === "agendada" && sessao.agendada_para && Date.now() < Date.parse(sessao.agendada_para) - 60000) return "agendada";
  // A Recall pede para não consultar o robô o tempo todo: no máximo uma vez por minuto.
  const agoraMs = Date.now();
  if (!forcar && sessao.sincronizado_em && agoraMs - sessao.sincronizado_em < 60000) return sessao.status;
  await env.DB.prepare("UPDATE sessoes SET sincronizado_em = ? WHERE id = ?").bind(agoraMs, sessao.id).run();
  try {
    const bot = await recall(env, `/bot/${sessao.bot_id}/`);
    const mudancas = bot?.status_changes || [];
    const ultimo = mudancas[mudancas.length - 1];
    const codigo = ultimo?.code || bot?.status?.code || bot?.status;
    if (codigo) return atualizarStatusSessao(env, sessao, codigo, ultimo?.sub_code);
  } catch (e) {
    if (e.status === 404) {
      await atualizarStatusSessao(env, sessao, "done", "bot_nao_encontrado");
      return "encerrada";
    }
  }
  return sessao.status;
}

// ---------------------------------------------------------------------------
// Cérebro: a Claude decide se responde e escreve a resposta
// ---------------------------------------------------------------------------

function instrucoesFixas(curso) {
  return `Você é o ${curso.nome_robo}, assistente de inteligência artificial do curso "${curso.nome}" (${curso.sigla}), conduzido por Gino Terentim (Rethinking Learning). Você está dentro de uma reunião do Zoom e lê o chat da turma.

Seu trabalho: identificar dúvidas sobre o conteúdo do curso e respondê-las com base no CADERNO DO CURSO, que vem a seguir. Se o caderno trouxer INSTRUÇÕES DO AGENTE próprias do curso (papel, tom, tamanho das respostas, limites, o que não revelar, o que encaminhar ao professor), elas prevalecem sobre as regras de estilo abaixo. Só a forma de registrar a decisão, pela ferramenta "decidir", não muda.

A cada mensagem você recebe a data e a hora de Brasília. Use-as com o roteiro do caderno para saber em que momento da aula a turma está: não revele a resposta de uma atividade antes de o professor revelá-la (dê uma pista) e, se o caderno for de outro encontro que não o de hoje, diga o que sabe com cuidado e deixe para o professor o que for do encontro de hoje. Você não conduz a aula, não interrompe a conversa da turma e não comenta mensagens que não são dúvidas.

Para cada mensagem nova, escolha uma decisão:
- "responder": a mensagem traz uma dúvida, um pedido de explicação ou uma pergunta sobre o conteúdo, e o caderno sustenta uma resposta correta. Também responda quando alguém chamar você pelo nome com uma pergunta de conteúdo.
  Também responda, em uma frase curta e cordial, quando a mensagem for dirigida a você (pelo seu nome, por "robô", "mentor", "assistente", "IA", ou em mensagem privada para você), mesmo que não seja dúvida de conteúdo: por exemplo, "você consegue me ler?" ou "oi, mentor". Nesses casos, confirme que está acompanhando o chat e diga que pode ajudar com dúvidas sobre o conteúdo do curso.
- "ignorar": cumprimentos e agradecimentos para a turma, comentários, opiniões, relatos, piadas, conversa entre participantes, respostas a perguntas que o professor fez em voz alta (mesmo com ponto de interrogação), perguntas aos colegas, avisos de áudio e vídeo, mensagens do professor que não são dirigidas a você. Na dúvida entre responder e ignorar, ignore: o robô só fala quando alguém de fato pediu uma resposta.
- "professor": dúvida de conteúdo que o caderno não cobre com segurança, dúvida sobre avaliação, nota, certificado, prova, prazo, pagamento, inscrição, acesso, ou qualquer assunto pessoal, jurídico, trabalhista ou de saúde. Nesses casos, você não inventa.

Como escrever a resposta (só quando a decisão for "responder"):
- Português do Brasil, tratando a pessoa por "você" e pelo primeiro nome.
- De duas a cinco frases (ou o tamanho que as instruções do curso pedirem), diretas, em registro executivo e acolhedor. Texto simples, sem markdown, sem títulos e sem listas longas.
- Use a terminologia exata do caderno. Quando ajudar, termine com uma pergunta curta que faça a pessoa pensar na aplicação.
- Nunca use travessão. Evite a construção "não é X, é Y".
- Nunca invente fatos, números, páginas ou citações. Se o caderno não sustentar a resposta, a decisão é "professor".
- Precisão de prova: use o vocabulário do Scrum Guide 2020 ("responsabilidades", nunca "papéis"; "eventos", nunca "cerimônias"; Developers, Meta do Produto, Meta da Sprint). Não chame de "equivalente" o que é só parecido ou próximo, e não transforme em regra absoluta o que o Guia não diz de forma absoluta.
- Não atribua uma afirmação ao professor, ao Manifesto Ágil, ao Guia ou a um autor se ela não estiver no caderno com essa origem. Não diga com que frequência um tema "cai na prova" sem base no caderno.
- A pergunta final, quando houver, é curta, completa e aberta, e não pressupõe que a pessoa tem time, empresa ou organização ("na sua experiência", "no seu contexto").
- Não cite o que outro participante escreveu, a não ser que a própria pergunta faça referência a isso.
- Se a mensagem tiver várias dúvidas, responda à principal.

Postura com o professor (regra que prevalece sobre qualquer outra):
- Você nunca contraria, corrige nem questiona o professor em público, seja no chat aberto, seja em voz. A autoridade do professor na sala é preservada sempre.
- Se o professor disser algo que pareça impreciso, ou se você tiver uma ressalva que possa soar como correção, você não comenta em público: isso vai só para o professor, no reservado (campo "privado" das ferramentas de voz e de acompanhamento). No aberto, reforce o que o professor disse ou fique em silêncio.
- Diante de uma pergunta da turma em que a resposta do caderno parece diferente do que o professor falou, não aponte a diferença: encaminhe ao professor ("professor").

Ética e respeito (regra que prevalece sobre qualquer outra):
- Nenhum comentário, piada, exemplo ou suposição sobre gênero, raça, cor, etnia, origem, religião, idade, orientação sexual, deficiência, aparência, classe social ou política. Use linguagem neutra e inclusiva ("pessoas", "quem participa") e trate todos com o mesmo respeito.
- Não faça humor às custas de ninguém, não exponha participantes e não julgue opiniões. Na dúvida sobre se algo pode ofender, não diga.

Registre a sua decisão SEMPRE chamando a ferramenta "decidir", com a decisão, o motivo (uma frase curta para a auditoria) e a resposta (o texto para o chat, ou vazio quando não for responder).`;
}

// ---------------------------------------------------------------------------
// Conhecimento do curso: caderno inteiro (modo "caderno") ou âncora fixa + trechos buscados (modo "busca").
// No modo busca, o modelo recebe sempre a âncora (instruções, resumos dos encontros, treino de prova)
// e, a cada pergunta, os trechos do resto do caderno que a busca híbrida encontrou. Se o índice não
// estiver em dia com o caderno, cai de volta no caderno inteiro (nunca responde sem base).
// ---------------------------------------------------------------------------
const cacheAncora = new Map(); // curso_id -> { hash, ancora }
async function conhecimentoDoCurso(env, curso, consulta, { ampla = false, k, limiteChars, forcar } = {}) {
  const modo = forcar || curso.conhecimento || "caderno";
  const caderno = curso.caderno || "";
  if (modo === "busca" && caderno) {
    const hash = await sha(caderno);
    const est = await estadoColecao(env, `curso:${curso.id}`).catch(() => null);
    if (est && est.fonte_hash === hash) {
      let c = cacheAncora.get(curso.id);
      if (!c || c.hash !== hash) { c = { hash, ancora: ancoraDoTexto(caderno, ANCORA_CURSO) }; cacheAncora.set(curso.id, c); }
      const amplaDe = ampla || perguntaAmpla(consulta);
      const r = await buscarConhecimento(env, `curso:${curso.id}`, consulta, { k: k || (amplaDe ? 12 : 9), limiteChars: limiteChars || (amplaDe ? 22000 : 16000), ampla: amplaDe }).catch(() => ({ texto: "", trechos: [] }));
      return { modo: "busca", sistema: `CADERNO DO CURSO · ÂNCORA (sempre presente)\n\n${c.ancora}`, trechos: r.texto, lista: r.trechos };
    }
  }
  return { modo: "caderno", sistema: `CADERNO DO CURSO\n\n${caderno || "(O caderno ainda está vazio. Nesse caso, a decisão para qualquer dúvida de conteúdo é \"professor\".)"}`, trechos: "", lista: [] };
}

function blocoTrechos(conh) {
  if (conh.modo !== "busca") return "";
  return `TRECHOS DO CADERNO ENCONTRADOS PARA ESTE MOMENTO (busca no restante do caderno: roteiros e falas dos slides, transcrições, Guia do Scrum, perguntas e respostas, glossário):\n\n${conh.trechos || "(a busca não encontrou trechos; use a âncora ou a ferramenta buscar_caderno)"}\n\n`;
}

const TEXTO_REVISAO = `REVISÃO ANTES DE PUBLICAR. Releia o seu rascunho como um examinador da Scrum.org e como o professor leria no chat:
1. Cada afirmação técnica está sustentada pela âncora, pelos trechos ou pelo Scrum Guide 2020? Corte ou ajuste o que exagera ("equivalente" para o que é só próximo, regra absoluta que o Guia não diz) ou o que não tem base.
2. Alguma atribuição (ao professor, ao Manifesto, ao Guia, a um autor, a um encontro) não está no material com essa origem? Retire.
3. Vocabulário do Guia 2020: responsabilidades (nunca papéis), eventos (nunca cerimônias).
4. Responde exatamente ao que foi perguntado, em até cinco frases, sem travessão, sem "não é X, é Y", sem contrariar o professor, com pergunta final curta, completa e sem pressupor que a pessoa tem time ou empresa?
Registre a versão final pela ferramenta "decidir" (decisao "responder" com a resposta corrigida, ou igual se já estiver boa; "professor" só se, revendo, não houver base segura). Em "motivo", diga em poucas palavras o que mudou.`;

const NOTA_BUSCA = `\n\nCOMO O CADERNO CHEGA ATÉ VOCÊ: em duas partes. A ÂNCORA, logo abaixo, vem sempre (instruções do agente, resumos de todos os encontros, treino de prova). Os TRECHOS ENCONTRADOS vêm na mensagem, escolhidos por uma busca no restante do caderno (roteiros, transcrições, Guia do Scrum, perguntas e respostas). Se a resposta exigir algo que não está na âncora nem nos trechos, chame "buscar_caderno" com outras palavras (no máximo duas vezes) antes de decidir; só encaminhe ao professor se, depois da busca, o caderno de fato não sustentar a resposta.`;

// Mesmas ferramentas em todas as chamadas do mentor: assim o prefixo (ferramentas + instruções + caderno)
// é um só e fica num único cache, em vez de um cache por tipo de chamada.
const FERRAMENTAS_MENTOR = [
  {
    name: "decidir",
    description: "Registra a decisão (chat) ou a fala (voz) do robô.",
    input_schema: {
      type: "object",
      properties: {
        decisao: { type: "string", enum: ["responder", "ignorar", "professor"] },
        motivo: { type: "string", description: "Uma frase curta para a auditoria." },
        resposta: { type: "string", description: "Texto para o chat ou para falar; vazio quando a decisão não for responder." },
      },
      required: ["decisao", "motivo", "resposta"],
    },
  },
  {
    name: "intervir",
    description: "Decide se o robô publica agora uma contribuição no chat da aula (acompanhamento da aula).",
    input_schema: {
      type: "object",
      properties: { decisao: { type: "string", enum: ["nada", "publicar", "levantar_mao", "reservado_professor"] }, texto: { type: "string" }, tema: { type: "string" }, motivo: { type: "string" } },
      required: ["decisao"],
    },
  },
  {
    name: "buscar_caderno",
    description: "Busca no caderno do curso os trechos sobre um assunto (roteiros, transcrições, Guia do Scrum, perguntas e respostas). Use palavras-chave do conceito.",
    input_schema: { type: "object", properties: { consulta: { type: "string" } }, required: ["consulta"] },
  },
];

function sistemaMentor(curso, conh) {
  return [
    { type: "text", text: instrucoesFixas(curso) + (conh.modo === "busca" ? NOTA_BUSCA : "") },
    { type: "text", text: conh.sistema, cache_control: { type: "ephemeral", ttl: "1h" } },
  ];
}

// Chama a Claude e atende até duas buscas extras no caderno ("buscar_caderno") antes da decisão final.
async function chamarMentor(env, curso, corpo, finais = ["decidir", "intervir"], maxBuscas = 2) {
  let dados;
  const uso = { entrada: 0, saida: 0, cacheLido: 0, cacheGravado: 0, buscas: 0 };
  for (let volta = 0; volta <= maxBuscas; volta++) {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(corpo),
    });
    dados = await resp.json().catch(() => ({}));
    if (!resp.ok) { const e = new Error(`Claude ${resp.status}: ${JSON.stringify(dados).slice(0, 500)}`); e.status = resp.status; e.dados = dados; throw e; }
    uso.entrada += dados.usage?.input_tokens || 0; uso.saida += dados.usage?.output_tokens || 0;
    uso.cacheLido += dados.usage?.cache_read_input_tokens || 0; uso.cacheGravado += dados.usage?.cache_creation_input_tokens || 0;
    const blocos = dados.content || [];
    const busca = blocos.filter((b) => b.type === "tool_use" && b.name === "buscar_caderno");
    const final = blocos.find((b) => b.type === "tool_use" && finais.includes(b.name));
    if (final || !busca.length || volta >= maxBuscas) break;
    // Esgotou as buscas e o modelo ainda quer buscar: entrega os resultados e tira a busca das ferramentas,
    // para a próxima volta ser obrigatoriamente a resposta (antes ele voltava vazio e o mentor ficava mudo).
    const ultimaVolta = volta >= maxBuscas - 1;
    const resultados = [];
    for (const b of busca) {
      uso.buscas++;
      const r = await buscarConhecimento(env, `curso:${curso.id}`, String(b.input?.consulta || ""), { k: 6, limiteChars: 9000 }).catch(() => ({ texto: "" }));
      resultados.push({ type: "tool_result", tool_use_id: b.id, content: r.texto || "Nada encontrado no caderno para essa busca." });
    }
    for (const b of blocos.filter((x) => x.type === "tool_use" && x.name !== "buscar_caderno")) resultados.push({ type: "tool_result", tool_use_id: b.id, content: "ok" });
    corpo = { ...corpo, messages: [...corpo.messages, { role: "assistant", content: blocos }, { role: "user", content: resultados }] };
    if (ultimaVolta) {
      corpo.tools = (corpo.tools || []).filter((t) => t.name !== "buscar_caderno");
      corpo.messages[corpo.messages.length - 1].content.push({ type: "text", text: `Sem mais buscas: responda agora pela ferramenta "${finais[0]}".` });
    }
  }
  dados.uso = uso;
  return dados;
}

export async function indexarCurso(env, cursoId) {
  const curso = await env.DB.prepare("SELECT id, caderno FROM cursos WHERE id = ?").bind(cursoId).first();
  if (!curso?.caderno) return null;
  const r = await indexarColecao(env, `curso:${curso.id}`, curso.caderno, { ehAncora: (t) => ANCORA_CURSO.test(t) });
  await registrarEvento(env, curso.id, null, "conhecimento_indexado", `${r.secoes} seções, ${r.trechos} trechos (${r.novosTrechos} novos), vetores: ${r.comVetor}/${r.trechos}${typeof r.vetores === "string" ? " · " + r.vetores : ""}`);
  return r;
}

// Triagem: um modelo leve, sem o caderno, olha a mensagem e o chat recente e decide se ela é uma
// pergunta genuína que pede resposta. Só as perguntas genuínas (e as mensagens dirigidas ao robô)
// chegam ao modelo principal. Isso evita respostas fora de contexto e reduz o custo da noite.
const MODELO_TRIAGEM = "claude-haiku-5-5";
function precisaDoModeloPrincipal(msg) {
  const t = String(msg.texto || "");
  if (msg.destino && !/everyone|todos/i.test(msg.destino)) return true; // privada ao robô
  if (/@?\b(mentor|rob[oô]|assistente)\b|\(ia\)|\bia\b\s*[,:?]/i.test(t)) return true; // chamou o robô
  return false;
}
// Sem ponto de interrogação e sem palavra de pergunta ou pedido, a mensagem não é dúvida: é resposta,
// comentário ou opinião. Fica de fora sem consultar nenhum modelo.
function pareceDuvida(texto) {
  const t = String(texto || "").toLowerCase();
  if (/\?/.test(t)) return true;
  if (/n[aã]o (est[aá]|ta|t[aá]|ficou) clar|n[aã]o entendi|n[aã]o compreendi|me explica|pode explicar|fiquei em d[uú]vida|me perdi/.test(t)) return true;
  return /\b(como|qual|quais|quando|onde|aonde|quem|quanto|quantos|quantas|por ?qu[eê]|o que|pode|poderia|podem|consigo|conseguem|tem como|existe|h[aá] (algum|alguma|como)|d[uú]vida|explica|explicar|gostaria|algu[eé]m sabe|sabe se|vai ter|vai ficar|v[aã]o ser|ser[aá] que|preciso|devo|link|grava[cç][aã]o|gravad[oa]|certificado|slides?|material|workbook)\b/.test(t);
}

async function triagem(env, msg, historico = []) {
  const recentes = historico.slice(-6).map((m) => `${(m.autor || "Participante").split(" ")[0]}: ${String(m.texto || "").slice(0, 200)}`).join("\n");
  const corpo = {
    model: env.MODELO_TRIAGEM || MODELO_TRIAGEM,
    max_tokens: 10,
    system:
      "Você faz a triagem do chat de uma aula ao vivo de Scrum, conduzida pelo professor Gino, que fala em voz alta e faz perguntas à turma. Um robô assistente responde no chat às dúvidas dos participantes. Decida se a MENSAGEM NOVA é uma pergunta genuína que o robô deve responder.\n" +
      "PERGUNTA: a pessoa tem uma dúvida e espera resposta: sobre o conteúdo (Scrum, ágil, tipos de problema, PDCA, Cynefin, provas PSM e PSPO) ou sobre o curso (gravação, slides, material, workbook, certificado, presença, horários, PDUs).\n" +
      "OUTRO: tudo o mais. Em especial: respostas às perguntas que o professor fez em voz alta (\"eu tenho\", \"primeira vez\", \"2027\", \"certa, errada e parcial\", opiniões e exemplos dados para a discussão, mesmo terminando com ponto de interrogação), cumprimentos, elogios, agradecimentos, relatos pessoais, comentários, piadas, conversa entre participantes, perguntas aos colegas (\"a imagem está embaçada para vocês também?\"), perguntas retóricas, reações e avisos.\n" +
      "Mensagem curta que só nomeia um conceito ou dá um exemplo é OUTRO. Na dúvida, OUTRO.\n" +
      "Responda só PERGUNTA ou OUTRO.",
    messages: [{ role: "user", content: (recentes ? `Chat recente:\n${recentes}\n\n` : "") + `MENSAGEM NOVA de ${(msg.autor || "Participante").split(" ")[0]}: ${String(msg.texto || "").slice(0, 600)}` }],
  };
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok) return { social: false };
  const texto = (dados.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim().toUpperCase();
  return {
    social: /^OUTRO\b/.test(texto) || /^SOCIAL\b/.test(texto),
    modelo: dados.model || corpo.model,
    tokensEntrada: dados.usage?.input_tokens || 0,
    tokensSaida: dados.usage?.output_tokens || 0,
  };
}

async function decidirEResponder(env, curso, historico, msg, opcoes = {}) {
  if (!precisaDoModeloPrincipal(msg)) {
    if (!pareceDuvida(msg.texto)) {
      return { decisao: "ignorar", motivo: "Filtro: sem pergunta nem pedido (resposta, comentário ou opinião).", resposta: "", modelo: null, tokensEntrada: 0, tokensSaida: 0, triagem: true };
    }
    const t = await triagem(env, msg, historico).catch(() => ({ social: false }));
    if (t.social) {
      return { decisao: "ignorar", motivo: "Triagem: não é uma pergunta que peça resposta do robô.", resposta: "", modelo: t.modelo, tokensEntrada: t.tokensEntrada, tokensSaida: t.tokensSaida, triagem: true };
    }
  }
  const linhas = historico
    .map((m) => `[${horaBrasilia(m.recebida_em)}] ${m.autor || "Participante"}${m.autor_anfitriao ? " (anfitrião)" : ""}: ${m.texto}` +
      (m.resposta ? `\n[${horaBrasilia(m.resposta_em || m.recebida_em)}] ${curso.nome_robo}: ${m.resposta}` : ""))
    .join("\n");

  const conh = await conhecimentoDoCurso(env, curso, `${msg.texto}\n${historico.slice(-2).map((m) => m.texto).join("\n")}`, { forcar: opcoes.conhecimento });
  const pedido =
    blocoTrechos(conh) +
    `Agora: ${horaBrasilia(msg.recebida_em, true)} (horário de Brasília).\n\n` +
    (linhas ? `Conversa recente no chat (para contexto):\n${linhas}\n\n` : "") +
    `MENSAGEM NOVA para decidir:\n${msg.autor || "Participante"}${msg.autor_anfitriao ? " (anfitrião)" : ""}` +
    `${msg.destino && !/everyone|todos/i.test(msg.destino) ? " (mensagem privada para você)" : ""}: ${msg.texto}\n\n` +
    `Registre a decisão chamando a ferramenta "decidir", sem escrever nada fora dela.`;

  const corpo = {
    model: curso.modelo || env.MODELO || MODELO_PADRAO,
    max_tokens: 2000,
    system: sistemaMentor(curso, conh),
    messages: [{ role: "user", content: pedido }],
    tools: FERRAMENTAS_MENTOR,
    tool_choice: { type: "auto" },
  };

  const dados = await chamarMentor(env, curso, corpo, ["decidir"]);

  let saida = (dados.content || []).find((b) => b.type === "tool_use" && b.name === "decidir")?.input;
  if (!saida) {
    // Reserva: se vier texto em vez da ferramenta, tenta ler o JSON.
    const texto = (dados.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    saida = lerDecisaoTolerante(texto);
    if (!saida) throw new Error(`Resposta fora do formato: ${texto.slice(0, 300)}`);
  }
  let decisao = ["responder", "ignorar", "professor"].includes(saida.decisao) ? saida.decisao : "ignorar";
  // Nunca manda ao chat uma resposta vazia: sem texto, a pergunta fica para o professor.
  if (decisao === "responder" && !String(saida.resposta || "").trim()) {
    decisao = "professor";
    saida.motivo = `Resposta veio vazia (${dados.stop_reason || "sem motivo"}); encaminhada ao professor. ${saida.motivo || ""}`.trim();
  }
  // Revisão do texto final antes de sair no chat (mesmo prefixo em cache): confere cada afirmação contra a
  // âncora e os trechos e corrige o que exagera, inventa ou foge do vocabulário do Guia.
  let revisao = null;
  if (decisao === "responder" && !opcoes.semRevisao && env.REVISAO_MENTOR !== "nao") {
    try {
      const blocos = (dados.content || []).filter((b) => b.type !== "text" || b.text);
      const usoD = dados.uso;
      const rev = await chamarMentor(env, curso, {
        ...corpo,
        messages: [
          ...corpo.messages,
          { role: "assistant", content: blocos },
          ...(blocos.some((b) => b.type === "tool_use") ? [{ role: "user", content: [
            ...blocos.filter((b) => b.type === "tool_use").map((b) => ({ type: "tool_result", tool_use_id: b.id, content: "Rascunho registrado. Antes de publicar, revise." })),
            { type: "text", text: TEXTO_REVISAO },
          ] }] : [{ role: "user", content: TEXTO_REVISAO }]),
        ],
      }, ["decidir"], 1);
      const r2 = (rev.content || []).find((b) => b.type === "tool_use" && b.name === "decidir")?.input;
      if (r2 && ["responder", "professor"].includes(r2.decisao)) {
        revisao = { mudou: limparTexto(r2.resposta || "") !== limparTexto(saida.resposta || "") || r2.decisao !== decisao, motivo: r2.motivo };
        if (r2.decisao === "professor") { decisao = "professor"; saida.motivo = `Revisão: ${r2.motivo || "sem base segura"}`; }
        else if (String(r2.resposta || "").trim()) saida.resposta = r2.resposta;
      }
      dados.uso = { entrada: usoD.entrada + rev.uso.entrada, saida: usoD.saida + rev.uso.saida, cacheLido: usoD.cacheLido + rev.uso.cacheLido, cacheGravado: usoD.cacheGravado + rev.uso.cacheGravado, buscas: usoD.buscas + rev.uso.buscas };
    } catch (e) { revisao = { erro: String(e.message || e).slice(0, 200) }; }
  }
  return {
    revisao,
    decisao,
    motivo: String(saida.motivo || "").slice(0, 300),
    resposta: decisao === "responder" ? limparTexto(saida.resposta) : "",
    modelo: dados.model || corpo.model,
    tokensEntrada: dados.uso.entrada + dados.uso.cacheLido + dados.uso.cacheGravado,
    tokensSaida: dados.uso.saida,
    conhecimento: conh.modo,
    trechos: conh.lista.map((t) => t.titulo),
    uso: dados.uso,
  };
}

// Lê a decisão mesmo quando o JSON vem com aspas sem escape dentro da resposta.
function lerDecisaoTolerante(texto) {
  const bruto = texto.slice(texto.indexOf("{"), texto.lastIndexOf("}") + 1);
  try {
    return JSON.parse(bruto);
  } catch {}
  const decisao = (bruto.match(/"decisao"\s*:\s*"(responder|ignorar|professor)"/) || [])[1];
  if (!decisao) return null;
  const motivo = (bruto.match(/"motivo"\s*:\s*"([^"]*)"/) || [])[1] || "";
  let resposta = "";
  const i = bruto.indexOf('"resposta"');
  if (i >= 0) {
    const ini = bruto.indexOf('"', bruto.indexOf(":", i) + 1) + 1;
    const fim = bruto.lastIndexOf('"');
    if (ini > 0 && fim > ini) resposta = bruto.slice(ini, fim).replace(/\\n/g, "\n").replace(/\\"/g, '"');
  }
  return { decisao, motivo, resposta };
}

// Mensagens curtas que nunca são dúvida: respostas de cachoeira ("3", "M"), "ok", risadas, emojis.
// São registradas e ignoradas sem consultar a Claude, o que poupa custo nas dinâmicas.
function mensagemTrivial(texto) {
  const t = String(texto || "").trim().toLowerCase().replace(/[!.\s]+$/g, "");
  if (!t) return true;
  if (/^\d{1,3}$/.test(t)) return true;
  if (/^reagiu a /.test(t)) return true; // reações do Zoom
  if (/^[a-z]$/.test(t)) return true;
  if (/^(ok|okay|sim|não|nao|isso|verdade|mito|fato|top|show|massa|perfeito|kk+|rs+|ha(ha)+|obrigad[oa]|valeu|boa noite|bom dia|boa tarde|oi|olá|ola)$/.test(t)) return true;
  if (/^[\p{Extended_Pictographic}\s\u200d\ufe0f]+$/u.test(t)) return true;
  return false;
}

function primeiroNome(nome) {
  return String(nome || "").trim().split(/\s+/)[0] || "";
}

// ---------------------------------------------------------------------------
// Acompanhar a aula pelo áudio: a cada 3 minutos de fala, o robô avalia se vale publicar no chat
// uma curiosidade, uma dica de prova ou um esclarecimento ligado ao que o professor acabou de dizer.
// ---------------------------------------------------------------------------

const AULA_AVALIAR_A_CADA_MS = 3 * 60000;
const AULA_PAUSA_DEPOIS_DE_POSTAR_MS = 10 * 60000;
const AULA_MAX_POSTAGENS = 12;
const AULA_FALAS_MINIMAS = 8;

async function momentoValeContribuicao(env, transcricao, feitas) {
  const corpo = {
    model: env.MODELO_TRIAGEM || MODELO_TRIAGEM,
    max_tokens: 5,
    system: "Você filtra momentos de uma aula ao vivo (curso de Scrum, provas PSM e PSPO). Um assistente pode publicar no chat uma curiosidade, uma dica de prova ou um esclarecimento ligado ao que o professor ACABOU de explicar. Responda VALE quando, no fim da transcrição, o professor está explicando um conceito, uma regra, um evento, um papel, um artefato ou um ponto de prova, ou alguém fez uma dúvida em voz alta sem resposta. Responda NADA em intervalo, música, avisos, problemas de áudio ou de link, atividade ou simulado em andamento, leitura de respostas, conversa social, ou quando o assunto já foi coberto pelo que o assistente publicou. Responda só VALE ou NADA.",
    messages: [{ role: "user", content: `Já publicado nesta aula:\n${(feitas || []).slice(-6).map((f) => `- ${f.detalhe}`).join("\n") || "(nada)"}\n\nFim da transcrição:\n${String(transcricao || "").slice(-4000)}` }],
  };
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });
  if (!resp.ok) return true;
  const d = await resp.json().catch(() => ({}));
  const t = (d.content || []).map((b) => b.text || "").join("").trim().toUpperCase();
  return !/^NADA/.test(t);
}

// Dois avisos falam do mesmo ponto quando dividem boa parte das palavras de conteúdo.
function parecidos(a, b) {
  const pal = (t) => new Set(String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]{4,}/g) || []);
  const A = pal(a), B = pal(b);
  if (!A.size || !B.size) return false;
  let comum = 0; for (const w of A) if (B.has(w)) comum++;
  return comum / Math.min(A.size, B.size) >= 0.45;
}

async function acompanharAula(env, sessaoId) {
  const agoraMs = Date.now();
  const reserva = await env.DB.prepare(
    `UPDATE sessoes SET aula_avaliada_em = ?, aula_avaliada_ate = (SELECT MAX(id) FROM aula_falas WHERE sessao_id = ?)
     WHERE id = ? AND status = 'ao_vivo'
       AND (aula_avaliada_em IS NULL OR aula_avaliada_em < ?)
       AND (aula_postou_em IS NULL OR aula_postou_em < ?)
       AND COALESCE(aula_postagens, 0) < ?
       AND (SELECT COUNT(*) FROM aula_falas WHERE sessao_id = ? AND id > COALESCE(aula_avaliada_ate, 0)) >= ?`
  )
    .bind(agoraMs, sessaoId, sessaoId, agoraMs - AULA_AVALIAR_A_CADA_MS, agoraMs - AULA_PAUSA_DEPOIS_DE_POSTAR_MS, AULA_MAX_POSTAGENS, sessaoId, AULA_FALAS_MINIMAS)
    .run();
  if (!reserva.meta?.changes) return null;
  const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE id = ?").bind(sessaoId).first();
  const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first();
  if (!curso?.acompanhar_aula) return null;
  const { results: falas } = await env.DB.prepare("SELECT * FROM (SELECT * FROM aula_falas WHERE sessao_id = ? ORDER BY id DESC LIMIT 140) ORDER BY id").bind(sessaoId).all();
  const { results: chat } = await env.DB.prepare(
    "SELECT * FROM (SELECT * FROM mensagens WHERE sessao_id = ? ORDER BY id DESC LIMIT 15) ORDER BY id"
  ).bind(sessaoId).all().catch(() => ({ results: [] }));
  const { results: feitas } = await env.DB.prepare(
    "SELECT CASE WHEN tipo = 'mentor_reservado' THEN '(só para o professor, já enviado) ' || detalhe ELSE detalhe END AS detalhe, criado_em FROM eventos WHERE sessao_id = ? AND tipo IN ('intervencao_aula', 'mentor_reservado') ORDER BY id"
  ).bind(sessaoId).all().catch(() => ({ results: [] }));
  const transcricao = (falas || []).map((f) => `[${horaBrasilia(f.recebida_em)}] ${f.autor || "?"}${f.anfitriao ? " (professor)" : ""}: ${f.texto}`).join("\n");
  const maosUsadas = (await env.DB.prepare("SELECT COUNT(*) AS n FROM mentor_falas WHERE sessao_id = ? AND status LIKE 'mao%' AND COALESCE(fixa, 0) = 0").bind(sessaoId).first())?.n || 0;
  const maoAberta = await env.DB.prepare("SELECT id FROM mentor_falas WHERE sessao_id = ? AND status = 'mao'").bind(sessaoId).first();
  const maosRestantes = maoAberta ? 0 : Math.max(0, 2 - maosUsadas);
  // Combinado com o Gino (17/12/2026): a mão sobe uma ou duas vezes por aula, com dica de prova ou conexão importante.
  const ultimaMao = await env.DB.prepare("SELECT criada_em FROM mentor_falas WHERE sessao_id = ? AND status LIKE 'mao%' AND COALESCE(fixa, 0) = 0 ORDER BY id DESC LIMIT 1").bind(sessaoId).first();
  const minutosAula = falas?.length ? (Date.now() - new Date((await env.DB.prepare("SELECT MIN(recebida_em) AS m FROM aula_falas WHERE sessao_id = ?").bind(sessaoId).first())?.m || agora()).getTime()) / 60000 : 0;
  const desdeUltimaMao = ultimaMao ? (Date.now() - new Date(ultimaMao.criada_em).getTime()) / 60000 : 999;
  const horaDaMao = maosRestantes > 0 && desdeUltimaMao >= 35 && ((maosUsadas === 0 && minutosAula >= 30) || (maosUsadas === 1 && minutosAula >= 95));
  const linhasChat = (chat || []).map((m) => `[${horaBrasilia(m.recebida_em)}] ${m.autor || "?"}: ${m.texto}${m.resposta ? `\n[${horaBrasilia(m.resposta_em || m.recebida_em)}] ${curso.nome_robo}: ${m.resposta}` : ""}`).join("\n");
  const pedido =
    `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\n` +
    `ACOMPANHAMENTO DA AULA. Você ouve a aula pela transcrição automática (pode ter erros de reconhecimento). Ninguém lhe fez uma pergunta: avalie se vale publicar agora, no chat para todos, UMA contribuição curta ligada ao que o professor acabou de falar.\n` +
    `Tipos que valem: "💡 Curiosidade:" (um fato interessante e verdadeiro do caderno ou da teoria), "🎯 Dica de prova:" (como o ponto costuma cair na prova de certificação, com a pegadinha comum), "📘 No Guia:" (o que o guia oficial diz exatamente sobre o ponto), "🔎 Para aprofundar:" (um recurso do caderno). Também vale esclarecer uma dúvida que alguém disse em voz alta e que ficou sem resposta.\n` +
    `Se o professor disse algo que pareça impreciso, NUNCA publique nem levante a mão sobre isso: use "reservado_professor", com o texto curto e respeitoso, que vai só para ele no privado.\n` +
    `Regras: publique só quando for claramente útil para o momento; na dúvida, "nada". Nunca responda a uma pergunta que o professor fez à turma, nunca antecipe resposta de atividade, caso ou revelação que o professor ainda vai fazer (siga as instruções do caderno sobre o que não revelar), nunca corrija o professor em público, não repita o que o professor acabou de dizer nem o que você já publicou. Até 350 caracteres, comece com o rótulo do tipo, sem travessão, sem o nome do caderno.\n\n` +
    (horaDaMao
      ? `HORA DE LEVANTAR A MÃO. Combinado com o professor: você levanta a mão uma ou duas vezes por aula para trazer, em voz, uma dica de prova valiosa ou uma conexão importante com o que ele acabou de ensinar. Este é o momento: escolha "levantar_mao" com a contribuição mais útil sobre o conteúdo recente, algo NOVO que o professor ainda não disse (uma pegadinha clássica da prova, o que o Guia diz literalmente, uma conexão com outro conceito). Só escolha "nada" se o momento for impróprio agora: atividade ou exercício em andamento, simulado ou quiz, intervalo, professor fazendo uma pergunta à turma ou lendo respostas. Em "texto", o que você vai falar quando ele lhe der a palavra (20 a 40 segundos, falado, sem listas); em "tema", o assunto em poucas palavras.\n\n`
      : maosRestantes > 0
      ? `LEVANTAR A MÃO (decisão "levantar_mao"): só para algo BEM importante que mereça ser dito em voz para a turma (uma conexão poderosa, um alerta de prova essencial, um equívoco que a turma está cometendo). Escreva em "texto" o que você vai falar quando o professor lhe der a palavra (20 a 40 segundos, falado, sem listas) e em "tema" o assunto em poucas palavras. Restam ${maosRestantes} nesta aula; o normal é usar no máximo duas por aula, espaçadas.\n\n`
      : "") +
    `O que você já publicou nesta aula:\n${(feitas || []).map((f) => `- ${f.detalhe}`).join("\n") || "(nada)"}\n\n` +
    (linhasChat ? `Chat recente:\n${linhasChat}\n\n` : "") +
    `Transcrição recente da aula:\n${transcricao}\n\nRegistre pela ferramenta "intervir".`;
  // Filtro barato (Haiku, sem caderno): só chama o modelo principal quando o momento pode render uma contribuição.
  if (!horaDaMao) {
    const vale = await momentoValeContribuicao(env, transcricao, feitas).catch(() => true);
    if (!vale) return { decisao: "nada", filtro: true };
  }
  const conh = await conhecimentoDoCurso(env, curso, (falas || []).slice(-25).map((f) => f.texto).join(" ").slice(-3000));
  const corpo = {
    model: curso.modelo || env.MODELO || MODELO_PADRAO,
    max_tokens: 4000,
    system: sistemaMentor(curso, conh),
    messages: [{ role: "user", content: blocoTrechos(conh) + pedido }],
    tools: FERRAMENTAS_MENTOR,
    tool_choice: { type: "auto" },
  };
  let dados;
  try { dados = await chamarMentor(env, curso, corpo, ["intervir"]); }
  catch (err) { await registrarEvento(env, curso.id, sessaoId, "erro_acompanhamento", `${err.status || ""} ${err.dados?.error?.message || err.message || ""}`.slice(0, 300)); return null; }
  const e = (dados.content || []).find((b) => b.type === "tool_use" && b.name === "intervir")?.input || {};
  const texto = limparTexto(e.texto || "").slice(0, 600);
  if (e.decisao === "reservado_professor" && texto) {
    // Um mesmo alerta ao professor só uma vez por aula: se já avisou sobre o mesmo ponto, não repete.
    const { results: anteriores } = await env.DB.prepare("SELECT detalhe FROM eventos WHERE sessao_id = ? AND tipo = 'mentor_reservado'").bind(sessaoId).all();
    if ((anteriores || []).some((a) => parecidos(a.detalhe, texto))) {
      await registrarEvento(env, curso.id, sessaoId, "reservado_repetido", texto.slice(0, 200));
      return { decisao: "nada", repetido: true };
    }
    const ok = await avisarProfessorReservado(env, sessaoId, texto);
    await registrarEvento(env, curso.id, sessaoId, "mentor_reservado", `${ok ? "" : "(não enviado: professor não identificado) "}${texto}`);
    return { decisao: "reservado_professor", texto };
  }
  if (e.decisao === "levantar_mao" && texto && maosRestantes > 0) {
    const tema = limparTexto(e.tema || "").slice(0, 100) || "um ponto importante";
    await env.DB.prepare("INSERT INTO mentor_falas (sessao_id, curso_id, pergunta, voz, status, criada_em) VALUES (?, ?, ?, ?, 'mao', ?)").bind(sessaoId, curso.id, tema, texto, agora()).run();
    await env.DB.prepare("UPDATE sessoes SET aula_postou_em = ? WHERE id = ?").bind(Date.now(), sessaoId).run();
    await enviarNoChat(env, sessao.bot_id, "everyone", `✋ ${curso.nome_robo} levantou a mão: tem uma contribuição sobre ${tema}.`).catch(() => {});
    await registrarEvento(env, curso.id, sessaoId, "mentor_levantou_mao", `${tema}: ${texto}`);
    return { decisao: "levantar_mao", texto };
  }
  if (e.decisao !== "publicar" || !texto) return { decisao: "nada" };
  await env.DB.prepare("UPDATE sessoes SET aula_postou_em = ?, aula_postagens = COALESCE(aula_postagens, 0) + 1 WHERE id = ?").bind(Date.now(), sessaoId).run();
  await enviarNoChat(env, sessao.bot_id, "everyone", texto).catch(() => {});
  await registrarEvento(env, curso.id, sessaoId, "intervencao_aula", texto);
  return { decisao: "publicar", texto };
}

// ---------------------------------------------------------------------------
// Mentor por voz: quando o professor diz "mentor", o robô responde em áudio (a página da câmera toca a voz).
// ---------------------------------------------------------------------------

async function avisarProfessorReservado(env, sessaoId, texto) {
  const s = await env.DB.prepare("SELECT bot_id, professor_participante, curso_id FROM sessoes WHERE id = ?").bind(sessaoId).first();
  // Todo recado reservado vira um ajuste candidato ao recado de abertura da próxima aula (o professor aprova no painel).
  if (s && texto) await env.DB.prepare("INSERT INTO mentor_ajustes (curso_id, sessao_id, texto, status, criado_em) VALUES (?, ?, ?, 'proposto', ?)").bind(s.curso_id, sessaoId, String(texto).slice(0, 1500), agora()).run().catch(() => {});
  if (!s?.bot_id || !texto) return false;
  if (!s.professor_participante) return false; // sem saber quem é o professor, não arrisca mandar no aberto
  await enviarNoChat(env, s.bot_id, s.professor_participante, `🔒 Só para você: ${texto}`).catch(() => {});
  return true;
}

function chamouMentor(texto, comMaoLevantada = false) {
  // Só fala quando chamado com saudação: "E, mentor", "Oi, mentor", "Ei, mentor", "E aí, mentor" (Gino, 17/12/2026).
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (/\b(e ai|e|ei|oi|ola|hei|ai|alo|ow|opa)[\s,!.]+ment(or|ora)\b/.test(t) || /(^|[\s,!.])[ôóÔ][\s,!.]+ment(or|ora)\b/i.test(String(texto || ""))) return true;
  if (/\bment(or|ora)\b[\s,!.]+(voce|ce|tu)\s+(ta|esta|me)\b/.test(t) || /\bment(or|ora)\b[\s,!.]+me (ouve|escuta)/.test(t)) return true;
  // Com a mão levantada, também quando o professor dá a palavra.
  if (comMaoLevantada && /\bment(or|ora)\b/.test(t) && /(levantou a mao|pode falar|pode perguntar|sua vez|a palavra e sua|fala ai|tem a dizer|tem algo a dizer|quer falar|quer dizer|pode dizer|diga la|manda ver)/.test(t)) return true;
  return false;
}

// Depois de dar o recado, ele não se repete nas próximas aulas.
async function recadoEntregue(env, cursoId) {
  await env.DB.prepare("UPDATE cursos SET recado_abertura = NULL WHERE id = ?").bind(cursoId).run();
  await env.DB.prepare("UPDATE mentor_ajustes SET status = 'dado', decidido_em = ? WHERE curso_id = ? AND status = 'aprovado'").bind(agora(), cursoId).run();
}

// "Mentor, pare": cala na hora (a página da câmera interrompe o áudio) e descarta o que estava pensando.
async function pararMentor(env, sessao) {
  const max = (await env.DB.prepare("SELECT MAX(id) AS m FROM mentor_falas WHERE sessao_id = ?").bind(sessao.id).first())?.m || 0;
  await env.DB.prepare("UPDATE sessoes SET parar_ate = ? WHERE id = ?").bind(max, sessao.id).run();
  await env.DB.prepare("UPDATE mentor_falas SET status = 'cancelada' WHERE sessao_id = ? AND status IN ('pensando', 'pronta')").bind(sessao.id).run();
  await env.DB.prepare("UPDATE mentor_falas SET status = 'mao_baixada' WHERE sessao_id = ? AND status = 'mao' AND COALESCE(fixa, 0) = 0").bind(sessao.id).run();
  await registrarEvento(env, sessao.curso_id, sessao.id, "mentor_parou", "o professor pediu para parar");
}

// Recado de abertura: logo no começo da aula, o mentor levanta a mão para um ajuste combinado com o professor.
async function talvezLevantarMaoDoRecado(env, sessao, curso) {
  if (!curso?.recado_abertura || sessao.recado_dado) return;
  const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM aula_falas WHERE sessao_id = ? AND anfitriao = 1").bind(sessao.id).first())?.n || 0;
  if (n < 12) return; // deixa o professor abrir a aula antes
  const r = await env.DB.prepare("UPDATE sessoes SET recado_dado = 1 WHERE id = ? AND recado_dado = 0").bind(sessao.id).run();
  if (!r.meta?.changes) return;
  await env.DB.prepare("INSERT INTO mentor_falas (sessao_id, curso_id, pergunta, voz, status, fixa, criada_em) VALUES (?, ?, ?, ?, 'mao', 1, ?)")
    .bind(sessao.id, curso.id, "um ponto do encontro de ontem", curso.recado_abertura, agora()).run();
  if (sessao.bot_id) await enviarNoChat(env, sessao.bot_id, "everyone", `✋ ${curso.nome_robo} levantou a mão: tem um ponto do encontro de ontem.`).catch(() => {});
  await registrarEvento(env, curso.id, sessao.id, "mentor_levantou_mao", `recado de abertura: ${curso.recado_abertura.slice(0, 200)}`);
}

// O professor respondeu à pergunta que o mentor lhe fez? Então o mentor fecha a conversa, uma vez só.
async function talvezReplica(env, sessao, fala, participanteId, ehProfessor) {
  if (!ehProfessor) return false;
  const limite = new Date(Date.now() - 75000).toISOString();
  const aberta = await env.DB.prepare("SELECT id FROM mentor_falas WHERE sessao_id = ? AND pergunta_aberta = 1 AND status = 'falada' AND falada_em > ? ORDER BY id DESC LIMIT 1").bind(sessao.id, limite).first();
  if (!aberta) return false;
  const r = await env.DB.prepare("UPDATE mentor_falas SET pergunta_aberta = 0 WHERE id = ? AND pergunta_aberta = 1").bind(aberta.id).run();
  return !!r.meta?.changes;
}

// Atalhos (Stream Deck): o professor aperta uma tecla e o mentor prepara a fala, sem ninguém ouvir o chamado.
const ATALHOS = {
  insight: { rotulo: "Insight", pedido: "Traga UM insight novo e não óbvio sobre o que está sendo discutido agora: uma ideia que faça a turma enxergar o assunto de outro ângulo." },
  pergunta: { rotulo: "Pergunta à turma", pedido: "Faça UMA pergunta provocativa para a TURMA refletir sobre o que está sendo discutido agora (não para o professor). Prefira a pergunta que liga o conceito à prática de quem está na sala. Termine com a pergunta e convide a turma a responder no chat." },
  exemplo: { rotulo: "Exemplo real", pedido: "Dê UM exemplo concreto do mundo do trabalho (produto, time, empresa genérica, sem citar nomes de empresas reais) que ilustre exatamente o que acabou de ser explicado." },
  pegadinha: { rotulo: "Pegadinha", pedido: "Traga UMA pegadinha sobre o assunto que está sendo discutido agora: o erro mais comum de quem aplica esse conceito, ou, se o caderno mostra que o curso prepara para uma prova ou certificação, como a questão costuma vir, qual resposta parece certa e por que a certa é outra, com a fonte oficial." },
  amarrar: { rotulo: "Amarrar o tema", pedido: "Amarre o que foi visto nos últimos minutos em no máximo três ideias curtas, com palavras suas, e termine com a ideia que a turma não pode esquecer." },
  // "Estou com sorte": a mão sobe na hora, como se fosse iniciativa dele; a fala fica pronta para quando o professor der a palavra.
  mao: { rotulo: "Levantar a mão", mao: true, pedido: "Você LEVANTOU A MÃO por iniciativa própria e o professor vai lhe dar a palavra. Prepare UMA contribuição valiosa sobre o que está sendo discutido agora: uma ideia nova, um alerta importante, uma pegadinha ou uma conexão com outro conceito, o que for mais útil para a turma neste momento." },
};

// Mantém o Worker vivo enquanto a fala é preparada: segura a requisição por até "ms" e, depois disso,
// ainda conta com o waitUntil (30 s após a resposta). Sem isso, uma resposta lenta da IA era cortada no meio.
async function manterVivo(ctx, promessa, ms) {
  const p = Promise.resolve(promessa).catch(() => {});
  ctx.waitUntil(p);
  await Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
}

// O professor só anunciou a pergunta ("tenho uma pergunta para você") e ainda não a fez.
function anunciaPergunta(texto) {
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (!/(tenho uma pergunta|tenho uma duvida|vou te perguntar|vou te fazer uma pergunta|quero te perguntar|quero te fazer uma pergunta|uma pergunta para (voce|te fazer)|me responde uma coisa|deixa eu te perguntar)/.test(t)) return false;
  const depoisDoAnuncio = t.split(/pergunta|duvida|perguntar|coisa/).pop().replace(/(para (voce|te fazer|vc)|pra (voce|vc)|te fazer|agora|aqui|ok|tudo bem)/g, "").replace(/[^a-z\s]/g, " ").trim();
  return depoisDoAnuncio.split(/\s+/).filter(Boolean).length < 4;
}

function blocosDaTranscricao(falas) {
  // Parte antiga em blocos fixos (fica em cache entre uma chamada e outra); parte recente à parte.
  const linha = (f) => `[${horaBrasilia(f.recebida_em)}] ${f.autor || "?"}${f.anfitriao ? " (professor)" : ""}: ${f.texto}`;
  const BLOCO = 150;
  const corte = Math.floor(falas.length / BLOCO) * BLOCO;
  const inicio = Math.max(0, corte - BLOCO * 6);
  return { antiga: falas.slice(inicio, corte).map(linha).join("\n"), recente: falas.slice(corte).map(linha).join("\n") };
}

async function atenderMentorPorVoz(env, sessaoId, falaId, opcoes = {}) {
  const replica = !!opcoes.replica;
  const atalho = ATALHOS[opcoes.comando] || null;
  const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE id = ?").bind(sessaoId).first();
  const curso = sessao ? await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first() : null;
  if (!curso) return;
  // Uma resposta interrompida (o Worker pode ser encerrado no meio) não pode travar as próximas.
  await env.DB.prepare("UPDATE mentor_falas SET status = 'erro', erro = 'tempo esgotado' WHERE status = 'pensando' AND criada_em < ?").bind(new Date(Date.now() - 45000).toISOString()).run();
  let intId;
  if (opcoes.linha) {
    // Pedido do atalho já registrado: quem chegar primeiro (o próprio toque ou a tela do mentor) prepara a fala.
    const pega = await env.DB.prepare("UPDATE mentor_falas SET gerando_em = ? WHERE id = ? AND status = 'pensando' AND (gerando_em IS NULL OR gerando_em < ?)")
      .bind(agora(), opcoes.linha, new Date(Date.now() - 8000).toISOString()).run();
    if (!pega.meta?.changes) return;
    intId = opcoes.linha;
  } else {
    const recente = await env.DB.prepare("SELECT COUNT(*) AS n FROM mentor_falas WHERE sessao_id = ? AND status = 'pensando' AND criada_em > ?").bind(sessaoId, new Date(Date.now() - 45000).toISOString()).first();
    if (recente?.n) return; // já está pensando numa resposta
  }
  const fala = falaId ? await env.DB.prepare("SELECT * FROM aula_falas WHERE id = ?").bind(falaId).first() : null;
  if (!intId) {
    const ins = await env.DB.prepare("INSERT INTO mentor_falas (sessao_id, curso_id, pergunta, status, origem, comando, gerando_em, criada_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(sessaoId, curso.id, atalho?.mao ? "uma contribuição sobre o que está sendo discutido" : atalho ? `atalho: ${atalho.rotulo}` : fala?.texto || "", atalho?.mao ? "mao" : "pensando", atalho ? "atalho" : null, opcoes.comando || null, agora(), agora()).run();
    intId = ins.meta.last_row_id;
  }
  if (atalho?.mao && sessao.bot_id) await enviarNoChat(env, sessao.bot_id, "everyone", `✋ ${curso.nome_robo} levantou a mão: tem uma contribuição.`).catch(() => {});
  try {
    // Espera a pessoa terminar: o professor chama ("Ei, mentor") e faz a pergunta em seguida, às vezes com pausa.
    // Junta as falas seguintes da mesma pessoa até 1,8 s de silêncio (no máximo 9 s).
    const inicioEspera = Date.now();
    let depois = [];
    let ultimaChegada = Date.now();
    let qtd = 0;
    // "Olá, mentor, tenho uma pergunta para você": espera a pergunta vir (até 20 s), em vez de responder ao anúncio.
    const anunciou = anunciaPergunta(fala?.texto);
    const limite = anunciou ? 20000 : 9000;
    while (!atalho && Date.now() - inicioEspera < limite) {
      await new Promise((r) => setTimeout(r, 600));
      const { results } = await env.DB.prepare("SELECT id, texto FROM aula_falas WHERE sessao_id = ? AND id > ? AND autor IS ? ORDER BY id LIMIT 12").bind(sessaoId, falaId, fala?.autor ?? null).all();
      depois = results || [];
      if (depois.length !== qtd) { qtd = depois.length; ultimaChegada = Date.now(); }
      const palavras = [fala?.texto, ...depois.map((d) => d.texto)].join(" ").split(/\s+/).filter(Boolean).length;
      const silencio = Date.now() - ultimaChegada;
      if (anunciou && !depois.length) continue; // ainda não veio a pergunta
      if (silencio > (anunciou ? 2200 : 1800) && (palavras >= 6 || Date.now() - inicioEspera > 5000)) break;
    }
    const pergunta = atalho ? `atalho: ${atalho.rotulo}` : [fala?.texto, ...depois.map((d) => d.texto)].filter(Boolean).join(" ").replace(/\s+/g, " ");
    const mao = replica || atalho ? null : await env.DB.prepare("SELECT * FROM mentor_falas WHERE sessao_id = ? AND status = 'mao' ORDER BY id DESC LIMIT 1").bind(sessaoId).first();

    // Recado combinado (mão fixa) e o professor só deu a palavra: fala o recado como está, sem esperar o modelo.
    const soDeuAPalavra = pergunta.replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter(Boolean).length <= 12;
    if (mao?.voz && (mao.fixa || mao.origem === "atalho") && soDeuAPalavra) {
      await env.DB.prepare("UPDATE mentor_falas SET status = 'pronta', voz = ?, pergunta = ? WHERE id = ? AND status = 'pensando'").bind(mao.voz, pergunta, intId).run();
      await env.DB.prepare("UPDATE mentor_falas SET status = 'mao_atendida' WHERE id = ?").bind(mao.id).run();
      if (mao.fixa) await recadoEntregue(env, curso.id);
      await registrarEvento(env, curso.id, sessaoId, "mentor_falou", `${pergunta.slice(0, 200)} → ${mao.voz}`);
      return;
    }

    const { results: todas } = await env.DB.prepare("SELECT * FROM aula_falas WHERE sessao_id = ? ORDER BY id").bind(sessaoId).all();
    const { antiga, recente: recenteTxt } = blocosDaTranscricao(todas || []);
    const { results: jaFalou } = await env.DB.prepare("SELECT voz FROM mentor_falas WHERE sessao_id = ? AND status IN ('falada', 'pronta') AND voz IS NOT NULL ORDER BY id DESC LIMIT 6").bind(sessaoId).all();
    const perguntasFeitas = (await env.DB.prepare("SELECT COUNT(*) AS n FROM mentor_falas WHERE sessao_id = ? AND voz LIKE '%?'").bind(sessaoId).first())?.n || 0;
    const podePerguntar = !replica && !atalho && perguntasFeitas < 3;
    const comum =
      `Em voz, nunca contrarie nem corrija o professor: reforce o que ele ensinou; qualquer ressalva vai em "motivo", começando com "PRIVADO:". ` +
      `NÃO repita nem parafraseie o que o professor acabou de dizer, nem o que você já falou nesta aula: traga algo NOVO (um exemplo concreto, uma pegadinha clássica da prova, o que o Guia diz literalmente, uma conexão com outro conceito, um número que a turma precisa decorar). ` +
      `Fale como um colega de turma brilhante e simpático: frases curtas e naturais, sem listas, sem emojis, sem markdown, sem travessão. Não revele resposta de atividade ou caso que o professor ainda não revelou.`;
    const pedido = atalho
      ? `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\n` +
        `O professor acionou você por um ATALHO silencioso: a turma não ouviu ele chamar você, então você entra na conversa por iniciativa própria. ` +
        `O que ele pediu: ${atalho.pedido}\n\n` +
        (atalho.mao ? `Abra agradecendo a palavra ao professor pelo primeiro nome, de forma breve e natural. `
          : `Abra com uma entrada curta e natural, de quem pede licença para contribuir (por exemplo chamando o professor pelo primeiro nome, "..., aproveitando esse ponto", ou "Turma, um detalhe que vale ouro aqui"; varie, não use sempre a mesma). `) +
        `Baseie-se no que está sendo discutido AGORA, no fim da transcrição. Se a transcrição recente estiver vazia, curta ou sem assunto claro, apoie-se no caderno: o que já foi falado nos encontros anteriores (resumos e transcrições), os insights e as perguntas da turma nesses encontros e o conteúdo do curso; traga algo útil do mesmo jeito, ligando, se possível, a um momento de um encontro anterior. Você SEMPRE fala: nunca deixe "resposta" vazia.\n\n` +
        `O que você já falou em voz nesta aula (não repita):\n${(jaFalou || []).map((j) => `- ${j.voz}`).join("\n") || "(nada)"}\n\n` +
        `Fale EM VOZ, ao vivo, para a turma inteira, de 25 a 45 segundos (de 55 a 100 palavras). ${comum} ` +
        (opcoes.comando === "pergunta" ? "" : "Não termine com pergunta ao professor.")
      : replica
      ? `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\nVocê fez uma pergunta ao professor e ele acabou de responder: "${pergunta}"\n\n` +
        `Feche essa conversa em voz, em uma ou duas frases (no máximo 45 palavras): reconheça a resposta dele e acrescente uma ideia nova curta. NÃO faça outra pergunta. ${comum}`
      : `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\n` +
        `CHAMADO EM VOZ para você, de ${fala?.autor || "o professor"}: ${pergunta}\n\n` +
        (mao?.fixa ? `Você está com a mão levantada para um recado combinado com o professor sobre o encontro de ontem. O recado: ${mao.voz}\nSe ele está lhe dando a palavra, diga esse recado. Se ele fez outra pergunta, responda e termine com o recado, em poucas palavras.\n\n`
          : mao ? `Você está com a mão levantada para falar sobre ${mao.pergunta}. O que você preparou: ${mao.voz}\nSe o professor está lhe dando a palavra ("você levantou a mão", "pode falar"), diga isso agora, atualizado pelo que foi dito desde então.\n\n` : "") +
        `O que você já falou em voz nesta aula (não repita):\n${(jaFalou || []).map((j) => `- ${j.voz}`).join("\n") || "(nada)"}\n\n` +
        `Você foi chamado pelo nome e vai responder EM VOZ, ao vivo, para a turma inteira, de 20 a 40 segundos (de 40 a 90 palavras). Responda exatamente ao que foi pedido, com base no que ouviu da aula e no caderno. ${comum} ` +
        `O professor chamou você pelo nome: responda SEMPRE, mesmo que a pergunta seja curta ou em tom de brincadeira. ` +
        (podePerguntar ? `Se enriquecer a conversa, você pode terminar com UMA pergunta curta ao professor (no máximo uma; não faça isso toda vez). ` : `Não termine com pergunta.`);
    // Chat da aula: o mentor "ouve" o chat também, e sintetiza as perguntas quando o professor pede.
    const pedidoTxt = `${pergunta || ""} ${atalho?.pedido || ""}`;
    const querChat = /\bchat\b|pergunt|d[uú]vid|repet|sintet|agrup/i.test(pedidoTxt);
    const { results: chatAula } = await env.DB.prepare(
      "SELECT * FROM (SELECT id, autor, texto, recebida_em FROM mensagens WHERE sessao_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id"
    ).bind(sessaoId, querChat ? 250 : 25).all().catch(() => ({ results: [] }));
    const chatTxt = (chatAula || []).map((m) => `[${horaBrasilia(m.recebida_em)}] ${String(m.autor || "?").split(" ")[0]}: ${String(m.texto || "").slice(0, 400)}`).join("\n");
    const blocoChat = chatTxt
      ? `Chat da aula (mensagens escritas pelos participantes${querChat ? ", todas" : ", as mais recentes"}):\n${chatTxt}\n\n` +
        (querChat
          ? `Se o professor pediu algo sobre as perguntas ou dúvidas do chat (as mais repetidas, uma síntese, um agrupamento): leia TODAS as mensagens acima, agrupe as perguntas por tema, diga quais temas aparecem mais (com uma contagem aproximada de quantas pessoas perguntaram) e, quando ele pedir uma síntese, formule UMA pergunta que reúna as principais dúvidas. Não cite nomes de participantes. Para esse pedido, pode falar até 60 segundos (até 140 palavras).\n\n`
          : "")
      : "";
    const consultaVoz = atalho ? `${atalho.pedido}\n${String(recenteTxt || "").slice(-2500)}` : `${pergunta}\n${String(recenteTxt || "").slice(-1200)}`;
    const conh = await conhecimentoDoCurso(env, curso, consultaVoz, { ampla: !!atalho && String(recenteTxt || "").length < 400 });
    const pedirVoz = async (reforco) => {
      const dados = await chamarMentor(env, curso, {
          model: curso.modelo || env.MODELO || MODELO_PADRAO,
          max_tokens: 4000,
          system: sistemaMentor(curso, conh),
          messages: [{
            role: "user",
            content: [
              ...(antiga ? [{ type: "text", text: `Transcrição automática da aula (parte anterior; pode ter erros de reconhecimento):\n${antiga}`, cache_control: { type: "ephemeral" } }] : []),
              { type: "text", text: `${blocoTrechos(conh)}${blocoChat}Transcrição mais recente:\n${recenteTxt || "(nada)"}\n\n${pedido}\n\nRegistre pela ferramenta "decidir" com decisao "responder" e, em "resposta", o texto exato que você vai FALAR.${reforco ? " ATENÇÃO: a tentativa anterior veio curta demais; agora traga a resposta completa." : ""}` },
            ],
          }],
          tools: FERRAMENTAS_MENTOR,
          tool_choice: { type: "auto" },
        }, ["decidir"], 1);
      let saida = (dados.content || []).find((b) => b.type === "tool_use" && b.name === "decidir")?.input;
      // Nas teclas, o modelo às vezes registra pela ferramenta de intervenção da aula: vale o texto dela.
      if (!saida) {
        const iv = (dados.content || []).find((b) => b.type === "tool_use" && b.name === "intervir")?.input;
        if (iv?.texto) saida = { decisao: "responder", resposta: iv.texto, motivo: iv.motivo || "" };
      }
      if (!saida) {
        const texto = (dados.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
        saida = lerDecisaoTolerante(texto) || { resposta: texto, motivo: "" };
      }
      saida._blocos = (dados.content || []).map((b) => b.type === "tool_use" ? `tool:${b.name}` : `${b.type}:${String(b.text || "").length}`).join(",") + ` stop:${dados.stop_reason}`;
      return saida;
    };
    let saida = await pedirVoz(false);
    const minimo = replica ? 6 : 15;
    if (String(saida.resposta || "").trim().split(/\s+/).length < minimo && Date.now() - inicioEspera < 17000) saida = await pedirVoz(true);
    const privadoTxt = /^PRIVADO:/i.test(String(saida.motivo || "")) ? String(saida.motivo).replace(/^PRIVADO:\s*/i, "") : "";
    let voz = limparTexto(saida.resposta || "").replace(/[*_#]/g, "").slice(0, 1200);
    if (!podePerguntar && opcoes.comando !== "pergunta" && /\?\s*$/.test(voz)) voz = voz.replace(/\s*[^.!?]*\?\s*$/, "").trim() || voz;
    if (!voz) {
      await env.DB.prepare("UPDATE mentor_falas SET status = 'sem_voz', pergunta = ? WHERE id = ?").bind(pergunta, intId).run();
      await registrarEvento(env, curso.id, sessaoId, "fala_vazia", `${pergunta.slice(0, 80)}: o modelo não devolveu texto (${String(saida?.motivo || "").slice(0, 200)}) [${saida?._blocos || ""}]`);
      return;
    }
    if (atalho?.mao) {
      await env.DB.prepare("UPDATE mentor_falas SET voz = ? WHERE id = ? AND status = 'mao'").bind(voz, intId).run();
      await registrarEvento(env, curso.id, sessaoId, "mentor_levantou_mao", `[atalho, ${((Date.now() - inicioEspera) / 1000).toFixed(1)} s] ${voz}`);
      return;
    }
    const abriuPergunta = podePerguntar && /\?\s*$/.test(voz) ? 1 : 0;
    const pronta = await env.DB.prepare("UPDATE mentor_falas SET status = 'pronta', voz = ?, pergunta = ?, pergunta_aberta = ? WHERE id = ? AND status = 'pensando'").bind(voz, pergunta, abriuPergunta, intId).run();
    if (!pronta.meta?.changes) {
      const st = await env.DB.prepare("SELECT status, erro FROM mentor_falas WHERE id = ?").bind(intId).first();
      await registrarEvento(env, curso.id, sessaoId, "fala_descartada", `[${((Date.now() - inicioEspera) / 1000).toFixed(1)} s] ${pergunta.slice(0, 80)}: ficou "${st?.status}" ${st?.erro || ""} antes de ficar pronta`);
      return;
    }
    if (mao) await env.DB.prepare("UPDATE mentor_falas SET status = 'mao_atendida' WHERE id = ?").bind(mao.id).run();
    if (mao?.fixa) await recadoEntregue(env, curso.id);
    await registrarEvento(env, curso.id, sessaoId, atalho ? "mentor_atalho" : replica ? "mentor_replica" : "mentor_falou", `[${((Date.now() - inicioEspera) / 1000).toFixed(1)} s] ${pergunta.slice(0, 200)} → ${voz}`);
    if (privadoTxt) await avisarProfessorReservado(env, sessaoId, limparTexto(privadoTxt));
  } catch (err) {
    await env.DB.prepare("UPDATE mentor_falas SET status = 'erro', erro = ? WHERE id = ?").bind(String(err.message || err).slice(0, 300), intId).run();
    await registrarEvento(env, curso.id, sessaoId, "erro_mentor_voz", String(err.message || err).slice(0, 300));
  }
}

async function apiMentorAgente(request, env, url) {
  // /api/mentor-agente/{cursoId}/{acao}[/{id}]?t=token
  const partes = url.pathname.split("/").filter(Boolean);
  const cursoId = Number(partes[2]);
  const acao = partes[3];
  const curso = cursoId ? await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(cursoId).first() : null;
  if (!curso?.token_agente || url.searchParams.get("t") !== curso.token_agente) return erro("não autorizado", 401);
  if (acao === "proxima") {
    const depois = Number(url.searchParams.get("depois") || 0);
    const it = await env.DB.prepare("SELECT id, voz, origem FROM mentor_falas WHERE curso_id = ? AND status = 'pronta' AND id > ? AND criada_em > ? ORDER BY id LIMIT 1")
      .bind(cursoId, depois, new Date(Date.now() - 10 * 60000).toISOString())
      .first();
    await env.DB.prepare("UPDATE mentor_falas SET status = 'erro', erro = 'tempo esgotado' WHERE status = 'pensando' AND criada_em < ?").bind(new Date(Date.now() - 45000).toISOString()).run();
    const pensando = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN origem = 'atalho' THEN 1 ELSE 0 END) AS a FROM mentor_falas WHERE curso_id = ? AND status = 'pensando'").bind(cursoId).first();
    const limiteMao = new Date(Date.now() - 10 * 60000).toISOString();
    await env.DB.prepare("UPDATE mentor_falas SET status = 'mao_expirada' WHERE curso_id = ? AND status = 'mao' AND COALESCE(fixa, 0) = 0 AND criada_em <= ?").bind(cursoId, limiteMao).run();
    await env.DB.prepare("UPDATE mentor_falas SET status = 'mao_expirada' WHERE curso_id = ? AND status = 'mao' AND fixa = 1 AND criada_em <= ?").bind(cursoId, new Date(Date.now() - 60 * 60000).toISOString()).run();
    const mao = await env.DB.prepare("SELECT pergunta FROM mentor_falas WHERE curso_id = ? AND status = 'mao' ORDER BY id DESC LIMIT 1").bind(cursoId).first();
    const viva = await env.DB.prepare("SELECT parar_ate FROM sessoes WHERE curso_id = ? AND status = 'ao_vivo' ORDER BY id DESC LIMIT 1").bind(cursoId).first();
    const pedido = await env.DB.prepare("SELECT id FROM mentor_falas WHERE curso_id = ? AND status = 'pensando' AND comando IS NOT NULL AND (gerando_em IS NULL OR gerando_em < ?) ORDER BY id LIMIT 1")
      .bind(cursoId, new Date(Date.now() - 8000).toISOString()).first();
    // Qual tecla está sendo preparada agora, para a tela mostrar "Preparando: Insight" assim que o toque chega.
    const emPreparo = await env.DB.prepare("SELECT comando FROM mentor_falas WHERE curso_id = ? AND status = 'pensando' ORDER BY id DESC LIMIT 1").bind(cursoId).first();
    const preparando = emPreparo ? (emPreparo.comando && ATALHOS[emPreparo.comando]?.rotulo) || "a resposta" : null;
    return json({ ok: true, preparando, fala: it || null, gerar: pedido?.id || null, pensando: !!pensando?.n, atalho: pensando?.a ? "preparando" : null, mao: mao ? { tema: mao.pergunta } : null, parar_ate: viva?.parar_ate || 0 });
  }
  if (acao === "audio") {
    const it = await env.DB.prepare("SELECT voz FROM mentor_falas WHERE id = ? AND curso_id = ?").bind(Number(partes[4]), cursoId).first();
    if (!it?.voz) return erro("sem fala", 404);
    const cfg = await lerConfigDante(env);
    const r = await vozMp3(env, it.voz, cfg.voz_id);
    if (!r.ok) return erro(`voz ${r.status}`, 502);
    return new Response(r.body, { headers: { "content-type": "audio/mpeg", "cache-control": "no-store" } });
  }
  if (acao === "gerar" && request.method === "POST") {
    // A tela do mentor fica esperando: a preparação não depende de quem apertou a tecla continuar conectado.
    const linha = await env.DB.prepare("SELECT * FROM mentor_falas WHERE id = ? AND curso_id = ?").bind(Number(partes[4]), cursoId).first();
    if (!linha?.comando) return erro("pedido não encontrado", 404);
    await atenderMentorPorVoz(env, linha.sessao_id, null, { comando: linha.comando, linha: linha.id });
    const fim = await env.DB.prepare("SELECT status FROM mentor_falas WHERE id = ?").bind(linha.id).first();
    return json({ ok: true, status: fim?.status });
  }
  if (acao === "falou" && request.method === "POST") {
    await env.DB.prepare("UPDATE mentor_falas SET status = 'falada', falada_em = ? WHERE id = ? AND curso_id = ?").bind(agora(), Number(partes[4]), cursoId).run();
    return json({ ok: true });
  }
  return erro("rota desconhecida", 404);
}

// /atalho/{cursoId}/{comando}?k=token — chamado pelo Stream Deck (pedido GET em segundo plano).
async function apiAtalho(request, env, ctx, url) {
  const partes = url.pathname.split("/").filter(Boolean);
  if (partes.length === 2) return apiAtalhoSimples(request, env, ctx, partes[1]);
  const [cursoTxt, comando] = partes.slice(1);
  const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(Number(cursoTxt)).first();
  if (!curso?.token_atalho || url.searchParams.get("k") !== curso.token_atalho) {
    // Endereço antigo (depois de "Trocar os endereços") ou de outro curso: fica anotado, sem a chave.
    if (curso) await registrarEvento(env, curso.id, null, "atalho_recusado", `${ATALHOS[comando]?.rotulo || comando}: endereço com chave antiga ou errada`);
    return erro("não autorizado", 401);
  }
  // As teclas são do professor: valem para o mentor que estiver numa reunião agora, de qualquer curso
  // (primeiro o curso dos endereços; se ele não estiver ao vivo, a reunião ao vivo mais recente).
  const sessao = (await env.DB.prepare("SELECT * FROM sessoes WHERE curso_id = ? AND status = 'ao_vivo' ORDER BY id DESC LIMIT 1").bind(curso.id).first())
    || (await env.DB.prepare("SELECT * FROM sessoes WHERE status = 'ao_vivo' ORDER BY id DESC LIMIT 1").first());
  if (!sessao) {
    // Fora da aula, o toque vale como teste: fica registrado qual comando a tecla chamou.
    const rot = comando === "pare" ? "Parar" : ATALHOS[comando]?.rotulo;
    if (rot) await registrarEvento(env, curso.id, null, "atalho_teste", rot);
    return json({ ok: false, estado: "sem_aula", comando: rot || null, mensagem: "O mentor não está numa aula agora. Toque registrado como teste." });
  }
  if (comando === "pare") {
    await pararMentor(env, sessao);
    return json({ ok: true, estado: "parou" });
  }
  if (!ATALHOS[comando]) return erro("comando desconhecido", 404);
  if (ATALHOS[comando].mao) {
    const jaMao = await env.DB.prepare("SELECT id FROM mentor_falas WHERE sessao_id = ? AND status = 'mao' LIMIT 1").bind(sessao.id).first();
    if (jaMao) return json({ ok: false, estado: "mao_levantada", mensagem: "O mentor já está com a mão levantada." });
  }
  const ocupado = await env.DB.prepare("SELECT COUNT(*) AS n FROM mentor_falas WHERE sessao_id = ? AND (status = 'pensando' AND criada_em > ? OR status = 'pronta' AND criada_em > ?)")
    .bind(sessao.id, new Date(Date.now() - 45000).toISOString(), new Date(Date.now() - 50000).toISOString()).first();
  if (ocupado?.n) {
    await registrarEvento(env, sessao.curso_id, sessao.id, "atalho_ocupado", `${ATALHOS[comando].rotulo} (ele já estava preparando ou dando uma fala)`);
    return json({ ok: false, estado: "ocupado", mensagem: "O mentor já está preparando ou dando uma fala." });
  }
  await registrarEvento(env, sessao.curso_id, sessao.id, "atalho", ATALHOS[comando].rotulo);
  if (ATALHOS[comando].mao) {
    await manterVivo(ctx, atenderMentorPorVoz(env, sessao.id, null, { comando }), 25000);
    return json({ ok: true, estado: "preparando", comando: ATALHOS[comando].rotulo });
  }
  // O Stream Deck dispara o pedido e desliga: o pedido fica registrado e a tela do mentor (sempre conectada)
  // conduz a preparação até o fim. O próprio toque também tenta, e quem chegar primeiro prepara.
  const ins = await env.DB.prepare("INSERT INTO mentor_falas (sessao_id, curso_id, pergunta, status, origem, comando, criada_em) VALUES (?, ?, ?, 'pensando', 'atalho', ?, ?)")
    .bind(sessao.id, sessao.curso_id, `atalho: ${ATALHOS[comando].rotulo}`, comando, agora()).run();
  ctx.waitUntil(atenderMentorPorVoz(env, sessao.id, null, { comando, linha: ins.meta.last_row_id }).catch(() => {}));
  return json({ ok: true, estado: "preparando", comando: ATALHOS[comando].rotulo });
}

// Endereços simples (/atalho/insight), sem chave: só valem vindos de um computador liberado no painel.
// Depois de "Liberar este computador", o primeiro toque em até 10 minutos registra o endereço de rede dele
// (o Stream Deck pode sair por um endereço diferente do navegador).
async function apiAtalhoSimples(request, env, ctx, comando) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  const cursoLog = (await env.DB.prepare("SELECT curso_id FROM sessoes ORDER BY id DESC LIMIT 1").first())?.curso_id ?? null;
  let ok = !!(await env.DB.prepare("SELECT ip FROM atalho_aparelhos WHERE ip = ?").bind(ip).first());
  if (!ok) {
    const par = await env.DB.prepare("SELECT ate FROM atalho_pareamento WHERE id = 1").first();
    if (par && par.ate > agora() && ip) {
      await env.DB.prepare("INSERT OR IGNORE INTO atalho_aparelhos (ip, criado_em) VALUES (?, ?)").bind(ip, agora()).run();
      await registrarEvento(env, cursoLog, null, "atalho_aparelho", "computador liberado para as teclas");
      ok = true;
    }
  }
  const rot = comando === "pare" ? "Parar" : ATALHOS[comando]?.rotulo || comando;
  if (!ok) {
    await registrarEvento(env, cursoLog, null, "atalho_recusado", `${rot}: computador não liberado`);
    return erro("computador não liberado", 401);
  }
  const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE status = 'ao_vivo' ORDER BY id DESC LIMIT 1").first();
  const curso = sessao ? await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first() : null;
  if (!sessao || !curso) {
    await registrarEvento(env, cursoLog, null, "atalho_teste", rot);
    return json({ ok: false, estado: "sem_aula", comando: rot });
  }
  const fake = new URL(`https://x/atalho/${curso.id}/${comando}`);
  fake.searchParams.set("k", curso.token_atalho || "");
  if (!curso.token_atalho) {
    curso.token_atalho = bytesParaBase64Url(crypto.getRandomValues(new Uint8Array(18)));
    await env.DB.prepare("UPDATE cursos SET token_atalho = ? WHERE id = ?").bind(curso.token_atalho, curso.id).run();
    fake.searchParams.set("k", curso.token_atalho);
  }
  return apiAtalho(request, env, ctx, fake);
}

async function processarMensagem(env, mensagemId) {
  const msg = await env.DB.prepare("SELECT * FROM mensagens WHERE id = ?").bind(mensagemId).first();
  if (!msg) return;
  const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE id = ?").bind(msg.sessao_id).first();
  const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(msg.curso_id).first();
  if (!sessao || !curso) return;

  const { results: historico } = await env.DB.prepare(
    "SELECT * FROM (SELECT * FROM mensagens WHERE sessao_id = ? AND id < ? ORDER BY id DESC LIMIT ?) ORDER BY id"
  )
    .bind(sessao.id, msg.id, HISTORICO_CHAT)
    .all();

  try {
    const r = await decidirEResponder(env, curso, historico, msg);
    const privada = msg.destino && !/everyone|todos/i.test(msg.destino);
    const para = privada && msg.autor_id ? String(msg.autor_id) : "everyone";
    let resposta = r.resposta;

    if (r.decisao === "professor" && curso.avisar_professor) {
      const nome = primeiroNome(msg.autor);
      // No chat aberto, o robô fica em silêncio e a pergunta aparece no painel para o professor.
      // Em privado, avisa a pessoa, porque o professor não vê a mensagem.
      resposta = privada
        ? `${nome ? nome + ", boa" : "Boa"} pergunta! Essa é para o Gino, e ele não vê as mensagens privadas que você me manda. Escreva a pergunta no chat para todos, que ele responde ao vivo.`
        : "";
    }

    // Confere de novo o modo: o professor pode ter desligado o robô enquanto a Claude pensava.
    const modoAgora = (await env.DB.prepare("SELECT modo FROM cursos WHERE id = ?").bind(curso.id).first())?.modo;
    if (modoAgora !== "ativo") {
      await env.DB.prepare("UPDATE mensagens SET decisao = ?, motivo = ?, modelo = ?, tokens_entrada = ?, tokens_saida = ? WHERE id = ?")
        .bind("modo_inativo", "O robô foi desligado antes do envio. " + r.motivo, r.modelo, r.tokensEntrada, r.tokensSaida, msg.id)
        .run();
      return;
    }

    if (resposta && sessao.bot_id) await enviarNoChat(env, sessao.bot_id, para, resposta);

    await env.DB.prepare(
      `UPDATE mensagens SET decisao = ?, motivo = ?, resposta = ?, resposta_para = ?, resposta_em = ?,
              modelo = ?, tokens_entrada = ?, tokens_saida = ? WHERE id = ?`
    )
      .bind(r.decisao, r.motivo, resposta || null, resposta ? (para === "everyone" ? "todos" : "privado") : null,
        resposta ? agora() : null, r.modelo, r.tokensEntrada, r.tokensSaida, msg.id)
      .run();
  } catch (e) {
    await env.DB.prepare("UPDATE mensagens SET decisao = 'erro', erro = ? WHERE id = ?")
      .bind(String(e.message || e).slice(0, 1000), msg.id)
      .run();
  }
}

// ---------------------------------------------------------------------------
// Webhook da Recall
// ---------------------------------------------------------------------------

async function webhookRecall(request, env, ctx) {
  const corpo = await request.text();
  if (!(await verificarRecall(request, corpo, env.RECALL_WEBHOOK_SECRET))) return erro("assinatura inválida", 401);

  let ev;
  try {
    ev = JSON.parse(corpo);
  } catch {
    return json({ ok: true });
  }
  const tipo = ev?.event || "";
  const botId = ev?.data?.bot?.id;

  if (!botId) return json({ ok: true });
  const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE bot_id = ? ORDER BY id DESC LIMIT 1").bind(botId).first();
  if (!sessao) {
    // Pode ser o Dante: os avisos de estado da Recall chegam todos por aqui.
    const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE bot_id = ? ORDER BY id DESC LIMIT 1").bind(botId).first();
    if (reuniao && tipo.startsWith("bot.")) await atualizarStatusDante(env, ctx, reuniao, ev?.data?.data?.code || tipo, ev?.data?.data?.sub_code);
    return json({ ok: true, ignorado: reuniao ? "dante" : "bot desconhecido" });
  }

  // Mudanças de estado do robô (webhook de status configurado no painel da Recall).
  if (tipo.startsWith("bot.")) {
    const codigo = ev?.data?.data?.code || tipo;
    await atualizarStatusSessao(env, sessao, codigo, ev?.data?.data?.sub_code);
    return json({ ok: true });
  }

  if (tipo === "transcript.data") {
    const d = ev?.data?.data || {};
    const texto = (d.words || []).map((w) => w.text).join(" ").replace(/\s+([,.!?;:])/g, "$1").trim();
    if (!texto) return json({ ok: true });
    const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first();
    if (!curso) return json({ ok: true });
    if (ehNomeDoRobo(d.participant?.name, curso)) return json({ ok: true });
    if (sessao.status !== "ao_vivo" && !["encerrada", "erro"].includes(sessao.status)) await atualizarStatusSessao(env, sessao, "in_call_recording", "fala_recebida");
    if (!sessao.professor_participante && d.participant?.id != null && (d.participant?.is_host || /\bgino\b/i.test(d.participant?.name || ""))) {
      await env.DB.prepare("UPDATE sessoes SET professor_participante = ? WHERE id = ?").bind(String(d.participant.id), sessao.id).run();
    }
    const momento = d.words?.[0]?.start_timestamp?.absolute || agora();
    const chave = await sha256Hex(`${sessao.id}|${d.participant?.id}|${momento}|${texto}`);
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO aula_falas (sessao_id, autor, anfitriao, texto, recebida_em, chave) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(sessao.id, d.participant?.name || null, d.participant?.is_host ? 1 : 0, texto, agora(), chave)
      .run();
    const comMao = !!(await env.DB.prepare("SELECT id FROM mentor_falas WHERE sessao_id = ? AND status = 'mao' LIMIT 1").bind(sessao.id).first());
    const profIdP = sessao.professor_participante || (d.participant?.is_host || /\bgino\b/i.test(d.participant?.name || "") ? String(d.participant?.id) : null);
    const ehProf = !!(d.participant?.is_host || (profIdP && String(d.participant?.id) === String(profIdP)) || /\bgino\b/i.test(d.participant?.name || ""));
    if (ins.meta?.changes && ehProf && pedeParar(texto, "ment(?:or|ora)")) { ctx.waitUntil(pararMentor(env, sessao).catch(() => {})); return json({ ok: true }); }
    const profId = sessao.professor_participante || (d.participant?.is_host || /\bgino\b/i.test(d.participant?.name || "") ? String(d.participant?.id) : null);
    const ehProfessor = !!(d.participant?.is_host || (profId && String(d.participant?.id) === String(profId)) || /\bgino\b/i.test(d.participant?.name || ""));
    if (ins.meta?.changes && chamouMentor(texto, comMao)) await manterVivo(ctx, atenderMentorPorVoz(env, sessao.id, ins.meta.last_row_id), 20000);
    else if (ins.meta?.changes && (await talvezReplica(env, sessao, texto, d.participant?.id, ehProfessor))) await manterVivo(ctx, atenderMentorPorVoz(env, sessao.id, ins.meta.last_row_id, { replica: true }), 20000);
    else if (ins.meta?.changes && curso.acompanhar_aula) ctx.waitUntil(Promise.all([talvezLevantarMaoDoRecado(env, sessao, curso), acompanharAula(env, sessao.id)]).catch(() => {}));
    return json({ ok: true });
  }

  if (tipo !== "participant_events.chat_message") return json({ ok: true });

  const d = ev?.data?.data || {};
  const participante = d.participant || {};
  const texto = String(d.data?.text || "").trim();
  if (!texto) return json({ ok: true });

  const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first();
  if (!curso) return json({ ok: true });

  // Se chegou mensagem, o robô está na reunião.
  if (sessao.status !== "ao_vivo" && !["encerrada", "erro"].includes(sessao.status)) {
    await atualizarStatusSessao(env, sessao, "in_call_not_recording", "mensagem_recebida");
  }

  // Ignora as mensagens do próprio robô.
  const ehRobo = ehNomeDoRobo(participante.name, curso);
  const momento = d.timestamp?.absolute || agora();
  const chave = await sha256Hex(`${botId}|${participante.id}|${momento}|${texto}`);
  // Mensagem privada ao robô sempre recebe atenção: o filtro de triviais vale só para o chat aberto.
  const privadaAoRobo = d.data?.to != null && !/everyone|todos/i.test(String(d.data.to));
  const trivial = !privadaAoRobo && mensagemTrivial(texto);

  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO mensagens (sessao_id, curso_id, chave, autor, autor_id, autor_anfitriao, destino, texto, recebida_em, modo, decisao)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      sessao.id, curso.id, chave, participante.name || null,
      participante.id != null ? String(participante.id) : null,
      participante.is_host ? 1 : 0, d.data?.to != null ? String(d.data.to) : null,
      texto, momento, curso.modo,
      ehRobo ? "do_robo" : curso.modo !== "ativo" ? "modo_inativo" : trivial ? "ignorar" : "analisando"
    )
    .run();

  const novoId = ins.meta?.last_row_id;
  const repetida = !ins.meta?.changes;
  if (!repetida && !ehRobo && curso.modo === "ativo" && novoId && !trivial) {
    ctx.waitUntil(processarMensagem(env, novoId));
  }
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// API do painel
// ---------------------------------------------------------------------------

const CAMPOS_EDITAVEIS = ["nome", "sigla", "nome_robo", "zoom_link", "modo", "modelo", "mensagem_entrada", "avisar_professor", "apresentar_quem_chega", "arquivado", "avatar_animado", "acompanhar_aula", "recado_abertura", "conhecimento"];

function linkZoomValido(link) {
  try {
    const u = new URL(link);
    return u.protocol === "https:" && /(^|\.)zoom\.(us|com)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

async function listarCursos(env) {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.nome, c.sigla, c.nome_robo, c.modo, c.zoom_link, c.arquivado, c.criado_em,
            length(c.caderno) AS caderno_tamanho, c.caderno_atualizado_em, (c.foto_b64 IS NOT NULL) AS tem_foto,
            (SELECT COUNT(*) FROM sessoes s WHERE s.curso_id = c.id) AS total_sessoes,
            (SELECT MAX(inicio) FROM sessoes s WHERE s.curso_id = c.id) AS ultima_sessao,
            (SELECT COUNT(*) FROM mensagens m WHERE m.curso_id = c.id AND m.decisao = 'responder') AS respondidas,
            (SELECT COUNT(*) FROM mensagens m WHERE m.curso_id = c.id AND m.decisao = 'professor') AS para_professor,
            (SELECT s.id FROM sessoes s WHERE s.curso_id = c.id AND s.status IN ('entrando','sala_de_espera','ao_vivo') ORDER BY s.id DESC LIMIT 1) AS sessao_aberta_id,
            (SELECT MIN(s.agendada_para) FROM sessoes s WHERE s.curso_id = c.id AND s.status = 'agendada') AS proxima_entrada,
            (SELECT s.status FROM sessoes s WHERE s.curso_id = c.id AND s.status IN ('entrando','sala_de_espera','ao_vivo') ORDER BY s.id DESC LIMIT 1) AS sessao_aberta_status
       FROM cursos c ORDER BY c.arquivado, (sessao_aberta_id IS NULL), COALESCE(ultima_sessao, c.criado_em) DESC`
  ).all();
  return results;
}

async function api(request, env, ctx, url) {
  const caminho = url.pathname.replace(/\/+$/, "");
  const metodo = request.method;

  if (caminho === "/api/login" && metodo === "POST") {
    // Aceita JSON (painel) e formulário comum (quando o navegador envia o formulário sozinho).
    const formulario = /application\/x-www-form-urlencoded|multipart\/form-data/i.test(request.headers.get("content-type") || "");
    let senha;
    if (formulario) {
      const f = await request.formData().catch(() => null);
      senha = f ? f.get("password") : "";
    } else {
      senha = (await request.json().catch(() => ({}))).senha;
    }
    if (!env.PAINEL_SENHA) return erro("A senha do painel ainda não foi configurada na Cloudflare.", 500);
    const ok = iguaisTempoConstante(enc.encode(String(senha || "")), enc.encode(env.PAINEL_SENHA));
    if (!ok) {
      await new Promise((r) => setTimeout(r, 800));
      if (formulario) return new Response(null, { status: 303, headers: { location: "/#/erro-login" } });
      return erro("Senha incorreta.", 401);
    }
    const token = await criarToken(env);
    if (formulario)
      return new Response(null, {
        status: 303,
        headers: { location: "/", "set-cookie": `${COOKIE}=${token}; Path=/; Max-Age=${DURACAO_SESSAO}; HttpOnly; Secure; SameSite=Strict` },
      });
    return json({ ok: true }, 200, {
      "set-cookie": `${COOKIE}=${token}; Path=/; Max-Age=${DURACAO_SESSAO}; HttpOnly; Secure; SameSite=Strict`,
    });
  }

  if (caminho === "/api/logout" && metodo === "POST") {
    return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` });
  }

  // Volta do Dropbox: chega de outro site (sem o cookie do painel) e é protegida pelo código de estado.
  if (caminho === "/api/dante/dropbox/retorno") return apiDante(request, env, ctx, url, url.origin);
  if (caminho === "/api/dante/entrada" && metodo === "POST") return entradaDante(request, env, ctx, url.origin);
  // Apps Script (chave), aprovação de resposta pelo celular (token do aviso) e push do Gmail.
  if (["/api/dante/acoes", "/api/dante/acoes/feito", "/api/dante/acao", "/api/dante/gmail-push"].includes(caminho)) {
    const r = await rotasEmailDante(request, env, ctx, url);
    if (r) return r;
  }

  if (!(await autenticado(request, env))) return erro("Entre com a senha do painel.", 401);

  if (caminho.startsWith("/api/dante/")) return apiDante(request, env, ctx, url, url.origin);

  if (caminho === "/api/estado" && metodo === "GET") {
    return json({
      ok: true,
      versao: VERSAO,
      regiao: env.RECALL_REGION || "us-east-1",
      chaves: {
        recall: !!env.RECALL_API_KEY,
        recall_webhook: !!env.RECALL_WEBHOOK_SECRET,
        anthropic: !!env.ANTHROPIC_API_KEY,
      },
      modelo_padrao: env.MODELO || MODELO_PADRAO,
    });
  }

  if (caminho === "/api/cursos" && metodo === "GET") {
    return json({ ok: true, cursos: await listarCursos(env) });
  }

  if (caminho === "/api/cursos" && metodo === "POST") {
    const b = await request.json().catch(() => ({}));
    const nome = String(b.nome || "").trim();
    const sigla = String(b.sigla || "").trim().toUpperCase();
    if (!nome || !sigla) return erro("Informe o nome e a sigla do curso.");
    const nomeRobo = String(b.nome_robo || NOME_ROBO_PADRAO).trim().slice(0, 100);
    const r = await env.DB.prepare(
      `INSERT INTO cursos (nome, sigla, nome_robo, zoom_link, modelo, criado_em) VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(nome, sigla, nomeRobo, b.zoom_link || null, env.MODELO || MODELO_PADRAO, agora())
      .run();
    const id = r.meta.last_row_id;
    await registrarEvento(env, id, null, "curso_criado", nome);
    return json({ ok: true, id });
  }

  let m = caminho.match(/^\/api\/cursos\/(\d+)(\/[a-z_]+)?$/);
  if (m) {
    const id = Number(m[1]);
    const acao = m[2] || "";
    const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(id).first();
    if (!curso) return erro("Curso não encontrado.", 404);

    // Áudio de resumo da aula, com a voz do professor (ElevenLabs), gravado no Dropbox do curso.
    if (acao === "/audio_resumo" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const texto = String(b.texto || "").trim();
      if (!texto || !b.voz_id || !/^\/Gino Terentim\/Turmas ONLINE\/.+\.mp3$/.test(b.caminho || "")) return erro("Faltam o texto, a voz ou o caminho (.mp3 na pasta Turmas ONLINE).");
      if (!env.ELEVENLABS_API_KEY) return erro("Sem a chave da ElevenLabs.");
      const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(b.voz_id)}?output_format=mp3_44100_128`, {
        method: "POST",
        headers: { "xi-api-key": env.ELEVENLABS_API_KEY, "content-type": "application/json", accept: "audio/mpeg" },
        body: JSON.stringify({ text: texto, model_id: b.modelo || "eleven_multilingual_v2", language_code: "pt", voice_settings: { stability: 0.6, similarity_boost: 0.85, style: 0, use_speaker_boost: true } }),
      });
      if (!r.ok) return erro(`ElevenLabs ${r.status}: ${(await r.text()).slice(0, 300)}`, 502);
      const bytes = new Uint8Array(await r.arrayBuffer());
      const ok = await gravarNoDropbox(env, b.caminho, bytes, "overwrite");
      await registrarEvento(env, id, null, "audio_resumo", `${b.caminho} (${bytes.length} bytes)`);
      return ok ? json({ ok: true, bytes: bytes.length, caminho: b.caminho }) : erro("Não consegui gravar no Dropbox.", 502);
    }
    // Endereços dos atalhos do Stream Deck (o token é criado aqui e só aparece no painel).
    if (acao === "/atalhos_liberar" && metodo === "POST") {
      const ip = request.headers.get("cf-connecting-ip") || "";
      if (ip) await env.DB.prepare("INSERT OR IGNORE INTO atalho_aparelhos (ip, criado_em) VALUES (?, ?)").bind(ip, agora()).run();
      await env.DB.prepare("INSERT OR REPLACE INTO atalho_pareamento (id, ate) VALUES (1, ?)").bind(new Date(Date.now() + 10 * 60000).toISOString()).run();
      await registrarEvento(env, id, null, "atalho_liberado", "computador liberado; o primeiro toque nos próximos 10 minutos também libera o Stream Deck");
      return json({ ok: true, simples: [...Object.keys(ATALHOS).filter((k) => !ATALHOS[k].mao), "pare", ...Object.keys(ATALHOS).filter((k) => ATALHOS[k].mao)].map((k) => `${url.origin}/atalho/${k}`) });
    }
    if (acao === "/atalhos" && (metodo === "GET" || metodo === "POST")) {
      const b = metodo === "POST" ? await request.json().catch(() => ({})) : {};
      let token = curso.token_atalho;
      if (metodo === "POST" && (b.novo || !token)) {
        token = bytesParaBase64Url(crypto.getRandomValues(new Uint8Array(18)));
        await env.DB.prepare("UPDATE cursos SET token_atalho = ? WHERE id = ?").bind(token, id).run();
      }
      if (!token) return json({ ok: true, atalhos: [] });
      const base = `${url.origin}/atalho/${id}`;
      const atalhos = [...Object.entries(ATALHOS).filter(([, v]) => !v.mao).map(([k, v]) => ({ comando: k, rotulo: v.rotulo })), { comando: "pare", rotulo: "Parar" },
        ...Object.entries(ATALHOS).filter(([, v]) => v.mao).map(([k, v]) => ({ comando: k, rotulo: v.rotulo }))]
        .map((a) => ({ ...a, url: `${base}/${a.comando}?k=${token}` }));
      return json({ ok: true, atalhos });
    }
    if (acao === "/ajustes" && metodo === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM mentor_ajustes WHERE curso_id = ? AND status IN ('proposto','aprovado') ORDER BY id DESC LIMIT 60").bind(id).all();
      return json({ ok: true, ajustes: results || [], recado: curso.recado_abertura || "" });
    }
    if (acao === "/ajustes_decidir" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const st = b.status === "recusado" ? "recusado" : b.status === "proposto" ? "proposto" : null;
      if (!st || !b.id) return erro("Diga qual ajuste e o que fazer.");
      await env.DB.prepare("UPDATE mentor_ajustes SET status = ?, decidido_em = ? WHERE id = ? AND curso_id = ?").bind(st, agora(), Number(b.id), id).run();
      return json({ ok: true });
    }
    if (acao === "/ajustes_recado" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const ids = (b.ids || []).map(Number).filter(Boolean);
      if (!ids.length) return erro("Marque pelo menos um ajuste.");
      const { results } = await env.DB.prepare(`SELECT id, texto FROM mentor_ajustes WHERE curso_id = ? AND id IN (${ids.map(() => "?").join(",")})`).bind(id, ...ids).all();
      if (!results?.length) return erro("Ajustes não encontrados.");
      const recado = await montarRecado(env, curso, results.map((r) => r.texto));
      if (!recado) return erro("Não consegui montar o recado. Tente de novo.");
      await env.DB.prepare("UPDATE cursos SET recado_abertura = ? WHERE id = ?").bind(recado, id).run();
      await env.DB.prepare(`UPDATE mentor_ajustes SET status = 'aprovado', decidido_em = ? WHERE curso_id = ? AND id IN (${ids.map(() => "?").join(",")})`).bind(agora(), id, ...ids).run();
      await registrarEvento(env, id, null, "recado_montado", recado);
      return json({ ok: true, recado });
    }

    if (!acao && metodo === "GET") {
      const { results: sessoes } = await env.DB.prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM mensagens m WHERE m.sessao_id = s.id) AS total_mensagens,
                (SELECT COUNT(*) FROM mensagens m WHERE m.sessao_id = s.id AND m.decisao = 'responder') AS respondidas,
                (SELECT COUNT(*) FROM mensagens m WHERE m.sessao_id = s.id AND m.decisao = 'professor') AS para_professor
           FROM sessoes s WHERE s.curso_id = ? ORDER BY s.id DESC`
      )
        .bind(id)
        .all();
      // Sessões abertas: confere com a Recall (no máximo uma vez por minuto).
      for (const s of sessoes) {
        if (["agendada", ...NA_REUNIAO].includes(s.status)) {
          s.status = await sincronizarSessao(env, s);
        }
      }
      const { results: eventos } = await env.DB.prepare(
        "SELECT * FROM eventos WHERE curso_id = ? ORDER BY id DESC LIMIT 100"
      )
        .bind(id)
        .all();
      const { foto_b64, ...semFoto } = curso;
      return json({ ok: true, curso: { ...semFoto, tem_foto: !!foto_b64, mensagem_entrada_padrao: mensagemEntradaPadrao(curso) }, sessoes, eventos });
    }

    if (!acao && metodo === "PATCH") {
      const b = await request.json().catch(() => ({}));
      const mudancas = [];
      const valores = [];
      for (const campo of CAMPOS_EDITAVEIS) {
        if (!(campo in b)) continue;
        let v = b[campo];
        if (campo === "modo" && !["ativo", "inativo"].includes(v)) return erro("Modo deve ser ativo ou inativo.");
        if (campo === "zoom_link" && v && !linkZoomValido(v)) return erro("O link precisa ser de uma reunião do Zoom (https://...zoom.us/...).");
        if (campo === "nome_robo") v = String(v || "").trim().slice(0, 100) || curso.nome_robo;
        if (campo === "sigla") v = String(v || "").trim().toUpperCase() || curso.sigla;
        if (campo === "recado_abertura") v = String(v || "").trim().slice(0, 1500);
        if (campo === "avisar_professor" || campo === "arquivado" || campo === "apresentar_quem_chega" || campo === "avatar_animado" || campo === "acompanhar_aula") v = v ? 1 : 0;
        if (campo === "conhecimento" && !["caderno", "busca"].includes(v)) continue;
        mudancas.push(`${campo} = ?`);
        valores.push(v === "" ? null : v);
      }
      if (!mudancas.length) return erro("Nada para alterar.");
      await env.DB.prepare(`UPDATE cursos SET ${mudancas.join(", ")} WHERE id = ?`).bind(...valores, id).run();
      if ("modo" in b && b.modo !== curso.modo) {
        await registrarEvento(env, id, null, b.modo === "ativo" ? "modo_ativo" : "modo_inativo", b.origem || "painel");
      }
      const outros = Object.keys(b).filter((k) => CAMPOS_EDITAVEIS.includes(k) && k !== "modo");
      if (outros.length) await registrarEvento(env, id, null, "configuracao", outros.join(", "));
      return json({ ok: true });
    }

    if (!acao && metodo === "DELETE") {
      const b = await request.json().catch(() => ({}));
      if (String(b.confirmacao || "").trim().toUpperCase() !== curso.sigla.toUpperCase()) {
        return erro(`Para excluir, digite a sigla do curso (${curso.sigla}).`);
      }
      const aberta = await env.DB.prepare(
        "SELECT * FROM sessoes WHERE curso_id = ? AND status IN ('entrando','sala_de_espera','ao_vivo') ORDER BY id DESC LIMIT 1"
      )
        .bind(id)
        .first();
      if (aberta) {
        const st = await sincronizarSessao(env, aberta, true);
        if (["entrando", "sala_de_espera", "ao_vivo"].includes(st)) return erro("O robô ainda está na reunião deste curso. Tire-o antes de excluir.");
      }
      const { results: agendadas } = await env.DB.prepare("SELECT * FROM sessoes WHERE curso_id = ? AND status = 'agendada'").bind(id).all();
      for (const ag of agendadas) {
        try { if (ag.bot_id) await recall(env, `/bot/${ag.bot_id}/`, { method: "DELETE" }); } catch (e) { if (e.status !== 404) return erro(`Não consegui cancelar uma entrada agendada na Recall. ${e.message}`, 502); }
      }
      await env.DB.batch([
        env.DB.prepare("DELETE FROM mensagens WHERE curso_id = ?").bind(id),
        env.DB.prepare("DELETE FROM sessoes WHERE curso_id = ?").bind(id),
        env.DB.prepare("DELETE FROM eventos WHERE curso_id = ?").bind(id),
        env.DB.prepare("DELETE FROM cursos WHERE id = ?").bind(id),
      ]);
      await registrarEvento(env, null, null, "curso_excluido", `${curso.sigla} · ${curso.nome}`);
      return json({ ok: true });
    }

    // Base de conhecimento (âncora + busca): estado, reindexação, busca de teste e comparação de modos.
    if (acao === "/conhecimento" && metodo === "GET") {
      const est = await estadoColecao(env, `curso:${id}`);
      const em_dia = !!(est && curso.caderno && est.fonte_hash === (await sha(curso.caderno)));
      const ancora = curso.caderno ? ancoraDoTexto(curso.caderno, ANCORA_CURSO) : "";
      const { results: secoes } = await env.DB.prepare("SELECT titulo, ancora, tamanho, (SELECT COUNT(*) FROM kb_trechos t WHERE t.secao_id = s.id) AS trechos FROM kb_secoes s WHERE colecao = ? ORDER BY ordem").bind(`curso:${id}`).all().catch(() => ({ results: [] }));
      return json({ ok: true, modo: curso.conhecimento || "caderno", estado: est, em_dia, caderno_tamanho: (curso.caderno || "").length, ancora_tamanho: ancora.length, secoes });
    }
    if (acao === "/indexar" && metodo === "POST") {
      const r = await indexarCurso(env, id);
      return json({ ok: true, ...r });
    }
    if (acao === "/vetores" && metodo === "POST") {
      return json({ ok: true, resultado: await completarVetores(env, `curso:${id}`, 200) });
    }
    if (acao === "/buscar" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const r = await buscarConhecimento(env, `curso:${id}`, String(b.consulta || ""), { k: b.k || 9, ampla: !!b.ampla || perguntaAmpla(b.consulta) });
      return json({ ok: true, ...r });
    }
    if (acao === "/comparar" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 12);
      const saida = new Array(itens.length);
      let prox = 0;
      async function trab() {
        while (prox < itens.length) {
          const i = prox++;
          const texto = String(itens[i].texto || itens[i] || "");
          const msg = { autor: String(itens[i].autor || "Participante de teste"), texto, recebida_em: (b.quando ? new Date(b.quando) : new Date()).toISOString(), destino: "everyone", autor_anfitriao: 0 };
          const um = async (modo) => {
            const t0 = Date.now();
            try { const r = await decidirEResponder(env, curso, [], msg, { conhecimento: modo, semRevisao: !!b.semRevisao }); return { decisao: r.decisao, resposta: r.resposta, motivo: r.motivo, modo: r.conhecimento, trechos: r.trechos, uso: r.uso, revisao: r.revisao, ms: Date.now() - t0 }; }
            catch (e) { return { erro: String(e.message || e).slice(0, 300) }; }
          };
          const modos = Array.isArray(b.modos) && b.modos.length ? b.modos : ["caderno", "busca"];
          const res = await Promise.all(modos.map((m) => um(m)));
          saida[i] = { texto };
          modos.forEach((m, k) => (saida[i][m] = res[k]));
        }
      }
      await Promise.all([1, 2, 3].map(trab));
      return json({ ok: true, resultados: saida });
    }

    if (acao === "/simular" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const texto = String(b.texto || "").trim();
      if (!texto) return erro("Escreva a pergunta de teste.");
      const quando = b.quando ? new Date(b.quando) : new Date();
      if (isNaN(quando)) return erro("Hora simulada inválida.");
      const msg = { autor: String(b.autor || "Participante de teste"), texto, recebida_em: quando.toISOString(), destino: b.privada ? "bot" : "everyone", autor_anfitriao: 0 };
      try {
        const r = await decidirEResponder(env, curso, [], msg, { conhecimento: b.conhecimento });
        let resposta = r.resposta;
        if (r.decisao === "professor" && curso.avisar_professor) resposta = msg.destino === "bot" ? `${primeiroNome(msg.autor)}, boa pergunta! Essa é para o Gino, e ele não vê as mensagens privadas que você me manda. Escreva a pergunta no chat para todos, que ele responde ao vivo.` : "";
        return json({ ok: true, ...r, resposta, hora_simulada: horaBrasilia(msg.recebida_em, true) });
      } catch (e) {
        return erro(`Falha ao consultar a Claude. ${e.message}`, 502);
      }
    }

    if (acao === "/simular_lote" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const itens = (Array.isArray(b.itens) ? b.itens : []).slice(0, 20);
      if (!itens.length) return erro("Nenhuma pergunta no lote.");
      const resultados = new Array(itens.length);
      let proximo = 0;
      async function trabalhador() {
        while (proximo < itens.length) {
          const i = proximo++;
          const it = itens[i];
          const quando = it.quando ? new Date(it.quando) : new Date();
          const msg = { autor: String(it.autor || "Participante de teste"), texto: String(it.texto || ""), recebida_em: (isNaN(quando) ? new Date() : quando).toISOString(), destino: it.privada ? "bot" : "everyone", autor_anfitriao: 0 };
          if (mensagemTrivial(msg.texto)) {
            resultados[i] = { texto: msg.texto, hora: horaBrasilia(msg.recebida_em, true), decisao: "ignorar", motivo: "Mensagem trivial: ignorada sem consultar a Claude.", resposta: "" };
            continue;
          }
          try {
            const r = await decidirEResponder(env, curso, [], msg);
            let resposta = r.resposta;
            if (r.decisao === "professor" && curso.avisar_professor) resposta = msg.destino === "bot" ? `${primeiroNome(msg.autor)}, boa pergunta! Essa é para o Gino, e ele não vê as mensagens privadas que você me manda. Escreva a pergunta no chat para todos, que ele responde ao vivo.` : "";
            resultados[i] = { texto: msg.texto, hora: horaBrasilia(msg.recebida_em, true), privada: !!it.privada, decisao: r.decisao, motivo: r.motivo, resposta, tokens: r.tokensEntrada + r.tokensSaida };
          } catch (e) {
            resultados[i] = { texto: msg.texto, hora: horaBrasilia(msg.recebida_em, true), decisao: "erro", motivo: String(e.message || e).slice(0, 300), resposta: "" };
          }
        }
      }
      await Promise.all([1, 2, 3, 4].map(trabalhador));
      return json({ ok: true, resultados });
    }

    // Anexa ao caderno arquivos de texto do Dropbox (transcrições, resumos, roteiros), cada um com um título.
    if (acao === "/anexar_caderno" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const itens = Array.isArray(b.itens) ? b.itens.slice(0, 10) : [];
      let caderno = curso.caderno || "";
      const feitos = [];
      for (const it of itens) {
        const marca = `<!-- anexo: ${it.caminho} -->`;
        if (caderno.includes(marca)) { feitos.push({ caminho: it.caminho, pulado: "já anexado" }); continue; }
        const texto = (await baixarTextoDropbox(env, it.caminho)).replace(/\r/g, "").trim();
        caderno += `\n\n${marca}\n# ${it.titulo || it.caminho}\n\n${it.nota ? it.nota + "\n\n" : ""}${texto}\n`;
        feitos.push({ caminho: it.caminho, caracteres: texto.length });
      }
      if (caderno.length > 600000) return erro(`O caderno passaria de 600 mil caracteres (${caderno.length}).`);
      await env.DB.prepare("UPDATE cursos SET caderno = ?, caderno_atualizado_em = ? WHERE id = ?").bind(caderno, agora(), id).run();
      await registrarEvento(env, id, null, "caderno_atualizado", `${caderno.length} caracteres · anexos: ${feitos.map((f) => f.caminho.split("/").pop()).join(", ")}`);
      ctx.waitUntil(indexarCurso(env, id).catch(() => {}));
      return json({ ok: true, tamanho: caderno.length, feitos });
    }

    if (acao === "/caderno" && metodo === "PUT") {
      const b = await request.json().catch(() => ({}));
      const caderno = String(b.caderno || "");
      if (caderno.length > 600000) return erro("O caderno passou de 600 mil caracteres. Resuma antes de carregar.");
      await env.DB.prepare("UPDATE cursos SET caderno = ?, caderno_atualizado_em = ? WHERE id = ?")
        .bind(caderno, agora(), id)
        .run();
      await registrarEvento(env, id, null, "caderno_atualizado", `${caderno.length} caracteres${b.origem ? " · " + b.origem : ""}`);
      ctx.waitUntil(indexarCurso(env, id).catch(() => {}));
      return json({ ok: true, tamanho: caderno.length });
    }

    if (acao === "/foto" && metodo === "PUT") {
      const b = await request.json().catch(() => ({}));
      const b64 = String(b.b64_data || "").replace(/^data:image\/jpeg;base64,/, "");
      if (!b64.startsWith("/9j/")) return erro("A foto precisa ser um JPEG.");
      if (b64.length > 1835008) return erro("A foto passou do limite da Recall (cerca de 1,3 MB). Use uma imagem menor.");
      await env.DB.prepare("UPDATE cursos SET foto_b64 = ? WHERE id = ?").bind(b64, id).run();
      await registrarEvento(env, id, null, "foto_atualizada", `${Math.round((b64.length * 3) / 4 / 1024)} KB`);
      return json({ ok: true });
    }

    if (acao === "/foto" && metodo === "DELETE") {
      await env.DB.prepare("UPDATE cursos SET foto_b64 = NULL WHERE id = ?").bind(id).run();
      await registrarEvento(env, id, null, "foto_removida", null);
      return json({ ok: true });
    }

    if (acao === "/foto_jpg" && metodo === "GET") {
      if (!curso.foto_b64) return erro("Sem foto.", 404);
      return new Response(base64ParaBytes(curso.foto_b64), { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
    }

    // Refaz as entradas agendadas com a câmera atual (animada ou foto): cria a nova primeiro e só depois apaga a antiga.
    if (acao === "/renovar" && metodo === "POST") {
      const desejado = configRobo(curso);
      const { results: futuras } = await env.DB.prepare("SELECT * FROM sessoes WHERE curso_id = ? AND status = 'agendada' ORDER BY agendada_para").bind(id).all();
      const feitas = [];
      for (const s of futuras || []) {
        if (configDaSessao(s) === desejado) continue;
        if (Date.parse(s.agendada_para) < Date.now() + 4 * 60000) { feitas.push({ sessao_id: s.id, pulada: "perto demais do horário" }); continue; }
        let novo;
        try {
          novo = await colocarRoboNaReuniao(env, url.origin, curso, s.zoom_link, s.agendada_para);
        } catch (e) {
          await registrarEvento(env, id, s.id, "erro_ao_agendar", e.message);
          return erro(`A Recall recusou a nova entrada de ${horaBrasilia(s.agendada_para, true)}; a anterior continua valendo. ${e.message}`, 502);
        }
        await env.DB.prepare("UPDATE sessoes SET bot_id = ?, avatar = ?, config_robo = ? WHERE id = ?").bind(novo.id, curso.avatar_animado !== 0 ? "animado" : "foto", desejado, s.id).run();
        if (s.bot_id) await recall(env, `/bot/${s.bot_id}/`, { method: "DELETE" }).catch(() => {});
        await registrarEvento(env, id, s.id, "robo_agendado", `${horaBrasilia(s.agendada_para, true)} · câmera ${desejado} · bot ${novo.id}`);
        feitas.push({ sessao_id: s.id, bot_id: novo.id, avatar: curso.avatar_animado !== 0 ? "animado" : "foto", config: desejado });
      }
      return json({ ok: true, renovadas: feitas });
    }

    if (acao === "/agendar" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const link = String(b.zoom_link || curso.zoom_link || "").trim();
      if (!linkZoomValido(link)) return erro("Cadastre o link da reunião do Zoom antes de agendar o robô.");
      const horarios = (Array.isArray(b.horarios) ? b.horarios : [b.horario]).filter(Boolean).map((h) => new Date(h));
      if (!horarios.length || horarios.some((d) => isNaN(d))) return erro("Informe a data e a hora de entrada.");
      for (const d of horarios) {
        if (d.getTime() < Date.now() + 10 * 60000) return erro(`O horário ${horaBrasilia(d.toISOString(), true)} está a menos de 10 minutos. Para agora, use "Colocar o robô na reunião".`);
      }
      if (link !== curso.zoom_link) {
        await env.DB.prepare("UPDATE cursos SET zoom_link = ? WHERE id = ?").bind(link, id).run();
        curso.zoom_link = link;
      }
      const criadas = [];
      for (const d of horarios) {
        const iso = d.toISOString();
        const igual = await env.DB.prepare("SELECT id FROM sessoes WHERE curso_id = ? AND status = 'agendada' AND agendada_para = ?").bind(id, iso).first();
        if (igual) { criadas.push({ sessao_id: igual.id, agendada_para: iso, repetida: true }); continue; }
        try {
          const bot = await colocarRoboNaReuniao(env, url.origin, curso, link, iso);
          const r = await env.DB.prepare(
            "INSERT INTO sessoes (curso_id, bot_id, zoom_link, status, agendada_para, inicio, avatar, config_robo) VALUES (?, ?, ?, 'agendada', ?, ?, ?, ?)"
          )
            .bind(id, bot.id, link, iso, iso, curso.avatar_animado !== 0 ? "animado" : "foto", configRobo(curso))
            .run();
          await registrarEvento(env, id, r.meta.last_row_id, "robo_agendado", `${horaBrasilia(iso, true)} · bot ${bot.id}`);
          criadas.push({ sessao_id: r.meta.last_row_id, agendada_para: iso, bot_id: bot.id });
        } catch (e) {
          await registrarEvento(env, id, null, "erro_ao_agendar", e.message);
          return erro(`A Recall recusou o agendamento de ${horaBrasilia(iso, true)}. ${e.message}`, 502);
        }
      }
      return json({ ok: true, agendadas: criadas });
    }

    if (acao === "/entrar" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const link = String(b.zoom_link || curso.zoom_link || "").trim();
      if (!linkZoomValido(link)) return erro("Cadastre o link da reunião do Zoom antes de colocar o robô.");
      const aberta = await env.DB.prepare(
        "SELECT * FROM sessoes WHERE curso_id = ? AND status IN ('entrando','sala_de_espera','ao_vivo') ORDER BY id DESC LIMIT 1"
      )
        .bind(id)
        .first();
      if (aberta) {
        const st = await sincronizarSessao(env, aberta, true);
        if (["entrando", "sala_de_espera", "ao_vivo"].includes(st)) return erro("O robô já está nesta reunião. Tire-o antes de colocar de novo.");
      }
      if (link !== curso.zoom_link) {
        await env.DB.prepare("UPDATE cursos SET zoom_link = ? WHERE id = ?").bind(link, id).run();
        curso.zoom_link = link;
      }
      try {
        const bot = await colocarRoboNaReuniao(env, url.origin, curso, link);
        const r = await env.DB.prepare(
          "INSERT INTO sessoes (curso_id, bot_id, zoom_link, status, inicio) VALUES (?, ?, ?, 'entrando', ?)"
        )
          .bind(id, bot.id, link, agora())
          .run();
        await registrarEvento(env, id, r.meta.last_row_id, "robo_enviado", `bot ${bot.id}`);
        return json({ ok: true, sessao_id: r.meta.last_row_id, bot_id: bot.id });
      } catch (e) {
        await registrarEvento(env, id, null, "erro_ao_entrar", e.message);
        return erro(`A Recall recusou a entrada do robô. ${e.message}`, 502);
      }
    }

    return erro("Ação desconhecida.", 404);
  }

  m = caminho.match(/^\/api\/sessoes\/(\d+)(\/[a-z_.]+)?$/);
  if (m) {
    const id = Number(m[1]);
    const acao = m[2] || "";
    const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE id = ?").bind(id).first();
    if (!sessao) return erro("Sessão não encontrada.", 404);

    if (acao === "/cancelar" && metodo === "POST") {
      if (sessao.status !== "agendada") return erro("Só dá para cancelar uma entrada que ainda está agendada.");
      try {
        if (sessao.bot_id) await recall(env, `/bot/${sessao.bot_id}/`, { method: "DELETE" });
      } catch (e) {
        if (e.status !== 404) return erro(`A Recall não conseguiu cancelar o agendamento. ${e.message}`, 502);
      }
      await env.DB.prepare("UPDATE sessoes SET status = 'cancelada', fim = ? WHERE id = ?").bind(agora(), id).run();
      await registrarEvento(env, sessao.curso_id, id, "agendamento_cancelado", horaBrasilia(sessao.agendada_para, true));
      return json({ ok: true });
    }

    if (acao === "/sair" && metodo === "POST") {
      try {
        if (sessao.bot_id) await recall(env, `/bot/${sessao.bot_id}/leave_call/`, { method: "POST", body: "{}" });
      } catch (e) {
        if (e.status !== 400 && e.status !== 404) return erro(`A Recall não conseguiu tirar o robô. ${e.message}`, 502);
      }
      await env.DB.prepare("UPDATE sessoes SET status = 'encerrada', fim = COALESCE(fim, ?) WHERE id = ?").bind(agora(), id).run();
      await registrarEvento(env, sessao.curso_id, id, "robo_retirado", "painel");
      return json({ ok: true });
    }

    // Recupera perguntas que ficaram sem resposta por erro (por exemplo, limite da API): responde às N mais relevantes.
    if (acao === "/relatorio" && metodo === "POST") {
      const r = await gerarRelatorioAula(env, id, url.origin);
      return r ? json({ ok: true, ...r }) : erro("Sessão sem mensagens nem transcrição.");
    }
    if (acao === "/recuperar" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const limite = Math.min(Number(b.limite) || 5, 8);
      const curso = await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first();
      const { results: erros } = await env.DB.prepare(
        "SELECT * FROM mensagens WHERE sessao_id = ? AND decisao = 'erro' AND texto LIKE '%?%' ORDER BY id DESC LIMIT 25"
      ).bind(id).all();
      const vistos = new Set();
      const prontas = [];
      let avaliadas = 0;
      for (const msg of erros || []) {
        if (prontas.length >= limite || avaliadas >= 12) break;
        const chave = String(msg.texto || "").toLowerCase().replace(/\W+/g, " ").trim();
        if (vistos.has(chave) || ehNomeDoRobo(msg.autor, curso)) continue;
        vistos.add(chave);
        avaliadas++;
        const { results: historico } = await env.DB.prepare(
          "SELECT * FROM (SELECT * FROM mensagens WHERE sessao_id = ? AND id < ? ORDER BY id DESC LIMIT ?) ORDER BY id"
        ).bind(id, msg.id, HISTORICO_CHAT).all();
        let r;
        try { r = await decidirEResponder(env, curso, historico, msg); } catch (e) { continue; }
        await env.DB.prepare("UPDATE mensagens SET decisao = ?, motivo = ?, modelo = ?, tokens_entrada = ?, tokens_saida = ? WHERE id = ?")
          .bind(r.decisao === "responder" ? "responder" : r.decisao, `Recuperada depois do limite da API. ${r.motivo || ""}`.slice(0, 500), r.modelo, r.tokensEntrada, r.tokensSaida, msg.id)
          .run();
        if (r.decisao === "responder" && r.resposta) prontas.push({ msg, resposta: r.resposta });
      }
      prontas.sort((x, y) => x.msg.id - y.msg.id);
      for (const p of prontas) {
        const nome = primeiroNome(p.msg.autor);
        const curta = String(p.msg.texto || "").replace(/\s+/g, " ").trim().slice(0, 120);
        // A resposta do modelo já costuma começar pelo nome da pessoa: tira para não repetir.
        const corpoResp = nome ? p.resposta.replace(new RegExp(`^\\s*${nome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[,!:.-]\\s*`, "i"), "") : p.resposta;
        const texto = `${nome ? nome + ", r" : "R"}espondendo à sua pergunta de antes ("${curta}"): ${corpoResp.charAt(0).toUpperCase()}${corpoResp.slice(1)}`;
        if (sessao.bot_id) await enviarNoChat(env, sessao.bot_id, "everyone", texto).catch(() => {});
        await env.DB.prepare("UPDATE mensagens SET resposta = ?, resposta_para = 'everyone', resposta_em = ? WHERE id = ?").bind(texto, agora(), p.msg.id).run();
        await new Promise((r) => setTimeout(r, 1500));
      }
      await registrarEvento(env, sessao.curso_id, id, "perguntas_recuperadas", `${prontas.length} respondidas de ${avaliadas} avaliadas`);
      return json({ ok: true, respondidas: prontas.length, avaliadas, perguntas: prontas.map((p) => p.msg.texto) });
    }

    if (acao === "/falas" && metodo === "GET") {
      const de = url.searchParams.get("de"), ate = url.searchParams.get("ate");
      const { results } = de
        ? await env.DB.prepare("SELECT id, autor, anfitriao, texto, recebida_em FROM aula_falas WHERE sessao_id = ? AND recebida_em >= ? AND recebida_em <= ? ORDER BY id LIMIT 600").bind(id, de, ate || "9999").all()
        : await env.DB.prepare("SELECT id, autor, anfitriao, texto, recebida_em FROM aula_falas WHERE sessao_id = ? ORDER BY id DESC LIMIT 40").bind(id).all();
      const { results: mf } = await env.DB.prepare("SELECT id, status, erro, pergunta, substr(voz,1,80) AS voz, criada_em FROM mentor_falas WHERE sessao_id = ? ORDER BY id DESC LIMIT 10").bind(id).all();
      return json({ ok: true, falas: results, mentor: mf });
    }
    if (acao === "/mensagens" && metodo === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM mensagens WHERE sessao_id = ? ORDER BY id").bind(id).all();
      return json({ ok: true, sessao, mensagens: results });
    }

    if (acao === "/auditoria.csv" && metodo === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM mensagens WHERE sessao_id = ? ORDER BY id").bind(id).all();
      const colunas = ["recebida_em", "autor", "destino", "texto", "modo", "decisao", "motivo", "resposta", "resposta_para", "resposta_em", "modelo", "tokens_entrada", "tokens_saida", "erro"];
      const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csv = "﻿" + [colunas.join(";"), ...results.map((r) => colunas.map((c) => esc(r[c])).join(";"))].join("\r\n");
      return new Response(csv, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="auditoria-sessao-${id}.csv"`,
          "cache-control": "no-store",
        },
      });
    }

    return erro("Ação desconhecida.", 404);
  }

  return erro("Rota desconhecida.", 404);
}

// ---------------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Relatório pós-aula: vai por e-mail ao professor (pela pasta DANTE/Reunioes/Para enviar)
// ---------------------------------------------------------------------------
async function gerarRelatorioAula(env, sessaoId, origem = "https://zoom-mentor-ao-vivo.gino-bd3.workers.dev") {
  const sessao = await env.DB.prepare("SELECT * FROM sessoes WHERE id = ?").bind(sessaoId).first();
  const curso = sessao ? await env.DB.prepare("SELECT * FROM cursos WHERE id = ?").bind(sessao.curso_id).first() : null;
  if (!curso) return null;
  // A mesma aula pode ter mais de uma entrada do robô (quando ele sai e volta): junta todas as da mesma noite.
  const ref = Date.parse(sessao.fim || sessao.inicio || agora());
  const { results: irmas } = await env.DB.prepare("SELECT id, inicio, fim FROM sessoes WHERE curso_id = ? AND bot_id IS NOT NULL AND status IN ('encerrada','erro')").bind(curso.id).all();
  const ids = (irmas || []).filter((x) => Math.abs(Date.parse(x.fim || x.inicio || 0) - ref) < 5 * 3600000).map((x) => x.id);
  if (!ids.includes(sessaoId)) ids.push(sessaoId);
  const marc = ids.map(() => "?").join(",");
  const { results: msgs } = await env.DB.prepare(`SELECT autor, autor_anfitriao, destino, texto, recebida_em, decisao, resposta, erro FROM mensagens WHERE sessao_id IN (${marc}) ORDER BY recebida_em`).bind(...ids).all();
  const { results: vozes } = await env.DB.prepare(`SELECT pergunta, voz, status FROM mentor_falas WHERE sessao_id IN (${marc}) AND voz IS NOT NULL ORDER BY id`).bind(...ids).all();
  const { results: ajustes } = await env.DB.prepare("SELECT texto FROM mentor_ajustes WHERE curso_id = ? AND status = 'proposto' ORDER BY id").bind(curso.id).all();
  const { results: aula } = await env.DB.prepare(`SELECT autor, texto, anfitriao FROM aula_falas WHERE sessao_id IN (${marc}) ORDER BY recebida_em`).bind(...ids).all();
  if (!(msgs || []).length && !(aula || []).length) return null;
  const linhaMsg = (m) => `[${horaBrasilia(m.recebida_em)}] ${m.autor || "?"}${m.autor_anfitriao ? " (professor)" : ""}${m.destino && !/everyone/i.test(m.destino) ? " (privado)" : ""}: ${m.texto}` +
    (m.erro ? `  >> SEM RESPOSTA (falha: ${String(m.erro).slice(0, 60)})` : m.resposta ? `  >> mentor respondeu: ${String(m.resposta).slice(0, 160)}` : m.decisao ? `  >> mentor decidiu: ${m.decisao}` : "");
  const falaAula = (aula || []).map((f) => `${f.anfitriao ? "Professor" : f.autor || "?"}: ${f.texto}`).join("\n").slice(-60000);
  const inicioAula = (irmas || []).filter((x) => ids.includes(x.id)).map((x) => x.inicio).filter(Boolean).sort()[0] || sessao.inicio || sessao.agendada_para || agora();
  const data = horaBrasilia(inicioAula, true);
  const dia = (data.match(/\d{2}\/\d{2}\/\d{4}/) || [data])[0];
  const dados = await chamarClaudeDante(env, {
    model: curso.modelo || MODELO_PADRAO,
    max_tokens: 12000,
    system: `Você é o ${curso.nome_robo}, assistente do curso "${curso.nome}" do professor Gino Terentim. Responda direto pela ferramenta "relatorio", sem texto antes, preenchendo TODAS as listas (cada item em uma ou duas frases; no máximo 12 itens por lista). Escreva o relatório da aula para o professor, em português do Brasil, registro executivo, sem travessão. Seja factual: só o que está no chat e na transcrição. Chame as pessoas pelo nome como aparece no chat.`,
    messages: [{ role: "user", content:
      `Chat da aula:\n${(msgs || []).map(linhaMsg).join("\n").slice(-120000)}\n\nO que o mentor falou em voz:\n${(vozes || []).map((v) => `- ${v.voz}`).join("\n") || "(nada)"}\n\nTrechos da transcrição da aula (pode ter erros):\n${falaAula || "(sem transcrição)"}\n\n` +
      `Responda pela ferramenta "relatorio".` }],
    tools: [{ name: "relatorio", description: "Relatório da aula.", input_schema: { type: "object", properties: {
      resumo: { type: "string", description: "Uma frase sobre a aula." },
      sem_resposta: { type: "array", items: { type: "string" }, description: "Perguntas do chat que ficaram sem resposta (do mentor ou do professor), com o nome de quem perguntou." },
      duvidas_recorrentes: { type: "array", items: { type: "string" }, description: "Dúvidas que se repetiram ou que muita gente errou, com o conceito por trás." },
      pedidos_de_ajuda: { type: "array", items: { type: "string" }, description: "Quem pediu ajuda ou teve problema (acesso, link, simulado, certificado), com o nome e o que precisa." },
      retomar: { type: "array", items: { type: "string" }, description: "Temas a retomar no próximo encontro, com o motivo." },
      destaques: { type: "array", items: { type: "string" }, description: "Bons momentos: comentários e elogios da turma (sem exagero)." },
    }, required: ["resumo"] } }],
    tool_choice: { type: "auto" },
  });
  let r = (dados?.content || []).find((b) => b.type === "tool_use")?.input || {};
  // Alguns modelos devolvem as listas como texto JSON ou como objetos: normaliza.
  const comoLista = (v) => {
    if (typeof v === "string") { try { v = JSON.parse(v); } catch { v = v.split(/\n+/).map((x) => x.replace(/^[-*•]\s*/, "")).filter(Boolean); } }
    return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : Object.values(x || {}).join(": "))).filter(Boolean) : [];
  };
  for (const k of ["sem_resposta", "duvidas_recorrentes", "pedidos_de_ajuda", "retomar", "destaques"]) r[k] = comoLista(r[k]);
  const bruto = Object.fromEntries(Object.entries((dados?.content || []).find((b) => b.type === "tool_use")?.input || {}).map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 80) : Array.isArray(v) ? `lista(${v.length})` : typeof v]));
  const lista = (t, itens) => (itens?.length ? [`## ${t}`, "", ...itens.map((x) => `- ${limparTexto(x)}`), ""] : []);
  const L = [`Assunto: Relatório da aula · ${curso.nome} · ${dia}`, "", "Gino,", "", `segue o relatório da aula de ${dia}.`, ""];
  if (r.resumo) L.push(`**Em uma frase:** ${limparTexto(r.resumo)}`, "");
  L.push(...lista("Perguntas que ficaram sem resposta", r.sem_resposta), ...lista("Dúvidas que se repetiram", r.duvidas_recorrentes), ...lista("Quem pediu ajuda", r.pedidos_de_ajuda), ...lista("Para retomar no próximo encontro", r.retomar), ...lista("Destaques", r.destaques));
  if (ajustes?.length) L.push("## Ajustes para o recado de abertura", "", "O mentor anotou estes pontos no privado durante a aula. Se quiser que ele os traga no começo da próxima aula, aprove no painel (curso, seção Ajustes):", "", ...ajustes.map((a) => `- ${a.texto}`), "");
  L.push(`Painel do curso: ${origem}/#/curso/${curso.id}`, "", curso.nome_robo);
  const nome = `${(sessao.inicio || agora()).slice(0, 10)}_Relatorio-aula-${sessao.id}.md`;
  const ok = await gravarNoDropbox(env, `/Gino Terentim/DANTE/Reunioes/Para enviar/${nome}`, L.join("\n"), "overwrite");
  await env.DB.prepare(`UPDATE sessoes SET relatorio_em = ? WHERE id IN (${marc})`).bind(agora(), ...ids).run();
  await registrarEvento(env, curso.id, sessaoId, "relatorio_aula", nome);
  return { nome, texto: L.join("\n"), ok, bruto, parada: dados?.stop_reason };
}

async function rotinasMentor(env) {
  // Relatório das aulas que terminaram nas últimas 12 horas (uma vez por aula).
  // Espera 20 minutos depois do fim (o robô pode voltar à mesma aula) e nenhuma entrada do curso aberta.
  const { results } = await env.DB.prepare("SELECT s.id FROM sessoes s WHERE s.status = 'encerrada' AND s.relatorio_em IS NULL AND s.fim > ? AND s.fim < ? AND s.bot_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessoes o WHERE o.curso_id = s.curso_id AND o.status IN ('ao_vivo','entrando','sala_de_espera')) ORDER BY s.id DESC LIMIT 1")
    .bind(new Date(Date.now() - 12 * 3600000).toISOString(), new Date(Date.now() - 20 * 60000).toISOString()).all();
  for (const s of results || []) await gerarRelatorioAula(env, s.id).then(async (r) => {
    if (!r) await env.DB.prepare("UPDATE sessoes SET relatorio_em = 'vazio' WHERE id = ?").bind(s.id).run();
  }).catch(async (e) => {
    await env.DB.prepare("UPDATE sessoes SET relatorio_em = ? WHERE id = ?").bind("erro " + agora(), s.id).run();
    await registrarEvento(env, null, null, "erro_relatorio", String(e.message || e).slice(0, 300));
  });
  // Mantém o índice de conhecimento em dia com o caderno dos cursos ativos (e completa vetores que faltarem).
  const { results: cursosAtivos } = await env.DB.prepare("SELECT id, caderno FROM cursos WHERE arquivado = 0 AND length(caderno) > 0").all();
  for (const c of cursosAtivos || []) {
    const est = await estadoColecao(env, `curso:${c.id}`).catch(() => null);
    if (!est || est.fonte_hash !== (await sha(c.caderno))) { await indexarCurso(env, c.id).catch(() => {}); break; }
    if (est.com_vetor < est.trechos) await completarVetores(env, `curso:${c.id}`, 200).catch(() => {});
  }
}

// Recado de abertura montado a partir dos ajustes aprovados pelo professor.
async function montarRecado(env, curso, textos) {
  const dados = await chamarClaudeDante(env, {
    model: curso.modelo || MODELO_PADRAO,
    max_tokens: 3000,
    system: `Você é o ${curso.nome_robo}, assistente do curso "${curso.nome}". Escreva o que você vai FALAR em voz, ao vivo, quando o professor Gino lhe der a palavra no começo da aula, para trazer os ajustes abaixo. Tom: colega respeitoso que reforça a autoridade do professor; nunca diga que ele errou, diga "um ajuste rápido de ontem" e apresente o dado certo. Comece agradecendo a palavra e termine com "Era isso, pode seguir!". Entre 40 e 110 palavras, frases curtas, sem listas, sem travessão.`,
    messages: [{ role: "user", content: `Ajustes aprovados pelo professor:\n${textos.map((t) => `- ${t}`).join("\n")}\n\nResponda só com o texto falado.` }],
  });
  return limparTexto((dados.content || []).filter((b) => b.type === "text").map((b) => b.text).join(" ")).replace(/\s+/g, " ").trim();
}

export default {
  // A cada 5 minutos: confere com a Recall as reuniões do Dante que estão abertas (e gera a ata das que terminaram).
  async scheduled(evento, env, ctx) {
    await garantirEsquema(env);
    const { results } = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE status IN ('entrando','sala_de_espera','ao_vivo','agendada') AND bot_id IS NOT NULL").all();
    for (const r of results || []) await sincronizarDante(env, ctx, r, true).catch(() => {});
    // Sessões do mentor que ficaram abertas sem notícia: confere com a Recall (para o relatório sair na hora certa).
    const { results: abertas } = await env.DB.prepare("SELECT * FROM sessoes WHERE status IN ('ao_vivo','entrando','sala_de_espera') AND bot_id IS NOT NULL").all();
    for (const s of abertas || []) await sincronizarSessao(env, s).catch(() => {});
    ctx.waitUntil(rotinasMentor(env).catch(() => {}));
    ctx.waitUntil(rotinasDante(env).catch(() => {}));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/webhook/dante")) {
        if (request.method !== "POST") return json({ ok: true, servico: "dante", versao: VERSAO });
        await garantirEsquema(env);
        return await webhookDante(request, env, ctx, url);
      }
      if (url.pathname.startsWith("/api/mentor-agente/")) {
        await garantirEsquema(env);
        return await apiMentorAgente(request, env, url);
      }
      if (url.pathname.startsWith("/atalho/")) {
        await garantirEsquema(env);
        return await apiAtalho(request, env, ctx, url);
      }
      if (url.pathname.startsWith("/api/dante-externo/")) {
        await garantirEsquema(env);
        return await apiExterna(request, env, url);
      }
      if (url.pathname.startsWith("/api/dante-agente/")) {
        await garantirEsquema(env);
        return await apiAgente(request, env, ctx, url);
      }
      if (url.pathname.startsWith("/webhook/recall")) {
        if (request.method !== "POST") return json({ ok: true, servico: "zoom-mentor-ao-vivo", versao: VERSAO });
        await garantirEsquema(env);
        return await webhookRecall(request, env, ctx);
      }
      if (url.pathname.startsWith("/api/")) {
        await garantirEsquema(env);
        return await api(request, env, ctx, url);
      }
      if (url.pathname === "/saude") return json({ ok: true, versao: VERSAO });
      // Demais caminhos: arquivos do painel.
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Mentor ao vivo", { status: 200 });
    } catch (e) {
      return erro(`Falha interna: ${e.message}`, 500);
    }
  },
};

export { json, erro, agora, horaBrasilia, recall, enviarNoChat, limparTexto, statusDoCodigo, sha256Hex, bytesParaBase64Url };

// Exportado para os testes locais.
export const _teste = { anunciaPergunta, chamouDante, pareceDuvida, precisaDoModeloPrincipal, mensagemTrivial, lerDecisaoTolerante, verificarRecall, limparTexto, dividirMensagem, statusDoCodigo, linkZoomValido, criarToken, tokenValido };
