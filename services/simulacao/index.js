// services/simulacao/index.js
// Simulador de frete + impostos do dashboard do cliente.
//
// Cota UPS e FedEx em paralelo (mesma mecanica da cotacao publica de checkout)
// e, na mesma rodada, estima o imposto de importacao do destino a partir do
// regime apurado do pais. Nada aqui grava cotacao: e so estimativa — a unica
// escrita e a cache de classificacao, que existe justamente para o simulador
// nao virar torneira aberta de chamada de IA.

const { quote: upsQuote } = require('../ups/rating');
const { quoteRates: fedexRates } = require('../fedex/ratingFedex');
const { valorConversao } = require('../../utils/dolar');
const { impostosMargemPorConfianca, impostosColchaoCambioPct } = require('../featureFlags');
const { desembaracoUsd } = require('../taxasTransportadora');
const { estadoFedex } = require('../../utils/fedexEstado');
const { obterRegimeAprovado } = require('../regimeImportacao');
const { calcularPeloRegime } = require('../regimeImportacao/calculoDireto');
const { cotacoesParaUsd } = require('../../utils/cotacoes');
const { obterClassificacao, aplicarClassificacao } = require('../impostosIA/classificacao');
const db = require('../../models');
const { resolveDestino, listarDestinos, normKey } = require('../../utils/destinosPadrao');

// Origens que as contas UPS/FedEx da Intrex conseguem cotar. A UPS recusa
// cotacao saindo de Florianopolis 88036003 (erro 111217 em todos os servicos);
// saindo de Santo Amaro ela cota normalmente — por isso a origem e fixa por
// pais e nao um endereco livre. Para habilitar uma nova origem basta somar uma
// entrada aqui.
const ORIGENS = {
    BR: {
        code: 'BR',
        nome: 'Brasil',
        name: 'INTREX',
        phone: '47992104226',
        address: 'Rua Saint German, 87',
        city: 'Santo Amaro da Imperatriz',
        state: 'SC',
        postalCode: '88140570',
    },
};

/*
 * Ponta brasileira quando o sentido e de IMPORTACAO: o mesmo endereco da
 * Intrex que serve de origem na exportacao, so que agora recebendo. O Brasil
 * nao esta em destinosPadrao (aquela tabela e so de pais estrangeiro), entao
 * o destino de entrada vem daqui.
 */
const DESTINO_BRASIL = {
    code: 'BR',
    nomePt: 'Brasil',
    city: ORIGENS.BR.city,
    state: ORIGENS.BR.state,
    postalCode: ORIGENS.BR.postalCode,
};

/*
 * Transforma um pais da tabela de destinos em origem de cotacao.
 *
 * Na importacao o remetente e no exterior e a Intrex nao tem endereco la: usa
 * a cidade/CEP de referencia do pais, que e exatamente o que a tabela guarda
 * para a transportadora conseguir cotar sem endereco real.
 */
function origemEstrangeira(pais) {
    return {
        code: pais.code,
        nome: pais.nomePt,
        name: 'Remetente',
        phone: '',
        address: pais.city,
        city: pais.city,
        state: pais.state,
        postalCode: pais.postalCode,
    };
}

// SLA estimado em dias uteis (a FedEx nem sempre devolve transit time no rate).
const SLA_FEDEX_ICP = 7;
const SLA_UPS_PADRAO = 5;

const UPS_SERVICES = {
    '07': { name: 'Worldwide Express', slaDays: 3 },
    '08': { name: 'Worldwide Expedited', slaDays: 5 },
    '11': { name: 'Standard', slaDays: 7 },
    '54': { name: 'Worldwide Express Plus', slaDays: 2 },
    '65': { name: 'Worldwide Saver', slaDays: 4 },
};

const UPS_SERVICE_CODES = ['65', '08', '07'];

// A tabela de desembaraco saiu daqui para services/taxasTransportadora.js: a
// cobranca real precisa somar exatamente o mesmo valor que o simulador mostra.

// Limites do simulador. Express internacional nao aceita volume acima disso,
// entao barramos antes de gastar chamada de transportadora.
const LIMITES = {
    maxCaixas: 20,
    pesoMinKg: 0.1,
    pesoMaxKg: 70,
    dimMinCm: 1,
    dimMaxCm: 274,
    valorMin: 1,
    valorMax: 1000000,
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const num = (v) => {
    const n = Number(String(v ?? '').replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
};

/** Erro de entrada do usuario: vira 400 no controller, nao 500. */
class SimulacaoInputError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SimulacaoInputError';
        this.status = 400;
    }
}

