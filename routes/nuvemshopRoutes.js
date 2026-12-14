const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../models');
const { estadoFedex } = require('../utils/fedexEstado');
const { autenticarUsuario, vincularCliente } = require('../middleware/auth');
const {
    verProdutosLojaNuvemshop,
    getResumoNuvemshop,
    getResumoEmbedNuvemshop,
    listarRegrasFrete,
    criarRegraFrete,
    atualizarRegraFrete,
    excluirRegraFrete,
} = require('../controller/NuvemshopController');
const upsRating = require('../services/ups/rating');
const normUps = require('../utils/normalize/upsRate');
const { quoteRates } = require('../services/fedex/ratingFedex');
const { aplicarRegrasFrete } = require('../utils/regrasFrete');
const { valorConversao } = require('../utils/dolar');
const { impostoVisivelDoCheckout } = require('../services/faturamentoDeclarado/checkoutImposto');
const { configurarLoja, garantirCarrier } = require('../services/nuvemshop/setup');
const { verificarHmacNuvemshop, verificarSessaoNexo } = require('../middleware/nuvemshopSecurity');

const router = express.Router();

const API_BASE = 'https://api.nuvemshop.com.br/v1';
const USER_AGENT = 'Intrex (contato@exportadigital.com)';

const NS_ORIGIN = {
    postal_code: '88140570',
    province: 'SC',
    city: 'Santo Amaro da Imperatriz',
    country: 'BR',
    address1: 'Rua Saint German, 87',
    name: 'Exporta Digital BR',
    phone: '47992104226',
    company_name: 'Intrex Shipping',
};

const upsNameMap = {
    '01': 'UPS Express (1-3 dias úteis)',
    '07': 'UPS Express (2-4 dias úteis)',
    '08': 'UPS Expedited (4-7 dias úteis)',
    '65': 'UPS Saver (2-4 dias úteis)',
};

const fedexNameMap = {
    FEDEX_INTERNATIONAL_CONNECT_PLUS: 'FedEx Economy (3-7 dias úteis)',
    INTERNATIONAL_PRIORITY: 'FedEx Express (2-4 dias úteis)',
    INTERNATIONAL_ECONOMY: 'FedEx Economy (4-7 dias úteis)',
};

const upsDaysMap = { '01': 3, '07': 4, '08': 7, '65': 4 };
const fedexDaysMap = {
    FEDEX_INTERNATIONAL_CONNECT_PLUS: 7,
    INTERNATIONAL_PRIORITY: 4,
    INTERNATIONAL_ECONOMY: 7,
};

function toKg(grams) { return Number(grams || 0) / 1000; }

function isoDateAfterDays(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString().replace('.000Z', 'Z');
}

// Delega no normalizador unico (utils/fedexEstado.js). A copia local aceitava
// sigla de UMA letra e so conhecia os estados dos EUA por extenso; o util
// exige as duas letras que a FedEx aceita e cobre tambem BR e Canada.
function normState(state) {
    return estadoFedex(state);
}

function buildNsPackages(items = [], { includeFree = false } = {}) {
    const valid = includeFree ? items : items.filter(i => !i?.free_shipping);
    if (!valid.length) return [{ weightKg: 1, dimCm: { length: 20, width: 15, height: 10 } }];
    return valid.map(item => {
        const qty = Number(item.quantity || 1) || 1;
        return {
            // peso total da linha (peso unitário x quantidade) — sem isso, pedir 10 unidades
            // do mesmo produto cotava frete igual a pedir 1
            weightKg: Math.max(0.1, toKg((item.grams || 500) * qty)),
            dimCm: {
                length: Number(item.dimensions?.depth || 20),
                width: Number(item.dimensions?.width || 15),
                height: Number(item.dimensions?.height || 10),
            },
        };
    });
}

function buildNsCommodities(items = [], currency = 'USD', { includeFree = false } = {}) {
    const valid = includeFree ? items : items.filter(i => !i?.free_shipping);
    if (!valid.length) return [{
        description: 'Merchandise', quantity: 1, quantityUnits: 'PCS',
        unitPrice: { amount: 1, currency }, customsValue: { amount: 1, currency },
        weight: { units: 'KG', value: 1 }, countryOfManufacture: 'BR',
    }];
    return valid.map(item => {
        const qty = Number(item.quantity || 1) || 1;
        const totalPrice = Number(item.price || 0) / 100 || 1;
        return {
            description: String(item.name || item.sku || 'Item').slice(0, 100),
            quantity: qty,
            quantityUnits: 'PCS',
            unitPrice: { amount: Number((totalPrice / qty).toFixed(2)), currency },
            customsValue: { amount: Number(totalPrice.toFixed(2)), currency },
            // peso total da linha, mesmo raciocínio do buildNsPackages acima
            weight: { units: 'KG', value: Number(Math.max(0.1, toKg((item.grams || 500) * qty)).toFixed(3)) },
            countryOfManufacture: 'BR',
        };
    });
}

