import { Op } from "sequelize";
import { getIO } from "../../libs/socket";
import Message from "../../models/Message";
import { logger } from "../../utils/logger";

// Espera antes de cada busca da mensagem (ms). O aviso de status pode chegar
// antes de o eco da mensagem enviada ser gravado: em vez de desistir na
// primeira busca, tenta de novo por alguns segundos (chamado #106, D2).
export const ACK_WAITS_MS = [2000, 2000, 3000, 3000, 5000];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Maior status pendente por mensagem: um aviso igual ou menor que chega
// enquanto outro espera não abre uma segunda espera.
const ackMap = new Map<string, number>();

/**
 * Grava o status (ack) que o WhatsApp avisou para uma mensagem.
 *
 * O status só sobe (chamado #106, D1): o WhatsApp manda avisos fora de ordem
 * (o "recebida pelo servidor" que o celular devolve pode chegar minutos depois
 * do "entregue"), então o UPDATE é condicional a `ack < novo` e um aviso menor
 * nunca rebaixa o que já está gravado. O evento `update` só sai quando o
 * status realmente mudou.
 */
const UpdateMessageAckService = async (
  id: string | null | undefined,
  ack: number | null | undefined,
  waits: number[] = ACK_WAITS_MS
): Promise<void> => {
  if (!id || !ack || ackMap.get(id) >= ack) {
    return;
  }
  ackMap.set(id, ack);

  try {
    for (const wait of waits) {
      await sleep(wait);

      const message = await Message.findByPk(id);
      if (!message) continue;

      // outro aviso maior pode ter chegado durante a espera
      const value = Math.max(ackMap.get(id) || 0, ack);
      const [changed] = await Message.update(
        { ack: value },
        { where: { id, ack: { [Op.lt]: value } } }
      );

      if (changed) {
        await message.reload();
        getIO()
          .to(message.ticketId.toString())
          .emit(`company-${message.companyId}-appMessage`, {
            action: "update",
            message
          });
      }
      return;
    }
  } catch (err) {
    logger.error(`Error handling message ack. Err: ${err}`);
  } finally {
    ackMap.delete(id);
  }
};

export default UpdateMessageAckService;
