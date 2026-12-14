const { Op } = require("sequelize");
const db = require("../models/index.js");
const Cotacao = db.Cotacao;
const { cobrancaAntecipadaHabilitada } = require("../services/featureFlags.js");
const { composicaoCotacao } = require("../services/cobrancaCotacao.js");
const axios = require("axios");

function round2(v) {
    return Math.round((Number(v) || 0) * 100) / 100;
}

const URL_ASAAS =
    process.env.ASAAS_AMB === "production"
        ? "https://api.asaas.com/v3"
        : "https://api-sandbox.asaas.com/v3";

const ASAAS_TOKEN = process.env.ASAAS_AMB === "production" ? process.env.ASAAS_TOKEN_PROD : process.env.ASAAS_TOKEN_SANDBOX

/**
 * Numero que pode chegar em dois formatos: "1.234,56" (digitado, pt-BR) ou
 * "57.31" (DECIMAL do Postgres, que o pg entrega como string).
 *
 * A versao anterior removia o PRIMEIRO ponto sempre, assumindo separador de
 * milhar: "57.31" virava "5731". Era por isso que o boleto por cotacao saiu
 * 100x maior (R$ 29.100 num frete de US$ 57,31) e por isso o boleto em lote
 * precisava daquele `/100` para compensar.
 *
 * Regra: so tem separador de milhar quem tem virgula decimal.
 */
function n(v) {
    if (v === null || v === undefined) return 0;

    const texto = String(v).trim();
    const normalizado = texto.includes(',')
        ? texto.replace(/\./g, '').replace(',', '.')
        : texto;

    const num = Number(normalizado);
    return Number.isNaN(num) ? 0 : num;
}

async function verificaCustomer(cliente) {
    if (cliente.customerAsaas) {
        try {
            const { data } = await axios.get(
                `${URL_ASAAS}/customers/${cliente.customerAsaas}`,
                {
                    headers: {
                        Accept: "application/json",
                        "User-Agent": "exporta-digital-intrex/1.0",
                        access_token: ASAAS_TOKEN,
                    },
                }
            );

            // se não estourou erro, o customer existe nesse ambiente
            return data.id;
        } catch (error) {
            console.warn(
                "[ASAAS] customer salvo é inválido nesse ambiente, recriando...",
                error?.response?.data || error.message
            );
            // segue o fluxo pra criar um novo abaixo
        }
    }

    const payload = {
        name: cliente.razaoSocial,
        cpfCnpj: cliente.cnpj,
        email: cliente.emailPrincipal,
        phone: cliente.telefoneCelular,
    } //payload minimo

    const { data } = await axios.post(`${URL_ASAAS}/customers`, payload, {
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'access_token': ASAAS_TOKEN
        }
    });

    cliente.customerAsaas = data.id;
    await cliente.save();

    return data.id;
}

/**
 * Soma o que ainda nao foi cobrado no periodo e devolve o total em BRL junto
 * com os ids das cotacoes que entraram na conta.
 *
 * Duas correcoes em relacao a versao anterior:
 *
 * 1. Nao marca mais nada. Antes esta funcao rodava um
 *    `UPDATE status_pagamento='GERADO'` logo depois do SELECT — antes de somar
 *    e antes de o boleto existir no Asaas. Se o total saisse zero, ou se a
 *    chamada ao Asaas falhasse, as cotacoes ja tinham saido de NAOGERADO e
 *    nunca mais eram varridas: o frete nao era cobrado e ninguem era avisado.
 *    Alem disso o UPDATE reaplicava o mesmo `where`, entao cotacao criada entre
 *    o SELECT e o UPDATE era marcada sem entrar no total. Quem marca agora e
 *    gerarBoleto, dentro da transacao, depois do boleto criado, e so nos ids
 *    que entraram.
 *
 * 2. Soma a remessa inteira (frete + desembaraco + imposto), pela mesma
 *    composicaoCotacao que a carteira e o boleto por cotacao usam. Antes somava
 *    so `preco_final`: a mesma remessa custava um valor no boleto em lote e
 *    outro no saldo, e o desembaraco da transportadora ficava no prejuizo da
 *    Intrex.
 *
 * @returns {Promise<{ total: number, cotacaoIds: number[] }>} total em BRL
 */