/*
 * Em que unidade a Nuvemshop manda `item.price`.
 *
 * A documentação dela mostra decimal ("12.00"), mas buildNsCommodities acima
 * divide por 100 desde que foi copiado do carrier da Shopify, onde centavos é
 * o formato certo. As duas leituras diferem por 100x, e o imposto sai do valor
 * dos itens — errar aqui é cobrar 100x a mais ou a menos do comprador.
 *
 * Em vez de apostar, a unidade é deduzida de `total_price`, que o próprio
 * callback manda e que as regras de frete já tratam como reais. As duas
 * hipóteses ficam a 100x uma da outra, então a comparação é folgada de
 * propósito; sem convergência devolve null, e quem chamou não calcula imposto
 * nenhum. Não cobrar é recuperável; cobrar 100x não é.
 *
 * @returns {1|100|null} por quanto dividir `item.price` para ter a moeda cheia
 */
function escalaDoPrecoNuvemshop(items = [], totalPrice) {
    const soma = items.reduce(
        (acc, i) => acc + (Number(i?.price) || 0) * (Number(i?.quantity) || 1),
        0,
    );
    const total = Number(totalPrice);
    if (!(soma > 0) || !(total > 0)) return null;

    const erroDecimal = Math.abs(soma - total) / total;
    const erroCentavos = Math.abs(soma / 100 - total) / total;

    if (erroDecimal < erroCentavos && erroDecimal <= 0.5) return 1;
    if (erroCentavos < erroDecimal && erroCentavos <= 0.5) return 100;
    return null;
}

const APP_ID = process.env.NUVEMSHOP_APP_ID || '';
const CLIENT_SECRET = process.env.NUVEMSHOP_CLIENT_SECRET || '';
const APP_URL = (process.env.NUVEMSHOP_APP_URL || process.env.SHOPIFY_APP_URL || '').replace(/\/$/, '');
const FRONT_URL = (process.env.FRONT_URL || process.env.FRONTEND_URL || '').replace(/\/$/, '');

const NUVEMSHOP_AUTH_URL = `https://www.nuvemshop.com.br/apps/${APP_ID}/authorize`;
const NUVEMSHOP_TOKEN_URL = 'https://www.nuvemshop.com.br/apps/authorize/token';