/**
 * Origens que o simulador aceita.
 *
 * Brasil primeiro (exportacao, o caso comum) e depois todo pais da tabela de
 * destinos, que agora tambem serve de origem: a FedEx cota importacao, entao a
 * tela precisa deixar inverter o sentido. A UPS nao entra nesse sentido — ver
 * o comentario em `simular`.
 */
function listarOrigens() {
    const brasil = Object.values(ORIGENS).map((o) => ({
        code: o.code,
        nome: o.nome,
        cidade: o.city,
    }));

    return [...brasil, ...listarDestinos()];
}

/**
 * Valida e normaliza as caixas informadas no modal.
 * @returns {{ comprimento:number, largura:number, altura:number, peso:number,
 *             quantidade:number, cubadoKg:number, taxavelKg:number }[]}
 */
function normalizarCaixas(caixas) {
    const lista = Array.isArray(caixas) ? caixas : [];
    if (!lista.length) throw new SimulacaoInputError('Informe ao menos uma caixa');
    if (lista.length > LIMITES.maxCaixas) {
        throw new SimulacaoInputError(`Maximo de ${LIMITES.maxCaixas} caixas por simulacao`);
    }

    return lista.map((c, i) => {
        const pos = i + 1;
        const comprimento = num(c.comprimento ?? c.length);
        const largura = num(c.largura ?? c.width);
        const altura = num(c.altura ?? c.height);
        const peso = num(c.peso ?? c.pesoKg ?? c.weightKg);
        const quantidade = Math.trunc(num(c.quantidade ?? c.qtd ?? 1)) || 1;

        for (const [nome, v] of [['comprimento', comprimento], ['largura', largura], ['altura', altura]]) {
            if (!Number.isFinite(v) || v < LIMITES.dimMinCm || v > LIMITES.dimMaxCm) {
                throw new SimulacaoInputError(
                    `Caixa ${pos}: ${nome} deve estar entre ${LIMITES.dimMinCm} e ${LIMITES.dimMaxCm} cm`
                );
            }
        }
        if (!Number.isFinite(peso) || peso < LIMITES.pesoMinKg || peso > LIMITES.pesoMaxKg) {
            throw new SimulacaoInputError(
                `Caixa ${pos}: peso deve estar entre ${LIMITES.pesoMinKg} e ${LIMITES.pesoMaxKg} kg`
            );
        }
        if (quantidade < 1 || quantidade > LIMITES.maxCaixas) {
            throw new SimulacaoInputError(`Caixa ${pos}: quantidade invalida`);
        }

        // Divisor 5000 e o padrao aereo internacional de UPS e FedEx.
        const cubadoKg = round3((comprimento * largura * altura) / 5000);

        return {
            comprimento,
            largura,
            altura,
            peso,
            quantidade,
            cubadoKg,
            taxavelKg: round3(Math.max(peso, cubadoKg)),
        };
    });
}

/** Expande quantidade em volumes individuais (a transportadora cota volume a volume). */
function expandirVolumes(caixas) {
    const volumes = [];
    for (const c of caixas) {
        for (let i = 0; i < c.quantidade; i++) {
            volumes.push({
                comprimento: c.comprimento,
                largura: c.largura,
                altura: c.altura,
                pesoTaxavel: c.taxavelKg,
            });
        }
    }
    if (volumes.length > LIMITES.maxCaixas) {
        throw new SimulacaoInputError(`Maximo de ${LIMITES.maxCaixas} volumes por simulacao`);
    }
    return volumes;
}

function totaisDePeso(caixas) {
    let real = 0;
    let cubado = 0;
    let taxavel = 0;
    for (const c of caixas) {
        real += c.peso * c.quantidade;
        cubado += c.cubadoKg * c.quantidade;
        taxavel += c.taxavelKg * c.quantidade;
    }
    return { real: round3(real), cubado: round3(cubado), taxavel: round3(taxavel) };
}

/* ---------- UPS ---------- */

