// Configuração da loja após o OAuth: transportadora, opções e webhooks.
//
// Tudo aqui é idempotente: lê o que já existe na loja antes de criar. Antes o
// callback fazia POST direto, então cada reconexão (ex.: instalar pela
// Nuvemshop, logar e conectar de novo pelo painel) criava uma segunda
// "Intrex Shipping" e o checkout mostrava as tarifas em dobro.

// mesmo User-Agent usado no resto da integração
const { API_BASE, USER_AGENT } = require('./fulfillment');

const CARRIER_NAME = 'Intrex Shipping';
const CARRIER_PATH = '/nuvemshop/frete';
// callbacks antigos ainda podem apontar pra /nuvemshop/carrier
const CARRIER_PATH_HINTS = ['/nuvemshop/frete', '/nuvemshop/carrier'];

const CARRIER_OPTIONS = [
    { code: 'UPS_01', name: 'UPS Express (1-3 dias úteis)' },
    { code: 'UPS_07', name: 'UPS Express (2-4 dias úteis)' },
    { code: 'UPS_08', name: 'UPS Expedited (4-7 dias úteis)' },
    { code: 'UPS_65', name: 'UPS Saver (2-4 dias úteis)' },
    { code: 'FEDEX_INTERNATIONAL_PRIORITY', name: 'FedEx Express (2-4 dias úteis)' },
    { code: 'FEDEX_INTERNATIONAL_ECONOMY', name: 'FedEx Economy (4-7 dias úteis)' },
    { code: 'FEDEX_FEDEX_INTERNATIONAL_CONNECT_PLUS', name: 'FedEx Connect+ (3-7 dias úteis)' },
];

// webhooks que o app assina: [evento, caminho no back-end]
const WEBHOOKS = [
    ['order/created', '/nuvemshop/webhooks/orders-create'],
    ['app/uninstalled', '/nuvemshop/webhooks/app-uninstalled'],
];

async function nsFetch(storeId, accessToken, path, { method = 'GET', body } = {}) {
    const resp = await fetch(`${API_BASE}/${storeId}${path}`, {
        method,
        headers: {
            'Authentication': `bearer ${accessToken}`,
            'User-Agent': USER_AGENT,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await resp.json().catch(() => null);
    return { status: resp.status, ok: resp.ok, body: data };
}

function ehNossoCarrier(c) {
    if (!c) return false;
    const cb = String(c.callback_url || '');
    return c.name === CARRIER_NAME || CARRIER_PATH_HINTS.some(h => cb.includes(h));
}

/**
 * Garante uma única transportadora Intrex com as 7 opções.
 * Retorna { carrierId, created, optionsCreated, error? }.
 */
async function garantirCarrier(storeId, accessToken, appUrl) {
    const lista = await nsFetch(storeId, accessToken, '/shipping_carriers');
    if (!lista.ok || !Array.isArray(lista.body)) {
        return { carrierId: null, created: false, optionsCreated: 0, error: `GET shipping_carriers ${lista.status}` };
    }

    let carrier = lista.body.find(ehNossoCarrier);
    let created = false;

    if (!carrier) {
        const criado = await nsFetch(storeId, accessToken, '/shipping_carriers', {
            method: 'POST',
            body: { name: CARRIER_NAME, callback_url: `${appUrl}${CARRIER_PATH}`, types: 'ship' },
        });
        if (!criado.ok || !criado.body?.id) {
            return { carrierId: null, created: false, optionsCreated: 0, error: `POST shipping_carriers ${criado.status}` };
        }
        carrier = criado.body;
        created = true;
    }

    // opções: só cria as que faltam
    let existentes = [];
    if (!created) {
        const opts = Array.isArray(carrier.options)
            ? { ok: true, body: carrier.options }
            : await nsFetch(storeId, accessToken, `/shipping_carriers/${carrier.id}/options`);
        existentes = opts.ok && Array.isArray(opts.body) ? opts.body.map(o => o.code) : [];
    }

    let optionsCreated = 0;
    for (const opt of CARRIER_OPTIONS) {
        if (existentes.includes(opt.code)) continue;
        const r = await nsFetch(storeId, accessToken, `/shipping_carriers/${carrier.id}/options`, {
            method: 'POST',
            body: { ...opt, additional_days: 0, additional_cost: 0, allow_free_shipping: false },
        });
        if (r.ok) optionsCreated += 1;
        else console.error('[NS SETUP] falha ao criar option', opt.code, r.status);
    }

    return { carrierId: carrier.id, created, optionsCreated };
}

/** Garante os webhooks do app, sem duplicar. Retorna [{ event, created, status }]. */
async function garantirWebhooks(storeId, accessToken, appUrl) {
    const lista = await nsFetch(storeId, accessToken, '/webhooks');
    const existentes = lista.ok && Array.isArray(lista.body) ? lista.body : [];

    const resultado = [];
    for (const [event, path] of WEBHOOKS) {
        const url = `${appUrl}${path}`;
        const ja = existentes.find(w => w?.event === event && w?.url === url);
        if (ja) {
            resultado.push({ event, created: false, status: 200 });
            continue;
        }
        const r = await nsFetch(storeId, accessToken, '/webhooks', { method: 'POST', body: { event, url } });
        resultado.push({ event, created: r.ok, status: r.status });
    }
    return resultado;
}

/** Roda os dois passos; nunca lança (o OAuth não pode falhar por causa disso). */
async function configurarLoja(storeId, accessToken, appUrl) {
    const out = { carrier: null, webhooks: null };
    try {
        out.carrier = await garantirCarrier(storeId, accessToken, appUrl);
    } catch (e) {
        out.carrier = { error: e.message };
    }
    try {
        out.webhooks = await garantirWebhooks(storeId, accessToken, appUrl);
    } catch (e) {
        out.webhooks = { error: e.message };
    }
    return out;
}

module.exports = {
    CARRIER_OPTIONS,
    garantirCarrier,
    garantirWebhooks,
    configurarLoja,
};