// POST /nuvemshop/prepare-install
// Retorna authUrl para o frontend redirecionar o usuário ao OAuth da Nuvemshop
router.post('/prepare-install', autenticarUsuario, async (req, res) => {
    const clienteId = req.clienteId ?? req.usuario?.clienteId;
    if (!clienteId) return res.status(403).json({ erro: 'Cliente não identificado' });

    const bindToken = jwt.sign({ clienteId }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const authUrl = `${APP_URL}/nuvemshop/auth?bind_token=${encodeURIComponent(bindToken)}`;
    return res.json({ authUrl });
});

// GET /nuvemshop/auth
// Define cookie de vínculo e redireciona para Nuvemshop
router.get('/auth', async (req, res) => {
    const { bind_token } = req.query;

    if (bind_token) {
        try {
            const decoded = jwt.verify(String(bind_token), process.env.JWT_SECRET);
            if (decoded.clienteId) {
                res.cookie('ns_bind_cliente_id', String(decoded.clienteId), {
                    httpOnly: true,
                    sameSite: 'none',
                    secure: true,
                    path: '/nuvemshop',
                    maxAge: 10 * 60 * 1000,
                });
            }
        } catch {
            return res.status(400).send('bind_token inválido ou expirado');
        }
    }

    const state = crypto.randomBytes(16).toString('hex');
    res.cookie('ns_state', state, {
        httpOnly: true,
        sameSite: 'none',
        secure: true,
        path: '/nuvemshop',
        maxAge: 10 * 60 * 1000,
    });

    const url = new URL(NUVEMSHOP_AUTH_URL);
    url.searchParams.set('state', state);

    return res.redirect(url.toString());
});

// GET /nuvemshop/callback
// Nuvemshop redireciona aqui após o lojista autorizar o app
router.get('/callback', async (req, res) => {
    try {
        const { code, user_id, state } = req.query;

        if (!code) return res.status(400).send('Parâmetro ausente: code');

        // Fluxo iniciado pelo painel Intrex (/nuvemshop/auth) deixa o cookie ns_state:
        // nesse caso o state é obrigatório e precisa bater. Instalação iniciada pela
        // Nuvemshop não passa por /auth, então não há cookie nem state.
        const stateCookie = req.cookies?.ns_state;
        const stateValido = !!stateCookie && String(state || '') === stateCookie;
        if (stateCookie && !stateValido) {
            res.clearCookie('ns_state', { path: '/nuvemshop' });
            res.clearCookie('ns_bind_cliente_id', { path: '/nuvemshop' });
            return res.status(401).send('State inválido');
        }
        res.clearCookie('ns_state', { path: '/nuvemshop' });

        const tokenResp = await fetch(NUVEMSHOP_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                client_id: APP_ID,
                client_secret: CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
            }),
        });

        const tokenBody = await tokenResp.json().catch(() => ({}));

        // nunca logar o corpo: ele traz o access_token da loja
        if (!tokenResp.ok || !tokenBody?.access_token) {
            console.error('[NS CALLBACK] Falha ao obter token:', tokenResp.status, tokenBody?.error || tokenBody?.error_description || '');
            return res.status(502).send('Falha ao obter token da Nuvemshop');
        }

        // Nuvemshop retorna user_id no corpo do token, não na URL
        const storeId = String(user_id || tokenBody.user_id || tokenBody.store_id || '');

        await db.NuvemshopShop.upsert({
            storeId,
            accessToken: tokenBody.access_token,
            scope: tokenBody.scope || null,
        });

        // Vínculo loja ↔ conta Intrex
        // 1) conexão iniciada pelo painel (cookie de bind, só vale com state válido)
        const bindClienteId = stateValido ? req.cookies?.ns_bind_cliente_id : null;
        res.clearCookie('ns_bind_cliente_id', { path: '/nuvemshop' });
        let vinculada = false;
        if (bindClienteId) {
            await db.InfoNuvemshop.upsert({ id_cliente: bindClienteId, storeId });
            vinculada = true;
        } else {
            // 2) reinstalação de uma loja que já tinha conta vinculada
            const existente = await db.InfoNuvemshop.findOne({ where: { storeId }, attributes: ['id_cliente'], raw: true });
            vinculada = !!existente?.id_cliente;
        }

        // Transportadora, opções e webhooks — idempotente, não duplica em reconexão
        const setup = await configurarLoja(storeId, tokenBody.access_token, APP_URL);
        console.log('[NS SETUP]', storeId, JSON.stringify(setup));

        // 3) instalação iniciada pela Nuvemshop sem conta vinculada: manda um token
        // assinado (1 h) para o front vincular depois do cadastro/login. Vai no
        // fragmento (#), que não é enviado a servidores nem aparece em Referer.
        const destino = new URL(`${FRONT_URL}/nuvemshop-conectado`);
        destino.searchParams.set('store_id', storeId);
        if (!vinculada) {
            const linkToken = jwt.sign({ purpose: 'ns_link', storeId }, process.env.JWT_SECRET, { expiresIn: '1h' });
            destino.hash = `vincular=${encodeURIComponent(linkToken)}`;
        }
        return res.redirect(destino.toString());
    } catch (e) {
        console.error('[NS CALLBACK] erro:', e);
        return res.status(500).send('Erro no OAuth Nuvemshop');
    }
});

// GET /nuvemshop/conexao
router.get('/conexao', autenticarUsuario, async (req, res) => {
    try {
        const clienteId = req.clienteId ?? res.locals?.clienteId;
        if (!clienteId) return res.json({ connected: false });

        const info = await db.InfoNuvemshop.findOne({
            where: { id_cliente: clienteId },
            attributes: ['storeId'],
            order: [['updatedAt', 'DESC']],
            raw: true,
        });

        if (!info?.storeId) return res.json({ connected: false });

        const shopRow = await db.NuvemshopShop.findOne({
            where: { storeId: info.storeId },
            attributes: ['accessToken'],
            raw: true,
        });

        return res.json({ connected: !!shopRow?.accessToken, storeId: info.storeId });
    } catch (e) {
        console.error('[NS /conexao] erro:', e);
        return res.status(500).json({ erro: 'Falha ao verificar conexão' });
    }
});

// GET /nuvemshop/produtos
router.get('/produtos', autenticarUsuario, vincularCliente, verProdutosLojaNuvemshop);

// GET /nuvemshop/resumo
// Dados agregados (loja + status do carrier) para a tela de pós-instalação
router.get('/resumo', autenticarUsuario, vincularCliente, getResumoNuvemshop);

