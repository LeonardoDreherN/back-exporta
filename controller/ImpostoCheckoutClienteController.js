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
//   valor de custo por SKU ............ pode. É o valor pelo qual ELE vende ao
//                                       IOR, e sem isso o imposto sai sobre o
//                                       preço de vitrine, que superestima.
//   fator padrão de faturamento ....... pode. É o mesmo valor de custo, dito
//                                       como fração da vitrine, para quem tem
//                                       SKU demais para cadastrar um a um.
//
// O valor de custo NÃO é um parâmetro para "baixar imposto": é o preço de uma
// transação real com o IOR, e é ele que a invoice declara. Quem assina a
// invoice responde pelo número — está dito na tela e vale repetir aqui.
//
// Toda rota daqui trabalha com `req.clienteId`, vindo do token. O id NUNCA vem
// da URL nem do corpo: senão um cliente autenticado mudaria a configuração do
// checkout de outro só trocando o número.

const db = require('../models');
const { impostoVisivelDoCheckout } = require('../services/faturamentoDeclarado/checkoutImposto');
const { lerPlanilha } = require('../services/faturamentoDeclarado/importador');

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
                'publicApiKey',
            ],
        });
        if (!cliente) return res.status(404).json({ ok: false, error: 'Cliente não encontrado.' });

        /*
         * Por onde o checkout deste cliente chega ate aqui. Sao tres, e no
         * comeco so a Shopify era considerada — quem vende por Nuvemshop ou
         * por plataforma propria nem via a tela.
         */
        const [lojasShopify, lojasNuvemshop, skusCadastrados] = await Promise.all([
            db.InfoShopify.findAll({
                where: { id_cliente: clienteId },
                attributes: ['shopDomain'],
            }),
            db.InfoNuvemshop.findAll({
                where: { id_cliente: clienteId },
                attributes: ['storeId'],
            }),
            db.FaturamentoSku.count({ where: { cliente_id: clienteId, ativo: true } }),
        ]);

        const canais = {
            shopify: lojasShopify.map((l) => l.shopDomain),
            nuvemshop: lojasNuvemshop.map((l) => String(l.storeId)),
            // A API propria nao tem "loja": o canal existe quando a conta tem
            // chave emitida. A chave em si nao volta para a tela.
            api: !!cliente.publicApiKey,
        };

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
            canais,
            // Mantido para a tela antiga, que so conhecia Shopify.
            lojas: canais.shopify,
            pronto: canais.shopify.length > 0
                || canais.nuvemshop.length > 0
                || canais.api,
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

        if (req.body?.fatorPadrao !== undefined) {
            const bruto = req.body.fatorPadrao;

            if (bruto === null || bruto === '') {
                patch.faturamentoFatorPadrao = null;
            } else {
                const f = Number(bruto);
                /*
                 * Fração da vitrine: 0,28 = fatura a 28% do preço de venda.
                 * Acima de 1 seria declarar MAIS que o preço de venda, o que
                 * não é o caso de uso e quase sempre é erro de digitação (28
                 * no lugar de 0,28). Mesma régua do admin.
                 */
                if (!Number.isFinite(f) || f <= 0 || f > 1) {
                    return res.status(400).json({
                        ok: false,
                        error: 'O fator tem que estar entre 0 e 1 (0,28 = faturar a 28% do preço de venda).',
                    });
                }
                patch.faturamentoFatorPadrao = f;
            }
        }

        if (req.body?.ativo !== undefined) {
            const ativo = req.body.ativo === true;

            // Ligar sem nenhum canal nao faz nada: o calculo e disparado por
            // um callback de checkout, e sem loja conectada nem chave de API
            // esse callback nunca chega. Melhor recusar com o motivo do que
            // aceitar e nao funcionar.
            if (ativo) {
                const [qtdShopify, qtdNuvemshop] = await Promise.all([
                    db.InfoShopify.count({ where: { id_cliente: clienteId } }),
                    db.InfoNuvemshop.count({ where: { id_cliente: clienteId } }),
                ]);
                const temApi = !!cliente.publicApiKey;
                if (!qtdShopify && !qtdNuvemshop && !temApi) {
                    return res.status(409).json({
                        ok: false,
                        error: 'Conecte uma loja (Shopify ou Nuvemshop) ou peça sua chave de API antes de ligar o cálculo de imposto no checkout.',
                        motivo: 'sem_canal_de_checkout',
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
            fatorPadrao: cliente.faturamentoFatorPadrao,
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
                fatorPadrao: patch.faturamentoFatorPadrao,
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
                fatorPadrao: patch.faturamentoFatorPadrao !== undefined
                    ? patch.faturamentoFatorPadrao
                    : (Number(cliente.faturamentoFatorPadrao) || null),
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

        /*
         * A previa roda pelo clienteId, nao por loja: a conta pode nao ter
         * loja nenhuma conectada (plataforma propria) e ainda assim precisar
         * ver quanto o imposto daria antes de ligar a chave.
         */
        const resultado = await impostoVisivelDoCheckout({
            clienteId,
            items,
            paisDestino: pais,
            freteUsd: Number(req.body?.freteUsd) || 0,
            previa: true,
        });

        return res.json({
            ok: true,
            visivelUsd: r2(resultado.visivelUsd),
            motivo: resultado.motivo,
            detalhe: resultado.detalhe || null,
        });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] previaDoCheckout:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao calcular a prévia.' });
    }
}

/* ---------- Valor de custo por SKU ---------- */

/** Mesma normalizacao do admin: a mesma loja escreve "bolsa-01" e "BOLSA-01". */
const normSku = (v) => String(v || '').trim().toUpperCase();

/** GET /api/imposto-checkout/meu/skus */
async function listarMeusSkus(req, res) {
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });

        const linhas = await db.FaturamentoSku.findAll({
            where: { cliente_id: clienteId },
            attributes: ['id', 'sku', 'descricao', 'valor_faturado_usd', 'ativo'],
            order: [['sku', 'ASC']],
        });

        return res.json({
            ok: true,
            skus: linhas.map((l) => ({
                id: l.id,
                sku: l.sku,
                descricao: l.descricao,
                valorFaturadoUsd: Number(l.valor_faturado_usd),
                ativo: l.ativo === true,
            })),
        });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] listarMeusSkus:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao carregar os valores de custo.' });
    }
}

