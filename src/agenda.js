// Agenda do Gino (Google Agenda, endereço privado em formato iCal): lista os próximos compromissos
// com link de reunião, para o painel levar o Dante com um clique.

const TZ_PADRAO = "America/Sao_Paulo";

function desdobrar(ics) {
  return String(ics).replace(/\r\n/g, "\n").replace(/\n[ \t]/g, "");
}

function lerPropriedade(linha) {
  const i = linha.indexOf(":");
  if (i < 0) return null;
  const esquerda = linha.slice(0, i);
  const valor = linha.slice(i + 1);
  const [nome, ...params] = esquerda.split(";");
  const p = {};
  for (const x of params) {
    const [k, v] = x.split("=");
    if (k) p[k.toUpperCase()] = (v || "").replace(/^"|"$/g, "");
  }
  return { nome: nome.toUpperCase(), params: p, valor };
}

function texto(v) {
  return String(v || "").replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

// Converte data e hora "de parede" num fuso para o instante em UTC.
function instanteNoFuso(ano, mes, dia, h, mi, s, tz) {
  const palpite = Date.UTC(ano, mes - 1, dia, h, mi, s);
  const partes = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(palpite))
    .reduce((o, p) => ((o[p.type] = p.value), o), {});
  const comoParede = Date.UTC(+partes.year, +partes.month - 1, +partes.day, +partes.hour, +partes.minute, +partes.second);
  return palpite - (comoParede - palpite);
}

function lerData(prop, tzCalendario) {
  if (!prop) return null;
  const v = prop.valor.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, a, mo, d, h, mi, s, z] = m;
  if (!h) return { ms: instanteNoFuso(+a, +mo, +d, 0, 0, 0, tzCalendario), diaInteiro: true };
  if (z) return { ms: Date.UTC(+a, +mo - 1, +d, +h, +mi, +s), diaInteiro: false };
  return { ms: instanteNoFuso(+a, +mo, +d, +h, +mi, +s, prop.params.TZID || tzCalendario), diaInteiro: false };
}

const DIAS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

// Expande repetições simples (diária, semanal e mensal no mesmo dia) dentro da janela.
function ocorrencias(ev, de, ate, tz) {
  const dur = ev.fim ? ev.fim - ev.inicio : 3600000;
  if (!ev.rrule) return ev.inicio < ate && ev.inicio + dur > de ? [ev.inicio] : [];
  const r = Object.fromEntries(ev.rrule.split(";").map((x) => x.split("=")));
  const freq = r.FREQ;
  const intervalo = Number(r.INTERVAL || 1);
  const ateRegra = r.UNTIL ? lerData({ valor: r.UNTIL, params: {} }, tz)?.ms : Infinity;
  const maxCount = r.COUNT ? Number(r.COUNT) : Infinity;
  const exdatas = new Set(ev.exdatas);
  const saida = [];
  const passo = 86400000;
  let n = 0;
  const inicioDia = ev.inicio;
  const byday = r.BYDAY ? r.BYDAY.split(",").map((d) => DIAS[d.slice(-2)]) : null;
  // Percorre dia a dia a partir do início do evento (limite de 2 anos para não girar à toa).
  const limite = Math.min(ate, ateRegra === Infinity ? ate : ateRegra + 1);
  for (let t = inicioDia, i = 0; t <= limite && i < 800; t += passo, i++) {
    const diasDesde = Math.round((t - inicioDia) / passo);
    let vale = false;
    const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", day: "numeric" }).formatToParts(new Date(t)).reduce((o, p) => ((o[p.type] = p.value), o), {});
    const diaSemana = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[fmt.weekday];
    if (freq === "DAILY") vale = diasDesde % intervalo === 0;
    else if (freq === "WEEKLY") {
      const semanas = Math.floor(diasDesde / 7);
      vale = semanas % intervalo === 0 && (byday ? byday.includes(diaSemana) : diasDesde % 7 === 0);
    } else if (freq === "MONTHLY") {
      const diaIni = new Intl.DateTimeFormat("en-US", { timeZone: tz, day: "numeric" }).format(new Date(inicioDia));
      vale = fmt.day === diaIni;
    } else if (diasDesde === 0) vale = true;
    if (!vale) continue;
    n++;
    if (n > maxCount) break;
    if (exdatas.has(t)) continue;
    if (t < ate && t + dur > de) saida.push(t);
  }
  return saida;
}

const RE_LINK = /(https?:\/\/(?:[\w-]+\.)?zoom\.us\/(?:j|w|my)\/[^\s"<>\\]+|https?:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}[^\s"<>\\]*|https?:\/\/teams\.(?:microsoft|live)\.com\/[^\s"<>\\]+)/i;

export function lerAgenda(ics, { de = Date.now() - 3600000, ate = Date.now() + 14 * 86400000 } = {}) {
  const linhas = desdobrar(ics).split("\n");
  let tz = TZ_PADRAO;
  const eventos = [];
  let atual = null;
  for (const l of linhas) {
    if (l.startsWith("X-WR-TIMEZONE:")) tz = l.slice(14).trim() || tz;
    if (l === "BEGIN:VEVENT") { atual = { props: {}, exdatas: [] }; continue; }
    if (l === "END:VEVENT") { if (atual) eventos.push(atual); atual = null; continue; }
    if (!atual) continue;
    const p = lerPropriedade(l);
    if (!p) continue;
    if (p.nome === "EXDATE") {
      for (const v of p.valor.split(",")) { const d = lerData({ valor: v, params: p.params }, tz); if (d) atual.exdatas.push(d.ms); }
    } else atual.props[p.nome] = p;
  }
  // Exceções de eventos recorrentes (RECURRENCE-ID) substituem a ocorrência original.
  const substitutas = new Map();
  for (const e of eventos) {
    if (e.props["RECURRENCE-ID"]) {
      const rid = lerData(e.props["RECURRENCE-ID"], tz);
      if (rid) substitutas.set(`${e.props.UID?.valor}|${rid.ms}`, true);
    }
  }
  const saida = [];
  for (const e of eventos) {
    if ((e.props.STATUS?.valor || "").toUpperCase() === "CANCELLED") continue;
    const ini = lerData(e.props.DTSTART, tz);
    if (!ini || ini.diaInteiro) continue;
    const fim = lerData(e.props.DTEND, tz);
    const uid = e.props.UID?.valor || "";
    const titulo = texto(e.props.SUMMARY?.valor) || "(sem título)";
    const local = texto(e.props.LOCATION?.valor);
    const descricao = texto(e.props.DESCRIPTION?.valor);
    const conf = texto(e.props["X-GOOGLE-CONFERENCE"]?.valor);
    const link = (conf.match(RE_LINK) || local.match(RE_LINK) || descricao.match(RE_LINK) || [])[0] || null;
    const base = { inicio: ini.ms, fim: fim?.ms || ini.ms + 3600000, rrule: e.props["RECURRENCE-ID"] ? null : e.props.RRULE?.valor, exdatas: e.exdatas };
    for (const t of ocorrencias(base, de, ate, tz)) {
      if (!e.props["RECURRENCE-ID"] && base.rrule && substitutas.has(`${uid}|${t}`)) continue;
      saida.push({
        uid,
        inicio: new Date(t).toISOString(),
        fim: new Date(t + (base.fim - base.inicio)).toISOString(),
        titulo,
        link: link ? link.replace(/[).,;]+$/, "") : null,
        descricao: descricao.slice(0, 4000),
        local: local.slice(0, 300),
      });
    }
  }
  saida.sort((a, b) => a.inicio.localeCompare(b.inicio));
  return saida;
}
