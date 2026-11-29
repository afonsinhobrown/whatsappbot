import { setSession } from "../services/sessionService.js";
import { env } from "../config/env.js";

/**
 * Fluxo SOLLOmusic: venda de álbuns/EPs por WhatsApp.
 *
 * Entra-se escrevendo "solo" (aceita também "sollo"). Enquanto o estado
 * começar por "sollo_" o bot só trata da Sollo; "sair"/"menu" devolvem ao
 * menu normal.
 *
 * A Sollo corre no projecto próprio (https://sollorekords.com), mas o código
 * continua no repositório do DoReMi. Usamos os mesmos endpoints da loja:
 *   - GET  /api/public/sollo/catalog          → álbuns à venda (endpoint novo)
 *   - POST /api/sollomusic/orders/checkout    → encomenda com voucher ou PaySuite
 *   - GET  /api/public/sollo/order            → estado + QR após o pagamento (novo)
 * O webhook PaySuite da Sollo confirma a encomenda e entrega o QR por email.
 */

const SOLLO_URL = (env.solloUrl || "https://sollorekords.com").replace(/\/$/, "");
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SAIR = ["sair", "exit", "cancelar", "cancel", "menu"];
const SEM_VOUCHER = ["0", "nao", "não", "sem", "pular", "paysuite", "pay", "cartao", "cartão"];
const CONFIRMAR = ["paguei", "pago", "pagar", "confirmar", "confirmado", "já paguei", "ja paguei"];

const formatMZN = (cents) => `${(Number(cents || 0) / 100).toFixed(2)} MZN`;
const normalizar = (text) => String(text || "").trim().toLowerCase().replace(/\s+/g, " ");

export const isSolloTrigger = (text) =>
  ["solo", "sollo", "sollomusic", "sollo music"].includes(normalizar(text));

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
    `\n\nEscreve *solo* para comprar outro álbum.`
  );
}

async function sair(client, send) {
  await setSession(client.id, "menu", {});
  return send("👋 Saíste da SOLLOmusic. Escreve *menu* para ver as outras opções.");
}

async function pedirEmail(client, ctx, send) {
  if (!ctx.album) return startSollo(client, send);
  await setSession(client.id, "sollo_email", ctx);
  return send(
    `Escolheste: *${ctx.album.titulo}* — ${formatMZN(ctx.album.precoCents)}.\n\n` +
      `Qual é o teu *email*? É para onde enviamos o código QR depois do pagamento.`
  );
}

async function pedirNome(client, ctx, send) {
  if (String(client.nome || "").trim().length >= 2) return pedirEmail(client, ctx, send);
  await setSession(client.id, "sollo_nome", ctx);
  return send("Qual é o teu nome para a compra?");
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

export async function handleSolloState(estado, client, ctx, text, send) {
  const lower = normalizar(text);

  // "0" não é saída em sollo_voucher: ali significa "sem voucher, pagar no
  // PaySuite". Nos outros estados funciona como voltar ao menu.
  if (SAIR.includes(lower) || (lower === "0" && estado !== "sollo_voucher")) {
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
      await setSession(client.id, "sollo_voucher", { ...ctx, email });
      return send(
        `Email registado: ${email}\n\n` +
          "Tens um voucher de saldo SOLLOmusic?\n" +
          "Escreve o *código do voucher* para pagar sem PaySuite, ou *0* para pagar no PaySuite."
      );
    }

    case "sollo_voucher": {
      if (lower === "sim" || lower === "s" || lower === "voucher") {
        return send("Escreve o código do voucher (ex.: SOLLO-AB12CD34) ou *0* para pagar no PaySuite.");
      }
      const voucherCode = SEM_VOUCHER.includes(lower)
        ? null
        : String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

      let dados;
      try {
        dados = await criarEncomenda({
          albumId: ctx.album.id,
          nome: ctx.nome,
          email: ctx.email,
          phone: client.whatsapp_number,
          voucherCode,
        });
      } catch (err) {
        console.error("[SOLLO] checkout:", err.message);
        await setSession(client.id, "sollo_voucher", ctx);
        return send(
          `😕 ${err.message}\n\nTenta outro código ou escreve *0* para pagar no PaySuite.`
        );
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
            `✅ Pagamento com voucher confirmado para *${ctx.album.titulo}*.\n` +
              `Referência: ${dados.reference}.\n\n` +
              `O QR foi enviado para ${ctx.email}. Se não receberes, escreve *solo* e tentamos outra vez.`
          );
        }
      }

      await setSession(client.id, "sollo_aguardar", {
        ...ctx,
        reference: dados.reference,
        checkoutUrl: dados.checkoutUrl,
      });
      return send(
        `💳 *Pagamento — ${ctx.album.titulo}* (${formatMZN(dados.amountMZN * 100)})\n\n` +
          `Paga aqui (M-Pesa, e-Mola ou cartão):\n${dados.checkoutUrl}\n\n` +
          'Depois de pagares, escreve *paguei* e eu envio-te o QR e o link para ouvir.'
      );
    }

    case "sollo_aguardar": {
      if (lower === "link" || lower === "url") {
        return send(`💳 Link de pagamento: ${ctx.checkoutUrl || "indisponível"}`);
      }
      if (!CONFIRMAR.includes(lower)) {
        return send('Escreve *paguei* depois de concluir o pagamento, *link* para reenviar o link, ou *sair*.');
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
          `❌ A encomenda ${estado.reference || ""} foi cancelada ou falhou. Escreve *solo* para tentar outra vez.`
        );
      }
      return send("⏳ Ainda não recebi a confirmação do pagamento. Conclui no link e escreve *paguei* outra vez.");
    }

    default:
      return startSollo(client, send);
  }
}
