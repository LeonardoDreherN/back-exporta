const { createHttp } = require('../../utils/https');
const { getToken } = require('./oauth');
const cfg = require('../../config/ups');

const http = createHttp(cfg.timeoutMs);

function extractUpsMessage(err) {
    const data = err?.response?.data;
    if (!data) return null;

    return (
        data?.response?.errors?.[0]?.message ||
        data?.response?.errors?.[0]?.code ||
        data?.Fault?.detail?.Errors?.ErrorDetail?.PrimaryErrorCode?.Description ||
        data?.error_description ||
        data?.error ||
        null
    );
}

/**
 * Void Shipment UPS — equivalente ao Cancel Shipment da FedEx.
 *
 * Invalida a etiqueta ja emitida. A UPS so aceita enquanto o pacote nao
 * entrou na rede dela (e no mesmo dia da emissao, na pratica); depois disso
 * volta erro.
 *
 * Rota: DELETE /api/shipments/v2407/void/cancel/{shipmentIdentificationNumber}
 * — o identificador do envio, para o nosso caso, e o tracking da etiqueta
 * (1Z...). Sem passar `trackingnumber` na query, a UPS cancela o envio
 * inteiro, que e o que o cancelamento da cotacao quer, inclusive em
 * multi-volume.
 *
 * Sucesso: SummaryResult/ResponseStatus com Code '1'. A UPS tambem devolve 200
 * em recusa, entao nao basta olhar o status HTTP.
 *
 * @param {string} trackingNumber
 * @returns {Promise<{ cancelled: boolean, raw: any }>}
 */
async function voidShipment(trackingNumber) {
    const tracking = String(trackingNumber || '').trim();
    if (!tracking) {
        const e = new Error('UPS Void: trackingNumber ausente');
        e.status = 400;
        throw e;
    }

    try {
        const token = await getToken();

        const res = await http.delete(`${cfg.shipVoid}/${encodeURIComponent(tracking)}`, {
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                transId: `intrex-void-${tracking}`,
                transactionSrc: 'back-exporta',
            },
            timeout: cfg.timeoutMs || 30000,
            validateStatus: s => s < 500,
        });

        if (res.status >= 400) {
            console.error('[UPS VOID][UPSTREAM]', res.status, res.data);
            const msg = extractUpsMessage({ response: res }) || `UPS Void ${res.status}`;
            const e = new Error(msg);
            e.status = res.status;
            e.upstream = res.data;
            throw e;
        }

        const r = res.data?.VoidShipmentResponse || {};
        const code =
            r?.SummaryResult?.Status?.Code ||
            r?.Response?.ResponseStatus?.Code ||
            null;
        const cancelled = String(code) === '1';

        if (!cancelled) {
            console.error('[UPS VOID][RECUSADO]', tracking, res.data);
            const e = new Error(
                r?.SummaryResult?.Status?.Description ||
                extractUpsMessage({ response: res }) ||
                'A UPS não confirmou o cancelamento da etiqueta.'
            );
            e.status = 409;
            e.upstream = res.data;
            throw e;
        }

        return { cancelled: true, raw: res.data };
    } catch (err) {
        const status = err?.response?.status || err.status || 500;
        const data = err?.response?.data || err.upstream;

        const e = new Error(
            extractUpsMessage(err) ||
            extractUpsMessage({ response: { data } }) ||
            err.message ||
            `UPS Void failed with status ${status}`
        );
        e.status = status;
        e.upstream = data;
        throw e;
    }
}

module.exports = { voidShipment };
