// Chamado #106: o status (ack) de uma mensagem enviada só sobe e o aviso que
// chega antes do eco não se perde. Roda contra um banco de verdade e por isso
// só roda quando pedido: TEST_DB_WRITE=1, NODE_ENV=test (o jest só põe "test"
// se NODE_ENV estiver vazio; com outro valor o bootstrap lê o .env, que
// aponta para produção) e DB_HOST local. Fora disso é pulado. Cria um contato
// e um ticket de ensaio e apaga os dois no fim (as mensagens vão junto).
//   TEST_DB_WRITE=1 NODE_ENV=test DB_DIALECT=postgres DB_HOST=127.0.0.1 \
//   DB_PORT=5433 DB_USER=whaticket DB_PASS=whaticket DB_NAME=whaticket \
//   npx jest --coverage=false src/services/MessageServices/__tests__/UpdateMessageAckService.spec.ts
const mockEmit = jest.fn();
jest.mock("../../../libs/socket", () => {
  const io: any = {
    to: () => io,
    emit: (...args: any[]) => mockEmit(...args)
  };
  return { getIO: () => io };
});

import sequelize from "../../../database";
import Contact from "../../../models/Contact";
import Message from "../../../models/Message";
import Ticket from "../../../models/Ticket";
import CreateMessageService from "../CreateMessageService";
import UpdateMessageAckService from "../UpdateMessageAckService";

const describeDb =
  process.env.TEST_DB_WRITE === "1" &&
  process.env.NODE_ENV === "test" &&
  ["127.0.0.1", "localhost"].includes(process.env.DB_HOST || "")
    ? describe
    : describe.skip;

