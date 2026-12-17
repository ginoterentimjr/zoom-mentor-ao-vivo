// Arquivo das reuniões do Dante: lista, busca, pergunta com IA, arquivos no Dropbox e API de leitura
// para os outros Dantes (os do Claude leem a pasta DANTE/Reunioes; o do GPT pode usar a API com chave).

import { json, erro, agora, horaBrasilia, limparTexto, sha256Hex, bytesParaBase64Url } from "./index.js";
import { chamarClaude, linhaFala, lerConfig, gravarNoDropbox } from "./dante.js";
import { lerAgenda } from "./agenda.js";

const MODELO_BUSCA = "claude-sonnet-5-5";
export const PASTA_REUNIOES = "/Gino Terentim/DANTE/Reunioes";

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

const SQL_LISTA = `
  SELECT r.id, r.titulo, r.status, r.inicio, r.fim, r.criada_em, r.agendada_para, r.ata_em, r.link,
         json_extract(r.ata_json, '$.resumo') AS resumo,
         (SELECT GROUP_CONCAT(DISTINCT f.autor) FROM dante_falas f WHERE f.reuniao_id = r.id AND f.autor IS NOT NULL) AS participantes,
         (SELECT COUNT(*) FROM dante_falas f WHERE f.reuniao_id = r.id) AS falas
  FROM dante_reunioes r`;