// POST /nuvemshop/vincular { link_token }
// Depois de instalar pela Nuvemshop sem estar logado, o front guarda o link_token
// do callback e chama aqui assim que o lojista cria a conta ou faz login.
router.post('/vincular', autenticarUsuario, async (req, res) => {
    try {
        const clienteId = req.clienteId ?? req.usuario?.clienteId;
        if (!clienteId) return res.status(403).json({ erro: 'Cliente não identificado' });

        let payload;
        try {
            payload = jwt.verify(String(req.body?.link_token || ''), process.env.JWT_SECRET);
        } catch {
            return res.status(400).json({ erro: 'Link de vínculo inválido ou expirado. Abra o app pela Nuvemshop novamente.' });
        }
        if (payload?.purpose !== 'ns_link' || !payload.storeId) {
            return res.status(400).json({ erro: 'Link de vínculo inválido' });
        }

        const storeId = String(payload.storeId);
        const shopRow = await db.NuvemshopShop.findOne({ where: { storeId }, attributes: ['storeId'], raw: true });
        if (!shopRow) return res.status(404).json({ erro: 'Loja não instalada. Instale o app pela Nuvemshop novamente.' });

        await db.InfoNuvemshop.upsert({ id_cliente: clienteId, storeId });
        return res.json({ ok: true, storeId });
    } catch (e) {
        console.error('[NS /vincular] erro:', e);
        return res.status(500).json({ erro: 'Falha ao vincular a loja' });
    }
});

// GET /nuvemshop/resumo-embed?store_id=...
// Igual, mas resolve pela loja da sessão Nexo (tela embutida no admin da Nuvemshop,
// sem sessão de cliente). O store_id vem do token assinado, não da query.
router.get('/resumo-embed', verificarSessaoNexo, getResumoEmbedNuvemshop);

// Regras de frete (grátis / % / valor fixo por transportadora) — CRUD por store_id,
// usado pelo painel embutido no admin da Nuvemshop. Exige a sessão Nexo: antes
// qualquer pessoa com um store_id conseguia mudar as regras de outra loja.
router.get('/regras-frete', verificarSessaoNexo, listarRegrasFrete);
router.post('/regras-frete', verificarSessaoNexo, criarRegraFrete);
router.put('/regras-frete/:id', verificarSessaoNexo, atualizarRegraFrete);
router.delete('/regras-frete/:id', verificarSessaoNexo, excluirRegraFrete);

