import { setSession } from "../services/sessionService.js";
import { env } from "../config/env.js";

/**
 * Fluxo SOLLOmusic: venda de álbuns/EPs por WhatsApp.
 *
 * Entra-se escrevendo "sollo". Enquanto o estado
 * começar por "sollo_" o bot só trata da Sollo; "sair"/"menu" devolvem ao
 * menu normal.
 *
 * A Sollo corre no projecto próprio (https://sollorekords.com), mas o código
 * continua no repositório do DoReMi. Usamos os mesmos endpoints da loja:
 *   - GET  /api/public/sollo/catalog          → álbuns à venda (endpoint novo)
 *   - POST /api/sollomusic/orders/checkout    → encomenda com pagamento online ou voucher
 *   - GET  /api/public/sollo/order            → estado + QR após o pagamento (novo)
 * O webhook do provedor de pagamentos confirma a encomenda e entrega o QR por email.
 */

const SOLLO_URL = (env.solloUrl || "https://sollorekords.com").replace(/\/$/, "");
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SAIR = ["sair", "exit", "cancelar", "cancel", "menu"];
const PAGAR_AGORA = [
  "1", "pagar", "pagar agora", "agora", "online", "pay",
  "cartao", "cartão", "mpesa", "m-pesa", "e-mola", "emola",
];
const USAR_VOUCHER = ["2", "voucher", "usar voucher", "tenho voucher", "sim", "s"];
const CONFIRMAR = ["paguei", "pago", "pagar", "confirmar", "confirmado", "já paguei", "ja paguei"];
// Nestes dois passos "0" não Volta ao menu: o cliente está a escolher como pagar.
const PASSOS_PAGAMENTO = ["sollo_voucher", "sollo_voucher_codigo"];
const ESTADOS_SEM_ZERO = new Set(PASSOS_PAGAMENTO);

const formatMZN = (cents) => `${(Number(cents || 0) / 100).toFixed(2)} MZN`;
const normalizar = (text) => String(text || "").trim().toLowerCase().replace(/\s+/g, " ");
const normalizarVoucher = (text) => String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const pareceVoucher = (text) => {
  const code = normalizarVoucher(text);
  return code.length >= 6 && /[A-Z]/.test(code) && /[0-9]/.test(code);
};

export const isSolloTrigger = (text) =>
  ["sollo", "sollomusic", "sollo music"].includes(normalizar(text));

export const isSolloState = (estado) => String(estado || "").startsWith("sollo_");

