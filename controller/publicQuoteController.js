const { quote: upsQuote } = require('../services/ups/rating');
const { quoteRates: fedexRates } = require('../services/fedex/ratingFedex');
const { estimarImpostoPublico, ImpostoPublicoInputError } = require('../services/impostosPublicos');
const { desembaracoUsd } = require('../services/taxasTransportadora');
const { impostoVisivelDoCheckout } = require('../services/faturamentoDeclarado/checkoutImposto');
const { estadoFedex } = require('../utils/fedexEstado');
const db = require('../models');

// Mesma origem usada pela integracao Shopify (routes/shopifyCarrier.js). A UPS
// recusa cotacao saindo de Florianopolis 88036003 com erro 111217 ("service
// unavailable between the selected locations") em todos os servicos; saindo
// daqui ela cota normalmente.
const SHIPPER = {
    name: 'INTREX',
    phone: '47992104226',
    address: 'Rua Saint German, 87',
    city: 'Santo Amaro da Imperatriz',
    state: 'SC',
    postalCode: '88140570',
    countryCode: 'BR',
};

// Destinatario no Brasil quando a cotacao e de IMPORTACAO. Mesmo endereco do
// SHIPPER: ja e o endereco da Intrex, e o pacote importado entra por aqui.
const DEST_BRASIL = {
    code: 'BR',
    postalCode: SHIPPER.postalCode,
    state: SHIPPER.state,
    city: SHIPPER.city,
    address: SHIPPER.address,
};