async function pegarValor({ from, to, clienteId }) {
    const where = {};
    if (clienteId) where.cliente_id = Number(clienteId);
    if (from || to) {
        where.createdAt = {
            [Op.between]: [
                new Date((from || "1970-01-01") + "T00:00:00Z"),
                new Date((to || "2999-12-31") + "T23:59:59Z"),
            ],
        };
    }
    where.carrier = 'FEDEX';
    where.status_pagamento = 'NAOGERADO';

    const cotacoes = await Cotacao.findAll({
        where,
        order: [["createdAt", "DESC"]],
        attributes: ['id', 'pedido_ref', 'carrier', 'preco_final', 'impostos_valor_brl'],
    });

    if (!cotacoes.length) return { total: 0, cotacaoIds: [] };

    // composicaoCotacao chama valorConversao(), que tem cache de uma hora:
    // somar cotacao por cotacao nao vira uma chamada externa por linha.
    let somaBrl = 0;
    const cotacaoIds = [];
    for (const cot of cotacoes) {
        const c = await composicaoCotacao(cot);
        // Cotacao sem valor nao entra: cobrar zero nao faz sentido e marca-la
        // como cobrada a esconderia para sempre.
        if (c.total_brl <= 0) continue;
        somaBrl += c.total_brl;
        cotacaoIds.push(cot.id);
    }

    if (!cotacaoIds.length) return { total: 0, cotacaoIds: [] };

    // Tarifa do boleto, que ja era somada aqui como 2.00 fixo.
    const tarifaEnv = Number(process.env.TARIFA_BOLETO_BRL);
    const tarifa = Number.isFinite(tarifaEnv) && tarifaEnv >= 0 ? tarifaEnv : 2.0;

    return { total: round2(somaBrl + tarifa), cotacaoIds };
}


const gerarBoleto = async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
        const clienteId = Number(
            req.cliente?.id ??
            req.usuario?.clienteId ??
            req.user?.clienteId ??
            req.body?.clienteId // <-- adiciona isso
        );

        const { dueDate, from, to } = req.body || {};

        // if (!valor) {
        //     return res.status(400).json({ error: "Parâmetros insuficientes." });
        // }

        // if (valor <= 0) {
        //     return res.status(400).json({ error: "Valor inválido." });
        // }

        if (!clienteId) {
            await t.rollback();
            return res.status(400).json({ ok: false, error: 'clienteId é obrigatório' });
        }

        const cliente = await db.Cliente.findByPk(clienteId, { transaction: t });
        if (!cliente) {
            await t.rollback();
            return res.status(404).json({ ok: false, error: 'Cliente não encontrado' });
        }

        if (!dueDate) {
            await t.rollback();
            return res
                .status(400)
                .json({ ok: false, error: "dueDate é obrigatório (YYYY-MM-DD)" });
        }

        const { total: valor_total, cotacaoIds } = await pegarValor({ from, to, clienteId });

        if (!valor_total || valor_total <= 0) {
            await t.rollback();
            return res.status(400).json({
                ok: false,
                error:
                    "Nenhuma cotação encontrada para o período informado ou total zerado.",
            });
        }

        const customer = await verificaCustomer(cliente);

        const boletoPayload = {
            customer: customer,
            billingType: "BOLETO", //sempre usamos boleto
            value: valor_total,
            dueDate: dueDate,
        }


        const { data } = await require('axios').post(`${URL_ASAAS}/payments`, boletoPayload, {
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
                'access_token': ASAAS_TOKEN
            }
        })

        const novoBoleto = await db.AsaasBoletos.create({
            clienteId: cliente.id,
            asaasCustomerId: customer,
            asaasPaymentId: data.id,
            bankSlipUrl: data.bankSlipUrl,
            value: data.value,
            dueDate: data.dueDate,
            status: data.status,
        }, { transaction: t });

        // Fecha o ciclo aqui, e nao dentro de pegarValor: so sai de NAOGERADO o
        // que entrou neste boleto, e so depois de o boleto existir no Asaas. Se
        // qualquer passo acima falhar, o rollback devolve as cotacoes para a
        // proxima varredura em vez de some-las para sempre.
        await Cotacao.update(
            { status_pagamento: 'GERADO' },
            { where: { id: cotacaoIds }, transaction: t },
        );

        await t.commit();

        return res.json({
            ok: true,
            id: novoBoleto.id,
            asaasPaymentId: novoBoleto.asaasPaymentId,
            bankSlipUrl: novoBoleto.bankSlipUrl,
            status: novoBoleto.status,
        });
    } catch (err) {
        const status = err?.response?.status;
        const body = err?.response?.data;

        console.error("[BOLETO] ERRO AO GERAR BOLETO:");
        console.error("  STATUS =", status);
        console.error("  BODY   =", JSON.stringify(body, null, 2));

        await t.rollback();

        return res.status(500).json({
            error: "Erro interno do servidor.",
            detail: body || err.message
        });
    }
}