/**
 * PUT /api/imposto-checkout/meu/skus
 * body: { sku, valorFaturadoUsd, descricao? }
 *
 * Um SKU por vez, com upsert. A tabela tem UNIQUE em (cliente_id, sku), entao
 * recadastrar o mesmo SKU corrige o valor em vez de criar linha duplicada.
 */
async function salvarMeuSku(req, res) {
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });

        const sku = normSku(req.body?.sku);
        if (!sku) return res.status(400).json({ ok: false, error: 'Informe o SKU.' });
        if (sku.length > 120) {
            return res.status(400).json({ ok: false, error: 'SKU muito longo (máximo 120 caracteres).' });
        }

        const valor = Number(String(req.body?.valorFaturadoUsd ?? '').replace(',', '.'));
        /*
         * Zero seria declarar remessa sem valor, que a alfandega trata como
         * indicio de inexatidao. Negativo nao existe. O teto de 1.000.000 so
         * barra erro de digitacao grosseiro.
         */
        if (!Number.isFinite(valor) || valor <= 0 || valor > 1000000) {
            return res.status(400).json({
                ok: false,
                error: 'O valor de custo tem que ser maior que zero.',
            });
        }

        const descricao = req.body?.descricao
            ? String(req.body.descricao).trim().slice(0, 200)
            : null;

        const [linha, criado] = await db.FaturamentoSku.findOrCreate({
            where: { cliente_id: clienteId, sku },
            defaults: {
                cliente_id: clienteId,
                sku,
                descricao,
                valor_faturado_usd: valor,
                ativo: true,
            },
        });

        if (!criado) {
            await linha.update({
                valor_faturado_usd: valor,
                ...(descricao ? { descricao } : {}),
                ativo: true,
            });
        }

        console.log('[IMPOSTO CHECKOUT][CLIENTE][SKU]', {
            clienteId, sku, valor, acao: criado ? 'criado' : 'atualizado',
        });

        return res.json({
            ok: true,
            criado,
            sku: {
                id: linha.id,
                sku: linha.sku,
                descricao: linha.descricao,
                valorFaturadoUsd: Number(linha.valor_faturado_usd),
                ativo: linha.ativo === true,
            },
        });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] salvarMeuSku:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao salvar o valor de custo.' });
    }
}