function ratedShipmentToRates(r) {
    const serviceCode = String(r?.Service?.Code || '').trim();
    const currency = r?.TotalCharges?.CurrencyCode || 'USD';
    const published = round2(r?.TotalCharges?.MonetaryValue || 0);
    const negotiated = round2(
        r?.NegotiatedRateCharges?.TotalCharge?.MonetaryValue ||
        r?.TotalCharges?.MonetaryValue || 0
    );
    const baseRaw = round2(
        r?.NegotiatedRateCharges?.BaseServiceCharge?.MonetaryValue ||
        r?.TransportationCharges?.MonetaryValue || 0
    );
    const base = baseRaw > 0 ? baseRaw : negotiated;
    const info = UPS_SERVICES[serviceCode] ||
        { name: serviceCode ? `Internacional ${serviceCode}` : 'Internacional', slaDays: SLA_UPS_PADRAO };

    return {
        negotiated,
        published,
        currency,
        base,
        surcharges: round2(Math.max(0, negotiated - base)),
        slaDays: info.slaDays,
        service: info.name,
    };
}

function extractUpsRates(upsRaw) {
    const rs = upsRaw?.RateResponse?.RatedShipment;
    const arr = Array.isArray(rs) ? rs : (rs ? [rs] : []);
    const rates = arr.map(ratedShipmentToRates).filter((r) => r.negotiated > 0);
    if (!rates.length) return null;
    rates.sort((a, b) => a.negotiated - b.negotiated);
    return rates[0];
}

function montarPayloadUps({ origem, destino, volumes }) {
    const shipToAddr = {
        CountryCode: destino.code,
        ...(destino.city ? { City: destino.city } : {}),
        ...(destino.state ? { StateProvinceCode: destino.state } : {}),
        ...(destino.postalCode ? { PostalCode: destino.postalCode } : {}),
    };

    return {
        RateRequest: {
            Request: {
                RequestOption: 'Rate',
                TransactionReference: { CustomerContext: 'intrex-simulacao' },
            },
            Shipment: {
                Shipper: {
                    Name: origem.name,
                    ShipperNumber: process.env.UPS_ACCOUNT_NUMBER,
                    Address: {
                        AddressLine: [origem.address],
                        City: origem.city,
                        StateProvinceCode: origem.state,
                        PostalCode: origem.postalCode,
                        CountryCode: origem.code,
                    },
                },
                // Sem ShipFrom de proposito: quando ele existe a UPS valida a
                // origem por ele em vez de pelo endereco do Shipper.
                ShipTo: { Name: 'Destinatario', Address: shipToAddr },
                ShipmentRatingOptions: { NegotiatedRatesIndicator: 'Y' },
                Package: volumes.map((v) => ({
                    PackagingType: { Code: '02' },
                    PackageWeight: {
                        UnitOfMeasurement: { Code: 'KGS' },
                        Weight: String(v.pesoTaxavel),
                    },
                    Dimensions: {
                        UnitOfMeasurement: { Code: 'CM' },
                        Length: String(v.comprimento),
                        Width: String(v.largura),
                        Height: String(v.altura),
                    },
                })),
            },
        },
    };
}

// Cada Service.Code em paralelo; fica a mais barata que responder. O endpoint
// Shop (catalogo por rota) responde 111100 nesta conta, por isso a varredura.
async function cotarUps(basePayload) {
    const tentativas = await Promise.allSettled(
        UPS_SERVICE_CODES.map((code) => upsQuote({
            ...basePayload,
            RateRequest: {
                ...basePayload.RateRequest,
                Shipment: { ...basePayload.RateRequest.Shipment, Service: { Code: code } },
            },
        }))
    );

    const rates = [];
    const falhas = [];

    tentativas.forEach((t, i) => {
        if (t.status === 'fulfilled') {
            const rate = extractUpsRates(t.value);
            if (rate) rates.push(rate);
        } else {
            falhas.push(`${UPS_SERVICE_CODES[i]}: ${t.reason?.message || 'sem resposta'}`);
        }
    });

    if (!rates.length) throw new Error(falhas.join(' | ') || 'UPS nao retornou cotacao');

    rates.sort((a, b) => a.negotiated - b.negotiated);
    return rates[0];
}

/* ---------- FedEx ---------- */