// Cota UPS + FedEx pra um conjunto de items (já filtrados ou não pelo chamador) e
// devolve o array de rates no formato que a Nuvemshop espera. Extraído do handleCarrier
// pra poder ser chamado duas vezes num carrinho misto (uma vez só com itens pagos —
// vira "price" — e outra com todos os itens — vira "price_merchant").
async function cotarFreteNuvemshop({ origin, destination, items, includeFree = false }) {
    const packages = buildNsPackages(items, { includeFree });
    const commodities = buildNsCommodities(items, 'USD', { includeFree });
    const shipperNumber = process.env.UPS_ACCOUNT_NUMBER || undefined;

    const upsPkgs = packages.map(p => ({
        PackagingType: { Code: '02' },
        PackageWeight: {
            UnitOfMeasurement: { Code: 'KGS' },
            Weight: String(Math.max(0.5, Number((p.weightKg || 1).toFixed(2)))),
        },
        Dimensions: {
            UnitOfMeasurement: { Code: 'CM' },
            Height: String(Math.round(p.dimCm?.height || 10)),
            Width: String(Math.round(p.dimCm?.width || 15)),
            Length: String(Math.round(p.dimCm?.length || 20)),
        },
    }));

    const upsPayload = {
        RateRequest: {
            Request: {
                RequestOption: 'Rate',
                TransactionReference: { CustomerContext: 'nuvemshop-carrier' },
            },
            Shipment: {
                Service: { Code: '08' },
                Shipper: {
                    ...(shipperNumber ? { ShipperNumber: shipperNumber } : {}),
                    Address: {
                        PostalCode: origin.postal_code,
                        CountryCode: origin.country,
                        StateProvinceCode: origin.province || undefined,
                        City: origin.city || undefined,
                        AddressLine: origin.address1 ? [origin.address1] : undefined,
                    },
                },
                ShipTo: {
                    Address: {
                        PostalCode: destination.postal_code,
                        CountryCode: destination.country,
                        StateProvinceCode: normState(destination.province),
                        City: destination.city || undefined,
                        AddressLine: destination.address ? [destination.address] : undefined,
                    },
                },
                ShipmentRatingOptions: { NegotiatedRatesIndicator: 'Y' },
                Package: upsPkgs,
            },
        },
    };

    const fedexPayload = {
        shipper: {
            contact: {
                personName: origin.name,
                companyName: origin.company_name,
                phoneNumber: origin.phone,
            },
            address: {
                postalCode: origin.postal_code,
                countryCode: origin.country,
                city: origin.city,
                stateOrProvinceCode: normState(origin.province),
                streetLines: [origin.address1],
            },
        },
        recipient: {
            contact: {
                personName: destination.name || 'Recipient',
                companyName: destination.name || 'Recipient',
                phoneNumber: destination.phone || '11999999999',
            },
            address: {
                postalCode: destination.postal_code,
                countryCode: destination.country,
                city: destination.city,
                stateOrProvinceCode: normState(destination.province),
                streetLines: [destination.address || 'Address'],
                residential: false,
            },
        },
        packages,
        commodities,
        currency: 'USD',
    };

    const [upsResult, fedexResult] = await Promise.allSettled([
        upsRating.quote(upsPayload),
        quoteRates(fedexPayload),
    ]);

    const rates = [];

    if (upsResult.status === 'fulfilled') {
        const upsQuotes = normUps({ raw: upsResult.value });
        upsQuotes.forEach(q => {
            if (!q?.total) return;
            const code = String(q.serviceCode || '').trim();
            const days = upsDaysMap[code] || 7;
            rates.push({
                name: upsNameMap[code] || `UPS ${q.serviceLabel || 'International'}`,
                code: `UPS_${code || 'STD'}`,
                price: Number(Number(q.total).toFixed(2)),
                currency: q.currency || 'USD',
                type: 'ship',
                min_delivery_date: isoDateAfterDays(days),
                max_delivery_date: isoDateAfterDays(days + 3),
                phone_required: false,
                accepts_cod: false,
                reference: `UPS_${code || 'STD'}`,
            });
        });
    } else {
        console.error('[NS CARRIER][UPS ERROR]', upsResult.reason?.message);
    }

    if (fedexResult.status === 'fulfilled') {
        const fedexQuotes = fedexResult.value?.rows || [];
        fedexQuotes.forEach(q => {
            if (!q?.total) return;
            const type = String(q.serviceType || '').trim();
            const days = fedexDaysMap[type] || 7;
            rates.push({
                name: fedexNameMap[type] || 'FedEx International Shipping',
                code: `FEDEX_${type.replace(/\s+/g, '_') || 'STD'}`,
                price: Number(Number(q.total).toFixed(2)),
                currency: q.currency || 'USD',
                type: 'ship',
                min_delivery_date: isoDateAfterDays(days),
                max_delivery_date: isoDateAfterDays(days + 3),
                phone_required: false,
                accepts_cod: false,
                reference: `FEDEX_${type.replace(/\s+/g, '_') || 'STD'}`,
            });
        });
    } else {
        console.error('[NS CARRIER][FEDEX ERROR]', fedexResult.reason?.message);
    }

    if (!rates.length) {
        rates.push({
            name: 'Intrex International Shipping',
            code: 'INTREX_FALLBACK',
            price: 25.00,
            currency: 'USD',
            type: 'ship',
            min_delivery_date: isoDateAfterDays(10),
            max_delivery_date: isoDateAfterDays(15),
            phone_required: false,
            accepts_cod: false,
            availability: 'all',
            days: 10,
            reference: '',
        });
    }

    return rates;
}