const DEST_MAP = {
    // Americas
    'estados unidos':        { code: 'US', postalCode: '10001',   state: 'NY',  city: 'New York' },
    'canada':                { code: 'CA', postalCode: 'M5H2N2',  state: 'ON',  city: 'Toronto' },
    'mexico':                { code: 'MX', postalCode: '06600',   state: 'DF',  city: 'Ciudad de Mexico' },
    'argentina':             { code: 'AR', postalCode: 'C1000',   state: 'C',   city: 'Buenos Aires' },
    'chile':                 { code: 'CL', postalCode: '8320000', state: 'RM',  city: 'Santiago' },
    'colombia':              { code: 'CO', postalCode: '110111',  state: 'DC',  city: 'Bogota' },
    'paraguai':              { code: 'PY', postalCode: '1001',    state: '',    city: 'Asuncion' },
    'uruguai':               { code: 'UY', postalCode: '11000',   state: '',    city: 'Montevideo' },
    'peru':                  { code: 'PE', postalCode: '15001',   state: '',    city: 'Lima' },
    'equador':               { code: 'EC', postalCode: '170150',  state: 'P',   city: 'Quito' },
    'bolivia':               { code: 'BO', postalCode: '',        state: '',    city: 'Santa Cruz' },
    'venezuela':             { code: 'VE', postalCode: '1010',    state: 'A',   city: 'Caracas' },
    'panama':                { code: 'PA', postalCode: '0801',    state: '',    city: 'Panama' },
    'costa rica':            { code: 'CR', postalCode: '10101',   state: 'SJ',  city: 'San Jose' },
    'cuba':                  { code: 'CU', postalCode: '10400',   state: '',    city: 'Havana' },
    'jamaica':               { code: 'JM', postalCode: 'JMAKN05', state: 'AK',  city: 'Kingston' },

    // Europa
    'portugal':              { code: 'PT', postalCode: '1000-001', state: '',    city: 'Lisboa' },
    'reino unido':           { code: 'GB', postalCode: 'EC1A1BB', state: '',    city: 'London' },
    'franca':                { code: 'FR', postalCode: '75001',   state: '',    city: 'Paris' },
    'alemanha':              { code: 'DE', postalCode: '10115',   state: '',    city: 'Berlin' },
    'espanha':               { code: 'ES', postalCode: '28001',   state: '',    city: 'Madrid' },
    'italia':                { code: 'IT', postalCode: '00100',   state: '',    city: 'Roma' },
    'paises baixos':         { code: 'NL', postalCode: '1011',    state: '',    city: 'Amsterdam' },
    'belgica':               { code: 'BE', postalCode: '1000',    state: '',    city: 'Brussels' },
    'suecia':                { code: 'SE', postalCode: '11120',   state: '',    city: 'Stockholm' },
    'noruega':               { code: 'NO', postalCode: '0150',    state: '',    city: 'Oslo' },
    'dinamarca':             { code: 'DK', postalCode: '1000',    state: '',    city: 'Copenhagen' },
    'finlandia':             { code: 'FI', postalCode: '00100',   state: '',    city: 'Helsinki' },
    'suica':                 { code: 'CH', postalCode: '8001',    state: '',    city: 'Zurich' },
    'austria':               { code: 'AT', postalCode: '1010',    state: '',    city: 'Vienna' },
    'polonia':               { code: 'PL', postalCode: '00-001',  state: '',    city: 'Warsaw' },
    'republica tcheca':      { code: 'CZ', postalCode: '11000',   state: '',    city: 'Prague' },
    'hungria':               { code: 'HU', postalCode: '1051',    state: '',    city: 'Budapest' },
    'romenia':               { code: 'RO', postalCode: '010011',  state: '',    city: 'Bucharest' },
    'grecia':                { code: 'GR', postalCode: '10431',   state: '',    city: 'Athens' },
    'turquia':               { code: 'TR', postalCode: '34000',   state: '',    city: 'Istanbul' },

    // Oriente Médio / África
    'israel':                { code: 'IL', postalCode: '6100000', state: '',    city: 'Tel Aviv' },
    'emirados arabes unidos':{ code: 'AE', postalCode: '',        state: 'DU',  city: 'Dubai' },
    'arabia saudita':        { code: 'SA', postalCode: '11564',   state: 'RI',  city: 'Riyadh' },
    'egito':                 { code: 'EG', postalCode: '11511',   state: '',    city: 'Cairo' },
    'marrocos':              { code: 'MA', postalCode: '10000',   state: '',    city: 'Casablanca' },
    'africa do sul':         { code: 'ZA', postalCode: '2001',    state: 'GP',  city: 'Johannesburg' },

    // Ásia / Pacífico
    'china':                 { code: 'CN', postalCode: '100000',  state: 'BJ',  city: 'Beijing' },
    'japao':                 { code: 'JP', postalCode: '1000001', state: '13',  city: 'Tokyo' },
    'india':                 { code: 'IN', postalCode: '110001',  state: 'DL',  city: 'New Delhi' },
    'coreia do sul':         { code: 'KR', postalCode: '04524',   state: '',    city: 'Seoul' },
    'cingapura':             { code: 'SG', postalCode: '018989',  state: '',    city: 'Singapore' },
    'hong kong':             { code: 'HK', postalCode: '',        state: '',    city: 'Hong Kong' },
    'taiwan':                { code: 'TW', postalCode: '100',     state: '',    city: 'Taipei' },
    'tailandia':             { code: 'TH', postalCode: '10110',   state: '',    city: 'Bangkok' },
    'malasia':               { code: 'MY', postalCode: '50000',   state: '',    city: 'Kuala Lumpur' },
    'indonesia':             { code: 'ID', postalCode: '10110',   state: 'JK',  city: 'Jakarta' },
    'filipinas':             { code: 'PH', postalCode: '1000',    state: '',    city: 'Manila' },
    'australia':             { code: 'AU', postalCode: '6000',    state: 'WA',  city: 'Perth' },
    'nova zelandia':         { code: 'NZ', postalCode: '1010',    state: '',    city: 'Auckland' },

    // Leste Europeu
    'russia':                { code: 'RU', postalCode: '101000',  state: '',    city: 'Moscow' },
};

