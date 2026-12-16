const base = process.env.UPS_ENV === 'PROD'
    ? process.env.UPS_BASE_URL_PROD || "https://onlinetools.ups.com"
    : process.env.UPS_BASE_URL_CIE || "https://wwwcie.ups.com";

module.exports = {
    base,
    oauth: `${base}/security/v1/oauth/token`,
    rate: `${base}/api/rating/v2407/Rate`,
    // Shop devolve todos os servicos disponiveis na rota, em vez de cotar um
    // Service.Code fixo — usado pela cotacao publica de checkout.
    shop: `${base}/api/rating/v2407/Shop`,
    ship: `${base}/api/shipments/v2407/ship`,
    // Void (cancelamento de etiqueta): DELETE, com o tracking na URL.
    shipVoid: `${base}/api/shipments/v2407/void/cancel`,
    track: `${base}/api/track/v1/details`,
    pickupCreate: `${base}/api/pickupcreation/v2407/pickup`,
    worldeaseCloseout: `${base}/api/ship/v1/master-shipment/closeout`,
    worldeaseMaster: `${base}/api/ship/v1/master-shipment`,
    account: process.env.UPS_ACCOUNT_NUMBER,
    clientId: process.env.UPS_CLIENT_ID,
    clientSecret: process.env.UPS_CLIENT_SECRET,
    timeoutMs: 15000,
};