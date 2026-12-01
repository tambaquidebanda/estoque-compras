// ═══════════════════════════════════════════════════════════════════════════
// PRECIFICAÇÃO (24/11/2026)
//
// O que lê (nada de número chumbado):
//   est_produtos        VENDA ativos: custo_comp, preco_venda, categoria (= grupo),
//                       foto_url e is_revenda (estas duas só depois do SQL_PRECIFICACAO.sql)
//   est_fichas_tecnicas quem tem ficha ativa (com ficha, custo_comp já é o custo da porção)
//   vw_faturamento_dia  faturamento do PDV por unidade (Centro = salão, P10 = delivery)
//
// O que grava:
//   inv_configuracoes['precificacao_config']  todas as escolhas da tela (composição,
//                       grupos por canal, produtos ocultos, iscas, preços propostos)
//   est_produtos.preco_venda  SÓ no "Já mudei no PDV". preco_venda é o espelho do preço
//                       de tabela do iComanda e outros relatórios (Saúde das Fichas, CMV)
//                       leem esse campo: preço que ainda é estudo fica como "proposto".
//
// Regras de segurança da lista:
//   grupo novo entra DESLIGADO nos dois canais; produto novo entra OCULTO nos dois.
//   Só aparecem depois que alguém liga na aba Configuração.
//
// A conta (a "alma" das planilhas do salão e do delivery):
//   Salão     mínimo = custo × markup,  markup = 1 ÷ (1 − variáveis − fixo − lucro)
//   Delivery  mínimo próprio = custo ÷ (1 − fixo − cartão/imposto − lucro)
//             iFood  = (próprio + próprio × coef) ÷ (1 − comissão) = próprio × multiplicador
//             coef   = (entrega grátis + Campanha Inteligente) ÷ ticket médio
//             O preço do PDV no delivery É o preço do iFood (26/11: 3.572 pedidos iFood x 53 do
//             Cardápio Web em 30 dias, um preço só por produto no iComanda). Então o card compara
//             o PDV com o MÍNIMO DO iFOOD (mínimo próprio × multiplicador). Produto marcado como
//             "app próprio" (Cliente Fiel: sem comissão do iFood) compara com o mínimo próprio.
//   Revenda   mínimo = custo ÷ CMV alvo (0,40 → markup 2,5), nos dois canais
//   Cenário conservador (01/12): fixo no faturamento mínimo + insumo no maior preço pago em 90
//             dias. Conta de tela, ver "cenário conservador" mais abaixo.
// ═══════════════════════════════════════════════════════════════════════════

const _PC_CFG = 'precificacao_config';
const _PC_CORTESIA = 0.02;   // R$ 0,01 = comp de músico/guia/cantor: não é preço de verdade
const _PC_CANAIS = ['salao', 'deliv'];
const _PC_NOME_CANAL = { salao: 'Salão', deliv: 'Delivery' };
// Painel de composição aberto por padrão (markup, CMV alvo e a conta ficam à vista).
function _pcCompPref() { try { return localStorage.getItem('pc-comp-fechado') !== '1'; } catch (e) { return true; } }

const _pc = {
  cfg: null,
  sets: null,
  prods: [],
  porId: new Map(),
  grupos: [],           // grupos que têm produto VENDA (índice usado nos botões da Configuração)
  chips: [],            // grupos mostrados nos chips da aba Preços (índice usado nos chips)
  colsOk: true,         // foto_url / is_revenda existem no banco?
  canal: 'salao',
  aba: 'precos',
  busca: '',
  sit: 'todos',
  ordem: 'nome',
  filtroSecao: null,     // chips da aba Preços: uma seção (id ou '__sem') e, dentro dela, um grupo
  filtroGrupo: null,
  cfgSel: null,          // Configuração › seções: grupo escolhido para mover com clique (sem arrastar)
  pdvIds: null,          // produto_id -> ids do iComanda (pdv_map mapeado), lido ao exportar o PDF
  compAberta: _pcCompPref(),
  abertosCfg: new Set(),
  fat: null,
  carregando: null,
  erro: null,
};

// ── configuração ────────────────────────────────────────────────────────────
// Valores iniciais da composição = planilhas antigas (o Wagner avisou que estão
// desatualizados). Ficam editáveis na tela; o fixo real sai da aba Despesas.
function _pcPadrao() {
  return {
    salao: { imp: 4.8, com: 0, tax: 3.0, var: 2.6, fix: 56.9, luc: 6.7 },
    deliv: { fix: 26.9, var: 0, ci: 8.3, com: 13.1, luc: 30, eg: 10, fg: 5, tk: 72.73 },
    revcmv: 40,
    grupos: {},                         // nome -> { salao, deliv }; fora daqui = grupo novo = desligado
    conhecidos: [],                     // produto_id já revisados; fora daqui = novo = oculto
    ocultos: { salao: [], deliv: [] },  // produto_id escondidos de propósito, por canal
    isca: { salao: [], deliv: [] },     // abaixo do mínimo de propósito, por canal
    appProprio: null,                   // produto_id vendidos no app próprio (delivery sem iFood); null = nunca marcado
    proposto: {},                       // produto_id -> preço em estudo (um preço por produto, igual ao PDV)
    secoes: _pcSecoesPadrao(),          // canal -> [{ id, nome, grupos: [nome do grupo do cadastro] }]
    // cenário conservador: faturamento mínimo / mês (null = menor mês); contas de "fora da operação"
    // que o lucro tem que pagar (nome -> true/false; fora daqui = padrão pelo nome); extra = R$/mês a mais
    cons: { salao: null, deliv: null, contas: {}, extra: 0 },
    iniciado: false,
    avisoInicial: false,
  };
}

function _pcMesclar(v) {
  const p = _pcPadrao();
  v = v || {};
  const porCanal = (x, base) => Array.isArray(x) ? { salao: [...x], deliv: [...x] }
    : { salao: [...(x?.salao || base.salao)], deliv: [...(x?.deliv || base.deliv)] };
  const nums = (o, base) => { const r = { ...base }; Object.keys(base).forEach(k => { const n = Number(o?.[k]); if (isFinite(n)) r[k] = n; }); return r; };
  return {
    ...p, ...v,
    salao: nums(v.salao, p.salao),
    deliv: nums(v.deliv, p.deliv),
    revcmv: isFinite(Number(v.revcmv)) && Number(v.revcmv) > 0 ? Number(v.revcmv) : p.revcmv,
    grupos: { ...(v.grupos || {}) },
    conhecidos: [...(v.conhecidos || [])],
    ocultos: porCanal(v.ocultos, p.ocultos),
    isca: porCanal(v.isca, p.isca),
    appProprio: Array.isArray(v.appProprio) ? [...v.appProprio] : null,
    proposto: { ...(v.proposto || {}) },
    secoes: _pcMesclarSecoes(v.secoes),
    cons: { salao: Number(v.cons?.salao) > 0 ? Number(v.cons.salao) : null, deliv: Number(v.cons?.deliv) > 0 ? Number(v.cons.deliv) : null,
            contas: { ...(v.cons?.contas || {}) }, extra: Number(v.cons?.extra) > 0 ? Number(v.cons.extra) : 0 },
  };
}

// Seções do cardápio (o "grupo de cima"): cada canal tem as suas, e cada grupo do cadastro
// fica em no máximo uma seção por canal. Grupo fora de seção aparece em "Sem seção".
const _PC_SECOES_PADRAO = {
  salao: ['Entradas', 'Guarnições', 'Pratos', 'Bebidas', 'Sobremesas', 'Happy Hour'],
  deliv: ['Pratos', 'Bebidas', 'Guarnições', 'Sobremesas'],
};
function _pcSecoesPadrao() {
  const r = {};
  _PC_CANAIS.forEach(ch => { r[ch] = _PC_SECOES_PADRAO[ch].map((nome, i) => ({ id: ch[0] + (i + 1), nome, grupos: [] })); });
  return r;
}
function _pcMesclarSecoes(v) {
  const p = _pcSecoesPadrao(), r = {};
  _PC_CANAIS.forEach(ch => {
    const lista = Array.isArray(v?.[ch]) ? v[ch] : p[ch];
    const vistos = new Set();
    r[ch] = lista.filter(x => x && x.id && x.nome).map(x => ({
      id: String(x.id), nome: String(x.nome),
      grupos: (Array.isArray(x.grupos) ? x.grupos : []).filter(g => !vistos.has(g) && vistos.add(g)),
    }));
  });
  return r;
}
function _pcSecaoDe(g, canal = _pc.canal) { return _pc.cfg.secoes[canal].find(x => x.grupos.includes(g)) || null; }


// Sugestão do primeiro acesso, pelos nomes reais dos grupos (revisável na Configuração).
function _pcPadraoGrupo(nome) {
  const n = norm(nome);
  if (/cantor|sunset|funcionario|roteros|boi (caprichoso|garantido)|semana santa|acoes operacionais|happy hour|lojinha|raizes do norte/.test(n))
    return { salao: false, deliv: false };                 // cortesia, refeição da equipe, evento, promoção, loja
  if (/ifood|delivery|pq10|parque 10/.test(n)) return { salao: false, deliv: true };
  if (/chopp|dose|drink|caipi|cerveja|extras bar|cafe/.test(n)) return { salao: true, deliv: false };
  return { salao: true, deliv: true };
}

function _pcAplicarInicio(c) {
  _pc.grupos.forEach(g => { if (!c.grupos[g]) c.grupos[g] = _pcPadraoGrupo(g); });
  c.conhecidos = _pc.prods.map(p => p.id);
  const semPreco = _pc.prods.filter(p => !(p.preco_venda > _PC_CORTESIA)).map(p => p.id);
  const soDeliv  = _pc.prods.filter(p => /delivery|ifood/.test(norm(p.nome))).map(p => p.id);
  c.ocultos = { salao: [...new Set([...semPreco, ...soDeliv])], deliv: [...semPreco] };
  c.iniciado = true;
  c.avisoInicial = true;
}

// Sugestão até alguém marcar à mão: o Cliente Fiel é o app próprio (26/11, Wagner).
const _pcAppPadrao = () => _pc.prods.filter(p => /cliente fiel/.test(norm(p.nome))).map(p => p.id);
function _pcIndexar() {
  const c = _pc.cfg;
  _pc.sets = {
    conhecidos: new Set(c.conhecidos),
    ocultos: { salao: new Set(c.ocultos.salao), deliv: new Set(c.ocultos.deliv) },
    isca: { salao: new Set(c.isca.salao), deliv: new Set(c.isca.deliv) },
    appProprio: new Set(c.appProprio ?? _pcAppPadrao()),
  };
}

