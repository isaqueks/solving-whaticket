import { EventEmitter } from "events";
import keepRequestingOfflineBatches, {
  OFFLINE_BATCH_SIZE,
  OFFLINE_CHECK_MS,
  OFFLINE_SILENCE_MS
} from "../OfflineCatchUp";

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}));

const makeSock = () => {
  const ws: any = new EventEmitter();
  ws.isOpen = true;
  const sendNode = jest.fn().mockResolvedValue(undefined);
  return { ws, sendNode };
};

const offlineItems = (ws: EventEmitter, n: number) => {
  for (let i = 0; i < n; i += 1) {
    ws.emit("frame", { tag: "message", attrs: { offline: "1" } });
  }
};

describe("keepRequestingOfflineBatches", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("pede o próximo lote a cada 100 itens acumulados, até o fim da fila", () => {
    const sock = makeSock();
    keepRequestingOfflineBatches(sock, "teste");
    sock.ws.emit("CB:ib,,offline_preview", {});

    offlineItems(sock.ws, OFFLINE_BATCH_SIZE - 1);
    expect(sock.sendNode).not.toHaveBeenCalled();

    offlineItems(sock.ws, 1);
    expect(sock.sendNode).toHaveBeenCalledTimes(1);
    expect(sock.sendNode).toHaveBeenCalledWith({
      tag: "ib",
      attrs: {},
      content: [{ tag: "offline_batch", attrs: { count: "100" } }]
    });

    offlineItems(sock.ws, OFFLINE_BATCH_SIZE);
    expect(sock.sendNode).toHaveBeenCalledTimes(2);

    sock.ws.emit("CB:ib,,offline", {});
    offlineItems(sock.ws, OFFLINE_BATCH_SIZE);
    jest.advanceTimersByTime(OFFLINE_SILENCE_MS * 3);
    expect(sock.sendNode).toHaveBeenCalledTimes(2);
  });

  it("não conta o que chega ao vivo nem dados binários", () => {
    const sock = makeSock();
    keepRequestingOfflineBatches(sock, "teste");
    sock.ws.emit("CB:ib,,offline_preview", {});

    for (let i = 0; i < OFFLINE_BATCH_SIZE * 2; i += 1) {
      sock.ws.emit("frame", { tag: "message", attrs: {} });
      sock.ws.emit("frame", new Uint8Array(4));
    }
    expect(sock.sendNode).not.toHaveBeenCalled();
  });

  it("pede de novo quando o servidor fica em silêncio sem avisar o fim", () => {
    const sock = makeSock();
    keepRequestingOfflineBatches(sock, "teste");
    sock.ws.emit("CB:ib,,offline_preview", {});
    offlineItems(sock.ws, 40);

    jest.advanceTimersByTime(OFFLINE_SILENCE_MS - OFFLINE_CHECK_MS);
    expect(sock.sendNode).not.toHaveBeenCalled();

    jest.advanceTimersByTime(OFFLINE_CHECK_MS);
    expect(sock.sendNode).toHaveBeenCalledTimes(1);
  });

  it("não pede enquanto os itens continuam chegando", () => {
    const sock = makeSock();
    keepRequestingOfflineBatches(sock, "teste");
    sock.ws.emit("CB:ib,,offline_preview", {});

    for (let i = 0; i < 20; i += 1) {
      jest.advanceTimersByTime(OFFLINE_SILENCE_MS / 2);
      offlineItems(sock.ws, 1);
    }
    expect(sock.sendNode).not.toHaveBeenCalled();
  });

  it("não faz nada sem fila acumulada e para quando a conexão fecha", () => {
    const quiet = makeSock();
    keepRequestingOfflineBatches(quiet, "teste");
    offlineItems(quiet.ws, OFFLINE_BATCH_SIZE);
    jest.advanceTimersByTime(OFFLINE_SILENCE_MS * 3);
    expect(quiet.sendNode).not.toHaveBeenCalled();

    const closed = makeSock();
    keepRequestingOfflineBatches(closed, "teste");
    closed.ws.emit("CB:ib,,offline_preview", {});
    closed.ws.isOpen = false;
    jest.advanceTimersByTime(OFFLINE_SILENCE_MS * 3);
    expect(closed.sendNode).not.toHaveBeenCalled();
  });

  it("para quando mandam parar", () => {
    const sock = makeSock();
    const stop = keepRequestingOfflineBatches(sock, "teste");
    sock.ws.emit("CB:ib,,offline_preview", {});
    stop();
    offlineItems(sock.ws, OFFLINE_BATCH_SIZE);
    jest.advanceTimersByTime(OFFLINE_SILENCE_MS * 3);
    expect(sock.sendNode).not.toHaveBeenCalled();
  });
});
