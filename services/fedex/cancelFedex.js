const { createHttp } = require('../../utils/https');
const cfg = require('../../config/fedex');
const { getToken } = require('./authFedex');

const http = createHttp(cfg.timeoutMs);

function extractFedexMessage(err) {
    const data = err?.response?.data;
    if (!data) return null;

    return (
        data?.errors?.[0]?.message ||
        data?.output?.alerts?.[0]?.message ||
        data?.error_description ||
        data?.error ||
        null
    );
}

/**
 * Cancel Shipment FedEx.
 *
 * Invalida a etiqueta ja emitida, para o pacote nao poder mais ser
 * despachado. A FedEx so aceita enquanto o pacote NAO entrou na rede dela:
 * depois de coletado/bipado a chamada volta com erro, e nao ha como desfazer.
 *
 * Nao e DELETE: a rota e PUT /ship/v1/shipments/cancel, com o tracking no
 * corpo.
 *
 * A resposta de sucesso traz output.cancelledShipment === true. Vem 200 com
 * cancelledShipment false em alguns casos de recusa, entao nao basta olhar o
 * status HTTP.
 *
 * @param {object} args
 * @param {string} args.trackingNumber  Tracking da etiqueta a invalidar.
 * @param {string} [args.senderCountryCode='BR'] Pais do remetente da etiqueta.
 * @param {string} [args.accountNumber] Conta FedEx; cai na conta padrao.
 * @param {string} [args.deletionControl='DELETE_ALL_PACKAGES'] Em multi-volume,
 *        apaga o envio inteiro — e o que o cancelamento da cotacao quer.
 * @returns {Promise<{ cancelled: boolean, raw: any }>}
 */
async function cancelShipment({
    trackingNumber,
    senderCountryCode = 'BR',
    accountNumber,
    deletionControl = 'DELETE_ALL_PACKAGES',
} = {}) {
    const tracking = String(trackingNumber || '').trim();
    if (!tracking) {
        const e = new Error('FedEx Cancel: trackingNumber ausente');
        e.status = 400;
        throw e;
    }

    try {
        const token = await getToken();

        const body = {
            accountNumber: { value: accountNumber || cfg.accountNumber },
            emailShipment: false,
            senderCountryCode: String(senderCountryCode || 'BR').toUpperCase(),
            deletionControl,
            trackingNumber: tracking,
        };

        const res = await http.put(cfg.shipCancel, body, {
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                'x-customer-transaction-id': `intrex-cancel-${tracking}`,
            },
            timeout: cfg.timeoutMs || 30000,
            validateStatus: s => s < 500,
        });

        if (res.status >= 400) {
            console.error('[FEDEX CANCEL][UPSTREAM]', res.status, res.data);
            const msg = extractFedexMessage({ response: res }) || `FedEx Cancel ${res.status}`;
            const e = new Error(msg);
            e.status = res.status;
            e.upstream = res.data;
            throw e;
        }

        const cancelled = res.data?.output?.cancelledShipment === true;

        if (!cancelled) {
            // 200 sem cancelamento: a FedEx recusou e explicou nos alerts.
            console.error('[FEDEX CANCEL][RECUSADO]', tracking, res.data);
            const msg =
                res.data?.output?.alerts?.[0]?.message ||
                'A FedEx não confirmou o cancelamento da etiqueta.';
            const e = new Error(msg);
            e.status = 409;
            e.upstream = res.data;
            throw e;
        }

        return { cancelled: true, raw: res.data };
    } catch (err) {
        const status = err?.response?.status || err.status || 500;
        const data = err?.response?.data || err.upstream;

        const e = new Error(
            extractFedexMessage(err) ||
            extractFedexMessage({ response: { data } }) ||
            err.message ||
            `FedEx Cancel failed with status ${status}`
        );
        e.status = status;
        e.upstream = data;
        throw e;
    }
}

module.exports = { cancelShipment };