/**
 * Gera UM boleto Asaas para UMA cotação, somando frete + imposto estimado.
 * Só para contas com cobrança antecipada ligada no admin.
 * Devolve o detalhamento completo para conferência ("veio certo?").
 * POST /boletos/cotacao/:id  body: { dueDate: "YYYY-MM-DD" }
 */
const gerarBoletoCotacao = async (req, res) => {
    const t = await db.sequelize.transaction();
    try {
        const clienteId = Number(
            req.clienteId ??
            req.cliente?.id ??
            req.usuario?.clienteId ??
            req.user?.clienteId
        );
        const cotacaoId = Number(req.params.id);
        const { dueDate } = req.body || {};

        if (!clienteId) { await t.rollback(); return res.status(401).json({ ok: false, error: "Cliente não autenticado" }); }
        if (!cotacaoId) { await t.rollback(); return res.status(400).json({ ok: false, error: "id da cotação inválido" }); }
        if (!dueDate) { await t.rollback(); return res.status(400).json({ ok: false, error: "dueDate é obrigatório (YYYY-MM-DD)" }); }

        const cot = await Cotacao.findOne({ where: { id: cotacaoId, cliente_id: clienteId }, transaction: t });
        if (!cot) { await t.rollback(); return res.status(404).json({ ok: false, error: "Cotação não encontrada" }); }

        const cliente = await db.Cliente.findByPk(clienteId, { transaction: t });
        if (!cliente) { await t.rollback(); return res.status(404).json({ ok: false, error: "Cliente não encontrado" }); }

        // Este boleto cobra frete + desembaraço + imposto, então exige
        // COBRANÇA ANTECIPADA ligada no admin. A estimativa, essa sim, roda
        // para toda conta — mas estimar não é cobrar.
        if (!cobrancaAntecipadaHabilitada(cliente)) {
            await t.rollback();
            return res.status(403).json({
                ok: false,
                error: "Cobrança antecipada não está habilitada para esta conta.",
            });
        }

        // Cotação marcada como GERADO já foi cobrada — no boleto em lote ou num
        // boleto com impostos anterior. Como o valor daqui inclui o frete, gerar
        // de novo cobraria o frete duas vezes do mesmo cliente.
        if (cot.status_pagamento === 'GERADO') {
            await t.rollback();
            return res.status(409).json({
                ok: false,
                error: "Esta cotação já foi cobrada. Confira os boletos do cliente antes de gerar outro.",
            });
        }

        // Boleto único, cobrindo a remessa inteira: frete + desembaraço +
        // imposto. Isso pressupõe que a Intrex seja a pagadora junto à
        // transportadora nesta conta — se o cliente também receber a fatura da
        // FedEx/UPS, ele paga o frete duas vezes.
        //
        // A conta sai de composicaoCotacao, a mesma que a carteira, o boleto em
        // lote e a tela usam. Antes era refeita aqui na mão, e era por isso que
        // o resgate do imposto do snapshot (cotação estimada em shadow) não
        // chegava neste boleto: ele lia `impostos_valor_brl` cru, que nesses
        // casos é null.
        //
        // preco_final é tratado como USD; os itens vão separados na resposta
        // para qualquer divergência de unidade ficar visível na conferência.
        //
        // Desembaraco: nao vem no rate (conferido nos surcharges reais — a
        // FedEx devolve so FUEL e ANCILLARY_FEE) e nao e tributo do destino,
        // entao a estimativa de imposto tambem nao o inclui.
        const composicao = await composicaoCotacao(cot);

        const fx = composicao.fx;
        const freteUsd = composicao.frete_usd;
        const freteBrl = composicao.frete_brl;
        const desembaraco = composicao.desembaraco_usd;
        const desembaracoBrl = composicao.desembaraco_brl;
        const impostoBrl = composicao.imposto_brl;
        const totalBrl = composicao.total_brl;

        if (freteBrl <= 0) {
            await t.rollback();
            return res.status(400).json({ ok: false, error: "Cotação sem valor de frete: não há o que cobrar." });
        }

        // Sem estimativa o boleto sairia so com frete e desembaraco, sem avisar
        // que a parte de imposto — o motivo desta rota existir — nunca rodou.
        if (!cot.imposto_estimativa_id && cot.impostos_valor_brl == null) {
            await t.rollback();
            return res.status(400).json({
                ok: true,
                error: "Cotação sem estimativa de imposto. Emita a documentação primeiro para a estimativa rodar.",
            });
        }

        let est = null;
        if (cot.imposto_estimativa_id) {
            est = await db.ImpostoEstimativa.findByPk(cot.imposto_estimativa_id, { transaction: t });
        }

        // Há estimativa com valor, mas ela não entrou no total: o boleto sairia
        // só com frete e desembaraço, com uma descrição dizendo "impostos
        // estimados" — e, pior, marcaria a cotação como GERADO, que é um
        // caminho sem volta pela tela (não dá para emitir outro boleto dela).
        // Melhor falhar e deixar a cotação livre.
        //
        // de_minimis fica de fora: ali o imposto é zero de verdade.
        const impostoDaEstimativa = est ? Number(est.imposto_valor_brl) || 0 : 0;
        if (!composicao.imposto_cobravel && impostoDaEstimativa > 0 && !est?.de_minimis) {
            await t.rollback();
            const PORQUE = {
                modo_shadow: "a conta está em modo de conferência (IMPOSTOS_MODO=shadow no ambiente, "
                    + "ou carteira desligada). Troque para enforce e gere de novo.",
                sanidade_reprovada: "a estimativa foi reprovada na conferência de sanidade — o imposto "
                    + "calculado passou de 1,5x o valor declarado da mercadoria. Confira a estimativa "
                    + "antes de cobrar.",
                snapshot_sem_valor: "a estimativa gravada está sem valor em BRL.",
            };

            const porque = PORQUE[composicao.imposto_motivo]
                || "a estimativa não entrou no total da cobrança.";

            console.warn('[BOLETO/COTACAO][SEM_IMPOSTO]', {
                cotacao_id: cot.id,
                motivo: composicao.imposto_motivo,
                imposto_estimado_brl: round2(impostoDaEstimativa),
            });

            return res.status(409).json({
                ok: false,
                error: `O imposto estimado (R$ ${round2(impostoDaEstimativa).toFixed(2)}) não entrou `
                    + `no boleto: ${porque} O boleto sairia só com frete e desembaraço, e a cotação `
                    + `ficaria marcada como cobrada.`,
                motivo: composicao.imposto_motivo,
                imposto_estimado_brl: round2(impostoDaEstimativa),
            });
        }

        const customer = await verificaCustomer(cliente);

        const description =
            `Frete + desembaraço + impostos estimados (importação) - cotação #${cot.id} / pedido ${cot.pedido_ref}`;

        const { data } = await axios.post(`${URL_ASAAS}/payments`, {
            customer,
            billingType: "BOLETO",
            value: totalBrl,
            dueDate,
            description,
        }, {
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                access_token: ASAAS_TOKEN,
            },
        });

        const novoBoleto = await db.AsaasBoletos.create({
            clienteId: cliente.id,
            cotacaoId: cot.id,
            asaasCustomerId: customer,
            asaasPaymentId: data.id,
            bankSlipUrl: data.bankSlipUrl,
            value: data.value,
            dueDate: data.dueDate,
            status: data.status,
        }, { transaction: t });

        // Fecha o ciclo: daqui em diante o boleto em lote não pega mais esta
        // cotação, porque ele varre justamente as que estão em NAOGERADO.
        await cot.update({ status_pagamento: 'GERADO' }, { transaction: t });

        await t.commit();

        return res.json({
            ok: true,
            boleto: {
                id: novoBoleto.id,
                asaasPaymentId: novoBoleto.asaasPaymentId,
                bankSlipUrl: novoBoleto.bankSlipUrl,
                value: novoBoleto.value,
                status: novoBoleto.status,
            },
            detalhe: {
                frete_usd: freteUsd,
                imposto_usd_base: est ? Number(est.imposto_usd_base) : null,
                margem_pct: est ? Number(est.margem_pct) : null,
                imposto_usd_com_margem: est ? Number(est.imposto_usd_com_margem) : null,
                fx,
                fx_fonte: est ? est.fx_fonte : "awesomeapi",
                colchao_cambio_pct: est ? Number(est.colchao_cambio_pct) : null,
                frete_brl: freteBrl,
                desembaraco_usd: desembaraco,
                desembaraco_brl: desembaracoBrl,
                imposto_brl: impostoBrl,
                total_brl: totalBrl,
                breakdown: est ? est.breakdown : (cot.impostos_estimados || []),
                provider: est ? est.provider : null,
                de_minimis: est ? est.de_minimis : null,
                estimativa_id: cot.imposto_estimativa_id || null,
                is_estimate: true,
            },
        });
    } catch (err) {
        const body = err?.response?.data;
        console.error("[BOLETO/COTACAO] ERRO:", err?.response?.status, JSON.stringify(body, null, 2) || err.message);
        try { await t.rollback(); } catch (_) { }
        return res.status(500).json({ ok: false, error: "Erro ao gerar boleto da cotação.", detail: body || err.message });
    }
};

module.exports = {
    gerarBoleto,
    pegarValor,
    verificaCustomer,
    gerarBoletoCotacao
}
