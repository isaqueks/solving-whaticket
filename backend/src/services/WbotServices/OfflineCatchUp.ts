import { logger } from "../../utils/logger";

// Ao conectar, o WhatsApp entrega o que ficou acumulado em lotes: manda um lote
// a cada pedido `offline_batch` e segura todo o resto, inclusive o que chega ao
// vivo, até pedirem o próximo. O Baileys (até a 7.0.0) pede um lote só, então
// com mais de 100 itens acumulados a sessão fica "conectada" mas parada até a
// próxima reconexão (WhiskeySockets/Baileys#2954, correção proposta em #2926).
//
// Aqui o próximo lote é pedido:
// - a cada 100 itens acumulados recebidos (caminho normal, sem espera);
// - quando o servidor fica em silêncio por OFFLINE_SILENCE_MS sem ter avisado
//   o fim (rede de segurança, caso a contagem não feche).
//
// O silêncio é medido pela chegada dos itens na rede, não pelo processamento:
// enquanto um lote ainda está chegando nada é pedido, por isso o pedido extra
// não empilha lotes na memória.
export const OFFLINE_BATCH_SIZE = 100;
export const OFFLINE_SILENCE_MS = 30000;
export const OFFLINE_CHECK_MS = 5000;

type Node = { attrs?: Record<string, string> };

type CatchUpSocket = {
  ws: {
    isOpen?: boolean;
    on: (event: string, listener: (...args: any[]) => void) => unknown;
  };
  sendNode: (node: any) => Promise<unknown>;
};

const keepRequestingOfflineBatches = (
  sock: CatchUpSocket,
  name: string
): (() => void) => {
  let started = false;
  let done = false;
  let inBatch = 0;
  let total = 0;
  let lastActivity = 0;
  let timer: NodeJS.Timeout | undefined;

  const stop = () => {
    done = true;
    if (timer) clearInterval(timer);
    timer = undefined;
  };

  const request = (reason: string) => {
    inBatch = 0;
    lastActivity = Date.now();
    logger.info(
      `Session ${name}: pedindo mais um lote da fila do WhatsApp (${reason}; ${total} itens até agora)`
    );
    sock
      .sendNode({
        tag: "ib",
        attrs: {},
        content: [
          { tag: "offline_batch", attrs: { count: `${OFFLINE_BATCH_SIZE}` } }
        ]
      })
      .catch(err =>
        logger.warn(`Session ${name}: falha ao pedir lote da fila. Err: ${err}`)
      );
  };

  // o primeiro lote quem pede é o próprio Baileys, ao receber o offline_preview
  sock.ws.on("CB:ib,,offline_preview", () => {
    if (done || started) return;
    started = true;
    lastActivity = Date.now();
    timer = setInterval(() => {
      if (done) return;
      if (sock.ws.isOpen === false) {
        stop();
        return;
      }
      if (Date.now() - lastActivity >= OFFLINE_SILENCE_MS) {
        request("servidor em silêncio");
      }
    }, OFFLINE_CHECK_MS);
    timer.unref?.();
  });

  sock.ws.on("frame", (frame: Node | Uint8Array) => {
    if (!started || done) return;
    if (frame instanceof Uint8Array || frame?.attrs?.offline === undefined) {
      return;
    }
    inBatch += 1;
    total += 1;
    lastActivity = Date.now();
    if (inBatch >= OFFLINE_BATCH_SIZE) {
      request("lote completo");
    }
  });

  // o WhatsApp avisa que a fila acabou: daqui em diante é tudo ao vivo
  sock.ws.on("CB:ib,,offline", () => {
    if (started && !done) {
      logger.info(
        `Session ${name}: fila do WhatsApp recebida inteira (${total} itens)`
      );
    }
    stop();
  });

  return stop;
};

export default keepRequestingOfflineBatches;
