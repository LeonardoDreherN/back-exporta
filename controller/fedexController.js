// backend/controller/fedexController.js
const axios = require('axios');
const { iso2Country, splitEndereco } = require('../services/cotacoesHelpers');
const { estadoFedex } = require('../utils/fedexEstado');
const { createShipment } = require('../services/fedex/shippingFedex');
const { salvarEtiquetasNaStorage, salvarInvoiceNaStorage } = require('./CotacaoController');
const { quoteRates, loadPedidoImport } = require('../services/fedex/ratingFedex');
const { autoFulfillShopifyOrder } = require('../services/shopify/fulfillment');
const { extractFedexBreakdown } = require('../services/fedex/cotacaoFedex');
const db = require('../models');
const { Cotacao } = db;
const { getClienteAtual } = require('./ClientesController');
const tracking = require('../services/fedex/trackingFedex');
const { accountNumber } = require('../config/fedex');
const { createPickup } = require('../services/fedex/pickupFedex');
const { logAdminAction } = require('../services/audit');

// ========== HELPERS ==========
const onlyDigits = (s) => String(s || '').replace(/\D+/g, '');
const cleanZip = (s) =>
    String(s || '')
        .replace(/['"`\s]/g, '')
        .replace(/\D/g, '');

const FEDEX_STREETLINE_MAX = 35;
const FEDEX_STREETLINES_MAX_LINES = 3;

function normalizeSpaces(s) {
    return String(s || '')
        .replace(/\s+/g, ' ')
        .replace(/\s*,\s*/g, ', ')
        .trim();
}

function splitByWordsMaxLen(text, maxLen) {
    const t = normalizeSpaces(text);
    if (!t) return [];
    const words = t.split(' ');
    const out = [];
    let cur = '';
    for (const w of words) {
        if (!cur) { cur = w; continue; }
        if ((cur + ' ' + w).length <= maxLen) cur = cur + ' ' + w;
        else { out.push(cur); cur = w; }
    }
    if (cur) out.push(cur);

    return out.flatMap((ln) => {
        if (ln.length <= maxLen) return [ln];
        const parts = [];
        for (let i = 0; i < ln.length; i += maxLen) parts.push(ln.slice(i, i + maxLen));
        return parts;
    });
}

function buildFedexStreetLines(...lines) {
    const raw = lines.map(normalizeSpaces).filter(Boolean);
    const expanded = raw.flatMap((ln) => splitByWordsMaxLen(ln, FEDEX_STREETLINE_MAX));
    return expanded.slice(0, FEDEX_STREETLINES_MAX_LINES);
}

function labelTypeToMimeFedex(type) {
    const t = String(type || '').toUpperCase();
    if (t === 'PDF') return 'application/pdf';
    if (t === 'PNG') return 'image/png';
    return 'application/octet-stream';
}

function toYMDDate(d) {
    if (!d) return null;

    if (d instanceof Date) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
    }

    const s = String(d).trim();
    const m = s.match(/^(\d{4})[-\/]?(\d{2})[-\/]?(\d{2})$/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;

    const dd = new Date(s);
    if (isNaN(dd.getTime())) return null;
    return toYMDDate(dd);
}

function normalizeFedexError(err) {
    const status = err?.status || err?.response?.status || 500;
    const data = err?.upstream || err?.response?.data;

    const message =
        data?.errors?.[0]?.message ||
        data?.output?.alerts?.[0]?.message ||
        data?.error_description ||
        data?.error ||
        err?.message ||
        'Falha ao chamar FedEx';

    return { status, message, raw: data };
}

function mapToFedexRateAddress(raw = {}) {
    const addr = raw.address || raw;

    const country =
        addr.enderecoPais ||
        addr.countryCode ||
        addr.country ||
        addr.pais ||
        '';

    return {
        countryCode: iso2Country(country) || '',
        postalCode: cleanZip(
            addr.postalCode ||
            addr.cep ||
            addr.enderecoCEP ||
            ''
        ),
        city: addr.city || addr.cidade || addr.enderecoCidade || undefined,
        stateOrProvinceCode: estadoFedex(
            addr.stateOrProvinceCode ||
            addr.state ||
            addr.enderecoEstado ||
            undefined
        ),
    };
}

function mapToFedexRatePackages(packages = []) {
    if (!Array.isArray(packages) || !packages.length) {
        return [
            {
                weightKg: 1,
                dimCm: { length: 20, width: 10, height: 10 },
            },
        ];
    }

    return packages.map((p) => ({
        weightKg: p.weightKg ?? p.pesoKg ?? 1,
        dimCm: {
            length: p.dimCm?.length ?? p.length ?? 20,
            width: p.dimCm?.width ?? p.width ?? 10,
            height: p.dimCm?.height ?? p.height ?? 10,
        },
    }));
}

function safeStr(v, fallback = '') {
    if (v === null || v === undefined) return fallback;
    return String(v);
}

function firstNonEmpty(...vals) {
    for (const v of vals) {
        if (v === null || v === undefined) continue;
        const s = String(v).trim();
        if (s) return s;
    }
    return '';
}

function cleanPostal(countryCode, value) {
    const raw = String(value || '').trim().toUpperCase();
    if (!raw) return '';
    if (countryCode === 'BR') return raw.replace(/\D/g, '');
    return raw.replace(/\s+/g, '');
}

function sanitizePhoneForFedex(value) {
    let digits = String(value || '').replace(/\D/g, '');
    if (digits.length > 11 && digits.startsWith('55')) {
        digits = digits.slice(2); // remove código do país (BR) que o FedEx não espera
    }
    return digits;
}

function mapEnderecoToFedexParty(raw, fallback) {
    if (!raw || typeof raw !== 'object') return fallback;
    if (raw.contact && raw.address) return raw;

    const base = fallback || {};
    const contact = { ...(base.contact || {}) };
    const address = { ...(base.address || {}) };

    const name = firstNonEmpty(raw.nome, raw.name);
    const company = firstNonEmpty(raw.empresa, raw.company);
    const phone = firstNonEmpty(raw.telefone, raw.phone);
    const email = firstNonEmpty(raw.email);

    if (name) {
        contact.personName = name;
        if (!company) contact.companyName = name;
    }
    if (company) contact.companyName = company;
    if (phone) contact.phoneNumber = sanitizePhoneForFedex(phone);
    if (email) contact.emailAddress = email;

    const rua = firstNonEmpty(raw.rua, raw.street, raw.address1);
    const numero = firstNonEmpty(raw.numero, raw.number);
    const line1 = normalizeSpaces([rua, numero].filter(Boolean).join(', '));
    const line2 = firstNonEmpty(raw.complemento, raw.address2, raw.complement);

    const baseStreetLines = Array.isArray(address.streetLines) ? address.streetLines : [];
    const fallbackLine1 = baseStreetLines[0] || '';
    const fallbackLine2 = baseStreetLines[1] || '';
    // Se veio uma rua digitada no formulário, ela vale sozinha (não completa com
    // o complemento antigo cadastrado no cliente, que não tem campo equivalente no form).
    const streetLines = rua
        ? buildFedexStreetLines(line1, line2)
        : buildFedexStreetLines(fallbackLine1, fallbackLine2);
    if (streetLines.length) address.streetLines = streetLines;

    const city = firstNonEmpty(raw.cidade, raw.city);
    const hasStateField =
        Object.prototype.hasOwnProperty.call(raw, 'estado') ||
        Object.prototype.hasOwnProperty.call(raw, 'state') ||
        Object.prototype.hasOwnProperty.call(raw, 'province') ||
        Object.prototype.hasOwnProperty.call(raw, 'stateOrProvinceCode');
    const state = firstNonEmpty(raw.estado, raw.state, raw.province, raw.stateOrProvinceCode);
    const postal = firstNonEmpty(raw.cep, raw.postalCode, raw.zip);
    const country = firstNonEmpty(raw.pais, raw.countryCode, raw.country);

    if (city) address.city = city;
    if (hasStateField) {
        // A FedEx só aceita sigla de duas letras; nome por extenso é convertido,
        // e o que não resolve sai como undefined em vez de ir inválido.
        address.stateOrProvinceCode = estadoFedex(state);
    }
    if (postal) {
        const countryCode = iso2Country(country) || address.countryCode;
        address.postalCode = cleanPostal(countryCode, postal);
    }
    if (country) address.countryCode = iso2Country(country) || address.countryCode;
    if (typeof raw.residential === 'boolean') address.residential = raw.residential;

    let tins = base.tins;
    const tax = firstNonEmpty(
        raw.cnpjOuTaxId,
        raw.taxId,
        raw.tax_id,
        raw.cnpjCpf,
        raw.cnpj,
        raw.cpf
    );
    if (tax) {
        const first = Array.isArray(tins) && tins[0] ? { ...tins[0] } : {};
        first.number = safeStr(tax);
        tins = [first].concat(Array.isArray(tins) ? tins.slice(1) : []);
    }

    return { ...base, contact, address, tins };
}

function normalizePackagesForShip(packages = [], pesoTotalPedidoKg) {
    const pkgs = Array.isArray(packages) ? packages : [];
    if (!pkgs.length) {
        return [{
            weight: { units: 'KG', value: 1 },
            dimensions: { length: 20, width: 10, height: 10, units: 'CM' }
        }];
    }

    return pkgs.map((p, idx) => {
        const weightKg = Number(p.weightKg);
        if (!Number.isFinite(weightKg) || weightKg <= 0) {
            throw new Error('Peso da caixa inválido (precisa ser > 0).');
        }

        const length = Number(p.length ?? p.lengthCm ?? p.dimCm?.length ?? 20) || 20;
        const width = Number(p.width ?? p.widthCm ?? p.dimCm?.width ?? 10) || 10;
        const height = Number(p.height ?? p.heightCm ?? p.dimCm?.height ?? 10) || 10;

        return {
            sequenceNumber: idx + 1,
            groupPackageCount: 1,
            weight: { units: 'KG', value: weightKg },
            dimensions: { length, width, height, units: 'CM' },
        };
    });
}

function extractShipArtifacts(data) {
    const output = data?.output || data;

    const txShipments = output?.transactionShipments || [];
    const firstTx = txShipments[0] || {};

    const trackingNumber =
        firstTx?.masterTrackingNumber ||
        firstTx?.pieceResponses?.[0]?.trackingNumber ||
        firstTx?.trackingNumber ||
        null;

    const docs = firstTx?.shipmentDocuments || [];
    const labelDocs = docs.filter(d => /LABEL/i.test(d?.contentType || d?.type || '') || /LABEL/i.test(d?.documentType || ''));
    const labelUrls = labelDocs.map(d => d?.url).filter(Boolean);

    const ciDocs = docs.filter(d =>
        /COMMERCIAL/i.test(d?.contentType || '') ||
        /INVOICE/i.test(d?.contentType || '') ||
        /COMMERCIAL_INVOICE/i.test(d?.documentType || '')
    );
    const commercialInvoiceUrls = ciDocs.map(d => d?.url).filter(Boolean);

    return { trackingNumber, labelUrls, commercialInvoiceUrls };
}

function round3(n) {
    return Math.round((Number(n) || 0) * 1000) / 1000;
}

function floor3(n) {
    return Math.floor((Number(n) || 0) * 1000) / 1000;
}

function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function calcPedidoProdutosTotal(pedido = {}) {
    const itens = Array.isArray(pedido?.itens) ? pedido.itens : [];
    const tamanho = itens.length;
    let valorTotal = 0;
    for (let i = 0; i < tamanho; i++) {
        const item = itens[i] || {};
        const qty = Number(item.qty || item.quantidade || 0) || 0;
        const preco = Number(item.preco ?? 0) || 0;
        const linha = preco * qty;
        valorTotal += Number.isFinite(linha) ? linha : 0;
    }

    const total = tamanho > 0 ? valorTotal : (Number(pedido?.total || 0) || 0);
    return round2(total * 0.10);
}

function getBoxDimsCm(cx = {}) {
    const length = Number(cx.lengthCm ?? cx.comprimentoCm ?? cx.comprimento ?? cx.length ?? 0);
    const width = Number(cx.widthCm ?? cx.larguraCm ?? cx.largura ?? cx.width ?? 0);
    const height = Number(cx.heightCm ?? cx.alturaCm ?? cx.altura ?? cx.height ?? 0);

    return { length, width, height };
}

function boxVolumeScore(cx = {}) {
    const d = getBoxDimsCm(cx);
    const vol = (d.length > 0 && d.width > 0 && d.height > 0) ? (d.length * d.width * d.height) : 0;
    return vol > 0 ? vol : 1;
}

function distributePedidoWeightAcrossCaixas(totalKg, caixas = []) {
    const total = Number(totalKg);
    if (!Number.isFinite(total) || total <= 0) throw new Error('pesoTotalPedidoKg inválido (precisa ser > 0).');
    if (!Array.isArray(caixas) || !caixas.length) throw new Error('Nenhuma caixa para dividir peso.');

    const scores = caixas.map(boxVolumeScore);
    const sum = scores.reduce((a, b) => a + b, 0) || 1;

    let parts = caixas.map((cx, i) => ({
        ...cx,
        weightKg: round3(total * (scores[i] / sum)),
    }));

    const sumRounded = parts.reduce((acc, p) => acc + (Number(p.weightKg) || 0), 0);
    const diff = round3(total - sumRounded);
    parts[parts.length - 1].weightKg = round3((parts[parts.length - 1].weightKg || 0) + diff);

    return parts;
}

// Peso informado caixa por caixa (cotacao manual multi-volume). Só vale quando
// veio um peso valido para cada caixa carregada; qualquer furo cai de volta na
// divisao por volume, que e o comportamento antigo.
function aplicarPesosPorCaixa(pesos, caixas = []) {
    if (!Array.isArray(pesos) || !Array.isArray(caixas)) return null;
    if (!caixas.length || pesos.length !== caixas.length) return null;

    const valores = pesos.map(Number);
    if (!valores.every(p => Number.isFinite(p) && p > 0)) return null;

    return caixas.map((cx, i) => ({ ...cx, weightKg: round3(valores[i]) }));
}

function mapClienteToFedexShipper(cliente) {
    const countryCode = iso2Country(cliente.enderecoPais || 'BR') || 'BR';
    const line1 = [cliente.enderecoRua, cliente.enderecoNumero].filter(Boolean).join(', ');

    return {
        contact: {
            personName: cliente.razaoSocial || cliente.nomeFantasia || 'Shipper',
            companyName: cliente.razaoSocial || cliente.nomeFantasia || 'Shipper Company',
            phoneNumber: sanitizePhoneForFedex(cliente.telefoneCelular || cliente.telefone || '11999999999'),
            emailAddress: cliente.emailPrincipal || cliente.email || ''
        },
        address: {
            streetLines: buildFedexStreetLines(
                line1 || 'Rua Teste, 123',
                cliente.enderecoComplemento || cliente.complemento || ''
            ),
            city: cliente.enderecoCidade || 'Sao Paulo',
            stateOrProvinceCode: estadoFedex(cliente.enderecoEstado) || 'SP',
            countryCode,
            postalCode: cleanPostal(countryCode, cliente.enderecoCEP || ''),
        },
        tins: [
            {
                number: safeStr(cliente.cnpjCpf || cliente.cnpj || cliente.cpf || ''),
            }
        ]
    };
}

function mapClienteToFedexShipperIOR(cliente) {
    const countryCode = iso2Country(cliente.enderecoPais || 'BR') || 'BR';
    const line1 = [cliente.enderecoIOR, cliente.numeroIOR].filter(Boolean).join(', ');

    return {
        contact: {
            personName: cliente.nomeIOR || 'Shipper',
            companyName: cliente.nomeIOR || 'Shipper Company',
            phoneNumber: sanitizePhoneForFedex(cliente.telefoneIOR || '11999999999'),
            emailAddress: cliente.emailIOR || ''
        },
        address: {
            streetLines: buildFedexStreetLines(
                line1 || 'Rua Teste, 123',
                cliente.complementoIOR || cliente.enderecoComplementoIOR || ''
            ),
            city: cliente.enderecoCidade || 'Sao Paulo',
            stateOrProvinceCode: estadoFedex(cliente.enderecoEstado),
            countryCode,
            postalCode: cleanPostal(countryCode, cliente.enderecoCEP || ''),
        },
        tins: [
            {
                number: safeStr(cliente.state_tax_idIOR || ''),
            }
        ]
    };
}

function mapPedidoToFedexRecipient(pedido) {
    const dest = pedido?.endereco || pedido?.shipping_address || pedido?.shippingAddress || {};
    const ruaNum = splitEndereco(dest.rua || dest.address1 || pedido.endereco || '');

    const countryCode = iso2Country(dest.pais || dest.countryCode || pedido.pais || 'US') || 'US';

    const base1 = dest.rua || dest.address1 || pedido.endereco || '';
    const base2 = dest.address2 || dest.complemento || dest.complement || '';
    const line1 =
        [ruaNum?.rua, ruaNum?.numero].filter(Boolean).join(', ') ||
        normalizeSpaces(base1) ||
        'Test Street, 456';
    const line2 =
        normalizeSpaces(base2) ||
        normalizeSpaces(ruaNum?.complemento || '');

    return {
        contact: {
            personName: dest.nome || dest.name || pedido.nomeComprador || 'Recipient',
            companyName: dest.empresa || dest.company || 'Recipient Company',
            phoneNumber: sanitizePhoneForFedex(dest.telefone || dest.phone || pedido.telefoneComprador || '17865994231'),
            emailAddress: dest.email || pedido.emailComprador || undefined,
        },
        address: {
            streetLines: buildFedexStreetLines(line1, line2),
            city: dest.cidade || dest.city || pedido.cidade || 'Miami',
            stateOrProvinceCode: estadoFedex(dest.estado || dest.province || pedido.estado),
            countryCode,
            postalCode: cleanPostal(countryCode, dest.cep || dest.zip || pedido.CEP || ''),
            residential: Boolean(dest.residential ?? false),
        },
        tins: [
            {
                tinType: 'BUSINESS_NATIONAL',
                number: safeStr(dest.cnpjCpf || dest.cnpj || dest.cpf || ''),
            }
        ],
    };
}

function normalizeTermsOfSale(value) {
    const v = String(value || '').toUpperCase();
    if (v === 'DDP' || v === 'DDU' || v === 'DAP') return v;
    return 'DDP';
}

function mergePedidoItemOverrides(pedido, pedidoManual) {
    if (!pedidoManual || !Array.isArray(pedidoManual.itens)) return pedido;

    const basePedido = pedido && typeof pedido === 'object' ? pedido : {};
    const baseItens = Array.isArray(basePedido.itens) ? basePedido.itens : [];
    const ovItens = pedidoManual.itens;

    if (!baseItens.length) {
        const mergedManual = ovItens.map((it = {}) => ({
            ...it,
            preco: Number(it.preco ?? it.unitPrice ?? it.price ?? 0) || 0,
            hscode: firstNonEmpty(
                it.hscode,
                it.hsCode,
                it.hs_code,
                it.harmonizedCode
            ),
        }));
        return { ...basePedido, ...pedidoManual, itens: mergedManual };
    }

    const merged = baseItens.map((it = {}, idx) => {
        const ov = ovItens[idx] || {};
        const nextPrecoRaw = ov.preco ?? ov.unitPrice ?? ov.price ?? it.preco;
        return {
            ...it,
            ...ov,
            preco: Number(nextPrecoRaw ?? 0) || 0,
            hscode: firstNonEmpty(
                ov.hscode,
                ov.hsCode,
                ov.hs_code,
                ov.harmonizedCode,
                it.hscode,
                it.hsCode,
                it.hs_code,
                it.harmonizedCode
            ),
        };
    });

    /*
     * A moeda vem junto quando a tela mandou uma.
     *
     * Antes so os itens eram mesclados e a moeda ficava sendo a da
     * importacao. Pedido vindo da Shopify em BRL era despachado declarando
     * real mesmo com dolar escolhido no passo 1 — o seletor nao chegava na
     * transportadora. Alem de declarar na moeda errada, a FedEx nao emite
     * invoice comercial em BRL saindo do Brasil: o envio saia com etiqueta e
     * sem invoice (223 envios em USD e 3 em EUR vieram com invoice; o unico
     * em BRL, nao).
     *
     * O valor nao e convertido aqui: quem cota digita o valor ja na moeda
     * escolhida. Converter sozinho seria chutar uma cotacao de cambio dentro
     * de um documento de alfandega.
     */
    const moeda = String(pedidoManual.moeda || '').trim().toUpperCase();

    return {
        ...basePedido,
        ...(moeda ? { moeda } : {}),
        itens: merged,
    };
}

/**
 * Hora no formato que a FedEx aceita em customerCloseTime: HH:MM:SS.
 * Aceita "8:30", "17:30", "17:30:00", "1730" e "173000".
 * Se não der para entender, devolve o original — deixar a FedEx recusar é
 * melhor que inventar um horário de fechamento para o cliente.
 */
function paraHoraFedex(valor) {
    const s = String(valor ?? '').trim();
    if (!s) return s;

    const comSeparador = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    const semSeparador = s.match(/^(\d{2})(\d{2})(\d{2})?$/);
    const m = comSeparador || semSeparador;
    if (!m) return s;

    const h = Number(m[1]);
    const min = Number(m[2]);
    const seg = Number(m[3] ?? 0);
    if (h > 23 || min > 59 || seg > 59) return s;

    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(h)}:${pad(min)}:${pad(seg)}`;
}

/**
 * A FedEx recusa a emissao (COMMODITYWEIGHT.GREATERTHAN.PACKAGEWEIGHT) quando a
 * soma do peso das commodities passa do peso declarado nas caixas. O peso unitario
 * cadastrado no produto costuma estar errado/desatualizado, entao o peso real da
 * caixa manda: se a soma estourar, redistribui proporcionalmente dentro do total.
 */
function fitCommodityWeightsToPackages(commodities = [], totalKgFromPackages = 0) {
    const alvo = floor3(totalKgFromPackages);
    if (!Array.isArray(commodities) || !commodities.length || alvo <= 0) return commodities;

    const pesos = commodities.map((c) => Number(c?.weight?.value) || 0);
    const soma = pesos.reduce((acc, w) => acc + w, 0);
    if (soma <= 0 || soma <= alvo) return commodities;

    const minKg = 0.01; // minimo aceito pela FedEx por commodity
    // se nem o minimo por item cabe no peso da caixa, deixa a FedEx recusar
    if (minKg * commodities.length > alvo) return commodities;

    let ajustados = pesos.map((w) => Math.max(minKg, floor3(alvo * (w / soma))));

    // o clamp do minimo pode empurrar a soma de volta para cima do alvo
    let somaAjustada = round3(ajustados.reduce((acc, w) => acc + w, 0));
    while (somaAjustada > alvo) {
        let maiorIdx = 0;
        for (let i = 1; i < ajustados.length; i++) {
            if (ajustados[i] > ajustados[maiorIdx]) maiorIdx = i;
        }
        if (ajustados[maiorIdx] <= minKg) break;
        ajustados[maiorIdx] = round3(ajustados[maiorIdx] - minKg);
        somaAjustada = round3(somaAjustada - minKg);
    }

    console.warn('[FEDEX][COMMODITIES] peso das commodities acima do peso das caixas; ajustado', {
        somaOriginalKg: round3(soma),
        pesoCaixasKg: alvo,
    });

    return commodities.map((c, i) => ({
        ...c,
        weight: { units: 'KG', value: ajustados[i] },
    }));
}

// Texto da posicao HS (4 digitos) usado para qualificar a descricao na invoice.
// Nao inventa nada: descreve a classificacao que o proprio pedido declarou.
const DESC_POR_POSICAO_HS = {
    '4202': 'trunks, suitcases, handbags and similar carrying containers',
    '4819': 'cartons, boxes and cases of paper or paperboard',
    '4821': 'printed paper labels and tags',
    '4823': 'other articles of paper or paperboard',
    '4901': 'printed books and brochures',
    '4909': 'printed postcards and greeting cards',
    '4911': 'other printed matter',
    '5701': 'knotted carpets of textile materials',
    '5703': 'tufted carpets and textile floor coverings',
    '6305': 'sacks and bags for packing of goods, of textile materials',
    '6307': 'other made-up articles of textile materials',
    // 7116 e artigo de pedra preciosa/semipreciosa de verdade; sem esta
    // linha caia no capitulo 71 e virava 'imitation jewellery articles',
    // que descreve bijuteria (7117) e e declaracao errada.
    '7116': 'articles of natural or cultured pearls, precious or semi-precious stones',
    '7117': 'imitation jewellery articles',
    '9403': 'furniture and parts thereof',
};

// Fallback por capitulo (2 digitos), para cobrir posicoes fora da tabela acima.
const DESC_POR_CAPITULO_HS = {
    '33': 'essential oils and cosmetic preparations',
    '34': 'soap and washing preparations',
    '39': 'articles of plastics',
    '42': 'articles of leather and travel goods',
    '44': 'articles of wood',
    '48': 'articles of paper and paperboard',
    '49': 'printed matter and printed products',
    '52': 'cotton textile products',
    '57': 'carpets and other textile floor coverings',
    '58': 'special woven fabrics and trimmings',
    '61': 'knitted or crocheted apparel articles',
    '62': 'apparel articles, not knitted or crocheted',
    '63': 'other made-up textile articles',
    '64': 'footwear articles',
    '65': 'headgear articles',
    '69': 'ceramic articles',
    '70': 'glassware articles',
    '71': 'imitation jewellery articles',
    '73': 'articles of iron or steel',
    '76': 'articles of aluminium',
    '82': 'tools and cutlery of base metal',
    '83': 'miscellaneous articles of base metal',
    '84': 'machinery and mechanical appliances',
    '85': 'electrical machines and apparatus',
    '91': 'clocks, watches and parts thereof',
    '94': 'furniture, bedding and lighting fittings',
    '95': 'toys, games and sports articles',
    '96': 'miscellaneous manufactured articles',
};

/**
 * A FedEx recusa descricao generica na invoice
 * (SHIPMENT.COMMODITYDESC.VAGUE.NOTALLOWED) para titulos como "Bag", "Parts",
 * "Gift". O titulo do item vem do pedido importado e nao e editavel na tela,
 * entao qualificamos a descricao com o texto da posicao HS declarada no pedido.
 */
function detalharDescricaoCommodity(descricao, hscode) {
    const base = String(descricao || '').trim() || 'Item';
    const digitos = String(hscode || '').replace(/D/g, '');
    if (digitos.length < 2) return base.slice(0, 450);

    const texto =
        DESC_POR_POSICAO_HS[digitos.slice(0, 4)] ||
        DESC_POR_CAPITULO_HS[digitos.slice(0, 2)] ||
        null;
    if (!texto) return base.slice(0, 450);

    // evita duplicar quando a descricao ja traz o texto da posicao
    if (base.toLowerCase().includes(texto.toLowerCase())) return base.slice(0, 450);

    return `${base} - ${texto}`.slice(0, 450);
}

function buildCommoditiesFromPedido(pedido, packages = []) {
    const currency = (pedido.moeda || 'USD').toUpperCase();

    const totalKgFromPackages = (Array.isArray(packages) ? packages : []).reduce((acc, p) => {
        const w = Number(p.weightKg ?? p.pesoKg ?? 0);
        return acc + (Number.isFinite(w) ? w : 0);
    }, 0);

    const itens = Array.isArray(pedido.itens) ? pedido.itens : [];
    const totalQty = itens.reduce((acc, it) => acc + (Number(it.qty || 0) || 0), 0) || 1;

    const commodities = itens.map((it) => {
        console.log('IT: ', it);
        const qty = Number(it.qty || 1) || 1;
        const unitPrice = Number(it.preco || 0) || 0;
        const lineTotal = (unitPrice * qty);

        const hs = firstNonEmpty(
            it.hscode ||
            it.hsCode ||
            it.hs_code ||
            it.harmonizedCode ||
            it.hscodes
        );
        console.log(hs);

        const pesoUnitKg = Number(it.pesoUnit || 0);
        const weightKgRaw =
            (pesoUnitKg > 0 ? pesoUnitKg * qty : 0) ||
            (totalKgFromPackages > 0 ? (totalKgFromPackages * (qty / totalQty)) : 1);
        const weightKg = round3(weightKgRaw);

        return {
            description: detalharDescricaoCommodity(it.titulo, hs),
            countryOfManufacture: 'BR',
            quantity: qty,
            quantityUnits: 'PCS',
            ...(hs ? { harmonizedCode: String(hs).trim() } : {}),
            unitPrice: { amount: unitPrice, currency },
            customsValue: { amount: lineTotal, currency },
            weight: { units: 'KG', value: weightKg },
        };
    });

    return {
        commodities: fitCommodityWeightsToPackages(commodities, totalKgFromPackages),
        currency,
    };
}

// Valores que a FedEx aceita em commercialInvoice.shipmentPurpose. Sem valor
// valido a chave nao vai no payload, e a invoice sai como sempre saiu
// ("Commercial"), para nao mudar a declaracao de quem nao escolheu nada.
const FINALIDADES_FEDEX = new Set([
    'SOLD', 'NOT_SOLD', 'SAMPLE', 'GIFT', 'COMMERCIAL',
    'REPAIR_AND_RETURN', 'RETURN_AND_REPAIR', 'PERSONAL_EFFECTS', 'PERSONAL_USE',
]);

function normalizeShipmentPurpose(valor) {
    const v = String(valor || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    return FINALIDADES_FEDEX.has(v) ? v : null;
}

async function buildFedexShipPayload({
    shipper,
    recipient,
    soldTo,
    packages = [],
    commodities = [],
    currency = 'USD',
    pesoTotalPedidoKg,
    invoiceNumber,
    freightTotal,
    termsOfSale,
    invoiceOtherAmount = 0,
    shipmentPurpose,
    declarationStatement
}) {
    const acct = process.env.FEDEX_ACCOUNT_NUMBER;
    const purposeFedex = normalizeShipmentPurpose(shipmentPurpose);
    const declaracao = String(declarationStatement || '').trim().slice(0, 450);
    const requestedPackageLineItems = normalizePackagesForShip(packages, pesoTotalPedidoKg);

    const invNumber = String(invoiceNumber || `INV-${Date.now()}`);
    const freightAmount = Number(freightTotal || 0) || 0;
    const otherAmount = round2(Number(invoiceOtherAmount || 0) || 0);

    try {
        const s1 = shipper?.address?.streetLines || [];
        const r1 = recipient?.address?.streetLines || [];
    } catch (_) {}

    console.log('[FEDEX][SHIP][BUILD_PAYLOAD] commodities:', commodities);

    return {
        labelResponseOptions: 'URL_ONLY',
        requestedShipment: {
            shipDateStamp: toYMDDate(new Date()),
            shipper,
            recipients: [recipient],
            serviceType: 'FEDEX_INTERNATIONAL_CONNECT_PLUS',
            packagingType: 'YOUR_PACKAGING',
            pickupType: 'DROPOFF_AT_FEDEX_LOCATION',
            blockInsightVisibility: false,

            shippingChargesPayment: {
                paymentType: 'SENDER',
            },

            shipmentSpecialServices: {
                specialServiceTypes: [
                    'ELECTRONIC_TRADE_DOCUMENTS'
                ],
                etdDetail: {
                    requestedDocumentTypes: [
                        'COMMERCIAL_INVOICE'
                    ],
                    attributes: [
                        'POST_SHIPMENT_UPLOAD_REQUESTED'
                    ]
                }
            },

            labelSpecification: {
                imageType: 'PDF',
                labelStockType: 'PAPER_85X11_TOP_HALF_LABEL',
            },

            customsClearanceDetail: {
                importerOfRecord: soldTo,
                commercialInvoice: {
                    invoiceNumber: invNumber,
                    customerReferences: [
                        { customerReferenceType: 'INVOICE_NUMBER', value: invNumber },
                    ],
                    termsOfSale: normalizeTermsOfSale(termsOfSale),
                    // Finalidade e declaracao sao opcionais: a chave so entra no
                    // payload quando a tela mandou algo, senao a FedEx mantem o
                    // padrao. shipmentPurpose imprime em "Purpose of Shipment" e
                    // declarationStatement em "Declaration Statement(s)".
                    ...(purposeFedex ? { shipmentPurpose: purposeFedex } : {}),
                    ...(declaracao ? { declarationStatement: declaracao } : {}),
                    paymentTerms: 'Paid in Advance',
                    freightCharge: {
                        amount: freightAmount,
                        currency
                    },
                    taxesOrMiscellaneousCharge: {
                        amount: otherAmount,
                        currency
                    },
                    taxesOrMiscellaneousChargeType: 'OTHER',
                },
                dutiesPayment: {
                    paymentType: 'SENDER'
                },
                isDocumentOnly: false,
                commodities: (commodities || []).map((c) => {
                    const qty = Number(c.quantity || 1) || 1;
                    const unit = Number(c.unitPrice?.amount ?? 0) || 0;

                    const customsAmount = Number.isFinite(Number(c.customsValue?.amount))
                        ? Number(c.customsValue.amount)
                        : (unit * qty);

                    return {
                        description: c.description || 'Item',
                        countryOfManufacture: iso2Country(c.countryOfManufacture || 'BR') || 'BR',
                        quantity: Number(c.quantity || 1),
                        quantityUnits: c.quantityUnits || 'PCS',
                        ...(c.harmonizedCode ? { harmonizedCode: String(c.harmonizedCode) } : {}),
                        unitPrice: {
                            amount: unit,
                            currency: c.unitPrice?.currency || currency,
                        },
                        customsValue: {
                            amount: customsAmount,
                            currency: c.customsValue?.currency || currency,
                        },
                        weight: {
                            units: 'KG',
                            value: Number(c.weight?.value),
                        },
                    };
                }),
            },

            shippingDocumentSpecification: {
                shippingDocumentTypes: ['COMMERCIAL_INVOICE'],
                commercialInvoiceDetail: {
                    customerImageUsages: [
                        {
                            id: 'IMAGE_2',
                            type: 'LETTER_HEAD',
                            providedImageType: 'LETTER_HEAD'
                        },
                        {
                            id: 'IMAGE_2',
                            type: 'SIGNATURE',
                            providedImageType: 'SIGNATURE'
                        }
                    ],
                    documentFormat: {
                        stockType: 'PAPER_LETTER',
                        docType: 'PDF'
                    }
                }
            },

            requestedPackageLineItems,
        },
        accountNumber: {
            value: acct
        }
    };
}

function extractFedexShipmentDocs(data = {}) {
    const out = data.output || data;

    const txShipments = out.transactionShipments || out.transactionShipment || [];
    const shipmentsArr = Array.isArray(txShipments) ? txShipments : [txShipments];

    const shipment = shipmentsArr[0] || {};

    const trackingNumbers = [];
    if (shipment.masterTrackingNumber?.trackingNumber) {
        trackingNumbers.push(shipment.masterTrackingNumber.trackingNumber);
    }
    if (Array.isArray(shipment.pieceResponses)) {
        for (const p of shipment.pieceResponses) {
            if (p.trackingNumber) trackingNumbers.push(p.trackingNumber);
        }
    }

    // Uma etiqueta por volume: a FedEx devolve um pieceResponse por caixa do
    // MPS. Antes so a primeira era lida e os outros volumes ficavam sem
    // etiqueta nenhuma.
    const labelUrls = [];
    let labelType = 'PNG';

    if (Array.isArray(shipment.pieceResponses)) {
        for (const p of shipment.pieceResponses) {
            const docs = p.packageDocuments || p.packageDocument || [];
            const arrDocs = Array.isArray(docs) ? docs : [docs];
            for (const d of arrDocs) {
                const t = (d.contentType || d.type || d.docType || '').toUpperCase();
                if (t.includes('LABEL') && d.url) {
                    labelUrls.push(d.url);
                    labelType = d.imageType || d.imageFormat || d.docType || 'PDF';
                    break;
                }
            }
        }
    }

    let labelUrl = labelUrls[0] || null;

    let invoiceUrl = null;
    if (Array.isArray(shipment.shipmentDocuments)) {
        for (const d of shipment.shipmentDocuments) {
            const t = (d.type || d.docType || '').toUpperCase();
            if (t.includes('COMMERCIAL_INVOICE') || t.includes('INVOICE')) {
                if (d.url) {
                    invoiceUrl = d.url;
                    break;
                }
            }
        }
    }

    if (!labelUrl && out.labelUrl) {
        labelUrl = out.labelUrl;
        labelUrls.push(out.labelUrl);
    }
    if (!invoiceUrl && out.invoiceUrl) invoiceUrl = out.invoiceUrl;

    return {
        trackingNumbers: [...new Set(trackingNumbers)],
        labelUrl,
        labelUrls,
        labelType,
        invoiceUrl,
    };
}

async function fetchUrlAsBase64(url) {
    if (!url) return null;
    const resp = await axios.get(url, { responseType: 'arraybuffer' });
    const buf = Buffer.from(resp.data);
    return buf.toString('base64');
}

async function loadCaixaImport(packId, clienteId) {
    const ids = Array.isArray(packId) ? packId.filter(Boolean) : [packId].filter(Boolean);
    if (!ids.length) return [];

    const rows = await db.Caixa.findAll({
        where: { id: [...new Set(ids.map(String))], id_cliente: clienteId },
    });

    // O findAll devolve uma linha por id distinto. Envio com 3 volumes da mesma
    // caixa manda o mesmo id 3x, entao remontamos na ordem (e na repeticao) que
    // o front pediu — senao 3 caixas iguais viravam 1 pacote na cotacao.
    const byId = new Map(rows.map(r => [String(r.id), r.toJSON()]));
    const caixas = ids.map(id => byId.get(String(id))).filter(Boolean);

    return caixas.map((cx) => {
        const dims = getBoxDimsCm(cx);
        const pesoG = Number(cx.peso ?? cx.peso_g ?? cx.pesoG ?? 500);
        const weightKg = round3(pesoG / 1000);

        return {
            ...cx,
            weightKg,
            dimCm: {
                length: dims.length || 20,
                width: dims.width || 10,
                height: dims.height || 10,
            },
        };
    });
}

module.exports = {
    rate: async (req, res) => {
        try {
            const cliente = await getClienteAtual(req);
            const { pedido_ref, packagesId, pesoTotalPedidoKg } = req.body || {};

            if (!packagesId) return res.status(400).json({ ok: false, error: 'Caixa obrigatória.' });
            if (!pedido_ref) return res.status(400).json({ ok: false, error: 'pedido_ref é obrigatório.' });
            if (!Number.isFinite(Number(pesoTotalPedidoKg)) || Number(pesoTotalPedidoKg) <= 0) {
                return res.status(400).json({ ok: false, error: 'pesoTotalPedidoKg é obrigatório e deve ser > 0.' });
            }

            let packages = await loadCaixaImport(packagesId, cliente.id);
            if (!packages.length) return res.status(404).json({ ok: false, error: 'Caixa(s) não encontrada(s).' });

            packages =
                aplicarPesosPorCaixa(req.body?.pesosCaixasKg, packages) ||
                distributePedidoWeightAcrossCaixas(pesoTotalPedidoKg, packages);

            let pedido = await loadPedidoImport(pedido_ref, cliente.id);
            if (!pedido && req.body?.pedido_manual) {
                pedido = req.body.pedido_manual;
            }
            pedido = mergePedidoItemOverrides(pedido, req.body?.pedido_manual);
            if (!pedido) return res.status(404).json({ ok: false, error: 'Pedido não encontrado.' });

            if (!Array.isArray(pedido.itens) || !pedido.itens.length) {
                return res.status(400).json({
                    ok: false,
                    error: 'Pedido sem itens para montar commodities.',
                });
            }

            const shipperOverride = req.body?.shipper || req.body?.remetente || null;
            const recipientOverride = req.body?.recipient || req.body?.destinatario || null;
            const shipper = mapEnderecoToFedexParty(shipperOverride, mapClienteToFedexShipper(cliente));
            const recipient = mapEnderecoToFedexParty(recipientOverride, mapPedidoToFedexRecipient(pedido));

            if (!shipper?.address?.postalCode) {
                return res.status(400).json({
                    ok: false,
                    error: 'CEP do remetente inválido.'
                });
            }

            if (!recipient?.address?.postalCode) {
                return res.status(400).json({
                    ok: false,
                    error: 'CEP do destinatário inválido.'
                });
            }

            const { commodities } = buildCommoditiesFromPedido(pedido, packages);

            const rate_payload = await quoteRates({
                shipper,
                recipient,
                packages,
                pedido_ref,
                clienteId: cliente.id,
                commodities
            });

            const details = rate_payload.rows || [];
            const services = details.map((r) => ({
                serviceType: r.serviceType,
                carrier: r.carrier || 'FEDEX',
                currency: r.currency || 'USD',
                base: r.base || 0,
                total: r.total || r.base || 0,
                itemized: r.itemized || [],
            }));

            return res.json({ ok: true, services, raw: rate_payload.raw });
        } catch (err) {
            console.error('[FEDEX/RATE][ERR]', err);
            const { status, message, raw } = normalizeFedexError(err);
            return res.status(status).json({ ok: false, error: message, raw });
        }
    },

    ship: async (req, res) => {
        try {
            const cliente = await getClienteAtual(req);
            const { packagesId, pedido_ref, pesoTotalPedidoKg, rate_payload } = req.body || {};

            if (!packagesId) return res.status(400).json({ ok: false, error: 'Caixa obrigatória.' });
            if (!pedido_ref) return res.status(400).json({ ok: false, error: 'pedido_ref é obrigatório.' });
            if (!Number.isFinite(Number(pesoTotalPedidoKg)) || Number(pesoTotalPedidoKg) <= 0) {
                return res.status(400).json({ ok: false, error: 'pesoTotalPedidoKg é obrigatório e deve ser > 0.' });
            }

            let packages = await loadCaixaImport(packagesId, cliente.id);
            if (!packages.length) return res.status(404).json({ ok: false, error: 'Caixa(s) não encontrada(s).' });

            packages =
                aplicarPesosPorCaixa(req.body?.pesosCaixasKg, packages) ||
                distributePedidoWeightAcrossCaixas(pesoTotalPedidoKg, packages);

            let pedido = await loadPedidoImport(pedido_ref, cliente.id);
            if (!pedido && req.body?.pedido_manual) {
                pedido = req.body.pedido_manual;
            }
            pedido = mergePedidoItemOverrides(pedido, req.body?.pedido_manual);
            if (!pedido) return res.status(404).json({ ok: false, error: 'Pedido não encontrado.' });

            if (!Array.isArray(pedido.itens) || !pedido.itens.length) {
                return res.status(400).json({
                    ok: false,
                    error: 'Pedido sem itens para montar commodities.',
                });
            }

            console.log(
                '[FEDEX][SHIP] pedido_ref:',
                pedido_ref,
                'itens:',
                pedido?.itens?.length,
                'first_item:',
                pedido?.itens?.[0]?.titulo,
                'hscode:',
                pedido?.itens?.[0]?.hscode
            );

            const { commodities, currency } = buildCommoditiesFromPedido(pedido, packages);

            let breakdown = null;
            try {
                if (rate_payload) {
                    breakdown = await extractFedexBreakdown(rate_payload, 'FEDEX_INTERNATIONAL_CONNECT_PLUS');
                }
            } catch (_) {
                breakdown = null;
            }

            const invoiceNumber = `INV-2025-${String(pedido_ref || '').trim()}`;
            const freightTotalRaw =
                (Number.isFinite(Number(breakdown?.total)) ? Number(breakdown.total) : null) ??
                req.body?.freight_total ??
                req.body?.frete_total ??
                pedido?.freight_total ??
                pedido?.frete_total ??
                pedido?.shipping_price ??
                pedido?.shippingPrice ??
                pedido?.total_frete ??
                pedido?.totalFrete ??
                pedido?.valor_frete ??
                pedido?.valorFrete ??
                0;
            const freightTotal = Number(freightTotalRaw || 0) || 0;

            const shipperOverride = req.body?.shipper || req.body?.remetente || null;
            const recipientOverride = req.body?.recipient || req.body?.destinatario || null;
            const shipper = mapEnderecoToFedexParty(shipperOverride, mapClienteToFedexShipper(cliente));
            const recipient = mapEnderecoToFedexParty(recipientOverride, mapPedidoToFedexRecipient(pedido));
            let soldTo = (cliente.nomeIOR || cliente.enderecoIOR)
                ? mapClienteToFedexShipperIOR(cliente)
                : shipper;

            // Importação (remetente fora, destino Brasil). O mapeamento acima
            // foi feito para exportação: punha o CNPJ do cliente no remetente
            // estrangeiro e mandava o destinatário com documento vazio, que a
            // FedEx recusa com TAXIDNBR.CNPJCPF.INVALID — no Brasil ela exige
            // CPF/CNPJ de quem recebe. Quem importa é o cliente Intrex, então
            // o documento dele vai no destinatário e ele é o importador.
            const paisRemetente = String(shipper?.address?.countryCode || '').toUpperCase();
            const paisDestino = String(recipient?.address?.countryCode || '').toUpperCase();
            if (paisDestino === 'BR' && paisRemetente && paisRemetente !== 'BR') {
                const docInformado = (p) => firstNonEmpty(
                    p?.cnpjOuTaxId, p?.taxId, p?.tax_id, p?.cnpjCpf, p?.cnpj, p?.cpf
                );
                if (!docInformado(shipperOverride)) shipper.tins = undefined;

                const docDestino = String(
                    docInformado(recipientOverride) || cliente.cnpj || ''
                ).replace(/\D/g, '');
                recipient.tins = docDestino
                    ? [{
                        tinType: docDestino.length === 11 ? 'PERSONAL_NATIONAL' : 'BUSINESS_NATIONAL',
                        number: docDestino,
                    }]
                    : undefined;

                soldTo = recipient;
            }
            const termsOfSale =
                req.body?.triangulacao ||
                req.body?.termsOfSale ||
                req.body?.terms_of_sale ||
                'DDP';
            const destCountry = String(recipient?.address?.countryCode || '').toUpperCase();
            const invoiceOtherAmount = destCountry === 'US'
                ? calcPedidoProdutosTotal(pedido)
                : 0;

            if (!shipper?.address?.postalCode) {
                return res.status(400).json({
                    ok: false,
                    error: 'CEP do remetente inválido.'
                });
            }

            if (!recipient?.address?.postalCode) {
                return res.status(400).json({
                    ok: false,
                    error: 'CEP do destinatário inválido.'
                });
            }

            const payload = await buildFedexShipPayload({
                shipper,
                recipient,
                soldTo,
                packages,
                commodities,
                currency,
                pesoTotalPedidoKg,
                invoiceNumber,
                freightTotal,
                termsOfSale,
                invoiceOtherAmount,
                // Finalidade do envio e texto da declaracao, quando a tela mandar.
                // Hoje so a conta em teste mostra esses campos; sem eles o payload
                // sai exatamente como antes.
                shipmentPurpose:
                    req.body?.shipmentPurpose ||
                    req.body?.finalidade_envio ||
                    null,
                declarationStatement:
                    req.body?.declarationStatement ||
                    req.body?.declaracao_invoice ||
                    null,
            });

            const data = await createShipment(payload);

            // ===== SALVAR TRACKING + DOCS SE vier cotacaoId =====
            const cotacaoId = req.body?.cotacaoId || req.query?.cotacaoId || null;
            // Vai na resposta para o front poder dizer o que faltou. A remessa
            // em si deu certo, entao isto e aviso, nao erro.
            const avisos = [];
            if (cotacaoId) {
                try {
                    const row = await Cotacao.findByPk(cotacaoId);
                    if (!row) {
                        console.warn('[FEDEX/SHIP] Cotação não encontrada para salvar anexos:', cotacaoId);
                    } else {
                        const { trackingNumbers, labelUrls, invoiceUrl } = extractFedexShipmentDocs(data);
                        const patch = {};

                        if (trackingNumbers?.[0]) {
                            patch.tracking_number = trackingNumbers[0];
                        }

                        if (Object.keys(patch).length) {
                            await row.update(patch);
                        }

                        // label e invoice via URL (FedEx retorna URL, não base64) -> baixa antes de salvar
                        if (labelUrls?.length) {
                            const partes = [];
                            for (const url of labelUrls) {
                                const b64 = await fetchUrlAsBase64(url);
                                if (b64) partes.push({ b64, mime: 'application/pdf' });
                            }
                            // Multi-volume vira um PDF com uma pagina por caixa.
                            await salvarEtiquetasNaStorage(row.id, partes);
                        }
                        /*
                         * A invoice tem try/catch proprio e fora do bloco das
                         * etiquetas. Antes as duas estavam no mesmo try: a
                         * etiqueta era salva primeiro, e se a invoice falhasse
                         * o catch de fora so logava "falha ao salvar docs" —
                         * o envio ficava com etiqueta e sem invoice, sem
                         * ninguem saber. Foi o que houve na cotacao 761
                         * (tracking 879231977738): 1 caso em 364 envios.
                         *
                         * Falhar aqui nao pode derrubar a resposta: a etiqueta
                         * ja existe e a remessa ja foi criada na FedEx. O que
                         * se faz e avisar, para o front mostrar e a invoice
                         * poder ser anexada depois em POST /cotacoes/:id/docs.
                         */
                        if (invoiceUrl) {
                            try {
                                const invoiceB64 = await fetchUrlAsBase64(invoiceUrl);
                                if (invoiceB64) {
                                    await salvarInvoiceNaStorage(row.id, invoiceB64, 'application/pdf');
                                } else {
                                    avisos.push('A invoice voltou vazia da FedEx.');
                                }
                            } catch (errInvoice) {
                                console.error('[FEDEX/SHIP] invoice nao baixou', {
                                    cotacaoId: row.id,
                                    url: String(invoiceUrl).slice(0, 120),
                                    err: errInvoice?.message,
                                });
                                avisos.push('A invoice nao pode ser baixada da FedEx.');
                            }
                        } else {
                            console.error('[FEDEX/SHIP] FedEx nao devolveu COMMERCIAL_INVOICE', {
                                cotacaoId: row.id,
                                tracking: patch.tracking_number || null,
                                docs: (data?.output?.transactionShipments?.[0]?.shipmentDocuments || [])
                                    .map(d => d?.type || d?.docType || d?.contentType),
                                alerts: data?.output?.alerts || data?.alerts || null,
                            });
                            avisos.push('A FedEx nao devolveu a invoice comercial deste envio.');
                        }

                        // ===== AUTO-FULFILL SHOPIFY =====
                        if (patch.tracking_number) {
                            autoFulfillShopifyOrder({
                                clienteId: row.cliente_id,
                                pedidoRef: row.pedido_ref,
                                trackingNumber: patch.tracking_number,
                                carrier: 'FEDEX',
                            });
                        }
                    }
                } catch (errSave) {
                    console.error('[FEDEX/SHIP] Falha ao salvar tracking/docs na Cotacao', {
                        cotacaoId,
                        err: errSave?.message,
                    });
                }
            }

            // ===== ESTIMATIVA DE IMPOSTOS =====
            // Saiu daqui. Ficava logo apos o ship e segurava a resposta do
            // despacho enquanto estimava. Hoje roda em POST /cotacoes/:id/docs
            // (CotacaoController.attachDocs), que e o momento em que a
            // documentacao sai e vale para FedEx e UPS igual.

            return res.json({ ok: true, raw: data, avisos });
        } catch (err) {
            return res.status(err.status || 500).json({
                ok: false,
                error: err.message || 'Falha no ship FedEx',
                raw: err.upstream || null,
            });
        }
    },

    track: async (req, res) => {
        try {
            const raw =
                (req.params && req.params.tracking) ||
                (req.query && (req.query.tn || req.query.tracking)) ||
                '';

            const tn = String(raw).trim().replace(/['"`\s]/g, '').toUpperCase();
            if (!tn) return res.status(400).json({ error: 'Tracking vazio.' });

            const data = await tracking.getByNumber(tn, { includeDetailedScans: true });
            return res.json(data);
        } catch (e) {
            const http = e?.http || e?.status || 400;
            const msg =
                e?.details?.errors?.[0]?.message ||
                e?.details?.error_description ||
                e?.message ||
                'Falha ao rastrear';

            console.error('[FEDEX/TRACK][ERR]', msg, e?.details || e);
            return res.status(http).json({ error: msg, details: e?.details });
        }
    },

    pickUp: async (req, res) => {
        try {
            const payload = req.body || {};
            if (!payload || typeof payload !== 'object') {
                return res.status(400).json({ ok: false, error: 'Payload de pickup obrigatório.' });
            }

            // A FedEx exige HH:MM:SS em customerCloseTime e devolve 400
            // (INCORRECT.COMPANYCLOSETIME.FORMAT) com qualquer outra coisa.
            // Normaliza aqui, e não só no front: o payload chega de mais de
            // uma tela, e um <input type="time"> emite "HH:MM" ou "HH:MM:SS"
            // dependendo do step. Melhor consertar onde é obrigatório.
            if (payload.originDetail?.customerCloseTime) {
                payload.originDetail.customerCloseTime =
                    paraHoraFedex(payload.originDetail.customerCloseTime);
            }

            // A FedEx devolve 400 (PICKUP.STREETLINE.MISSING) quando a rua
            // chega vazia, e linha só com ", " (rua e número em branco no
            // cadastro) conta como vazia. Limpa, quebra em linhas de 35 e
            // barra aqui com uma mensagem que o cliente entende.
            const pickupAddress = payload.originDetail?.pickupLocation?.address;
            if (pickupAddress) {
                const linhas = Array.isArray(pickupAddress.streetLines) ? pickupAddress.streetLines : [];
                pickupAddress.streetLines = buildFedexStreetLines(
                    ...linhas.map((ln) => String(ln ?? '').replace(/^[\s,\-]+|[\s,\-]+$/g, ''))
                );
            }
            if (!pickupAddress?.streetLines?.length) {
                return res.status(400).json({
                    ok: false,
                    error: 'Endereço da coleta sem rua. Preencha rua e número antes de agendar.',
                });
            }

            const data = await createPickup(payload, {
                idempotencyKey: req.headers['x-idempotency-key'] || null
            });

            try {
                const cliente = await getClienteAtual(req);
                const origin = payload?.originDetail || {};
                const location = origin?.pickupLocation || {};
                const address = location?.address || {};
                const readyDateTimestamp = String(origin?.readyDateTimestamp || '');
                // colunas ready_time/close_time são VARCHAR(5); o front manda "HH:MM:SS"
                const closeTime = origin?.customerCloseTime
                    ? String(origin.customerCloseTime).slice(0, 5)
                    : null;

                await db.ColetaAgendada.create({
                    cliente_id: cliente.id,
                    carrier: 'FEDEX',
                    pickup_date: readyDateTimestamp ? readyDateTimestamp.slice(0, 10) : null,
                    ready_time: readyDateTimestamp ? readyDateTimestamp.slice(11, 16) : null,
                    close_time: closeTime,
                    rua: Array.isArray(address?.streetLines) ? address.streetLines.join(', ') : null,
                    cidade: address?.city || null,
                    estado: address?.stateOrProvinceCode || null,
                    cep: address?.postalCode || null,
                    pais: address?.countryCode || null,
                    contact_name: location?.contact?.personName || null,
                    phone: location?.contact?.phoneNumber || null,
                    confirmation_number: data?.output?.pickupConfirmationCode || data?.pickupConfirmationCode || null,
                    raw_response: data || null,
                });
            } catch (errSave) {
                console.error('[FEDEX/PICKUP] Falha ao salvar coleta agendada:', {
                    message: errSave?.message,
                    original: errSave?.original?.message,
                    name: errSave?.name,
                });
            }

            return res.json({ ok: true, raw: data });
        } catch (err) {
            // Sem este log a falha de pickup sumia: o front mostrava "falha ao
            // agendar" e o Render nao registrava nada, porque so o catch de
            // dentro (o que salva no banco) logava. Mesmo formato do
            // [UPS/PICKUP ERROR], para os dois aparecerem igual.
            console.error('[FEDEX/PICKUP ERROR]', err?.message, err?.upstream);

            return res.status(err.status || 500).json({
                ok: false,
                error: err.message || 'Falha no pickup FedEx',
                raw: err.upstream || null,
            });
        }
    }
};