// ISO 3166-1 alpha-2 → chave do DEST_MAP
const ISO_TO_KEY = {
    US: 'estados unidos', CA: 'canada',   MX: 'mexico',    AR: 'argentina',
    CL: 'chile',          CO: 'colombia', PY: 'paraguai',  UY: 'uruguai',
    PE: 'peru',           EC: 'equador',  BO: 'bolivia',   VE: 'venezuela',
    PA: 'panama',         CR: 'costa rica', CU: 'cuba',    JM: 'jamaica',
    PT: 'portugal',       GB: 'reino unido', FR: 'franca', DE: 'alemanha',
    ES: 'espanha',        IT: 'italia',   NL: 'paises baixos', BE: 'belgica',
    SE: 'suecia',         NO: 'noruega', DK: 'dinamarca', FI: 'finlandia',
    CH: 'suica',          AT: 'austria', PL: 'polonia',   CZ: 'republica tcheca',
    HU: 'hungria',        RO: 'romenia', GR: 'grecia',    TR: 'turquia',
    IL: 'israel',         AE: 'emirados arabes unidos', SA: 'arabia saudita',
    EG: 'egito',          MA: 'marrocos', ZA: 'africa do sul',
    CN: 'china',          JP: 'japao',   IN: 'india',     KR: 'coreia do sul',
    SG: 'cingapura',      HK: 'hong kong', TW: 'taiwan',  TH: 'tailandia',
    MY: 'malasia',        ID: 'indonesia', PH: 'filipinas', AU: 'australia',
    NZ: 'nova zelandia',  RU: 'russia',
};

// SLA estimado por carrier (dias úteis)
const SLA = {
    UPS_PADRAO: 5,
    FEDEX_ICP:  7,
};

// Serviços internacionais da UPS consultados na cotação de checkout. O endpoint
// Shop (catálogo por rota) não funciona nesta conta: responde 111100 mesmo sem
// serviço no payload. Então cotamos cada código em paralelo e ficamos com o mais
// barato que responder. Código fora do mapa ainda é lido, com SLA padrão.
const UPS_SERVICES = {
    '07': { name: 'Worldwide Express',      slaDays: 3 },
    '08': { name: 'Worldwide Expedited',    slaDays: 5 },
    '11': { name: 'Standard',               slaDays: 7 },
    '54': { name: 'Worldwide Express Plus', slaDays: 2 },
    '65': { name: 'Worldwide Saver',        slaDays: 4 },
};

// Ordem não importa: as três consultas saem em paralelo.
const UPS_SERVICE_CODES = ['65', '08', '07'];

function normKey(s) {
    // eslint-disable-next-line no-misleading-character-class
    return String(s || '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').trim();
}

function resolveDestino(destino) {
    const raw = String(destino || '').trim();

    // ISO code (2 letras maiúsculas, ex: "US", "FR")
    if (/^[A-Z]{2}$/.test(raw)) {
        const key = ISO_TO_KEY[raw];
        return key ? DEST_MAP[key] : null;
    }

    // nome em português (com ou sem acento)
    return DEST_MAP[normKey(raw)] || null;
}

// Vira um shipper/recipient da FedEx a partir de uma linha do DEST_MAP (ou do
// DEST_BRASIL). Usado pelo sentido de importacao, que monta as duas pontas.
function parteFedex(info, { companyName, phoneNumber } = {}) {
    const uf = estadoFedex(info.state);
    return {
        contact: {
            companyName: companyName || 'Destinatario',
            ...(phoneNumber ? { phoneNumber } : {}),
        },
        address: {
            streetLines: [info.address || info.city],
            city: info.city,
            ...(uf ? { stateOrProvinceCode: uf } : {}),
            ...(info.postalCode ? { postalCode: info.postalCode } : {}),
            countryCode: info.code,
            residential: false,
        },
    };
}

function pesoTaxavel(pesoKg, compCm, largCm, altCm) {
    const cubado = (Number(compCm) * Number(largCm) * Number(altCm)) / 5000;
    return Math.max(Number(pesoKg), cubado || 0);
}