function extractFedexRates(fedexResp) {
    const rows = fedexResp?.rows || [];
    const raw = fedexResp?.raw;

    const icpRow =
        rows.find((r) => r?.serviceType === 'FEDEX_INTERNATIONAL_CONNECT_PLUS') || rows[0];
    if (!icpRow) return null;

    const negotiated = round2(icpRow.total || 0);
    const baseRaw = round2(icpRow.base || 0);
    const base = baseRaw > 0 ? baseRaw : negotiated;

    let published = negotiated;
    const details = raw?.output?.rateReplyDetails || [];
    const svc = details.find((d) => d?.serviceType === 'FEDEX_INTERNATIONAL_CONNECT_PLUS') || details[0];
    const listRated = svc?.ratedShipmentDetails?.find((r) => r.rateType === 'LIST');
    if (listRated) {
        const toNum = (v) => {
            const n = Number(v?.amount ?? v);
            return Number.isFinite(n) ? n : null;
        };
        const totalRaw =
            toNum(listRated?.ratedPackages?.[0]?.packageRateDetail?.totalNetCharge) ??
            toNum(listRated?.shipmentRateDetail?.totalNetCharge) ??
            toNum(listRated?.totalNetCharge) ?? 0;

        if (totalRaw > 0) {
            const fx = Number(listRated?.shipmentRateDetail?.currencyExchangeRate?.rate);
            const carrierCurrency = String(listRated?.currency || 'USD').toUpperCase();
            published = (Number.isFinite(fx) && fx > 0 && carrierCurrency === 'BRL')
                ? round2(totalRaw / fx)
                : round2(totalRaw);
        }
    }

    return {
        negotiated,
        published,
        currency: icpRow.currency || 'USD',
        base,
        surcharges: round2(Math.max(0, negotiated - base)),
        slaDays: SLA_FEDEX_ICP,
        service: 'International Connect Plus',
    };
}

function montarEnderecosFedex({ origem, destino }) {
    return {
        shipper: {
            contact: {
                companyName: origem.name,
                // Origem no exterior (importacao) nao tem telefone nosso.
                // Mandar a chave vazia e pior que nao mandar: a FedEx valida o
                // formato do que recebe.
                ...(origem.phone ? { phoneNumber: origem.phone } : {}),
            },
            address: {
                streetLines: [origem.address],
                city: origem.city,
                // Mesma regra do recipient: so vai quando vira sigla de duas
                // letras. Pais de origem sem estado (Portugal, Franca) mandava
                // a chave como undefined.
                ...(estadoFedex(origem.state) ? { stateOrProvinceCode: estadoFedex(origem.state) } : {}),
                ...(origem.postalCode ? { postalCode: origem.postalCode } : {}),
                countryCode: origem.code,
            },
        },
        recipient: {
            contact: { companyName: 'Destinatario' },
            address: {
                streetLines: [destino.city],
                city: destino.city,
                // A FedEx só aceita sigla de duas letras: "LIM" fazia o Peru
                // voltar sem cotação nenhuma, enquanto a UPS cotava normal.
                ...(estadoFedex(destino.state) ? { stateOrProvinceCode: estadoFedex(destino.state) } : {}),
                ...(destino.postalCode ? { postalCode: destino.postalCode } : {}),
                countryCode: destino.code,
                residential: false,
            },
        },
    };
}

/* ---------- Impostos (regime apurado + classificacao em cache) ---------- */

/**
 * Estimativa de imposto do destino em duas leituras: o bruto que a alfandega
 * cobraria e o valor que a Intrex cobraria na antecipacao, ja com margem de
 * seguranca e colchao de cambio.
 *
 * A fonte era o EDT da FedEx, que nesta conta devolve resposta sem nenhum
 * campo de imposto — o simulador vinha mostrando R$ 0,00 e "de minimis" para
 * o cliente, o que e falso. Agora sai do regime apurado do destino, com a
 * classificacao do item em cache: a alicota nao depende do valor da remessa,
 * entao um item ja classificado nao gasta nada em simulacoes seguintes.
 *
 * Sem regime aprovado nao inventa numero: devolve indisponivel com o motivo.
 */
