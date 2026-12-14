// services/faturamentoDeclarado/checkoutImposto.js
//
// O imposto que entra na linha de frete do checkout.
//
// Regras que mandam no desenho:
//
// 1. NUNCA derrubar o checkout. A Shopify corta o callback em ~10s e, sem
//    resposta, o comprador fica sem nenhuma opcao de frete. Entao toda falha
//    aqui — cliente nao identificado, regime ausente, banco fora — devolve
//    zero imposto e deixa o frete passar. Cobrar a menos e ruim; nao vender
//    e pior.
//
// 2. ZERO NAO E "SEM IMPOSTO". Quando nao da para calcular, o retorno diz
//    por que (`motivo`), para o log distinguir "esse destino nao tem imposto"
//    de "nao consegui calcular". Os dois dariam 0 e sao problemas opostos.
//
// 3. So a parte VISIVEL entra aqui. A outra metade ja esta no preco do
//    produto, via price adjustment do mercado na Shopify. Somar as duas seria
//    cobrar o imposto duas vezes do mesmo comprador.

const db = require('../../models');
const { baseDeclarada, repartirImposto } = require('./index');
const { calcularPeloRegime } = require('../regimeImportacao/calculoDireto');
const { preencherMedidasVariaveis } = require('../regimeImportacao/aliquotaPadrao');
const { cotacoesParaUsd } = require('../../utils/cotacoes');

/**
 * Converte os itens que a Shopify manda no callback para o formato do
 * calculo. `items[].price` vem em CENTAVOS e e o preco UNITARIO — ja custou
 * uma invoice declarada a um terco do valor por ter sido lido como total da
 * linha.
 */
function itensDoCallback(items = []) {
    return (Array.isArray(items) ? items : [])
        .filter((i) => i?.requires_shipping !== false)
        .map((i) => ({
            sku: i?.sku || null,
            precoUnitarioUsd: Number(i?.price || 0) / 100,
            quantidade: Math.max(1, Number(i?.quantity || 1) || 1),
        }));
}

/**
 * Descobre de quem e a loja que esta chamando. Cada plataforma identifica o
 * cliente de um jeito, e o calculo e por CLIENTE — nao por plataforma.
 *
 *   clienteId .. direto (API propria e a previa do painel)
 *   shopDomain . Shopify, via InfoShopify
 *   storeId .... Nuvemshop, via InfoNuvemshop
 *
 * Antes so existia o caminho da Shopify, e por isso o imposto no checkout
 * simplesmente nao alcancava quem vende por Nuvemshop ou por plataforma
 * propria.
 *
 * @returns {Promise<{ clienteId:number|null, motivo?:string, detalhe?:object }>}
 */
async function resolverCliente({ clienteId, shopDomain, storeId }) {
    const direto = Number(clienteId);
    if (Number.isInteger(direto) && direto > 0) return { clienteId: direto };

    const loja = String(shopDomain || '').trim().toLowerCase();
    if (loja) {
        const info = await db.InfoShopify.findOne({ where: { shopDomain: loja } });
        if (!info) return { clienteId: null, motivo: 'loja_nao_vinculada', detalhe: { loja } };
        return { clienteId: info.id_cliente };
    }

    const nuvem = String(storeId || '').trim();
    if (nuvem) {
        const info = await db.InfoNuvemshop.findOne({ where: { storeId: nuvem } });
        if (!info) return { clienteId: null, motivo: 'loja_nao_vinculada', detalhe: { storeId: nuvem } };
        return { clienteId: info.id_cliente };
    }

    return { clienteId: null, motivo: 'sem_identificacao_da_loja' };
}

/**
 * @param {object} args
 * @param {string} [args.shopDomain]  loja Shopify que chamou o callback
 * @param {string|number} [args.storeId] loja Nuvemshop
 * @param {number} [args.clienteId]   cliente direto (API propria, previa)
 * @param {object[]} args.items     rate.items como a Shopify manda
 * @param {string} args.paisDestino ISO-2
 * @param {number} args.freteUsd
 * @param {boolean} [args.previa] Calcula mesmo com o imposto DESLIGADO na loja.
 *        So para a tela de configuracao do cliente, que precisa mostrar quanto
 *        seria cobrado ANTES de ele ligar. Nunca usar no callback da Shopify:
 *        ligado/desligado e a decisao do lojista e o callback tem que respeitar.
 * @returns {Promise<{ visivelUsd:number, motivo:string, detalhe?:object }>}
 */
