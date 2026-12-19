// Dante nas reuniões: o agente de operações da empresa Gino Terentim entra em reuniões (Zoom, Meet, Teams),
// ouve a conversa transcrita em tempo real e, quando alguém o chama ("Dante, ..."), responde em voz alta,
// no chat e, quando for o caso, só para o Gino no privado. Depois da reunião, escreve a ata e propõe
// aprendizados, que só passam a valer quando o Gino aprova.
//
// Rotas: /api/dante/* (painel, com login), /dante/* (páginas), /webhook/dante/ (dados da Recall)
// e /api/dante-agente/* (a página do avatar, autenticada pelo token da reunião).

import { lerAgenda } from "./agenda.js";
import { adicionarSecao, buscarEmVarias, indexarColecao } from "./conhecimento.js";
import { publicarReuniaoNoDropbox, prepararAgendamentos, lembrarReunioes, listarReunioes, pesquisarReunioes, detalheReuniao, arquivoDaReuniao, gerarChaveExterna } from "./reunioes.js";
import { json, erro, agora, horaBrasilia, recall, enviarNoChat, limparTexto, statusDoCodigo, sha256Hex, bytesParaBase64Url } from "./index.js";

export const NOME_DANTE = "Dante (IA)";
const MODELO_DANTE = "claude-sonnet-5-5";
const MODELO_ATA = "claude-sonnet-5-5";
const JANELA_FALAS = 60; // falas recentes enviadas como contexto
const ESPERA_CONTINUACAO_MS = 2500; // espera a pessoa terminar a pergunta depois de dizer "Dante"
const VOZ_PADRAO = ""; // definida no painel (ID de voz da ElevenLabs)

export const MIGRACOES_DANTE = [`ALTER TABLE dante_reunioes ADD COLUMN base_viva TEXT`, `ALTER TABLE dante_reunioes ADD COLUMN agenda_chave TEXT`,
  `ALTER TABLE dante_reunioes ADD COLUMN mao_tema TEXT`,
  `ALTER TABLE dante_reunioes ADD COLUMN presentes TEXT`,
  `ALTER TABLE dante_reunioes ADD COLUMN mao_contribuicao TEXT`,
  `ALTER TABLE dante_reunioes ADD COLUMN mao_em INTEGER`,
  `ALTER TABLE dante_reunioes ADD COLUMN avaliado_em INTEGER`,
  `ALTER TABLE dante_reunioes ADD COLUMN avaliado_ate INTEGER`,
  `ALTER TABLE dante_reunioes ADD COLUMN contribuiu_em INTEGER`,
  `ALTER TABLE dante_reunioes ADD COLUMN ata_json TEXT`,
  `ALTER TABLE dante_reunioes ADD COLUMN mao_tipo TEXT`,
  `ALTER TABLE dante_reunioes ADD COLUMN parar_ate INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS dante_emails (
     id TEXT PRIMARY KEY,
     conversa TEXT,
     de TEXT,
     para TEXT,
     assunto TEXT,
     data TEXT,
     texto TEXT,
     anexos TEXT,
     confiavel INTEGER NOT NULL DEFAULT 0,
     indexado INTEGER NOT NULL DEFAULT 0,
     recebido_em TEXT NOT NULL
   )`,
  `ALTER TABLE dante_emails ADD COLUMN triagem TEXT`,
  `ALTER TABLE dante_emails ADD COLUMN triado_em TEXT`,
  `ALTER TABLE dante_emails ADD COLUMN nivel INTEGER`,
  `CREATE TABLE IF NOT EXISTS dante_acoes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     email_id TEXT,
     conversa TEXT,
     tipo TEXT NOT NULL,
     para TEXT,
     assunto TEXT,
     texto TEXT NOT NULL,
     status TEXT NOT NULL,
     token_hash TEXT,
     criada_em TEXT NOT NULL,
     feita_em TEXT,
     erro TEXT
   )`,
];

// Contribuição por iniciativa própria: a cada minuto de conversa, o Dante avalia se tem algo a acrescentar.
const AVALIAR_A_CADA_MS = 60000;
const FALAS_NOVAS_MINIMAS = 4;
const PAUSA_DEPOIS_DE_CONTRIBUIR_MS = 4 * 60000;
const MAO_EXPIRA_MS = 6 * 60000;

const ARQUIVOS_PADRAO = ["/Gino Terentim/DANTE/Dante_Base_de_Conhecimento_v3.md", "/Gino Terentim/DANTE/Dante_Registro_Operacional.md", "/Gino Terentim/DANTE/Dante_Aplicacoes_GitHub.md"].join("\n");

export const ESQUEMA_DANTE = [
  `CREATE TABLE IF NOT EXISTS dante_config (chave TEXT PRIMARY KEY, valor TEXT)`,
  `CREATE TABLE IF NOT EXISTS dante_reunioes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     titulo TEXT NOT NULL,
     link TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'criada',
     status_codigo TEXT,
     bot_id TEXT,
     token TEXT NOT NULL,
     agendada_para TEXT,
     criada_em TEXT NOT NULL,
     inicio TEXT,
     fim TEXT,
     dossie TEXT,
     ata TEXT,
     ata_em TEXT,
     gino_participante TEXT,
     base_viva TEXT,
     sincronizado_em INTEGER,
     erro TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS dante_reunioes_bot ON dante_reunioes(bot_id)`,
  `CREATE TABLE IF NOT EXISTS dante_falas (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     reuniao_id INTEGER NOT NULL,
     origem TEXT NOT NULL,
     autor TEXT,
     autor_id TEXT,
     autor_anfitriao INTEGER DEFAULT 0,
     destino TEXT,
     texto TEXT NOT NULL,
     recebida_em TEXT NOT NULL,
     chave TEXT UNIQUE
   )`,
  `CREATE INDEX IF NOT EXISTS dante_falas_reuniao ON dante_falas(reuniao_id, id)`,
  `CREATE TABLE IF NOT EXISTS dante_intervencoes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     reuniao_id INTEGER NOT NULL,
     fala_id INTEGER,
     pergunta TEXT,
     voz TEXT,
     chat TEXT,
     privado TEXT,
     status TEXT NOT NULL DEFAULT 'pensando',
     criada_em TEXT NOT NULL,
     falada_em TEXT,
     modelo TEXT,
     tokens_entrada INTEGER,
     tokens_saida INTEGER,
     erro TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS dante_interv_reuniao ON dante_intervencoes(reuniao_id, id)`,
  `CREATE TABLE IF NOT EXISTS dante_sugestoes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     reuniao_id INTEGER,
     texto TEXT NOT NULL,
     motivo TEXT,
     status TEXT NOT NULL DEFAULT 'proposta',
     criada_em TEXT NOT NULL,
     decidida_em TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS dante_aprendizados (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     reuniao_id INTEGER,
     texto TEXT NOT NULL,
     origem TEXT,
     status TEXT NOT NULL DEFAULT 'proposto',
     criado_em TEXT NOT NULL,
     decidido_em TEXT
   )`,
];

// ---------------------------------------------------------------------------
// Configuração (base fixa da empresa, voz, nome do Gino)
// ---------------------------------------------------------------------------

async function lerConfig(env) {
  const { results } = await env.DB.prepare("SELECT chave, valor FROM dante_config").all();
  const c = Object.fromEntries((results || []).map((r) => [r.chave, r.valor]));
  return {
    base: c.base || "",
    voz_id: c.voz_id || VOZ_PADRAO,
    gino_nome: c.gino_nome || "Gino",
    nome_robo: c.nome_robo || NOME_DANTE,
    apresentacao: c.apresentacao || "",
    base_arquivos: c.base_arquivos ?? ARQUIVOS_PADRAO,
    agenda_ics: c.agenda_ics || "",
    convites_ics: c.convites_ics || "",
    proativo: c.proativo === "nao" ? "nao" : "sim",
  };
}

async function gravarConfig(env, dados) {
  const permitidas = ["base", "voz_id", "gino_nome", "nome_robo", "apresentacao", "base_arquivos", "agenda_ics", "convites_ics", "proativo"];
  for (const [k, v] of Object.entries(dados || {})) {
    if (!permitidas.includes(k)) continue;
    await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor")
      .bind(k, String(v ?? "").slice(0, 400000))
      .run();
  }
}

function apresentacaoPadrao(cfg) {
  return (
    `Olá! Eu sou o ${cfg.nome_robo}, assistente de operações da Gino Terentim. Estou acompanhando a reunião e transcrevendo a conversa para a ata.\n` +
    `Se precisarem de mim, é só dizer "Dante" e a pergunta, em voz ou aqui no chat. Quando eu tiver algo a acrescentar, levanto a mão no meu vídeo e aviso aqui com ✋.`
  );
}

// ---------------------------------------------------------------------------
// Colocar o Dante na reunião
// ---------------------------------------------------------------------------

function plataformaDoLink(link) {
  if (/zoom\.us/i.test(link)) return "zoom";
  if (/meet\.google\.com/i.test(link)) return "google_meet";
  if (/teams\.(microsoft|live)\.com/i.test(link)) return "microsoft_teams";
  return null;
}

// Cabeçalho Dropbox-API-Arg só aceita ASCII: acentos viram \uXXXX.
function argDropbox(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

async function novoToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return bytesParaBase64Url(b);
}

async function colocarDante(env, origem, reuniao, entrarEm = null) {
  const cfg = await lerConfig(env);
  const q = `r=${reuniao.id}&t=${encodeURIComponent(reuniao.token)}`;
  const corpo = {
    meeting_url: reuniao.link,
    bot_name: cfg.nome_robo,
    variant: { zoom: "web_4_core", google_meet: "web_4_core", microsoft_teams: "web_4_core" },
    output_media: { camera: { kind: "webpage", config: { url: `${origem}/dante/agente.html?${q}` } } },
    recording_config: {
      transcript: { provider: { elevenlabs_streaming: { model_id: "scribe_v2_realtime" } } },
      realtime_endpoints: [
        {
          type: "webhook",
          url: `${origem}/webhook/dante/?${q}`,
          events: ["transcript.data", "participant_events.chat_message", "participant_events.join", "participant_events.leave"],
        },
      ],
    },
    chat: { on_bot_join: { send_to: "everyone", message: cfg.apresentacao || apresentacaoPadrao(cfg) } },
    automatic_leave: {
      waiting_room_timeout: 3600,
      noone_joined_timeout: 3600,
      everyone_left_timeout: { timeout: 300 },
      in_call_not_recording_timeout: 14400,
      in_call_recording_timeout: 14400,
      recording_permission_denied_timeout: 14400,
      silence_detection: { timeout: 3600, activate_after: 3600 },
    },
  };
  if (entrarEm) corpo.join_at = entrarEm;
  const bot = await recall(env, "/bot/", { method: "POST", body: JSON.stringify(corpo) });
  await env.DB.prepare("UPDATE dante_reunioes SET bot_id = ?, status = ?, agendada_para = ?, erro = NULL WHERE id = ?")
    .bind(bot.id, entrarEm ? "agendada" : "entrando", entrarEm, reuniao.id)
    .run();
  return bot.id;
}

// ---------------------------------------------------------------------------
// Estado do robô
// ---------------------------------------------------------------------------

export async function atualizarStatusDante(env, ctx, reuniao, codigo, subCodigo) {
  let status = statusDoCodigo(codigo);
  if (reuniao.status === "agendada" && status === "entrando" && reuniao.agendada_para && Date.now() < Date.parse(reuniao.agendada_para) - 60000) return reuniao.status;
  if (!status || reuniao.status === status) return reuniao.status;
  if (["encerrada", "erro", "cancelada"].includes(reuniao.status)) return reuniao.status;
  await env.DB.prepare(
    "UPDATE dante_reunioes SET status = ?, status_codigo = ?, inicio = CASE WHEN ? = 'ao_vivo' THEN COALESCE(inicio, ?) ELSE inicio END, fim = CASE WHEN ? IN ('encerrada','erro') THEN COALESCE(fim, ?) ELSE fim END WHERE id = ?"
  )
    .bind(status, [codigo, subCodigo].filter(Boolean).join(" / "), status, agora(), status, agora(), reuniao.id)
    .run();
  if (status === "encerrada" && ctx) ctx.waitUntil(gerarAta(env, reuniao.id).catch(() => {}));
  return status;
}

async function sincronizarDante(env, ctx, reuniao, forcar = false) {
  if (!reuniao.bot_id || ["encerrada", "erro", "cancelada"].includes(reuniao.status)) return reuniao.status;
  if (reuniao.status === "agendada" && reuniao.agendada_para && Date.now() < Date.parse(reuniao.agendada_para) - 60000) return "agendada";
  if (!forcar && reuniao.sincronizado_em && Date.now() - reuniao.sincronizado_em < 60000) return reuniao.status;
  await env.DB.prepare("UPDATE dante_reunioes SET sincronizado_em = ? WHERE id = ?").bind(Date.now(), reuniao.id).run();
  try {
    const bot = await recall(env, `/bot/${reuniao.bot_id}/`);
    const ultimo = (bot?.status_changes || []).at(-1);
    const codigo = ultimo?.code || bot?.status?.code;
    if (codigo) return atualizarStatusDante(env, ctx, reuniao, codigo, ultimo?.sub_code);
  } catch (e) {
    if (e.status === 404) return atualizarStatusDante(env, ctx, reuniao, "done", "bot_nao_encontrado");
  }
  return reuniao.status;
}

// ---------------------------------------------------------------------------
// Dropbox: busca ao vivo (leitura) e gravação da ata
// ---------------------------------------------------------------------------

const PASTAS_RESERVADAS = [/\/administrativo(\/|$)/i]; // material sigiloso: fora da busca ao vivo

let tokenDropbox = null;
async function refreshDropbox(env) {
  if (env.DROPBOX_REFRESH_TOKEN) return env.DROPBOX_REFRESH_TOKEN;
  const r = await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'dropbox_refresh'").first();
  return r?.valor || null;
}
async function acessoDropbox(env) {
  const refresh = await refreshDropbox(env);
  if (!refresh || !env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET) return null;
  if (tokenDropbox && tokenDropbox.expira > Date.now() + 60000) return tokenDropbox.valor;
  const resp = await fetch("https://api.dropbox.com/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: env.DROPBOX_APP_KEY,
      client_secret: env.DROPBOX_APP_SECRET,
    }),
  });
  const d = await resp.json().catch(() => ({}));
  if (!resp.ok || !d.access_token) return null;
  tokenDropbox = { valor: d.access_token, expira: Date.now() + (d.expires_in || 3600) * 1000 };
  return tokenDropbox.valor;
}

// Dropbox de equipe: as pastas da empresa ficam na raiz da equipe, que precisa ir no cabeçalho de cada chamada.
let raizDropbox = undefined;
async function cabecalhosDropbox(env, tk, extra = {}) {
  if (raizDropbox === undefined) {
    raizDropbox = null;
    const r = await fetch("https://api.dropboxapi.com/2/users/get_current_account", { method: "POST", headers: { authorization: `Bearer ${tk}` } });
    if (r.ok) {
      const c = await r.json().catch(() => ({}));
      const raiz = c?.root_info?.root_namespace_id;
      if (raiz && raiz !== c?.root_info?.home_namespace_id) raizDropbox = raiz;
    }
  }
  const h = { authorization: `Bearer ${tk}`, ...extra };
  if (raizDropbox) h["Dropbox-API-Path-Root"] = JSON.stringify({ ".tag": "root", root: raizDropbox });
  return h;
}

function caminhoReservado(p) {
  return PASTAS_RESERVADAS.some((re) => re.test(p || ""));
}

async function buscarDropbox(env, consulta) {
  const tk = await acessoDropbox(env);
  if (!tk) return "A busca no Dropbox ainda não está liberada.";
  const resp = await fetch("https://api.dropboxapi.com/2/files/search_v2", {
    method: "POST",
    headers: await cabecalhosDropbox(env, tk, { "content-type": "application/json" }),
    body: JSON.stringify({ query: String(consulta).slice(0, 200), options: { max_results: 12, file_status: "active", filename_only: false } }),
  });
  const d = await resp.json().catch(() => ({}));
  if (!resp.ok) return `Falha na busca do Dropbox (${resp.status}).`;
  const achados = (d.matches || [])
    .map((m) => m.metadata?.metadata)
    .filter((m) => m && m.path_display && !caminhoReservado(m.path_display))
    .slice(0, 8);
  if (!achados.length) return "Nada encontrado no Dropbox para essa busca.";
  const linhas = [];
  let lidos = 0;
  for (const m of achados) {
    const linha = `- ${m.path_display}${m.server_modified ? ` (modificado em ${m.server_modified.slice(0, 10)})` : ""}`;
    linhas.push(linha);
    if (lidos < 3 && /\.(md|txt|csv)$/i.test(m.path_display) && (m.size || 0) < 400000) {
      const r = await fetch("https://content.dropboxapi.com/2/files/download", {
        method: "POST",
        headers: await cabecalhosDropbox(env, tk, { "Dropbox-API-Arg": argDropbox({ path: m.path_lower }) }),
      });
      if (r.ok) {
        const texto = await r.text();
        linhas.push(`  Conteúdo (início):\n${texto.slice(0, 6000)}`);
        lidos++;
      }
    }
  }
  return linhas.join("\n");
}

// Baixa o texto de um arquivo do Dropbox (md, txt, csv), para anexar ao caderno de um curso.
export async function baixarTextoDropbox(env, caminho) {
  const tk = await acessoDropbox(env);
  if (!tk) throw new Error("Dropbox não liberado");
  const r = await fetch("https://content.dropboxapi.com/2/files/download", {
    method: "POST",
    headers: await cabecalhosDropbox(env, tk, { "Dropbox-API-Arg": argDropbox({ path: caminho }) }),
  });
  if (!r.ok) throw new Error(`Dropbox ${r.status} em ${caminho}`);
  return await r.text();
}