// esperas curtas no lugar das de produção (2 s, 2 s, 3 s, 3 s, 5 s)
const WAITS = [100, 100, 100, 100, 100];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describeDb("UpdateMessageAckService + CreateMessageService (ack só sobe)", () => {
  const COMPANY_ID = 1;
  const run = `C106-${Date.now()}`;
  let contact: Contact;
  let ticket: Ticket;
  let seq = 0;

  const newId = () => `${run}-${++seq}`;

  // eco de mensagem enviada, como o verifyMessage grava (ack: msg.status || 1)
  const echo = (id: string, ack: number, body = "eco") =>
    CreateMessageService({
      companyId: COMPANY_ID,
      messageData: {
        id,
        ticketId: ticket.id,
        body,
        fromMe: true,
        read: true,
        mediaType: "conversation",
        ack
      }
    });

  const ackOf = async (id: string) => (await Message.findByPk(id)).ack;

  const ackUpdates = (id: string) =>
    mockEmit.mock.calls
      .filter(([, payload]) => payload.action === "update")
      .filter(([, payload]) => payload.message.id === id)
      .map(([, payload]) => payload.message.ack);

  beforeAll(async () => {
    contact = await Contact.create({
      name: `Ensaio chamado 106 ${run}`,
      number: `55106${Date.now()}`,
      companyId: COMPANY_ID
    });
    ticket = await Ticket.create({
      contactId: contact.id,
      companyId: COMPANY_ID,
      status: "open"
    });
  });

  afterAll(async () => {
    await Message.destroy({ where: { ticketId: ticket.id } });
    await ticket.destroy();
    await contact.destroy();
    await sequelize.close();
  });

  beforeEach(() => mockEmit.mockClear());

  it("(a) aviso de entregue antes de o eco existir: termina em 3", async () => {
    const id = newId();
    const ack = UpdateMessageAckService(id, 3, WAITS);
    await sleep(150); // a primeira busca já passou sem achar a mensagem
    expect(await Message.findByPk(id)).toBeNull();

    await echo(id, 1);
    await ack;

    expect(await ackOf(id)).toBe(3);
    expect(ackUpdates(id)).toEqual([3]);
  });

  it("(b) eco com status 2 depois do aviso 3: continua 3 e o resto atualiza", async () => {
    const id = newId();
    await echo(id, 1, "primeiro");
    await UpdateMessageAckService(id, 3, WAITS);
    expect(await ackOf(id)).toBe(3);

    await echo(id, 2, "segundo");

    const message = await Message.findByPk(id);
    expect(message.ack).toBe(3);
    expect(message.body).toBe("segundo");
  });

  it("(c) aviso 4 depois de 3: vira 4 (em sequência e chegando durante a espera)", async () => {
    const seqId = newId();
    await echo(seqId, 1);
    await UpdateMessageAckService(seqId, 3, WAITS);
    await UpdateMessageAckService(seqId, 4, WAITS);
    expect(await ackOf(seqId)).toBe(4);
    expect(ackUpdates(seqId)).toEqual([3, 4]);

    const raceId = newId();
    await echo(raceId, 1);
    const first = UpdateMessageAckService(raceId, 3, WAITS);
    await sleep(20);
    const second = UpdateMessageAckService(raceId, 4, WAITS);
    await Promise.all([first, second]);
    expect(await ackOf(raceId)).toBe(4);
    expect(ackUpdates(raceId)).toEqual([4]);
  });

  it("(d) aviso 3 ou 2 depois de 4: continua 4 e não emite update", async () => {
    const seqId = newId();
    await echo(seqId, 1);
    await UpdateMessageAckService(seqId, 4, WAITS);
    await UpdateMessageAckService(seqId, 3, WAITS);
    await UpdateMessageAckService(seqId, 2, WAITS); // recibo "sender" atrasado
    expect(await ackOf(seqId)).toBe(4);
    expect(ackUpdates(seqId)).toEqual([4]);

    const raceId = newId();
    await echo(raceId, 1);
    const first = UpdateMessageAckService(raceId, 4, WAITS);
    await sleep(20);
    const second = UpdateMessageAckService(raceId, 3, WAITS);
    await Promise.all([first, second]);
    expect(await ackOf(raceId)).toBe(4);
  });

  it("(e) mensagem recebida do cliente e mensagem editada gravam como antes", async () => {
    // texto recebido: verifyMessage grava ack 1
    const textId = newId();
    await CreateMessageService({
      companyId: COMPANY_ID,
      messageData: {
        id: textId,
        ticketId: ticket.id,
        contactId: contact.id,
        body: "oi",
        fromMe: false,
        read: false,
        mediaType: "conversation",
        ack: 1
      }
    });
    let message = await Message.findByPk(textId);
    expect(message.ack).toBe(1);
    expect(message.fromMe).toBe(false);
    expect(message.read).toBe(false);
    expect(message.contactId).toBe(contact.id);

    // mídia recebida: verifyMediaMessage passa msg.status, que vem vazio -> 0
    const mediaId = newId();
    await CreateMessageService({
      companyId: COMPANY_ID,
      messageData: {
        id: mediaId,
        ticketId: ticket.id,
        contactId: contact.id,
        body: "foto.jpg",
        fromMe: false,
        read: false,
        mediaType: "image",
        mediaUrl: "foto.jpg",
        ack: undefined
      }
    });
    expect(await ackOf(mediaId)).toBe(0);

    // edição regrava o mesmo id com corpo novo
    await CreateMessageService({
      companyId: COMPANY_ID,
      messageData: {
        id: textId,
        ticketId: ticket.id,
        contactId: contact.id,
        body: "oi, editado",
        fromMe: false,
        read: false,
        mediaType: "editedMessage",
        ack: 1,
        isEdited: true
      } as any
    });
    message = await Message.findByPk(textId);
    expect(message.body).toBe("oi, editado");
    expect(message.isEdited).toBe(true);
    expect(message.ack).toBe(1);
  });

  it("(f) avisos 3 e 4 juntos antes de o eco existir: termina em 4", async () => {
    const id = newId();
    const three = UpdateMessageAckService(id, 3, WAITS);
    await sleep(20);
    const four = UpdateMessageAckService(id, 4, WAITS);
    await sleep(150);
    expect(await Message.findByPk(id)).toBeNull();

    await echo(id, 1);
    await Promise.all([three, four]);

    expect(await ackOf(id)).toBe(4);
    expect(ackUpdates(id)).toEqual([4]);
  });

  it("(g) ordem vista em produção: eco 1, sender 2, 3, 4 e o sender 2 atrasado", async () => {
    const id = newId();
    await echo(id, 1);
    await UpdateMessageAckService(id, 2, WAITS);
    await UpdateMessageAckService(id, 3, WAITS);
    await UpdateMessageAckService(id, 4, WAITS);
    await sleep(300); // o 2 do celular da empresa chega bem depois
    await UpdateMessageAckService(id, 2, WAITS);

    expect(await ackOf(id)).toBe(4);
    expect(ackUpdates(id)).toEqual([2, 3, 4]);
  });

  it("(h) mídia enviada: aviso antes do eco e eco sem status não rebaixam", async () => {
    // verifyMediaMessage grava ack: msg.status (pode vir vazio) e baixa o
    // arquivo antes, então o eco de mídia demora mais que o de texto
    const media = (id: string, ack?: number) =>
      CreateMessageService({
        companyId: COMPANY_ID,
        messageData: {
          id,
          ticketId: ticket.id,
          body: "foto.jpg",
          fromMe: true,
          read: true,
          mediaType: "image",
          mediaUrl: "foto.jpg",
          ack
        }
      });

    const lateId = newId();
    const ack = UpdateMessageAckService(lateId, 3, WAITS);
    await sleep(350); // três buscas sem achar
    await media(lateId, undefined);
    await ack;
    expect(await ackOf(lateId)).toBe(3);

    const readId = newId();
    await media(readId, 1);
    await UpdateMessageAckService(readId, 4, WAITS);
    await media(readId, 2);
    expect(await ackOf(readId)).toBe(4);
  });

  it("(i) aviso de mensagem que nunca é gravada: desiste sem deixar resto", async () => {
    const id = newId();
    const findByPk = jest.spyOn(Message, "findByPk");
    try {
      await UpdateMessageAckService(id, 3, WAITS);
      expect(findByPk).toHaveBeenCalledTimes(WAITS.length);
    } finally {
      findByPk.mockRestore();
    }
    expect(await Message.findByPk(id)).toBeNull();
    expect(ackUpdates(id)).toEqual([]);

    // nada ficou preso no mapa: o mesmo aviso depois volta a funcionar
    await echo(id, 1);
    await UpdateMessageAckService(id, 3, WAITS);
    expect(await ackOf(id)).toBe(3);
  });
});