async function estimarImpostosSimulacao({ destino, valor, moeda, descricao, ncm, freteUsd = 0 }) {
    const regime = await obterRegimeAprovado({ paisDestino: destino, db });

    if (!regime) {
        return {
            disponivel: false,
            motivo: 'sem_regime',
            aviso: 'Ainda nao ha regime tarifario conferido para este destino. O frete acima esta correto; o imposto precisa ser consultado caso a caso.',
        };
    }

    let fx = Number(await valorConversao());
    if (!Number.isFinite(fx) || fx <= 0) fx = 0;

    // A classificacao raciocina em USD: faixa de valor e taxas fixas do pais
    // sao definidas em dolar. Sem cambio nao da para posicionar a faixa, e
    // chutar a faixa erra o de minimis inteiro.
    const moedaNorm = String(moeda || 'USD').toUpperCase();
    let valorUsd = Number(valor) || 0;
    if (moedaNorm !== 'USD') {
        if (!fx) {
            return {
                disponivel: false,
                motivo: 'sem_cambio',
                aviso: 'Cambio indisponivel agora: nao da para estimar o imposto do destino.',
            };
        }
        valorUsd = round2(valorUsd / fx);
    }

    /*
     * Caminho direto: regime cujas medidas nao dependem do NCM nao precisa de
     * classificacao. Em Cingapura o direito e zero e o GST e 9% sobre o CIF
     * para qualquer mercadoria; em Hong Kong nao ha imposto. Chamar o modelo
     * nesses destinos nao acrescenta nada e, sem saldo na conta de IA, derruba
     * a estimativa de um destino que ja esta apurado E aprovado — que foi
     * exatamente o que aconteceu com Cingapura.
     *
     * A confianca aqui e a do REGIME, nao a da classificacao: e o regime que
     * esta determinando o numero.
     */
    /*
     * Os limiares e as taxas fixas do regime vem em moeda do destino (EUR 150,
     * EUR 3, GBP 135). Sem converter nao da para saber de que lado do limiar a
     * remessa esta, e o calculo direto fica cego. Busca-se so o que o proprio
     * regime cita, para nao cotar onze moedas por nada.
     */
    const moedasDoRegime = new Set();
    for (const m of (regime.medidas || [])) {
        if (m.moeda_fixo) moedasDoRegime.add(m.moeda_fixo);
        if (m.moeda_limite) moedasDoRegime.add(m.moeda_limite);
    }
    if (regime.de_minimis?.moeda) moedasDoRegime.add(regime.de_minimis.moeda);

    const cotacoes = {
        BRL: fx ? 1 / fx : undefined,
        ...(moedasDoRegime.size ? await cotacoesParaUsd([...moedasDoRegime]) : {}),
    };

    const direto = calcularPeloRegime({ regime, valorUsd, freteUsd, cotacoes, ncm });
    if (direto) {
        const margemDireta = impostosMargemPorConfianca(regime.confianca);
        const colchaoDireto = impostosColchaoCambioPct();
        const brutoDireto = round2(direto.total_usd);
        const comMargemDireto = round2(brutoDireto * (1 + margemDireta / 100));

        return {
            disponivel: true,
            provider: 'REGIME',
            regime_id: regime.id,
            do_cache: true,
            moeda: 'USD',

            ncm: ncm || null,
            aliquota_pct: direto.aliquota_importacao_pct,
            duties: direto.imposto_importacao_usd,
            taxes: direto.imposto_consumo_usd,
            fees: direto.taxas_fixas_usd,
            breakdown: direto.medidas_aplicadas,
            de_minimis: direto.isento_por_de_minimis,

            bruto_usd: brutoDireto,
            bruto_brl: round2(brutoDireto * fx),

            confianca: regime.confianca,
            // Na EXPORTACAO o frete ainda nao entra na base: a estimativa roda
            // em paralelo com as cotacoes e nao sabe o frete quando calcula.
            // Onde o imposto sobre consumo incide sobre CIF, isso deixa a conta
            // curta pela aliquota aplicada ao frete (em Cingapura, 9% dele).
            // Na IMPORTACAO o frete chega aqui: ver a chamada em `simular`.
            observacoes: 'Calculado direto do regime apurado: as aliquotas deste destino nao dependem do NCM do item. '
                + (freteUsd > 0 ? `Base com o frete de US$ ${freteUsd}.` : 'Base sem o frete.'),

            margem_pct: margemDireta,
            colchao_cambio_pct: colchaoDireto,
            intrex_usd: comMargemDireto,
            intrex_brl: round2(comMargemDireto * fx * (1 + colchaoDireto / 100)),

            fx,
            fx_fonte: 'awesomeapi',
            is_estimate: true,
        };
    }

    const { classificacao, doCache } = await obterClassificacao({
        regime,
        ncm,
        descricao,
        valorUsd,
        db,
    });

    const calc = aplicarClassificacao({ classificacao, valorUsd });

    const margemPct = impostosMargemPorConfianca(calc.confianca);
    const colchaoPct = impostosColchaoCambioPct();

    const brutoUsd = round2(calc.total_usd);
    const comMargemUsd = round2(brutoUsd * (1 + margemPct / 100));

    return {
        disponivel: true,
        provider: 'CLAUDE_OPUS_5',
        regime_id: regime.id,
        do_cache: doCache,
        moeda: 'USD',

        ncm: calc.ncm,
        aliquota_pct: calc.aliquota_importacao_pct,
        duties: calc.imposto_importacao_usd,
        taxes: calc.imposto_consumo_usd,
        fees: calc.taxas_fixas_usd,
        breakdown: calc.medidas_aplicadas,
        de_minimis: brutoUsd === 0,

        bruto_usd: brutoUsd,
        bruto_brl: round2(brutoUsd * fx),

        confianca: calc.confianca,
        observacoes: calc.observacoes,

        margem_pct: margemPct,
        colchao_cambio_pct: colchaoPct,
        intrex_usd: comMargemUsd,
        intrex_brl: round2(comMargemUsd * fx * (1 + colchaoPct / 100)),

        fx,
        fx_fonte: 'awesomeapi',
        is_estimate: true,
    };
}


