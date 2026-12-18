// Gestão do conhecimento: âncora fixa + busca por trechos (RAG), para o Mentor e para o Dante.
//
// Cada coleção ("curso:2", "dante") é um texto grande dividido em seções (títulos "# ") e trechos de
// cerca de 1.400 caracteres. Os trechos ficam no D1 com busca por palavras (FTS5, BM25) e, quando o
// Workers AI está disponível, com vetores (bge-m3, multilíngue). A busca é híbrida: as duas listas
// são fundidas por posição (RRF), com limite de trechos por seção para não repetir a mesma fonte.
//
// A âncora é a parte que vai SEMPRE ao modelo (instruções, resumos dos encontros, regras): pequena,
// fixa e guardada em cache. O resto (transcrições, roteiros, guias, perguntas e respostas) entra só
// quando a busca encontra o trecho certo para a pergunta.

const MODELO_VETOR = "@cf/baai/bge-m3";
const ALVO_TRECHO = 1400;

export const ESQUEMA_CONHECIMENTO = [
  `CREATE TABLE IF NOT EXISTS kb_secoes (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     colecao TEXT NOT NULL,
     titulo TEXT NOT NULL,
     hash TEXT NOT NULL,
     ancora INTEGER NOT NULL DEFAULT 0,
     ordem INTEGER NOT NULL DEFAULT 0,
     tamanho INTEGER,
     origem TEXT,
     atualizado_em TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS kb_secoes_colecao ON kb_secoes (colecao)`,
  `CREATE TABLE IF NOT EXISTS kb_trechos (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     secao_id INTEGER NOT NULL,
     colecao TEXT NOT NULL,
     ordem INTEGER NOT NULL,
     titulo TEXT NOT NULL,
     texto TEXT NOT NULL,
     emb BLOB
   )`,
  `CREATE INDEX IF NOT EXISTS kb_trechos_colecao ON kb_trechos (colecao)`,
  `CREATE INDEX IF NOT EXISTS kb_trechos_secao ON kb_trechos (secao_id)`,
  `CREATE TABLE IF NOT EXISTS kb_colecoes (
     colecao TEXT PRIMARY KEY,
     fonte_hash TEXT,
     versao TEXT,
     secoes INTEGER,
     trechos INTEGER,
     com_vetor INTEGER,
     atualizado_em TEXT
   )`,
];

let ftsPronto = null;
export async function garantirConhecimento(env) {
  if (ftsPronto !== null) return ftsPronto;
  for (const sql of ESQUEMA_CONHECIMENTO) await env.DB.prepare(sql).run();
  try {
    await env.DB.prepare(
      "CREATE VIRTUAL TABLE IF NOT EXISTS kb_fts USING fts5(texto, titulo, colecao UNINDEXED, trecho_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')"
    ).run();
    ftsPronto = true;
  } catch {
    ftsPronto = false; // sem FTS5, a busca fica só por vetores (ou por palavras com LIKE)
  }
  return ftsPronto;
}

// ---------------------------------------------------------------------------
// Fatiamento
// ---------------------------------------------------------------------------

export async function sha(texto) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(texto)));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