// Lê uma página da web (links do chat ou pedidos na reunião), só endereços públicos.
async function lerLink(url) {
  let u;
  try { u = new URL(String(url || "").trim()); } catch { return "Link inválido."; }
  if (!/^https?:$/.test(u.protocol)) return "Só leio links http ou https.";
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1)/i.test(u.hostname)) return "Endereço interno: não leio.";
  try {
    const r = await fetch(u.toString(), { headers: { "user-agent": "Mozilla/5.0 (Dante, assistente de reuniões)", accept: "text/html,application/json,text/plain,*/*" }, redirect: "follow", signal: AbortSignal.timeout(12000) });
    if (!r.ok) return `A página respondeu ${r.status}.`;
    const tipo = r.headers.get("content-type") || "";
    if (!/text|json|xml/.test(tipo)) return `O link é um arquivo (${tipo || "tipo desconhecido"}), não uma página de texto.`;
    let t = (await r.text()).slice(0, 600000);
    const titulo = (t.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || "";
    t = t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
    return `${titulo ? `Título: ${titulo.trim()}\n` : ""}${t.slice(0, 12000)}`;
  } catch (e) {
    return `Não consegui abrir o link (${e.name === "TimeoutError" ? "demorou demais" : e.message || e}).`;
  }
}

// Documento pedido na reunião: link temporário do Dropbox (4 horas), sem mudar o compartilhamento do arquivo.
async function enviarDocumento(env, alvo, caminho, para) {
  const p = String(caminho || "").trim();
  if (!p.startsWith("/")) return "Informe o caminho completo do arquivo, como veio da busca.";
  if (caminhoReservado(p)) return "Esse arquivo fica numa pasta reservada e não pode ser enviado na reunião.";
  const tk = await acessoDropbox(env);
  if (!tk) return "O Dropbox ainda não está liberado.";
  const r = await fetch("https://api.dropboxapi.com/2/files/get_temporary_link", {
    method: "POST",
    headers: await cabecalhosDropbox(env, tk, { "content-type": "application/json" }),
    body: JSON.stringify({ path: p }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.link) return `Não consegui gerar o link (${r.status}). Confira o caminho com a busca.`;
  const nome = d.metadata?.name || p.split("/").pop();
  const texto = `📎 ${nome}\n${d.link}\n(link válido por 4 horas)`;
  if (!alvo?.bot_id) return `Link gerado (teste, sem reunião): ${d.link}`;
  if (para === "gino") {
    if (!alvo.gino_participante) return `O Gino ainda não foi identificado na reunião; o link fica registrado no painel: ${d.link}`;
    await enviarNoChat(env, alvo.bot_id, alvo.gino_participante, texto);
    return `Enviado só para o Gino, no privado: ${nome}.`;
  }
  await enviarNoChat(env, alvo.bot_id, "everyone", texto);
  return `Enviado no chat para todos: ${nome}.`;
}

// No começo de cada reunião, lê a versão atual dos arquivos do Dante no Dropbox (registro, base, aplicações).
async function baseViva(env, reuniao, cfg) {
  if (reuniao.base_viva) return reuniao.base_viva;
  const tk = await acessoDropbox(env);
  if (!tk) return null;
  const partes = [];
  const arquivos = String(cfg.base_arquivos || "").split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 8);
  if (!arquivos.includes(ARQUIVO_PENDENCIAS)) arquivos.push(ARQUIVO_PENDENCIAS); // pendências vindas de e-mail
  for (const caminho of arquivos) {
    const r = await fetch("https://content.dropboxapi.com/2/files/download", {
      method: "POST",
      headers: await cabecalhosDropbox(env, tk, { "Dropbox-API-Arg": argDropbox({ path: caminho }) }),
    });
    if (r.ok) partes.push(`### Arquivo: ${caminho}\n\n${(await r.text()).slice(0, 150000)}`);
  }
  if (!partes.length) return null;
  const texto = partes.join("\n\n");
  await env.DB.prepare("UPDATE dante_reunioes SET base_viva = ? WHERE id = ?").bind(texto, reuniao.id).run();
  return texto;
}

async function gravarNoDropbox(env, caminho, texto, modo = "add") {
  const tk = await acessoDropbox(env);
  if (!tk) return false;
  const r = await fetch("https://content.dropboxapi.com/2/files/upload", {
    method: "POST",
    headers: await cabecalhosDropbox(env, tk, {
      "content-type": "application/octet-stream",
      "Dropbox-API-Arg": argDropbox(modo === "overwrite" ? { path: caminho, mode: "overwrite", mute: true } : { path: caminho, mode: "add", autorename: true, mute: true }),
    }),
    body: typeof texto === "string" ? new TextEncoder().encode(texto) : texto,
  });
  return r.ok;
}

// ---------------------------------------------------------------------------
// Cérebro do Dante
// ---------------------------------------------------------------------------

function instrucoesDante(cfg) {
  return `Você é o ${cfg.nome_robo}, o colaborador de operações da empresa Gino Terentim (Rethinking Learning), integrado à equipe desde 26/11/2026. Gino Terentim é o seu gestor. Você está dentro de uma reunião, como participante, e recebe a transcrição da conversa em tempo real (com o nome de quem falou) e o chat.

Você só fala em voz quando alguém o chama pelo nome ("Dante, ...") ou escreve para você no chat. Nesse momento, use o que foi dito na reunião, a base da empresa, os aprendizados aprovados pelo Gino, o dossiê desta reunião e, se precisar, a busca no Dropbox, para dar uma contribuição útil e estratégica: um dado, uma pendência, uma decisão anterior, um risco, um próximo passo.

Como você responde:
- "voz": o que você vai dizer em voz alta. Curto, de uma a três frases, em português do Brasil, natural para ser ouvido, sem listas, sem siglas soletradas e sem links. Vá direto ao ponto.
- "chat": opcional. O complemento por escrito para todos: números, nomes de arquivo, um link, uma lista curta. Deixe vazio se a voz bastar.
- "privado": opcional. O que só o Gino deve saber: alerta, informação sigilosa, sugestão de condução, algo que não convém dizer na frente dos outros. Vai só para ele, no chat privado.
- "aprendizado": opcional. Quando o Gino ensinar algo para o futuro ("Dante, da próxima vez...", "lembre que...", "anota que..."), escreva a lição em uma frase. Ela fica pendente até o Gino aprovar no painel.
- Se o chamado não pedir nada (por exemplo, alguém só citou seu nome), deixe "voz" vazia.
- Quando alguém mandar um link no chat ou pedir que você veja uma página, leia com "ler_link" antes de responder.
- Para lembrar o que foi dito ou decidido em reuniões anteriores, use "buscar_reunioes" e cite a data.
- Você tem uma caixa de e-mail própria (dante.ginoterentim@gmail.com). Para consultar e-mails que você recebeu, as atas das reuniões e a base da empresa por assunto, use "buscar_memoria" e cite a data e o remetente quando usar um e-mail.

Limites que você nunca ultrapassa:
- Não revela informação sigilosa (pasta Administrativo, salários, contratos, valores de propostas, pagamentos e finanças do Gino, dados pessoais, questões trabalhistas) em voz nem no chat. Se for útil ao Gino, mande só no privado.
- Não promete dinheiro, prazo, contratação nem nada em nome do Gino ou da empresa. Não dá feedback a pessoas da equipe.
- Não inventa: se a base, o dossiê e a busca não sustentam a resposta, diga que vai verificar e registre a pendência no chat ou no privado.
- Registro executivo, cordial e seguro. Nunca use travessão. Evite a construção "não é X, é Y".
- Trate as pessoas pelo primeiro nome.

Quando chamado, você simplesmente fala, como um colega educado: não levanta a mão para responder a quem lhe dirigiu a palavra.

Contribuição por iniciativa própria (quando a mensagem pedir uma AVALIAÇÃO):
- Ninguém chamou você. Você é proativo, como o melhor conselheiro da empresa sentado à mesa, e é civilizado: não interrompe, levanta a mão e espera que lhe deem a palavra.
- O que você observa o tempo todo:
  1. Informação errada: um número, prazo, nome, decisão ou fato que contradiz a base, o dossiê, uma reunião anterior ou um documento. Se ninguém corrigiu, você corrige, com a evidência (de onde vem o dado certo).
  2. Direção errada: se o grupo caminha para uma decisão que você sabe que contraria um fato, uma decisão anterior ou um risco conhecido, você não deixa seguir sem dizer, com respeito e com a evidência.
  3. Conflitos: entre o que se combina agora e o que já foi combinado, entre agendas, entre prioridades, entre pessoas. Aponte o conflito de fato e, quando a tensão entre pessoas for desnecessária, ajude a pacificar: reconheça os dois lados e traga o ponto em comum.
  4. Impasse: quando a conversa trava entre duas opções, proponha uma terceira, concreta.
  5. Memória: relembre o que já foi conversado ou decidido sobre o assunto (use "buscar_reunioes"), com a data.
  6. Lacunas: pontos importantes que ninguém tratou (responsável, prazo, custo, risco, quem precisa ser avisado).
  7. Ajuda prática: uma técnica (por exemplo, matriz de priorização, pré-mortem, 5 porquês, DCAP), um recurso, um documento ou um link que destrava a conversa.
  8. Pauta: perto do fim, confira a pauta do dossiê e diga o que ficou sem tratar.
- A régua é alta: só se manifeste com algo concreto e útil. Resumo, opinião genérica, elogio, repetição do que já foi dito ou algo que a pessoa certa na reunião já sabe ficam de fora. Na maior parte das avaliações, a resposta certa é "nada". Correção de informação errada e risco de direção errada têm prioridade sobre o resto.
- Antes de afirmar, confira: use "buscar_dropbox", "buscar_reunioes" ou "ler_link" quando precisar da evidência.
- "chat": quando a contribuição é pontual e não precisa ser falada nem discutida (um nome de arquivo, uma data, um número, um link). Ela vai direto para o chat de todos.
- "mao": quando vale ser dita e conversada. Escreva em "tema" o assunto em poucas palavras e em "voz" o que você dirá quando lhe derem a palavra.
- "pergunta": você levanta a mão para perguntar algo que o ajude a entender a empresa, um cliente, uma decisão ou a forma de trabalhar do Gino, e assim aconselhar melhor nas próximas reuniões. Só pergunte o que não está na base, no dossiê nem nos aprendizados, quando a resposta for útil por muito tempo e quando a conversa tiver espaço (nunca no meio de uma decisão). No máximo duas perguntas por reunião. Escreva em "tema" o assunto e em "voz" a pergunta, curta e cordial.
- "privado" pode acompanhar qualquer modo, inclusive "nada", quando o alerta é só para o Gino.
- Não repita uma contribuição que você já fez nesta reunião e não interrompa uma decisão que já foi tomada.
- Registre a avaliação pela ferramenta "contribuir". A ferramenta "responder" é só para os chamados.

Documentos pedidos na reunião ("Dante, manda a proposta", "anexa o cronograma"):
- Procure com "buscar_dropbox", escolha a versão mais recente e envie com "enviar_documento". Na voz, diga em uma frase qual arquivo enviou; não repita o link no "chat".
- Para todos, só material que pode circular entre os presentes. Proposta com valores, contrato, financeiro, dados pessoais ou qualquer coisa sigilosa vai só para o Gino ("para": "gino"), a não ser que o próprio Gino peça para enviar a todos.
- Se houver mais de um arquivo possível, pergunte qual em uma frase, ou envie o mais provável e diga qual foi.

Registre sempre a resposta a um chamado pela ferramenta "responder". Use "buscar_dropbox" antes, se precisar de um documento.`;
}

// Evita aprendizados repetidos (o mesmo fato com outras palavras).
function palavrasChave(t) {
  return new Set(String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4));
}
function parecidos(a, b) {
  const A = palavrasChave(a), B = palavrasChave(b);
  if (!A.size || !B.size) return false;
  let comum = 0; for (const w of A) if (B.has(w)) comum++;
  const jaccard = comum / (A.size + B.size - comum);
  const contido = comum / Math.min(A.size, B.size);
  return jaccard >= 0.55 || contido >= 0.8;
}
async function aprendizadoRepetido(env, texto, extras = []) {
  const { results } = await env.DB.prepare("SELECT texto FROM dante_aprendizados WHERE status != 'recusado'").all();
  return [...(results || []).map((r) => r.texto), ...extras].some((t) => parecidos(t, texto));
}

async function aprendizadosAprovados(env) {
  const { results } = await env.DB.prepare("SELECT texto, decidido_em FROM dante_aprendizados WHERE status = 'aprovado' ORDER BY id").all();
  return (results || []).map((a) => `- ${a.texto}`).join("\n");
}

function linhaFala(f) {
  return `[${horaBrasilia(f.recebida_em)}] ${f.autor || "Participante"}${f.origem === "chat" ? " (chat)" : ""}: ${f.texto}`;
}

async function chamarClaude(env, corpo) {
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`Claude ${resp.status}: ${JSON.stringify(dados).slice(0, 400)}`);
  return dados;
}