async function impostoVisivelDoCheckout({
    shopDomain,
    storeId,
    clienteId: clienteIdDireto,
    items,
    paisDestino,
    freteUsd = 0,
    previa = false,
}) {
    const nada = (motivo, detalhe) => ({ visivelUsd: 0, motivo, ...(detalhe ? { detalhe } : {}) });

    try {
        const pais = String(paisDestino || '').trim().toUpperCase();
        if (!pais) return nada('sem_pais_destino');

        const quem = await resolverCliente({
            clienteId: clienteIdDireto,
            shopDomain,
            storeId,
        });
        if (!quem.clienteId) return nada(quem.motivo, quem.detalhe);

        const clienteId = quem.clienteId;

        // As tres leituras nao dependem uma da outra: vao juntas para nao
        // somar latencia dentro do limite da Shopify.
        const [cliente, registros, regime] = await Promise.all([
            db.Cliente.findByPk(clienteId, {
                attributes: [
                    'id', 'impostoPctVisivel', 'faturamentoFatorPadrao',
                    'impostoCheckoutAtivo',
                ],
            }),
            db.FaturamentoSku.findAll({
                where: { cliente_id: clienteId, ativo: true },
                attributes: ['sku', 'valor_faturado_usd'],
            }),
            db.RegimeImportacao.findOne({
                where: { pais_destino: pais, status: 'aprovado' },
                order: [['createdAt', 'DESC']],
            }),
        ]);

        if (!cliente) return nada('cliente_nao_encontrado', { clienteId });

        /*
         * O calculo vale loja a loja, ligado no admin da Intrex. Nasce
         * desligado porque a primeira versao subiu valendo para todas as
         * lojas de uma vez, e isso cobra imposto de quem nao combinou.
         *
         * Ligada a loja, falta de cadastro nao impede mais o calculo: o SKU
         * sem valor faturado declara o proprio preco de venda e entra com a
         * mesma % visivel (ver mais abaixo).
         */
        if (!cliente.impostoCheckoutAtivo && !previa) {
            return nada('imposto_desligado_na_loja', { clienteId });
        }

        if (!regime) return nada('sem_regime_aprovado', { pais });

        const itens = itensDoCallback(items);
        if (!itens.length) return nada('carrinho_sem_itens_fisicos');

        const tabela = new Map(registros.map((r) => [r.sku, Number(r.valor_faturado_usd)]));
        const fator = Number(cliente.faturamentoFatorPadrao);

        const base = baseDeclarada({
            itens,
            tabela,
            fatorPadrao: Number.isFinite(fator) ? fator : null,
        });

        const bruto = regime.toJSON ? regime.toJSON() : regime;

        // Medida que depende do NCM (EUA, Portugal, Reino Unido): sem o codigo
        // do produto o calculo direto se recusa a fechar, e o checkout ficava
        // sem imposto nenhum justamente nos destinos que mais vendem. Entra a
        // estimativa fixa por pais, configuravel por env var.
        const { regime: r, estimado, aliquotaUsada, medidasEstimadas } =
            preencherMedidasVariaveis(bruto, pais);

        /*
         * Os limiares e as taxas fixas do regime vem na moeda do destino
         * (EUR 3 por linha, EUR 150, GBP 135). Sem converter, o calculo nao
         * sabe de que lado do limiar a remessa esta e desiste — foi o que
         * fez Portugal nao calcular nada, mesmo com a aliquota preenchida.
         * Busca-se so o que o proprio regime cita.
         */
        const moedas = new Set();
        for (const m of (r.medidas || [])) {
            if (m.moeda_fixo) moedas.add(m.moeda_fixo);
            if (m.moeda_limite) moedas.add(m.moeda_limite);
        }
        if (r.de_minimis?.moeda) moedas.add(r.de_minimis.moeda);

        const cotacoes = moedas.size ? await cotacoesParaUsd([...moedas]) : {};

        const calculo = calcularPeloRegime({
            regime: r,
            valorUsd: base.baseUsd,
            freteUsd: Number(freteUsd) || 0,
            cotacoes,
        });

        if (!calculo) {
            return nada('regime_depende_de_ncm', { pais, baseUsd: base.baseUsd });
        }

        if (calculo.isento_por_de_minimis) {
            return { visivelUsd: 0, motivo: 'isento_de_minimis', detalhe: { pais } };
        }

        /*
         * `estimado` so diz que o regime TEM medida variavel — nao que ela
         * entrou na conta. No Reino Unido o direito some abaixo de GBP 135, e
         * o total vira so o VAT, que e exato. Marcar esse numero como
         * estimado faria a flag perder o sentido justamente onde ela serve:
         * avisar quem le o log que o valor e aproximado.
         */
        const nomesAplicados = new Set(
            (calculo.medidas_aplicadas || []).map((m) => m.medida),
        );
        const estimativaEntrou = estimado
            && medidasEstimadas.some((nome) => nomesAplicados.has(nome));

        const fixas = Number(calculo.taxas_fixas_usd) || 0;
        const proporcional = Math.max(0, (Number(calculo.total_usd) || 0) - fixas);

        /*
         * SKU sem valor faturado cadastrado declara o proprio preco de venda
         * (ver baseDeclarada), entao a base aqui e a vitrine, nao o custo.
         *
         * Antes o checkout se recusava a cobrar nesse caso. Agora cobra: a
         * mesma % visivel se aplica, e o comprador ve metade do imposto
         * calculado sobre a venda. Decisao do negocio, nao do codigo — e vale
         * registrar o que ela significa, porque os dois casos dao numeros
         * diferentes e a diferenca nao e pequena:
         *
         *   com cadastro (custo 40, 25%)  -> imposto 10,00, visivel 5,00
         *   sem cadastro (venda 69, 25%)  -> imposto 17,25, visivel 8,63
         *
         * Com cadastro, a metade embutida esta no price adjustment do mercado
         * e o lojista recebe o imposto inteiro. Sem cadastro nao existe esse
         * ajuste, entao a metade que nao aparece simplesmente nao e cobrada:
         * quem fica com a diferenca e a loja.
         */
        const split = repartirImposto(proporcional, cliente.impostoPctVisivel);

        // As taxas fixas vao inteiras na parte visivel: nao escalam com o
        // preco, entao nao ha como embuti-las num percentual do produto.
        const visivel = Number((split.visivelUsd + fixas).toFixed(2));

        return {
            visivelUsd: visivel,
            motivo: 'ok',
            detalhe: {
                pais,
                baseDeclaradaUsd: base.baseUsd,
                vendaUsd: base.vendaUsd,
                impostoTotalUsd: calculo.total_usd,
                pctVisivel: split.pctVisivel,
                taxasFixasUsd: fixas,
                skusSemCadastro: base.semCadastro,
                // Base = vitrine, por falta de cadastro. Quem ler o log
                // precisa distinguir isso de imposto sobre o custo: o numero
                // e maior e nao tem price adjustment do outro lado.
                baseNoPrecoDeVenda: base.semCadastro.length > 0,
                // Marca que a aliquota nao veio do NCM do produto. Quem ler
                // o log precisa saber que este numero e aproximado.
                aliquotaEstimada: estimativaEntrou,
                // Prévia pedida com o cálculo desligado na loja: o comprador
                // ainda NÃO vê este valor. Sem esta marca a tela diria que
                // está cobrando algo que não está.
                ...(previa && !cliente.impostoCheckoutAtivo ? { previaComCalculoDesligado: true } : {}),
                ...(estimativaEntrou
                    ? { aliquotaNcmUsadaPct: aliquotaUsada, medidasEstimadas }
                    : {}),
            },
        };
    } catch (err) {
        // Falha aqui nao pode custar a venda.
        console.error('[CHECKOUT IMPOSTO] falhou, seguindo sem imposto:', err.message);
        return nada('erro_interno', { erro: err.message });
    }
}

module.exports = { impostoVisivelDoCheckout, itensDoCallback };