// POST /nuvemshop/carrier e /nuvemshop/frete (alias para resetar circuit breaker)
// Nuvemshop chama aqui para cotação de frete no checkout
async function handleCarrier(req, res) {
    const t0 = Date.now();
    try {
        console.log('[NS CARRIER] body:', JSON.stringify(req.body, null, 2));

        const { destination: destRaw, origin: originRaw, items = [], currency = 'BRL', store_id, total_price } = req.body;
        // Nuvemshop envia zipcode (não postal_code) e street (não address)
        const destination = destRaw ? {
            ...destRaw,
            postal_code: destRaw.zipcode || destRaw.postal_code,
            address: destRaw.street || destRaw.address,
            province: destRaw.province || destRaw.state,
        } : null;

        if (!destination) return res.status(200).json({ rates: [] });

        // Loja desinstalada (token apagado pelo app/uninstalled): não cota. Evita
        // mostrar a Intrex no checkout se a transportadora sobrar na loja.
        if (store_id) {
            const ativa = await db.NuvemshopShop.findOne({ where: { storeId: String(store_id) }, attributes: ['storeId'], raw: true });
            if (!ativa) return res.status(200).json({ rates: [] });
        }

        // Multi-CD: a Nuvemshop já manda o endereço de origem real em cada chamada (e
        // dispara uma chamada por CD quando o pedido tem produtos de locais diferentes)
        // — só cai no endereço fixo da Intrex se por algum motivo o campo não vier.
        const origin = originRaw ? {
            postal_code: originRaw.postal_code || originRaw.zipcode || NS_ORIGIN.postal_code,
            province: originRaw.province || originRaw.state || NS_ORIGIN.province,
            city: originRaw.city || originRaw.locality || NS_ORIGIN.city,
            country: originRaw.country || NS_ORIGIN.country,
            address1: originRaw.address || originRaw.address1 || NS_ORIGIN.address1,
            name: originRaw.name || NS_ORIGIN.name,
            phone: originRaw.phone || NS_ORIGIN.phone,
            company_name: NS_ORIGIN.company_name,
        } : NS_ORIGIN;

        const freeItems = items.filter(i => i?.free_shipping);
        const paidItems = items.filter(i => !i?.free_shipping);
        const isMisto = freeItems.length > 0 && paidItems.length > 0;
        const isTudoGratis = freeItems.length > 0 && paidItems.length === 0;

        let rates;

        if (isMisto) {
            // carrinho misto: "price" = só os itens pagos (o que o cliente vê), "price_merchant"
            // = pacote completo (o que a Intrex/lojista cobra de verdade por trás)
            const [ratesPrice, ratesMerchant] = await Promise.all([
                cotarFreteNuvemshop({ origin, destination, items: paidItems, includeFree: false }),
                cotarFreteNuvemshop({ origin, destination, items, includeFree: true }),
            ]);
            const merchantByCode = new Map(ratesMerchant.map(r => [r.code, r.price]));
            rates = ratesPrice.map(r => ({
                ...r,
                price_merchant: merchantByCode.has(r.code) ? merchantByCode.get(r.code) : r.price,
            }));
        } else if (isTudoGratis) {
            // carrinho 100% frete grátis: cliente não paga nada, lojista paga o pacote inteiro
            const ratesMerchant = await cotarFreteNuvemshop({ origin, destination, items, includeFree: true });
            rates = ratesMerchant.map(r => ({ ...r, price_merchant: r.price, price: 0 }));
        } else {
            // carrinho normal, sem nenhum item de frete grátis do produto
            rates = await cotarFreteNuvemshop({ origin, destination, items, includeFree: false });
        }

        if (store_id) {
            try {
                const infoRow = await db.InfoNuvemshop.findOne({
                    where: { storeId: String(store_id) },
                    attributes: ['id_cliente'],
                    raw: true,
                });
                if (infoRow?.id_cliente) {
                    const regras = await db.RegraFrete.findAll({
                        where: { id_cliente: infoRow.id_cliente },
                        raw: true,
                    });
                    rates = aplicarRegrasFrete(rates, { totalPrice: Number(total_price), regras });
                }
            } catch (e) {
                console.error('[NS CARRIER] erro ao aplicar regras de frete:', e.message);
                // segue com os rates sem desconto — checkout não pode quebrar por causa disso
            }

            /*
             * Imposto do destino embutido no frete (DDP), igual ao checkout da
             * Shopify: o comprador paga uma linha só e não é surpreendido pela
             * transportadora na entrega. Depende da conta ter ligado o cálculo
             * no painel — a configuração é a mesma para as duas plataformas.
             *
             * Vem DEPOIS das regras de frete de propósito: desconto de frete é
             * desconto de frete, não abate imposto.
             */
            try {
                const paisDestino = String(destination?.country || '').trim().toUpperCase();
                const escala = escalaDoPrecoNuvemshop(items, total_price);

                if (!/^[A-Z]{2}$/.test(paisDestino)) {
                    // sem país não há alíquota: segue só com frete
                } else if (!escala) {
                    console.warn(
                        '[NS CARRIER][IMPOSTO] unidade de item.price indefinida, imposto não calculado.',
                        'total_price:', total_price,
                        'itens:', items.map((i) => ({ price: i?.price, quantity: i?.quantity })),
                    );
                } else {
                    // O serviço recebe no formato do callback da Shopify:
                    // `price` unitário e em centavos.
                    const itemsParaImposto = items
                        .filter((i) => !i?.free_shipping)
                        .map((i) => {
                            const qty = Math.max(1, Number(i?.quantity || 1) || 1);
                            const linha = (Number(i?.price) || 0) / escala;
                            return {
                                sku: i?.sku ? String(i.sku) : null,
                                price: Math.round((linha / qty) * 100),
                                quantity: qty,
                                requires_shipping: true,
                            };
                        });

                    if (itemsParaImposto.length) {
                        // A loja cota em BRL e o cálculo é em USD; sem câmbio
                        // não dá para somar os dois, então não soma.
                        const usdBrl = Number(await valorConversao());
                        const moedaBrl = String(currency || 'BRL').toUpperCase() === 'BRL';

                        if (!(usdBrl > 0)) {
                            console.warn('[NS CARRIER][IMPOSTO] sem câmbio USD/BRL, imposto não embutido.');
                        } else {
                            const freteBrl = rates.reduce(
                                (min, r) => (min === null ? Number(r.price) : Math.min(min, Number(r.price))),
                                null,
                            );

                            const r = await impostoVisivelDoCheckout({
                                storeId: store_id,
                                items: itemsParaImposto,
                                paisDestino,
                                freteUsd: moedaBrl ? (Number(freteBrl) || 0) / usdBrl : Number(freteBrl) || 0,
                            });

                            const impostoUsd = Number(r?.visivelUsd) || 0;
                            if (impostoUsd > 0) {
                                const acrescimo = moedaBrl ? impostoUsd * usdBrl : impostoUsd;
                                rates = rates.map((rate) => ({
                                    ...rate,
                                    price: Number((Number(rate.price) + acrescimo).toFixed(2)),
                                    ...(rate.price_merchant !== undefined
                                        ? { price_merchant: Number((Number(rate.price_merchant) + acrescimo).toFixed(2)) }
                                        : {}),
                                }));
                                console.log(
                                    '[NS CARRIER][IMPOSTO] embutido:',
                                    { paisDestino, escala, impostoUsd, acrescimo: Number(acrescimo.toFixed(2)) },
                                );
                            } else if (r?.motivo && r.motivo !== 'imposto_desligado_na_loja') {
                                console.log('[NS CARRIER][IMPOSTO] não aplicado:', r.motivo);
                            }
                        }
                    }
                }
            } catch (e) {
                console.error('[NS CARRIER][IMPOSTO] falhou, seguindo só com frete:', e.message);
                // Imposto não derruba checkout: pior que não embutir é não cotar.
            }
        }

        console.log('[NS CARRIER] rates:', JSON.stringify(rates, null, 2));
        console.log(`[NS CARRIER] tempo total: ${Date.now() - t0}ms`);
        return res.json({ rates });
    } catch (err) {
        console.error('[NS CARRIER ERROR]', err);
        return res.status(200).json({ rates: [] });
    }
}