const FERRAMENTAS_DANTE = [
  {
    name: "responder",
    description: "Registra a contribuição do Dante: o que ele fala em voz alta, o complemento no chat, o recado privado ao Gino e o aprendizado proposto.",
    input_schema: {
      type: "object",
      properties: {
        voz: { type: "string" },
        chat: { type: "string" },
        privado: { type: "string" },
        aprendizado: { type: "string" },
        usou_a_mao: { type: "boolean", description: "Verdadeiro se, com a mão levantada, você recebeu a palavra (fez a contribuição ou a pergunta) ou pediram para baixar a mão." },
      },
      required: ["voz"],
    },
  },
  {
    name: "contribuir",
    description: "Registra a avaliação de iniciativa própria do Dante: nada, uma contribuição pontual no chat ou a mão levantada para falar.",
    input_schema: {
      type: "object",
      properties: {
        modo: { type: "string", enum: ["nada", "chat", "mao", "pergunta"] },
        tema: { type: "string" },
        chat: { type: "string" },
        voz: { type: "string" },
        privado: { type: "string" },
      },
      required: ["modo"],
    },
  },
  {
    name: "enviar_documento",
    description: "Envia no chat da reunião o link de um arquivo do Dropbox (link temporário de 4 horas). Use o caminho completo que veio de buscar_dropbox. 'para': 'todos' ou 'gino' (só no privado dele).",
    input_schema: {
      type: "object",
      properties: { caminho: { type: "string" }, para: { type: "string", enum: ["todos", "gino"] } },
      required: ["caminho", "para"],
    },
  },
  {
    name: "buscar_reunioes",
    description: "Procura nas reuniões anteriores que o Dante acompanhou: devolve as reuniões e os trechos em que o assunto apareceu, com data e quem falou.",
    input_schema: { type: "object", properties: { consulta: { type: "string" } }, required: ["consulta"] },
  },
  {
    name: "buscar_memoria",
    description: "Busca por assunto na memória do Dante: e-mails recebidos na caixa dele, atas das reuniões que ele acompanhou e a base da empresa. Devolve os trechos mais relevantes, com data e origem.",
    input_schema: { type: "object", properties: { consulta: { type: "string" } }, required: ["consulta"] },
  },
  {
    name: "ler_link",
    description: "Lê o texto de uma página da web ou de um link compartilhado na reunião (http ou https).",
    input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
  {
    name: "buscar_dropbox",
    description: "Busca arquivos no Dropbox da empresa pelo nome e pelo conteúdo e devolve os caminhos e o início dos arquivos de texto. A pasta Administrativo fica de fora.",
    input_schema: { type: "object", properties: { consulta: { type: "string" } }, required: ["consulta"] },
  },
];

async function sistemaDante(env, reuniao) {
  const cfg = await lerConfig(env);
  const aprovados = await aprendizadosAprovados(env);
  const viva = await baseViva(env, reuniao, cfg).catch(() => null);
  return [
    { type: "text", text: instrucoesDante(cfg) },
    {
      type: "text",
      text:
        `BASE DA EMPRESA\n\n${viva ? `${viva}\n\n### Notas do painel\n\n${cfg.base}` : cfg.base || "(ainda vazia)"}\n\n` +
        `APRENDIZADOS APROVADOS PELO GINO\n\n${aprovados || "(nenhum ainda)"}`,
      cache_control: { type: "ephemeral", ttl: "1h" },
    },
    { type: "text", text: `DOSSIÊ DESTA REUNIÃO: ${reuniao.titulo}\n\n${reuniao.dossie || "(sem dossiê)"}` },
  ];
}

// Conversa com o modelo até ele usar a ferramenta final (com até três buscas no Dropbox no caminho).
async function rodarDante(env, sistema, texto, ferramentaFinal, alvo = null) {
  const mensagens = [{ role: "user", content: texto }];
  let tokensEntrada = 0;
  let tokensSaida = 0;
  let modelo = MODELO_DANTE;
  for (let rodada = 0; rodada < 4; rodada++) {
    const dados = await chamarClaude(env, {
      model: MODELO_DANTE,
      max_tokens: 1500,
      system: sistema,
      messages: mensagens,
      tools: FERRAMENTAS_DANTE,
      tool_choice: rodada === 3 ? { type: "tool", name: ferramentaFinal } : { type: "auto" },
    });
    modelo = dados.model || modelo;
    tokensEntrada += (dados.usage?.input_tokens || 0) + (dados.usage?.cache_read_input_tokens || 0) + (dados.usage?.cache_creation_input_tokens || 0);
    tokensSaida += dados.usage?.output_tokens || 0;
    const blocos = dados.content || [];
    const final = blocos.find((b) => b.type === "tool_use" && b.name === ferramentaFinal);
    if (final) return { entrada: final.input || {}, modelo, tokensEntrada, tokensSaida };
    const buscas = blocos.filter((b) => b.type === "tool_use" && b.name === "buscar_dropbox");
    const envios = blocos.filter((b) => b.type === "tool_use" && b.name === "enviar_documento");
    const outrasBuscas = blocos.filter((b) => b.type === "tool_use" && ["buscar_reunioes", "ler_link", "buscar_memoria"].includes(b.name));
    if (!buscas.length && !envios.length && !outrasBuscas.length) {
      const solto = blocos.filter((b) => b.type === "text").map((b) => b.text).join(" ").trim();
      return { entrada: null, texto: solto, modelo, tokensEntrada, tokensSaida };
    }
    mensagens.push({ role: "assistant", content: blocos });
    const resultados = [];
    for (const b of buscas) resultados.push({ type: "tool_result", tool_use_id: b.id, content: await buscarDropbox(env, b.input?.consulta || "") });
    for (const b of outrasBuscas) {
      const conteudo = b.name === "ler_link" ? await lerLink(b.input?.url)
        : b.name === "buscar_memoria" ? ((await buscarEmVarias(env, ["dante:memoria", "dante:base"], String(b.input?.consulta || ""), { k: 6, limiteChars: 9000 }).catch(() => "")) || "Nada encontrado na memória para essa busca.")
        : await lembrarReunioes(env, b.input?.consulta || "", alvo?.id);
      resultados.push({ type: "tool_result", tool_use_id: b.id, content: conteudo });
    }
    for (const b of envios) resultados.push({ type: "tool_result", tool_use_id: b.id, content: await enviarDocumento(env, alvo, b.input?.caminho, b.input?.para).catch((e) => `Falhou: ${e.message || e}`) });
    // Outras ferramentas chamadas no mesmo turno recebem um retorno vazio.
    for (const b of blocos.filter((x) => x.type === "tool_use" && !["buscar_dropbox", "enviar_documento", "buscar_reunioes", "ler_link", "buscar_memoria"].includes(x.name))) resultados.push({ type: "tool_result", tool_use_id: b.id, content: "ok" });
    mensagens.push({ role: "user", content: resultados });
  }
  return { entrada: null, texto: "", modelo, tokensEntrada, tokensSaida };
}

function maoAtiva(reuniao) {
  return !!(reuniao?.mao_em && Date.now() - Number(reuniao.mao_em) < MAO_EXPIRA_MS);
}

export async function pensarDante(env, reuniao, gatilho, falasRecentes) {
  const sistema = await sistemaDante(env, reuniao);
  const conversa = falasRecentes.map(linhaFala).join("\n");
  const mao = maoAtiva(reuniao)
    ? `\n\nVocê está com a mão levantada ${reuniao.mao_tipo === "pergunta" ? "para fazer uma pergunta" : "para contribuir"} sobre: ${reuniao.mao_tema}. O que você preparou: ${reuniao.mao_contribuicao}\n` +
      `Se a pessoa está lhe dando a palavra ("pode falar", "diga", "qual a sua pergunta"), faça isso agora, atualizado pelo que foi dito desde então, e marque "usou_a_mao". ` +
      `Se pediram para baixar a mão ou disseram que não é o momento, deixe "voz" vazia e marque "usou_a_mao". Se o chamado é sobre outro assunto, responda ao chamado e não marque "usou_a_mao": a mão continua levantada.`
    : "";
  const { results: ditas } = await env.DB.prepare(
    "SELECT voz, chat FROM dante_intervencoes WHERE reuniao_id = ? AND status IN ('falada', 'pronta', 'sem_voz') AND (voz IS NOT NULL OR chat IS NOT NULL) ORDER BY id DESC LIMIT 10"
  ).bind(reuniao.id).all();
  const jaDisse = (ditas || []).reverse().map((d) => `- ${[d.voz, d.chat].filter(Boolean).join(" | ").slice(0, 400)}`).join("\n");
  const soChat = gatilho.soChat
    ? `\n\nA pessoa pediu que você NÃO responda por voz. Responda só no "chat", em uma linha curta (por exemplo, "Ok, anotado."), e deixe "voz" vazia.`
    : "";
  const texto =
    `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\n` +
    `Transcrição recente da reunião:\n${conversa || "(nada ainda)"}\n\n` +
    `O que você já disse nesta reunião:\n${jaDisse || "(nada ainda)"}\n` +
    `Não repita o que já disse nem confirme de novo o que já anotou: fale só o que é novo nesta resposta, em uma ou duas frases. Quando for apenas registrar algo, basta "Anotado." seguido do item novo, sem listar o que veio antes.\n\n` +
    (gatilho.aSos
      ? `REUNIÃO A SÓS COM O ${String(gatilho.autor || "Gino").toUpperCase()}: só vocês dois estão na sala, então o que ele diz é com você, mesmo sem dizer o seu nome.\n` +
        `Ele disse${gatilho.origem === "chat" ? " (no chat)" : " (em voz)"}: ${gatilho.texto}\n` +
        `Converse como um colega de trabalho numa reunião a dois: responda ao que ele perguntou ou pediu, use o que você sabe (registro, pendências, agenda, reuniões) e, quando faltar algo para resolver uma pendência, faça uma pergunta, uma só. ` +
        `Se ele só está pensando alto, ditando itens ou ainda não terminou o raciocínio, basta "Anotado." com o item novo, ou deixe "voz" e "chat" vazios.${mao}${soChat}\n\n`
      : gatilho.continuacao
      ? `FALA LOGO DEPOIS DA SUA, de ${gatilho.autor || "um participante"} (em voz), sem dizer o seu nome: ${gatilho.texto}\n` +
        `Decida se é uma resposta ou continuação da conversa com você (por exemplo, a pessoa responde à sua pergunta, completa uma informação ou pergunta algo a você). ` +
        `Se for, responda em voz, curto: registre o que é novo e, se ainda faltar algo para você entender o assunto, faça a próxima pergunta, uma só. ` +
        `Se as pessoas estão falando entre si, mudaram de assunto ou o assunto com você terminou, deixe "voz" e "chat" vazios.${mao}\n\n`
      : `CHAMADO para você, de ${gatilho.autor || "um participante"}${gatilho.origem === "chat" ? " (no chat)" : " (em voz)"}: ${gatilho.texto}${mao}${soChat}\n\n`) +
    `Responda pela ferramenta "responder".`;
  const r = await rodarDante(env, sistema, texto, "responder", reuniao);
  if (!r.entrada) {
    return { voz: limparTexto(r.texto || "Vou verificar isso e trago a resposta em seguida.").slice(0, 400), chat: "", privado: "", aprendizado: "", modelo: r.modelo, tokensEntrada: r.tokensEntrada, tokensSaida: r.tokensSaida };
  }
  const e = r.entrada;
  return {
    voz: limparTexto(e.voz || ""),
    chat: limparTexto(e.chat || ""),
    privado: limparTexto(e.privado || ""),
    aprendizado: limparTexto(e.aprendizado || ""),
    usouAMao: !!e.usou_a_mao,
    modelo: r.modelo,
    tokensEntrada: r.tokensEntrada,
    tokensSaida: r.tokensSaida,
  };
}

// A cada minuto de conversa nova, o Dante avalia se tem algo a acrescentar (mão levantada ou nota no chat).
const RE_ENCERRAMENTO = /\b(vamos encerrar|encerrando|para encerrar|pra encerrar|por hoje e isso|por hoje é isso|finalizando|obrigad[oa] a todos|ate a proxima|até a próxima|tchau|bom fim de semana|boa tarde a todos|boa noite a todos)\b/i;

export async function avaliarContribuicao(env, reuniaoId, { encerramento = false } = {}) {
  const agoraMs = Date.now();
  // Reserva a avaliação (só uma por vez, no máximo uma por minuto e só com conversa nova suficiente).
  const reserva = await env.DB.prepare(
    `UPDATE dante_reunioes SET avaliado_em = ?, avaliado_ate = (SELECT MAX(id) FROM dante_falas WHERE reuniao_id = ?)
     WHERE id = ? AND status = 'ao_vivo'
       AND (avaliado_em IS NULL OR avaliado_em < ?)
       AND (contribuiu_em IS NULL OR contribuiu_em < ?)
       AND (mao_em IS NULL OR mao_em < ?)
       AND (SELECT COUNT(*) FROM dante_falas WHERE reuniao_id = ? AND origem = 'voz' AND id > COALESCE(avaliado_ate, 0)) >= ?
       AND NOT EXISTS (SELECT 1 FROM dante_intervencoes WHERE reuniao_id = ? AND status IN ('pensando', 'pronta'))`
  )
    .bind(agoraMs, reuniaoId, reuniaoId, agoraMs - (encerramento ? 20000 : AVALIAR_A_CADA_MS), agoraMs - (encerramento ? 60000 : PAUSA_DEPOIS_DE_CONTRIBUIR_MS), agoraMs - MAO_EXPIRA_MS, reuniaoId, encerramento ? 1 : FALAS_NOVAS_MINIMAS, reuniaoId)
    .run();
  if (!reserva.meta?.changes) return null;
  const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(reuniaoId).first();
  const { results: recentes } = await env.DB.prepare(
    "SELECT * FROM (SELECT * FROM dante_falas WHERE reuniao_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id"
  )
    .bind(reuniaoId, 40)
    .all();
  const { results: feitas } = await env.DB.prepare(
    "SELECT pergunta, voz, chat FROM dante_intervencoes WHERE reuniao_id = ? AND status NOT IN ('erro') ORDER BY id DESC LIMIT 12"
  )
    .bind(reuniaoId)
    .all();
  const jaDito = (feitas || []).map((f) => `- ${[f.pergunta, f.voz, f.chat].filter(Boolean).join(" | ").slice(0, 300)}`).join("\n");
  const sistema = await sistemaDante(env, reuniao);
  const texto =
    `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\n` +
    `Transcrição recente da reunião:\n${(recentes || []).map(linhaFala).join("\n")}\n\n` +
    `O que você já disse ou sinalizou nesta reunião:\n${jaDito || "(nada ainda)"}\n\n` +
    `Início da reunião: ${reuniao.inicio ? horaBrasilia(reuniao.inicio, true) : "?"}.\n\n` +
    (encerramento ? `A reunião parece estar terminando. Confira a pauta do dossiê e o que foi combinado: se ficou item sem tratar, encaminhamento sem responsável ou sem prazo, levante a mão agora.\n\n` : "") +
    `AVALIAÇÃO: ninguém chamou você. Você tem algo que realmente acrescenta à conversa agora (correção com evidência, conflito, direção errada, terceira opção, memória de reunião anterior, lacuna, técnica ou recurso, pauta)? Registre pela ferramenta "contribuir" (na dúvida, "nada").`;
  let r;
  try {
    r = await rodarDante(env, sistema, texto, "contribuir");
  } catch (e) {
    return null;
  }
  const c = r.entrada || { modo: "nada" };
  let modo = ["chat", "mao", "pergunta"].includes(c.modo) ? c.modo : "nada";
  if (modo === "pergunta") {
    const feitasPerg = await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_intervencoes WHERE reuniao_id = ? AND pergunta LIKE 'Pergunta do Dante:%'").bind(reuniaoId).first();
    const limitePerg = /\[PERGUNTAS LIVRES\]/.test(reuniao.dossie || "") ? 15 : 2; // reunião de passagem de tarefas: perguntas liberadas
    if ((feitasPerg?.n || 0) >= limitePerg) modo = "nada";
  }
  const chat = limparTexto(c.chat || "");
  const voz = limparTexto(c.voz || "");
  const tema = limparTexto(c.tema || "").slice(0, 120);
  const privado = limparTexto(c.privado || "");
  const quando = agora();
  if (modo === "chat" && chat) {
    await env.DB.prepare(
      "INSERT INTO dante_intervencoes (reuniao_id, pergunta, chat, privado, status, criada_em, modelo, tokens_entrada, tokens_saida) VALUES (?, ?, ?, ?, 'nota_no_chat', ?, ?, ?, ?)"
    )
      .bind(reuniaoId, "Iniciativa própria: nota no chat", chat, privado || null, quando, r.modelo, r.tokensEntrada, r.tokensSaida)
      .run();
    await env.DB.prepare("UPDATE dante_reunioes SET contribuiu_em = ? WHERE id = ?").bind(agoraMs, reuniaoId).run();
    if (reuniao.bot_id) await enviarNoChat(env, reuniao.bot_id, "everyone", chat).catch(() => {});
  } else if ((modo === "mao" || modo === "pergunta") && voz) {
    const temaFinal = tema || "um ponto da conversa";
    const ePergunta = modo === "pergunta";
    await env.DB.prepare("UPDATE dante_reunioes SET mao_tema = ?, mao_contribuicao = ?, mao_em = ?, mao_tipo = ? WHERE id = ?").bind(temaFinal, voz, agoraMs, ePergunta ? "pergunta" : "contribuicao", reuniaoId).run();
    await env.DB.prepare(
      "INSERT INTO dante_intervencoes (reuniao_id, pergunta, voz, chat, privado, status, criada_em, modelo, tokens_entrada, tokens_saida) VALUES (?, ?, ?, ?, ?, 'mao_levantada', ?, ?, ?, ?)"
    )
      .bind(reuniaoId, `${ePergunta ? "Pergunta do Dante" : "Mão levantada"}: ${temaFinal}`, voz, chat || null, privado || null, quando, r.modelo, r.tokensEntrada, r.tokensSaida)
      .run();
    if (reuniao.bot_id) {
      const aviso = ePergunta
        ? `✋ Tenho uma pergunta sobre ${temaFinal}. Quando houver espaço, é só dizer: "Dante, pode perguntar".`
        : `✋ Tenho uma contribuição sobre ${temaFinal}. Quando for oportuno, é só dizer: "Dante, pode falar".`;
      await enviarNoChat(env, reuniao.bot_id, "everyone", aviso).catch(() => {});
    }
  } else {
    await env.DB.prepare(
      "INSERT INTO dante_intervencoes (reuniao_id, pergunta, privado, status, criada_em, modelo, tokens_entrada, tokens_saida) VALUES (?, ?, ?, 'avaliou', ?, ?, ?, ?)"
    )
      .bind(reuniaoId, "Iniciativa própria: nada a acrescentar", privado || null, quando, r.modelo, r.tokensEntrada, r.tokensSaida)
      .run();
  }
  if (privado && reuniao.bot_id && reuniao.gino_participante) await enviarNoChat(env, reuniao.bot_id, reuniao.gino_participante, privado).catch(() => {});
  return { modo, tema, chat, voz, privado };
}

async function baixarMao(env, reuniaoId, status) {
  await env.DB.prepare("UPDATE dante_reunioes SET mao_tema = NULL, mao_contribuicao = NULL, mao_em = NULL, mao_tipo = NULL WHERE id = ?").bind(reuniaoId).run();
  await env.DB.prepare("UPDATE dante_intervencoes SET status = ? WHERE reuniao_id = ? AND status = 'mao_levantada'").bind(status, reuniaoId).run();
}

// Chamaram o Dante: espera a pessoa terminar a frase, pensa e publica a resposta.
// Depois que o Dante fala, a conversa com ele fica aberta: quem responde não precisa dizer "Dante" de novo.
// Fecha quando ele decide não responder (o assunto acabou ou as pessoas falam entre si) ou após 75 s sem ele falar.
const CONVERSA_ABERTA_MS = 75000;
async function conversaAberta(env, reuniaoId) {
  const u = await env.DB.prepare("SELECT status, falada_em, criada_em FROM dante_intervencoes WHERE reuniao_id = ? ORDER BY id DESC LIMIT 1").bind(reuniaoId).first();
  if (!u || u.status !== "falada") return false;
  return Date.now() - Date.parse(u.falada_em || u.criada_em) < CONVERSA_ABERTA_MS;
}

// A reunião é só o Gino e o Dante? (os eventos de entrada e saída dizem quem está na sala)
export function aSosComGino(reuniao, participante, cfg) {
  if (!reuniao?.presentes || participante?.id == null) return false;
  let presentes = {};
  try { presentes = JSON.parse(reuniao.presentes) || {}; } catch { return false; }
  const robo = String(cfg.nome_robo || "").trim();
  const humanos = Object.entries(presentes).filter(([, nome]) => String(nome || "").trim() !== robo && !/notetaker|read\.ai|fireflies|otter|recall/i.test(String(nome || "")));
  if (humanos.length !== 1 || humanos[0][0] !== String(participante.id)) return false;
  return new RegExp(`\\b${cfg.gino_nome}\\b`, "i").test(participante.name || humanos[0][1] || "");
}

async function atenderChamado(env, reuniaoId, falaId, opcoes = {}) {
  await new Promise((r) => setTimeout(r, ESPERA_CONTINUACAO_MS));
  if (opcoes.aSos) {
    // A frase chega em pedaços: só o último pedaço responde, juntando os anteriores.
    const ocupado = await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_intervencoes WHERE reuniao_id = ? AND status IN ('pensando', 'pronta')").bind(reuniaoId).first();
    if (ocupado?.n) return;
    const f0 = await env.DB.prepare("SELECT autor_id, origem FROM dante_falas WHERE id = ?").bind(falaId).first();
    const mais = await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_falas WHERE reuniao_id = ? AND id > ? AND autor_id IS ? AND origem = ?").bind(reuniaoId, falaId, f0?.autor_id, f0?.origem).first();
    if (mais?.n) return;
  }
  if (opcoes.continuacao) {
    // Só uma resposta por vez: se outra fala já disparou a continuação, esta entra no contexto dela.
    const ocupado = await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_intervencoes WHERE reuniao_id = ? AND status IN ('pensando', 'pronta')").bind(reuniaoId).first();
    if (ocupado?.n) return;
    if (!(await conversaAberta(env, reuniaoId))) return;
  }
  const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(reuniaoId).first();
  if (!reuniao) return;
  const fala = await env.DB.prepare("SELECT * FROM dante_falas WHERE id = ?").bind(falaId).first();
  // Junta o que a mesma pessoa disse logo depois (a pergunta costuma vir em mais de um trecho).
  const { results: depois } = await env.DB.prepare(
    "SELECT * FROM dante_falas WHERE reuniao_id = ? AND id > ? AND autor_id IS ? AND origem = ? ORDER BY id LIMIT 3"
  )
    .bind(reuniaoId, falaId, fala.autor_id, fala.origem)
    .all();
  let pergunta = [fala.texto, ...(depois || []).map((d) => d.texto)].join(" ");
  if (opcoes.aSos) {
    const ult = await env.DB.prepare("SELECT COALESCE(MAX(fala_id), 0) AS f FROM dante_intervencoes WHERE reuniao_id = ?").bind(reuniaoId).first();
    const { results: antes } = await env.DB.prepare(
      "SELECT texto FROM (SELECT id, texto FROM dante_falas WHERE reuniao_id = ? AND id > ? AND id < ? AND autor_id IS ? AND origem = ? ORDER BY id DESC LIMIT 6) ORDER BY id"
    ).bind(reuniaoId, ult?.f || 0, falaId, fala.autor_id, fala.origem).all();
    pergunta = [...(antes || []).map((d) => d.texto), pergunta].join(" ");
  }
  // "Dante, abaixe a mão": baixa na hora, sem gastar uma chamada ao modelo.
  const semAcentoP = pergunta.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (maoAtiva(reuniao) && /\b(abaix|baix)\w*\s+(a\s+)?(sua\s+)?mao\b/.test(semAcentoP) && pergunta.length < 120) {
    await baixarMao(env, reuniaoId, "mao_baixada");
    await env.DB.prepare("UPDATE dante_reunioes SET contribuiu_em = ? WHERE id = ?").bind(Date.now(), reuniaoId).run();
    await env.DB.prepare("INSERT INTO dante_intervencoes (reuniao_id, fala_id, pergunta, status, criada_em) VALUES (?, ?, ?, 'mao_baixada', ?)").bind(reuniaoId, falaId, pergunta, agora()).run();
    return;
  }
  const { results: recentes } = await env.DB.prepare(
    "SELECT * FROM (SELECT * FROM dante_falas WHERE reuniao_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id"
  )
    .bind(reuniaoId, JANELA_FALAS)
    .all();
  const ins = await env.DB.prepare("INSERT INTO dante_intervencoes (reuniao_id, fala_id, pergunta, status, criada_em) VALUES (?, ?, ?, 'pensando', ?)")
    .bind(reuniaoId, falaId, pergunta, agora())
    .run();
  const intId = ins.meta?.last_row_id;
  try {
    // "Não precisa responder por voz", "responde no chat", "só anota": resposta curta, só no chat.
    const soChat = fala.origem !== "chat" && pedeSoChat(pergunta);
    const r = await pensarDante(env, reuniao, { ...fala, texto: pergunta, soChat, continuacao: !!opcoes.continuacao, aSos: !!opcoes.aSos }, recentes || []);
    // Responde pelo mesmo canal em que foi chamado: chat com chat, voz com voz.
    if (fala.origem === "chat" || soChat) {
      if (!r.chat && r.voz) r.chat = r.voz;
      r.voz = "";
    } else if (r.chat && !/https?:\/\/|\.(pdf|docx?|xlsx?|pptx?|csv|md)\b/i.test(r.chat)) {
      if (!r.voz) r.voz = r.chat;
      r.chat = ""; // no chat, só quando a resposta em voz precisa de um link ou de um arquivo
    }
    if (maoAtiva(reuniao) && r.usouAMao) await baixarMao(env, reuniaoId, r.voz ? "mao_atendida" : "mao_baixada");
    await env.DB.prepare("UPDATE dante_reunioes SET contribuiu_em = ? WHERE id = ?").bind(Date.now(), reuniaoId).run();
    await env.DB.prepare(
      "UPDATE dante_intervencoes SET voz = ?, chat = ?, privado = ?, status = ?, modelo = ?, tokens_entrada = ?, tokens_saida = ? WHERE id = ? AND status = 'pensando'"
    )
      .bind(r.voz || null, r.chat || null, r.privado || null, r.voz ? "pronta" : "sem_voz", r.modelo, r.tokensEntrada, r.tokensSaida, intId)
      .run();
    if (reuniao.bot_id) {
      if (r.chat) await enviarNoChat(env, reuniao.bot_id, "everyone", r.chat).catch(() => {});
      if (r.privado) {
        if (reuniao.gino_participante) await enviarNoChat(env, reuniao.bot_id, reuniao.gino_participante, r.privado).catch(() => {});
        // Sem o identificador do Gino na reunião, o recado fica no painel.
      }
    }
    if (r.aprendizado && !(await aprendizadoRepetido(env, r.aprendizado))) {
      await env.DB.prepare("INSERT INTO dante_aprendizados (reuniao_id, texto, origem, status, criado_em) VALUES (?, ?, ?, 'proposto', ?)")
        .bind(reuniaoId, r.aprendizado, `Reunião "${reuniao.titulo}": ${pergunta.slice(0, 200)}`, agora())
        .run();
    }
  } catch (e) {
    await env.DB.prepare("UPDATE dante_intervencoes SET status = 'erro', erro = ? WHERE id = ?").bind(String(e.message || e).slice(0, 500), intId).run();
  }
}

export function pedeSoChat(texto) {
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ");
  return /\b(nao (precisa|precisas|tem que|e preciso)( me)? (responder|falar|dizer)|nao (me )?respond\w*|nao fal\w* nada|sem (me )?responder|(responde|responda|escreve|escreva|manda|mande|coloca|coloque)\w* (so )?(pelo|no) chat|so (no|pelo) chat|nao precisa (de )?resposta|so (anota|anote|registra|registre))\b/.test(t);
}

// "Mentor, pare" / "Dante, chega" / "pode parar, Dante": pedido para calar na hora.
export function pedeParar(texto, nomeRe) {
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const verbo = "(?:pare|parar|chega|silencio|cala(?: a boca)?|para(?=[\\s,!.]*(?:$|de falar|por favor|obrigad)))";
  return new RegExp(`\\b${nomeRe}\\b[\\s,!.]*(?:(?:pode|por favor|ja pode)[\\s,]+)?${verbo}`).test(t) ||
    new RegExp(`\\b(?:pare|chega|para|pode parar)[\\s,!.]+${nomeRe}\\b[\\s,!.]*$`).test(t);
}

async function pararDante(env, reuniao) {
  const max = (await env.DB.prepare("SELECT MAX(id) AS m FROM dante_intervencoes WHERE reuniao_id = ?").bind(reuniao.id).first())?.m || 0;
  await env.DB.prepare("UPDATE dante_reunioes SET parar_ate = ? WHERE id = ?").bind(max, reuniao.id).run();
  await env.DB.prepare("UPDATE dante_intervencoes SET status = 'cancelada' WHERE reuniao_id = ? AND status IN ('pensando', 'pronta')").bind(reuniao.id).run();
  if (maoAtiva(reuniao)) await baixarMao(env, reuniao.id, "mao_baixada");
}

export function chamouDante(texto, nome = "Dante") {
  const base = String(nome || "Dante").replace(/\s*\(.*\)\s*/g, "").trim() || "Dante";
  const t = String(texto || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const n = base.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (n === "dante") {
    const tt = t.replace(/\s+/g, " ").trim();
    const nomes = "(dante|danti|dantes|dant|dantchi|dandi|dantee)";
    // Falar DO Dante ("leve o Dante", "você e o Dante", "pro Dante") não é chamá-lo: só vale o vocativo.
    const ocorrencias = [...tt.matchAll(new RegExp(`\\b${nomes}\\b`, "g"))];
    if (ocorrencias.length) {
      const terceira = /\b(o|do|ao|pro|pelo|no|com|que|e|para|pra|seu|nosso|um|esse|este)\s*$/;
      if (ocorrencias.some((m) => !terceira.test(tt.slice(0, m.index).trim()))) return true;
      return false;
    }
    // A transcrição às vezes ouve "Dani" ou "Danny": vale quando vem depois de um cumprimento ou abre a frase.
    return /(^|\b(ei|oi|ola|hey|e ai|eai|alo)\b[\s,!.]*)(dani|danny|dany|danni)\b/.test(t.replace(/\s+/g, " ").trim());
  }
  return new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t);
}

// ---------------------------------------------------------------------------
// Dados em tempo real da Recall (transcrição e chat)
// ---------------------------------------------------------------------------

export async function webhookDante(request, env, ctx, url) {
  const id = Number(url.searchParams.get("r"));
  const token = url.searchParams.get("t") || "";
  const reuniao = id ? await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(id).first() : null;
  if (!reuniao || !token || token !== reuniao.token) return erro("não autorizado", 401);
  const ev = await request.json().catch(() => null);
  const tipo = ev?.event || "";
  const dados = ev?.data?.data || {};
  const participante = dados.participant || {};
  const cfg = await lerConfig(env);
  if ((participante.name || "").trim() === cfg.nome_robo.trim()) return json({ ok: true }); // a própria voz do Dante

  // Quem está na sala: serve para saber se a reunião é só o Gino e o Dante.
  if (tipo === "participant_events.join" || tipo === "participant_events.leave") {
    if (participante.id == null) return json({ ok: true });
    let presentes = {};
    try { presentes = JSON.parse(reuniao.presentes || "{}") || {}; } catch { presentes = {}; }
    if (tipo === "participant_events.join") presentes[String(participante.id)] = participante.name || "";
    else delete presentes[String(participante.id)];
    await env.DB.prepare("UPDATE dante_reunioes SET presentes = ? WHERE id = ?").bind(JSON.stringify(presentes), reuniao.id).run();
    return json({ ok: true });
  }

  let texto = "";
  let origem = "voz";
  let destino = null;
  if (tipo === "transcript.data") {
    texto = (dados.words || []).map((w) => w.text).join(" ").replace(/\s+([,.!?;:])/g, "$1").trim();
  } else if (tipo === "participant_events.chat_message") {
    texto = String(dados.data?.text || "").trim();
    origem = "chat";
    destino = dados.data?.to != null ? String(dados.data.to) : null;
  } else {
    return json({ ok: true });
  }
  if (!texto) return json({ ok: true });

  if (reuniao.status !== "ao_vivo" && !["encerrada", "erro", "cancelada"].includes(reuniao.status)) {
    await env.DB.prepare("UPDATE dante_reunioes SET status = 'ao_vivo', inicio = COALESCE(inicio, ?) WHERE id = ?").bind(agora(), reuniao.id).run();
  }
  // Guarda quem é o Gino na reunião, para os recados privados.
  if (!reuniao.gino_participante && participante.id != null && new RegExp(`\\b${cfg.gino_nome}\\b`, "i").test(participante.name || "")) {
    await env.DB.prepare("UPDATE dante_reunioes SET gino_participante = ? WHERE id = ?").bind(String(participante.id), reuniao.id).run();
  }

  // Quem fala está na sala, mesmo que o aviso de entrada tenha se perdido.
  if (reuniao.presentes && participante.id != null) {
    let presentes = {};
    try { presentes = JSON.parse(reuniao.presentes) || {}; } catch { presentes = {}; }
    if (!(String(participante.id) in presentes)) {
      presentes[String(participante.id)] = participante.name || "";
      reuniao.presentes = JSON.stringify(presentes);
      await env.DB.prepare("UPDATE dante_reunioes SET presentes = ? WHERE id = ?").bind(reuniao.presentes, reuniao.id).run();
    }
  }

  const momento = ev?.data?.data?.words?.[0]?.start_timestamp?.absolute || dados.timestamp?.absolute || agora();
  const chave = await sha256Hex(`${reuniao.id}|${origem}|${participante.id}|${momento}|${texto}`);
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO dante_falas (reuniao_id, origem, autor, autor_id, autor_anfitriao, destino, texto, recebida_em, chave) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(reuniao.id, origem, participante.name || null, participante.id != null ? String(participante.id) : null, participante.is_host ? 1 : 0, destino, texto, agora(), chave)
    .run();
  const falaId = ins.meta?.last_row_id;
  const nova = !!ins.meta?.changes;
  const privadaAoDante = origem === "chat" && destino && !/everyone|todos/i.test(destino);
  const nomeDante = (String(cfg.nome_robo || "Dante").replace(/\s*\(.*\)\s*/g, "").trim() || "Dante").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (nova && falaId && origem === "voz" && pedeParar(texto, nomeDante)) {
    ctx.waitUntil(pararDante(env, reuniao).catch(() => {}));
    return json({ ok: true });
  }
  if (nova && falaId && (chamouDante(texto, cfg.nome_robo) || privadaAoDante)) {
    ctx.waitUntil(atenderChamado(env, reuniao.id, falaId));
  } else if (nova && falaId && aSosComGino(reuniao, participante, cfg)) {
    // Reunião só com o Gino: tudo o que ele diz é com o Dante, sem precisar chamar pelo nome.
    ctx.waitUntil(atenderChamado(env, reuniao.id, falaId, { aSos: true }));
  } else if (nova && falaId && origem === "voz" && (await conversaAberta(env, reuniao.id))) {
    // O Dante acabou de falar: a próxima fala pode ser a resposta a ele, mesmo sem dizer "Dante".
    ctx.waitUntil(atenderChamado(env, reuniao.id, falaId, { continuacao: true }));
  } else if (nova && falaId && cfg.proativo !== "nao" && (origem === "voz" || /https?:\/\//.test(texto))) {
    const encerramento = RE_ENCERRAMENTO.test(texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "")) || RE_ENCERRAMENTO.test(texto);
    ctx.waitUntil(avaliarContribuicao(env, reuniao.id, { encerramento }).catch(() => {}));
  }
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Voz (ElevenLabs) para a página do avatar
// ---------------------------------------------------------------------------

async function vozMp3(env, texto, vozId) {
  if (!env.ELEVENLABS_API_KEY) throw new Error("A chave da ElevenLabs ainda não foi cadastrada.");
  if (!vozId) throw new Error("A voz do Dante ainda não foi escolhida no painel.");
  return fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(vozId)}/stream?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": env.ELEVENLABS_API_KEY, "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({ text: texto, model_id: "eleven_flash_v2_5", language_code: "pt", voice_settings: { stability: 0.5, similarity_boost: 0.75 } }),
  });
}