/**
 * DELETE /api/imposto-checkout/meu/skus/:id
 *
 * O `cliente_id` entra no WHERE junto do id: sem isso, um id de outro cliente
 * apagaria a linha dele.
 */
async function removerMeuSku(req, res) {
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });

        const id = Number(req.params.id);
        if (!Number.isInteger(id)) return res.status(400).json({ ok: false, error: 'id inválido.' });

        const apagadas = await db.FaturamentoSku.destroy({
            where: { id, cliente_id: clienteId },
        });

        if (!apagadas) return res.status(404).json({ ok: false, error: 'SKU não encontrado.' });

        console.log('[IMPOSTO CHECKOUT][CLIENTE][SKU][REMOVIDO]', { clienteId, id });
        return res.json({ ok: true, removidos: apagadas });
    } catch (err) {
        console.error('[IMPOSTO CHECKOUT][CLIENTE] removerMeuSku:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao remover.' });
    }
}

/**
 * POST /api/imposto-checkout/meu/skus/importar  { csv, substituirTudo? }
 *
 * Mesmo leitor de planilha do admin, para a coluna aceita ser a mesma e o
 * cliente poder exportar da Shopify e colar. Transacional: planilha meio
 * aplicada deixa parte dos SKUs no valor novo e parte no velho, sem ninguém
 * saber onde parou.
 */
async function importarMeusSkus(req, res) {
    const t = await db.sequelize.transaction();
    try {
        const clienteId = Number(req.clienteId);
        if (!clienteId) {
            await t.rollback();
            return res.status(401).json({ ok: false, error: 'Cliente não autenticado.' });
        }

        const csv = req.body?.csv;
        if (!csv || typeof csv !== 'string') {
            await t.rollback();
            return res.status(400).json({ ok: false, error: 'Cole o conteúdo da planilha.' });
        }

        const { linhas, erros, colunasEncontradas } = lerPlanilha(csv);

        if (!linhas.length) {
            await t.rollback();
            return res.status(400).json({
                ok: false,
                error: 'Nenhuma linha aproveitável.',
                erros,
                colunasEncontradas,
            });
        }

        if (req.body?.substituirTudo === true) {
            await db.FaturamentoSku.destroy({ where: { cliente_id: clienteId }, transaction: t });
        }

        let criados = 0;
        let atualizados = 0;

        for (const l of linhas) {
            const [, novo] = await db.FaturamentoSku.findOrCreate({
                where: { cliente_id: clienteId, sku: l.sku },
                defaults: {
                    cliente_id: clienteId,
                    sku: l.sku,
                    descricao: l.descricao,
                    valor_faturado_usd: l.valor_faturado_usd,
                    ativo: true,
                },
                transaction: t,
            });

            if (novo) {
                criados++;
            } else {
                await db.FaturamentoSku.update(
                    {
                        valor_faturado_usd: l.valor_faturado_usd,
                        ...(l.descricao ? { descricao: l.descricao } : {}),
                        ativo: true,
                    },
                    { where: { cliente_id: clienteId, sku: l.sku }, transaction: t },
                );
                atualizados++;
            }
        }

        await t.commit();

        console.log('[IMPOSTO CHECKOUT][CLIENTE][SKU][IMPORTADO]', {
            clienteId, criados, atualizados, recusadas: erros.length,
        });

        return res.json({
            ok: true,
            criados,
            atualizados,
            aceitas: linhas.length,
            recusadas: erros.length,
            erros,
            colunasEncontradas,
        });
    } catch (err) {
        await t.rollback().catch(() => {});
        console.error('[IMPOSTO CHECKOUT][CLIENTE] importarMeusSkus:', err);
        return res.status(500).json({ ok: false, error: 'Falha ao importar.' });
    }
}

module.exports = {
    meuConfig,
    salvarMeuConfig,
    previaDoCheckout,
    listarMeusSkus,
    salvarMeuSku,
    removerMeuSku,
    importarMeusSkus,
};
