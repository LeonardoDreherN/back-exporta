// controller/ImpostoCheckoutClienteController.js
//
// O cliente configurando, no painel dele, o cálculo de imposto do checkout da
// própria loja. Até aqui isso só existia em /api/admin/faturamento, onde quem
// mexe é a Intrex: toda ativação virava chamado.
//
// O QUE O CLIENTE PODE MEXER AQUI — e o que ele NÃO pode:
//
//   ligar/desligar o cálculo .......... pode. É a loja dele, são os
//                                       compradores dele.
//   quanto do imposto aparece ......... pode. É decisão de vitrine: mostrar
//                                       tudo na linha de imposto ou embutir
//                                       parte no preço do produto.
//   valor faturado por SKU ............ NÃO. É a base declarada na invoice,
//   fator padrão de faturamento ....... NÃO. e quem responde pelo que vai
//                                       declarado à alfândega é a Intrex.
//                                       Segue em /api/admin/faturamento.
//
// Toda rota daqui trabalha com `req.clienteId`, vindo do token. O id NUNCA vem
// da URL nem do corpo: senão um cliente autenticado mudaria a configuração do
// checkout de outro só trocando o número.

const db = require('../models');
const { impostoVisivelDoCheckout } = require('../services/faturamentoDeclarado/checkoutImposto');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * GET /api/imposto-checkout/meu
 *
 * A configuração e, junto, por que ela pode não estar funcionando. O
 * diagnóstico vem aqui porque o cliente não tem como descobrir sozinho que
 * falta loja vinculada ou regime aprovado — sem isso ele liga a chave, nada
 * acontece e abre chamado.
 */
async function meuConfig(req, res) {
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });

        const cliente = await db.Cliente.findByPk(clienteId, {
            attributes: [
                'id', 'impostoCheckoutAtivo', 'impostoCheckoutAtivadoEm',
                'impostoPctVisivel', 'faturamentoFatorPadrao',
            ],
        });
        if (!cliente) return res.status(404).json({ ok: false, error: 'Cliente não encontrado.' });

        const [lojas, skusCadastrados] = await Promise.all([
            db.InfoShopify.findAll({
                where: { id_cliente: clienteId },
                attributes: ['shopDomain'],
            }),
            db.FaturamentoSku.count({ where: { cliente_id: clienteId, ativo: true } }),
        ]);

        const fator = Number(cliente.faturamentoFatorPadrao);
        const temFator = Number.isFinite(fator) && fator > 0;

        return res.json({
            ok: true,
            config: {
                ativo: cliente.impostoCheckoutAtivo === true,
                ativadoEm: cliente.impostoCheckoutAtivadoEm,
                pctVisivel: Number(cliente.impostoPctVisivel),
            },
            // Só leitura: o cliente vê sobre o que o imposto é calculado, mas
            // quem muda a base declarada é a Intrex.
            base: {
                skusCadastrados,
                fatorPadrao: temFator ? fator : null,
                // Sem SKU cadastrado e sem fator, a base vira o preço de
                // venda — imposto maior, e sem a metade embutida do outro
                // lado. É o aviso mais importante desta tela.
                baseNoPrecoDeVenda: !skusCadastrados && !temFator,
            },
            lojas: lojas.map((l) => l.shopDomain),
            pronto: lojas.length > 0,
        });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] meuConfig:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao carregar a configuração.' });
    }
}

/**
 * PUT /api/imposto-checkout/meu  { ativo?: boolean, pctVisivel?: number }
 *
 * Aceita os dois campos juntos ou separados: a tela liga a chave e ajusta a
 * régua na mesma ação, e duas chamadas deixariam um estado intermediário
 * visível para o comprador.
 */