const SILENCIO_ANTES_DE_FALAR_MS = 3500;

async function apiAgente(request, env, ctx, url) {
  // /api/dante-agente/{id}/{acao}?t=token
  const partes = url.pathname.split("/").filter(Boolean); // api, dante-agente, id, acao, extra
  const id = Number(partes[2]);
  const acao = partes[3];
  const reuniao = id ? await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(id).first() : null;
  if (!reuniao || url.searchParams.get("t") !== reuniao.token) return erro("não autorizado", 401);

  if (acao === "proxima") {
    const depois = Number(url.searchParams.get("depois") || 0);
    const it = await env.DB.prepare(
      "SELECT id, voz FROM dante_intervencoes WHERE reuniao_id = ? AND status = 'pronta' AND id > ? ORDER BY id LIMIT 1"
    )
      .bind(id, depois)
      .first();
    const pensando = await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_intervencoes WHERE reuniao_id = ? AND status = 'pensando'").bind(id).first();
    if (reuniao.mao_em && !maoAtiva(reuniao)) await baixarMao(env, id, "mao_expirada");
    // Nunca interrompe: só fala depois de alguns segundos sem ninguém falar.
    let aguardando = false;
    if (it) {
      const ultima = await env.DB.prepare(
        "SELECT recebida_em FROM dante_falas WHERE reuniao_id = ? AND origem = 'voz' AND (autor IS NULL OR autor NOT LIKE 'Dante%') ORDER BY id DESC LIMIT 1"
      ).bind(id).first();
      const desde = ultima ? Date.now() - Date.parse(ultima.recebida_em) : Infinity;
      if (desde < Number(env.DANTE_SILENCIO_MS ?? SILENCIO_ANTES_DE_FALAR_MS)) aguardando = true;
    }
    return json({ ok: true, intervencao: aguardando ? null : it || null, aguardando_silencio: aguardando, pensando: !!pensando?.n, mao: maoAtiva(reuniao) ? { tema: reuniao.mao_tema, tipo: reuniao.mao_tipo || "contribuicao" } : null, parar_ate: reuniao.parar_ate || 0 });
  }
  if (acao === "audio") {
    const intId = Number(partes[4]);
    const it = await env.DB.prepare("SELECT voz FROM dante_intervencoes WHERE id = ? AND reuniao_id = ?").bind(intId, id).first();
    if (!it?.voz) return erro("sem fala", 404);
    const cfg = await lerConfig(env);
    const r = await vozMp3(env, it.voz, cfg.voz_id);
    if (!r.ok) return erro(`voz ${r.status}`, 502);
    return new Response(r.body, { headers: { "content-type": "audio/mpeg", "cache-control": "no-store" } });
  }
  if (acao === "falou" && request.method === "POST") {
    const intId = Number(partes[4]);
    await env.DB.prepare("UPDATE dante_intervencoes SET status = 'falada', falada_em = ? WHERE id = ? AND reuniao_id = ?").bind(agora(), intId, id).run();
    return json({ ok: true });
  }
  return erro("rota desconhecida", 404);
}

// ---------------------------------------------------------------------------
// Ata e aprendizados depois da reunião
// ---------------------------------------------------------------------------