function semAcento(t) {
  return String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export async function listarReunioes(env, { q = "", participante = "", desde = "", ate = "", limite = 100 } = {}) {
  const cond = ["r.status NOT IN ('cancelada')"];
  const args = [];
  if (desde) { cond.push("COALESCE(r.inicio, r.criada_em) >= ?"); args.push(desde); }
  if (ate) { cond.push("COALESCE(r.inicio, r.criada_em) <= ?"); args.push(ate); }
  if (participante) {
    cond.push("EXISTS (SELECT 1 FROM dante_falas f WHERE f.reuniao_id = r.id AND f.autor LIKE ?)");
    args.push(`%${participante}%`);
  }
  const termos = String(q || "").split(/\s+/).filter((t) => t.length > 2).slice(0, 6);
  for (const t of termos) {
    cond.push("(r.titulo LIKE ? OR r.ata LIKE ? OR r.dossie LIKE ? OR EXISTS (SELECT 1 FROM dante_falas f WHERE f.reuniao_id = r.id AND f.texto LIKE ?))");
    args.push(`%${t}%`, `%${t}%`, `%${t}%`, `%${t}%`);
  }
  const { results } = await env.DB.prepare(`${SQL_LISTA} WHERE ${cond.join(" AND ")} ORDER BY COALESCE(r.inicio, r.agendada_para, r.criada_em) DESC LIMIT ?`)
    .bind(...args, Math.min(Number(limite) || 100, 300))
    .all();
  const nomeRobo = semAcento((await lerConfig(env)).nome_robo);
  return (results || []).map((r) => ({
    ...r,
    participantes: (r.participantes || "").split(",").map((p) => p.trim()).filter((p) => p && semAcento(p) !== nomeRobo),
  }));
}

export async function buscarTrechos(env, termos, reuniaoId = null) {
  const lista = String(termos || "").split(/\s+/).filter((t) => t.length > 2).slice(0, 5);
  if (!lista.length) return [];
  const cond = lista.map(() => "f.texto LIKE ?");
  const args = lista.map((t) => `%${t}%`);
  let sql = `SELECT f.id, f.reuniao_id, f.autor, f.texto, f.recebida_em, f.origem, r.titulo FROM dante_falas f JOIN dante_reunioes r ON r.id = f.reuniao_id WHERE (${cond.join(" OR ")})`;
  if (reuniaoId) { sql += " AND f.reuniao_id = ?"; args.push(Number(reuniaoId)); }
  sql += " ORDER BY f.id DESC LIMIT 60";
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return results || [];
}

export async function transcricaoCompleta(env, reuniaoId) {
  const { results } = await env.DB.prepare("SELECT * FROM dante_falas WHERE reuniao_id = ? ORDER BY id").bind(reuniaoId).all();
  return (results || []).map(linhaFala).join("\n");
}

export async function detalheReuniao(env, id, { comTranscricao = true } = {}) {
  const r = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(id).first();
  if (!r) return null;
  const [lista] = await listarReunioes(env, { limite: 1 }).then(() => env.DB.prepare(`${SQL_LISTA} WHERE r.id = ?`).bind(id).all()).then((x) => x.results || []);
  let dados = null;
  try { dados = r.ata_json ? JSON.parse(r.ata_json) : null; } catch {}
  const nomeRobo = semAcento((await lerConfig(env)).nome_robo);
  return {
    id: r.id,
    titulo: r.titulo,
    status: r.status,
    inicio: r.inicio,
    fim: r.fim,
    data: horaBrasilia(r.inicio || r.agendada_para || r.criada_em, true),
    participantes: (lista?.participantes || "").split(",").map((p) => p.trim()).filter((p) => p && semAcento(p) !== nomeRobo),
    dossie: r.dossie || "",
    ata: r.ata || "",
    resumo: dados?.resumo || "",
    decisoes: dados?.decisoes || [],
    encaminhamentos: dados?.encaminhamentos || [],
    agendamentos: dados?.agendamentos || [],
    arquivo_dropbox: dados?.arquivo || null,
    transcricao: comTranscricao ? await transcricaoCompleta(env, id) : undefined,
  };
}

// Memória ao vivo: o que já se falou sobre um assunto em outras reuniões.
export async function lembrarReunioes(env, consulta, excetoId = null) {
  const reunioes = (await listarReunioes(env, { q: consulta, limite: 8 })).filter((r) => r.id !== excetoId);
  const trechos = (await buscarTrechos(env, consulta)).filter((f) => f.reuniao_id !== excetoId).slice(0, 25);
  if (!reunioes.length && !trechos.length) return "Nada sobre isso nas reuniões anteriores.";
  const a = reunioes.map((r) => `#${r.id} · ${horaBrasilia(r.inicio || r.criada_em, true)} · ${r.titulo} · ${r.resumo || "(sem ata)"}`);
  const b = trechos.map((f) => `#${f.reuniao_id} [${horaBrasilia(f.recebida_em, true)}] ${f.autor || "?"}: ${f.texto}`);
  return [a.length ? `Reuniões:\n${a.join("\n")}` : "", b.length ? `Trechos:\n${b.join("\n")}` : ""].filter(Boolean).join("\n\n").slice(0, 15000);
}

// ---------------------------------------------------------------------------
// Pergunte às reuniões (IA)
// ---------------------------------------------------------------------------

const FERRAMENTAS_BUSCA = [
  {
    name: "listar_reunioes",
    description: "Lista reuniões por palavras do assunto (título, ata, dossiê e transcrição), por participante e por período. Devolve id, data, título, participantes e resumo.",
    input_schema: {
      type: "object",
      properties: { texto: { type: "string" }, participante: { type: "string" }, desde: { type: "string", description: "AAAA-MM-DD" }, ate: { type: "string", description: "AAAA-MM-DD" } },
    },
  },
  {
    name: "buscar_trechos",
    description: "Procura falas que contêm as palavras (em todas as reuniões, ou numa só) e devolve o trecho, quem falou, quando e em qual reunião.",
    input_schema: { type: "object", properties: { termos: { type: "string" }, reuniao_id: { type: "integer" } }, required: ["termos"] },
  },
  {
    name: "ler_reuniao",
    description: "Lê a ata, as decisões, os encaminhamentos e a transcrição completa de uma reunião.",
    input_schema: { type: "object", properties: { reuniao_id: { type: "integer" } }, required: ["reuniao_id"] },
  },
  {
    name: "responder",
    description: "Resposta final ao Gino, com as reuniões que sustentam a resposta.",
    input_schema: {
      type: "object",
      properties: { resposta: { type: "string" }, reunioes: { type: "array", items: { type: "integer" } } },
      required: ["resposta"],
    },
  },
];

async function executarFerramentaBusca(env, nome, e) {
  if (nome === "listar_reunioes") {
    const lista = await listarReunioes(env, { q: e.texto || "", participante: e.participante || "", desde: e.desde || "", ate: e.ate ? `${e.ate}T23:59:59` : "", limite: 30 });
    if (!lista.length) return "Nenhuma reunião encontrada com esses critérios.";
    return lista.map((r) => `#${r.id} · ${horaBrasilia(r.inicio || r.criada_em, true)} · ${r.titulo} · participantes: ${r.participantes.join(", ") || "?"} · ${r.resumo || "(sem ata)"}`).join("\n");
  }
  if (nome === "buscar_trechos") {
    const t = await buscarTrechos(env, e.termos, e.reuniao_id);
    if (!t.length) return "Nenhum trecho com essas palavras.";
    return t.map((f) => `#${f.reuniao_id} (${f.titulo}) [${horaBrasilia(f.recebida_em, true)}] ${f.autor || "?"}: ${f.texto}`).join("\n").slice(0, 30000);
  }
  if (nome === "ler_reuniao") {
    const d = await detalheReuniao(env, Number(e.reuniao_id));
    if (!d) return "Reunião não encontrada.";
    return [
      `#${d.id} · ${d.data} · ${d.titulo}`,
      `Participantes: ${d.participantes.join(", ") || "?"}`,
      d.ata ? `ATA\n${d.ata}` : "(sem ata)",
      `TRANSCRIÇÃO\n${(d.transcricao || "").slice(-90000)}`,
    ].join("\n\n");
  }
  return "Ferramenta desconhecida.";
}

export async function pesquisarReunioes(env, pergunta) {
  const pq = limparTexto(pergunta || "").slice(0, 2000);
  if (!pq) throw new Error("Escreva a pergunta.");
  const recentes = await listarReunioes(env, { limite: 60 });
  const catalogo = recentes.map((r) => `#${r.id} · ${horaBrasilia(r.inicio || r.criada_em, true)} · ${r.titulo} · ${r.participantes.join(", ") || "?"} · ${r.resumo || "(sem ata)"}`).join("\n");
  const sistema =
    `Você é o Dante, colaborador de operações da empresa Gino Terentim, e responde ao Gino sobre as reuniões que você acompanhou. ` +
    `Use as ferramentas para encontrar as reuniões e os trechos que sustentam a resposta. A transcrição é automática e pode ter erros de reconhecimento; corrija nomes pelo contexto. ` +
    `Responda em português do Brasil, em registro executivo, de forma direta, sem travessão. Cite as reuniões no texto como (#id, data). ` +
    `Se não encontrar, diga o que procurou e onde. Nunca invente o que não está nas reuniões. Termine pela ferramenta "responder".`;
  const mensagens = [
    {
      role: "user",
      content: `Hoje: ${horaBrasilia(new Date().toISOString(), true)} (Brasília).\n\nReuniões mais recentes:\n${catalogo || "(nenhuma ainda)"}\n\nPergunta do Gino: ${pq}`,
    },
  ];
  const usadas = new Set();
  for (let rodada = 0; rodada < 7; rodada++) {
    const dados = await chamarClaude(env, {
      model: MODELO_BUSCA,
      max_tokens: 2000,
      system: sistema,
      messages: mensagens,
      tools: FERRAMENTAS_BUSCA,
      tool_choice: rodada === 6 ? { type: "tool", name: "responder" } : { type: "auto" },
    });
    const blocos = dados.content || [];
    const final = blocos.find((b) => b.type === "tool_use" && b.name === "responder");
    if (final) {
      const ids = [...new Set([...(final.input?.reunioes || [])])].map(Number).filter(Boolean);
      const citadas = ids.length ? (await listarReunioes(env, { limite: 300 })).filter((r) => ids.includes(r.id)) : [];
      return { resposta: limparTexto(final.input?.resposta || ""), reunioes: citadas.map((r) => ({ id: r.id, titulo: r.titulo, data: horaBrasilia(r.inicio || r.criada_em, true) })) };
    }
    const chamadas = blocos.filter((b) => b.type === "tool_use");
    if (!chamadas.length) {
      return { resposta: limparTexto(blocos.filter((b) => b.type === "text").map((b) => b.text).join(" ")), reunioes: [] };
    }
    mensagens.push({ role: "assistant", content: blocos });
    const resultados = [];
    for (const c of chamadas) {
      if (c.input?.reuniao_id) usadas.add(Number(c.input.reuniao_id));
      resultados.push({ type: "tool_result", tool_use_id: c.id, content: await executarFerramentaBusca(env, c.name, c.input || {}) });
    }
    mensagens.push({ role: "user", content: resultados });
  }
  return { resposta: "Não consegui concluir a busca. Tente uma pergunta mais específica.", reunioes: [] };
}

// ---------------------------------------------------------------------------
// Compromissos da ata: link para a agenda e conferência de conflito
// ---------------------------------------------------------------------------

function utcCompacto(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function linkAgendaGoogle(ag, reuniao) {
  const ini = Date.parse(ag.inicio);
  if (!Number.isFinite(ini)) return null;
  const fim = ini + (Number(ag.duracao_min) || 60) * 60000;
  const p = new URLSearchParams({
    action: "TEMPLATE",
    text: ag.titulo || "Compromisso",
    dates: `${utcCompacto(ini)}/${utcCompacto(fim)}`,
    details: [ag.motivo, ag.participantes ? `Participantes: ${ag.participantes}` : "", `Combinado na reunião "${reuniao.titulo}" (Dante).`].filter(Boolean).join("\n"),
    ctz: "America/Sao_Paulo",
  });
  return `https://calendar.google.com/calendar/render?${p.toString()}`;
}

export async function prepararAgendamentos(env, reuniao, agendamentos) {
  const lista = (agendamentos || []).filter((a) => a && a.inicio && Number.isFinite(Date.parse(a.inicio))).slice(0, 8);
  if (!lista.length) return [];
  const cfg = await lerConfig(env);
  let eventos = [];
  if (cfg.agenda_ics) {
    try {
      const r = await fetch(cfg.agenda_ics.replace(/^webcal:/i, "https:"));
      if (r.ok) eventos = lerAgenda(await r.text(), { de: Date.now() - 86400000, ate: Date.now() + 120 * 86400000 });
    } catch {}
  }
  return lista.map((a) => {
    const ini = Date.parse(a.inicio);
    const fim = ini + (Number(a.duracao_min) || 60) * 60000;
    const conflitos = eventos.filter((e) => Date.parse(e.inicio) < fim && Date.parse(e.fim) > ini).map((e) => `${e.titulo} (${horaBrasilia(e.inicio, true)})`);
    return { ...a, titulo: limparTexto(a.titulo || ""), motivo: limparTexto(a.motivo || ""), link: linkAgendaGoogle(a, reuniao), conflitos };
  });
}

// ---------------------------------------------------------------------------
// Arquivos no Dropbox (o que os outros Dantes leem)
// ---------------------------------------------------------------------------

export function nomeArquivoReuniao(reuniao) {
  const data = (reuniao.inicio || reuniao.criada_em).slice(0, 10);
  return `${data}_Reuniao-${reuniao.id}_${reuniao.titulo}`.replace(/[^\p{L}\p{N} ._-]+/gu, "").replace(/\s+/g, " ").slice(0, 110).trim() + ".md";
}

export function arquivoDaReuniao(d) {
  const linhas = [
    `# ${d.titulo}`,
    ``,
    `- Reunião: #${d.id}`,
    `- Data: ${d.data}`,
    `- Participantes: ${d.participantes.join(", ") || "(não identificados)"}`,
    d.resumo ? `- Resumo: ${d.resumo}` : "",
    ``,
    `## Ata`,
    ``,
    d.ata || "(sem ata)",
  ];
  if (d.decisoes.length) linhas.push("", "## Decisões", "", ...d.decisoes.map((x) => `- ${x}`));
  if (d.encaminhamentos.length) {
    linhas.push("", "## Encaminhamentos", "", "| Ação | Responsável | Prazo |", "|---|---|---|");
    for (const e of d.encaminhamentos) linhas.push(`| ${e.acao || ""} | ${e.responsavel || ""} | ${e.prazo || ""} |`);
  }
  if (d.agendamentos.length) {
    linhas.push("", "## Compromissos combinados (para a agenda do Gino)", "");
    for (const a of d.agendamentos) {
      linhas.push(`- ${a.titulo}: ${horaBrasilia(a.inicio, true)}, ${a.duracao_min || 60} min${a.participantes ? `, com ${a.participantes}` : ""}.${a.conflitos?.length ? ` Conflito com: ${a.conflitos.join("; ")}.` : ""} [Adicionar à agenda](${a.link})`);
    }
  }
  linhas.push("", "## Transcrição completa", "", d.transcricao || "(vazia)", "");
  return linhas.filter((l) => l !== null).join("\n");
}

export async function atualizarIndice(env) {
  const lista = await listarReunioes(env, { limite: 300 });
  const comConteudo = lista.filter((r) => r.falas > 0);
  const linhas = [
    "# Índice das reuniões do Dante",
    "",
    `Atualizado em ${horaBrasilia(new Date().toISOString(), true)} (Brasília). Cada reunião tem um arquivo nesta pasta com ata, decisões, encaminhamentos, compromissos e a transcrição completa.`,
    "",
    "| Data | Reunião | Participantes | Resumo | Arquivo |",
    "|---|---|---|---|---|",
  ];
  for (const r of comConteudo) {
    linhas.push(`| ${horaBrasilia(r.inicio || r.criada_em, true)} | #${r.id} ${r.titulo} | ${r.participantes.join(", ")} | ${(r.resumo || (r.ata_em ? "" : "ata pendente")).replace(/\|/g, "/")} | ${nomeArquivoReuniao(r)} |`);
  }
  // Encaminhamentos dos últimos 30 dias, para o Dante cobrar e lembrar.
  const { results } = await env.DB.prepare(
    "SELECT id, titulo, inicio, criada_em, ata_json FROM dante_reunioes WHERE ata_json IS NOT NULL AND COALESCE(inicio, criada_em) >= ? ORDER BY COALESCE(inicio, criada_em) DESC"
  )
    .bind(new Date(Date.now() - 30 * 86400000).toISOString())
    .all();
  const enc = [];
  for (const r of results || []) {
    try {
      for (const e of JSON.parse(r.ata_json).encaminhamentos || []) enc.push(`| ${e.acao || ""} | ${e.responsavel || ""} | ${e.prazo || ""} | #${r.id} ${r.titulo} (${horaBrasilia(r.inicio || r.criada_em, true)}) |`);
    } catch {}
  }
  if (enc.length) linhas.push("", "## Encaminhamentos dos últimos 30 dias", "", "| Ação | Responsável | Prazo | Origem |", "|---|---|---|---|", ...enc);
  linhas.push("");
  return gravarNoDropbox(env, `${PASTA_REUNIOES}/_Indice_das_Reunioes.md`, linhas.join("\n"), "overwrite").catch(() => false);
}

export async function publicarReuniaoNoDropbox(env, reuniaoId) {
  const d = await detalheReuniao(env, reuniaoId);
  if (!d) return null;
  const r = await env.DB.prepare("SELECT * FROM dante_reunioes WHERE id = ?").bind(reuniaoId).first();
  const nome = nomeArquivoReuniao(r);
  const ok = await gravarNoDropbox(env, `${PASTA_REUNIOES}/${nome}`, arquivoDaReuniao(d), "overwrite").catch(() => false);
  await atualizarIndice(env);
  return ok ? `${PASTA_REUNIOES}/${nome}` : null;
}

// ---------------------------------------------------------------------------
// API de leitura para os outros Dantes (chave própria, só leitura)
// ---------------------------------------------------------------------------

export async function gerarChaveExterna(env) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const chave = `dante_${bytesParaBase64Url(bytes)}`;
  const hash = await sha256Hex(chave);
  await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES ('chave_externa_hash', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(hash).run();
  await env.DB.prepare("INSERT INTO dante_config (chave, valor) VALUES ('chave_externa_em', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(agora()).run();
  return chave;
}

function openapi(origem) {
  return {
    openapi: "3.1.0",
    info: { title: "Reuniões do Dante", version: "1.0.0", description: "Leitura das reuniões que o Dante acompanhou: lista, detalhe com ata e transcrição, encaminhamentos e pergunta com IA." },
    servers: [{ url: `${origem}/api/dante-externo` }],
    components: { securitySchemes: { chave: { type: "http", scheme: "bearer" } } },
    security: [{ chave: [] }],
    paths: {
      "/reunioes": {
        get: {
          operationId: "listarReunioes",
          summary: "Lista reuniões por assunto, participante e período",
          parameters: [
            { name: "q", in: "query", schema: { type: "string" }, description: "Palavras do assunto" },
            { name: "participante", in: "query", schema: { type: "string" } },
            { name: "desde", in: "query", schema: { type: "string" }, description: "AAAA-MM-DD" },
            { name: "ate", in: "query", schema: { type: "string" }, description: "AAAA-MM-DD" },
            { name: "limite", in: "query", schema: { type: "integer" } },
          ],
          responses: { 200: { description: "Lista de reuniões" } },
        },
      },
      "/reunioes/{id}": {
        get: {
          operationId: "lerReuniao",
          summary: "Ata, decisões, encaminhamentos, compromissos e transcrição completa",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          responses: { 200: { description: "Reunião" } },
        },
      },
      "/encaminhamentos": {
        get: {
          operationId: "listarEncaminhamentos",
          summary: "Encaminhamentos das reuniões dos últimos dias",
          parameters: [{ name: "dias", in: "query", schema: { type: "integer" } }],
          responses: { 200: { description: "Encaminhamentos" } },
        },
      },
      "/pesquisar": {
        post: {
          operationId: "perguntarAsReunioes",
          summary: "Pergunta em linguagem natural sobre as reuniões",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { pergunta: { type: "string" } }, required: ["pergunta"] } } } },
          responses: { 200: { description: "Resposta com as reuniões citadas" } },
        },
      },
    },
  };
}