router.post('/carrier', handleCarrier);
router.post('/frete', handleCarrier);

// Rota de diagnóstico — resposta hardcoded, sem chamadas externas
router.post('/frete-teste', (req, res) => {
    const currency = req.body?.currency || 'USD';
    const opts = (req.body?.carrier?.options || []).map(o => o.code);
    console.log('[NS FRETE-TESTE] chamado, currency:', currency, 'options:', opts);
    res.json({
        rates: [
            {
                name: 'UPS Expedited (4-7 dias úteis)',
                code: 'UPS_08',
                price: 24.25,
                currency,
                type: 'ship',
            },
        ],
    });
});

// GET /nuvemshop/listar-carriers
router.get('/listar-carriers', autenticarUsuario, vincularCliente, async (req, res) => {
    try {
        const clienteId = req.clienteId ?? req.usuario?.clienteId;
        const infoRow = await db.InfoNuvemshop.findOne({ where: { id_cliente: clienteId }, attributes: ['storeId'], raw: true });
        if (!infoRow) return res.status(404).json({ erro: 'Loja não conectada' });
        const shopRow = await db.NuvemshopShop.findOne({ where: { storeId: String(infoRow.storeId) }, attributes: ['accessToken'], raw: true });
        if (!shopRow?.accessToken) return res.status(404).json({ erro: 'Token não encontrado' });
        const resp = await fetch(`${API_BASE}/${infoRow.storeId}/shipping_carriers`, {
            headers: { 'Authentication': `bearer ${shopRow.accessToken}`, 'User-Agent': USER_AGENT },
        });
        const body = await resp.json().catch(() => ({}));
        return res.json({ status: resp.status, carriers: body });
    } catch (e) {
        return res.status(500).json({ erro: e.message });
    }
});