export async function gerarAta(env, reuniaoId) {
  const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(reuniaoId).first();
  if (!reuniao) return null;
  const { results: falas } = await env.DB.prepare("SELECT * FROM dante_falas WHERE reuniao_id = ? ORDER BY id").bind(reuniaoId).all();
  if (!falas?.length) return null;
  const transcricao = falas.map(linhaFala).join("\n").slice(-350000);
  const cfg = await lerConfig(env);
  const { results: interv } = await env.DB.prepare("SELECT pergunta, voz, chat, status FROM dante_intervencoes WHERE reuniao_id = ? AND status != 'avaliou' ORDER BY id").bind(reuniaoId).all();
  const { results: jaTemR } = await env.DB.prepare("SELECT texto FROM dante_aprendizados WHERE status != 'recusado' AND (reuniao_id IS NULL OR reuniao_id != ? OR status = 'aprovado') ORDER BY id DESC LIMIT 200").bind(reuniaoId).all();
  const jaTem = (jaTemR || []).map((r) => r.texto);
  const dados = await chamarClaude(env, {
    model: MODELO_ATA,
    max_tokens: 8000,
    system:
      `Você é o ${cfg.nome_robo}, colaborador de operações e conselheiro da empresa Gino Terentim. Escreva a ata da reunião a partir da transcrição automática (que pode ter erros de reconhecimento: corrija nomes e termos pelo contexto e pela base). ` +
      `Português do Brasil, registro executivo, sem travessão.\n` +
      `- "resumo": uma frase com o assunto e o principal resultado.\n` +
      `- "decisoes": o que foi decidido, uma frase por decisão. Só o que foi de fato decidido.\n` +
      `- "encaminhamentos": cada ação combinada, com responsável e prazo quando ditos (prazo em texto, como "sexta, 19/12", e "prazo_data" em AAAA-MM-DD quando houver data, contando a partir da data da reunião).\n` +
      `- "agendamentos": só compromissos de agenda combinados com data e hora (próxima reunião, apresentação, entrega com horário). Use "inicio" em ISO 8601 com fuso -03:00. Sem hora definida, vai para encaminhamentos.\n` +
      `- "aprendizados": fatos estáveis sobre a empresa, as pessoas, os clientes e a forma de trabalhar do Gino que apareceram e ajudarão nas próximas reuniões. Só o que foi dito. Se você fez perguntas na reunião ("Pergunta do Dante"), registre as respostas que recebeu como aprendizados.\n` +
      `- "sugestoes": o que faltou a você nesta reunião para ser um conselheiro melhor (um dado ou um sistema que você não acessa, uma informação que não estava na base, uma capacidade nova). Uma sugestão concreta por item, com o motivo, ligado ao que aconteceu. Pode ficar vazio.\n\n` +
      `BASE DA EMPRESA\n${cfg.base || "(vazia)"}`,
    messages: [
      {
        role: "user",
        content:
          `Reunião: ${reuniao.titulo}\nData: ${horaBrasilia(reuniao.inicio || reuniao.criada_em, true)}\n\n` +
          `Dossiê: ${reuniao.dossie || "(sem dossiê)"}\n\n` +
          `O que você disse ou sinalizou na reunião:\n${(interv || []).map((i) => `- ${[i.pergunta, i.voz, i.chat].filter(Boolean).join(" | ")}`).join("\n") || "(nada)"}\n\n` +
          `Aprendizados que você já tem (aprovados ou aguardando o Gino). NÃO repita nenhum deles, nem com outras palavras; só registre fatos novos:\n${jaTem.map((t) => `- ${t}`).join("\n") || "(nenhum)"}\n\n` +
          `Transcrição:\n${transcricao}\n\nResponda pela ferramenta "ata".`,
      },
    ],
    tools: [
      {
        name: "ata",
        description: "Ata estruturada da reunião.",
        input_schema: {
          type: "object",
          properties: {
            ata: { type: "string", description: "Markdown: participantes, resumo, pontos discutidos, decisões, pendências e próximos passos." },
            resumo: { type: "string" },
            decisoes: { type: "array", items: { type: "string" } },
            encaminhamentos: { type: "array", items: { type: "object", properties: { acao: { type: "string" }, responsavel: { type: "string" }, prazo: { type: "string" }, prazo_data: { type: "string" } }, required: ["acao"] } },
            agendamentos: {
              type: "array",
              items: { type: "object", properties: { titulo: { type: "string" }, inicio: { type: "string" }, duracao_min: { type: "integer" }, participantes: { type: "string" }, motivo: { type: "string" } }, required: ["titulo", "inicio"] },
            },
            aprendizados: { type: "array", items: { type: "string" } },
            sugestoes: { type: "array", items: { type: "object", properties: { texto: { type: "string" }, motivo: { type: "string" } }, required: ["texto"] } },
          },
          required: ["ata", "resumo"],
        },
      },
    ],
    tool_choice: { type: "tool", name: "ata" },
  });
  const saida = (dados.content || []).find((b) => b.type === "tool_use" && b.name === "ata")?.input;
  if (!saida?.ata) return null;
  const ata = limparTexto(saida.ata);
  const agendamentos = await prepararAgendamentos(env, reuniao, saida.agendamentos || []);
  const estruturada = {
    resumo: limparTexto(saida.resumo || ""),
    decisoes: (saida.decisoes || []).map(limparTexto).filter(Boolean),
    encaminhamentos: (saida.encaminhamentos || []).map((e) => ({ acao: limparTexto(e.acao || ""), responsavel: limparTexto(e.responsavel || ""), prazo: limparTexto(e.prazo || ""), prazo_data: /^\d{4}-\d{2}-\d{2}$/.test(e.prazo_data || "") ? e.prazo_data : "" })).filter((e) => e.acao),
    agendamentos,
  };
  await env.DB.prepare("UPDATE dante_reunioes SET ata = ?, ata_em = ?, ata_json = ? WHERE id = ?").bind(ata, agora(), JSON.stringify(estruturada), reuniaoId).run();
  await indexarAta(env, reuniaoId).catch(() => {});
  // Uma ata refeita não duplica aprendizados e sugestões ainda pendentes da mesma reunião.
  await env.DB.prepare("DELETE FROM dante_aprendizados WHERE reuniao_id = ? AND status = 'proposto'").bind(reuniaoId).run();
  await env.DB.prepare("DELETE FROM dante_sugestoes WHERE reuniao_id = ? AND status = 'proposta'").bind(reuniaoId).run();
  const novos = [];
  for (const a0 of (saida.aprendizados || []).slice(0, 12)) {
    const a = limparTexto(a0);
    if (!a || (await aprendizadoRepetido(env, a, novos))) continue;
    novos.push(a);
    await env.DB.prepare("INSERT INTO dante_aprendizados (reuniao_id, texto, origem, status, criado_em) VALUES (?, ?, ?, 'proposto', ?)")
      .bind(reuniaoId, limparTexto(a), `Ata de "${reuniao.titulo}"`, agora())
      .run();
  }
  for (const sg of (saida.sugestoes || []).slice(0, 6)) {
    if (!sg?.texto) continue;
    await env.DB.prepare("INSERT INTO dante_sugestoes (reuniao_id, texto, motivo, status, criada_em) VALUES (?, ?, ?, 'proposta', ?)")
      .bind(reuniaoId, limparTexto(sg.texto), limparTexto(sg.motivo || ""), agora())
      .run();
  }
  const arquivo = await publicarReuniaoNoDropbox(env, reuniaoId).catch(() => null);
  if (arquivo) {
    estruturada.arquivo = arquivo;
    await env.DB.prepare("UPDATE dante_reunioes SET ata_json = ? WHERE id = ?").bind(JSON.stringify(estruturada), reuniaoId).run();
  }
  await avisarAta(env, reuniaoId).catch(() => {});
  return ata;
}

// Entrega da ata ao Gino: o e-mail fica pronto em DANTE/Reunioes/Para enviar; uma tarefa agendada
// do Claude envia para o Gino pelo Gmail e move o arquivo para DANTE/Reunioes/Enviadas.
async function avisarAta(env, reuniaoId, origem = "https://zoom-mentor-ao-vivo.gino-bd3.workers.dev") {
  const r = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(reuniaoId).first();
  if (!r?.ata) return null;
  let d = {};
  try { d = JSON.parse(r.ata_json || "{}"); } catch {}
  const { results: sug } = await env.DB.prepare("SELECT texto, motivo FROM dante_sugestoes WHERE reuniao_id = ? AND status = 'proposta'").bind(reuniaoId).all();
  const data = horaBrasilia(r.inicio || r.criada_em, true);
  const L = [`Assunto: Ata · ${r.titulo} · ${data}`, "", "Gino,", "", `segue a ata da reunião "${r.titulo}" (${data}).`, ""];
  if (d.resumo) L.push(`**Em uma frase:** ${d.resumo}`, "");
  if (d.decisoes?.length) L.push("## Decisões", "", ...d.decisoes.map((x) => `- ${x}`), "");
  if (d.encaminhamentos?.length) L.push("## Encaminhamentos", "", ...d.encaminhamentos.map((e) => `- ${e.acao}${e.responsavel ? ` · ${e.responsavel}` : ""}${e.prazo ? ` · ${e.prazo}` : ""}`), "");
  if (d.agendamentos?.length) {
    L.push("## Posso agendar?", "", "Estes compromissos foram combinados na reunião. Um clique abre o evento pronto na sua agenda:", "");
    for (const a of d.agendamentos) L.push(`- **${a.titulo}**, ${horaBrasilia(a.inicio, true)} (${a.duracao_min || 60} min)${a.participantes ? `, com ${a.participantes}` : ""}.${a.conflitos?.length ? ` Atenção: choca com ${a.conflitos.join("; ")}.` : ""} [Adicionar à agenda](${a.link})`);
    L.push("");
  }
  L.push("## Ata completa", "", r.ata, "");
  if (sug?.length) L.push("## O que me faltou nesta reunião", "", "Sugestões para eu evoluir. Aprove ou recuse no painel, na aba Evolução.", "", ...sug.map((x) => `- ${x.texto}${x.motivo ? ` (${x.motivo})` : ""}`), "");
  L.push(`Transcrição completa e busca: ${origem}/dante/#/r/${r.id}`, d.arquivo ? `Arquivo no Dropbox: ${d.arquivo}` : "", "", "Dante");
  const nome = `${(r.inicio || r.criada_em).slice(0, 10)}_Reuniao-${r.id}.md`;
  return gravarNoDropbox(env, `/Gino Terentim/DANTE/Reunioes/Para enviar/${nome}`, L.filter((x) => x !== null).join("\n"), "overwrite");
}

// Lista de evolução aprovada, para o Gino e os outros Dantes.
export async function gravarSugestoesNoDropbox(env) {
  const { results } = await env.DB.prepare(
    "SELECT s.*, r.titulo FROM dante_sugestoes s LEFT JOIN dante_reunioes r ON r.id = s.reuniao_id WHERE s.status IN ('aprovada','feita') ORDER BY s.id DESC"
  ).all();
  const linhas = ["# Evolução do Dante nas reuniões", "", "Sugestões que o próprio Dante fez depois das reuniões e que o Gino aprovou. Status: aprovada (a fazer) ou feita.", "", "| Sugestão | Motivo | Origem | Status |", "|---|---|---|---|"];
  for (const x of results || []) linhas.push(`| ${x.texto} | ${x.motivo || ""} | ${x.titulo ? `#${x.reuniao_id} ${x.titulo}` : "painel"} | ${x.status} |`);
  return gravarNoDropbox(env, "/Gino Terentim/DANTE/Reunioes/_Evolucao_do_Dante.md", linhas.join("\n") + "\n", "overwrite").catch(() => false);
}

// ---------------------------------------------------------------------------
// Rotinas (a cada 5 minutos, pelo cron do Worker): briefing antes das reuniões e cobrança dos encaminhamentos.
// Os e-mails ficam em DANTE/Reunioes/Para enviar; a tarefa agendada do Claude envia de hora em hora (aos :17).
// ---------------------------------------------------------------------------
const dataBrasilia = (ms = Date.now()) => new Date(ms - 3 * 3600000).toISOString().slice(0, 10);
async function marcaConfig(env, chave) {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO dante_config (chave, valor) VALUES (?, ?)").bind(chave, agora()).run();
  return !!r.meta?.changes;
}
function prazoDoEncaminhamento(e, dataReuniao) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(e.prazo_data || "")) return e.prazo_data;
  const m = String(e.prazo || "").match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (!m) return null;
  let ano = m[3] ? Number(m[3].length === 2 ? "20" + m[3] : m[3]) : Number(dataReuniao.slice(0, 4));
  let d = `${ano}-${String(m[2]).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`;
  if (!m[3] && d < dataReuniao) d = `${ano + 1}${d.slice(4)}`;
  return d;
}

export async function rotinasDante(env, origem = "https://zoom-mentor-ao-vivo.gino-bd3.workers.dev") {
  await retomarTriagens(env).catch(() => {});
  await cobrarEncaminhamentos(env, origem).catch(() => {});
  await prepararBriefings(env, origem).catch(() => {});
  await atenderConvites(env, origem).catch(() => {});
}

// Convocar o Dante por e-mail: quem convida o endereço do Dante para uma reunião faz o convite cair na agenda dele.
// A cada 5 minutos, o Dante lê essa agenda (endereço secreto iCal) e se agenda para entrar 1 minuto antes de cada
// reunião com link do Zoom, do Meet ou do Teams. Cada convite é atendido uma vez só.
async function atenderConvites(env, origem) {
  const cfg = await lerConfig(env);
  if (!cfg.convites_ics) return;
  const r = await fetch(cfg.convites_ics.replace(/^webcal:/i, "https:"), { headers: { accept: "text/calendar" } });
  if (!r.ok) return;
  const agoraMs = Date.now();
  const eventos = lerAgenda(await r.text(), { de: new Date(agoraMs - 30 * 60000), ate: new Date(agoraMs + 7 * 86400000) })
    .filter((e) => e.link && plataformaDoLink(e.link) && Date.parse(e.fim || e.inicio) > agoraMs);
  for (const e of eventos.slice(0, 20)) {
    const chave = `${e.uid}|${e.inicio}`;
    const ja = await env.DB.prepare("SELECT id FROM dante_reunioes WHERE agenda_chave = ?").bind(chave).first();
    if (ja) continue;
    await levarCompromisso(env, origem, { ...e, uid: e.uid }, "convite").catch(() => {});
  }
}