export async function listarEncaminhamentos(env, dias = 30) {
  const { results } = await env.DB.prepare(
    "SELECT id, titulo, inicio, criada_em, ata_json FROM dante_reunioes WHERE ata_json IS NOT NULL AND COALESCE(inicio, criada_em) >= ? ORDER BY COALESCE(inicio, criada_em) DESC"
  )
    .bind(new Date(Date.now() - Math.min(Number(dias) || 30, 365) * 86400000).toISOString())
    .all();
  const saida = [];
  for (const r of results || []) {
    try {
      const d = JSON.parse(r.ata_json);
      for (const e of d.encaminhamentos || []) saida.push({ ...e, reuniao_id: r.id, reuniao: r.titulo, data: horaBrasilia(r.inicio || r.criada_em, true) });
    } catch {}
  }
  return saida;
}

export async function apiExterna(request, env, url) {
  const caminho = url.pathname.replace(/\/+$/, "");
  if (caminho === "/api/dante-externo/openapi.json") return json(openapi(url.origin));
  const hash = (await env.DB.prepare("SELECT valor FROM dante_config WHERE chave = 'chave_externa_hash'").first())?.valor;
  const enviada = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!hash || !enviada || (await sha256Hex(enviada)) !== hash) return erro("Chave inválida.", 401);

  if (caminho === "/api/dante-externo/reunioes" && request.method === "GET") {
    const p = url.searchParams;
    const lista = await listarReunioes(env, { q: p.get("q") || "", participante: p.get("participante") || "", desde: p.get("desde") || "", ate: p.get("ate") ? `${p.get("ate")}T23:59:59` : "", limite: p.get("limite") || 50 });
    return json({ ok: true, reunioes: lista.map((r) => ({ id: r.id, titulo: r.titulo, data: horaBrasilia(r.inicio || r.criada_em, true), status: r.status, participantes: r.participantes, resumo: r.resumo || null, tem_ata: !!r.ata_em })) });
  }
  const m = caminho.match(/^\/api\/dante-externo\/reunioes\/(\d+)$/);
  if (m && request.method === "GET") {
    const d = await detalheReuniao(env, Number(m[1]));
    return d ? json({ ok: true, reuniao: d }) : erro("Reunião não encontrada.", 404);
  }
  if (caminho === "/api/dante-externo/encaminhamentos" && request.method === "GET") {
    return json({ ok: true, encaminhamentos: await listarEncaminhamentos(env, url.searchParams.get("dias") || 30) });
  }
  if (caminho === "/api/dante-externo/pesquisar" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    return json({ ok: true, ...(await pesquisarReunioes(env, b.pergunta)) });
  }
  return erro("Rota desconhecida.", 404);
}
