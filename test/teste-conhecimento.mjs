// Teste local do módulo de conhecimento: fatiamento, índice FTS5, busca e âncora.
// Uso: node test/teste-conhecimento.mjs
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { dividirSecoes, dividirTrechos, indexarColecao, buscar, ancoraDoTexto, ANCORA_CURSO, perguntaAmpla, termosDaConsulta, estadoColecao } from "../src/conhecimento.js";

const db = new DatabaseSync(":memory:");
class Stmt {
  constructor(sql) { this.sql = sql; this.args = []; }
  bind(...a) { this.args = a.map((v) => (v === undefined ? null : v instanceof ArrayBuffer ? new Uint8Array(v) : v)); return this; }
  async run() { const r = db.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
  async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
}
const env = { DB: { prepare: (s) => new Stmt(s), batch: async (ss) => { const r = []; for (const x of ss) r.push(await x.run()); return r; } } };

// Vetores falsos (bag of words em 64 dimensões), para exercitar o caminho dos vetores sem a Cloudflare.
const envComAI = {
  DB: env.DB,
  AI: {
    async run(_m, { text }) {
      return { data: text.map((t) => { const v = new Array(64).fill(0); for (const w of t.toLowerCase().split(/\W+/)) if (w) v[[...w].reduce((a, c) => a + c.charCodeAt(0), 0) % 64] += 1; return v; }) };
    },
  },
};

const caderno = `# INSTRUÇÕES DO AGENTE · Curso X
## Quem você é
Você é o mentor do curso. Nunca corrija o professor em público.

# ARQUIVO 05_Base.md

# Base de conhecimento · Encontro 1
## Os três tipos de problema
Conhecido, conhecível e incognoscível. A pergunta-teste: se eu tivesse o dinheiro e os melhores especialistas, conseguiria escrever a solução hoje?

## PDCA e DCAP
No DCAP a execução orienta o plano: Do, Check, Act, Plan.

# MATERIAL OFICIAL: O Guia do Scrum 2020
## Sprint Review
A Sprint Review dura no máximo quatro horas para uma Sprint de um mês. O Incremento é inspecionado pelos stakeholders.

## Sprint Retrospective
A Sprint Retrospective dura no máximo três horas para uma Sprint de um mês.

${"## Transcrição longa\n" + "O professor falou sobre o Product Owner e o valor do produto. ".repeat(80)}

# AULA ANTERIOR: resumo do Encontro 2
O Product Owner é uma pessoa, nunca um comitê.
`;

const secoes = dividirSecoes(caderno);
assert.equal(secoes.length, 4, "quatro seções (o cabeçalho ARQUIVO vazio se junta à seguinte)");
assert.equal(secoes[1].origem, "ARQUIVO 05_Base.md");
const trs = dividirTrechos(secoes[2].titulo, secoes[2].corpo);
assert.ok(trs.length >= 3, "a transcrição longa vira vários trechos");
assert.ok(trs.every((t) => t.texto.length <= 2100), "nenhum trecho passa muito do alvo");
assert.ok(trs.some((t) => t.titulo.includes("> Sprint Review")), "trecho leva o subtítulo");

const r = await indexarColecao(env, "curso:1", caderno, { ehAncora: (t) => ANCORA_CURSO.test(t) });
assert.equal(r.secoes, 4);
assert.ok(r.trechos > 4);

// busca por palavras: a pergunta sobre a duração da review traz o trecho do Guia
const b1 = await buscar(env, "curso:1", "Quanto tempo dura a Sprint Review?");
assert.ok(b1.trechos.length, "achou trechos");
assert.match(b1.trechos[0].titulo + b1.texto, /Sprint Review/);
assert.ok(!/AULA ANTERIOR/.test(b1.texto), "a âncora não volta como trecho (já está no prompt)");

// acento e caixa não atrapalham
const b2 = await buscar(env, "curso:1", "o que é INCOGNOSCIVEL");
assert.match(b2.texto, /incognoscível/);

// âncora: instruções e resumos, sem o Guia
const anc = ancoraDoTexto(caderno);
assert.match(anc, /INSTRUÇÕES DO AGENTE/);
assert.match(anc, /AULA ANTERIOR/);
assert.ok(!/Guia do Scrum/.test(anc));

// reindexar o mesmo texto não duplica nada; mudar uma seção só refaz essa seção
const r2 = await indexarColecao(env, "curso:1", caderno, { ehAncora: (t) => ANCORA_CURSO.test(t) });
assert.equal(r2.novosTrechos, 0);
const r3 = await indexarColecao(env, "curso:1", caderno.replace("quatro horas", "4 horas"), { ehAncora: (t) => ANCORA_CURSO.test(t) });
assert.ok(r3.novasSecoes === 1 && r3.trechos === r.trechos);
const est = await estadoColecao(env, "curso:1");
assert.equal(est.trechos, r.trechos);

// vetores (com AI simulada): indexação gera emb e a busca usa as duas listas
const rv = await indexarColecao(envComAI, "curso:2", caderno, { ehAncora: (t) => ANCORA_CURSO.test(t) });
assert.equal(rv.comVetor, rv.trechos, "todos os trechos com vetor");
const bv = await buscar(envComAI, "curso:2", "duração da retrospectiva");
assert.equal(bv.metodos, 2, "busca híbrida: palavras + vetores");
assert.match(bv.texto, /Retrospective/);

assert.ok(perguntaAmpla("O que vimos até agora no curso?"));
assert.ok(!perguntaAmpla("Quanto dura a Daily?"));
assert.deepEqual(termosDaConsulta("Qual é a duração da Sprint Review?"), ["duracao", "sprint", "review"]);

console.log("Conhecimento ok:", r.trechos, "trechos;", b1.trechos.map((t) => t.titulo).slice(0, 3).join(" | "));
