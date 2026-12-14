// Autenticação das rotas públicas de cotação.
//
// Há dois tipos de chave aqui, e a diferença importa:
//
//   chave do CLIENTE (Cliente.publicApiKey) .. identifica de quem é o checkout.
//        Com ela dá para aplicar a configuração da conta — inclusive o cálculo
//        de imposto que o cliente ligou no painel.
//
//   chave GLOBAL (PUBLIC_QUOTE_API_KEYS) ..... usada pelo simulador da landing
//        e por integrações antigas. Não diz de quem é a chamada, então nenhuma
//        configuração por conta pode ser aplicada.
//
// A chave do cliente é tentada primeiro; a global continua valendo para não
// derrubar quem já integrou. Quem entra pela global segue sem `req.clienteId`,
// e isso é proposital: melhor não calcular do que calcular pela conta errada.

const db = require('../models');

const VALID_KEYS = new Set(
    (process.env.PUBLIC_QUOTE_API_KEYS || '')
        .split(',')
        .map(k => k.trim())
        .filter(Boolean)
);

async function apiKeyAuth(req, res, next) {
    const key = (req.headers['x-api-key'] || req.query.api_key || '').trim();
    if (!key) {
        return res.status(401).json({ ok: false, error: 'API key inválida ou ausente' });
    }

    try {
        const cliente = await db.Cliente.findOne({
            where: { publicApiKey: key },
            attributes: ['id', 'status', 'razaoSocial'],
        });

        if (cliente) {
            if (cliente.status !== 'ativo') {
                return res.status(403).json({ ok: false, error: 'Cliente inativo' });
            }
            req.clienteId = cliente.id;
            req.clientePublico = { id: cliente.id, razaoSocial: cliente.razaoSocial };
            return next();
        }
    } catch (e) {
        // Banco fora não pode derrubar quem usa a chave global: segue para a
        // verificação local abaixo.
        console.error('[apiKeyAuth] falha ao checar chave de cliente:', e.message);
    }

    if (!VALID_KEYS.has(key)) {
        return res.status(401).json({ ok: false, error: 'API key inválida ou ausente' });
    }
    return next();
}

module.exports = { apiKeyAuth };
