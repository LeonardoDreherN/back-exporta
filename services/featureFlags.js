// services/featureFlags.js
// Controle de liberação da feature de imposto do destino.
//
// SÃO DUAS COISAS, E DESDE 2026-12-14 ELAS SÃO SEPARADAS:
//
//   ESTIMAR .... calcular o imposto do destino e mostrar na cotação.
//                Vale para TODA conta. Não custa nada ao cliente e é o que
//                responde "quanto vou pagar de imposto", que é a pergunta que
//                ele faz antes de despachar.
//
//   COBRAR ..... somar esse imposto ao boleto. Só para conta com COBRANÇA
//                ANTECIPADA ligada no admin (`carteiraHabilitada`).
//
// Antes as duas andavam juntas, atrás da mesma allowlist: conta sem cobrança
// antecipada não via imposto nenhum na cotação, nem estimado. O gate que
// sobrou é só o da cobrança.

/**
 * A ESTIMATIVA roda para todo mundo.
 *
 * Existe como função, e não como `true` espalhado pelo código, por dois
 * motivos: o nome diz nos call sites que ali se decide ESTIMAR e não COBRAR
 * (a confusão entre as duas é o bug caro deste módulo), e desligar tudo de
 * uma vez, sem deploy, continua possível por env.
 *
 * IMPOSTOS_ESTIMATIVA=off desliga a estimativa em todas as contas. Serve para
 * uma madrugada de saldo zerado na conta de IA, não para rotina.
 */
function impostosEstimativaHabilitada() {
    return String(process.env.IMPOSTOS_ESTIMATIVA || '').trim().toLowerCase() !== 'off';
}

/**
 * Conta com COBRANÇA ANTECIPADA ligada no admin. É o único gate que sobrou, e
 * é ele que decide se o imposto estimado entra no boleto.
 *
 * A allowlist IMPOSTOS_BETA_EMAILS saiu: ela liberava a cobrança por e-mail,
 * e cobrança se libera no admin, conta a conta, não por variável de ambiente.
 * @param {{ carteiraHabilitada?: boolean } | null | undefined} cliente
 */
function cobrancaAntecipadaHabilitada(cliente) {
    return cliente?.carteiraHabilitada === true;
}

/**
 * Modo de operação da feature: 'shadow' (só calcula e registra) ou 'enforce'
 * (o imposto entra no valor cobrado).
 *
 * O padrão passou a ser 'enforce' em 2026-11-23: todo boleto sai com o imposto
 * estimado dentro do valor. O 'shadow' foi o modo de conferência enquanto a
 * estimativa por IA era nova (desde 2026-10-19) — a estimativa aparecia na
 * tela mas ficava fora do campo que a cobrança usa, então o boleto saía só com
 * frete + desembaraço.
 *
 * SEM cobrança antecipada o modo é SEMPRE 'shadow': desde 2026-12-14 a
 * estimativa roda para toda conta, e o padrão antigo ('enforce' por env, para
 * qualquer um) passaria a somar imposto no boleto de quem nunca combinou isso
 * — o oposto do que a abertura da estimativa quer dizer.
 *
 * Com cobrança antecipada ligada no admin, 'enforce'. Para conferir sem cobrar,
 * sem novo deploy: IMPOSTOS_MODO=shadow, que vale para todas.
 * @param {{ carteiraHabilitada?: boolean } | null | undefined} [cliente]
 * @returns {'shadow' | 'enforce'}
 */
function impostosModo(cliente) {
    if (!cobrancaAntecipadaHabilitada(cliente)) return 'shadow';

    const m = String(process.env.IMPOSTOS_MODO || 'enforce').trim().toLowerCase();
    return m === 'shadow' ? 'shadow' : 'enforce';
}

/**
 * Margem de segurança (%) aplicada sobre o imposto estimado, quando não há
 * nível de confiança para consultar. Usada como piso/fallback.
 */
function impostosMargemPct() {
    const v = Number(process.env.IMPOSTOS_MARGEM_PCT);
    return Number.isFinite(v) && v >= 0 ? v : 17.5;
}

function pctEnv(nome, padrao) {
    const v = Number(process.env[nome]);
    return Number.isFinite(v) && v >= 0 ? v : padrao;
}

/**
 * Margem por nível de confiança que a IA declara na própria estimativa.
 *
 * Os 17,5% fixos vieram de quando a fonte era o EDT da FedEx, que não dizia
 * nada sobre a própria qualidade — então a margem tinha que cobrir o pior caso
 * sempre. A IA devolve "alta" / "media" / "baixa", e cobrar a mesma folga nos
 * três é caro para o cliente quando ela achou a alíquota do NCM em fonte
 * oficial, e pouco quando ela estimou por analogia.
 *
 * ATENÇÃO: estes números ainda não foram medidos contra imposto realmente
 * cobrado — são ponto de partida. Quando houver histórico de estimado x real,
 * ajuste por dado, não por opinião.
 *
 * @param {'alta'|'media'|'baixa'|null|undefined} confianca
 */
function impostosMargemPorConfianca(confianca) {
    const nivel = String(confianca || '').trim().toLowerCase();

    if (nivel === 'alta') return pctEnv('IMPOSTOS_MARGEM_ALTA_PCT', 8);
    if (nivel === 'media') return pctEnv('IMPOSTOS_MARGEM_MEDIA_PCT', 15);
    if (nivel === 'baixa') return pctEnv('IMPOSTOS_MARGEM_BAIXA_PCT', 25);

    // Sem nível declarado a resposta veio fora do formato, o que já é sinal
    // ruim. Cai no valor antigo, que é conservador, em vez de assumir "alta".
    return impostosMargemPct();
}

/** Colchão de câmbio (%) somado na conversão para BRL. */
function impostosColchaoCambioPct() {
    const v = Number(process.env.IMPOSTOS_COLCHAO_CAMBIO_PCT);
    return Number.isFinite(v) && v >= 0 ? v : 2;
}

module.exports = {
    impostosEstimativaHabilitada,
    cobrancaAntecipadaHabilitada,
    impostosModo,
    impostosMargemPct,
    impostosMargemPorConfianca,
    impostosColchaoCambioPct,
};
