const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const CLIENT_SECRET = () => process.env.NUVEMSHOP_CLIENT_SECRET || '';

// ===== Webhooks: assinatura HMAC =====
// A Nuvemshop assina todo webhook com HMAC-SHA256 (chave = client secret do app,
// mensagem = corpo bruto) e manda o hex em x-linkedstore-hmac-sha256. O corpo
// bruto é guardado em req.rawBody pelo express.json (ver server.js).
function verificarHmacNuvemshop(req, res, next) {
    const secret = CLIENT_SECRET();
    const recebido = String(req.get('x-linkedstore-hmac-sha256') || '').trim();
    const raw = req.rawBody;

    if (!secret || !recebido || !raw) {
        console.warn('[NS HMAC] webhook sem assinatura ou sem corpo bruto', req.originalUrl);
        return res.status(401).send('assinatura ausente');
    }

    const esperado = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const a = Buffer.from(esperado, 'utf8');
    const b = Buffer.from(recebido.toLowerCase(), 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        console.warn('[NS HMAC] assinatura inválida', req.originalUrl);
        return res.status(401).send('assinatura inválida');
    }
    return next();
}

// ===== Painel embutido: token de sessão do Nexo =====
// O front embutido no admin pega um JWT com getSessionToken (assinado com o
// client secret do app) e manda em x-nexo-token. A documentação da Nuvemshop
// não fixa o nome do campo da loja, então aceitamos os formatos conhecidos.
function storeIdDoPayload(p) {
    if (!p || typeof p !== 'object') return '';
    const v = p.storeId ?? p.store_id ?? p.store?.id ?? p.user_id ?? p.sub;
    return v == null ? '' : String(v);
}

function verificarSessaoNexo(req, res, next) {
    const token = String(req.get('x-nexo-token') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return res.status(401).json({ erro: 'Sessão da Nuvemshop ausente' });

    let payload;
    try {
        payload = jwt.verify(token, CLIENT_SECRET(), { algorithms: ['HS256', 'HS384', 'HS512'] });
    } catch (e) {
        return res.status(401).json({ erro: 'Sessão da Nuvemshop inválida' });
    }

    const storeDoToken = storeIdDoPayload(payload);
    if (!storeDoToken) {
        // registra só os nomes dos campos, nunca os valores
        console.warn('[NS NEXO] token sem campo de loja reconhecido; campos:', Object.keys(payload || {}));
        return res.status(401).json({ erro: 'Sessão da Nuvemshop sem loja' });
    }

    const pedido = String(req.query.store_id || req.body?.store_id || '').trim();
    if (pedido && pedido !== storeDoToken) {
        return res.status(403).json({ erro: 'Loja não corresponde à sessão' });
    }

    // os controllers leem store_id da query/body: força o valor do token
    req.query.store_id = storeDoToken;
    if (req.body && typeof req.body === 'object') req.body.store_id = storeDoToken;
    req.nuvemshopStoreId = storeDoToken;
    return next();
}

module.exports = { verificarHmacNuvemshop, verificarSessaoNexo, storeIdDoPayload };