// Converte um RatedShipment (um serviço) no formato interno de tarifa.
function ratedShipmentToRates(r) {
    const serviceCode = String(r?.Service?.Code || '').trim();
    const currency    = r?.TotalCharges?.CurrencyCode || 'USD';
    const published   = +Number(r?.TotalCharges?.MonetaryValue || 0).toFixed(2);
    const negotiated  = +Number(
        r?.NegotiatedRateCharges?.TotalCharge?.MonetaryValue ||
        r?.TotalCharges?.MonetaryValue || 0
    ).toFixed(2);
    const baseRaw     = +Number(
        r?.NegotiatedRateCharges?.BaseServiceCharge?.MonetaryValue ||
        r?.TransportationCharges?.MonetaryValue || 0
    ).toFixed(2);
    const base        = baseRaw > 0 ? baseRaw : negotiated;
    const surcharges  = +Math.max(0, negotiated - base).toFixed(2);
    const info        = UPS_SERVICES[serviceCode] ||
        { name: serviceCode ? `Internacional ${serviceCode}` : 'Internacional', slaDays: SLA.UPS_PADRAO };

    return {
        negotiated, published, currency, base, surcharges,
        slaDays: info.slaDays,
        service: info.name,
    };
}

// Do retorno do Shop, escolhe o serviço mais barato entre os disponíveis.
function extractUpsRates(upsRaw) {
    const rs  = upsRaw?.RateResponse?.RatedShipment;
    const arr = Array.isArray(rs) ? rs : (rs ? [rs] : []);

    const rates = arr
        .map(ratedShipmentToRates)
        .filter(r => r.negotiated > 0);

    if (!rates.length) return null;

    rates.sort((a, b) => a.negotiated - b.negotiated);
    return rates[0];
}

function extractFedexRates(fedexResp) {
    const rows = fedexResp?.rows || [];
    const raw  = fedexResp?.raw;

    const icpRow =
        rows.find(r => r?.serviceType === 'FEDEX_INTERNATIONAL_CONNECT_PLUS') ||
        rows[0];
    if (!icpRow) return null;

    const negotiated = +Number(icpRow.total || 0).toFixed(2);
    const currency   = icpRow.currency || 'USD';
    const baseRaw    = +Number(icpRow.base || 0).toFixed(2);
    const base       = baseRaw > 0 ? baseRaw : negotiated;
    const surcharges = +Math.max(0, negotiated - base).toFixed(2);

    let published = negotiated;
    const details = raw?.output?.rateReplyDetails || [];
    const svc = details.find(d => d?.serviceType === 'FEDEX_INTERNATIONAL_CONNECT_PLUS') || details[0];
    if (svc?.ratedShipmentDetails) {
        const listRated = svc.ratedShipmentDetails.find(r => r.rateType === 'LIST');
        if (listRated) {
            const toNum = v => { const n = Number(v?.amount ?? v); return Number.isFinite(n) ? n : null; };
            const totalRaw =
                toNum(listRated?.ratedPackages?.[0]?.packageRateDetail?.totalNetCharge) ??
                toNum(listRated?.shipmentRateDetail?.totalNetCharge) ??
                toNum(listRated?.totalNetCharge) ?? 0;

            if (totalRaw > 0) {
                const fx = Number(listRated?.shipmentRateDetail?.currencyExchangeRate?.rate);
                const carrierCurrency = String(listRated?.currency || 'USD').toUpperCase();
                published = (Number.isFinite(fx) && fx > 0 && carrierCurrency === 'BRL')
                    ? +Number(totalRaw / fx).toFixed(2)
                    : +Number(totalRaw).toFixed(2);
            }
        }
    }

    return {
        negotiated, published, currency, base, surcharges,
        slaDays: SLA.FEDEX_ICP,
        service: 'International Connect Plus',
    };
}