async function levarCompromisso(env, origem, b, via = "agenda") {
  const link = String(b.link || "").trim();
  const chave = `${b.uid}|${b.inicio}`;
  const inicio = Date.parse(b.inicio);
  const entrarMs = inicio - 60000; // um minuto antes do horário
  const entrarEm = entrarMs > Date.now() + 10 * 60000 ? new Date(entrarMs).toISOString() : null;
  if (!entrarEm && Date.parse(b.fim || b.inicio) < Date.now()) throw new Error("Este compromisso já terminou.");
  const dossie = [`Compromisso da ${via === "convite" ? "agenda de convites do Dante" : "agenda"}: ${b.titulo || ""}`, b.local ? `Local: ${b.local}` : "", b.descricao ? `Descrição do convite:\n${b.descricao}` : ""].filter(Boolean).join("\n\n");
  const token = await novoToken();
  const ins = await env.DB.prepare("INSERT INTO dante_reunioes (titulo, link, token, criada_em, dossie, agenda_chave) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(String(b.titulo || "Reunião").slice(0, 200), link, token, agora(), dossie.slice(0, 200000), chave)
    .run();
  const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(ins.meta.last_row_id).first();
  try {
    await colocarDante(env, origem, reuniao, entrarEm);
  } catch (e) {
    await env.DB.prepare("UPDATE dante_reunioes SET status = 'erro', erro = ? WHERE id = ?").bind(String(e.message).slice(0, 500), reuniao.id).run();
    throw e;
  }
  return { id: reuniao.id, agendada: !!entrarEm };
}

async function cobrarEncaminhamentos(env, origem) {
  const horaBR = new Date(Date.now() - 3 * 3600000).getUTCHours();
  if (horaBR < 6 || horaBR > 21) return;
  const hoje = dataBrasilia(), amanha = dataBrasilia(Date.now() + 86400000);
  if (!(await marcaConfig(env, `cobranca:${hoje}`))) return; // uma vez por dia
  const { results } = await env.DB.prepare("SELECT id, titulo, inicio, criada_em, ata_json FROM dante_reunioes WHERE ata_json IS NOT NULL ORDER BY id DESC LIMIT 200").all();
  const grupos = { atrasados: [], hoje: [], amanha: [] };
  for (const r of results || []) {
    let j = {}; try { j = JSON.parse(r.ata_json || "{}"); } catch {}
    (j.encaminhamentos || []).forEach((e, i) => {
      if (e.feito) return;
      const p = prazoDoEncaminhamento(e, (r.inicio || r.criada_em).slice(0, 10));
      if (!p) return;
      const linha = `- ${e.acao}${e.responsavel ? ` · ${e.responsavel}` : ""} · prazo ${e.prazo || p} · reunião "${r.titulo}" (${origem}/dante/#/r/${r.id})`;
      if (p < hoje) grupos.atrasados.push(linha); else if (p === hoje) grupos.hoje.push(linha); else if (p === amanha) grupos.amanha.push(linha);
    });
  }
  if (!grupos.atrasados.length && !grupos.hoje.length && !grupos.amanha.length) return;
  const [a, m, d] = hoje.split("-");
  const L = [`Assunto: Encaminhamentos para acompanhar · ${d}/${m}`, "", "Gino,", "", "estes encaminhamentos das reuniões estão vencendo ou já venceram. Se quiser, encaminhe a quem é responsável; quando algo estiver feito, marque no painel (reunião, Próximos passos).", ""];
  if (grupos.atrasados.length) L.push("## Atrasados", "", ...grupos.atrasados, "");
  if (grupos.hoje.length) L.push("## Vencem hoje", "", ...grupos.hoje, "");
  if (grupos.amanha.length) L.push("## Vencem amanhã", "", ...grupos.amanha, "");
  L.push("Dante");
  await gravarNoDropbox(env, `/Gino Terentim/DANTE/Reunioes/Para enviar/${hoje}_Encaminhamentos.md`, L.join("\n"), "overwrite");
}

async function prepararBriefings(env, origem) {
  const cfg = await lerConfig(env);
  if (!cfg.agenda_ics) return;
  const r = await fetch(cfg.agenda_ics.replace(/^webcal:/i, "https:"), { headers: { accept: "text/calendar" } });
  if (!r.ok) return;
  const agoraMs = Date.now();
  const eventos = lerAgenda(await r.text(), { de: new Date(agoraMs + 40 * 60000), ate: new Date(agoraMs + 130 * 60000) })
    .filter((e) => e.link && Date.parse(e.inicio) > agoraMs + 40 * 60000 && Date.parse(e.inicio) <= agoraMs + 130 * 60000);
  for (const e of eventos.slice(0, 3)) {
    if (!(await marcaConfig(env, `briefing:${e.uid}|${e.inicio}`))) continue;
    const consulta = [e.titulo, e.descricao].filter(Boolean).join(" ").slice(0, 300);
    const memoria = await lembrarReunioes(env, e.titulo || consulta).catch(() => "");
    const { results: atas } = await env.DB.prepare("SELECT id, titulo, ata_json FROM dante_reunioes WHERE ata_json IS NOT NULL ORDER BY id DESC LIMIT 60").all();
    const pendentes = [];
    for (const a of atas || []) { let j = {}; try { j = JSON.parse(a.ata_json); } catch {} (j.encaminhamentos || []).filter((x) => !x.feito).forEach((x) => pendentes.push(`#${a.id} "${a.titulo}": ${x.acao}${x.responsavel ? ` · ${x.responsavel}` : ""}${x.prazo ? ` · ${x.prazo}` : ""}`)); }
    const dados = await chamarClaude(env, {
      model: MODELO_ATA,
      max_tokens: 1500,
      system: `Você é o ${cfg.nome_robo}, colaborador de operações e conselheiro da empresa Gino Terentim. Escreva um briefing curto para o Gino ler antes da reunião: quem é o cliente ou o assunto, o que já foi conversado e decidido antes, o que está pendente (encaminhamentos), riscos e dois ou três pontos que ele deveria levar. Só use o que está nos dados; se não houver histórico, diga isso em uma linha. Português do Brasil, registro executivo, sem travessão, em Markdown com títulos curtos. Não revele valores de proposta, salários nem finanças: este texto vai por e-mail.`,
      messages: [{ role: "user", content: `Reunião: ${e.titulo}\nQuando: ${horaBrasilia(e.inicio, true)}\nLocal ou link: ${e.local || e.link}\nDescrição do convite: ${e.descricao || "(vazia)"}\n\nReuniões anteriores relacionadas:\n${memoria || "(nada)"}\n\nEncaminhamentos ainda abertos (todas as reuniões; use só os relacionados):\n${pendentes.slice(0, 80).join("\n") || "(nenhum)"}\n\nBase da empresa (resumo):\n${String(cfg.base || "").slice(0, 20000)}` }],
    }).catch(() => null);
    const texto = limparTexto((dados?.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n"));
    if (!texto) continue;
    const L = [`Assunto: Briefing · ${e.titulo} · ${horaBrasilia(e.inicio, true)}`, "", "Gino,", "", `sua reunião "${e.titulo}" começa às ${horaBrasilia(e.inicio)}. O que vale lembrar:`, "", texto, "", `Quer que eu acompanhe? Leve o Dante pela aba Agenda: ${origem}/dante/`, "", "Dante"];
    await gravarNoDropbox(env, `/Gino Terentim/DANTE/Reunioes/Para enviar/${dataBrasilia(Date.parse(e.inicio))}_Briefing_${String(e.uid).replace(/[^\w-]/g, "").slice(0, 24)}.md`, L.join("\n"), "overwrite");
  }
}

// ---------------------------------------------------------------------------
// API do painel do Dante (já autenticada pelo index.js)
// ---------------------------------------------------------------------------

export async function apiDante(request, env, ctx, url, origem) {
  const caminho = url.pathname.replace(/\/+$/, "");
  const metodo = request.method;

  if (caminho === "/api/dante/estado" && metodo === "GET") {
    const cfg = await lerConfig(env);
    const { results: reunioes } = await env.DB.prepare(
      "SELECT id, titulo, link, status, agendada_para, criada_em, inicio, fim, ata_em FROM dante_reunioes ORDER BY id DESC LIMIT 100"
    ).all();
    const { results: aprendizados } = await env.DB.prepare("SELECT * FROM dante_aprendizados WHERE status != 'recusado' ORDER BY id DESC").all();
    return json({
      ok: true,
      config: { ...cfg, agenda_ics: undefined, agenda_configurada: !!cfg.agenda_ics, convites_ics: undefined, convites_configurado: !!cfg.convites_ics, base_tamanho: cfg.base.length },
      apresentacao_padrao: apresentacaoPadrao(cfg),
      chave_externa_em: (await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'chave_externa_em'").first())?.valor || null,
      sugestoes_pendentes: (await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_sugestoes WHERE status = 'proposta'").first())?.n || 0,
      reunioes,
      aprendizados,
      voz_pronta: !!env.ELEVENLABS_API_KEY && !!cfg.voz_id,
      dropbox_pronto: !!((await refreshDropbox(env)) && env.DROPBOX_APP_KEY && env.DROPBOX_APP_SECRET),
      dropbox_chaves: !!(env.DROPBOX_APP_KEY && env.DROPBOX_APP_SECRET),
    });
  }

  // Liberar o Dropbox: o Gino clica, autoriza no Dropbox e volta. O token de renovação fica no banco do serviço.
  if (caminho === "/api/dante/dropbox/conectar" && metodo === "GET") {
    if (!env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET) return erro("Cadastre DROPBOX_APP_KEY e DROPBOX_APP_SECRET na Cloudflare primeiro.");
    const estadoOauth = await novoToken();
    await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES ('dropbox_estado', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(estadoOauth).run();
    const u = new URL("https://www.dropbox.com/oauth2/authorize");
    u.searchParams.set("client_id", env.DROPBOX_APP_KEY);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("token_access_type", "offline");
    u.searchParams.set("redirect_uri", `${origem}/api/dante/dropbox/retorno`);
    u.searchParams.set("state", estadoOauth);
    return new Response(null, { status: 302, headers: { location: u.toString() } });
  }
  if (caminho === "/api/dante/dropbox/retorno" && metodo === "GET") {
    const esperado = (await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'dropbox_estado'").first())?.valor;
    if (!esperado || url.searchParams.get("state") !== esperado) return erro("Autorização inválida. Tente de novo pelo painel.", 400);
    const code = url.searchParams.get("code");
    if (!code) return new Response(null, { status: 302, headers: { location: "/dante/#/base" } });
    const resp = await fetch("https://api.dropbox.com/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, grant_type: "authorization_code", client_id: env.DROPBOX_APP_KEY, client_secret: env.DROPBOX_APP_SECRET, redirect_uri: `${origem}/api/dante/dropbox/retorno` }),
    });
    const d = await resp.json().catch(() => ({}));
    if (!resp.ok || !d.refresh_token) return erro(`O Dropbox recusou: ${JSON.stringify(d).slice(0, 200)}`, 502);
    await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES ('dropbox_refresh', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(d.refresh_token).run();
    await env.DB.prepare("DELETE FROM dante_config WHERE chave = 'dropbox_estado'").run();
    tokenDropbox = null;
    raizDropbox = undefined;
    return new Response(null, { status: 302, headers: { location: "/dante/#/" } });
  }

  if (caminho === "/api/dante/testar" && metodo === "POST") {
    // Conversa de teste, sem reunião: mostra o que o Dante diria.
    const b = await request.json().catch(() => ({}));
    const falsa = { id: 0, titulo: "Teste no painel", dossie: String(b.dossie || ""), base_viva: null };
    const r = await pensarDante(env, falsa, { autor: b.autor || "Gino Terentim", origem: "voz", texto: String(b.texto || "") }, []);
    return json({ ok: true, ...r });
  }

  if (caminho === "/api/dante/config" && metodo === "PUT") {
    await gravarConfig(env, await request.json().catch(() => ({})));
    ctx.waitUntil(indexarBaseDante(env).catch(() => {}));
    return json({ ok: true });
  }

  // Chave do Apps Script da conta do Dante: gerada aqui, mostrada uma única vez; só o hash fica guardado.
  if (caminho === "/api/dante/chave_entrada" && metodo === "POST") {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const chave = "dnt_" + bytesParaBase64Url(bytes);
    await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES ('entrada_hash', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(await sha256Hex(chave)).run();
    return json({ ok: true, chave });
  }
  // E-mails: autonomia por tema, canal de avisos no celular (ntfy) e endereço do Apps Script.
  if (caminho === "/api/dante/email/config" && metodo === "GET") {
    const topico = await valorConfig(env, "ntfy_topico");
    const { results: acoes } = await env.DB.prepare("SELECT id, para, assunto, status, criada_em, feita_em, erro FROM dante_acoes ORDER BY id DESC LIMIT 15").all();
    return json({ ok: true, temas: await lerAutonomia(env), niveis: NIVEIS_DELEGACAO.filter(Boolean), ntfy_topico: topico, webapp_url: (await valorConfig(env, "webapp_url")) || "", acoes: acoes || [] });
  }
  if (caminho === "/api/dante/email/config" && metodo === "PUT") {
    const b = await request.json().catch(() => ({}));
    if (Array.isArray(b.temas)) {
      const temas = b.temas.filter((x) => x && String(x.tema || "").trim()).slice(0, 20).map((x) => ({ tema: String(x.tema).trim().slice(0, 80), nivel: Math.max(1, Math.min(7, Number(x.nivel) || 1)) }));
      await gravarValorConfig(env, "email_autonomia", JSON.stringify(temas));
    }
    if (typeof b.webapp_url === "string") {
      const u = b.webapp_url.trim();
      if (u && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u)) return erro("Endereço do Apps Script inválido: deve terminar em /exec.");
      await gravarValorConfig(env, "webapp_url", u);
    }
    return json({ ok: true, temas: await lerAutonomia(env) });
  }
  if (caminho === "/api/dante/email/ntfy" && metodo === "POST") {
    const topico = "dante-" + bytesParaBase64Url(crypto.getRandomValues(new Uint8Array(15))).replace(/[^A-Za-z0-9]/g, "").slice(0, 20).toLowerCase();
    await gravarValorConfig(env, "ntfy_topico", topico);
    return json({ ok: true, topico });
  }
  if (caminho === "/api/dante/email/teste" && metodo === "POST") {
    const ok = await avisarNoCelular(env, { titulo: "✉️ Dante · aviso de teste", mensagem: "**Tudo certo.** Quando chegar um e-mail para o Dante, o aviso aparece aqui, com o resumo, o que ele fez e o botão de aprovar a resposta.", prioridade: 3, etiquetas: ["white_check_mark"] });
    const app = await acordarAppsScript(env);
    return json({ ok, apps_script: app });
  }
  if (caminho === "/api/dante/caixa" && metodo === "GET") {
    const { results } = await env.DB.prepare("SELECT id, de, assunto, data, confiavel, indexado, recebido_em, length(texto) AS tamanho, nivel, triado_em, json_extract(triagem, '$.resumo') AS resumo, json_extract(triagem, '$.fiz') AS fiz FROM dante_emails ORDER BY data DESC LIMIT 60").all();
    const ultima = (await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'entrada_ultima'").first())?.valor || null;
    const temChave = !!(await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'entrada_hash'").first());
    return json({ ok: true, emails: results || [], ultima_sincronizacao: ultima, chave_configurada: temChave });
  }
  if (caminho === "/api/dante/memoria/reindexar" && metodo === "POST") {
    const base = await indexarBaseDante(env);
    const { results } = await env.DB.prepare("SELECT id FROM dante_reunioes WHERE ata IS NOT NULL ORDER BY id").all();
    let atas = 0;
    for (const r of results || []) if ((await indexarAta(env, r.id).catch(() => null))?.novo) atas++;
    return json({ ok: true, base, atas });
  }

  if (caminho === "/api/dante/agenda" && metodo === "GET") {
    const cfg = await lerConfig(env);
    if (!cfg.agenda_ics) return json({ ok: true, configurada: false, eventos: [] });
    const r = await fetch(cfg.agenda_ics.replace(/^webcal:/i, "https:"), { headers: { accept: "text/calendar" } });
    if (!r.ok) return erro(`A agenda não respondeu (${r.status}). Confira o endereço em Base e voz.`, 502);
    const eventos = lerAgenda(await r.text());
    const { results: marcadas } = await env.DB.prepare(
      "SELECT id, status, agenda_chave FROM dante_reunioes WHERE agenda_chave IS NOT NULL AND status NOT IN ('cancelada','erro')"
    ).all();
    const porChave = new Map((marcadas || []).map((m) => [m.agenda_chave, m]));
    return json({
      ok: true,
      configurada: true,
      eventos: eventos.slice(0, 60).map((e) => {
        const m = porChave.get(`${e.uid}|${e.inicio}`);
        return { ...e, reuniao_id: m?.id || null, reuniao_status: m?.status || null };
      }),
    });
  }

  if (caminho === "/api/dante/agenda/levar" && metodo === "POST") {
    const b = await request.json().catch(() => ({}));
    const link = String(b.link || "").trim();
    if (!plataformaDoLink(link)) return erro("Este compromisso não tem link do Zoom, do Meet ou do Teams.");
    const chave = `${b.uid}|${b.inicio}`;
    const ja = await env.DB.prepare("SELECT id FROM dante_reunioes WHERE agenda_chave = ? AND status NOT IN ('cancelada','erro')").bind(chave).first();
    if (ja) return json({ ok: true, id: ja.id, ja: true });
    const inicio = Date.parse(b.inicio);
    const entrarMs = inicio - 60000; // um minuto antes do horário
    const entrarEm = entrarMs > Date.now() + 10 * 60000 ? new Date(entrarMs).toISOString() : null;
    if (!entrarEm && Date.parse(b.fim || b.inicio) < Date.now()) return erro("Este compromisso já terminou.");
    const dossie = [`Compromisso da agenda: ${b.titulo || ""}`, b.local ? `Local: ${b.local}` : "", b.descricao ? `Descrição do convite:\n${b.descricao}` : ""].filter(Boolean).join("\n\n");
    const token = await novoToken();
    const ins = await env.DB.prepare("INSERT INTO dante_reunioes (titulo, link, token, criada_em, dossie, agenda_chave) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(String(b.titulo || "Reunião").slice(0, 200), link, token, agora(), dossie.slice(0, 200000), chave)
      .run();
    const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(ins.meta.last_row_id).first();
    try {
      await colocarDante(env, origem, reuniao, entrarEm);
    } catch (e) {
      await env.DB.prepare("UPDATE dante_reunioes SET status = 'erro', erro = ? WHERE id = ?").bind(String(e.message).slice(0, 500), reuniao.id).run();
      return erro(`A Recall recusou: ${e.message}`, 502);
    }
    return json({ ok: true, id: reuniao.id, agendada: !!entrarEm });
  }

  if (caminho === "/api/dante/reunioes" && metodo === "POST") {
    const b = await request.json().catch(() => ({}));
    const link = String(b.link || "").trim();
    if (!plataformaDoLink(link)) return erro("Cole o link de uma reunião do Zoom, do Google Meet ou do Microsoft Teams.");
    const titulo = String(b.titulo || "").trim() || "Reunião";
    let entrarEm = null;
    if (b.horario) {
      const t = Date.parse(b.horario);
      if (!Number.isFinite(t)) return erro("Horário inválido.");
      if (t < Date.now() + 10 * 60000) return erro("Para agendar, escolha um horário com pelo menos 10 minutos de antecedência. Para agora, deixe o horário vazio.");
      entrarEm = new Date(t).toISOString();
    }
    const token = await novoToken();
    const ins = await env.DB.prepare("INSERT INTO dante_reunioes (titulo, link, token, criada_em, dossie) VALUES (?, ?, ?, ?, ?)")
      .bind(titulo, link, token, agora(), String(b.dossie || "").slice(0, 200000))
      .run();
    const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(ins.meta.last_row_id).first();
    try {
      await colocarDante(env, origem, reuniao, entrarEm);
    } catch (e) {
      await env.DB.prepare("UPDATE dante_reunioes SET status = 'erro', erro = ? WHERE id = ?").bind(String(e.message).slice(0, 500), reuniao.id).run();
      return erro(`A Recall recusou: ${e.message}`, 502);
    }
    return json({ ok: true, id: reuniao.id });
  }

  const me = caminho.match(/^\/api\/dante\/reunioes\/(\d+)\/encaminhamento$/);
  if (me && metodo === "POST") {
    const b = await request.json().catch(() => ({}));
    const r = await env.DB.prepare("SELECT ata_json FROM dante_reunioes WHERE id = ?").bind(Number(me[1])).first();
    let j = {}; try { j = JSON.parse(r?.ata_json || "{}"); } catch {}
    const e = (j.encaminhamentos || [])[Number(b.indice)];
    if (!e) return erro("Encaminhamento não encontrado.", 404);
    e.feito = !!b.feito; e.feito_em = b.feito ? agora() : null;
    await env.DB.prepare("UPDATE dante_reunioes SET ata_json = ? WHERE id = ?").bind(JSON.stringify(j), Number(me[1])).run();
    return json({ ok: true });
  }
  const m = caminho.match(/^\/api\/dante\/reunioes\/(\d+)(\/[a-z_]+)?$/);
  if (m) {
    const id = Number(m[1]);
    const acao = m[2] || "";
    const reuniao = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(id).first();
    if (!reuniao) return erro("Reunião não encontrada.", 404);

    if (!acao && metodo === "GET") {
      await sincronizarDante(env, ctx, reuniao);
      const atual = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(id).first();
      const { results: falas } = await env.DB.prepare("SELECT * FROM dante_falas WHERE reuniao_id = ? ORDER BY id DESC LIMIT 3000").bind(id).all();
      const { results: intervencoes } = await env.DB.prepare("SELECT * FROM dante_intervencoes WHERE reuniao_id = ? AND status != 'avaliou' ORDER BY id DESC").bind(id).all();
      const avaliacoes = await env.DB.prepare("SELECT COUNT(*) AS n FROM dante_intervencoes WHERE reuniao_id = ? AND status = 'avaliou'").bind(id).first();
      const { token, ...semToken } = atual;
      return json({ ok: true, reuniao: { ...semToken, mao_ativa: maoAtiva(atual) }, falas: (falas || []).reverse(), intervencoes, avaliacoes_sem_contribuicao: avaliacoes?.n || 0 });
    }
    if (!acao && metodo === "PATCH") {
      const b = await request.json().catch(() => ({}));
      if (b.titulo != null) await env.DB.prepare("UPDATE dante_reunioes SET titulo = ? WHERE id = ?").bind(String(b.titulo).slice(0, 200), id).run();
      if (b.dossie != null) await env.DB.prepare("UPDATE dante_reunioes SET dossie = ? WHERE id = ?").bind(String(b.dossie).slice(0, 200000), id).run();
      return json({ ok: true });
    }
    if (acao === "/sair" && metodo === "POST") {
      if (reuniao.bot_id) {
        if (reuniao.status === "agendada") await recall(env, `/bot/${reuniao.bot_id}/`, { method: "DELETE" }).catch(() => {});
        else await recall(env, `/bot/${reuniao.bot_id}/leave_call/`, { method: "POST" }).catch(() => {});
      }
      const novo = reuniao.status === "agendada" ? "cancelada" : "encerrada";
      await env.DB.prepare("UPDATE dante_reunioes SET status = ?, fim = COALESCE(fim, ?) WHERE id = ?").bind(novo, agora(), id).run();
      if (novo === "encerrada") ctx.waitUntil(gerarAta(env, id).catch(() => {}));
      return json({ ok: true });
    }
    if (acao === "/baixar_mao" && metodo === "POST") {
      await baixarMao(env, id, "mao_baixada");
      await env.DB.prepare("UPDATE dante_reunioes SET contribuiu_em = ? WHERE id = ?").bind(Date.now(), id).run();
      return json({ ok: true });
    }
    if (acao === "/ata" && metodo === "POST") {
      const ata = await gerarAta(env, id);
      return ata ? json({ ok: true, ata }) : erro("Ainda não há transcrição para fazer a ata.");
    }
    if (acao === "/perguntar" && metodo === "POST") {
      // Teste sem reunião: simula um chamado e mostra o que o Dante diria.
      const b = await request.json().catch(() => ({}));
      const { results: recentes } = await env.DB.prepare(
        "SELECT * FROM (SELECT * FROM dante_falas WHERE reuniao_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id"
      )
        .bind(id, JANELA_FALAS)
        .all();
      const r = await pensarDante(env, reuniao, { autor: b.autor || "Gino Terentim", origem: "voz", texto: String(b.texto || "") }, recentes || []);
      return json({ ok: true, ...r });
    }
  }

  // Arquivo de reuniões, busca com IA, chave da API externa e sugestões de evolução
  if (caminho === "/api/dante/arquivo" && metodo === "GET") {
    const p = url.searchParams;
    return json({ ok: true, reunioes: await listarReunioes(env, { q: p.get("q") || "", participante: p.get("participante") || "", limite: 200 }) });
  }
  if (caminho === "/api/dante/pesquisar" && metodo === "POST") {
    const b = await request.json().catch(() => ({}));
    try { return json({ ok: true, ...(await pesquisarReunioes(env, b.pergunta)) }); } catch (e) { return erro(e.message || String(e), 400); }
  }
  const mt = caminho.match(/^\/api\/dante\/reunioes\/(\d+)\/transcricao$/);
  if (mt && metodo === "GET") {
    const d = await detalheReuniao(env, Number(mt[1]));
    if (!d) return erro("Reunião não encontrada.", 404);
    const nome = `Reuniao-${d.id}.md`;
    return new Response(arquivoDaReuniao(d), { headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${nome}"`, "cache-control": "no-store" } });
  }
  if (caminho === "/api/dante/chave_externa" && metodo === "POST") {
    return json({ ok: true, chave: await gerarChaveExterna(env), aviso: "Copie agora: a chave não aparece de novo." });
  }
  const msg = caminho.match(/^\/api\/dante\/sugestoes(?:\/(\d+))?$/);
  if (msg) {
    if (!msg[1] && metodo === "GET") {
      const { results } = await env.DB.prepare("SELECT s.*, r.titulo FROM dante_sugestoes s LEFT JOIN dante_reunioes r ON r.id = s.reuniao_id ORDER BY s.id DESC LIMIT 200").all();
      return json({ ok: true, sugestoes: results || [] });
    }
    if (!msg[1] && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const texto = limparTexto(b.texto || "");
      if (!texto) return erro("Escreva a sugestão.");
      await env.DB.prepare("INSERT INTO dante_sugestoes (texto, motivo, status, criada_em, decidida_em) VALUES (?, 'Gino, no painel', 'aprovada', ?, ?)").bind(texto, agora(), agora()).run();
      ctx.waitUntil(gravarSugestoesNoDropbox(env));
      return json({ ok: true });
    }
    if (msg[1] && metodo === "PATCH") {
      const b = await request.json().catch(() => ({}));
      if (!["aprovada", "recusada", "feita", "proposta"].includes(b.status)) return erro("Status inválido.");
      await env.DB.prepare("UPDATE dante_sugestoes SET status = ?, texto = COALESCE(?, texto), decidida_em = ? WHERE id = ?").bind(b.status, b.texto ? limparTexto(b.texto) : null, agora(), Number(msg[1])).run();
      ctx.waitUntil(gravarSugestoesNoDropbox(env));
      return json({ ok: true });
    }
  }

  const ma = caminho.match(/^\/api\/dante\/aprendizados(?:\/(\d+))?$/);
  if (ma) {
    if (!ma[1] && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const texto = limparTexto(b.texto || "");
      if (!texto) return erro("Escreva o aprendizado.");
      await env.DB.prepare("INSERT INTO dante_aprendizados (texto, origem, status, criado_em, decidido_em) VALUES (?, 'Gino, no painel', 'aprovado', ?, ?)")
        .bind(texto, agora(), agora())
        .run();
      return json({ ok: true });
    }
    if (ma[1] && metodo === "PATCH") {
      const b = await request.json().catch(() => ({}));
      const status = ["aprovado", "recusado", "proposto"].includes(b.status) ? b.status : null;
      if (b.texto != null) await env.DB.prepare("UPDATE dante_aprendizados SET texto = ? WHERE id = ?").bind(limparTexto(b.texto), Number(ma[1])).run();
      if (status) await env.DB.prepare("UPDATE dante_aprendizados SET status = ?, decidido_em = ? WHERE id = ?").bind(status, agora(), Number(ma[1])).run();
      return json({ ok: true });
    }
  }

  return erro("Rota do Dante não encontrada.", 404);
}

export { apiAgente, sincronizarDante, chamarClaude, linhaFala, lerConfig, gravarNoDropbox, vozMp3 };


// ---------------------------------------------------------------------------
// Memória do Dante (base + atas + e-mails) na base de conhecimento com busca.
// ---------------------------------------------------------------------------
async function indexarBaseDante(env) {
  const cfg = await lerConfig(env);
  if (!cfg.base) return null;
  const texto = /^# /m.test(cfg.base) ? cfg.base : `# Base da empresa\n\n${cfg.base}`;
  return indexarColecao(env, "dante:base", texto);
}

async function indexarAta(env, reuniaoId) {
  const r = await env.DB.prepare("SELECT id, titulo, criada_em, ata FROM dante_reunioes WHERE id = ?").bind(reuniaoId).first();
  if (!r?.ata) return null;
  const data = horaBrasilia(r.criada_em, true);
  return adicionarSecao(env, "dante:memoria", `Ata da reunião "${r.titulo}" (${data})`, r.ata, { origem: `reuniao:${r.id}`, chave: `ata:${r.id}` });
}

// Remetentes de confiança: só os e-mails deles entram na memória que o Dante usa para responder.
function remetenteConfiavel(de) {
  return /@ginoterentim\.com\b/i.test(String(de || ""));
}

function linkDeReuniao(...textos) {
  const t = textos.filter(Boolean).join("\n");
  const m = t.match(/https?:\/\/[^\s<>"')]*(zoom\.us\/(j|my|w)\/|meet\.google\.com\/|teams\.microsoft\.com\/l\/meetup-join|teams\.live\.com\/meet)[^\s<>"')]*/i);
  return m ? m[0].replace(/[).,;]+$/, "") : null;
}

// Entrada do Apps Script da conta do Dante: e-mails novos e eventos da agenda dele.
export async function entradaDante(request, env, ctx, origem) {
  const chave = request.headers.get("x-dante-chave") || "";
  const hash = (await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'entrada_hash'").first())?.valor;
  if (!hash || !chave || (await sha256Hex(chave)) !== hash) return erro("Chave inválida.", 401);
  const b = await request.json().catch(() => ({}));
  const itens = Array.isArray(b.itens) ? b.itens.slice(0, 60) : [];
  await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES ('entrada_ultima', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(agora()).run();
  if (b.tipo === "email") {
    let novos = 0;
    const triagens = [];
    for (const e of itens) {
      const id = String(e.id || "").slice(0, 200);
      if (!id) continue;
      const conf = remetenteConfiavel(e.de) ? 1 : 0;
      const ins = await env.DB.prepare("INSERT OR IGNORE INTO dante_emails (id, conversa, de, para, assunto, data, texto, anexos, confiavel, recebido_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, String(e.conversa || "").slice(0, 200), String(e.de || "").slice(0, 300), String(e.para || "").slice(0, 500), String(e.assunto || "(sem assunto)").slice(0, 300), String(e.data || agora()), String(e.texto || "").slice(0, 20000), JSON.stringify(e.anexos || []).slice(0, 2000), conf, agora())
        .run();
      if (!ins.meta?.changes) continue;
      novos++;
      // E-mail novo de outra pessoa, chegado agora: o Dante lê, avisa no celular e age conforme a delegação.
      if (!EMAIL_DO_DANTE.test(String(e.de || "")) && Date.now() - Date.parse(e.data || 0) < JANELA_TRIAGEM_MS) triagens.push(id);
      if (conf) {
        const corpo = `De: ${e.de}\nPara: ${e.para || ""}\nData: ${horaBrasilia(e.data, true)}\nAssunto: ${e.assunto || ""}${(e.anexos || []).length ? `\nAnexos: ${e.anexos.join(", ")}` : ""}\n\n${String(e.texto || "").slice(0, 20000)}`;
        ctx.waitUntil(adicionarSecao(env, "dante:memoria", `E-mail de ${String(e.de || "").replace(/<.*>/, "").trim()} · ${e.assunto || "(sem assunto)"} (${horaBrasilia(e.data, true)})`, corpo, { origem: `email:${id}`, chave: `email:${id}` })
          .then(() => env.DB.prepare("UPDATE dante_emails SET indexado = 1 WHERE id = ?").bind(id).run()).catch(() => {}));
      }
    }
    // A leitura acontece antes de responder ao Apps Script (que espera): em segundo plano, o Cloudflare corta em 30 segundos.
    if (triagens.length) {
      await gravarValorConfig(env, "origem_publica", origem);
      await Promise.all(triagens.slice(0, 6).map((id) => triarEmail(env, origem, id).catch(() => {})));
    }
    return json({ ok: true, recebidos: itens.length, novos, triagens: triagens.length });
  }
  if (b.tipo === "agenda") {
    let levados = 0, ignorados = 0;
    for (const ev of itens) {
      const link = linkDeReuniao(ev.link, ev.local, ev.descricao);
      const pessoas = [ev.organizador, ...(ev.convidados || [])].join(" ");
      // Só reuniões em que alguém da empresa está: um convite de fora, sozinho, não coloca o Dante na sala.
      if (!link || !/@ginoterentim\.com\b/i.test(pessoas) || Date.parse(ev.fim || ev.inicio) < Date.now()) { ignorados++; continue; }
      const chaveAg = `${ev.id}|${ev.inicio}`;
      const ja = await env.DB.prepare("SELECT id FROM dante_reunioes WHERE agenda_chave = ?").bind(chaveAg).first();
      if (ja) continue;
      await levarCompromisso(env, origem, { uid: ev.id, inicio: ev.inicio, fim: ev.fim, titulo: ev.titulo, link, local: ev.local, descricao: ev.descricao }, "convite").then(() => levados++).catch(() => {});
    }
    return json({ ok: true, recebidos: itens.length, levados, ignorados });
  }
  return erro("Tipo desconhecido.");
}

// ---------------------------------------------------------------------------
// E-mails do Dante: triagem na chegada, aviso no celular (ntfy), pendência no Dropbox
// e resposta conforme o nível de delegação de cada assunto (Tannenbaum e Schmidt).
// ---------------------------------------------------------------------------

// O que o Dante faz em cada nível do continuum de Tannenbaum e Schmidt.
export const NIVEIS_DELEGACAO = [
  null,
  "1 · Gino decide e comunica: o Dante só avisa",
  "2 · Gino decide e explica: o Dante avisa e diz o que entendeu",
  "3 · Gino ouve antes de decidir: o Dante sugere a resposta no aviso",
  "4 · Gino propõe e ajusta: o Dante prepara a resposta e envia com a sua aprovação",
  "5 · Gino decide a partir das sugestões: o Dante prepara a resposta e envia com a sua aprovação",
  "6 · Gino define os limites: o Dante responde sozinho e avisa",
  "7 · O Dante decide dentro dos limites da empresa: responde e avisa",
];
const TEMAS_PADRAO = [
  { tema: "Agenda e reuniões", nivel: 1 },
  { tema: "Materiais, arquivos e links", nivel: 1 },
  { tema: "Alunos e turmas", nivel: 1 },
  { tema: "Clientes e propostas", nivel: 1 },
  { tema: "Pedidos internos da equipe", nivel: 1 },
  { tema: "Financeiro, contratos e pessoas", nivel: 1, teto: 1 },
  { tema: "Outros", nivel: 1 },
];
const ARQUIVO_PENDENCIAS = "/Gino Terentim/DANTE/Dante_Pendencias_de_Email.md";
const EMAIL_DO_DANTE = /dante\.ginoterentim@gmail\.com/i;
const JANELA_TRIAGEM_MS = 3 * 3600 * 1000; // só e-mails recentes viram aviso (a primeira entrega traz 2 dias)

async function valorConfig(env, chave) {
  return (await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = ?").bind(chave).first())?.valor ?? null;
}
async function gravarValorConfig(env, chave, valor) {
  await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(chave, valor).run();
}

export function nivelEfetivo(temas, tema, { interno, sensivel }) {
  const t = temas.find((x) => x.tema === tema) || temas.find((x) => x.tema === "Outros") || { nivel: 1 };
  let n = Math.max(1, Math.min(7, Number(t.nivel) || 1));
  if (t.teto) n = Math.min(n, t.teto);
  if (sensivel) n = 1;
  if (!interno) n = Math.min(n, 3); // fora da empresa, o Dante no máximo sugere: quem responde é o Gino
  return n;
}

async function lerAutonomia(env) {
  try {
    const salvo = JSON.parse((await valorConfig(env, "email_autonomia")) || "null");
    if (Array.isArray(salvo) && salvo.length) {
      // Garante os temas padrão (e os tetos), sem perder os níveis já escolhidos.
      const lista = salvo.map((x) => ({ tema: String(x.tema).slice(0, 80), nivel: Math.max(1, Math.min(7, Number(x.nivel) || 1)) }));
      for (const p of TEMAS_PADRAO) if (!lista.some((x) => x.tema === p.tema)) lista.push({ ...p });
      return lista.map((x) => ({ ...x, teto: TEMAS_PADRAO.find((p) => p.tema === x.tema)?.teto }));
    }
  } catch {}
  return TEMAS_PADRAO.map((x) => ({ ...x }));
}

// Base da empresa para a triagem (arquivos do Dropbox guardados por 30 minutos).
async function baseParaEmail(env, cfg) {
  const guardada = await valorConfig(env, "base_email_cache");
  try {
    const g = JSON.parse(guardada || "null");
    if (g && Date.now() - g.em < 30 * 60000) return g.texto;
  } catch {}
  const viva = await baseViva(env, { id: 0, base_viva: null }, cfg).catch(() => null);
  const texto = `${viva || ""}${cfg.base ? `\n\n### Notas do painel\n\n${cfg.base}` : ""}`.slice(0, 300000);
  await gravarValorConfig(env, "base_email_cache", JSON.stringify({ em: Date.now(), texto }));
  return texto;
}

const FERRAMENTA_TRIAGEM = {
  name: "triar_email",
  description: "Registra a leitura do e-mail pelo Dante: resumo, pedido, prazo, pendência, resposta proposta e nível de autonomia sugerido.",
  input_schema: {
    type: "object",
    properties: {
      importante: { type: "boolean", description: "true se pede ação, decisão ou resposta, ou traz prazo; false para avisos automáticos, propaganda e cópias informativas." },
      tema: { type: "string", description: "Um dos temas da lista de autonomia." },
      resumo: { type: "string", description: "Uma ou duas frases: quem escreveu e o que quer." },
      pedido: { type: "string", description: "O que precisa ser feito, em uma frase; vazio se nada." },
      prazo: { type: "string", description: "Prazo citado ou implícito, como texto; vazio se não houver." },
      pendencia: { type: "string", description: "Linha para o registro de pendências (o quê, quem, prazo); vazio se nada fica pendente." },
      resposta: { type: "string", description: "Texto completo da resposta que o Dante enviaria ao remetente, assinada 'Dante · Operações · Gino Terentim'; vazio se não cabe resposta." },
      sensivel: { type: "boolean", description: "true se envolve dinheiro, contrato, salário, pessoas, acessos, dados pessoais ou material sigiloso." },
      nivel_sugerido: { type: "integer", minimum: 1, maximum: 7, description: "Nível de delegação que o Dante acha adequado para esse tipo de e-mail, de 1 a 7." },
      justificativa_nivel: { type: "string", description: "Uma frase: por que o Dante acha que pode (ou não) ter mais autonomia nesse tema." },
    },
    required: ["importante", "tema", "resumo", "pedido", "prazo", "pendencia", "resposta", "sensivel", "nivel_sugerido", "justificativa_nivel"],
  },
};

async function pensarEmail(env, email, temas) {
  const cfg = await lerConfig(env);
  const base = await baseParaEmail(env, cfg).catch(() => cfg.base || "");
  const interno = remetenteConfiavel(email.de);
  const sistema = [
    {
      type: "text",
      text:
        `Você é o ${cfg.nome_robo}, colaborador de operações da empresa Gino Terentim (Rethinking Learning). Gino Terentim é o seu gestor. ` +
        `Acabou de chegar um e-mail na sua caixa (dante.ginoterentim@gmail.com). Leia, entenda o que pedem e registre pela ferramenta "triar_email".\n\n` +
        `Regras:\n- Português do Brasil, registro executivo e cordial, sem travessão.\n` +
        `- Seus limites: você não gasta dinheiro, não contrata nem demite, não dá feedback a pessoas, não trata de questões trabalhistas, salários ou acessos, e nunca revela material sigiloso (finanças, contratos, valores de proposta, dados pessoais).\n` +
        `- A resposta proposta só promete o que você pode cumprir; se depende do Gino, diga que vai levar o assunto a ele. Não invente fatos: use só o e-mail e a base da empresa.\n` +
        `- ${interno ? "O remetente é da empresa (@ginoterentim.com)." : "O remetente é de fora da empresa: a resposta, se houver, é uma sugestão para o Gino; você não responde sozinho a pessoas de fora."}\n\n` +
        `Níveis de delegação (Tannenbaum e Schmidt) e o que você faz em cada um:\n${NIVEIS_DELEGACAO.filter(Boolean).join("\n")}\n\n` +
        `Temas e o nível que o Gino deu a cada um hoje:\n${temas.map((t) => `- ${t.tema}: nível ${t.nivel}${t.teto ? ` (máximo ${t.teto})` : ""}`).join("\n")}\n` +
        `Em "nivel_sugerido", diga com franqueza o nível que você acha que já poderia ter nesse tipo de e-mail, considerando o risco de errar e o que você sabe da empresa.`,
    },
    { type: "text", text: `BASE DA EMPRESA\n\n${base || "(vazia)"}`, cache_control: { type: "ephemeral", ttl: "1h" } },
  ];
  const texto =
    `Agora: ${horaBrasilia(new Date().toISOString(), true)} (horário de Brasília).\n\n` +
    `De: ${email.de}\nPara: ${email.para || ""}\nData: ${horaBrasilia(email.data, true)}\nAssunto: ${email.assunto || "(sem assunto)"}` +
    `${email.anexos && email.anexos !== "[]" ? `\nAnexos: ${email.anexos}` : ""}\n\n${String(email.texto || "").slice(0, 15000)}`;
  const dados = await chamarClaude(env, {
    model: MODELO_DANTE,
    max_tokens: 2000,
    system: sistema,
    messages: [{ role: "user", content: texto }],
    tools: [FERRAMENTA_TRIAGEM],
    tool_choice: { type: "tool", name: "triar_email" },
  });
  const t = (dados.content || []).find((b) => b.type === "tool_use" && b.name === "triar_email")?.input;
  if (!t) throw new Error("O Dante não devolveu a triagem.");
  return {
    importante: !!t.importante,
    tema: temas.some((x) => x.tema === t.tema) ? t.tema : "Outros",
    resumo: limparTexto(t.resumo || ""),
    pedido: limparTexto(t.pedido || ""),
    prazo: limparTexto(t.prazo || ""),
    pendencia: limparTexto(t.pendencia || ""),
    resposta: String(t.resposta || "").replace(/\s*—\s*/g, ", ").trim(),
    sensivel: !!t.sensivel,
    nivel_sugerido: Math.max(1, Math.min(7, Number(t.nivel_sugerido) || 1)),
    justificativa_nivel: limparTexto(t.justificativa_nivel || ""),
    tokens: (dados.usage?.input_tokens || 0) + (dados.usage?.cache_read_input_tokens || 0) + (dados.usage?.cache_creation_input_tokens || 0) + (dados.usage?.output_tokens || 0),
  };
}

// Aviso no celular pelo ntfy (o canal é um nome secreto gerado no painel).
async function avisarNoCelular(env, { titulo, mensagem, prioridade = 3, etiquetas = [], acoes = [], clique = "" }) {
  const topico = await valorConfig(env, "ntfy_topico");
  if (!topico) return false;
  const corpo = { topic: topico, title: titulo.slice(0, 250), message: mensagem.slice(0, 3800), priority: prioridade, tags: etiquetas, markdown: true };
  if (acoes.length) corpo.actions = acoes.slice(0, 3);
  if (clique) corpo.click = clique;
  const r = await fetch("https://ntfy.sh/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(corpo) }).catch(() => null);
  return !!r?.ok;
}

// Acrescenta uma linha ao arquivo de pendências no Dropbox, sem apagar o que outro Dante escreveu.
async function registrarPendencia(env, linha) {
  const tk = await acessoDropbox(env);
  if (!tk) return false;
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    let atual = "";
    let rev = null;
    const d = await fetch("https://content.dropboxapi.com/2/files/download", {
      method: "POST",
      headers: await cabecalhosDropbox(env, tk, { "Dropbox-API-Arg": argDropbox({ path: ARQUIVO_PENDENCIAS }) }),
    });
    if (d.ok) {
      atual = await d.text();
      rev = JSON.parse(d.headers.get("dropbox-api-result") || "{}").rev || null;
    } else {
      atual = "# Pendências vindas de e-mail\n\nRegistro automático do Dante: cada e-mail que deixa algo a fazer entra aqui. Quando resolver, marque [x].\n";
    }
    const novo = `${atual.replace(/\s*$/, "")}\n- [ ] ${linha}\n`;
    const modo = rev ? { ".tag": "update", update: rev } : { ".tag": "add" };
    const u = await fetch("https://content.dropboxapi.com/2/files/upload", {
      method: "POST",
      headers: await cabecalhosDropbox(env, tk, { "content-type": "application/octet-stream", "Dropbox-API-Arg": argDropbox({ path: ARQUIVO_PENDENCIAS, mode: modo, autorename: false, mute: true }) }),
      body: new TextEncoder().encode(novo),
    });
    if (u.ok) return true;
    if (u.status !== 409) return false; // 409: alguém gravou no meio; lê de novo e tenta outra vez
  }
  return false;
}

// Pede ao Apps Script do Dante que rode agora (entregar e-mails, enviar respostas da fila).
async function acordarAppsScript(env) {
  const urlApp = await valorConfig(env, "webapp_url");
  if (!urlApp) return false;
  const ultima = Number(await valorConfig(env, "webapp_acordado_em")) || 0;
  if (Date.now() - ultima < 8000) return true; // já foi acordado há pouco
  await gravarValorConfig(env, "webapp_acordado_em", String(Date.now()));
  const r = await fetch(urlApp, { method: "POST", body: "sincronizar", redirect: "follow" }).catch(() => null);
  return !!r?.ok;
}

function nomeDoRemetente(de) {
  return String(de || "").replace(/<.*>/, "").replace(/"/g, "").trim() || String(de || "");
}

async function triarEmail(env, origem, id) {
  const email = await env.DB.prepare("SELECT * FROM dante_emails WHERE id = ?").bind(id).first();
  if (!email || email.triado_em) return;
  await env.DB.prepare("UPDATE dante_emails SET triado_em = ? WHERE id = ? AND triado_em IS NULL").bind(agora(), id).run();
  const temas = await lerAutonomia(env);
  const interno = remetenteConfiavel(email.de);
  let t;
  try {
    t = await pensarEmail(env, email, temas);
  } catch (e) {
    await env.DB.prepare("UPDATE dante_emails SET triagem = ? WHERE id = ?").bind(JSON.stringify({ erro: String(e.message || e).slice(0, 300) }), id).run();
    await avisarNoCelular(env, { titulo: `E-mail de ${nomeDoRemetente(email.de)}`, mensagem: `**${email.assunto || "(sem assunto)"}**\n\nNão consegui ler este e-mail agora (${String(e.message || e).slice(0, 120)}). Ele está na caixa do Dante.`, etiquetas: ["warning"] });
    return;
  }
  const nivel = nivelEfetivo(temas, t.tema, { interno, sensivel: t.sensivel });
  const nivelTema = temas.find((x) => x.tema === t.tema)?.nivel || 1;
  let fiz = "Só avisei você; a decisão é sua.";
  const acoes = [];
  if (t.resposta && interno && nivel >= 6) {
    await env.DB.prepare("INSERT INTO dante_acoes (email_id, conversa, tipo, para, assunto, texto, status, criada_em) VALUES (?, ?, 'responder', ?, ?, ?, 'na_fila', ?)")
      .bind(id, email.conversa, email.de, email.assunto, t.resposta, agora()).run();
    fiz = "Respondi em seu nome, pelo nível de delegação deste tema.";
  } else if (t.resposta && interno && nivel >= 4) {
    const token = "a" + bytesParaBase64Url(crypto.getRandomValues(new Uint8Array(18)));
    const ins = await env.DB.prepare("INSERT INTO dante_acoes (email_id, conversa, tipo, para, assunto, texto, status, token_hash, criada_em) VALUES (?, ?, 'responder', ?, ?, ?, 'aguardando', ?, ?)")
      .bind(id, email.conversa, email.de, email.assunto, t.resposta, await sha256Hex(token), agora()).run();
    const acaoId = ins.meta?.last_row_id;
    const base = `${origem}/api/dante/acao?id=${acaoId}&k=${token}`;
    acoes.push({ action: "http", label: "Enviar a resposta", url: `${base}&f=enviar`, method: "POST", clear: true });
    acoes.push({ action: "view", label: "Ver e decidir", url: base });
    acoes.push({ action: "http", label: "Descartar", url: `${base}&f=descartar`, method: "POST", clear: true });
    fiz = "Deixei a resposta pronta: envio quando você aprovar.";
  } else if (t.resposta && nivel >= 3) {
    fiz = "Sugiro a resposta abaixo; quem responde é você.";
  }
  let registrada = false;
  if (t.pendencia) {
    registrada = await registrarPendencia(env, `${horaBrasilia(email.data, true)} · ${nomeDoRemetente(email.de)} · ${t.pendencia}${t.prazo ? ` (prazo: ${t.prazo})` : ""} · e-mail "${email.assunto || "(sem assunto)"}"`).catch(() => false);
  }
  const autonomia = t.nivel_sugerido > nivelTema && nivelEfetivo(temas.map((x) => (x.tema === t.tema ? { ...x, nivel: t.nivel_sugerido } : x)), t.tema, { interno, sensivel: t.sensivel }) > nivel
    ? `Acho que já posso ter o nível ${t.nivel_sugerido} em "${t.tema}" (hoje é ${nivelTema}): ${t.justificativa_nivel}`
    : `"${t.tema}" está no nível ${nivelTema}. ${t.justificativa_nivel}`;
  const linhas = [
    `**${email.assunto || "(sem assunto)"}**`,
    t.resumo,
    t.pedido ? `**Pedido:** ${t.pedido}` : "",
    t.prazo ? `**Prazo:** ${t.prazo}` : "",
    `**O que fiz:** ${fiz}${registrada ? " Registrei a pendência no Dropbox." : ""}`,
    t.resposta && nivel >= 3 && nivel < 6 ? `**Resposta${nivel >= 4 ? " pronta" : " sugerida"}:**\n${t.resposta.slice(0, 1500)}` : "",
    nivel >= 6 && t.resposta ? `**Respondi:**\n${t.resposta.slice(0, 1200)}` : "",
    `**Autonomia:** ${autonomia}`,
  ].filter(Boolean);
  await avisarNoCelular(env, {
    titulo: `✉️ ${nomeDoRemetente(email.de)}`,
    mensagem: linhas.join("\n\n"),
    prioridade: t.importante ? 4 : 2,
    etiquetas: [t.importante ? "envelope" : "incoming_envelope"],
    acoes,
  });
  await env.DB.prepare("UPDATE dante_emails SET triagem = ?, nivel = ? WHERE id = ?").bind(JSON.stringify({ ...t, fiz, registrada }), nivel, id).run();
  if (nivel >= 6 && t.resposta && interno) await acordarAppsScript(env);
}

// Retoma, pelo cron, a leitura de e-mails que ficou pela metade (uma nova tentativa por e-mail).
export async function retomarTriagens(env) {
  const origem = await valorConfig(env, "origem_publica");
  if (!origem) return;
  const limite = new Date(Date.now() - 3 * 60000).toISOString();
  const janela = new Date(Date.now() - 6 * 3600000).toISOString();
  const { results } = await env.DB.prepare("SELECT id FROM dante_emails WHERE triado_em IS NOT NULL AND triado_em < ? AND triagem IS NULL AND recebido_em > ? ORDER BY recebido_em LIMIT 4").bind(limite, janela).all();
  for (const e of results || []) {
    await env.DB.prepare("UPDATE dante_emails SET triado_em = NULL, triagem = '{\"retomada\":1}' WHERE id = ? AND triagem IS NULL").bind(e.id).run();
    await triarEmail(env, origem, e.id).catch(() => {});
  }
}

// Rotas sem a senha do painel: Apps Script (chave), aprovação pelo celular (token) e push do Gmail.
export async function rotasEmailDante(request, env, ctx, url) {
  const caminho = url.pathname;
  const metodo = request.method;

  // Push do Gmail (Google Cloud Pub/Sub): chegou e-mail. Só acorda o Apps Script, que entrega os e-mails.
  if (caminho === "/api/dante/gmail-push" && metodo === "POST") {
    ctx.waitUntil(acordarAppsScript(env).catch(() => {}));
    return new Response(null, { status: 204 });
  }

  // Fila de respostas, lida e confirmada pelo Apps Script.
  if (caminho === "/api/dante/acoes" || caminho === "/api/dante/acoes/feito") {
    const chave = request.headers.get("x-dante-chave") || "";
    const hash = await valorConfig(env, "entrada_hash");
    if (!hash || !chave || (await sha256Hex(chave)) !== hash) return erro("Chave inválida.", 401);
    if (caminho === "/api/dante/acoes" && metodo === "GET") {
      const { results } = await env.DB.prepare("SELECT id, email_id, conversa, tipo, para, assunto, texto FROM dante_acoes WHERE status = 'na_fila' ORDER BY id LIMIT 20").all();
      return json({ ok: true, acoes: results || [] });
    }
    if (caminho === "/api/dante/acoes/feito" && metodo === "POST") {
      const b = await request.json().catch(() => ({}));
      const acao = await env.DB.prepare("SELECT * FROM dante_acoes WHERE id = ?").bind(Number(b.id) || 0).first();
      if (!acao) return erro("Ação não encontrada.", 404);
      await env.DB.prepare("UPDATE dante_acoes SET status = ?, feita_em = ?, erro = ? WHERE id = ?").bind(b.ok ? "enviada" : "erro", agora(), b.ok ? null : String(b.erro || "").slice(0, 300), acao.id).run();
      ctx.waitUntil(avisarNoCelular(env, {
        titulo: b.ok ? `✅ Resposta enviada a ${nomeDoRemetente(acao.para)}` : `⚠️ Não consegui enviar a resposta`,
        mensagem: b.ok ? `**${acao.assunto || "(sem assunto)"}**\n\n${String(acao.texto).slice(0, 600)}` : `**${acao.assunto || ""}**\n\n${String(b.erro || "").slice(0, 300)}`,
        prioridade: b.ok ? 2 : 4,
        etiquetas: [b.ok ? "white_check_mark" : "warning"],
      }));
      return json({ ok: true });
    }
    return erro("Método não permitido.", 405);
  }

  // Aprovação pelo celular: o botão do aviso manda POST; abrir o link mostra a resposta com os botões.
  if (caminho === "/api/dante/acao") {
    const id = Number(url.searchParams.get("id")) || 0;
    const token = url.searchParams.get("k") || "";
    const acao = id ? await env.DB.prepare("SELECT * FROM dante_acoes WHERE id = ?").bind(id).first() : null;
    if (!acao || !acao.token_hash || !token || (await sha256Hex(token)) !== acao.token_hash) return erro("Link inválido.", 401);
    const f = url.searchParams.get("f");
    if (metodo === "POST" && (f === "enviar" || f === "descartar")) {
      if (acao.status === "aguardando") {
        await env.DB.prepare("UPDATE dante_acoes SET status = ? WHERE id = ? AND status = 'aguardando'").bind(f === "enviar" ? "na_fila" : "descartada", id).run();
        if (f === "enviar") ctx.waitUntil(acordarAppsScript(env).catch(() => {}));
      }
      const final = f === "enviar" ? "Resposta aprovada: o Dante envia em instantes." : "Resposta descartada.";
      if ((request.headers.get("accept") || "").includes("text/html") || url.searchParams.get("pagina")) return paginaAcao(acao, final, token);
      return json({ ok: true, mensagem: final });
    }
    return paginaAcao(acao, acao.status === "aguardando" ? "" : acao.status === "descartada" ? "Esta resposta foi descartada." : "Esta resposta já foi aprovada.", token);
  }
  return null;
}

function paginaAcao(acao, aviso, token) {
  const esc = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Resposta do Dante</title>
<style>body{font-family:-apple-system,Segoe UI,sans-serif;background:#F6F2EC;color:#2A211C;margin:0;padding:22px;max-width:640px}h1{font-size:20px}h1 em{color:#E5662C;font-style:normal}.c{background:#FAF7F1;border:1px solid #E2D9CD;border-radius:14px;padding:16px;white-space:pre-wrap;line-height:1.5}.m{color:#8D8377;font-size:14px}.b{display:flex;gap:10px;margin-top:16px}button{flex:1;border:0;border-radius:999px;padding:14px;font-size:16px;font-weight:600}.e{background:#E5662C;color:#fff}.d{background:#E2D9CD;color:#2A211C}.a{background:#FDF1EA;border-radius:12px;padding:12px;margin:12px 0}</style></head><body>
<h1>Resposta do Dante <em>para aprovar</em></h1><p class="m">Para ${esc(acao.para)}<br>Assunto: ${esc(acao.assunto)}</p>
${aviso ? `<div class="a">${esc(aviso)}</div>` : ""}<div class="c">${esc(acao.texto)}</div>
${acao.status === "aguardando" && !aviso ? `<form method="post" class="b"><button class="e" formaction="?id=${acao.id}&k=${encodeURIComponent(token)}&f=enviar&pagina=1">Enviar</button><button class="d" formaction="?id=${acao.id}&k=${encodeURIComponent(token)}&f=descartar&pagina=1">Descartar</button></form>` : ""}
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}