async function salvarMeuConfig(req, res) {
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });

        const cliente = await db.Cliente.findByPk(clienteId);
        if (!cliente) return res.status(404).json({ ok: false, error: 'Cliente não encontrado.' });

        const patch = {};

        if (req.body?.pctVisivel !== undefined) {
            const pct = Number(req.body.pctVisivel);
            if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
                return res.status(400).json({
                    ok: false,
                    error: 'A parte visível tem que ser um número de 0 a 100.',
                });
            }
            patch.impostoPctVisivel = Math.round(pct);
        }

        if (req.body?.ativo !== undefined) {
            const ativo = req.body.ativo === true;

            // Ligar sem loja vinculada não faz nada: o cálculo é disparado
            // pelo callback da Shopify, que só existe com loja conectada.
            // Melhor recusar com o motivo do que aceitar e não funcionar.
            if (ativo) {
                const lojas = await db.InfoShopify.count({ where: { id_cliente: clienteId } });
                if (!lojas) {
                    return res.status(409).json({
                        ok: false,
                        error: 'Conecte uma loja Shopify antes de ligar o cálculo de imposto no checkout.',
                        motivo: 'sem_loja_vinculada',
                    });
                }
            }

            patch.impostoCheckoutAtivo = ativo;
            patch.impostoCheckoutAtivadoEm = ativo ? new Date() : null;
        }

        if (!Object.keys(patch).length) {
            return res.status(400).json({ ok: false, error: 'Nada para alterar.' });
        }

        const antes = {
            ativo: cliente.impostoCheckoutAtivo,
            pctVisivel: cliente.impostoPctVisivel,
        };

        await cliente.update(patch);

        /*
         * Fica no log do servidor, e não na auditoria de admin: `logAdminAction`
         * grava `adminUserId`, que aqui não existe — quem agiu foi o cliente.
         * Sem este registro, uma mudança de cobrança no checkout não teria
         * nenhum rastro de quem a fez.
         */
        console.log('[IMPOSTO CHECKOUT][CLIENTE][CONFIG]', {
            clienteId,
            antes,
            depois: {
                ativo: patch.impostoCheckoutAtivo,
                pctVisivel: patch.impostoPctVisivel,
            },
        });

        return res.json({
            ok: true,
            config: {
                ativo: patch.impostoCheckoutAtivo !== undefined
                    ? patch.impostoCheckoutAtivo
                    : cliente.impostoCheckoutAtivo === true,
                pctVisivel: patch.impostoPctVisivel !== undefined
                    ? patch.impostoPctVisivel
                    : Number(cliente.impostoPctVisivel),
            },
        });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] salvarMeuConfig:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao salvar a configuração.' });
    }
}

/**
 * POST /api/imposto-checkout/meu/previa
 * body: { pais, freteUsd?, itens: [{ sku?, precoUnitarioUsd, quantidade? }] }
 *
 * Mostra quanto o comprador veria, pelo MESMO caminho que o callback da
 * Shopify usa. Reimplementar a conta aqui daria uma tela que promete um valor
 * e um checkout que cobra outro — a divergência mais cara que esta feature
 * pode produzir.
 *
 * Roda mesmo com o cálculo desligado (`previa: true`), porque a pergunta que o
 * cliente faz antes de ligar é exatamente "quanto vai aparecer?".
 */
async function previaDoCheckout(req, res) {
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });

        const pais = String(req.body?.pais || '').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(pais)) {
            return res.status(400).json({ ok: false, error: 'Informe o país de destino (ISO-2, ex.: US).' });
        }

        const itensEntrada = Array.isArray(req.body?.itens) ? req.body.itens : [];
        if (!itensEntrada.length) {
            return res.status(400).json({ ok: false, error: 'Informe ao menos um item.' });
        }

        const loja = await db.InfoShopify.findOne({
            where: { id_cliente: clienteId },
            attributes: ['shopDomain'],
        });
        if (!loja) {
            return res.status(409).json({
                ok: false,
                error: 'Nenhuma loja Shopify conectada a esta conta.',
                motivo: 'sem_loja_vinculada',
            });
        }

        /*
         * O serviço recebe os itens no formato do callback da Shopify, em que
         * `price` vem em CENTAVOS e é unitário. Converter aqui, e não lá,
         * mantém o serviço com uma entrada só — já houve uma invoice declarada
         * a um terço do valor por causa dessa leitura.
         */
        const items = itensEntrada.map((i) => ({
            sku: i?.sku ? String(i.sku) : null,
            price: Math.round((Number(i?.precoUnitarioUsd) || 0) * 100),
            quantity: Math.max(1, Number(i?.quantidade || 1) || 1),
            requires_shipping: true,
        }));

        const resultado = await impostoVisivelDoCheckout({
            shopDomain: loja.shopDomain,
            items,
            paisDestino: pais,
            freteUsd: Number(req.body?.freteUsd) || 0,
            previa: true,
        });

        return res.json({
            ok: true,
            loja: loja.shopDomain,
            visivelUsd: r2(resultado.visivelUsd),
            motivo: resultado.motivo,
            detalhe: resultado.detalhe || null,
        });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] previaDoCheckout:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao calcular a prévia.' });
    }
}

module.exports = { meuConfig, salvarMeuConfig, previaDoCheckout };