function buildOption(carrier, rates, paisDestino) {
    const total = rates.negotiated;
    return {
        carrier,
        service: rates.service,
        price: total,
        published: rates.published,
        currency: rates.currency,
        sla_days: rates.slaDays,
        // campos auxiliares para debug/transparência
        base: rates.base,
        surcharges: rates.surcharges,
        // Fora do price de proposito (checkouts ja somam price), mas cobrado
        // na fatura: quem mostra o total precisa somar.
        desembaraco_usd: desembaracoUsd(carrier, paisDestino),
        // labels prontos para renderizar no checkout
        label: `${carrier} - ${rates.currency} ${total.toFixed(2)}`,
        sla_label: `${rates.slaDays} dias úteis`,
    };
}

// Consulta cada serviço da UPS em paralelo e devolve a tarifa mais barata entre
// os que responderam. Se nenhum responder, lança um erro com o motivo de cada um,
// que é o que aparece em errors.ups.
async function cotarUps(basePayload) {
    const tentativas = await Promise.allSettled(
        UPS_SERVICE_CODES.map((code) => {
            const payload = {
                ...basePayload,
                RateRequest: {
                    ...basePayload.RateRequest,
                    Shipment: {
                        ...basePayload.RateRequest.Shipment,
                        Service: { Code: code },
                    },
                },
            };
            return upsQuote(payload);
        })
    );

    const rates  = [];
    const falhas = [];

    tentativas.forEach((t, i) => {
        const code = UPS_SERVICE_CODES[i];
        if (t.status === 'fulfilled') {
            const rate = extractUpsRates(t.value);
            if (rate) rates.push(rate);
        } else {
            falhas.push(`${code}: ${t.reason?.message || 'sem resposta'}`);
        }
    });

    if (!rates.length) {
        throw new Error(falhas.join(' | ') || 'UPS não retornou cotação');
    }

    rates.sort((a, b) => a.negotiated - b.negotiated);
    return rates[0];
}

/*
 * Guarda o contato que a pessoa deixou no simulador da pagina Sobre.
 *
 * Esta rota tem dois publicos: o simulador da landing, que pede e-mail e
 * WhatsApp para liberar o preco, e o checkout das plataformas dos clientes,
 * que so manda medidas. O que separa os dois e justamente o contato — sem
 * email nem telefone no corpo, nao ha lead e nada e gravado. Por isso o
 * checkout de ninguem vira linha nesta tabela.
 *
 * Nunca derruba a cotacao: falha de escrita so vai para o log. A pessoa esta
 * esperando um preco, e perder o lead e menos grave do que perder a venda.
 */
/*
 * Guarda o contato que a pessoa deixou no simulador da página Sobre.
 */
async function registrarLead(req, { cotou, melhor }) {
    const { nome, telefone, email, origem, destino, peso, comprimento, largura, altura } = req.body || {};

    const nomeLimpo = String(nome || '').trim().slice(0, 120);
    const emailLimpo = String(email || '').trim().slice(0, 160);
    const telLimpo = String(telefone || '').replace(/\D/g, '').slice(0, 20);

    // Se não tiver pelo menos o nome ou o telefone, não grava
    if (!nomeLimpo && !telLimpo) return false;

    const inteiro = (v) => {
        const n = Math.round(Number(v));
        return Number.isFinite(n) && n > 0 ? n : null;
    };

    try {
        await db.LeadSimulador.create({
            nome: nomeLimpo || null,
            email: emailLimpo || null,
            telefone: telLimpo || null,
            origem: String(origem || '').trim().slice(0, 60) || null,
            destino: destino ? String(destino).trim().toUpperCase().slice(0, 2) : null,
            peso_kg: Number(String(peso).replace(',', '.')) || null,
            comprimento_cm: inteiro(comprimento),
            largura_cm: inteiro(largura),
            altura_cm: inteiro(altura),
            cotou,
            melhor_carrier: melhor?.carrier || null,
            melhor_preco_usd: Number(melhor?.price) || null,
        });
        return true;
    } catch (err) {
        console.error('[PUBLIC QUOTE][LEAD]', err?.message);
        return false;
    }
}