// ── formatos ────────────────────────────────────────────────────────────────
const _pcNum = (v, d = 2) => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const _pcPct = v => (v == null || !isFinite(v) ? '—' : _pcNum(v, 1) + '%');
function _pcLerNum(s) {
  s = String(s ?? '').trim().replace(/[^\d,.-]/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const v = parseFloat(s);
  return isFinite(v) ? v : NaN;
}
// Arredonda PARA CIMA no próximo ",90" (nunca abaixo do mínimo).
function _pcSnap90(m) {
  let c = Math.floor(m) + 0.90;
  if (c < m - 1e-9) c = Math.floor(m) + 1.90;
  return Math.round(c * 100) / 100;
}
function _pcHue(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }
function _pcGrad(nome) { const h = _pcHue(nome); return `linear-gradient(135deg,hsl(${h} 42% 40%),hsl(${(h + 28) % 360} 45% 27%))`; }
function _pcIniciais(nome) {
  const ps = String(nome || '').split(/[\s\-/]+/).filter(w => w && !/^(de|da|do|das|dos|e|com|a|o)$/i.test(w));
  return ((ps[0]?.[0] || '') + (ps[1]?.[0] || '')).toUpperCase() || '?';
}
const _pcUrlCss = u => encodeURI(u).replace(/'/g, '%27');

// ── leitura ─────────────────────────────────────────────────────────────────
// Paginado e SEM engolir erro (o _fetchAllPaged do app.js devolve lista vazia se der erro).
async function _pcPaginado(tabela, colunas, filtro) {
  const PAGE = 1000;
  let todos = [], from = 0;
  for (;;) {
    let q = sb.from(tabela).select(colunas).range(from, from + PAGE - 1);
    if (filtro) q = filtro(q);
    const { data, error } = await q;
    if (error) throw error;
    todos = todos.concat(data || []);
    if (!data || data.length < PAGE) return todos;
    from += PAGE;
  }
}

async function _pcLerProdutos() {
  const base = 'id,nome,categoria,custo_comp,preco_venda,fator_conversao,perda';
  const filtro = q => q.eq('tipo', 'VENDA').eq('ativo', true).order('nome').order('id');
  try {
    const r = await _pcPaginado('est_produtos', base + ',foto_url,is_revenda', filtro);
    _pc.colsOk = true;
    return r;
  } catch (e) {
    if (!/foto_url|is_revenda|column/i.test(e?.message || '')) throw e;
    _pc.colsOk = false;               // SQL_PRECIFICACAO.sql ainda não rodou: segue sem foto/revenda
    return _pcPaginado('est_produtos', base, filtro);
  }
}

async function _pcLerFichas() {
  const r = await _pcPaginado('est_fichas_tecnicas', 'produto_id', q => q.eq('ativo', true).order('id'));
  return new Set(r.map(x => x.produto_id));
}

async function _pcLerConfig() {
  const { data, error } = await sb.from('inv_configuracoes').select('valor').eq('chave', _PC_CFG).maybeSingle();
  if (error) throw error;
  return data?.valor || null;
}

// Grava lendo ANTES o que está no banco e aplicando só a mudança: duas pessoas mexendo
// em coisas diferentes não apagam a alteração uma da outra. Só toca a chave da Precificação.
async function _pcSalvar(mudar) {
  try {
    if (!await _garantirSessao()) return false;
    const atual = _pcMesclar(await _pcLerConfig());
    mudar(atual);
    const { error } = await sb.from('inv_configuracoes').upsert({ chave: _PC_CFG, valor: atual }, { onConflict: 'chave' });
    if (error) throw error;
    _pc.cfg = atual;
    _pcIndexar();
    return true;
  } catch (e) {
    toast(_msgErroBanco(e), 'erro');
    return false;
  }
}

function _pcMontarProdutos(lista, fichas) {
  _pc.prods = lista.map(p => {
    const ficha = fichas.has(p.id);
    const fator = Number(p.fator_conversao) || 1, perda = Number(p.perda) || 0;
    const bruto = Number(p.custo_comp) || 0;
    // Com ficha, custo_comp é o custo da porção (a ficha grava). Sem ficha é o custo de
    // COMPRA: vira custo de uso pela conversão e pela perda (= "Custo Efetivo" do cadastro).
    const custo = ficha ? bruto : (perda < 100 ? bruto / fator / (1 - perda / 100) : 0);
    return {
      id: p.id, nome: p.nome, foto_url: p.foto_url || null,
      preco_venda: Number(p.preco_venda) || 0,
      _ficha: ficha, _custo: custo, _rev: p.is_revenda === true,
      _grupo: String(p.categoria || '').trim() || 'Sem grupo',
    };
  });
  _pc.porId = new Map(_pc.prods.map(p => [p.id, p]));
  _pc.grupos = [...new Set(_pc.prods.map(p => p._grupo))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

async function carregarPrecificacao() {
  if (!_temAcessoPrecif()) return;
  document.getElementById('nav-precificacao')?.classList.add('ativo');
  if (_pc.carregando) return _pc.carregando;
  if (!_pc.cfg) document.getElementById('pc-cards').innerHTML = '<div class="pc-vazio">Carregando produtos, fichas e preços…</div>';
  _pc.carregando = (async () => {
    try {
      const [prods, fichas, cfgBanco] = await Promise.all([_pcLerProdutos(), _pcLerFichas(), _pcLerConfig()]);
      _pcMontarProdutos(prods, fichas);
      _pc.cfg = _pcMesclar(cfgBanco);
      if (!_pc.cfg.iniciado) {
        const ok = await _pcSalvar(c => { if (!c.iniciado) _pcAplicarInicio(c); });
        if (!ok || !_pc.cfg.iniciado) _pcAplicarInicio(_pc.cfg);   // sem gravar, a tela funciona na memória
      }
      _pcIndexar();
      _pc.fat = null;                 // faturamento relido quando abrir Despesas
      _pcCons.pronto = false;         // custos novos: o cenário conservador refaz as fichas
      _pc.erro = null;
    } catch (e) {
      console.error('precificação:', e);
      _pc.erro = e;
    } finally {
      _pc.carregando = null;
    }
    _pcRender();
  })();
  return _pc.carregando;
}

function pcLimpar() {
  Object.assign(_pc, { cfg: null, sets: null, prods: [], porId: new Map(), grupos: [], chips: [], fat: null, erro: null,
                       busca: '', sit: 'todos', ordem: 'nome', compAberta: _pcCompPref(),
                       filtroSecao: null, filtroGrupo: null, cfgSel: null, pdvIds: null });
  _pc.abertosCfg.clear();
  _pcReaj.aberto = false;
  document.getElementById('pc-reaj')?.classList.add('d-none');
  Object.assign(_pcCons, { aberto: false, pronto: false, erro: null, info: null });
  document.getElementById('pc-cons')?.classList.add('d-none');
  ['pc-kpis', 'pc-cards', 'pc-grupos', 'pc-sit', 'pc-comp', 'pc-aviso', 'pc-view-despesas', 'pc-view-config', 'pc-comp-chip']
    .forEach(id => { const e = document.getElementById(id); if (e) e.innerHTML = ''; });
  const b = document.getElementById('pc-busca');
  if (b) b.value = '';
}

// ── regras ──────────────────────────────────────────────────────────────────
function _pcGrupoNoCanal(g, canal = _pc.canal) { return _pc.cfg.grupos[g]?.[canal] === true; }
function _pcProdNoCanal(p, canal = _pc.canal) { return _pc.sets.conhecidos.has(p.id) && !_pc.sets.ocultos[canal].has(p.id); }
function _pcNoCanal(p, canal = _pc.canal) { return _pcGrupoNoCanal(p._grupo, canal) && _pcProdNoCanal(p, canal); }
function _pcPreco(p) {
  const v = Number(_pc.cfg.proposto[p.id]);
  return v > 0 && Math.abs(v - p.preco_venda) >= 0.005 ? v : p.preco_venda;
}
function _pcTemProposta(p) { return _pcPreco(p) !== p.preco_venda; }

// Preço do iFood = próprio × este número (null se a comissão for 100% ou mais).
function _pcMultApp(d) {
  const coef = d.tk > 0 ? (d.eg + d.fg) / d.tk : 0;
  return d.com < 100 ? (1 + coef) / (1 - d.com / 100) : null;
}
// modo: 'normal' | 'cons' (cenário conservador); sem modo = o que está ligado na tela.
function _pcCalc(p, preco, canal = _pc.canal, modo) {
  const c = _pc.cfg, P = preco, cons = _pcModo(modo) === 'cons';
  const custo = cons && p._custoCons != null ? p._custoCons : p._custo;
  const comp = _pcCompEf(canal, modo);
  const rcmv = c.revcmv / 100;
  let minimo, mc = null, eg = null, ci = null, com$ = null, outro = null, app = false, minProprio = null;
  if (canal === 'salao') {
    const s = comp, varTot = s.imp + s.com + s.tax + s.var;
    const base = (varTot + s.fix + s.luc) / 100;
    const mk = p._rev ? (rcmv > 0 ? 1 / rcmv : Infinity) : (base < 1 ? 1 / (1 - base) : Infinity);
    minimo = custo * mk;
    if (P > 0) mc = (1 - varTot / 100 - custo / P) * 100;
  } else {
    const d = comp, div = 1 - (d.fix + d.var + d.ci + d.luc) / 100;
    minProprio = p._rev ? (rcmv > 0 ? custo / rcmv : Infinity) : (div > 0 ? custo / div : Infinity);
    const mult = _pcMultApp(d);
    app = !!_pc.sets?.appProprio?.has(p.id);
    if (app) {
      // app próprio (Cliente Fiel): sem comissão, entrega e campanha do iFood
      minimo = minProprio;
      if (P > 0 && mult) outro = P * mult;                    // quanto seria no iFood
    } else {
      // preço do PDV = preço do iFood
      minimo = mult ? minProprio * mult : Infinity;
      if (P > 0 && mult) {
        const pp = P / mult;                                  // próprio equivalente
        outro = pp;
        eg = d.tk > 0 ? pp * d.eg / d.tk : 0;
        ci = d.tk > 0 ? pp * d.fg / d.tk : 0;
        com$ = P * d.com / 100;
      }
    }
  }
  const semCusto = !(custo > 0), semPreco = !(P > 0);
  const cmv = !semCusto && !semPreco ? custo / P * 100 : null;
  const adic = !semCusto && !semPreco && isFinite(minimo) ? (P - minimo) / P * 100 : null;
  return { custo, preco: P, minimo, minProprio, cmv, adic, mc, eg, ci, com: com$, outro, app, semCusto, semPreco };
}

function _pcStatus(p, k, canal = _pc.canal) {
  if (k.semCusto) return { cls: 'sem', txt: 'Sem custo — conferir ficha', grupo: 'sem' };
  if (k.semPreco) return { cls: 'sem', txt: 'Sem preço no PDV', grupo: 'sem' };
  if (k.adic >= 0) return { cls: 'ok', txt: 'Na meta', grupo: 'meta' };
  if (_pc.sets.isca[canal].has(p.id)) return { cls: 'isca', txt: 'Prato-isca', grupo: 'isca' };
  if (k.adic >= -6) return { cls: 'lim', txt: 'No limite', grupo: 'aumento' };
  return { cls: 'mal', txt: 'Abaixo do mínimo', grupo: 'aumento' };
}

function _pcLista() {
  const q = norm(_pc.busca);
  let L = _pc.prods.filter(p => _pcNoCanal(p));
  L = L.filter(_pcPassaFiltro);
  if (q) L = L.filter(p => norm(p.nome).includes(q));
  const base = L.map(p => { const k = _pcCalc(p, _pcPreco(p)); return { p, k, st: _pcStatus(p, k) }; });
  let lista = base;
  if (_pc.sit === 'proposto') lista = base.filter(x => _pcTemProposta(x.p));
  else if (_pc.sit !== 'todos') lista = base.filter(x => x.st.grupo === _pc.sit);
  const ord = {
    abaixo:     (a, b) => (a.k.adic ?? 1e9) - (b.k.adic ?? 1e9),
    cmv:        (a, b) => (b.k.cmv ?? -1) - (a.k.cmv ?? -1),
    preco_desc: (a, b) => b.k.preco - a.k.preco,
    preco_asc:  (a, b) => a.k.preco - b.k.preco,
  }[_pc.ordem];
  if (ord) lista = [...lista].sort(ord);      // 'nome' já vem do banco em ordem de nome
  return { base, lista };
}

// ── tela: casca ─────────────────────────────────────────────────────────────
function _pcRender() {
  document.querySelectorAll('#pc-canais .plan-uni').forEach(b => {
    const on = b.dataset.canal === _pc.canal;
    b.classList.toggle('ativo', on); b.setAttribute('aria-selected', on);
  });
  document.querySelectorAll('#pc-abas .plan-modo').forEach(b => {
    const on = b.dataset.aba === _pc.aba;
    b.classList.toggle('ativo', on); b.setAttribute('aria-selected', on);
  });
  ['precos', 'despesas', 'config'].forEach(a =>
    document.getElementById('pc-view-' + a).classList.toggle('d-none', a !== _pc.aba));

  const aviso = document.getElementById('pc-aviso');
  if (!_pc.cfg) {
    aviso.innerHTML = _pc.erro
      ? `<div class="pc-aviso">Não foi possível carregar a Precificação: ${esc(_msgErroBanco(_pc.erro))}
           <button type="button" class="link" onclick="carregarPrecificacao()">Tentar de novo</button></div>` : '';
    document.getElementById('pc-cards').innerHTML = '';
    return;
  }
  _pcAviso();
  _pcSubs();
  if (_pc.aba === 'precos') _pcRenderPrecos();
  else if (_pc.aba === 'despesas') _pcRenderDespesas();
  else _pcRenderConfig();
}

function _pcNovos() {
  return {
    grupos: _pc.grupos.filter(g => !_pc.cfg.grupos[g]),
    prods: _pc.prods.filter(p => !_pc.sets.conhecidos.has(p.id)),
  };
}

function _pcAviso() {
  const partes = [];
  if (!_pc.colsOk)
    partes.push('Foto e “item de revenda” ainda não funcionam: falta rodar o <b>SQL_PRECIFICACAO.sql</b> no Supabase. O resto da tela já funciona.');
  if (_pc.cfg.avisoInicial)
    partes.push(`<b>Primeiro acesso.</b> Os grupos já vieram separados por canal como sugestão (iFood/Delivery/PQ10 → Delivery; bar → só Salão; cortesias, eventos e Happy Hour desligados). Produtos sem venda no PDV começam ocultos.
      <button type="button" class="link" onclick="pcAba('config')">Conferir na Configuração</button> ·
      <button type="button" class="link" onclick="pcFecharAvisoInicial()">Entendi</button>`);
  const n = _pcNovos();
  if (n.grupos.length || n.prods.length) {
    const t = [n.grupos.length ? `${n.grupos.length} grupo(s) novo(s)` : '', n.prods.length ? `${n.prods.length} produto(s) novo(s)` : ''].filter(Boolean).join(' e ');
    partes.push(`${t} no cadastro: ficam fora da precificação até você decidir. <button type="button" class="link" onclick="pcAba('config')">Revisar</button>`);
  }
  document.getElementById('pc-aviso').innerHTML = partes.map(t => `<div class="pc-aviso">${t}</div>`).join('');
}

function _pcSubs() {
  const n = _pc.prods.filter(p => _pcNoCanal(p)).length;
  document.getElementById('pc-aba-sub-precos').textContent = `${n} no ${_PC_NOME_CANAL[_pc.canal]}`;
  const nv = _pcNovos();
  const tot = nv.grupos.length + nv.prods.length;
  document.getElementById('pc-aba-sub-config').textContent = tot ? `${tot} para revisar` : 'grupos e produtos';
}

function pcCanal(canal) {
  if (!_PC_CANAIS.includes(canal) || _pc.canal === canal) return;
  _pc.canal = canal;
  _pc.filtroSecao = null; _pc.filtroGrupo = null; _pc.cfgSel = null;
  document.getElementById('pc-comp').dataset.canal = '';
  if (_pc.cfg) _pcRender();
}

function pcAba(aba) {
  _pc.aba = aba;
  if (_pc.cfg) _pcRender();
}

async function pcFecharAvisoInicial() {
  _pc.cfg.avisoInicial = false;
  _pcAviso();
  await _pcSalvar(c => { c.avisoInicial = false; });
}

// ── tela: Preços ────────────────────────────────────────────────────────────
function _pcRenderPrecos() {
  _pcChips();
  const { base, lista } = _pcLista();
  _pcKpis(base);
  _pcSitSeg(base);
  _pcCompChip();
  const painel = document.getElementById('pc-comp');
  painel.classList.toggle('d-none', !_pc.compAberta);
  if (_pc.compAberta && painel.dataset.canal !== _pc.canal) _pcCompPainel();
  else if (_pc.compAberta) _pcCompResumo();   // a linha do cenário conservador muda sem trocar de canal
  _pcReajPainel();
  if (_pcCons.ligado && !_pcCons.pronto && !_pcCons.carregando && !_pcCons.erro) _pcConsCarregar();
  _pcConsPainel();
  _pcRenderCards(lista);
  _pcAvisoFiltro(lista.length);
}

// Quando a situação ou a busca esconde produtos do grupo escolhido, diz quantos e oferece ver todos.
function _pcAvisoFiltro(nVis) {
  const sitLigada = _pc.sit !== 'todos', busca = (_pc.busca || '').trim();
  if (!sitLigada && !busca) return;
  const nGrupo = _pc.prods.filter(p => _pcNoCanal(p) && _pcPassaFiltro(p)).length;
  if (nVis >= nGrupo) return;
  const ROT = { aumento: 'Precisam de aumento', meta: 'Na meta', isca: 'Isca', proposto: 'Propostos' };
  const porque = [sitLigada ? `pela situação <b>${ROT[_pc.sit] || esc(_pc.sit)}</b>` : '', busca ? `pela busca <b>“${esc(busca)}”</b>` : ''].filter(Boolean).join(' e ');
  const onde = _pcFiltroRotulo();
  const div = document.createElement('div');
  div.className = 'pc-filtro-aviso';
  div.innerHTML = `Mostrando <b>${nVis}</b> de <b>${nGrupo}</b>${onde ? ` em ${esc(onde)}` : ''}. Os outros ${nGrupo - nVis} estão escondidos ${porque}.
    <button type="button" class="link" onclick="pcVerTodos()">Mostrar todos</button>`;
  document.getElementById('pc-cards').prepend(div);
}

function pcVerTodos() {
  _pc.sit = 'todos'; _pc.busca = '';
  const b = document.getElementById('pc-busca'); if (b) b.value = '';
  _pcRenderPrecos();
}

function _pcRenderCards(lista) {
  const el = document.getElementById('pc-cards');
  if (!lista.length) {
    const algumGrupo = _pc.grupos.some(g => _pcGrupoNoCanal(g));
    el.innerHTML = `<div class="pc-vazio">${algumGrupo
      ? 'Nenhum produto com esse filtro.'
      : `Nenhum grupo ligado no ${_PC_NOME_CANAL[_pc.canal]}. <button type="button" class="btn btn-link p-0 align-baseline" onclick="pcAba('config')">Ligar na Configuração</button>`}</div>`;
    return;
  }
  el.innerHTML = lista.map(x => _pcCardHTML(x.p)).join('');
  el.querySelectorAll('.pc-card').forEach(card => _pcPintar(card, _pc.porId.get(card.dataset.id)));
}

function _pcKpis(base) {
  const deliv = _pc.canal === 'deliv';
  const ok = base.filter(x => !x.k.semCusto && !x.k.semPreco);
  const media = f => (ok.length ? ok.reduce((s, x) => s + f(x), 0) / ok.length : null);
  const aumento = base.filter(x => x.st.grupo === 'aumento').length;
  const semCalc = base.length - ok.length;
  const kpi = (rot, val, sub, alerta) =>
    `<div class="pc-kpi${alerta ? ' alerta' : ''}"><div class="rot">${rot}</div><div class="val">${val}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
  const mPreco = media(x => x.k.preco);
  const terceiro = deliv
    ? kpi('CMV médio', _pcPct(media(x => x.k.cmv)), 'sobre o preço cobrado (iFood ou app)')
    : kpi('CMV médio', _pcPct(media(x => x.k.cmv)), `alvo ${_pcPct(_pcCmvAlvoSalao())}`);
  document.getElementById('pc-kpis').innerHTML =
    kpi('Produtos', base.length, semCalc ? `${semCalc} sem custo ou sem preço` : 'com custo e preço') +
    kpi('Preço médio', mPreco == null ? '—' : brl(mPreco), _pcTemPropostaNaLista(base) ? 'inclui preços propostos' : 'preço de tabela do PDV') +
    terceiro +
    kpi('Precisam de aumento', aumento, (aumento ? 'abaixo do mínimo, fora as iscas' : 'nenhum abaixo do mínimo') + (_pcConsAtivo() ? ' · cenário conservador' : ''), aumento > 0);
}
const _pcTemPropostaNaLista = base => base.some(x => _pcTemProposta(x.p));
function _pcCmvAlvoSalao(modo) {
  const s = _pcCompEf('salao', modo), base = (s.imp + s.com + s.tax + s.var + s.fix + s.luc) / 100;
  return base < 1 ? (1 - base) * 100 : null;
}

function _pcSitSeg(base) {
  const n = { todos: base.length, aumento: 0, meta: 0, isca: 0, proposto: 0 };
  base.forEach(x => { if (x.st.grupo in n) n[x.st.grupo]++; if (_pcTemProposta(x.p)) n.proposto++; });
  const b = (key, rot) =>
    `<button type="button" class="${_pc.sit === key ? 'ativo' : ''}" aria-pressed="${_pc.sit === key}" onclick="pcFiltro('sit','${key}')">${rot}<span class="n">${n[key]}</span></button>`;
  document.getElementById('pc-sit').innerHTML =
    b('todos', 'Todos') + b('aumento', 'Precisam de aumento') + b('meta', 'Na meta') + b('isca', 'Isca') + b('proposto', 'Propostos');
}

// Filtro da aba Preços: uma seção por vez e, dentro dela, um grupo por vez.
// Sem nenhuma seção montada na Configuração, a linha de cima mostra os grupos direto.
function _pcPassaFiltro(p) {
  if (_pc.filtroGrupo != null) return p._grupo === _pc.filtroGrupo;
  if (_pc.filtroSecao == null) return true;
  const sec = _pcSecaoDe(p._grupo);
  return _pc.filtroSecao === '__sem' ? !sec : sec?.id === _pc.filtroSecao;
}
function _pcFiltroRotulo() {
  if (_pc.filtroGrupo != null) return _pc.filtroGrupo;
  if (_pc.filtroSecao === '__sem') return 'Sem seção';
  return _pc.cfg.secoes[_pc.canal].find(x => x.id === _pc.filtroSecao)?.nome || null;
}

// Situação (Precisam de aumento, Na meta…) e busca: o que os chips contam é o que vai aparecer.
function _pcPassaSitBusca(p, q = norm(_pc.busca)) {
  if (q && !norm(p.nome).includes(q)) return false;
  if (_pc.sit === 'todos') return true;
  if (_pc.sit === 'proposto') return _pcTemProposta(p);
  return _pcStatus(p, _pcCalc(p, _pcPreco(p))).grupo === _pc.sit;
}

function _pcChips() {
  const cont = {}, vis = {}, q = norm(_pc.busca);
  _pc.prods.forEach(p => {
    if (!_pcNoCanal(p)) return;
    cont[p._grupo] = (cont[p._grupo] || 0) + 1;
    if (_pcPassaSitBusca(p, q)) vis[p._grupo] = (vis[p._grupo] || 0) + 1;
  });
  const total = Object.values(vis).reduce((s, n) => s + n, 0);
  const secoes = _pc.cfg.secoes[_pc.canal].map(x => ({ id: x.id, nome: x.nome, grupos: x.grupos.filter(g => cont[g]) })).filter(x => x.grupos.length);
  const semSecao = Object.keys(cont).filter(g => !_pcSecaoDe(g)).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const soma = gs => gs.reduce((s, g) => s + (vis[g] || 0), 0);
  // filtro que deixou de existir (grupo desligado, seção apagada) volta para Todos
  if (_pc.filtroGrupo != null && !cont[_pc.filtroGrupo]) _pc.filtroGrupo = null;
  if (_pc.filtroSecao != null && _pc.filtroSecao !== '__sem' && !secoes.some(x => x.id === _pc.filtroSecao)) { _pc.filtroSecao = null; _pc.filtroGrupo = null; }
  if (_pc.filtroSecao === '__sem' && !semSecao.length) _pc.filtroSecao = null;
  const chip = (on, rot, n, js) => `<button type="button" class="plan-cat${on ? ' ativo' : ''}" aria-pressed="${on}" onclick="${js}">${esc(rot)}<span class="n">${n}</span></button>`;
  const el = document.getElementById('pc-grupos');
  if (Object.keys(cont).length < 2) { el.innerHTML = ''; return; }
  _pc.chips = [];   // índice -> grupo (nomes podem ter aspas: o onclick leva só o índice)
  const gChip = (g, on) => { _pc.chips.push(g); return chip(on, g, vis[g] || 0, `pcChip('g',${_pc.chips.length - 1})`); };
  let html;
  if (!secoes.length) {
    // nada montado ainda: um grupo por vez, como antes das seções
    html = `<div class="plan-cats" role="group" aria-label="Filtrar por grupo">${chip(_pc.filtroGrupo == null, 'Todos os grupos', total, "pcChip('todos')")}${semSecao.map(g => gChip(g, _pc.filtroGrupo === g)).join('')}</div>`;
  } else {
    const secAtual = _pc.filtroSecao;
    html = `<div class="plan-cats" role="group" aria-label="Filtrar por seção">${chip(secAtual == null, 'Todas as seções', total, "pcChip('todos')")}`
      + secoes.map(x => chip(secAtual === x.id, x.nome, soma(x.grupos), `pcChip('s','${x.id}')`)).join('')
      + (semSecao.length ? chip(secAtual === '__sem', 'Sem seção', soma(semSecao), "pcChip('s','__sem')") : '') + '</div>';
    const gs = secAtual === '__sem' ? semSecao : secoes.find(x => x.id === secAtual)?.grupos;
    if (gs && gs.length > 1)
      html += `<div class="plan-cats pc-subcats" role="group" aria-label="Filtrar por grupo da seção">${chip(_pc.filtroGrupo == null, 'Todos', soma(gs), "pcChip('sg')")}${gs.map(g => gChip(g, _pc.filtroGrupo === g)).join('')}</div>`;
  }
  el.innerHTML = html;
}

// Um filtro por vez: clicar em outro troca; clicar no mesmo de novo volta para Todos.
function pcChip(tipo, v) {
  if (tipo === 'todos') { _pc.filtroSecao = null; _pc.filtroGrupo = null; }
  else if (tipo === 's') { const mesmo = _pc.filtroSecao === v && _pc.filtroGrupo == null; _pc.filtroSecao = mesmo ? null : v; _pc.filtroGrupo = null; }
  else if (tipo === 'sg') _pc.filtroGrupo = null;
  else if (tipo === 'g') { const g = _pc.chips[v]; if (g == null) return; _pc.filtroGrupo = _pc.filtroGrupo === g ? null : g; }
  _pcRenderPrecos();
}

function pcFiltro(tipo, v) {
  if (!_pc.cfg) return;
  if (tipo === 'busca') _pc.busca = v;
  else if (tipo === 'sit') _pc.sit = v;
  else if (tipo === 'ordem') _pc.ordem = v;
  _pcRenderPrecos();
}

// Card: o esqueleto sai aqui; os números são pintados por _pcPintar (que também roda
// a cada tecla no preço, sem recriar o card e sem tirar o foco do campo).
function _pcCardHTML(p) {
  const deliv = _pc.canal === 'deliv';
  const preco = _pcPreco(p);
  const tags = (p._rev ? '<span class="pc-tag dir">REVENDA</span>' : '') +
    (!p._ficha && !p._rev ? '<span class="pc-tag esq" title="Custo vem do cadastro (compra), não de ficha técnica">SEM FICHA</span>' : '');
  const hero = p.foto_url
    ? `<div class="pc-hero" style="background-image:url('${_pcUrlCss(p.foto_url)}'),${_pcGrad(p.nome)}" role="img" aria-label="Foto de ${esc(p.nome)}">${tags}</div>`
    : `<div class="pc-hero" style="background:${_pcGrad(p.nome)}" aria-hidden="true">${tags}${esc(_pcIniciais(p.nome))}</div>`;
  const caixa = `
      <div class="pc-preco" data-k="box">
        <div class="rot"><span data-k="rotPreco"></span><span class="de" data-k="dePdv"></span></div>
        <div class="linha"><span class="rs">R$</span><input data-id="${p.id}" value="${preco > 0 ? _pcNum(preco) : ''}" placeholder="0,00"
          inputmode="decimal" aria-label="Preço de ${esc(p.nome)}" oninput="pcDigitou(this)" onchange="pcConfirmou(this)"
          onkeydown="if(event.key==='Enter')this.blur();if(event.key==='Escape'){pcVoltarPreco(this);this.blur();}"></div>
      </div>`;
  const precos = deliv
    ? `<div class="pc-precos2">${caixa}<div class="pc-preco ifood" data-k="outroBox"><div class="rot"><span data-k="rotOutro"></span></div><div class="v" data-k="outro">—</div></div></div>`
    : caixa;
  const rev = p._rev ? ` · revenda ÷${_pcNum(_pc.cfg.revcmv / 100)}` : '';
  return `
  <article class="pc-card" data-id="${p.id}">
    ${hero}
    <div class="pc-corpo">
      <div><div class="pc-nome">${esc(p.nome)}</div><div class="pc-grupo">${esc(p._grupo)}</div></div>
      <span class="pc-st" data-k="st"></span>
      ${precos}
      <div data-k="prop"></div>
      <div class="pc-linhas">
        ${_pcCustoLinhas(p)}
        <div class="l"><span class="k">Preço mínimo${_pcConsAtivo() ? ' conservador' : ''}<span data-k="rotMin"></span>${rev}</span><span class="v min" data-k="min"></span></div>
        ${_pcConsAtivo() ? '<div class="l"><span class="k">Mínimo normal</span><span class="v" data-k="minN"></span></div>' : ''}
        ${deliv ? `<div class="l" data-k="lMinP"><span class="k">Mínimo próprio × ${_pcNum(_pcMultApp(_pc.cfg.deliv) || 0, 3)}</span><span class="v" data-k="minP"></span></div>
        <div class="l" data-k="lCom"><span class="k">Comissão do iFood</span><span class="v" data-k="com"></span></div>
        <div class="l" data-k="lEg"><span class="k">Entrega embutida</span><span class="v" data-k="eg"></span></div>
        <div class="l" data-k="lCi"><span class="k">Campanha embutida</span><span class="v" data-k="ci"></span></div>` : ''}
        <div class="l"><span class="k">CMV${deliv ? ' (sobre o preço cobrado)' : ''}</span><span class="v" data-k="cmv"></span></div>
        ${deliv ? '' : '<div class="l"><span class="k">Margem de contribuição</span><span class="v" data-k="mc"></span></div>'}
      </div>
      <div class="pc-dica" data-k="dica"></div>
      <div data-k="abaixo"></div>
      ${deliv ? `<label class="pc-app"><input type="checkbox" data-k="app" onchange="pcAppProprio('${p.id}', this.checked)"> Vendido no app próprio (Cliente Fiel): sem comissão do iFood</label>` : ''}
      <div class="pc-pe"><button type="button" class="btn btn-outline-secondary btn-sm" onclick="pcVerFicha('${p.id}')">
        <i class="bi bi-${p._ficha ? 'diagram-3' : 'box-seam'}"></i> ${p._ficha ? 'Ver ficha técnica' : 'Abrir cadastro'}</button></div>
    </div>
  </article>`;
}

function _pcPintar(card, p, digitado = null) {
  if (!card || !p) return;
  const deliv = _pc.canal === 'deliv';
  const preco = digitado != null ? digitado : _pcPreco(p);
  const k = _pcCalc(p, preco), st = _pcStatus(p, k);
  const $k = s => card.querySelector(`[data-k="${s}"]`);

  const elSt = $k('st');
  elSt.className = 'pc-st ' + st.cls;
  elSt.textContent = st.txt;
  $k('min').textContent = k.semCusto || !isFinite(k.minimo) ? '—' : brl(k.minimo);
  if ($k('minN')) { const n = _pcCalc(p, preco, _pc.canal, 'normal'); $k('minN').textContent = n.semCusto || !isFinite(n.minimo) ? '—' : brl(n.minimo); }
  $k('cmv').textContent = _pcPct(k.cmv);
  if (deliv) {
    $k('rotMin').textContent = k.app ? ' (app próprio)' : ' (iFood)';
    $k('rotOutro').textContent = k.app ? 'No iFood seria' : 'Próprio equivalente';
    $k('outroBox').title = k.app
      ? 'O mesmo resultado no iFood: este preço × multiplicador do app (comissão + entrega grátis + campanha)'
      : 'Preço no app próprio que deixa o mesmo resultado: iFood ÷ multiplicador (sem comissão, entrega e campanha do iFood)';
    $k('outro').textContent = k.outro == null ? '—' : brl(k.outro);
    $k('minP').textContent = k.semCusto || !isFinite(k.minProprio) ? '—' : brl(k.minProprio);
    $k('com').textContent = k.com == null ? '—' : brl(k.com);
    $k('eg').textContent = k.eg == null ? '—' : brl(k.eg);
    $k('ci').textContent = k.ci == null ? '—' : brl(k.ci);
    ['lMinP', 'lCom', 'lEg', 'lCi'].forEach(x => $k(x).classList.toggle('d-none', k.app));
    $k('app').checked = k.app;
  } else {
    $k('mc').textContent = _pcPct(k.mc);
  }

  // Caixa do preço: tabela do PDV × proposto.
  const difPdv = Math.abs(preco - p.preco_venda) >= 0.005 && preco > 0;
  $k('box').classList.toggle('proposto', difPdv);
  const rotCanal = deliv ? (k.app ? 'App próprio' : 'iFood/99Food') : 'Preço';
  $k('rotPreco').textContent = rotCanal + (difPdv ? ' · proposto' : ' · PDV');
  $k('dePdv').textContent = difPdv ? `PDV: ${p.preco_venda > 0 ? brl(p.preco_venda) : 'sem preço'}` : '';
  if (digitado == null) {
    $k('prop').innerHTML = _pcTemProposta(p)
      ? `<div class="pc-prop"><span><i class="bi bi-arrow-repeat"></i> Mude no iComanda e confirme:</span>
           <button type="button" class="btn btn-success btn-sm pc-mini" onclick="pcAplicarPdv('${p.id}')">Já mudei no PDV</button>
           <button type="button" class="btn btn-outline-secondary btn-sm pc-mini" onclick="pcDescartar('${p.id}')">Descartar</button></div>`
      : '';
  }

  const dica = $k('dica');
  if (k.adic == null) {
    dica.textContent = k.semCusto ? 'Sem custo no cadastro: não dá para calcular o mínimo.' : 'Digite um preço para ver CMV e margem.';
  } else {
    const lado = k.adic >= 0 ? `<b>${_pcPct(k.adic)}</b> acima do mínimo` : `<b style="color:var(--pl-vermelho)">${_pcPct(-k.adic)}</b> abaixo do mínimo`;
    dica.innerHTML = lado;
  }

  const ab = $k('abaixo');
  const isca = _pc.sets.isca[_pc.canal].has(p.id);
  if (k.adic != null && k.adic < 0 && !isca) {
    ab.innerHTML = `<div class="pc-abaixo"><span>Abaixo do mínimo de <b>${brl(k.minimo)}</b></span>
      <button type="button" class="btn btn-danger btn-sm pc-mini" onclick="pcSubir('${p.id}')">Subir para ${brl(_pcSnap90(k.minimo))}</button>
      <label><input type="checkbox" onchange="pcIsca('${p.id}', this.checked)"> manter como isca</label></div>`;
  } else if (k.adic != null && k.adic < 0 && isca) {
    ab.innerHTML = `<div class="pc-abaixo isca"><span>Prato-isca: abaixo do mínimo de propósito</span>
      <label class="ms-auto"><input type="checkbox" checked onchange="pcIsca('${p.id}', this.checked)"> isca</label></div>`;
  } else {
    ab.innerHTML = '';
  }
}

function _pcCard(id) { return document.querySelector(`#pc-cards .pc-card[data-id="${id}"]`); }
function _pcRepintar(id) {
  const card = _pcCard(id), p = _pc.porId.get(id);
  if (!card || !p) return;
  const inp = card.querySelector('input[data-id]');
  if (inp && document.activeElement !== inp) { const v = _pcPreco(p); inp.value = v > 0 ? _pcNum(v) : ''; }
  _pcPintar(card, p);
  const { base } = _pcLista();
  _pcKpis(base);
  _pcSitSeg(base);
}

function pcDigitou(inp) {
  const p = _pc.porId.get(inp.dataset.id);
  if (!p) return;
  const v = _pcLerNum(inp.value);
  _pcPintar(inp.closest('.pc-card'), p, v > 0 ? v : 0);
}

function pcVoltarPreco(inp) {
  const p = _pc.porId.get(inp.dataset.id);
  if (!p) return;
  const v = _pcPreco(p);
  inp.value = v > 0 ? _pcNum(v) : '';
  _pcPintar(inp.closest('.pc-card'), p);
}

async function pcConfirmou(inp) {
  const id = inp.dataset.id, p = _pc.porId.get(id);
  if (!p) return;
  let v = _pcLerNum(inp.value);
  if (!(v > 0)) { pcVoltarPreco(inp); return; }       // vazio ou zero: volta ao que era
  v = Math.round(v * 100) / 100;
  const igualPdv = Math.abs(v - p.preco_venda) < 0.005;
  if (igualPdv && !(id in _pc.cfg.proposto)) { _pcRepintar(id); return; }
  const ok = await _pcSalvar(c => { if (igualPdv) delete c.proposto[id]; else c.proposto[id] = v; });
  if (!ok) { pcVoltarPreco(inp); return; }
  _pcRepintar(id);
}

async function pcSubir(id) {
  const p = _pc.porId.get(id);
  if (!p) return;
  const k = _pcCalc(p, _pcPreco(p));
  if (!isFinite(k.minimo) || !(k.minimo > 0)) return;
  const v = _pcSnap90(k.minimo);
  const igualPdv = Math.abs(v - p.preco_venda) < 0.005;
  if (await _pcSalvar(c => { if (igualPdv) delete c.proposto[id]; else c.proposto[id] = v; })) {
    const inp = _pcCard(id)?.querySelector('input[data-id]');
    if (inp) inp.value = _pcNum(v);
    _pcRepintar(id);
  }
}

async function pcIsca(id, on) {
  const canal = _pc.canal;
  if (await _pcSalvar(c => {
    c.isca[canal] = c.isca[canal].filter(x => x !== id);
    if (on) c.isca[canal].push(id);
  })) _pcRepintar(id);
  else _pcRepintar(id);   // não gravou: volta o check ao estado salvo
}

async function pcAppProprio(id, on) {
  await _pcSalvar(c => {
    c.appProprio = (c.appProprio ?? _pcAppPadrao()).filter(x => x !== id);
    if (on) c.appProprio.push(id);
  });
  _pcIndexar();
  _pcRenderPrecos();   // muda o mínimo e a situação: recalcula chips e lista
}

async function pcDescartar(id) {
  if (await _pcSalvar(c => { delete c.proposto[id]; })) _pcRepintar(id);
}

async function pcAplicarPdv(id) {
  const p = _pc.porId.get(id);
  const v = Number(_pc.cfg.proposto[id]);
  if (!p || !(v > 0)) return;
  if (!confirm(`Confirma que "${p.nome}" já está a ${brl(v)} no iComanda?\n\nO cadastro do produto passa a usar esse preço (relatórios e fichas também).`)) return;
  if (!await _garantirSessao()) return;
  const { error } = await sb.from('est_produtos').update({ preco_venda: v }).eq('id', id);
  if (error) { toast(_msgErroBanco(error), 'erro'); return; }
  p.preco_venda = v;
  const cache = (typeof cProdutosFT !== 'undefined') ? cProdutosFT.find(x => x.id === id) : null;
  if (cache) cache.preco_venda = v;
  await _pcSalvar(c => { delete c.proposto[id]; });
  _pcRepintar(id);
  toast(`Preço de ${p.nome} atualizado no cadastro.`, 'ok');
}

// Produto com ficha: abre a ficha numa janela por cima, só para conferir (igual ao rascunho).
// Editar é no Estoque, pelo botão da janela. Sem ficha: vai direto ao cadastro.
let _pcFichaVez = 0;
async function pcVerFicha(id) {
  const p = _pc.porId.get(id);
  if (!p?._ficha) return _pcIrCadastro(id, false);
  const vez = ++_pcFichaVez;
  const el = document.getElementById('modal-pc-ficha');
  document.getElementById('pc-ficha-nome').textContent = p.nome;
  document.getElementById('pc-ficha-sub').textContent = (p._grupo || 'Sem grupo') + ' · ficha técnica · conferência';
  document.getElementById('pc-ficha-corpo').innerHTML = '<div class="pc-ficha-msg">Carregando a ficha…</div>';
  document.getElementById('pc-ficha-abrir').onclick = () => _pcIrCadastro(id, true);
  bootstrap.Modal.getOrCreateInstance(el).show();
  try {
    const html = await _pcFichaHTML(p);
    if (vez === _pcFichaVez) document.getElementById('pc-ficha-corpo').innerHTML = html;
  } catch (e) {
    if (vez === _pcFichaVez) document.getElementById('pc-ficha-corpo').innerHTML =
      `<div class="pc-ficha-msg erro">Não consegui ler a ficha: ${esc(_msgErroBanco(e))}</div>`;
  }
}

async function _pcFichaHTML(p) {
  const { data: fichas, error: e1 } = await sb.from('est_fichas_tecnicas')
    .select('id,rendimento,unidade_rendimento').eq('produto_id', p.id).eq('ativo', true).order('id').limit(1);
  if (e1) throw e1;
  const ficha = fichas?.[0];
  if (!ficha) return '<div class="pc-ficha-msg">Este produto não tem ficha ativa.</div>';
  const { data: ings, error: e2 } = await sb.from('est_ficha_ingredientes')
    .select('ingrediente_id,quantidade').eq('ficha_id', ficha.id);
  if (e2) throw e2;
  const ids = [...new Set((ings || []).map(i => i.ingrediente_id))];
  let insumos = [];
  if (ids.length) {
    const { data, error: e3 } = await sb.from('est_produtos')
      .select('id,nome,unidade_uso,fator_conversao,perda,custo_comp,custo_uso').in('id', ids);
    if (e3) throw e3;
    insumos = data || [];
  }
  const porIns = new Map(insumos.map(x => [x.id, x]));
  // Mesma conta da ficha no Estoque: custo de compra ÷ conversão ÷ (1 − perda).
  const efetivo = x => {
    const r = 1 - (Number(x.perda) || 0) / 100;
    return r > 0 ? (Number(x.custo_comp) || Number(x.custo_uso) || 0) / (Number(x.fator_conversao) || 1) / r : 0;
  };
  const linhas = (ings || []).map(i => {
    const x = porIns.get(i.ingrediente_id);
    const qtd = Number(i.quantidade) || 0;
    return { nome: x?.nome || 'Insumo não encontrado', un: (x?.unidade_uso || '').trim(), qtd, valor: x ? qtd * efetivo(x) : 0 };
  }).sort((a, b) => b.valor - a.valor);
  const total = linhas.reduce((s, l) => s + l.valor, 0);
  const rend = Number(ficha.rendimento) || 1;
  const porcao = total / rend;
  const qtdTxt = l => `${l.qtd.toLocaleString('pt-BR', { maximumFractionDigits: 3 })}${l.un ? ' ' + esc(l.un) : ''}`;
  const rendTxt = rend !== 1
    ? `<div class="pc-ficha-lin sub"><span>Custo total · rende ${_pcNum(rend, rend % 1 ? 2 : 0)} ${esc(ficha.unidade_rendimento || 'porções')}</span><b>R$ ${_pcNum(total)}</b></div>` : '';
  const dif = Math.abs(porcao - p._custo) > 0.01
    ? `<div class="pc-ficha-msg">O card usa o custo gravado no cadastro (R$ ${_pcNum(p._custo)}). A diferença vem de preço de insumo que mudou depois; ela se acerta quando a ficha for salva de novo no Estoque.</div>` : '';
  return `<div class="pc-ficha-lista">${linhas.map(l => `
      <div class="pc-ficha-lin"><span>${esc(l.nome)} <small>${qtdTxt(l)}</small></span><b>R$ ${_pcNum(l.valor)}</b></div>`).join('')
      || '<div class="pc-ficha-msg">A ficha está sem ingredientes.</div>'}
    </div>
    ${rendTxt}
    <div class="pc-ficha-lin tot"><span>Custo da ficha${rend !== 1 ? ' (por porção)' : ''}</span><b>R$ ${_pcNum(porcao)}</b></div>
    ${dif}
    <div class="pc-ficha-nota"><i class="bi bi-search"></i> Só para conferir. A ficha é a mesma do Estoque; editar os insumos é lá.</div>`;
}

async function _pcIrCadastro(id, abaFicha) {
  const el = document.getElementById('modal-pc-ficha');
  bootstrap.Modal.getInstance(el)?.hide();
  document.getElementById('nav-precificacao')?.classList.remove('ativo');   // senão o menu fica com 2 itens acesos
  await abrirProduto(id);
  if (abaFicha) irAba('ficha', document.querySelectorAll('#tabs-prod .nav-link')[1]);
}

// ── reajuste geral ──────────────────────────────────────────────────────────
// Aplica um % sobre o preço do PDV de todos os produtos do canal (ou dos grupos filtrados)
// e grava o resultado como PREÇO PROPOSTO, igual a uma edição à mão: o cadastro só muda
// no "Já mudei no PDV". O último reajuste fica guardado para poder ser desfeito.
const _pcReaj = { aberto: false, pct: 5, noventa: true, refazer: false };

function pcToggleReaj() {
  if (!_pc.cfg) return;
  _pcReaj.aberto = !_pcReaj.aberto;
  document.getElementById('pc-reaj-btn').setAttribute('aria-expanded', String(_pcReaj.aberto));
  document.getElementById('pc-reaj').classList.toggle('d-none', !_pcReaj.aberto);
  if (_pcReaj.aberto) _pcReajPainel();
}

function _pcReajAlvo() {
  return _pc.prods.filter(p => _pcNoCanal(p) && p.preco_venda > 0 && _pcPassaFiltro(p));
}

function _pcReajCalc() {
  const pct = _pcReaj.pct, todos = _pcReajAlvo();
  const comProposta = todos.filter(p => _pcTemProposta(p));
  const alvo = _pcReaj.refazer ? todos : todos.filter(p => !_pcTemProposta(p));
  const itens = alvo.map(p => {
    const bruto = p.preco_venda * (1 + pct / 100);
    const novo = _pcReaj.noventa ? _pcSnap90(bruto) : Math.round(bruto * 100) / 100;
    return { p, de: p.preco_venda, para: novo };
  }).filter(x => x.para > 0 && Math.abs(x.para - x.de) >= 0.005);
  const somaDe = itens.reduce((s, x) => s + x.de, 0), somaPara = itens.reduce((s, x) => s + x.para, 0);
  return { itens, todos, comProposta, efetivo: somaDe > 0 ? (somaPara / somaDe - 1) * 100 : null };
}

function _pcReajPainel() {
  const el = document.getElementById('pc-reaj');
  if (!el || !_pcReaj.aberto) return;
  const r = _pcReajCalc(), ult = _pc.cfg.reajuste;
  const grupos = _pcFiltroRotulo();
  const ex = [...r.itens].sort((a, b) => b.de - a.de).slice(0, 4)
    .map(x => `<li>${esc(x.p.nome)}: ${brl(x.de)} → <b>${brl(x.para)}</b></li>`).join('');
  const ultTxt = ult && ult.ids && Object.keys(ult.ids).length
    ? `<div class="small mt-2">Último reajuste: <b>${_pcPct(ult.pct)}</b> em ${esc(String(ult.em || '').split('-').reverse().join('/'))} no ${esc(_PC_NOME_CANAL[ult.canal] || '')}, ${Object.keys(ult.ids).length} produtos.
        <button type="button" class="btn btn-link btn-sm p-0 align-baseline" onclick="pcDesfazerReaj()">Desfazer</button>
        <span class="text-muted">(volta só os que ainda estão com o preço do reajuste)</span></div>` : '';
  el.innerHTML = `
    <div class="d-flex flex-wrap gap-3 align-items-end">
      <label class="d-block mb-0"><span class="plan-painel-rot">Aumento</span>
        <span class="input-group input-group-sm" style="width:120px">
          <input type="text" inputmode="decimal" class="form-control text-end fw-bold" id="pc-reaj-pct" value="${_pcNum(_pcReaj.pct, 1)}" oninput="pcReajCampo('pct', this.value)">
          <span class="input-group-text">%</span></span></label>
      <div class="form-check mb-1"><input class="form-check-input" type="checkbox" id="pc-reaj-90" ${_pcReaj.noventa ? 'checked' : ''} onchange="pcReajCampo('noventa', this.checked)">
        <label class="form-check-label" for="pc-reaj-90">Arredondar para ,90 acima</label></div>
      ${r.comProposta.length ? `<div class="form-check mb-1"><input class="form-check-input" type="checkbox" id="pc-reaj-ref" ${_pcReaj.refazer ? 'checked' : ''} onchange="pcReajCampo('refazer', this.checked)">
        <label class="form-check-label" for="pc-reaj-ref">Refazer também ${r.comProposta.length === 1 ? 'o 1 que já tem' : `os ${r.comProposta.length} que já têm`} preço proposto</label></div>` : ''}
    </div>
    <div class="small mt-2">Vale para <b>${r.itens.length}</b> produtos do ${_PC_NOME_CANAL[_pc.canal]}${grupos ? ` em <b>${esc(grupos)}</b> (filtro de cima)` : ' (todos os grupos visíveis)'}, a partir do preço do PDV.
      ${r.comProposta.length && !_pcReaj.refazer ? (r.comProposta.length === 1 ? ' O 1 que já tem preço proposto fica como está.' : ` Os ${r.comProposta.length} que já têm preço proposto ficam como estão.`) : ''}
      ${r.efetivo != null ? ` Aumento real médio: <b>${_pcPct(r.efetivo)}</b>${_pcReaj.noventa ? ' (o arredondamento para ,90 puxa para cima, mais nos preços baixos)' : ''}.` : ''}</div>
    ${ex ? `<ul class="small mb-2 mt-1">${ex}</ul>` : ''}
    <div class="d-flex flex-wrap gap-2 align-items-center">
      <button type="button" class="btn btn-sm btn-primary" ${r.itens.length ? '' : 'disabled'} onclick="pcAplicarReaj()">Criar ${r.itens.length} preços propostos</button>
      <span class="small text-muted">Não muda o PDV nem o cadastro. Depois, o filtro <b>Propostos</b> mostra o que alterar no iComanda.</span>
    </div>${ultTxt}`;
}

function pcReajCampo(k, v) {
  if (k === 'pct') { const n = _pcLerNum(v); if (!isFinite(n) || n <= -50 || n > 100) return; _pcReaj.pct = n; }
  else _pcReaj[k] = !!v;
  // redesenha sem tirar o foco do campo de %
  const foco = document.activeElement?.id, pos = document.activeElement?.selectionStart;
  _pcReajPainel();
  if (foco) { const e = document.getElementById(foco); if (e) { e.focus(); if (pos != null && e.setSelectionRange) try { e.setSelectionRange(pos, pos); } catch (x) { /* checkbox */ } } }
}

async function pcAplicarReaj() {
  const r = _pcReajCalc(), canal = _pc.canal, pct = _pcReaj.pct;
  if (!r.itens.length) return;
  if (!confirm(`Criar ${r.itens.length} preços propostos com aumento de ${_pcPct(pct)} no ${_PC_NOME_CANAL[canal]}?\n\nO PDV e o cadastro não mudam. Dá para desfazer depois.`)) return;
  const ids = Object.fromEntries(r.itens.map(x => [x.p.id, x.para]));
  const ok = await _pcSalvar(c => {
    Object.assign(c.proposto, ids);
    c.reajuste = { pct, canal, em: hojeLocal(), ids };
  });
  if (!ok) return;
  toast(`${r.itens.length} preços propostos criados (${_pcPct(pct)}).`, 'ok');
  _pcRender();
  _pcReajPainel();
}

async function pcDesfazerReaj() {
  const ult = _pc.cfg.reajuste;
  if (!ult?.ids) return;
  const ainda = Object.entries(ult.ids).filter(([id, v]) => Number(_pc.cfg.proposto[id]) === Number(v)).length;
  if (!confirm(`Desfazer o reajuste de ${_pcPct(ult.pct)}?\n\n${ainda} preços propostos voltam ao preço do PDV. Os que você mudou à mão depois ficam.`)) return;
  const ok = await _pcSalvar(c => {
    const u = c.reajuste;
    if (u?.ids) Object.entries(u.ids).forEach(([id, v]) => { if (Number(c.proposto[id]) === Number(v)) delete c.proposto[id]; });
    delete c.reajuste;
  });
  if (!ok) return;
  toast('Reajuste desfeito.', 'ok');
  _pcRender();
  _pcReajPainel();
}

// ── cenário conservador ─────────────────────────────────────────────────────
// 01/12/2026: "e se o mês for fraco e os insumos estiverem no preço mais alto?"
//   Faturamento mínimo: o fixo em R$ não cai quando a venda cai. Fixo em R$ = fixo% da composição
//     × faturamento médio dos meses fechados (aba Despesas); no mês fraco ele pesa esse R$ ÷
//     faturamento mínimo. Só o fixo muda: imposto, cartão, comissão e variável seguem % da venda.
//     O mínimo é digitado por unidade; vazio = o menor mês fechado que o sistema tem (o PDV só
//     tem venda desde 16/07/2026, então no começo são poucos meses).
//   Maior preço pago: cada insumo entra pelo maior preço recebido nos últimos 90 dias, já no
//     tamanho padrão do cadastro (marca em outro tamanho é convertida, igual ao "último preço" do
//     recebimento). As fichas são refeitas com esses preços, inclusive ficha dentro de ficha.
//     Preço mais de 3× o atual fica de fora (cara de erro no recebimento) e aparece no painel.
//   É conta de tela: nada muda no cadastro, nas fichas ou no PDV. Só os dois faturamentos
//   mínimos são gravados (na configuração da Precificação). Ligado/desligado é de cada pessoa.
const _PC_CONS_DIAS = 90, _PC_CONS_SUSPEITO = 3;
function _pcConsPref() { try { return localStorage.getItem('pc-cons') === '1'; } catch (e) { return false; } }
const _pcCons = { ligado: _pcConsPref(), aberto: false, pronto: false, carregando: null, erro: null, info: null };
const _pcConsAtivo = () => _pcCons.ligado && _pcCons.pronto;
const _pcModo = modo => modo || (_pcConsAtivo() ? 'cons' : 'normal');

// Faturamento médio (a base do fixo%) e mínimo do canal. null sem mês fechado no Financeiro.
function _pcConsFat(canal) {
  if (!_pc.fat || !_pc.cfg) return null;
  const r = _pcDespResumo(canal);
  if (!r.n) return null;
  const menor = r.fech.reduce((m, x) => {
    const v = x.porUni[r.u].faturamento;
    return !m || v < m.valor ? { valor: v, mes: x.mes } : m;
  }, null);
  const digitado = Number(_pc.cfg.cons?.[canal]) > 0 ? Number(_pc.cfg.cons[canal]) : null;
  const min = digitado || menor.valor;
  // mínimo acima da média não deixa o cenário "menos conservador" que o normal
  return { u: r.u, media: r.fatMes, menor, digitado, min, fator: min > 0 ? Math.max(1, r.fatMes / min) : 1 };
}

// Composição em uso: no conservador o fixo cresce na proporção média ÷ mínimo.
function _pcCompEf(canal, modo) {
  const base = _pc.cfg[canal];
  if (_pcModo(modo) !== 'cons') return base;
  const f = _pcConsFat(canal), lm = _pcConsLucroMin();
  const fix = f ? base.fix * f.fator : base.fix;
  const luc = lm && lm.pct > base.luc ? lm.pct : base.luc;
  return fix !== base.fix || luc !== base.luc ? { ...base, fix, luc } : base;
}

// Compromissos que o lucro tem que pagar no mês fraco: as contas de "fora da operação" do
// Financeiro (parcelamento de imposto, empréstimo, distribuição/retirada…), média dos meses
// fechados, a EMPRESA TODA (Centro + P10), mais um valor digitado. Como são da empresa, o
// lucro mínimo é o mesmo % nas duas lojas: compromissos ÷ (faturamento mínimo Centro + P10),
// igual ao rateio pelo faturamento que o Financeiro usa no imposto.
const _PC_CONS_COMPROMISSO = /parcelad|distribui|amortiza|emprest|socio|financeira|juros|multa|iof/;
const _PC_CONS_SEM_DETALHE = 'Fora da operação (total, sem detalhe por conta)';
const _pcConsContaNoLucro = nome => {
  const v = _pc.cfg.cons?.contas?.[nome];
  return typeof v === 'boolean' ? v : nome === _PC_CONS_SEM_DETALHE || _PC_CONS_COMPROMISSO.test(norm(nome));
};
function _pcConsCompromissos() {
  if (!_pc.fat) return null;
  const meses = _pc.fat.meses.filter(m => m.fechado);
  if (!meses.length) return null;
  const n = meses.length, porConta = new Map();
  let semDetalhe = 0;
  meses.forEach(m => Object.keys(m.porUni).forEach(u => {
    const itens = _pc.fat.conta?.get(`${m.mes}|${u}|fora`) || [];
    itens.forEach(x => porConta.set(x.conta, (porConta.get(x.conta) || 0) + x.valor));
    semDetalhe += (m.porUni[u].fora || 0) - itens.reduce((s, x) => s + x.valor, 0);
  }));
  if (!_pc.fat.conta && semDetalhe) { porConta.set(_PC_CONS_SEM_DETALHE, semDetalhe); semDetalhe = 0; }
  const contas = [...porConta.entries()].map(([conta, tot]) => ({ conta, mes: tot / n, entra: _pcConsContaNoLucro(conta) }))
    .filter(x => Math.abs(x.mes) >= 1).sort((a, b) => b.mes - a.mes);
  const extra = Number(_pc.cfg.cons?.extra) || 0;
  const total = contas.filter(x => x.entra).reduce((s, x) => s + x.mes, 0) + extra;
  return { meses: meses.map(m => m.mes), contas, extra, total, semDetalhe: semDetalhe / n, detalheOk: !!_pc.fat.conta };
}
function _pcConsLucroMin() {
  const chave = JSON.stringify(_pc.cfg?.cons || {}) + '|' + !!_pc.fat?.conta;   // o detalhe por conta chega depois do total
  if (_pcCons.lm && _pcCons.lm.fat === _pc.fat && _pcCons.lm.chave === chave) return _pcCons.lm.val;
  let val = null;
  const c = _pcConsCompromissos();
  const fats = _PC_CANAIS.map(_pcConsFat).filter(Boolean);
  const fatMin = fats.reduce((s, f) => s + f.min, 0);
  if (c && c.total > 0 && fatMin > 0) val = { pct: c.total / fatMin * 100, total: c.total, fatMin };
  _pcCons.lm = { fat: _pc.fat, chave, val };
  return val;
}

// Linhas de custo do card (no conservador: custo no maior preço + de onde veio a alta).
function _pcCustoLinhas(p) {
  const rot = p._ficha ? 'Custo da ficha' : 'Custo (cadastro)';
  if (!_pcConsAtivo()) return `<div class="l"><span class="k">${rot}</span><span class="v">${p._custo > 0 ? brl(p._custo) : '—'}</span></div>`;
  const c = p._custoCons;
  const por = c == null ? 'sem alta nos últimos 90 dias'
    : (p._consPor?.nome ? `${p._ficha ? 'mais puxou: ' : ''}<b>${esc(p._consPor.nome)}</b> +${brl(p._consPor.d)}` : '');
  return `<div class="l"><span class="k">${rot} no maior preço</span><span class="v">${(c ?? p._custo) > 0 ? brl(c ?? p._custo) : '—'}</span></div>
    <div class="l pc-cons-de"><span class="k">hoje ${p._custo > 0 ? brl(p._custo) : '—'}${por ? ' · ' + por : ''}</span></div>`;
}

async function _pcConsCarregar() {
  if (_pcCons.carregando) return _pcCons.carregando;
  _pcCons.erro = null;
  _pcCons.carregando = (async () => {
    try {
      if (!_pc.fat) {
        try { await _pcLerDespesas(); }
        catch (e) { console.warn('cenário conservador: sem despesas do Financeiro, o fixo não muda', e); }
      }
      const d = new Date(hojeLocal() + 'T12:00:00');
      d.setDate(d.getDate() - _PC_CONS_DIAS);
      const desde = d.toISOString().slice(0, 10);
      const [prods, fichas, ings, recs] = await Promise.all([
        _pcPaginado('est_produtos', 'id,nome,custo_comp,custo_uso,fator_conversao,perda', q => q.order('id')),
        _pcPaginado('est_fichas_tecnicas', 'id,produto_id,rendimento', q => q.eq('ativo', true).order('id')),
        _pcPaginado('est_ficha_ingredientes', 'id,ficha_id,ingrediente_id,quantidade', q => q.order('id')),
        _pcPaginado('cmp_recebimentos', 'id,data_receb', q => q.gte('data_receb', desde).order('id')),
      ]);
      const itens = await _pcConsItens(recs.map(r => r.id), desde);
      _pcConsCalcular({ prods, fichas, ings, recs, itens, desde });
      _pcCons.pronto = true;
    } catch (e) {
      console.error('cenário conservador:', e);
      _pcCons.erro = e;
      _pcCons.pronto = false;
    } finally {
      _pcCons.carregando = null;
    }
    if (_pc.cfg && _pc.aba === 'precos') _pcRenderPrecos();
  })();
  return _pcCons.carregando;
}

// Lista grande no .in() estoura a URL: lotes de 100 ids, 6 lotes por vez.
async function _pcEmLotes(ids, ler) {
  const lotes = [];
  for (let i = 0; i < ids.length; i += 100) lotes.push(ids.slice(i, i + 100));
  let todos = [];
  for (let i = 0; i < lotes.length; i += 6) {
    const r = await Promise.all(lotes.slice(i, i + 6).map(ler));
    r.forEach(x => { todos = todos.concat(x); });
  }
  return todos;
}

// Itens recebidos. Quase todos chegam sem produto_id (o recebimento não gravava), mas todos
// têm compra_id: o produto vem da linha do pedido (cmp_compras.produto_id), por ID.
async function _pcConsItens(recIds, desde) {
  const cols = 'id,recebimento_id,compra_id,produto_id,valor_unitario,qtd_recebida,bonificado';
  let comMarca = true;
  const lerItens = c => _pcEmLotes(recIds, lote => _pcPaginado('cmp_recebimento_itens', c, q => q.in('recebimento_id', lote).order('id')));
  let itens;
  try { itens = await lerItens(cols + ',fator_marca'); }
  catch (e) { if (!/fator_marca|column/i.test(e?.message || '')) throw e; comMarca = false; itens = await lerItens(cols); }
  const faltam = [...new Set(itens.filter(i => !i.produto_id && i.compra_id).map(i => i.compra_id))];
  if (faltam.length) {
    // pedidos dos 4 meses antes do período, em poucas páginas; o que ficar de fora vai pelo id
    const c = 'id,produto_id' + (comMarca ? ',fator_marca' : '');
    const d = new Date(desde + 'T12:00:00');
    d.setDate(d.getDate() - 120);
    const porCompra = new Map((await _pcPaginado('cmp_compras', c, q => q.gte('data', d.toISOString().slice(0, 10)).order('id'))).map(x => [x.id, x]));
    const resto = faltam.filter(id => !porCompra.has(id));
    if (resto.length) (await _pcEmLotes(resto, lote => _pcPaginado('cmp_compras', c, q => q.in('id', lote).order('id')))).forEach(x => porCompra.set(x.id, x));
    itens.forEach(i => {
      if (i.produto_id) return;
      const cp = porCompra.get(i.compra_id);
      if (!cp) return;
      i.produto_id = cp.produto_id;
      if (!(Number(i.fator_marca) > 0) && Number(cp.fator_marca) > 0) i.fator_marca = cp.fator_marca;
    });
  }
  return itens;
}

function _pcConsCalcular({ prods, fichas, ings, recs, itens, desde }) {
  const porId = new Map(prods.map(p => [p.id, p]));
  const dataRec = new Map(recs.map(r => [r.id, r.data_receb]));
  const fichaDe = new Map();   // produto_id -> ficha (a de menor id, igual à janela da ficha)
  fichas.forEach(f => { if (!fichaDe.has(f.produto_id)) fichaDe.set(f.produto_id, f); });

  // maior preço pago por produto, no tamanho padrão do cadastro
  const maior = new Map();
  itens.forEach(it => {
    const pr = porId.get(it.produto_id), v = Number(it.valor_unitario);
    if (!pr || it.bonificado || !(Number(it.qtd_recebida) > 0) || !(v > 0)) return;
    const fm = Number(it.fator_marca), fp = Number(pr.fator_conversao) || 1;
    const preco = fm > 0 ? v * fp / fm : v;
    const m = maior.get(pr.id);
    if (!m || preco > m.preco) maior.set(pr.id, { preco, data: dataRec.get(it.recebimento_id) || '' });
  });

  // custo de compra de cada produto: hoje (N) e no maior preço (C). Com ficha, sai da receita.
  const N = new Map(), C = new Map(), suspeitos = [], altas = [];
  prods.forEach(p => {
    const atual = Number(p.custo_comp) || Number(p.custo_uso) || 0;
    N.set(p.id, atual);
    let c = atual;
    const m = maior.get(p.id);
    if (m && !fichaDe.has(p.id) && m.preco > atual + 0.005) {
      if (atual > 0 && m.preco > atual * _PC_CONS_SUSPEITO) suspeitos.push({ nome: p.nome, atual, preco: m.preco, data: m.data });
      else { c = m.preco; altas.push({ nome: p.nome, atual, preco: m.preco, data: m.data }); }
    }
    C.set(p.id, c);
  });

  // fichas refeitas (mesma conta do _resyncFichasCore: compra ÷ conversão ÷ (1 − perda))
  const ingsDe = {};
  ings.forEach(i => { (ingsDe[i.ficha_id] = ingsDe[i.ficha_id] || []).push(i); });
  const uso = (mapa, id) => {
    const x = porId.get(id);
    if (!x) return 0;
    const r = 1 - (Number(x.perda) || 0) / 100;
    return r > 0 ? (mapa.get(id) || 0) / (Number(x.fator_conversao) || 1) / r : 0;
  };
  const refazer = mapa => {
    let mudou = true;
    for (let passe = 0; mudou && passe < 12; passe++) {
      mudou = false;
      fichaDe.forEach((f, pid) => {
        const tot = (ingsDe[f.id] || []).reduce((s, i) => s + (Number(i.quantidade) || 0) * uso(mapa, i.ingrediente_id), 0);
        const porcao = Number(f.rendimento) > 0 ? tot / Number(f.rendimento) : tot;
        if (Math.abs((mapa.get(pid) || 0) - porcao) > 0.0005) { mapa.set(pid, porcao); mudou = true; }
      });
    }
  };
  refazer(N); refazer(C);

  // No card: custo de hoje (o mesmo da tela) + a alta. Assim a diferença é só preço de insumo.
  let pratos = 0;
  _pc.prods.forEach(p => {
    p._custoCons = null; p._consPor = null;
    const f = fichaDe.get(p.id);
    if (p._ficha && f) {
      const alta = (C.get(p.id) || 0) - (N.get(p.id) || 0);
      if (alta > 0.005) {
        p._custoCons = p._custo + alta;
        const rend = Number(f.rendimento) > 0 ? Number(f.rendimento) : 1;
        (ingsDe[f.id] || []).forEach(i => {
          const d = (Number(i.quantidade) || 0) * (uso(C, i.ingrediente_id) - uso(N, i.ingrediente_id)) / rend;
          if (d > 0.005 && (!p._consPor || d > p._consPor.d)) p._consPor = { nome: porId.get(i.ingrediente_id)?.nome || 'insumo', d };
        });
      }
    } else if (!p._ficha) {
      const pr = porId.get(p.id), n = N.get(p.id) || 0, c = C.get(p.id) || 0;
      const perda = Number(pr?.perda) || 0;
      if (pr && c > n + 0.005 && perda < 100) {
        p._custoCons = c / (Number(pr.fator_conversao) || 1) / (1 - perda / 100);
        if (p._custoCons > p._custo + 0.005) p._consPor = { nome: 'maior preço pago', d: p._custoCons - p._custo };
        else p._custoCons = null;
      }
    }
    if (p._custoCons != null) pratos++;
  });
  const razao = (a, b) => (b.atual > 0 ? b.preco / b.atual : 0) - (a.atual > 0 ? a.preco / a.atual : 0);
  suspeitos.sort(razao); altas.sort(razao);
  _pcCons.info = { desde, subiram: altas.length, altas, pratos, suspeitos, nRec: recs.length };
}

function pcToggleCons() {
  if (!_pc.cfg) return;
  _pcCons.aberto = !_pcCons.aberto;
  _pcConsPainel();
  if (_pcCons.aberto && !_pc.fat)
    _pcLerDespesas().then(_pcConsPainel).catch(e => console.warn('cenário conservador: despesas', e));
}

function pcConsLigar(on) {
  _pcCons.ligado = !!on;
  try { localStorage.setItem('pc-cons', on ? '1' : '0'); } catch (e) { /* sem storage: só não lembra */ }
  _pcRenderPrecos();
}

// Formata enquanto digita: só reais inteiros, com ponto de milhar (1150000 → 1.150.000).
function pcConsMascara(inp) {
  const d = inp.value.replace(/,.*$/, '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  inp.value = d ? Number(d).toLocaleString('pt-BR') : '';
}

async function pcConsFat(canal, txt) {
  let s = String(txt || '').trim();
  if (/^\d{1,3}(\.\d{3})+$/.test(s.replace(/^R\$\s*/, ''))) s = s.replace(/\./g, '');   // 1.150.000
  const v = s ? _pcLerNum(s) : null;
  if (v != null && !(v > 0)) { toast('Digite o faturamento do mês em reais, ex.: 1.150.000', 'erro'); _pcConsPainel(); return; }
  let val = v == null ? null : Math.round(v);
  const f = _pcConsFat(canal);
  if (val != null && f && val === Math.round(f.menor.valor)) val = null;   // igual ao menor mês: segue o menor mês
  if (val === (Number(_pc.cfg.cons?.[canal]) > 0 ? Math.round(_pc.cfg.cons[canal]) : null)) return;   // nada mudou
  if (await _pcSalvar(c => { c.cons = { ...(c.cons || {}), [canal]: val }; })) {
    const g = _pcConsFat(canal);
    if (g) toast(`${_PC_NOME_CANAL[canal]}: cenário conservador com faturamento de R$ ${Math.round(g.min).toLocaleString('pt-BR')}${val == null ? ' (menor mês)' : ''}.`, 'ok');
    _pcRenderPrecos();
  } else _pcConsPainel();
}

function _pcConsLucroHTML(r0) {
  if (!_pc.fat) return '<div class="small text-muted">Lendo as despesas do Financeiro…</div>';
  const cp = _pcConsCompromissos();
  if (!cp) return '<div class="small text-muted">O Financeiro ainda não tem mês fechado: sem compromissos para somar.</div>';
  const lm = _pcConsLucroMin(), extra = Number(_pc.cfg.cons?.extra) || 0;
  const lista = cp.contas.map(x => `<label><input type="checkbox" class="form-check-input m-0" data-conta="${esc(x.conta)}" ${x.entra ? 'checked' : ''}
      onchange="pcConsConta(this.dataset.conta, this.checked)"><span>${esc(x.conta)}</span><span class="v">${r0(x.mes)}</span></label>`).join('');
  const canais = _PC_CANAIS.map(k => {
    const alvo = _pc.cfg[k].luc, usa = lm && lm.pct > alvo;
    return `${_PC_NOME_CANAL[k]}: alvo ${_pcPct(alvo)} → ${usa ? `<b>${_pcPct(lm.pct)}</b>` : 'fica no alvo'}`;
  }).join(' · ');
  return `
    <div class="small text-muted mb-1">Contas de “fora da operação” no Financeiro, empresa toda (Centro + P10), média por mês de ${cp.meses.map(_pcMesNome).join(' + ')}. Marque o que o lucro tem que pagar.</div>
    ${lista ? `<div class="pc-cons-contas">${lista}</div>` : '<div class="small text-muted">Nenhuma conta de fora da operação nos meses fechados.</div>'}
    <div class="d-flex flex-wrap gap-2 align-items-center mt-2">
      <label class="small mb-0" for="pc-cons-extra">Outros compromissos por mês (o que não é lançado no Financeiro)</label>
      <span class="input-group input-group-sm" style="width:170px"><span class="input-group-text">R$</span>
        <input type="text" inputmode="numeric" class="form-control text-end" id="pc-cons-extra" value="${extra > 0 ? extra.toLocaleString('pt-BR') : '0'}"
          onfocus="this.select()" oninput="pcConsMascara(this)" onblur="pcConsExtra(this.value)" onkeydown="if(event.key==='Enter')this.blur()"></span>
    </div>
    ${lm ? `<div class="pc-cons-usando mt-2">Compromissos <b>${r0(lm.total)}</b> por mês ÷ faturamento mínimo das duas lojas <b>${r0(lm.fatMin)}</b> = lucro mínimo <b>${_pcPct(lm.pct)}</b></div>
      <div class="small mt-1">${canais}</div>`
      : '<div class="small text-muted mt-2">Nada marcado: o lucro do cenário conservador fica no alvo de cada canal.</div>'}`;
}

// Faturamento para pagar as contas, por loja, com os preços e custos de HOJE (realizado dos
// meses fechados): margem de contribuição = 1 − tudo que varia com a venda (CMV, imposto,
// cartão, comissão, variável, app, motoboy). Fixo = o lançado na loja. Compromissos da empresa
// divididos pelo faturamento médio de cada loja (mesma regra do lucro mínimo).
const _PC_CONS_VARIAVEIS = ['cmv', 'imposto_venda', 'taxa_cartao', 'antecipacao_cartao', 'comissao_venda', 'variavel',
  'delivery_comissao', 'delivery_entrega', 'delivery_campanha'];
function _pcConsEquilibrio() {
  const cp = _pcConsCompromissos();
  const lojas = _PC_CANAIS.map(canal => {
    const r = _pcDespResumo(canal), f = _pcConsFat(canal);
    if (!r.n || !f) return null;
    const varPct = _PC_CONS_VARIAVEIS.reduce((s, g) => s + (r.pct(g) || 0), 0);
    return { canal, u: r.u, media: r.fatMes, min: f.min, mc: 1 - varPct / 100, fixo: r.soma('fixo') / r.n };
  }).filter(Boolean);
  if (!lojas.length) return null;
  const somaMedia = lojas.reduce((s, l) => s + l.media, 0), comp = cp?.total || 0;
  const conta = l => {
    l.eq = l.mc > 0 ? l.fixo / l.mc : Infinity;                    // paga o fixo a partir de
    l.eqTudo = l.mc > 0 ? (l.fixo + l.comp) / l.mc : Infinity;     // paga fixo + compromissos
    l.noMin = l.mc * l.min - l.fixo - l.comp;                       // sobra (+) ou falta (−) no mês mínimo
    l.naMedia = l.mc * l.media - l.fixo - l.comp;
  };
  lojas.forEach(l => { l.comp = somaMedia > 0 ? comp * l.media / somaMedia : 0; conta(l); });
  const emp = { u: 'Empresa', media: somaMedia, min: lojas.reduce((s, l) => s + l.min, 0),
    mc: somaMedia > 0 ? lojas.reduce((s, l) => s + l.mc * l.media, 0) / somaMedia : 0,
    fixo: lojas.reduce((s, l) => s + l.fixo, 0), comp };
  conta(emp);
  return { lojas, emp, meses: cp?.meses || [] };
}

function _pcConsEquilibrioHTML(r0) {
  if (!_pc.fat) return '';
  const e = _pcConsEquilibrio();
  if (!e) return '<div class="small text-muted">O Financeiro ainda não tem mês fechado.</div>';
  const fat = v => isFinite(v) ? r0(v) : 'não paga';
  const res = v => `<span class="${v >= 0 ? 'pc-cons-sobra' : 'pc-cons-falta'}">${v >= 0 ? 'sobra' : 'falta'} ${r0(Math.abs(v))}</span>`;
  const cartao = (l, tot) => `<div class="pc-cons-loja${tot ? ' tot' : ''}">
      <div class="tit">${esc(l.u)}${l.canal ? ` <span>${_PC_NOME_CANAL[l.canal]}</span>` : ''}</div>
      <div class="l"><span>Margem de contribuição</span><b>${_pcPct(l.mc * 100)}</b></div>
      <div class="l"><span>Fixo / mês</span><b>${r0(l.fixo)}</b></div>
      <div class="l"><span>Compromissos / mês</span><b>${r0(l.comp)}</b></div>
      <div class="l"><span>Paga o fixo a partir de</span><b>${fat(l.eq)}</b></div>
      <div class="l destaque"><span>Paga tudo a partir de</span><b>${fat(l.eqTudo)}</b></div>
      <div class="l"><span>Na média de hoje (${r0(l.media)})</span>${res(l.naMedia)}</div>
      <div class="l"><span>No faturamento mínimo (${r0(l.min)})</span>${res(l.noMin)}</div>
    </div>`;
  return `
    <div class="small text-muted mb-1">Com os preços e custos de hoje: CMV e despesas realizados em ${e.meses.map(_pcMesNome).join(' + ') || 'meses fechados'}. Compromissos = os marcados acima, divididos pelo faturamento de cada loja.</div>
    <div class="pc-cons-lojas">${e.lojas.map(l => cartao(l)).join('')}${e.lojas.length > 1 ? cartao(e.emp, true) : ''}</div>
    <div class="small text-muted">Margem de contribuição: o que sobra de cada R$ 100 vendidos para pagar fixo, compromissos e lucro. A linha Empresa usa o mix de vendas de hoje entre as lojas. O fixo do Centro inclui a Central de Produção, o Estoque Central e o administrativo (o Financeiro ainda não separa).</div>`;
}

async function pcConsConta(nome, on) {
  const ok = await _pcSalvar(c => { c.cons = { ...(c.cons || {}), contas: { ...(c.cons?.contas || {}), [nome]: !!on } }; });
  if (ok) _pcRenderPrecos(); else _pcConsPainel();
}

async function pcConsExtra(txt) {
  const d = String(txt || '').replace(/,.*$/, '').replace(/\D/g, '');
  const val = d ? Number(d) : 0;
  if (val === (Number(_pc.cfg.cons?.extra) || 0)) return;
  if (await _pcSalvar(c => { c.cons = { ...(c.cons || {}), extra: val }; })) {
    toast(`Outros compromissos: R$ ${val.toLocaleString('pt-BR')} por mês.`, 'ok');
    _pcRenderPrecos();
  } else _pcConsPainel();
}

function _pcConsPainel() {
  const btn = document.getElementById('pc-cons-btn');
  if (btn) {
    btn.classList.toggle('btn-warning', _pcCons.ligado);
    btn.classList.toggle('btn-outline-secondary', !_pcCons.ligado);
    btn.setAttribute('aria-expanded', String(_pcCons.aberto));
    btn.innerHTML = `<i class="bi bi-shield-exclamation"></i> Cenário conservador${_pcCons.ligado ? ': ligado' : ''}`;
  }
  const el = document.getElementById('pc-cons');
  if (!el) return;
  el.classList.toggle('d-none', !_pcCons.aberto);
  if (!_pcCons.aberto) return;
  // quem está digitando num campo não perde o texto quando a leitura dos preços termina
  const ativo = el.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' ? document.activeElement : null;
  const manter = ativo && ativo.type === 'text' ? { id: ativo.id, v: ativo.value, a: ativo.selectionStart, b: ativo.selectionEnd } : null;
  _pcConsPainelHTML(el);
  if (manter) {
    const e = document.getElementById(manter.id);
    if (e) { e.value = manter.v; pcConsMascara(e); e.focus(); try { e.setSelectionRange(manter.a, manter.b); } catch (x) { /* sem seleção */ } }
  }
}

function _pcConsPainelHTML(el) {
  const r0 = v => 'R$ ' + Math.round(v || 0).toLocaleString('pt-BR');
  const dt = d => String(d || '').split('-').reverse().join('/');
  const campo = canal => {
    const f = _pcConsFat(canal), val = _pc.cfg.cons?.[canal], fx = _pc.cfg[canal].fix;
    const ref = f ? `Média ${r0(f.media)} · menor mês ${r0(f.menor.valor)} (${_pcMesNome(f.menor.mes)})`
      : (_pc.fat ? 'O Financeiro ainda não tem mês fechado desta unidade: o fixo não muda.' : 'Lendo o faturamento…');
    return `<div>
      <label class="d-block mb-0" for="pc-cons-${canal}"><span class="plan-painel-rot">Faturamento mínimo / mês · ${_PC_NOME_CANAL[canal]} (${_PC_UNI[canal]})</span></label>
      <span class="input-group input-group-sm" style="width:190px"><span class="input-group-text">R$</span>
        <input type="text" inputmode="numeric" class="form-control text-end" id="pc-cons-${canal}"
          value="${val > 0 ? Math.round(val).toLocaleString('pt-BR') : (f ? Math.round(f.menor.valor).toLocaleString('pt-BR') : '')}"
          onfocus="this.select()" oninput="pcConsMascara(this)" onblur="pcConsFat('${canal}', this.value)" onkeydown="if(event.key==='Enter')this.blur()"></span>
      ${f ? `<div class="pc-cons-usando mt-1">Calculando com <b>${r0(f.min)}</b> ${val > 0
        ? `(valor digitado) · <button type="button" class="btn btn-link btn-sm p-0 align-baseline" onclick="pcConsFat('${canal}','')">voltar ao menor mês</button>`
        : `(menor mês, ${_pcMesNome(f.menor.mes)})`}</div>` : ''}
      <div class="small text-muted">${ref}</div>
      ${f && f.digitado && f.digitado > f.media ? '<div class="small text-danger">Acima da média: o fixo fica como está.</div>' : ''}
      ${f ? `<div class="small mt-1">Fixo ${_pcPct(fx)} → <b>${_pcPct(fx * f.fator)}</b> <span class="text-muted">(${r0(fx / 100 * f.media)} por mês ÷ ${r0(f.min)})</span></div>` : ''}
    </div>`;
  };
  const i = _pcCons.info;
  let custo;
  if (_pcCons.erro) custo = `<div class="pc-aviso mb-0">Não consegui ler os preços pagos: ${esc(_msgErroBanco(_pcCons.erro))}
      <button type="button" class="link" onclick="_pcConsCarregar()">Tentar de novo</button></div>`;
  else if (_pcCons.carregando) custo = '<div class="small text-muted">Lendo os recebimentos dos últimos 90 dias e refazendo as fichas…</div>';
  else if (!i) custo = '<div class="small text-muted">Ao ligar, cada insumo passa a valer o maior preço pago nos últimos 90 dias e as fichas são refeitas com esses preços.</div>';
  else custo = `<div class="small">Desde ${dt(i.desde)}: <b>${i.subiram}</b> insumos foram comprados acima do preço de hoje; <b>${i.pratos}</b> produtos de venda ficam com custo maior.</div>
    ${i.altas.length ? `<details class="small mt-1"><summary>Maiores altas usadas</summary>
      <ul class="mb-0 mt-1">${i.altas.slice(0, 15).map(x => `<li>${esc(x.nome)}: hoje ${brl(x.atual)}, pago ${brl(x.preco)} em ${dt(x.data)}${x.atual > 0 ? ` (+${_pcPct((x.preco / x.atual - 1) * 100)})` : ''}</li>`).join('')}</ul></details>` : ''}
    ${i.suspeitos.length ? `<details class="small mt-1"><summary>${i.suspeitos.length} ${i.suspeitos.length === 1 ? 'preço ficou' : 'preços ficaram'} de fora: mais de ${_PC_CONS_SUSPEITO}× o preço de hoje, cara de erro no recebimento</summary>
      <ul class="mb-0 mt-1">${i.suspeitos.slice(0, 15).map(x => `<li>${esc(x.nome)}: hoje ${brl(x.atual)}, pago ${brl(x.preco)} em ${dt(x.data)}</li>`).join('')}</ul>
      ${i.suspeitos.length > 15 ? `<div class="text-muted">e mais ${i.suspeitos.length - 15}.</div>` : ''}</details>` : ''}`;
  el.innerHTML = `
    <div class="form-check form-switch mb-2">
      <input class="form-check-input" type="checkbox" role="switch" id="pc-cons-on" ${_pcCons.ligado ? 'checked' : ''} onchange="pcConsLigar(this.checked)">
      <label class="form-check-label fw-bold" for="pc-cons-on">Calcular os preços mínimos no cenário conservador</label>
    </div>
    <div class="plan-painel-grade">${campo('salao')}${campo('deliv')}</div>
    <div class="mt-2"><span class="plan-painel-rot">Lucro mínimo: o mês fraco tem que pagar os compromissos</span>${_pcConsLucroHTML(r0)}</div>
    <div class="mt-3"><span class="plan-painel-rot">Faturamento para pagar as contas, por loja</span>${_pcConsEquilibrioHTML(r0)}</div>
    <div class="mt-3"><span class="plan-painel-rot">Custo dos insumos: maior preço pago</span>${custo}</div>
    <div class="plan-como mt-2"><dl>
      <dt>Faturamento</dt><dd>o fixo em reais não cai quando a venda cai. Num mês fraco ele pesa mais no preço; impostos, cartão, comissão e variável continuam como % da venda.</dd>
      <dt>Insumos</dt><dd>cada insumo pelo maior preço pago nos últimos 90 dias (no tamanho padrão do cadastro). Insumo sem compra no período fica no preço de hoje.</dd>
      <dt>Lucro</dt><dd>no cenário conservador vale o maior entre o lucro alvo de cada canal e o lucro mínimo que paga os compromissos marcados.</dd>
      <dt>Só na tela</dt><dd>nada muda no cadastro, nas fichas ou no PDV. Os faturamentos mínimos ficam gravados; ligar e desligar vale só para você.</dd>
      <dt>Dados</dt><dd>o PDV tem venda desde 16/07/2026. O menor mês sai dos meses fechados pelo Financeiro, então ainda é de poucos meses.</dd>
    </dl></div>`;
}

// ── composição (parâmetros do markup) ───────────────────────────────────────
const _PC_CAMPOS = {
  salao: [['imp', 'Impostos', '%'], ['com', 'Comissão', '%'], ['tax', 'Taxas de cartão', '%'],
          ['var', 'Variável / perdas', '%'], ['fix', 'Custos fixos', '%'], ['luc', 'Lucro', '%']],
  deliv: [['fix', 'Custo fixo (delivery)', '%'], ['var', 'Variável (embalagem, gás…)', '%'], ['ci', 'Cartão + imposto', '%'], ['com', 'Comissão do app', '%'],
          ['luc', 'Lucro', '%'], ['eg', 'Entrega por pedido', 'R$'], ['fg', 'Campanha por pedido', 'R$'], ['tk', 'Ticket médio', 'R$']],
};

function _pcCompChip() {
  const c = _pc.cfg, chip = document.getElementById('pc-comp-chip');
  const rev = `<span class="sep"></span>Revenda <b>÷${_pcNum(c.revcmv / 100)}</b>`
    + `<span class="sep"></span><span class="pc-comp-acao">${_pc.compAberta ? 'Fechar' : 'Ver a conta'} <i class="bi bi-chevron-${_pc.compAberta ? 'up' : 'down'}"></i></span>`;
  if (_pc.canal === 'salao') {
    const alvo = _pcCmvAlvoSalao('normal');
    chip.innerHTML = `<i class="bi bi-sliders"></i> <span class="pc-comp-tit">Composição do preço</span> Markup <b>${alvo ? _pcNum(100 / alvo) : '—'}</b><span class="sep"></span>CMV alvo <b>${_pcPct(alvo)}</b>${rev}`;
  } else {
    const d = c.deliv;
    chip.innerHTML = `<i class="bi bi-sliders"></i> <span class="pc-comp-tit">Composição do preço</span> Coef. entrega <b>${_pcPct(d.tk > 0 ? (d.eg + d.fg) / d.tk * 100 : null)}</b><span class="sep"></span>Comissão <b>${_pcPct(d.com)}</b>${rev}`;
  }
  chip.setAttribute('aria-expanded', String(_pc.compAberta));
}

function pcToggleComp() {
  if (!_pc.cfg) return;
  _pc.compAberta = !_pc.compAberta;
  try { localStorage.setItem('pc-comp-fechado', _pc.compAberta ? '0' : '1'); } catch (e) { /* sem storage: só não lembra */ }
  const painel = document.getElementById('pc-comp');
  painel.classList.toggle('d-none', !_pc.compAberta);
  if (_pc.compAberta) _pcCompPainel();
  _pcCompChip();
}

function _pcCompPainel() {
  const canal = _pc.canal, obj = _pc.cfg[canal];
  const painel = document.getElementById('pc-comp');
  painel.dataset.canal = canal;
  const campo = (grupo, k, rot, un, val) => `
    <label class="d-block mb-0"><span class="plan-painel-rot">${rot}</span>
      <span class="input-group input-group-sm" style="width:150px">
        ${un === 'R$' ? '<span class="input-group-text">R$</span>' : ''}
        <input type="text" inputmode="decimal" class="form-control text-end" value="${_pcNum(val, un === 'R$' ? 2 : 1)}"
          oninput="pcComp('${grupo}','${k}',this.value,false)" onchange="pcComp('${grupo}','${k}',this.value,true)">
        ${un === '%' ? '<span class="input-group-text">%</span>' : ''}
      </span></label>`;
  painel.innerHTML = `
    <div class="plan-painel-grade">
      ${_PC_CAMPOS[canal].map(([k, r, u]) => campo(canal, k, r, u, obj[k])).join('')}
      ${campo('rev', 'revcmv', 'CMV alvo revenda', '%', _pc.cfg.revcmv)}
    </div>
    <div class="plan-como" id="pc-comp-resumo"></div>`;
  _pcCompResumo();
}

function _pcCompResumo() {
  const el = document.getElementById('pc-comp-resumo');
  if (!el) return;
  const c = _pc.cfg, rc = c.revcmv / 100;
  const revTxt = `<dt>Revenda</dt><dd>mínimo = custo ÷ ${_pcNum(rc)} (markup ${rc > 0 ? _pcNum(1 / rc) : '—'}). Vale para item marcado como revenda no cadastro.</dd>`;
  const fC = _pcConsAtivo() ? _pcConsFat(_pc.canal) : null, sC = _pcConsAtivo() ? _pcCompEf(_pc.canal) : null;
  const consTxt = sC ? `<dt>Conservador</dt><dd>ligado: fixo ${_pcPct(c[_pc.canal].fix)} → <b>${_pcPct(sC.fix)}</b>${fC ? ` (faturamento de R$ ${Math.round(fC.min).toLocaleString('pt-BR')})` : ''}${sC.luc !== c[_pc.canal].luc ? `, lucro ${_pcPct(c[_pc.canal].luc)} → <b>${_pcPct(sC.luc)}</b> (paga os compromissos)` : ''}, insumos no maior preço pago em 90 dias. Os cards usam essa conta.</dd>` : '';
  if (_pc.canal === 'salao') {
    const s = c.salao, varTot = s.imp + s.com + s.tax + s.var, alvo = _pcCmvAlvoSalao('normal');
    el.innerHTML = `<dl>
      <dt>Variáveis</dt><dd>${_pcPct(varTot)} (impostos + comissão + cartão + perdas)</dd>
      <dt>Markup</dt><dd>1 ÷ (1 − (variáveis ${_pcPct(varTot)} + fixos ${_pcPct(s.fix)} + lucro ${_pcPct(s.luc)})) = 1 ÷ ${alvo ? _pcNum(alvo / 100, 3) : '—'} = <b>${alvo ? _pcNum(100 / alvo) : '—'}</b></dd>
      <dt>CMV alvo</dt><dd>o que sobra para a comida: ${_pcPct(alvo)} do preço (= 1 ÷ markup).</dd>
      <dt>Mínimo</dt><dd>custo da ficha × markup. Ex.: ficha de R$ 20,00 → mínimo ${alvo ? brl(20 * 100 / alvo) : '—'}.</dd>
      ${revTxt}
      ${consTxt}
      <dt>De onde vem</dt><dd>A aba <b>Despesas</b> traz os % reais do Financeiro (botão "Usar estes números"). O lucro é decisão sua. CMV entra pela ficha, não soma no fixo.</dd></dl>`;
  } else {
    const d = c.deliv;
    el.innerHTML = `<dl>
      <dt>%MNT</dt><dd>${_pcPct(d.fix + d.var + d.ci)} (fixo + variável + cartão/imposto).</dd>
      <dt>Próprio</dt><dd>mínimo = custo ÷ (1 − (%MNT ${_pcPct(d.fix + d.var + d.ci)} + lucro ${_pcPct(d.luc)})) = custo ÷ ${_pcNum(1 - (d.fix + d.var + d.ci + d.luc) / 100, 3)} → markup <b>${(1 - (d.fix + d.var + d.ci + d.luc) / 100) > 0 ? _pcNum(1 / (1 - (d.fix + d.var + d.ci + d.luc) / 100)) : '—'}</b></dd>
      <dt>Coeficiente</dt><dd>${_pcPct(d.tk > 0 ? (d.eg + d.fg) / d.tk * 100 : null)} = (entrega por pedido + campanha por pedido) ÷ ticket médio.</dd>
      <dt>iFood</dt><dd>(próprio + próprio × coeficiente) ÷ (1 − comissão ${_pcPct(d.com)}) = próprio × <b>${_pcMultApp(d) ? _pcNum(_pcMultApp(d)) : '—'}</b>. O preço do PDV no delivery é o do iFood, então o mínimo do card = mínimo próprio × esse número. Produto marcado como app próprio (Cliente Fiel) usa o mínimo próprio.</dd>
      ${revTxt}${consTxt}</dl>`;
  }
}

async function pcComp(grupo, k, txt, salvar) {
  const v = _pcLerNum(txt);
  if (!isFinite(v) || v < 0) return;
  if (grupo === 'rev') { if (!(v > 0 && v < 100)) return; _pc.cfg.revcmv = v; }
  else _pc.cfg[grupo][k] = v;
  _pcCompChip();
  _pcCompResumo();
  const { base, lista } = _pcLista();
  _pcKpis(base); _pcSitSeg(base); _pcRenderCards(lista);
  if (salvar) await _pcSalvar(c => { if (grupo === 'rev') c.revcmv = v; else c[grupo][k] = v; });
}

// ── PDF de preços ───────────────────────────────────────────────────────────
// Para quem muda o preço no iComanda e para quem atualiza o cardápio impresso: o cardápio
// inteiro do canal, por seção e grupo, com o id do iComanda, o preço de hoje (PDV) e o
// preço novo (proposto). O que muda vem com destaque e também numa lista no começo.
// Abre numa janela pronta para imprimir ("Salvar como PDF"), igual aos outros relatórios.
async function _pcLerPdvIds() {
  const linhas = await _pcPaginado('pdv_map', 'icomanda_produto_id,produto_id',
    q => q.eq('status', 'mapeado').not('produto_id', 'is', null).order('icomanda_produto_id'));
  const m = new Map();
  linhas.forEach(r => { (m.get(r.produto_id) || m.set(r.produto_id, []).get(r.produto_id)).push(r.icomanda_produto_id); });
  return m;
}

async function pcExportarPdf(qual) {
  if (!_pc.cfg) return;
  const w = window.open('', '_blank');      // abre já no clique, senão o navegador bloqueia
  if (!w) { toast('O navegador bloqueou a janela do PDF. Libere as janelas (pop-ups) deste site e tente de novo.', 'erro'); return; }
  w.document.write('<p style="font-family:system-ui,sans-serif;padding:24px;color:#5f6d69">Montando o PDF de preços…</p>');
  let semIds = false;
  if (!_pc.pdvIds) {
    try { _pc.pdvIds = await _pcLerPdvIds(); }
    catch (e) { semIds = true; console.error('pdv_map:', e); }
  }
  const canais = qual === 'ambos' ? _PC_CANAIS : [qual];
  w.document.open();
  w.document.write(_pcPdfHTML(canais.filter(ch => _PC_CANAIS.includes(ch)), semIds));
  w.document.close();
}

function _pcPdfDados(canal) {
  const prods = _pc.prods.filter(p => _pcNoCanal(p, canal));
  const porGrupo = new Map();
  prods.forEach(p => (porGrupo.get(p._grupo) || porGrupo.set(p._grupo, []).get(p._grupo)).push(p));
  const blocos = [];
  _pc.cfg.secoes[canal].forEach(x => {
    const gs = x.grupos.filter(g => porGrupo.has(g));
    if (gs.length) blocos.push({ nome: x.nome, grupos: gs });
  });
  const sem = [...porGrupo.keys()].filter(g => !_pcSecaoDe(g, canal)).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  if (sem.length) blocos.push({ nome: blocos.length ? 'Outros' : 'Cardápio', grupos: sem });
  const item = p => {
    const novo = _pcPreco(p), muda = _pcTemProposta(p);
    return { p, atual: p.preco_venda, novo, muda, ids: (_pc.pdvIds?.get(p.id) || []),
             app: canal === 'deliv' && _pc.sets.appProprio.has(p.id), secao: _pcSecaoDe(p._grupo, canal)?.nome || '' };
  };
  const secoes = blocos.map(b => ({ nome: b.nome, grupos: b.grupos.map(g => ({ nome: g, itens: porGrupo.get(g).slice().sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')).map(item) })) }));
  const todos = secoes.flatMap(s => s.grupos.flatMap(g => g.itens));
  return { secoes, todos, mudam: todos.filter(x => x.muda) };
}

function _pcPdfHTML(canais, semIds) {
  const agora = new Date();
  const hoje = agora.toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' });
  const r$ = v => v > 0 ? 'R$ ' + _pcNum(v) : '—';
  const varPct = x => x.atual > 0 ? (x.novo / x.atual - 1) * 100 : null;
  const seta = x => { const v = varPct(x); if (v == null) return '<span class="var">novo</span>'; return `<span class="var ${v >= 0 ? 'sobe' : 'desce'}">${v >= 0 ? '▲' : '▼'} ${_pcNum(Math.abs(v), 1)}%</span>`; };
  const ids = x => x.ids.length ? x.ids.join(' · ') : '<span class="semid">sem id</span>';
  const box = '<span class="box" aria-hidden="true"></span>';

  const paginas = canais.map((canal, ci) => {
    const deliv = canal === 'deliv', d = _pcPdfDados(canal), nome = _PC_NOME_CANAL[canal];
    const sobe = d.mudam.filter(x => x.novo > x.atual).length, desce = d.mudam.filter(x => x.novo < x.atual).length;
    const somaDe = d.mudam.reduce((s, x) => s + x.atual, 0), somaPara = d.mudam.reduce((s, x) => s + x.novo, 0);
    const medio = somaDe > 0 ? (somaPara / somaDe - 1) * 100 : null;
    const ondeImpresso = deliv ? 'App' : 'Cardápio';
    const colPreco = ['Preço hoje', 'Preço novo'];   // delivery: o preço do PDV já é o do iFood (ou do app próprio)
    const ncol = 3 + colPreco.length;

    const linha = (x, i) => `<tr class="${x.muda ? 'muda' : (i % 2 ? 'par' : '')}">
        <td class="c-chk">${box}</td>
        <td class="c-id">${ids(x)}</td>
        <td class="c-nome">${esc(x.p.nome)}${x.p._rev ? '<span class="tag">revenda</span>' : ''}${x.app ? '<span class="tag">app próprio</span>' : ''}</td>
        <td class="c-num ${x.muda ? 'antigo' : ''}">${r$(x.atual)}</td>
        <td class="c-num novo">${x.muda ? `<span class="pill">${r$(x.novo)}</span>${seta(x)}` : `<span class="igual">${r$(x.novo)}</span>`}</td>
      </tr>`;

    const resumo = d.mudam.length ? `
      <section class="resumo">
        <div class="resumo-cab">
          <div><h2>O que muda</h2><p>Atualize no iComanda${deliv ? ', no app' : ' e no cardápio impresso'} e marque cada item. Depois confirme em “Já mudei no PDV” na Precificação.</p></div>
          <div class="resumo-n"><b>${d.mudam.length}</b><span>produto${d.mudam.length === 1 ? '' : 's'}</span></div>
        </div>
        <table class="t-resumo"><thead><tr>
          <th class="c-chk2">iComanda</th><th class="c-chk2">${ondeImpresso}</th><th class="c-id">ID iComanda</th><th>Produto</th>
          <th class="c-num">Hoje</th><th class="c-num">Novo</th></tr></thead>
        <tbody>${d.mudam.slice().sort((a, b) => a.p.nome.localeCompare(b.p.nome, 'pt-BR')).map(x => `<tr>
          <td class="c-chk2">${box}</td><td class="c-chk2">${box}</td>
          <td class="c-id">${ids(x)}</td>
          <td class="c-nome">${esc(x.p.nome)}<div class="c-grupo">${esc([x.secao, x.p._grupo].filter(Boolean).join(' › '))}</div></td>
          <td class="c-num antigo">${r$(x.atual)}</td>
          <td class="c-num novo"><span class="pill">${r$(x.novo)}</span>${seta(x)}</td>
          </tr>`).join('')}</tbody></table>
        <div class="assina">
          <div><span>Mudado no iComanda por</span><i></i><span>em</span><i class="curta"></i></div>
          <div><span>${deliv ? 'Mudado no app por' : 'Cardápio impresso por'}</span><i></i><span>em</span><i class="curta"></i></div>
        </div>
      </section>` : `<section class="resumo vazio"><div class="resumo-cab"><div><h2>Nenhum preço muda no ${nome}</h2><p>Não há preço proposto: o cardápio abaixo é a tabela atual do PDV.</p></div></div></section>`;

    const indice = d.secoes.map(s => `<span>${esc(s.nome)} <b>${s.grupos.reduce((n, g) => n + g.itens.length, 0)}</b></span>`).join('');
    const cardapio = d.secoes.map(s => {
      const n = s.grupos.reduce((t, g) => t + g.itens.length, 0), m = s.grupos.reduce((t, g) => t + g.itens.filter(x => x.muda).length, 0);
      return `<section class="secao">
        <div class="secao-cab"><h2>${esc(s.nome)}</h2><span>${n} ite${n === 1 ? 'm' : 'ns'}${m ? ` · <b>${m} muda${m === 1 ? '' : 'm'}</b>` : ''}</span></div>
        <table class="t-card"><thead><tr><th class="c-chk">✓</th><th class="c-id">ID iComanda</th><th>Produto</th>${colPreco.map(t => `<th class="c-num">${t}</th>`).join('')}</tr></thead>
        ${s.grupos.map(g => `<tbody class="grupo"><tr class="g-cab"><td colspan="${ncol}">${esc(g.nome)}<span>${g.itens.length}</span></td></tr>${g.itens.map(linha).join('')}</tbody>`).join('')}
        </table>
      </section>`;
    }).join('');

    return `<div class="pagina${ci ? ' quebra' : ''}">
      <header class="capa">
        <div class="capa-esq">
          <div class="marca">Tambaqui de Banda</div>
          <h1>Tabela de preços</h1>
          <div class="canal">${nome}</div>
        </div>
        <div class="capa-dir"><div class="data">${hoje}</div><div class="hora">gerado às ${agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</div></div>
      </header>
      <div class="kpis">
        <div><b>${d.todos.length}</b><span>itens no cardápio</span></div>
        <div class="${d.mudam.length ? 'destaque' : ''}"><b>${d.mudam.length}</b><span>preços mudam${d.mudam.length ? ` · ${sobe} sobem${desce ? `, ${desce} descem` : ''}` : ''}</span></div>
        <div><b>${medio != null ? (medio >= 0 ? '+' : '') + _pcNum(medio, 1) + '%' : '—'}</b><span>variação média do que muda</span></div>
      </div>
      <div class="legenda">
        <span><span class="amostra"></span> preço novo, ainda a mudar</span>
        <span>${box} marque ao conferir</span>
        ${deliv ? '<span>Delivery: o preço é o do iFood/99Food; “app próprio” = Cliente Fiel</span>' : ''}
      </div>
      ${semIds ? '<div class="alerta">Os ids do iComanda não puderam ser lidos agora: a coluna ID saiu vazia. Gere de novo em instantes.</div>' : ''}
      ${resumo}
      <div class="titulo-cardapio"><h2>Cardápio completo</h2><div class="indice">${indice}</div></div>
      ${cardapio || '<p class="nota">Nenhum produto ligado neste canal.</p>'}
      <footer class="rodape">Tambaqui de Banda · Tabela de preços ${nome} · ${agora.toLocaleDateString('pt-BR')} · preço novo = proposto na Precificação, ainda não gravado no PDV</footer>
    </div>`;
  }).join('');

  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tabela de preços · ${canais.map(c => _PC_NOME_CANAL[c]).join(' e ')} · ${agora.toLocaleDateString('pt-BR')}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,800&family=Inter:wght@400;500;600;700&display=swap">
<style>
  :root { --teal:#0e6b68; --teal-esc:#0a4f4d; --teal-claro:#e6f1ef; --teal-meio:#c9e2dd; --tinta:#18201d; --cinza:#5f6d69; --linha:#e3e9e7; --zebra:#f7faf9;
          --ambar:#8a5a00; --ambar-claro:#fff3dc; --ambar-forte:#e0a23a; --verde:#1d7a46; --vermelho:#b42318; --creme:#fbf7ee; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4; margin: 12mm 11mm 13mm; }
  body { margin: 0; background: #eef2f1; color: var(--tinta); font: 9.6pt/1.4 Inter, system-ui, sans-serif; }
  .barra { position: sticky; top: 0; display: flex; gap: 12px; align-items: center; padding: 10px 16px; background: var(--teal-esc); color: #fff; font-size: 13px; z-index: 2; }
  .barra button { font: inherit; font-weight: 700; border: 0; border-radius: 6px; padding: 7px 14px; background: #fff; color: var(--teal-esc); cursor: pointer; }
  .pagina { max-width: 190mm; margin: 18px auto; padding: 0 0 18px; background: #fff; box-shadow: 0 2px 14px rgba(0,0,0,.08); }
  .pagina > :not(.capa) { margin-left: 9mm; margin-right: 9mm; }
  .quebra { break-before: page; }

  .capa { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; background: var(--teal); color: #fff; padding: 9mm 9mm 7mm; position: relative; overflow: hidden; }
  .capa::after { content: ""; position: absolute; right: -30mm; top: -30mm; width: 80mm; height: 80mm; border-radius: 50%; background: rgba(255,255,255,.07); }
  .capa::before { content: ""; position: absolute; right: 18mm; bottom: -34mm; width: 60mm; height: 60mm; border-radius: 50%; background: rgba(255,255,255,.05); }
  .marca { font: 800 8.5pt/1 "Bricolage Grotesque", Inter, sans-serif; letter-spacing: .2em; text-transform: uppercase; opacity: .85; }
  h1 { font: 800 25pt/1.05 "Bricolage Grotesque", Inter, sans-serif; margin: 7px 0 6px; letter-spacing: -.01em; }
  .canal { display: inline-block; font-weight: 700; font-size: 10pt; background: #fff; color: var(--teal); border-radius: 99px; padding: 3px 13px; }
  .capa-dir { text-align: right; position: relative; z-index: 1; }
  .data { font-weight: 700; font-size: 10.5pt; } .hora { font-size: 8.5pt; opacity: .8; }

  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-top: 6mm; }
  .kpis div { border: 1px solid var(--linha); border-radius: 9px; padding: 8px 12px; background: var(--zebra); }
  .kpis div.destaque { background: var(--ambar-claro); border-color: #f0d49c; }
  .kpis b { display: block; font: 800 17pt/1.1 "Bricolage Grotesque", Inter, sans-serif; font-variant-numeric: tabular-nums; }
  .kpis span { font-size: 8.3pt; color: var(--cinza); }
  .legenda { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; font-size: 8.2pt; color: var(--cinza); }
  .legenda > span { display: inline-flex; align-items: center; gap: 6px; }
  .amostra { display: inline-block; width: 22px; height: 11px; background: var(--ambar-claro); border-left: 3px solid var(--ambar-forte); border-radius: 2px; }
  .alerta { margin-top: 8px; font-size: 9pt; color: var(--vermelho); }
  .nota { color: var(--cinza); font-size: 8.8pt; }

  .box { display: inline-block; width: 11px; height: 11px; border: 1.4px solid #3b4744; border-radius: 2.5px; background: #fff; vertical-align: -1px; }

  h2 { font: 700 13pt/1.2 "Bricolage Grotesque", Inter, sans-serif; margin: 0; }
  .resumo { margin-top: 6mm; border: 1.5px solid var(--ambar-forte); border-radius: 11px; overflow: hidden; background: #fff; break-inside: auto; }
  .resumo.vazio { border-color: var(--linha); }
  .resumo-cab { display: flex; justify-content: space-between; gap: 12px; align-items: center; background: var(--creme); padding: 9px 13px; border-bottom: 1px solid #f0d49c; }
  .resumo.vazio .resumo-cab { background: var(--zebra); border-bottom: 0; }
  .resumo-cab p { margin: 3px 0 0; font-size: 8.5pt; color: var(--cinza); max-width: 120mm; }
  .resumo-n { text-align: center; background: var(--ambar-forte); color: #fff; border-radius: 9px; padding: 4px 12px; }
  .resumo-n b { display: block; font: 800 16pt/1 "Bricolage Grotesque", Inter, sans-serif; }
  .resumo-n span { font-size: 7.5pt; font-weight: 600; }
  .assina { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 18px; padding: 10px 13px 12px; border-top: 1px solid var(--linha); font-size: 8.3pt; color: var(--cinza); }
  .assina div { display: flex; align-items: flex-end; gap: 6px; }
  .assina i { flex: 1; border-bottom: 1px solid #9aa8a4; height: 14px; } .assina i.curta { flex: 0 0 18mm; }

  .titulo-cardapio { margin-top: 8mm; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px 14px; border-bottom: 2px solid var(--tinta); padding-bottom: 5px; }
  .titulo-cardapio h2 { font-size: 15pt; }
  .indice { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 8.3pt; color: var(--cinza); }
  .indice b { color: var(--tinta); }
  .secao { margin-top: 5mm; }
  .secao-cab { display: flex; justify-content: space-between; align-items: center; background: var(--teal); color: #fff; border-radius: 7px 7px 0 0; padding: 6px 11px; break-after: avoid; }
  .secao-cab h2 { font-size: 11.5pt; text-transform: uppercase; letter-spacing: .07em; }
  .secao-cab span { font-size: 8.3pt; opacity: .92; } .secao-cab b { background: var(--ambar-forte); color: #fff; border-radius: 99px; padding: 1px 8px; }

  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  table.t-card, table.t-resumo { table-layout: fixed; }
  .c-nome { overflow-wrap: anywhere; }
  thead { display: table-header-group; }
  th { font-size: 7.2pt; text-transform: uppercase; letter-spacing: .06em; color: var(--cinza); text-align: left; font-weight: 700; padding: 5px 6px; border-bottom: 1px solid var(--tinta); background: #fff; }
  .t-resumo th { background: #fff; }
  td { padding: 4.6px 6px; border-bottom: 1px solid var(--linha); vertical-align: middle; }
  tr { break-inside: avoid; }
  tr.par td { background: var(--zebra); }
  tr.g-cab td { background: var(--teal-claro); color: var(--teal-esc); font-weight: 700; font-size: 8.8pt; padding: 5px 8px; border-bottom: 1px solid var(--teal-meio); break-after: avoid; }
  tr.g-cab span { font-weight: 500; color: var(--cinza); margin-left: 6px; font-size: 8pt; }
  th.c-id, th.c-num { white-space: normal; line-height: 1.15; vertical-align: bottom; }
  .c-chk { width: 7mm; text-align: center; } .c-chk2 { width: 15mm; text-align: center; }
  th.c-chk, th.c-chk2 { text-align: center; }
  .c-id { width: 22mm; color: var(--cinza); font-size: 8.2pt; white-space: nowrap; }
  .c-num { text-align: right; white-space: nowrap; width: 25mm; }
  .c-nome { font-weight: 500; }
  .c-grupo { color: var(--cinza); font-size: 7.8pt; font-weight: 400; margin-top: 1px; }
  tr.muda td { background: var(--ambar-claro); }
  tr.muda td:first-child { box-shadow: inset 3px 0 0 var(--ambar-forte); }
  tr.muda .c-nome { font-weight: 700; }
  .antigo { color: var(--cinza); text-decoration: line-through; text-decoration-color: rgba(95,109,105,.55); }
  .pill { display: inline-block; font-weight: 800; font-size: 10pt; color: var(--tinta); background: #fff; border: 1.4px solid var(--ambar-forte); border-radius: 6px; padding: 0 6px; }
  .igual { color: var(--cinza); }
  .ifood { color: var(--teal-esc); font-weight: 600; }
  .var { display: block; font-size: 7.3pt; font-weight: 700; margin-top: 1px; }
  .var.sobe { color: var(--ambar); } .var.desce { color: var(--verde); }
  .semid { color: var(--vermelho); font-style: italic; }
  .tag { font-size: 6.8pt; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: #1e40af; background: #e0e7ff; border-radius: 99px; padding: 1px 6px; margin-left: 6px; vertical-align: 1px; }
  .rodape { margin-top: 8mm; padding-top: 6px; border-top: 1px solid var(--linha); font-size: 7.6pt; color: var(--cinza); }
  @media print {
    body { background: #fff; }
    .barra { display: none; }
    .pagina { margin: 0; max-width: none; box-shadow: none; padding-bottom: 0; }
    .pagina > :not(.capa) { margin-left: 0; margin-right: 0; }
    .capa { border-radius: 10px; }
  }
</style></head><body>
<div class="barra"><button type="button" onclick="window.print()">Imprimir / Salvar como PDF</button><span>No destino da impressão, escolha “Salvar como PDF”. Ative “Gráficos de fundo” se as cores não aparecerem.</span></div>
${paginas}
<script>(document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(function () { setTimeout(function () { window.print(); }, 350); });<\/script>
</body></html>`;
}

// ── tela: Despesas ──────────────────────────────────────────────────────────
// Fonte: vw_precificacao_mensal, feita e mantida pelo Financeiro (classificação do plano de
// contas, rateio, competência = vencimento). Aqui só se lê e se converte em % da composição.
// Salão = unidade Centro; Delivery = unidade P10 (nomes curtos já traduzidos pela view).
const _PC_UNI = { salao: 'Centro', deliv: 'P10' };
const _pcMesNome = mes => { const [y, m] = mes.split('-'); return ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'][+m - 1] + '/' + y.slice(2); };
const _PC_GRUPOS_DESP = [
  ['imposto_venda', 'Impostos sobre venda'],
  ['taxa_cartao', 'Taxa de cartão (maquininha)'],
  ['antecipacao_cartao', 'Antecipação do cartão'],
  ['comissao_venda', 'Comissão sobre venda'],
  ['variavel', 'Variável (embalagem, gás, limpeza…)'],
  ['fixo', 'Fixo (pessoal, aluguel, energia…)'],
  ['delivery_comissao', 'App de delivery (comissão + campanha)'],
  ['delivery_entrega', 'Entrega (motoboy)'],
  ['delivery_campanha', 'Campanha no app'],
  ['cmv', 'CMV realizado'],
  ['fora', 'Fora da operação'],
];

async function _pcLerDespesas() {
  const { data, error } = await sb.from('vw_precificacao_mensal')
    .select('mes,unidade,grupo,valor,fechado,tipo,origem').eq('tipo', 'realizado').order('mes');
  if (error) throw error;
  const meses = new Map();   // mes -> { fechado, porUni: { Centro: {grupo: valor} } }
  (data || []).forEach(r => {
    const mes = String(r.mes).slice(0, 7);
    const m = meses.get(mes) || { mes, fechado: false, porUni: {}, origem: {} };
    m.fechado = m.fechado || r.fechado === true;
    (m.porUni[r.unidade] = m.porUni[r.unidade] || {})[r.grupo] = Number(r.valor) || 0;
    if (r.origem) (m.origem[r.unidade] = m.origem[r.unidade] || {})[r.grupo] = r.origem;
    meses.set(mes, m);
  });
  _pc.fat = { meses: [...meses.values()].sort((x, y) => x.mes.localeCompare(y.mes)), conta: null, contaErro: null, aberto: new Set() };
  try { _pc.fat.conta = await _pcLerDespesasConta(_pc.fat.meses.filter(m => m.fechado).map(m => m.mes + '-01')); }
  catch (e) { _pc.fat.contaErro = _msgErroBanco(e); }   // sem o detalhe a tela continua, só não abre os grupos
}

// Detalhe por conta do plano (vw_precificacao_conta, SQL_PRECIFICACAO_DETALHE.sql), mesmas regras
// da view do Financeiro. Devolve Map `mes|unidade|grupo` -> [{ subgrupo, conta, valor }].
async function _pcLerDespesasConta(meses) {
  const porChave = new Map();
  if (!meses.length) return porChave;
  for (let de = 0; ; de += 1000) {
    const { data, error } = await sb.from('vw_precificacao_conta').select('mes,unidade,grupo,subgrupo,conta,valor')
      .in('mes', meses).order('mes').order('unidade').order('grupo').order('subgrupo').order('conta').range(de, de + 999);
    if (error) throw error;
    (data || []).forEach(r => {
      const k = `${String(r.mes).slice(0, 7)}|${r.unidade}|${r.grupo}`;
      (porChave.get(k) || porChave.set(k, []).get(k)).push({ subgrupo: r.subgrupo || 'Sem grupo', conta: r.conta || 'Sem conta', valor: Number(r.valor) || 0 });
    });
    if (!data || data.length < 1000) break;
  }
  return porChave;
}

// Como o Financeiro calcula os grupos que não têm conta no plano (texto do detalhe).
const _PC_DESP_CALCULO = {
  taxa_cartao: 'Valor que a Getnet cobrou em cada venda (arquivo EDI), dividido entre Centro e P10 pela venda no cartão de cada loja. Conferido com o contrato: débito 0,72%, crédito Visa/Master 1,42%, Elo 2,17%, Amex 2,92%.',
  antecipacao_cartao: 'Cessão dos recebíveis ao Santander: 1,45% ao mês sobre o crédito vendido no mês. É estimativa pela taxa do contrato, conferida com o que caiu no banco; o banco de dados ainda não guarda o desconto de cada cessão.',
  delivery_comissao: '21,38% sobre a venda do iFood: diferença entre a venda bruta no PDV e o repasse que caiu no banco (média de ago a out). Junta comissão, entrega do app e campanha.',
};

// Abre/fecha um grupo (ou um subgrupo, chave `grupo|subgrupo`) na tabela de Despesas.
function pcDespAbrir(chave) {
  const s = _pc.fat?.aberto;
  if (!s) return;
  s.has(chave) ? s.delete(chave) : s.add(chave);
  _pcRenderDespesas();
}
function _pcDespClique(ev) {
  if (ev.type === 'keydown' && ev.key !== 'Enter' && ev.key !== ' ') return;
  const tr = ev.target.closest('tr[data-desp]');
  if (!tr) return;
  ev.preventDefault();
  const k = tr.dataset.desp;
  pcDespAbrir(k);
  document.querySelector(`#pc-view-despesas tr[data-desp="${CSS.escape(k)}"]`)?.focus();
}

// Linhas de detalhe de um grupo: subgrupos do plano de contas, e as contas dentro de cada um.
// Soma dos meses fechados ÷ faturamento dos mesmos meses, igual à linha do grupo.
function _pcDespDetalhe(g, r, ncol) {
  const r0 = v => 'R$ ' + Math.round(v || 0).toLocaleString('pt-BR');
  const nota = txt => `<tr class="pc-desp-det"><td colspan="${ncol}" class="small text-muted ps-4">${txt}</td></tr>`;
  if (_PC_DESP_CALCULO[g]) return nota(esc(_PC_DESP_CALCULO[g]));
  if (_pc.fat.contaErro) return nota(`Detalhe por conta ainda não disponível (falta rodar o SQL_PRECIFICACAO_DETALHE.sql): ${esc(_pc.fat.contaErro)}`);
  // junta mês a mês: subgrupo -> conta -> [valor por mês]
  const n = r.fech.length, subs = new Map();
  const add = (sg, ct, i, v) => {
    const s = subs.get(sg) || subs.set(sg, new Map()).get(sg);
    (s.get(ct) || s.set(ct, Array(n).fill(0)).get(ct))[i] += v;
  };
  r.fech.forEach((m, i) => {
    const itens = _pc.fat.conta.get(`${m.mes}|${r.u}|${g}`) || [];
    itens.forEach(x => add(x.subgrupo, x.conta, i, x.valor));
    const dif = (m.porUni[r.u][g] || 0) - itens.reduce((s, x) => s + x.valor, 0);
    if (Math.abs(dif) >= 1) add('Sem detalhe', 'Diferença com o total do Financeiro', i, dif);
  });
  if (!subs.size) return nota('Nenhum lançamento nos meses fechados.');
  const fats = r.fech.map(m => m.porUni[r.u].faturamento);
  const linha = (cls, rot, vals, extra = '') => {
    const tot = vals.reduce((s, v) => s + v, 0);
    return `<tr class="${cls}"${extra}><td>${rot}</td>
      ${vals.map((v, i) => `<td class="text-end">${_pcPct(fats[i] > 0 ? v / fats[i] * 100 : null)}</td>`).join('')}
      <td class="text-end">${_pcPct(r.fat > 0 ? tot / r.fat * 100 : null)}</td>
      <td class="text-end text-nowrap">${r0(tot / n)}</td><td></td></tr>`;
  };
  const somaVet = arrs => arrs.reduce((a, v) => a.map((x, i) => x + v[i]), Array(n).fill(0));
  const total = v => v.reduce((s, x) => s + x, 0);
  const lista = [...subs.entries()].map(([sg, contas]) => ({ sg, contas: [...contas.entries()].sort((a, b) => total(b[1]) - total(a[1])), vals: somaVet([...contas.values()]) }))
    .sort((a, b) => total(b.vals) - total(a.vals));
  const contaHTML = (ct, vals, nivel) => linha(`pc-desp-det pc-desp-n${nivel}`, esc(ct), vals);
  // um subgrupo só (ou subgrupo = a própria conta): mostra as contas direto
  if (lista.length === 1) return lista[0].contas.map(([ct, v]) => contaHTML(ct, v, 1)).join('');
  return lista.map(({ sg, contas, vals }) => {
    if (contas.length === 1) return contaHTML(contas[0][0], vals, 1);   // subgrupo de uma conta só: não precisa abrir
    const k = g + '|' + sg, ab = _pc.fat.aberto.has(k);
    return linha(`pc-desp-det pc-desp-n1 pc-desp-abre${ab ? ' aberto' : ''}`,
        `<span class="pc-desp-seta" aria-hidden="true"></span>${esc(sg)} <span class="small text-muted">· ${contas.length} contas</span>`, vals,
        ` role="button" tabindex="0" aria-expanded="${ab}" data-desp="${esc(k)}"`)
      + (ab ? contas.map(([ct, v]) => contaHTML(ct, v, 2)).join('') : '');
  }).join('');
}

// Soma dos meses fechados ÷ faturamento dos mesmos meses (média ponderada, não média de %).
function _pcDespResumo(canal) {
  const u = _PC_UNI[canal];
  const fech = (_pc.fat?.meses || []).filter(m => m.fechado && m.porUni[u]?.faturamento > 0);
  const soma = g => fech.reduce((s, m) => s + (m.porUni[u][g] || 0), 0);
  const fat = soma('faturamento'), ped = soma('pedidos');
  const pct = g => fat > 0 ? soma(g) / fat * 100 : null;
  return { u, fech, fat, ped, n: fech.length, pct, soma,
    fatMes: fech.length ? fat / fech.length : 0, ticket: ped > 0 ? fat / ped : null,
    porPedido: g => ped > 0 ? soma(g) / ped : null };
}

// O que a view sugere para cada campo da composição. O lucro fica de fora: é decisão do dono.
function _pcDespPropostas(canal) {
  const r = _pcDespResumo(canal);
  if (!r.n) return null;
  const p1 = v => v == null ? null : Math.round(v * 10) / 10, r2 = v => v == null ? null : Math.round(v * 100) / 100;
  if (canal === 'salao') return {
    imp: p1(r.pct('imposto_venda')), tax: p1((r.pct('taxa_cartao') || 0) + (r.pct('antecipacao_cartao') || 0)), com: p1(r.pct('comissao_venda')),
    var: p1(r.pct('variavel')), fix: p1(r.pct('fixo')),
  };
  return {
    fix: p1(r.pct('fixo')), var: p1(r.pct('variavel')),
    ci: p1((r.pct('taxa_cartao') || 0) + (r.pct('antecipacao_cartao') || 0) + (r.pct('imposto_venda') || 0)),
    eg: r2(r.porPedido('delivery_entrega')), fg: r2(r.porPedido('delivery_campanha')), tk: r2(r.ticket),
  };
}

// Quantos produtos do canal mudam de situação se a composição virar `nova`.
function _pcDespImpacto(canal, nova) {
  const prods = _pc.prods.filter(p => _pcNoCanal(p, canal));
  const antes = _pc.cfg[canal];
  const medir = () => {
    let abaixo = 0, somaMin = 0, n = 0;
    prods.forEach(p => {
      const k = _pcCalc(p, _pcPreco(p), canal, 'normal');
      if (k.semCusto || k.semPreco || !isFinite(k.minimo)) return;
      n++; somaMin += k.minimo;
      if (k.adic < 0 && !_pc.sets.isca[canal].has(p.id)) abaixo++;
    });
    return { abaixo, minMedio: n ? somaMin / n : 0 };
  };
  const a = medir();
  let d;
  _pc.cfg[canal] = { ...antes, ...nova };
  try { d = medir(); } finally { _pc.cfg[canal] = antes; }
  return { antes: a, depois: d };
}

async function _pcRenderDespesas() {
  const el = document.getElementById('pc-view-despesas');
  if (!_pc.fat) {
    el.innerHTML = '<div class="pc-vazio">Lendo as despesas do Financeiro…</div>';
    try { await _pcLerDespesas(); }
    catch (e) {
      el.innerHTML = `<div class="pc-aviso">Não deu para ler as despesas do Financeiro (vw_precificacao_mensal): ${esc(_msgErroBanco(e))}</div>`;
      return;
    }
    if (_pc.aba !== 'despesas') return;
  }
  const canal = _pc.canal, c = _pc.cfg, r = _pcDespResumo(canal), nome = _PC_NOME_CANAL[canal];
  if (!r.n) {
    el.innerHTML = `<div class="pc-aviso">O Financeiro ainda não tem mês fechado para a unidade ${esc(r.u)}.</div>`;
    return;
  }
  const prop = _pcDespPropostas(canal);
  const r0 = v => 'R$ ' + Math.round(v || 0).toLocaleString('pt-BR');
  const fora = r.pct('fora');
  const periodo = r.fech.map(m => _pcMesNome(m.mes)).join(' + ');
  const abertos = _pc.fat.meses.filter(m => !m.fechado && m.porUni[r.u]).map(m => _pcMesNome(m.mes));

  // destino de cada grupo na composição deste canal
  const destino = canal === 'salao'
    ? { imposto_venda: 'imp', taxa_cartao: 'tax', antecipacao_cartao: 'tax', comissao_venda: 'com', variavel: 'var', fixo: 'fix' }
    : { imposto_venda: 'ci', taxa_cartao: 'ci', antecipacao_cartao: 'ci', variavel: 'var', fixo: 'fix', delivery_entrega: 'eg', delivery_campanha: 'fg' };
  const notaGrupo = {
    salao: { delivery_comissao: 'pedido de app do Centro: não entra no salão', delivery_entrega: 'idem', delivery_campanha: 'idem',
             cmv: 'só referência: o preço usa a ficha', fora: 'o lucro precisa cobrir' },
    deliv: { delivery_comissao: 'a comissão do app é % do preço do app: ajuste à mão', comissao_venda: 'zero na casa',
             cmv: 'só referência: o preço usa a ficha', fora: 'o lucro precisa cobrir' },
  }[canal];
  const rotCampo = Object.fromEntries(_PC_CAMPOS[canal].map(([k, rot]) => [k, rot]));
  const origemTxt = { rateio_faturamento: 'rateado pelo faturamento', derivado: 'calculado pelo Financeiro',
    estimado: 'estimada pela taxa da cessão ao Santander, conferida com o extrato do banco' };

  const linhas = _PC_GRUPOS_DESP.map(([g, rot]) => {
    const tot = r.soma(g);
    const meses = r.fech.map(m => { const f = m.porUni[r.u].faturamento; return f > 0 ? (m.porUni[r.u][g] || 0) / f * 100 : null; });
    const orig = g === 'antecipacao_cartao' ? 'estimado' : r.fech.map(m => m.origem[r.u]?.[g]).find(Boolean);
    const dest = destino[g], nota = notaGrupo[g] || (dest ? '→ ' + rotCampo[dest] : '');
    const ref = g === 'cmv' || g === 'fora';
    const abre = Math.abs(tot) >= 1, ab = abre && _pc.fat.aberto.has(g);   // grupo zerado não tem o que abrir
    const cls = [ref ? 'text-muted' : '', abre ? 'pc-desp-abre' : '', ab ? 'aberto' : ''].filter(Boolean).join(' ');
    return `<tr${cls ? ` class="${cls}"` : ''}${abre ? ` role="button" tabindex="0" aria-expanded="${ab}" data-desp="${g}"` : ''}>
      <td>${abre ? '<span class="pc-desp-seta" aria-hidden="true"></span>' : ''}${rot}${orig && origemTxt[orig] ? `<div class="small text-muted">${origemTxt[orig]}</div>` : ''}</td>
      ${meses.map(v => `<td class="text-end">${_pcPct(v)}</td>`).join('')}
      <td class="text-end fw-bold">${_pcPct(r.pct(g))}</td>
      <td class="text-end text-nowrap">${r0(tot / r.n)}</td>
      <td class="small">${esc(nota)}</td></tr>${ab ? _pcDespDetalhe(g, r, r.fech.length + 4) : ''}`;
  }).join('');

  // comparação campo a campo com o que está na composição hoje
  const fmt = (k, v) => v == null ? '—' : (['eg', 'fg', 'tk'].includes(k) ? brl(v) : _pcPct(v));
  const muda = Object.entries(prop).filter(([k, v]) => v != null && Math.abs(v - c[canal][k]) >= (['eg', 'fg', 'tk'].includes(k) ? 0.005 : 0.05));
  const imp = muda.length ? _pcDespImpacto(canal, Object.fromEntries(muda)) : null;
  // mesmo cálculo com o lucro cobrindo o que está fora da operação (decisão de 25/11)
  const lucFora = fora != null ? Math.round(fora * 10) / 10 : null;
  const impFora = imp && lucFora != null && lucFora > c[canal].luc + 0.05
    ? _pcDespImpacto(canal, { ...Object.fromEntries(muda), luc: lucFora }) : null;
  const comp = Object.entries(prop).map(([k, v]) => `<tr${muda.some(x => x[0] === k) ? ' class="fw-bold"' : ''}>
      <td>${rotCampo[k]}</td><td class="text-end">${fmt(k, c[canal][k])}</td><td class="text-end">${fmt(k, v)}</td></tr>`).join('');
  const lucro = c[canal].luc;
  const conta = x => {   // markup e CMV alvo de uma composição (mesma conta do _pcCalc)
    if (canal === 'salao') { const b = (x.imp + x.com + x.tax + x.var + x.fix + x.luc) / 100; return b < 1 ? { a: 1 / (1 - b), b: (1 - b) * 100 } : null; }
    const div = 1 - (x.fix + x.var + x.ci + x.luc) / 100, coef = x.tk > 0 ? (x.eg + x.fg) / x.tk : 0;
    return div > 0 ? { a: 1 / div, b: x.com < 100 ? (1 + coef) / (1 - x.com / 100) : null } : null;
  };
  const cHoje = conta(c[canal]), cFin = conta({ ...c[canal], ...Object.fromEntries(Object.entries(prop).filter(([, v]) => v != null)) });
  const linhaConta = canal === 'salao'
    ? [['Markup', x => x ? _pcNum(x.a) : '—'], ['CMV alvo', x => x ? _pcPct(x.b) : '—']]
    : [['Markup do próprio', x => x ? _pcNum(x.a) : '—'], ['Preço do app = próprio ×', x => x && x.b ? _pcNum(x.b) : '—']];
  const resultado = linhaConta.map(([rot, f]) => `<tr class="pc-desp-conta"><td>${rot}</td><td class="text-end">${f(cHoje)}</td><td class="text-end">${f(cFin)}</td></tr>`).join('');

  el.innerHTML = `
    <div class="pc-desp-res">
      <div class="pc-kpi"><div class="rot">Faturamento médio / mês</div><div class="val">${r0(r.fatMes)}</div><div class="sub">${esc(r.u)} · ${periodo}</div></div>
      <div class="pc-kpi"><div class="rot">Pedidos / mês · ticket</div><div class="val">${Math.round(r.ped / r.n).toLocaleString('pt-BR')}</div><div class="sub">ticket médio ${r.ticket ? brl(r.ticket) : '—'}</div></div>
      <div class="pc-kpi"><div class="rot">Custos da operação</div><div class="val">${_pcPct(['imposto_venda', 'taxa_cartao', 'antecipacao_cartao', 'comissao_venda', 'variavel', 'fixo', ...(canal === 'deliv' ? ['delivery_comissao', 'delivery_entrega', 'delivery_campanha'] : [])].reduce((s, g) => s + (r.pct(g) || 0), 0))}</div><div class="sub">do faturamento, sem CMV</div></div>
      <div class="pc-kpi${lucFora != null && lucro + 0.05 < lucFora ? ' alerta' : ''}"><div class="rot">Fora da operação × lucro</div><div class="val">${_pcPct(fora)}</div>
        <div class="sub">parcelamento, empréstimos, distribuição. Lucro alvo hoje: ${_pcPct(lucro)}${lucFora != null && lucro + 0.05 < lucFora ? ' (não cobre)' : ''}</div></div>
    </div>
    <div class="row g-3">
      <div class="col-xl-8">
        <div class="plan-lista" style="overflow-x:auto"><table class="table plan-tabela mb-0">
          <thead><tr><th>% do faturamento · ${esc(r.u)}</th>${r.fech.map(m => `<th class="text-end">${_pcMesNome(m.mes)}</th>`).join('')}<th class="text-end">Média</th><th class="text-end">R$ / mês</th><th>Na composição</th></tr></thead>
          <tbody onclick="_pcDespClique(event)" onkeydown="_pcDespClique(event)">${linhas}</tbody>
        </table></div>
        <div class="small text-muted mt-2">Clique num grupo para ver as contas que formam o número. Só meses fechados pelo Financeiro${abertos.length ? ` (fora: ${abertos.join(', ')}, ainda aberto ou com faturamento sem unidade)` : ''}. Média = soma dos meses ÷ faturamento dos mesmos meses.</div>
      </div>
      <div class="col-xl-4">
        <div class="plan-painel">
          <span class="plan-painel-rot">Composição do ${nome}: hoje × Financeiro</span>
          <table class="table table-sm mb-2"><thead><tr><th></th><th class="text-end">Hoje</th><th class="text-end">Financeiro</th></tr></thead><tbody>${comp}${resultado}</tbody></table>
          <div class="pc-desp-luc mb-2">
            <label for="pc-desp-luc" class="fw-bold">Lucro alvo do ${nome}</label>
            <span class="input-group input-group-sm" style="width:110px">
              <input type="text" inputmode="decimal" class="form-control text-end fw-bold" id="pc-desp-luc" value="${_pcNum(lucro, 1)}" onchange="pcDespLucro(this.value)">
              <span class="input-group-text">%</span></span>
            ${fora != null && lucFora > lucro + 0.05 ? `<button type="button" class="btn btn-sm btn-outline-secondary pc-mini" onclick="pcDespLucro('${_pcNum(lucFora, 1)}')">Usar ${_pcPct(lucFora)}</button>` : ''}
            <div class="small text-muted w-100">É seu: o Financeiro não manda nesse número. Grava ao sair do campo.</div>
          </div>
          ${imp ? `<div class="small mb-2">Se usar: preço mínimo médio ${brl(imp.antes.minMedio)} → <b>${brl(imp.depois.minMedio)}</b>; abaixo do mínimo ${imp.antes.abaixo} → <b>${imp.depois.abaixo}</b> produtos.${impFora
              ? `<br>Com lucro de ${_pcPct(lucFora)} (o que está fora da operação): mínimo médio <b>${brl(impFora.depois.minMedio)}</b>, abaixo do mínimo <b>${impFora.depois.abaixo}</b>.` : ''}</div>
            <button type="button" class="btn btn-sm btn-primary" onclick="pcUsarDespesas()">Usar estes números no ${nome}</button>`
            : '<div class="small text-muted">A composição já está igual ao Financeiro.</div>'}
          <div class="plan-como mt-2"><dl>
            <dt>Lucro</dt><dd>não vem do Financeiro: é decisão sua, no painel de composição da aba Preços. Ele precisa cobrir o que está fora da operação.</dd>
            ${canal === 'deliv' ? '<dt>Comissão do app</dt><dd>não muda aqui. A view traz o valor em R$, e a composição usa % sobre o preço do app (o Financeiro mede no agregado: comissão + entrega do app + campanha juntas).</dd>' : ''}
            <dt>Provisório</dt><dd>Central de Produção, Estoque Central e administrativo estão lançados no Centro. O fixo do salão está mais alto e o do delivery mais baixo do que o real, até o Financeiro separar a retaguarda.</dd>
          </dl></div>
        </div>
      </div>
    </div>`;
}

async function pcDespLucro(txt) {
  const v = _pcLerNum(txt), canal = _pc.canal;
  if (!isFinite(v) || v < 0 || v >= 90) { toast('Lucro precisa ser um % entre 0 e 90.', 'erro'); _pcRenderDespesas(); return; }
  const luc = Math.round(v * 10) / 10;
  if (await _pcSalvar(c => { c[canal].luc = luc; })) {
    document.getElementById('pc-comp').dataset.canal = '';
    toast(`Lucro alvo do ${_PC_NOME_CANAL[canal]}: ${_pcPct(luc)}.`, 'ok');
  }
  _pcRenderDespesas();
}

async function pcUsarDespesas() {
  const canal = _pc.canal, prop = _pcDespPropostas(canal);
  if (!prop) return;
  const novo = Object.fromEntries(Object.entries(prop).filter(([, v]) => v != null));
  if (!confirm(`Usar na composição do ${_PC_NOME_CANAL[canal]} os números do Financeiro?\nTodos os preços mínimos desse canal mudam. O lucro não muda.`)) return;
  if (await _pcSalvar(c => { Object.assign(c[canal], novo); })) {
    document.getElementById('pc-comp').dataset.canal = '';
    toast(`${_PC_NOME_CANAL[canal]} agora usa os números do Financeiro.`, 'ok');
    _pcRenderDespesas();
  }
}

// ── tela: Configuração ──────────────────────────────────────────────────────
function _pcRenderConfig() {
  const el = document.getElementById('pc-view-config');
  const c = _pc.cfg;
  const porGrupo = {};
  _pc.prods.forEach(p => { (porGrupo[p._grupo] = porGrupo[p._grupo] || []).push(p); });
  const nv = _pcNovos();
  const sw = (on, attrs, rot, peq, desab) =>
    `<label class="pc-sw${peq ? ' peq' : ''}"${desab ? ` title="${desab}"` : ''}><input type="checkbox" ${on ? 'checked' : ''} ${desab ? 'disabled' : ''} ${attrs} aria-label="${rot}"><span></span></label>`;

  const corpo = _pc.grupos.map((g, i) => {
    const prods = porGrupo[g] || [];
    const novo = !c.grupos[g];
    const aberto = _pc.abertosCfg.has(g);
    const nNovos = prods.filter(p => !_pc.sets.conhecidos.has(p.id)).length;
    const vis = ch => _pcGrupoNoCanal(g, ch)
      ? `${_PC_NOME_CANAL[ch]} ${prods.filter(p => _pcProdNoCanal(p, ch)).length} visíve${prods.filter(p => _pcProdNoCanal(p, ch)).length === 1 ? 'l' : 'is'}`
      : `${_PC_NOME_CANAL[ch]} desligado`;
    const sub = [`${prods.length} produto${prods.length === 1 ? '' : 's'}`,
                 `${vis('salao')} · ${vis('deliv')}`,
                 nNovos ? `<span style="color:var(--pl-ambar);font-weight:700">${nNovos} novo${nNovos === 1 ? '' : 's'}</span>` : ''].filter(Boolean).join(' · ');
    let html = `<tr class="plan-linha${aberto ? ' plan-aberta' : ''}" onclick="pcCfgAbrir(${i})">
        <td><div class="plan-nome"><i class="bi bi-chevron-right"></i>${esc(g)}${novo ? '<span class="pc-novo">NOVO</span>' : ''}</div><div class="plan-sub">${sub}</div></td>
        ${_PC_CANAIS.map(ch => `<td class="text-center" onclick="event.stopPropagation()">${sw(_pcGrupoNoCanal(g, ch), `onchange="pcCfgGrupo(${i},'${ch}',this.checked)"`, `${esc(g)} no ${_PC_NOME_CANAL[ch]}`)}</td>`).join('')}
      </tr>`;
    if (aberto) {
      html += prods.map(p => {
        const conhecido = _pc.sets.conhecidos.has(p.id);
        const algumVisivel = _PC_CANAIS.some(ch => _pcGrupoNoCanal(g, ch) && _pcProdNoCanal(p, ch));
        const thumb = p.foto_url
          ? `<span class="pc-thumb" style="background-image:url('${_pcUrlCss(p.foto_url)}'),${_pcGrad(p.nome)}" role="img" aria-label="Foto"></span>`
          : `<span class="pc-thumb" style="background:${_pcGrad(p.nome)}" aria-hidden="true">${esc(_pcIniciais(p.nome))}</span>`;
        const pv = p.preco_venda > _PC_CORTESIA ? brl(p.preco_venda) : (p.preco_venda > 0 ? 'cortesia' : 'sem venda no PDV');
        return `<tr class="pc-prod-tr${algumVisivel ? '' : ' oculto'}">
          <td><div class="pc-prod-nm">${thumb}<span class="nm" title="${esc(p.nome)}">${esc(p.nome)}${conhecido ? '' : '<span class="pc-novo">NOVO</span>'}${p._rev ? '<span class="pc-novo" style="background:#e0e7ff;color:#1e40af">REVENDA</span>' : ''}</span><span class="pv">${pv}</span></div></td>
          ${_PC_CANAIS.map(ch => `<td class="text-center">${sw(conhecido && _pcProdNoCanal(p, ch), `onchange="pcCfgProduto('${p.id}','${ch}',this.checked)"`,
              `Mostrar ${esc(p.nome)} no ${_PC_NOME_CANAL[ch]}`, true, _pcGrupoNoCanal(g, ch) ? '' : `Grupo desligado no ${_PC_NOME_CANAL[ch]}`)}</td>`).join('')}
        </tr>`;
      }).join('') || `<tr class="pc-prod-tr"><td colspan="3" class="text-muted">Sem produtos neste grupo.</td></tr>`;
    }
    return html;
  }).join('');

  el.innerHTML = `
    ${nv.prods.length ? `<div class="pc-aviso">${nv.prods.length} produto(s) novo(s) no cadastro, ocultos até você ligar.
      <button type="button" class="link" onclick="pcRevisarNovos()">Marcar todos como revisados (continuam ocultos)</button></div>` : ''}
    ${_pcSecoesHTML()}
    <p class="plan-aviso-meta">Ligue o grupo no canal e, dentro dele, esconda o que não está no cardápio. <b>Grupo novo entra desligado e produto novo entra oculto</b>: nada entra na precificação sem você decidir. Foto e “revenda” são do cadastro do produto.</p>
    <div class="plan-lista"><table class="table plan-tabela mb-0">
      <thead><tr><th>Grupo / produto</th><th class="text-center" style="width:120px">Salão</th><th class="text-center" style="width:120px">Delivery</th></tr></thead>
      <tbody>${corpo || '<tr><td colspan="3" class="text-muted">Nenhum produto de cardápio (tipo VENDA) ativo.</td></tr>'}</tbody>
    </table></div>`;
  _pcSecoesLigar();
}

// ── Configuração › seções do cardápio ──────────────────────────────────────
// Quadro do canal escolhido no topo: uma caixa por seção, com os grupos ligados no canal.
// Mover grupo: arrastar e soltar, ou clicar no grupo e depois na seção (serve no celular).
function _pcSecoesHTML() {
  const canal = _pc.canal, nome = _PC_NOME_CANAL[canal];
  const ligados = new Set(_pc.grupos.filter(g => _pcGrupoNoCanal(g, canal)));
  const cont = {};
  _pc.prods.forEach(p => { if (_pcNoCanal(p, canal)) cont[p._grupo] = (cont[p._grupo] || 0) + 1; });
  if (_pc.cfgSel != null && !ligados.has(_pc.cfgSel)) _pc.cfgSel = null;
  _pc.cfgIdx = [];
  const chip = g => {
    const i = _pc.cfgIdx.push(g) - 1, sel = _pc.cfgSel === g;
    return `<button type="button" class="pc-sec-g${sel ? ' sel' : ''}" draggable="true" data-gi="${i}" aria-pressed="${sel}" title="Arraste para outra seção, ou clique e depois clique na seção">${esc(g)}<span class="n">${cont[g] || 0}</span></button>`;
  };
  const secs = _pc.cfg.secoes[canal];
  const sem = _pc.grupos.filter(g => ligados.has(g) && !_pcSecaoDe(g, canal));
  const vazio = '<span class="pc-sec-vazio">Arraste grupos para cá</span>';
  const caixas = secs.map((x, i) => {
    const gs = x.grupos.filter(g => ligados.has(g));
    const fora = x.grupos.length - gs.length;
    return `<div class="pc-sec" data-sec="${esc(x.id)}">
      <div class="pc-sec-cab"><span class="pc-sec-nome">${esc(x.nome)}</span><span class="pc-sec-n">${gs.reduce((s, g) => s + (cont[g] || 0), 0)}</span>
        <span class="pc-sec-acoes">
          <button type="button" data-acao="esq" data-si="${i}" ${i ? '' : 'disabled'} aria-label="Mover ${esc(x.nome)} para a esquerda" title="Mover para a esquerda"><i class="bi bi-chevron-left"></i></button>
          <button type="button" data-acao="dir" data-si="${i}" ${i < secs.length - 1 ? '' : 'disabled'} aria-label="Mover ${esc(x.nome)} para a direita" title="Mover para a direita"><i class="bi bi-chevron-right"></i></button>
          <button type="button" data-acao="ren" data-si="${i}" aria-label="Renomear ${esc(x.nome)}" title="Renomear"><i class="bi bi-pencil"></i></button>
          <button type="button" data-acao="del" data-si="${i}" aria-label="Apagar ${esc(x.nome)}" title="Apagar a seção (os grupos voltam para Sem seção)"><i class="bi bi-x-lg"></i></button>
        </span></div>
      <div class="pc-sec-corpo">${gs.map(chip).join('') || vazio}${fora ? `<span class="pc-sec-vazio">+ ${fora} grupo${fora === 1 ? '' : 's'} desligado${fora === 1 ? '' : 's'} no ${nome}</span>` : ''}</div>
    </div>`;
  }).join('');
  return `<div class="plan-painel pc-secoes" id="pc-secoes">
      <div class="pc-secoes-topo">
        <div><span class="plan-painel-rot">Seções do cardápio · ${nome}</span>
          <div class="small text-muted">O grupo de cima nos filtros da aba Preços e no PDF. Arraste cada grupo para a sua seção. O Salão e o Delivery têm seções separadas: troque o canal no topo da página.</div></div>
        <div class="pc-secoes-btns">
          ${sem.length ? '<button type="button" class="btn btn-sm btn-outline-secondary" data-acao="sugerir">Sugerir pelos nomes</button>' : ''}
          <button type="button" class="btn btn-sm btn-outline-secondary" data-acao="nova"><i class="bi bi-plus-lg"></i> Nova seção</button>
        </div>
      </div>
      ${_pc.cfgSel != null ? `<div class="pc-sec-dica">Agora clique na seção para onde <b>${esc(_pc.cfgSel)}</b> vai. <button type="button" class="link" data-acao="cancelar">Cancelar</button></div>` : ''}
      <div class="pc-sec-quadro">
        <div class="pc-sec sem${sem.length ? ' tem' : ''}" data-sec="__sem">
          <div class="pc-sec-cab"><span class="pc-sec-nome">Sem seção</span><span class="pc-sec-n">${sem.length}</span></div>
          <div class="pc-sec-corpo">${sem.map(chip).join('') || '<span class="pc-sec-vazio">Todos os grupos ligados estão numa seção.</span>'}</div>
        </div>
        ${caixas}
      </div>
    </div>`;
}

function _pcSecoesLigar() {
  const box = document.getElementById('pc-secoes');
  if (!box) return;
  const grupoDe = el => _pc.cfgIdx[Number(el?.closest('[data-gi]')?.dataset.gi)];
  box.addEventListener('dragstart', ev => {
    const g = grupoDe(ev.target); if (g == null) return;
    ev.dataTransfer.setData('text/plain', g); ev.dataTransfer.effectAllowed = 'move';
    ev.target.classList.add('arrastando');
  });
  box.addEventListener('dragend', ev => { ev.target.classList?.remove('arrastando'); box.querySelectorAll('.pc-sec.sobre').forEach(x => x.classList.remove('sobre')); });
  box.addEventListener('dragover', ev => {
    const sec = ev.target.closest('.pc-sec'); if (!sec) return;
    ev.preventDefault(); ev.dataTransfer.dropEffect = 'move';
    box.querySelectorAll('.pc-sec.sobre').forEach(x => { if (x !== sec) x.classList.remove('sobre'); });
    sec.classList.add('sobre');
  });
  box.addEventListener('drop', ev => {
    const sec = ev.target.closest('.pc-sec'); if (!sec) return;
    ev.preventDefault();
    const g = ev.dataTransfer.getData('text/plain');
    const antes = grupoDe(ev.target);           // soltou em cima de outro grupo: entra antes dele
    if (g) pcSecMover(g, sec.dataset.sec, antes !== g ? antes : null);
  });
  box.addEventListener('click', ev => {
    const btn = ev.target.closest('[data-acao]');
    if (btn) { _pcSecAcao(btn.dataset.acao, Number(btn.dataset.si)); return; }
    const g = grupoDe(ev.target);
    if (g != null) { _pc.cfgSel = _pc.cfgSel === g ? null : g; _pcRenderConfig(); return; }
    const sec = ev.target.closest('.pc-sec');
    if (sec && _pc.cfgSel != null) { const sel = _pc.cfgSel; _pc.cfgSel = null; pcSecMover(sel, sec.dataset.sec, null); }
  });
}

// Tira o grupo de onde estiver no canal e põe na seção `destino` ('__sem' = nenhuma), antes de `antes`.
async function pcSecMover(g, destino, antes) {
  const canal = _pc.canal;
  const atual = _pcSecaoDe(g, canal);
  if ((atual?.id || '__sem') === destino && !antes) { _pcRenderConfig(); return; }
  await _pcSalvar(c => {
    c.secoes[canal].forEach(x => { x.grupos = x.grupos.filter(y => y !== g); });
    const alvo = c.secoes[canal].find(x => x.id === destino);
    if (!alvo) return;
    const i = antes ? alvo.grupos.indexOf(antes) : -1;
    i >= 0 ? alvo.grupos.splice(i, 0, g) : alvo.grupos.push(g);
  });
  _pcRenderConfig();
}

// Palavra do nome do grupo -> palavra do nome da seção. Grupo que não casa fica em Sem seção.
const _PC_SEC_SUGESTAO = [
  [/happy hour/, 'happy'], [/sobremesa/, 'sobremesa'], [/guarni|acompanhamento/, 'guarni'], [/entrada/, 'entrada'],
  [/bebida|chopp|cerveja|dose|drink|caipi|cafe|suco|soda|extras bar|vinho/, 'bebida'],
  [/prato|assado|carne|frango|massa|peixe|salada|sopa|combo/, 'prato'],
];

async function _pcSecAcao(acao, i) {
  const canal = _pc.canal, secs = _pc.cfg.secoes[canal], nomeCanal = _PC_NOME_CANAL[canal];
  if (acao === 'cancelar') { _pc.cfgSel = null; _pcRenderConfig(); return; }
  if (acao === 'nova') {
    const nome = (prompt(`Nome da nova seção do ${nomeCanal}:`) || '').trim();
    if (!nome) return;
    if (secs.some(x => norm(x.nome) === norm(nome))) { toast(`Já existe a seção ${nome} no ${nomeCanal}.`, 'erro'); return; }
    await _pcSalvar(c => { c.secoes[canal].push({ id: canal[0] + Date.now().toString(36), nome, grupos: [] }); });
  } else if (acao === 'sugerir') {
    const ligados = _pc.grupos.filter(g => _pcGrupoNoCanal(g, canal) && !_pcSecaoDe(g, canal));
    const plano = [];
    ligados.forEach(g => {
      const r = _PC_SEC_SUGESTAO.find(([re]) => re.test(norm(g)));
      const sec = r && secs.find(x => norm(x.nome).includes(r[1]));
      if (sec) plano.push([g, sec.id]);
    });
    if (!plano.length) { toast('Nenhum grupo sem seção tem nome que indique a seção. Arraste à mão.', 'erro'); return; }
    if (!confirm(`Pôr ${plano.length} grupo(s) numa seção pelo nome?
Os ${ligados.length - plano.length} que não dá para adivinhar continuam em Sem seção. Os que já estão numa seção não mudam.`)) return;
    await _pcSalvar(c => { plano.forEach(([g, id]) => { const x = c.secoes[canal].find(y => y.id === id); if (x && !c.secoes[canal].some(y => y.grupos.includes(g))) x.grupos.push(g); }); });
  } else {
    const x = secs[i]; if (!x) return;
    if (acao === 'ren') {
      const nome = (prompt('Novo nome da seção:', x.nome) || '').trim();
      if (!nome || nome === x.nome) return;
      await _pcSalvar(c => { const y = c.secoes[canal].find(z => z.id === x.id); if (y) y.nome = nome; });
    } else if (acao === 'del') {
      if (!confirm(`Apagar a seção ${x.nome} do ${nomeCanal}?
Os grupos dela voltam para Sem seção. Os produtos não mudam.`)) return;
      await _pcSalvar(c => { c.secoes[canal] = c.secoes[canal].filter(z => z.id !== x.id); });
    } else if (acao === 'esq' || acao === 'dir') {
      const passo = acao === 'esq' ? -1 : 1;
      await _pcSalvar(c => {
        const L = c.secoes[canal], a = L.findIndex(z => z.id === x.id), b = a + passo;
        if (a >= 0 && b >= 0 && b < L.length) [L[a], L[b]] = [L[b], L[a]];
      });
    }
  }
  _pcRenderConfig();
}

function pcCfgAbrir(i) {
  const g = _pc.grupos[i];
  if (g == null) return;
  _pc.abertosCfg.has(g) ? _pc.abertosCfg.delete(g) : _pc.abertosCfg.add(g);
  _pcRenderConfig();
}

async function pcCfgGrupo(i, canal, on) {
  const g = _pc.grupos[i];
  if (g == null || !_PC_CANAIS.includes(canal)) return;
  await _pcSalvar(c => { c.grupos[g] = { salao: false, deliv: false, ...(c.grupos[g] || {}), [canal]: on }; });
  _pcRenderConfig(); _pcSubs(); _pcAviso();
}

async function pcCfgProduto(id, canal, on) {
  if (!_PC_CANAIS.includes(canal)) return;
  await _pcSalvar(c => {
    if (!c.conhecidos.includes(id)) {
      // primeira decisão sobre um produto novo: o OUTRO canal continua oculto
      c.conhecidos.push(id);
      _PC_CANAIS.forEach(ch => { if (!c.ocultos[ch].includes(id)) c.ocultos[ch].push(id); });
    }
    c.ocultos[canal] = c.ocultos[canal].filter(x => x !== id);
    if (!on) c.ocultos[canal].push(id);
  });
  _pcRenderConfig(); _pcSubs(); _pcAviso();
}

async function pcRevisarNovos() {
  const ids = _pcNovos().prods.map(p => p.id);
  if (!ids.length) return;
  await _pcSalvar(c => {
    ids.forEach(id => {
      if (!c.conhecidos.includes(id)) c.conhecidos.push(id);
      _PC_CANAIS.forEach(ch => { if (!c.ocultos[ch].includes(id)) c.ocultos[ch].push(id); });
    });
  });
  _pcRenderConfig(); _pcSubs(); _pcAviso();
}