async function fetchCatalogo() {
  const res = await fetch(`${SOLLO_URL}/api/public/sollo/catalog`, { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `catálogo ${res.status}`);
  return data.albuns || [];
}

async function criarEncomenda({ albumId, nome, email, phone, voucherCode }) {
  const res = await fetch(`${SOLLO_URL}/api/sollomusic/orders/checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      albumId,
      buyerName: nome,
      buyerEmail: email,
      buyerPhone: phone,
      ...(voucherCode ? { voucherCode } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `checkout ${res.status}`);
  return data;
}

async function consultarEncomenda(reference, phone) {
  const url = `${SOLLO_URL}/api/public/sollo/order?reference=${encodeURIComponent(reference)}&phone=${encodeURIComponent(phone)}`;
  const res = await fetch(url, { cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `encomenda ${res.status}`);
  return data;
}

function nomeDaCompra(client, ctx) {
  return String(ctx.nome || client.nome || "").trim();
}

function emailDaCompra(ctx) {
  return String(ctx.email || "").trim().toLowerCase();
}

function mensagemConfirmacao(dados) {
  const titulo = dados.titulo || "Álbum SOLLOmusic";
  const emailStatus = dados.qrEmailStatus ? `\n\n📧 QR por email: ${dados.qrEmailStatus}.` : "";
  return (
    `✅ *Compra confirmada — SOLLOmusic*\n\n` +
    `Álbum: *${titulo}*\n` +
    `Referência: ${dados.reference || "SOLLO"}\n\n` +
    `O seu QR foi enviado por email. Guarde o link: é com ele que ouve as músicas no telemóvel.\n\n` +
    `🔗 Ouvir agora: ${dados.accessUrl || "link indisponível"}\n` +
    (dados.qrUrl ? `QR: ${dados.qrUrl}\n` : "") +
    emailStatus +
    `\n\nEscreve *sollo* para comprar outro álbum.`
  );
}

async function sair(client, send) {
  await setSession(client.id, "menu", {});
  return send("👋 Saíste da SOLLOmusic. Escreve *menu* para ver as outras opções.");
}

export async function startSollo(client, send) {
  await setSession(client.id, "sollo_menu", {});
  return send(
    "🎵 *SOLLOmusic*\n\n" +
      "1 - Comprar álbum/EP\n" +
      "2 - Comprar outros produtos (em breve)\n\n" +
      'Responde com o número. Escreve *sair* para voltar ao menu.'
  );
}

async function pedirPagamento(client, ctx, send) {
  await setSession(client.id, "sollo_voucher", ctx);
  return send(
    `Email registado: ${ctx.email}\n\n` +
      `Como queres pagar *${ctx.album.titulo}* (${formatMZN(ctx.album.precoCents)})?\n\n` +
      "1 - Pagar agora (M-Pesa, e-Mola ou cartão)\n" +
      "2 - Usar voucher\n\n" +
      "Escolhe *1* ou *2*. Escreve *sair* para cancelar."
  );
}

async function pedirEmail(client, ctx, send) {
  if (!ctx.album) return startSollo(client, send);
  const email = emailDaCompra(ctx);
  // Se o email já veio no contexto (ex.: erro de nome corrigido), não o pede outra vez.
  if (EMAIL_RE.test(email)) return pedirPagamento(client, { ...ctx, email }, send);
  await setSession(client.id, "sollo_email", ctx);
  return send(
    `Escolheste: *${ctx.album.titulo}* — ${formatMZN(ctx.album.precoCents)}.\n\n` +
      "Qual é o teu *email*? É para onde enviamos o código QR depois do pagamento."
  );
}

async function pedirNome(client, ctx, send) {
  const nome = nomeDaCompra(client, ctx);
  // Guardar o nome no contexto é essencial: sem ele o checkout devolve
  // "Indique o seu nome." e o fluxo entra em loop.
  if (nome.length >= 2) return pedirEmail(client, { ...ctx, nome }, send);
  await setSession(client.id, "sollo_nome", ctx);
  return send("Qual é o teu nome para a compra?");
}

async function tratarErroCheckout(client, ctx, voucherCode, err, send) {
  const msg = String(err.message || "Não foi possível iniciar a compra.");

  // Erros de dados do comprador não se resolvem repetindo o código/voucher.
  // Voltamos ao passo certo em vez de ficar preso no mesmo estado.
  if (/nome/i.test(msg)) {
    await setSession(client.id, "sollo_nome", ctx);
    return send("Qual é o teu nome para a compra?");
  }
  if (/email/i.test(msg)) {
    await setSession(client.id, "sollo_email", ctx);
    return send("Indique o seu email para receber o QR:");
  }
  if (/telefone|numero|número/i.test(msg)) {
    await setSession(client.id, "sollo_voucher", ctx);
    return send("😕 Não consegui identificar o teu número de WhatsApp. Escreve *sair* e tenta outra vez.");
  }
  if (/album/i.test(msg)) return startSollo(client, send);

  if (voucherCode) {
    await setSession(client.id, "sollo_voucher_codigo", ctx);
    return send(`😕 ${msg}\n\nTenta outro código ou escreve *1* para pagar agora.`);
  }
  await setSession(client.id, "sollo_voucher", ctx);
  return send(`😕 ${msg}\n\nEscolhe *1* para pagar agora ou *2* para usar voucher.`);
}

async function finalizarCompra(client, ctx, voucherCode, send) {
  const nome = nomeDaCompra(client, ctx);
  const email = emailDaCompra(ctx);
  if (nome.length < 2) return pedirNome(client, ctx, send);
  if (!EMAIL_RE.test(email)) return pedirEmail(client, ctx, send);

  let dados;
  try {
    dados = await criarEncomenda({
      albumId: ctx.album.id,
      nome,
      email,
      phone: client.whatsapp_number,
      voucherCode,
    });
  } catch (err) {
    console.error("[SOLLO] checkout:", err.message);
    return tratarErroCheckout(client, ctx, voucherCode, err, send);
  }

  if (dados.warning) {
    await setSession(client.id, "sollo_menu", {});
    return send(`😕 Não foi possível iniciar o pagamento: ${String(dados.warning).slice(0, 200)}`);
  }

  if (voucherCode || !dados.checkoutUrl) {
    try {
      const estado = await consultarEncomenda(dados.reference, client.whatsapp_number);
      await setSession(client.id, "sollo_menu", {});
      return send(mensagemConfirmacao(estado));
    } catch (err) {
      console.error("[SOLLO] estado voucher:", err.message);
      await setSession(client.id, "sollo_menu", {});
      return send(
        `✅ Voucher aceite para *${ctx.album.titulo}*.\n` +
          `Referência: ${dados.reference}.\n\n` +
          `O QR foi enviado para ${ctx.email}. Se não receberes, escreve *sollo* e tentamos outra vez.`
      );
    }
  }

  await setSession(client.id, "sollo_aguardar", {
    ...ctx,
    reference: dados.reference,
    checkoutUrl: dados.checkoutUrl,
  });
  return send(
    `💳 *Pagamento — ${ctx.album.titulo}* (${formatMZN(ctx.album.precoCents)})\n\n` +
      `Paga aqui (M-Pesa, e-Mola ou cartão):\n${dados.checkoutUrl}\n\n` +
      "Depois de pagares, escreve *paguei* e eu envio-te o QR e o link para ouvir."
  );
}

export async function handleSolloState(estado, client, ctx, text, send) {
  const lower = normalizar(text);

  // "0" volta ao menu nos estados normais. Nos passos de pagamento as opções
  // são 1 (pagar agora) e 2 (voucher), então "0" não deve encerrar a compra.
  if (SAIR.includes(lower) || (lower === "0" && !ESTADOS_SEM_ZERO.has(estado))) {
    return sair(client, send);
  }

  switch (estado) {
    case "sollo_menu": {
      if (lower === "1") {
        let albuns;
        try {
          albuns = await fetchCatalogo();
        } catch (err) {
          console.error("[SOLLO] catálogo:", err.message);
          return send("😕 Não consegui carregar os álbuns agora. Tenta mais tarde ou escreve *sair*.");
        }
        if (!albuns.length) {
          return send("🎵 De momento não há álbuns à venda. Escreve *sair* para voltar ao menu.");
        }
        await setSession(client.id, "sollo_album", { albuns });
        const linhas = albuns.map(
          (a, i) =>
            `*${i + 1}.* ${a.titulo}${a.artista ? ` — ${a.artista}` : ""} · ${formatMZN(a.precoCents)}`
        );
        return send(
          `💿 *Álbuns/EPs à venda*\n\n${linhas.join("\n")}\n\n` +
            "Escolhe o número do álbum ou escreve *sair*."
        );
      }
      if (lower === "2") {
        return send(
          "🛍️ *Outros produtos* — ainda não há nada disponível para venda.\n\n" +
            "Escreve *1* para ver os álbuns ou *sair* para voltar ao menu."
        );
      }
      return send("Escolhe *1* (álbuns/EPs), *2* (outros produtos) ou *sair*.");
    }

    case "sollo_album": {
      const albuns = ctx.albuns || [];
      const n = parseInt(lower, 10);
      const album = Number.isInteger(n) ? albuns[n - 1] : null;
      if (!album) {
        return send(`Escolhe um número entre 1 e ${albuns.length}, ou escreve *sair*.`);
      }
      return pedirNome(client, { album }, send);
    }

    case "sollo_nome": {
      let nome = String(text || "").trim();
      if (nome.toLowerCase() === "ok" && client.nome) nome = client.nome;
      if (nome.length < 2) return send("Escreve o teu nome (mínimo 2 letras).");
      return pedirEmail(client, { ...ctx, nome }, send);
    }

    case "sollo_email": {
      const email = String(text || "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) {
        return send("Esse email não parece válido. Escreve o email completo (ex.: nome@email.com).");
      }
      return pedirPagamento(client, { ...ctx, email }, send);
    }

    case "sollo_voucher": {
      if (PAGAR_AGORA.includes(lower)) return finalizarCompra(client, ctx, null, send);
      if (USAR_VOUCHER.includes(lower)) {
        await setSession(client.id, "sollo_voucher_codigo", ctx);
        return send("Escreve o código do voucher (ex.: SOLLO-AB12CD34).");
      }
      // Compatibilidade: se alguém escrever o código directamente, aceita-se.
      if (pareceVoucher(text)) return finalizarCompra(client, ctx, normalizarVoucher(text), send);
      return send("Escolhe *1* para pagar agora ou *2* para usar voucher.");
    }

    case "sollo_voucher_codigo": {
      if (PAGAR_AGORA.includes(lower)) return finalizarCompra(client, ctx, null, send);
      const code = normalizarVoucher(text);
      if (code.length < 4) {
        return send("Escreve o código do voucher ou escolhe *1* para pagar agora.");
      }
      return finalizarCompra(client, ctx, code, send);
    }

    case "sollo_aguardar": {
      if (lower === "link" || lower === "url") {
        return send(`💳 Link de pagamento: ${ctx.checkoutUrl || "indisponível"}`);
      }
      if (!CONFIRMAR.includes(lower)) {
        return send("Escreve *paguei* depois de concluir o pagamento, *link* para reenviar o link, ou *sair*.");
      }
      if (!ctx.reference) return startSollo(client, send);

      let estado;
      try {
        estado = await consultarEncomenda(ctx.reference, client.whatsapp_number);
      } catch (err) {
        console.error("[SOLLO] estado:", err.message);
        return send("😕 Não consegui verificar o pagamento agora. Tenta escrever *paguei* daqui a pouco.");
      }

      if (estado.paid) {
        await setSession(client.id, "sollo_menu", {});
        return send(mensagemConfirmacao(estado));
      }
      if (["FAILED", "CANCELLED", "REFUNDED"].includes(String(estado.status).toUpperCase())) {
        await setSession(client.id, "sollo_menu", {});
        return send(
          `❌ A encomenda ${estado.reference || ""} foi cancelada ou falhou. Escreve *sollo* para tentar outra vez.`
        );
      }
      return send("⏳ Ainda não recebi a confirmação do pagamento. Conclui no link e escreve *paguei* outra vez.");
    }

    default:
      return startSollo(client, send);
  }
}