/*
 * Grava o cadastro do simulador sem refazer a cotacao.
 *
 * O modal que pede nome e WhatsApp abre DEPOIS que o frete ja voltou, entao
 * nesse momento o cadastro ainda nao existe no banco: a chamada da cotacao
 * saiu sem contato nenhum. Refazer o /api/public-quote so para gravar custaria
 * duas chamadas de transportadora e alguns segundos de espera com o visitante
 * olhando para o modal.
 *
 * Responde `salvo`, e nao so `ok`, porque o front so conta a conversao no Meta
 * depois que o sistema confirma que o cadastro entrou.
 */
async function publicLead(req, res) {
    const { cotou, melhor } = req.body || {};
    try {
        const salvo = await registrarLead(req, {
            cotou: cotou === true,
            melhor: melhor || null,
        });
        return res.json({ ok: true, salvo });
    } catch (err) {
        console.error('[PUBLIC QUOTE][LEAD][ROTA]', err?.message);
        return res.status(500).json({ ok: false, salvo: false, error: 'Não foi possível salvar o cadastro.' });
    }
}

/*
 * Sentido da cotacao. 'importacao' inverte as pontas: o pais informado passa a
 * ser a ORIGEM e o Brasil o destino.
 *
 * So a FedEx cota importacao. A conta UPS daqui recusa qualquer origem que nao
 * seja Santo Amaro da Imperatriz (erro 111217, "service unavailable between the
 * selected locations"), entao chamar a UPS no sentido de entrada so gastaria
 * cota para devolver erro.
 */
function ehImportacao(modo) {
    return normKey(modo) === 'importacao';
}

