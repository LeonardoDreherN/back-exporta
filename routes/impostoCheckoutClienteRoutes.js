const express = require('express');
const router = express.Router();
const ctrl = require('../controller/ImpostoCheckoutClienteController');

// Tudo aqui é da própria conta: o cliente vem do token, nunca da URL.
router.get('/meu', ctrl.meuConfig);
router.put('/meu', ctrl.salvarMeuConfig);

// Prévia é leitura: calcula pelo mesmo caminho do checkout e não grava nada.
router.post('/meu/previa', ctrl.previaDoCheckout);

module.exports = router;