// DELETE /nuvemshop/deletar-carrier/:id
router.delete('/deletar-carrier/:id', autenticarUsuario, vincularCliente, async (req, res) => {
    try {
        const clienteId = req.clienteId ?? req.usuario?.clienteId;
        const infoRow = await db.InfoNuvemshop.findOne({ where: { id_cliente: clienteId }, attributes: ['storeId'], raw: true });
        if (!infoRow) return res.status(404).json({ erro: 'Loja não conectada' });
        const shopRow = await db.NuvemshopShop.findOne({ where: { storeId: String(infoRow.storeId) }, attributes: ['accessToken'], raw: true });
        if (!shopRow) return res.status(404).json({ erro: 'Token não encontrado' });
        const resp = await fetch(`${API_BASE}/${infoRow.storeId}/shipping_carriers/${req.params.id}`, {
            method: 'DELETE',
            headers: { 'Authentication': `bearer ${shopRow.accessToken}`, 'User-Agent': USER_AGENT },
        });
        return res.json({ status: resp.status });
    } catch (e) {
        return res.status(500).json({ erro: e.message });
    }
});

// POST /nuvemshop/registrar-carrier
// Registra manualmente o carrier service na loja Nuvemshop do cliente logado
router.post('/registrar-carrier', autenticarUsuario, vincularCliente, async (req, res) => {
    try {
        const clienteId = req.clienteId ?? req.usuario?.clienteId;
        if (!clienteId) return res.status(403).json({ erro: 'Cliente não identificado' });

        const infoRow = await db.InfoNuvemshop.findOne({
            where: { id_cliente: clienteId },
            attributes: ['storeId'],
            raw: true,
        });
        if (!infoRow) return res.status(404).json({ erro: 'Loja Nuvemshop não conectada' });

        const shopRow = await db.NuvemshopShop.findOne({
            where: { storeId: String(infoRow.storeId) },
            attributes: ['accessToken'],
            raw: true,
        });
        if (!shopRow?.accessToken) return res.status(404).json({ erro: 'Token não encontrado. Reconecte a loja.' });

        // idempotente: reaproveita a transportadora se já existir e só cria opções faltantes
        const result = await garantirCarrier(String(infoRow.storeId), shopRow.accessToken, APP_URL);
        return res.status(result.error ? 502 : 200).json(result);
    } catch (e) {
        console.error('[NS REGISTRAR CARRIER]', e);
        return res.status(500).json({ erro: 'Erro ao registrar carrier', detalhes: e.message });
    }
});

// POST /nuvemshop/registrar-options
// Completa as options da transportadora Intrex (mesma rotina idempotente)
router.post('/registrar-options', autenticarUsuario, vincularCliente, async (req, res) => {
    try {
        const clienteId = req.clienteId ?? req.usuario?.clienteId;
        const infoRow = await db.InfoNuvemshop.findOne({ where: { id_cliente: clienteId }, attributes: ['storeId'], raw: true });
        if (!infoRow) return res.status(404).json({ erro: 'Loja não conectada' });
        const shopRow = await db.NuvemshopShop.findOne({ where: { storeId: String(infoRow.storeId) }, attributes: ['accessToken'], raw: true });
        if (!shopRow?.accessToken) return res.status(404).json({ erro: 'Token não encontrado' });
        const result = await garantirCarrier(String(infoRow.storeId), shopRow.accessToken, APP_URL);
        return res.status(result.error ? 502 : 200).json(result);
    } catch (e) {
        return res.status(500).json({ erro: e.message });
    }
});

// LGPD — obrigatório pela Nuvemshop. Todos verificam a assinatura HMAC.
// store/redact chega depois da desinstalação: apaga token e vínculo com o cliente.
router.post('/webhooks/store-redact', verificarHmacNuvemshop, async (req, res) => {
    console.log('[NS LGPD] store-redact:', req.body);
    try {
        const storeId = String(req.body?.store_id || '');
        if (storeId) {
            await db.NuvemshopShop.destroy({ where: { storeId } });
            await db.InfoNuvemshop.destroy({ where: { storeId } });
        }
    } catch (e) {
        console.error('[NS LGPD] store-redact erro ao limpar dados:', e);
    }
    res.status(200).json({ ok: true });
});

router.post('/webhooks/customers-redact', verificarHmacNuvemshop, (req, res) => {
    console.log('[NS LGPD] customers-redact:', req.body);
    res.status(200).json({ ok: true });
});

router.post('/webhooks/customers-data-request', verificarHmacNuvemshop, (req, res) => {
    console.log('[NS LGPD] customers-data-request:', req.body);
    res.status(200).json({ ok: true });
});

module.exports = router;