// Divide o texto em seções pelos títulos de nível 1 ("# "). Cabeçalhos de arquivo vazios
// ("# ARQUIVO 05_Base.md" seguido logo de outro título) são juntados à seção seguinte.
export function dividirSecoes(texto) {
  const linhas = String(texto || "").split("\n");
  const secoes = [];
  let atual = { titulo: "Início", linhas: [] };
  for (const l of linhas) {
    if (/^# \S/.test(l)) {
      if (atual.linhas.join("\n").trim() || atual.titulo !== "Início") secoes.push(atual);
      atual = { titulo: l.replace(/^#\s+/, "").trim(), linhas: [] };
    } else atual.linhas.push(l);
  }
  secoes.push(atual);
  const saida = [];
  let pendente = null;
  for (const s of secoes) {
    const corpo = s.linhas.join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
    if (!corpo && s.titulo !== "Início") { pendente = pendente ? `${pendente} · ${s.titulo}` : s.titulo; continue; }
    if (!corpo) continue;
    saida.push({ titulo: s.titulo, corpo, origem: pendente || null });
    pendente = null;
  }
  return saida;
}

// Trechos de ~1.400 caracteres, respeitando subtítulos e parágrafos. Cada trecho leva o caminho
// de títulos ("Seção > Subtítulo") para a busca e para o modelo saberem de onde ele vem.
export function dividirTrechos(titulo, corpo, alvo = ALVO_TRECHO) {
  const blocos = [];
  let sub = "", buf = [];
  const fecha = () => { const t = buf.join("\n").trim(); if (t) blocos.push({ sub, texto: t }); buf = []; };
  for (const l of corpo.split("\n")) {
    if (/^#{2,4} \S/.test(l)) { fecha(); sub = l.replace(/^#+\s+/, "").trim(); continue; }
    buf.push(l);
  }
  fecha();
  const trechos = [];
  for (const b of blocos) {
    const paras = b.texto.split(/\n\s*\n|\n(?=[-•*] |\d+\. )/).map((p) => p.trim()).filter(Boolean);
    let acc = "";
    const emite = () => { if (acc.trim()) trechos.push({ titulo: b.sub ? `${titulo} > ${b.sub}` : titulo, texto: acc.trim() }); };
    for (let p of paras) {
      // parágrafo enorme (transcrição corrida): corta por frases
      while (p.length > alvo * 1.4) {
        let corte = p.lastIndexOf(". ", alvo);
        if (corte < alvo * 0.5) corte = p.lastIndexOf(" ", alvo);
        if (corte < 1) corte = alvo;
        const pedaco = p.slice(0, corte + 1);
        if (acc && acc.length + pedaco.length > alvo) { emite(); acc = ""; }
        acc += (acc ? "\n" : "") + pedaco;
        emite();
        // sobreposição: as últimas ~200 letras seguem para o próximo trecho
        acc = pedaco.slice(-200).replace(/^\S*\s/, "… ");
        p = p.slice(corte + 1).trim();
      }
      if (acc && acc.length + p.length > alvo) {
        emite();
        const ultimo = acc.split("\n").pop();
        acc = ultimo.length < 260 ? ultimo : "";
      }
      acc += (acc ? "\n" : "") + p;
    }
    emite();
  }
  return trechos;
}

// ---------------------------------------------------------------------------
// Vetores (Workers AI)
// ---------------------------------------------------------------------------

function quantizar(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round((v[i] / n) * 127)));
  return q;
}

async function vetorizar(env, textos) {
  if (!env.AI || !textos.length) return null;
  const saida = [];
  for (let i = 0; i < textos.length; i += 24) {
    const lote = textos.slice(i, i + 24).map((t) => t.slice(0, 6000));
    const r = await env.AI.run(MODELO_VETOR, { text: lote });
    const dados = r?.data || r?.response || [];
    if (dados.length !== lote.length) throw new Error("vetores incompletos");
    for (const v of dados) saida.push(quantizar(v));
  }
  return saida;
}

const cacheVetores = new Map(); // colecao -> { versao, ids, dim, mat }

async function matrizDaColecao(env, colecao, versao) {
  const c = cacheVetores.get(colecao);
  if (c && c.versao === versao) return c;
  const { results } = await env.DB.prepare("SELECT id, emb FROM kb_trechos WHERE colecao = ? AND emb IS NOT NULL").bind(colecao).all();
  const bytes = (e) => (e instanceof ArrayBuffer ? new Uint8Array(e) : ArrayBuffer.isView(e) ? new Uint8Array(e.buffer, e.byteOffset, e.byteLength) : Uint8Array.from(e));
  const linhas = (results || []).map((r) => ({ id: r.id, v: new Int8Array(bytes(r.emb).slice().buffer) }));
  if (!linhas.length) return null;
  const dim = linhas[0].v.length;
  const mat = new Int8Array(linhas.length * dim);
  linhas.forEach((l, i) => mat.set(l.v.subarray(0, dim), i * dim));
  const novo = { versao, ids: linhas.map((l) => l.id), dim, mat };
  cacheVetores.set(colecao, novo);
  return novo;
}

// ---------------------------------------------------------------------------
// Indexação (incremental: só re-processa as seções que mudaram)
// ---------------------------------------------------------------------------

export async function indexarColecao(env, colecao, texto, { ehAncora = () => false, origem = null } = {}) {
  const fts = await garantirConhecimento(env);
  const fonteHash = await sha(texto);
  const secoes = dividirSecoes(texto);
  const { results: existentes } = await env.DB.prepare("SELECT id, titulo, hash FROM kb_secoes WHERE colecao = ?").bind(colecao).all();
  const porHash = new Map((existentes || []).map((e) => [`${e.hash}`, e]));
  const manter = new Set();
  let novasSecoes = 0, novosTrechos = 0;
  for (let ordem = 0; ordem < secoes.length; ordem++) {
    const s = secoes[ordem];
    const h = await sha(`${s.titulo}\n${s.corpo}`);
    const anc = ehAncora(s.titulo) ? 1 : 0;
    const ja = porHash.get(h);
    if (ja && !manter.has(ja.id)) {
      manter.add(ja.id);
      await env.DB.prepare("UPDATE kb_secoes SET ordem = ?, ancora = ? WHERE id = ?").bind(ordem, anc, ja.id).run();
      continue;
    }
    const ins = await env.DB.prepare("INSERT INTO kb_secoes (colecao, titulo, hash, ancora, ordem, tamanho, origem, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(colecao, s.titulo.slice(0, 300), h, anc, ordem, s.corpo.length, s.origem || origem, new Date().toISOString()).run();
    const secaoId = ins.meta.last_row_id;
    manter.add(secaoId);
    novasSecoes++;
    const trechos = dividirTrechos(s.titulo, s.corpo);
    const ins2 = trechos.map((t, i) => env.DB.prepare("INSERT INTO kb_trechos (secao_id, colecao, ordem, titulo, texto) VALUES (?, ?, ?, ?, ?)").bind(secaoId, colecao, i, t.titulo.slice(0, 400), t.texto));
    for (let i = 0; i < ins2.length; i += 50) await env.DB.batch(ins2.slice(i, i + 50));
    if (fts) await env.DB.prepare("INSERT INTO kb_fts (texto, titulo, colecao, trecho_id) SELECT texto, titulo, colecao, id FROM kb_trechos WHERE secao_id = ?").bind(secaoId).run();
    novosTrechos += trechos.length;
  }
  // remove as seções que saíram do texto
  for (const e of existentes || []) {
    if (manter.has(e.id)) continue;
    if (fts) await env.DB.prepare("DELETE FROM kb_fts WHERE trecho_id IN (SELECT id FROM kb_trechos WHERE secao_id = ?)").bind(e.id).run();
    await env.DB.prepare("DELETE FROM kb_trechos WHERE secao_id = ?").bind(e.id).run();
    await env.DB.prepare("DELETE FROM kb_secoes WHERE id = ?").bind(e.id).run();
  }
  const vet = await completarVetores(env, colecao);
  const tot = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(emb IS NOT NULL) AS v FROM kb_trechos WHERE colecao = ?").bind(colecao).first();
  const versao = await sha(`${fonteHash}:${tot?.n}:${tot?.v}`);
  await env.DB.prepare(
    `INSERT INTO kb_colecoes (colecao, fonte_hash, versao, secoes, trechos, com_vetor, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(colecao) DO UPDATE SET fonte_hash = excluded.fonte_hash, versao = excluded.versao, secoes = excluded.secoes, trechos = excluded.trechos, com_vetor = excluded.com_vetor, atualizado_em = excluded.atualizado_em`
  ).bind(colecao, fonteHash, versao, secoes.length, tot?.n || 0, tot?.v || 0, new Date().toISOString()).run();
  return { colecao, secoes: secoes.length, novasSecoes, novosTrechos, trechos: tot?.n || 0, comVetor: tot?.v || 0, vetores: vet };
}

// Gera os vetores que faltam (em lotes; uma falha do Workers AI não impede a busca por palavras).
export async function completarVetores(env, colecao, limite = 600) {
  if (!env.AI) return "sem Workers AI";
  const { results } = await env.DB.prepare("SELECT id, titulo, texto FROM kb_trechos WHERE colecao = ? AND emb IS NULL LIMIT ?").bind(colecao, limite).all();
  if (!results?.length) return "completos";
  try {
    const vs = await vetorizar(env, results.map((r) => `${r.titulo}\n${r.texto}`));
    const ups = results.map((r, i) => env.DB.prepare("UPDATE kb_trechos SET emb = ? WHERE id = ?").bind(vs[i].buffer, r.id));
    for (let i = 0; i < ups.length; i += 50) await env.DB.batch(ups.slice(i, i + 50));
    return `${results.length} vetores`;
  } catch (e) {
    return `falha nos vetores: ${String(e.message || e).slice(0, 120)}`;
  }
}

export async function estadoColecao(env, colecao) {
  await garantirConhecimento(env);
  return (await env.DB.prepare("SELECT * FROM kb_colecoes WHERE colecao = ?").bind(colecao).first()) || null;
}

// ---------------------------------------------------------------------------
// Busca híbrida
// ---------------------------------------------------------------------------

const PARADAS = new Set(("a o e é de da do das dos em no na nos nas um uma uns umas para pra por com sem que se ser são foi era " +
  "como qual quais quando onde quem quanto isso esse essa este esta isto aquele aquela ao aos à às mais menos muito pouco " +
  "já também só mas ou porque pois então sobre entre até seu sua seus suas meu minha nosso nossa você vocês ele ela eles elas " +
  "tem ter têm há pode podem posso deve devem fazer faz feito vai vão está estão estar sim não the of and to in is it gino " +
  "mentor professor aula hoje ontem agora pergunta dúvida duvida pessoal turma oi olá ola bom boa noite tá ta né ne lá aqui").split(/\s+/));

function normalizar(t) {
  return String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

export function termosDaConsulta(consulta) {
  const vistos = new Set();
  const termos = [];
  for (const p of normalizar(consulta).split(/[^a-z0-9]+/)) {
    if (p.length < 3 || PARADAS.has(p) || vistos.has(p)) continue;
    vistos.add(p);
    termos.push(p);
  }
  return termos.slice(0, 16);
}

// Pergunta ampla: pede um panorama ("o que vimos", "resuma", "principais pontos") e não um detalhe.
export function perguntaAmpla(texto) {
  return /\b(o que (j[aá] )?(vimos|aprendemos|estudamos|foi visto|falamos)|resum|panorama|principais (pontos|conceitos|ideias|temas)|at[eé] agora|encontros? anteriores?|aulas? anteriores?|curso (todo|inteiro)|todo o curso|vis[aã]o geral|revis[aã]o geral|grande insight|maior insight|o que (mais )?(cai|caiu) na prova)\b/i.test(String(texto || ""));
}

export async function buscar(env, colecao, consulta, { k = 8, limiteChars = 16000, ampla = false, incluirAncora = false } = {}) {
  const fts = await garantirConhecimento(env);
  const est = await env.DB.prepare("SELECT versao FROM kb_colecoes WHERE colecao = ?").bind(colecao).first();
  if (!est) return { texto: "", trechos: [] };
  const rankings = [];
  // 1) palavras (BM25)
  const termos = termosDaConsulta(consulta);
  if (termos.length) {
    try {
      if (fts) {
        // prefixo: "retrospectiva" acha "retrospective", "duracao" acha "dura" (radical simples)
        const q = termos.map((t) => (t.length > 6 ? `${t.slice(0, t.length - 3)}*` : t.length > 4 ? `${t.slice(0, t.length - 1)}*` : `"${t}"`)).join(" OR ");
        const { results } = await env.DB.prepare("SELECT trecho_id AS id, bm25(kb_fts) AS s FROM kb_fts WHERE kb_fts MATCH ? AND colecao = ? ORDER BY s LIMIT 30").bind(q, colecao).all();
        rankings.push((results || []).map((r) => Number(r.id)));
      } else {
        const like = termos.slice(0, 5).map(() => "texto LIKE ?").join(" OR ");
        const { results } = await env.DB.prepare(`SELECT id FROM kb_trechos WHERE colecao = ? AND (${like}) LIMIT 30`).bind(colecao, ...termos.slice(0, 5).map((t) => `%${t}%`)).all();
        rankings.push((results || []).map((r) => Number(r.id)));
      }
    } catch {}
  }
  // 2) sentido (vetores)
  if (env.AI) {
    try {
      const m = await matrizDaColecao(env, colecao, est.versao);
      if (m) {
        const [q] = await vetorizar(env, [String(consulta).slice(0, 4000)]);
        const notas = new Float32Array(m.ids.length);
        for (let i = 0; i < m.ids.length; i++) {
          let s = 0;
          const base = i * m.dim;
          for (let d = 0; d < m.dim; d++) s += q[d] * m.mat[base + d];
          notas[i] = s;
        }
        const ordem = [...notas.keys()].sort((a, b) => notas[b] - notas[a]).slice(0, 30);
        rankings.push(ordem.map((i) => m.ids[i]));
      }
    } catch {}
  }
  // 3) fusão por posição (RRF)
  const pontos = new Map();
  for (const lista of rankings) lista.forEach((id, pos) => pontos.set(id, (pontos.get(id) || 0) + 1 / (60 + pos)));
  const candidatos = [...pontos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([id]) => id);
  if (!candidatos.length) return { texto: "", trechos: [] };
  const { results: linhas } = await env.DB.prepare(
    `SELECT t.id, t.titulo, t.texto, t.ordem, t.secao_id, s.ordem AS secao_ordem, s.ancora FROM kb_trechos t JOIN kb_secoes s ON s.id = t.secao_id WHERE t.id IN (${candidatos.map(() => "?").join(",")})`
  ).bind(...candidatos).all();
  const porId = new Map((linhas || []).map((l) => [Number(l.id), l]));
  const escolhidos = [];
  const porSecao = new Map(), porTitulo = new Map();
  let total = 0;
  const maxPorSecao = ampla ? 3 : 5, maxPorTitulo = 2;
  for (const id of candidatos) {
    const l = porId.get(id);
    if (!l || (l.ancora && !incluirAncora)) continue;
    const n = porSecao.get(l.secao_id) || 0, nt = porTitulo.get(l.titulo) || 0;
    if (n >= maxPorSecao || nt >= maxPorTitulo) continue;
    if (total + l.texto.length > limiteChars && escolhidos.length) continue;
    escolhidos.push(l);
    porSecao.set(l.secao_id, n + 1);
    porTitulo.set(l.titulo, nt + 1);
    total += l.texto.length;
    if (escolhidos.length >= k) break;
  }
  escolhidos.sort((a, b) => a.secao_ordem - b.secao_ordem || a.ordem - b.ordem);
  const texto = escolhidos.map((l) => `### ${l.titulo}\n${l.texto}`).join("\n\n");
  return { texto, trechos: escolhidos.map((l) => ({ id: l.id, titulo: l.titulo, tamanho: l.texto.length })), metodos: rankings.length };
}

// ---------------------------------------------------------------------------
// Âncora do curso: instruções, resumos dos encontros e regras de prova (vai sempre ao modelo)
// ---------------------------------------------------------------------------

// O material oficial da prova (o Guia do Scrum) também fica na âncora: é a fonte de autoridade do curso.
export const ANCORA_CURSO = /INSTRU[ÇC][ÕO]ES DO AGENTE|AULA ANTERIOR|Resumo da Sess|RESUMO COMPLETO|DETALHES DA TRANSCRI|TREINO DO MENTOR|MATERIAL OFICIAL|\[ÂNCORA\]|\[ANCORA\]/i;

export function ancoraDoTexto(texto, regra = ANCORA_CURSO) {
  return dividirSecoes(texto)
    .filter((s) => regra.test(s.titulo))
    .map((s) => `# ${s.titulo}\n\n${s.corpo}`)
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Memória que só cresce (e-mails, atas): acrescenta uma seção sem reindexar a coleção inteira.
// ---------------------------------------------------------------------------
export async function adicionarSecao(env, colecao, titulo, corpo, { origem = null, chave = null } = {}) {
  const fts = await garantirConhecimento(env);
  const h = chave ? await sha(`chave:${chave}`) : await sha(`${titulo}\n${corpo}`);
  const ja = await env.DB.prepare("SELECT id FROM kb_secoes WHERE colecao = ? AND hash = ?").bind(colecao, h).first();
  if (ja) return { novo: false, secao_id: ja.id };
  const ordem = ((await env.DB.prepare("SELECT MAX(ordem) AS m FROM kb_secoes WHERE colecao = ?").bind(colecao).first())?.m ?? -1) + 1;
  const ins = await env.DB.prepare("INSERT INTO kb_secoes (colecao, titulo, hash, ancora, ordem, tamanho, origem, atualizado_em) VALUES (?, ?, ?, 0, ?, ?, ?, ?)")
    .bind(colecao, String(titulo).slice(0, 300), h, ordem, String(corpo).length, origem, new Date().toISOString()).run();
  const secaoId = ins.meta.last_row_id;
  const trechos = dividirTrechos(String(titulo), String(corpo));
  const lote = trechos.map((t, i) => env.DB.prepare("INSERT INTO kb_trechos (secao_id, colecao, ordem, titulo, texto) VALUES (?, ?, ?, ?, ?)").bind(secaoId, colecao, i, t.titulo.slice(0, 400), t.texto));
  for (let i = 0; i < lote.length; i += 50) await env.DB.batch(lote.slice(i, i + 50));
  if (fts) await env.DB.prepare("INSERT INTO kb_fts (texto, titulo, colecao, trecho_id) SELECT texto, titulo, colecao, id FROM kb_trechos WHERE secao_id = ?").bind(secaoId).run();
  await completarVetores(env, colecao, 60);
  const tot = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(emb IS NOT NULL) AS v, (SELECT COUNT(*) FROM kb_secoes WHERE colecao = ?) AS s FROM kb_trechos WHERE colecao = ?").bind(colecao, colecao).first();
  await env.DB.prepare(
    `INSERT INTO kb_colecoes (colecao, fonte_hash, versao, secoes, trechos, com_vetor, atualizado_em) VALUES (?, 'incremental', ?, ?, ?, ?, ?)
     ON CONFLICT(colecao) DO UPDATE SET versao = excluded.versao, secoes = excluded.secoes, trechos = excluded.trechos, com_vetor = excluded.com_vetor, atualizado_em = excluded.atualizado_em`
  ).bind(colecao, await sha(`${colecao}:${tot?.n}:${tot?.v}:${Date.now()}`), tot?.s || 0, tot?.n || 0, tot?.v || 0, new Date().toISOString()).run();
  return { novo: true, secao_id: secaoId, trechos: trechos.length };
}

// Busca em várias coleções e junta os resultados (por exemplo, base do Dante + memória do Dante).
export async function buscarEmVarias(env, colecoes, consulta, opcoes = {}) {
  const partes = [];
  for (const c of colecoes) {
    const r = await buscar(env, c, consulta, { ...opcoes, k: opcoes.k || 6 }).catch(() => ({ texto: "" }));
    if (r.texto) partes.push(r.texto);
  }
  return partes.join("\n\n");
}
