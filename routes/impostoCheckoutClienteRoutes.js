const express = require('express');
const router = express.Router();
const ctrl = require('../controller/ImpostoCheckoutClienteController');

// Tudo aqui é da própria conta: o cliente vem do token, nunca da URL.
router.get('/meu', ctrl.meuConfig);
router.put('/meu', ctrl.salvarMeuConfig);

// Prévia é leitura: calcula pelo mesmo caminho do checkout e não grava nada.
router.post('/meu/previa', ctrl.previaDoCheckout);

// Valor de custo por SKU: a base que vai declarada na invoice.
router.get('/meu/skus', ctrl.listarMeusSkus);
router.put('/meu/skus', ctrl.salvarMeuSku);
router.post('/meu/skus/importar', ctrl.importarMeusSkus);
router.delete('/meu/skus/:id', ctrl.removerMeuSku);

module.exports = router;