async function publicQuote(req, res) {
    const { comprimento, largura, altura, peso, destino, modo } = req.body || {};
    const importacao = ehImportacao(modo);

    if (!peso || !destino) {
        return res.status(400).json({
            ok: false,
            error: importacao ? 'peso e país de origem são obrigatórios' : 'peso e destino são obrigatórios',
        });
    }

    const pesoNum = Number(String(peso).replace(',', '.'));
    if (!pesoNum || pesoNum <= 0) {
        return res.status(400).json({ ok: false, error: 'peso inválido' });
    }

    // Nos dois sentidos o pais que vem no corpo e o pais de fora; o que muda e
    // ele ser o destino (exportacao) ou a origem (importacao).
    const paisFora = resolveDestino(destino);
    if (!paisFora) {
        return res.status(400).json({
            ok: false,
            error: importacao ? `Origem não reconhecida: ${destino}` : `Destino não reconhecido: ${destino}`,
        });
    }
    const destInfo = paisFora;

    // Pais que recebe o pacote. A taxa de desembaraco voltou a valer em todo
    // destino em 2026-12-10, entao este pais nao muda mais o valor dela — na
    // importacao a taxa tambem e cobrada. Segue sendo calculado porque e o
    // destino de verdade do pacote e outros trechos usam.
    const paisQueRecebe = importacao ? DEST_BRASIL.code : paisFora.code;

    const compNum = Number(comprimento) || 20;
    const largNum = Number(largura)    || 15;
    const altNum  = Number(altura)     || 10;
    const taxavel = +pesoTaxavel(pesoNum, compNum, largNum, altNum).toFixed(3);

    const shipToAddr = {
        CountryCode: destInfo.code,
        ...(destInfo.city       ? { City:              destInfo.city        } : {}),
        ...(destInfo.state      ? { StateProvinceCode: destInfo.state       } : {}),
        ...(destInfo.postalCode ? { PostalCode:        destInfo.postalCode  } : {}),
    };

    const upsPayload = {
        RateRequest: {
            Request: {
                RequestOption: 'Rate',
                TransactionReference: { CustomerContext: 'intrex-checkout-quote' },
            },
            Shipment: {
                Shipper: {
                    Name: SHIPPER.name,
                    ShipperNumber: process.env.UPS_ACCOUNT_NUMBER,
                    Address: {
                        AddressLine: [SHIPPER.address],
                        City: SHIPPER.city,
                        StateProvinceCode: SHIPPER.state,
                        PostalCode: SHIPPER.postalCode,
                        CountryCode: SHIPPER.countryCode,
                    },
                },
                // Sem ShipFrom de proposito: quando ele existe, a UPS valida a
                // origem por ele em vez de pelo endereco do Shipper. Como os dois
                // seriam iguais aqui, mandar so o Shipper (igual a integracao
                // Shopify, que cota normalmente) evita a validacao extra.
                ShipTo: { Name: 'Destinatario', Address: shipToAddr },
                ShipmentRatingOptions: { NegotiatedRatesIndicator: 'Y' },
                Package: [{
                    PackagingType: { Code: '02' },
                    PackageWeight: { UnitOfMeasurement: { Code: 'KGS' }, Weight: String(taxavel) },
                    Dimensions: {
                        UnitOfMeasurement: { Code: 'CM' },
                        Length: String(compNum),
                        Width:  String(largNum),
                        Height: String(altNum),
                    },
                }],
            },
        },
    };

    const fedexShipper = importacao
        ? parteFedex(paisFora, { companyName: 'Remetente' })
        : {
            contact: { companyName: SHIPPER.name, phoneNumber: SHIPPER.phone },
            address: {
                streetLines: [SHIPPER.address],
                city: SHIPPER.city,
                stateOrProvinceCode: SHIPPER.state,
                postalCode: SHIPPER.postalCode,
                countryCode: SHIPPER.countryCode,
            },
        };

    const fedexRecipient = importacao
        ? parteFedex(DEST_BRASIL, { companyName: SHIPPER.name, phoneNumber: SHIPPER.phone })
        : {
            contact: { companyName: 'Destinatario' },
            address: {
                streetLines: [destInfo.city],
                city: destInfo.city,
                ...(estadoFedex(destInfo.state) ? { stateOrProvinceCode: estadoFedex(destInfo.state) } : {}),
                ...(destInfo.postalCode ? { postalCode:          destInfo.postalCode  } : {}),
                countryCode: destInfo.code,
                residential: false,
            },
        };

    const [upsResult, fedexResult] = await Promise.allSettled([
        importacao ? Promise.reject(new Error('UPS não cota importação')) : cotarUps(upsPayload),
        fedexRates({
            shipper: fedexShipper,
            recipient: fedexRecipient,
            packages: [{ weightKg: taxavel, dimCm: { length: compNum, width: largNum, height: altNum } }],
            commodities: [{
                description: 'General Merchandise',
                quantity: 1,
                quantityUnits: 'PCS',
                weight: { units: 'KG', value: taxavel },
                unitPrice:    { amount: 50, currency: 'USD' },
                customsValue: { amount: 50, currency: 'USD' },
                countryOfManufacture: importacao ? paisFora.code : 'BR',
            }],
            currency: 'USD',
        }),
    ]);

    const options = [];
    const errors  = {};

    if (importacao) {
        // A UPS nem foi chamada: nao e indisponibilidade, e o sentido que ela
        // nao atende nesta conta. Fora de `errors` para o front nao mostrar
        // falha de transportadora que ninguem consultou.
    } else if (upsResult.status === 'fulfilled') {
        options.push(buildOption('UPS', upsResult.value, paisQueRecebe));
    } else {
        console.error('[PUBLIC QUOTE][UPS]', upsResult.reason?.message);
        errors.ups = upsResult.reason?.message || 'UPS indisponível';
    }

    if (fedexResult.status === 'fulfilled') {
        const rates = extractFedexRates(fedexResult.value);
        if (rates) options.push(buildOption('FedEx', rates, paisQueRecebe));
    } else {
        console.error('[PUBLIC QUOTE][FEDEX]', fedexResult.reason?.message);
        errors.fedex = fedexResult.reason?.message || 'FedEx indisponível';
    }

    if (options.length === 0) {
        // Deixou o contato e nao viu preco: e o lead que o comercial mais
        // precisa ver, entao grava antes de devolver o erro.
        const leadSalvo = await registrarLead(req, { cotou: false, melhor: null });
        return res.status(502).json({
            ok: false,
            error: 'Não foi possível obter cotação no momento. Tente novamente em instantes.',
            errors,
            lead_salvo: leadSalvo,
        });
    }

    // ordena do mais barato ao mais caro
    options.sort((a, b) => a.price - b.price);

    /*
     * Imposto para quem vende por plataforma propria.
     *
     * So acontece com os dois lados presentes: a chamada veio com chave DO
     * CLIENTE (senao nao da para saber de quem e a configuracao) e o corpo
     * trouxe os itens com preco (senao nao ha base para calcular). Chave
     * global e chamada sem itens seguem respondendo exatamente como antes —
     * e o caso do simulador da landing.
     *
     * Fica FORA de `price`, igual a `desembaraco_usd`: integracao que ja
     * soma price continua somando o mesmo numero, e quem quer o total DDP
     * soma os tres campos.
     */
    let impostoUsd = null;
    let impostoMotivo = null;
    const itensImposto = Array.isArray(req.body?.itens) ? req.body.itens : [];

    if (req.clienteId && itensImposto.length) {
        try {
            const items = itensImposto.map((i) => ({
                sku: i?.sku ? String(i.sku) : null,
                // O servico recebe no formato do callback da Shopify, em que
                // `price` e unitario e vem em CENTAVOS.
                price: Math.round((Number(i?.precoUnitarioUsd) || 0) * 100),
                quantity: Math.max(1, Number(i?.quantidade || 1) || 1),
                requires_shipping: true,
            }));

            const r = await impostoVisivelDoCheckout({
                clienteId: req.clienteId,
                items,
                paisDestino: paisQueRecebe,
                freteUsd: options[0].price,
            });

            impostoUsd = Number(r?.visivelUsd) || 0;
            impostoMotivo = r?.motivo || null;
        } catch (e) {
            // Imposto nao derruba cotacao de frete: o comprador ainda precisa
            // ver o preco do envio.
            console.error('[PUBLIC QUOTE][IMPOSTO]', e.message);
            impostoMotivo = 'falha_no_calculo';
        }
    }

    // `lead_salvo` diz ao front se o cadastro ja entrou nesta chamada: e o que
    // autoriza contar a conversao no Meta sem inventar cadastro que nao existe.
    const leadSalvo = await registrarLead(req, { cotou: true, melhor: options[0] });

    /*
     * `modo` volta na resposta de proposito: e como o front confirma que quem
     * respondeu entende o sentido pedido. Versao antiga desta rota ignora o
     * campo e cota exportacao calada, e sem o eco o simulador mostraria tarifa
     * de saida do Brasil rotulada como importacao.
     */
    return res.json({
        ok: true,
        modo: importacao ? 'importacao' : 'exportacao',
        options,
        lead_salvo: leadSalvo,
        ...(impostoUsd !== null ? { imposto_usd: impostoUsd } : {}),
        ...(impostoMotivo ? { imposto_motivo: impostoMotivo } : {}),
        ...(Object.keys(errors).length ? { errors } : {}),
    });
}

// Imposto estimado do destino para o simulador da pagina Sobre. Separado da
// cotacao de frete porque a primeira estimativa de uma categoria pode levar
// perto de um minuto (classificacao por IA); o frete nao espera por ela.
async function publicImpostos(req, res) {
    const { destino, categoria, valor } = req.body || {};
    try {
        const resultado = await estimarImpostoPublico({ destino, categoria, valor });
        return res.json({ ok: true, ...resultado });
    } catch (err) {
        if (err instanceof ImpostoPublicoInputError) {
            return res.status(400).json({ ok: false, error: err.message });
        }
        console.error('[PUBLIC QUOTE][IMPOSTOS]', err?.message);
        return res.status(502).json({ ok: false, error: 'Não foi possível estimar os impostos agora.' });
    }
}

module.exports = { publicQuote, publicImpostos, publicLead };