/* ---------- Simulacao ---------- */

/**
 * @param {{
 *   origem?: string,
 *   destino: string,
 *   caixas: any[],
 *   valorDeclarado: number|string,
 *   moeda?: string,
 *   descricao?: string,
 *   ncm?: string,
 * }} entrada
 */
async function simular(entrada = {}) {
    const {
        origem: origemInput = 'BR',
        destino: destinoInput,
        caixas: caixasInput,
        valorDeclarado,
        moeda: moedaInput = 'USD',
        descricao,
        ncm,
    } = entrada;

    /*
     * Sentido do envio. Origem do cadastro (hoje so BR) = exportacao; qualquer
     * pais da tabela de destinos como origem = importacao, e ai a ponta de
     * chegada e sempre o Brasil.
     */
    let origem = ORIGENS[String(origemInput || 'BR').trim().toUpperCase()];
    let importacao = false;

    if (!origem) {
        const paisDeFora = resolveDestino(origemInput);
        if (!paisDeFora) {
            throw new SimulacaoInputError(
                `Origem nao suportada: ${origemInput || '(vazio)'}`
            );
        }
        origem = origemEstrangeira(paisDeFora);
        importacao = true;
    }

    // Antes de resolver: senao um destino igual a origem cai em "destino nao
    // reconhecido" (o pais de origem nao esta na tabela de destinos).
    if (String(destinoInput || '').trim().toUpperCase() === origem.code) {
        throw new SimulacaoInputError('Origem e destino nao podem ser o mesmo pais');
    }

    let destino;
    if (importacao) {
        /*
         * Importacao entra pelo endereco da Intrex. O destino informado so e
         * conferido para a tela nao pedir uma rota que nao existe aqui
         * (US -> FR, por exemplo) e receber calada uma cotacao US -> BR.
         */
        const destinoPedido = String(destinoInput || 'BR').trim().toUpperCase();
        if (destinoPedido !== 'BR' && normKey(destinoInput) !== 'brasil') {
            throw new SimulacaoInputError(
                'Importacao so e cotada com entrada no Brasil. Escolha Brasil como destino.'
            );
        }
        destino = DESTINO_BRASIL;
    } else {
        destino = resolveDestino(destinoInput);
        if (!destino) {
            throw new SimulacaoInputError(`Destino nao reconhecido: ${destinoInput || '(vazio)'}`);
        }
    }

    const valor = num(valorDeclarado);
    if (!Number.isFinite(valor) || valor < LIMITES.valorMin || valor > LIMITES.valorMax) {
        throw new SimulacaoInputError(
            `Valor declarado deve estar entre ${LIMITES.valorMin} e ${LIMITES.valorMax}`
        );
    }

    const moeda = String(moedaInput || 'USD').trim().toUpperCase() || 'USD';
    const caixas = normalizarCaixas(caixasInput);
    const volumes = expandirVolumes(caixas);
    const pesos = totaisDePeso(caixas);

    const { shipper, recipient } = montarEnderecosFedex({ origem, destino });

    const packagesFedex = volumes.map((v) => ({
        weightKg: v.pesoTaxavel,
        dimCm: { length: v.comprimento, width: v.largura, height: v.altura },
    }));

    const commodities = [{
        description: String(descricao || '').trim().slice(0, 60) || 'General Merchandise',
        quantity: volumes.length,
        quantityUnits: 'PCS',
        weight: { units: 'KG', value: pesos.taxavel || 0.1 },
        unitPrice: { amount: round2(valor / (volumes.length || 1)), currency: moeda },
        customsValue: { amount: round2(valor), currency: moeda },
        countryOfManufacture: origem.code,
        ...(ncm ? { harmonizedCode: String(ncm).replace(/\D/g, '') } : {}),
    }];

    /*
     * So a FedEx cota importacao. A conta UPS daqui recusa qualquer origem que
     * nao seja Santo Amaro da Imperatriz (erro 111217, "service unavailable
     * between the selected locations"), entao chamar a UPS no sentido de
     * entrada so gastaria requisicao para voltar erro.
     */
    const [upsResult, fedexResult, impostoResult] = await Promise.allSettled([
        importacao
            ? Promise.reject(new Error('UPS nao cota importacao nesta conta'))
            : cotarUps(montarPayloadUps({ origem, destino, volumes })),
        fedexRates({ shipper, recipient, packages: packagesFedex, commodities, currency: moeda }),
        /*
         * Na importacao o imposto NAO pode ser calculado aqui: o Imposto de
         * Importacao brasileiro incide sobre o valor aduaneiro, que inclui o
         * frete, e neste ponto o frete ainda nao voltou. Numa remessa de
         * US$ 500 com US$ 300 de frete, ignorar o frete tira 38% do imposto.
         * Entao na importacao ele e calculado depois, ja com o frete em maos.
         */
        importacao
            ? Promise.resolve(null)
            : estimarImpostosSimulacao({ destino: destino.code, valor, moeda, descricao, ncm }),
    ]);

    const fretes = [];
    const avisos = [];

    if (upsResult.status === 'fulfilled') {
        const r = upsResult.value;
        fretes.push({
            carrier: 'UPS',
            servico: r.service,
            moeda: r.currency,
            total: r.negotiated,
            tabela: r.published,
            base: r.base,
            surcharges: r.surcharges,
            prazo_dias: r.slaDays,
        });
    } else if (importacao) {
        // A UPS nem chegou a ser consultada: nao e indisponibilidade, e o
        // sentido que esta conta nao atende. Dizer "indisponivel no momento"
        // faria parecer falha passageira e convidaria a tentar de novo.
        avisos.push('Importacao e cotada so pela FedEx: a conta UPS nao atende esse sentido.');
    } else {
        console.error('[SIMULACAO][UPS]', upsResult.reason?.message);
        avisos.push('UPS indisponivel para esta rota no momento.');
    }

    if (fedexResult.status === 'fulfilled') {
        const r = extractFedexRates(fedexResult.value);
        if (r) {
            fretes.push({
                carrier: 'FEDEX',
                servico: r.service,
                moeda: r.currency,
                total: r.negotiated,
                tabela: r.published,
                base: r.base,
                surcharges: r.surcharges,
                prazo_dias: r.slaDays,
            });
        } else {
            avisos.push('FedEx nao retornou tarifa para esta rota.');
        }
    } else {
        console.error('[SIMULACAO][FEDEX]', fedexResult.reason?.message);
        avisos.push('FedEx indisponivel para esta rota no momento.');
    }

    let impostos = { disponivel: false, is_estimate: true };

    /*
     * Importacao: agora o frete existe, entao da para calcular o imposto sobre
     * a base que a alfandega brasileira usa de verdade. So a FedEx cota este
     * sentido, entao na pratica ha um frete so e o numero e exato; se um dia
     * houver mais de uma transportadora, vale o menor frete, que e o que a
     * tela destaca.
     */
    let resultadoImposto = impostoResult;
    if (importacao) {
        const freteUsdBase = fretes
            .filter((f) => f.moeda === 'USD' && Number.isFinite(Number(f.total)))
            .reduce((min, f) => (min === null ? Number(f.total) : Math.min(min, Number(f.total))), null);

        [resultadoImposto] = await Promise.allSettled([
            estimarImpostosSimulacao({
                destino: destino.code,
                valor,
                moeda,
                descricao,
                ncm,
                freteUsd: freteUsdBase ?? 0,
            }),
        ]);
    }

    if (resultadoImposto.status === 'fulfilled' && resultadoImposto.value) {
        impostos = resultadoImposto.value;
        // Indisponivel tem motivo, e o motivo vira aviso: antes o simulador
        // mostrava R$ 0,00 quando na verdade nao sabia, o que e pior que nao
        // mostrar nada.
        if (!impostos.disponivel && impostos.aviso) {
            avisos.push(impostos.aviso);
        } else if (impostos.de_minimis) {
            avisos.push(
                'A alfandega do destino nao apontou imposto para este valor declarado (possivel de minimis).'
            );
        }
    } else if (resultadoImposto.status === 'rejected') {
        console.error('[SIMULACAO][IMPOSTO]', resultadoImposto.reason?.message);
        avisos.push('Nao foi possivel estimar os impostos do destino agora.');
    }

    if (!fretes.length) {
        const err = new Error('Nenhuma transportadora retornou cotacao para esta rota.');
        err.status = 502;
        err.avisos = avisos;
        throw err;
    }

    // A FedEx sempre normaliza para USD, mas a UPS devolve na moeda de
    // faturamento da conta — que numa conta BR pode vir em BRL. Somar ou
    // ordenar os dois pelo numero cru daria resultado errado, entao tudo passa
    // por conversao explicita. Sem cambio disponivel devolvemos null em vez de
    // chutar um valor.
    let fx = impostos.disponivel ? Number(impostos.fx) : 0;
    if (!Number.isFinite(fx) || fx <= 0) {
        fx = Number(await valorConversao().catch(() => 0)) || 0;
    }

    const paraUsd = (valor, moedaFrete) => {
        if (moedaFrete === 'USD') return round2(valor);
        if (moedaFrete === 'BRL') return fx ? round2(valor / fx) : null;
        return null;
    };
    const paraBrl = (valor, moedaFrete) => {
        if (moedaFrete === 'BRL') return round2(valor);
        if (moedaFrete === 'USD') return fx ? round2(valor * fx) : null;
        return null;
    };

    const moedasMisturadas = new Set(fretes.map((f) => f.moeda)).size > 1;

    fretes.sort((a, b) => {
        if (!moedasMisturadas) return a.total - b.total;
        const av = paraUsd(a.total, a.moeda);
        const bv = paraUsd(b.total, b.moeda);
        if (av == null || bv == null) return 0; // sem cambio: nao reordena
        return av - bv;
    });

    if (moedasMisturadas && !fx) {
        avisos.push('Transportadoras cotaram em moedas diferentes e o cambio esta indisponivel: nao da para compara-las agora.');
    }

    // Landed cost: frete + desembaraco + imposto, que e a leitura que o cliente
    // quer. O desembaraco fica em linha propria: e taxa da transportadora, nao
    // tributo do destino, e o valor muda conforme quem leva.
    const totais = fretes.map((f) => {
        const freteUsd = paraUsd(f.total, f.moeda);
        const freteBrl = paraBrl(f.total, f.moeda);

        const desembaraco = round2(desembaracoUsd(f.carrier, destino.code));
        const desembaracoBrl = fx ? round2(desembaraco * fx) : null;

        const impostoUsd = impostos.disponivel ? impostos.intrex_usd : null;
        const impostoBrl = impostos.disponivel ? impostos.intrex_brl : null;

        return {
            carrier: f.carrier,
            moeda_frete: f.moeda,
            frete_usd: freteUsd,
            frete_brl: freteBrl,
            desembaraco_usd: desembaraco,
            desembaraco_brl: desembaracoBrl,
            imposto_usd: impostoUsd,
            imposto_brl: impostoBrl,
            // Imposto indisponivel NAO zera o total: soma-se o que se tem
            // (frete + desembaraco) e marca-se que o imposto ficou de fora.
            // Antes o total virava null e a tela mostrava um traco, enquanto o
            // aviso logo abaixo dizia "os totais acima sao frete + desembaraco"
            // — prometia um numero que o calculo nao entregava, e ainda
            // desligava a etiqueta de menor custo total.
            total_usd: freteUsd != null
                ? round2(freteUsd + desembaraco + (impostoUsd ?? 0))
                : null,
            total_brl: (freteBrl != null && desembaracoBrl != null)
                ? round2(freteBrl + desembaracoBrl + (impostoBrl ?? 0))
                : null,
            // Quem le o total precisa saber o que ha dentro dele: sem isto a
            // tela nao tem como diferenciar um total fechado de um parcial.
            inclui_imposto: impostoUsd != null,
        };
    });

    return {
        ok: true,
        entrada: {
            origem: { code: origem.code, nome: origem.nome, cidade: origem.city },
            destino: { code: destino.code, nome: destino.nomePt, cidade: destino.city },
            // Quem le o resultado precisa saber o sentido: na importacao a
            // comparacao tem uma transportadora so e o imposto e outro.
            sentido: importacao ? 'importacao' : 'exportacao',
            caixas,
            volumes: volumes.length,
            peso_real_kg: pesos.real,
            peso_cubado_kg: pesos.cubado,
            peso_taxavel_kg: pesos.taxavel,
            valor_declarado: round2(valor),
            moeda,
            descricao: commodities[0].description,
            ncm: commodities[0].harmonizedCode || null,
        },
        fretes,
        impostos,
        totais,
        avisos,
        simulado_em: new Date().toISOString(),
    };
}

module.exports = {
    simular,
    estimarImpostosSimulacao,
    listarOrigens,
    listarDestinos,
    LIMITES,
    SimulacaoInputError,
};
