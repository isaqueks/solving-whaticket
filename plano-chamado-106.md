# Chamado #106 — Mensagem entregue aparece com um risquinho só

> 29/11/2026 · branch `chamado/106-ack-entregue` (de `safe`, `a613c66`). Só backend.
> Implementação autorizada pelo Isaque em 29/11/2026.

## 1. Contexto

Carol (26/11): as mensagens enviadas pelo TalkChat ficam com um risquinho, mas no WhatsApp aparecem
com dois (entregue). Dá a impressão de que o cliente não recebeu.

## 2. Comportamento atual (lido no código em 29/11; a confirmar nos dados antes de corrigir)

- Tela: `frontend/src/components/MessagesList/index.js` mostra um check para `ack` 1 e 2, dois para 3,
  dois azuis para 4. Os valores são os do WhatsApp: 1 pendente, 2 recebida pelo servidor, 3 entregue,
  4 lida.
- `backend/src/services/WbotServices/wbotMessageListener.ts`:
  - `handleMsgAck` (≈2313): espera 2 s, busca a mensagem e grava o status. **Se a mensagem ainda não
    foi gravada, desiste** e o aviso de entrega se perde. Também grava qualquer valor recebido, mesmo
    menor que o atual.
  - `verifyMessage` (≈899) e o equivalente de mídia gravam o eco da mensagem enviada com
    `ack: msg.status || 1`, por `CreateMessageService`, que faz `Message.upsert` e **sobrescreve** um
    status maior que já tenha chegado.
- A triagem automática mediu em produção de 15% a 35% das mensagens enviadas por dia paradas em
  `ack = 2`. Tratar como hipótese: conferir no banco de produção (só leitura) antes de mexer.

## 3. Comportamento desejado

O status de uma mensagem enviada nunca volta atrás e o aviso de entrega não se perde quando chega
antes de a mensagem estar gravada.

## 4. Decisões

- **D1. Status só sobe.** Em todo lugar que grava `ack` de mensagem já existente (aviso de status e
  eco no upsert), vale o maior entre o gravado e o novo.
- **D2. Aviso que chega cedo espera a mensagem.** `handleMsgAck` tenta de novo por alguns segundos
  (poucas tentativas, intervalo curto) quando a mensagem ainda não existe, em vez de desistir.
- **D3. Sem mudança de tela, de banco ou de configuração.** As mensagens antigas presas com um check
  não são corrigidas (o aviso delas já se perdeu); as lidas se corrigem sozinhas.
- **D4. Fora do escopo:** o `readMessages` chamado a cada atualização de status e qualquer outra
  limpeza do listener.

## 5. Critérios de aceite

- CA1. Aviso de entregue (3) chega antes de o eco ser gravado: a mensagem termina com 3.
- CA2. Eco com status 1 ou 2 gravado depois do aviso 3: continua 3.
- CA3. Aviso 4 depois de 3: vira 4. Aviso 2 ou 3 depois de 4: continua 4.
- CA4. Mensagem recebida do cliente e mensagem editada continuam sendo gravadas como hoje.
- CA5. A tela recebe o evento de atualização e troca o check sem recarregar.

## 6. Verificação

### 6.1 Causa confirmada nos dados (produção, só leitura, 29/11)

Mensagens `fromMe` de 14/11 a 28/11 (criadas há mais de 1 dia):

| ack | total | eco gravado com | `updatedAt - createdAt` |
|---|---|---|---|
| 1 | 305 | PENDING | mediana 0,02 s (299 são de grupo) |
| 2 | 635 | PENDING 512, 2/SERVER_ACK 121 | mediana 43 s; 435 com mais de 10 s |
| 3 | 625 | PENDING 490 | mediana 1,8 s |
| 4 | 1.900 | PENDING 1.630 | mediana 20 min |

Por dia, de 8,6% a 32% das enviadas ficam em 2 (média ≈ 18%). Fora de grupo, 590 em `ack = 2`:
457 foram atualizadas mais de 5 s depois de criadas e **324 delas têm resposta do cliente
depois** (o celular dele estava ligado: a mensagem foi entregue). Só 35 ficaram com o valor do eco
(menos de 1 s, 1 com resposta depois) e 98 foram atualizadas entre 1 e 5 s (12 com resposta).

O cenário que domina é o **rebaixamento**, mas não pelo upsert: o eco grava 1 e quem grava o 2
por último é o `handleMsgAck`. No Baileys 7 (`Utils/generics.js`, `STATUS_MAP`), o recibo
`type="sender"` que o **próprio celular da empresa** devolve quando sincroniza a mensagem enviada
pelo TalkChat vira `SERVER_ACK` (2) e chega segundos ou minutos depois do "entregue" (3) ou até
do "lida" (4). Como o `ackMap` já foi apagado, o 2 era gravado por cima. O aviso perdido por a
mensagem ainda não existir e o eco sobrescrevendo existem no código, mas aparecem pouco nos
dados (ack 1 fora de grupo: 6 mensagens). Os 305 em `ack = 1` são de grupo: o recibo de grupo
vem em `message-receipt.update`, que o TalkChat não escuta (fora do escopo).

### 6.2 O que mudou

- `backend/src/services/MessageServices/UpdateMessageAckService.ts` (novo): o antigo
  `handleMsgAck` saiu do listener para poder ser testado. O UPDATE é condicional
  (`WHERE ack < novo`, D1) e grava o maior entre o aviso e o que chegou durante a espera; a
  busca tenta até 5 vezes (2 s, 2 s, 3 s, 3 s, 5 s ≈ 15 s) antes de desistir (D2). O evento
  `appMessage` `update` só sai quando o status mudou.
- `backend/src/services/MessageServices/CreateMessageService.ts`: o upsert grava tudo menos o
  `ack`; o `ack` vai num UPDATE condicional logo depois. Conferido no SQL gerado (Sequelize 5):
  o ramo de conflito do upsert não inclui `ack`, e uma mensagem nova nasce com 0 e sobe na
  hora para o valor do eco. Corpo, `dataJson`, `isEdited` etc. continuam atualizando.
- `wbotMessageListener.ts`: `messages.update` chama o serviço; `readMessages` intocado (D4).

### 6.3 Testes que rodaram

- `backend/src/services/MessageServices/__tests__/UpdateMessageAckService.spec.ts` (jest do
  backend, banco de dev `whaticket_test_db`; é pulado se não houver `DB_HOST`). Cria contato e
  ticket de ensaio e apaga no fim. Comando:
  `DB_DIALECT=postgres DB_HOST=127.0.0.1 DB_PORT=5433 DB_USER=whaticket DB_PASS=whaticket DB_NAME=whaticket npx jest --coverage=false src/services/MessageServices/__tests__/UpdateMessageAckService.spec.ts`
  → **5 de 5 passaram**: (a) aviso 3 antes do eco termina em 3 e emite `update` (CA1, CA5);
  (b) eco com 2 depois do 3 continua 3 e o corpo atualiza (CA2); (c) 3 depois 4, em sequência e
  com o 4 chegando durante a espera, termina em 4 (CA3); (d) 3 e o 2 atrasado depois de 4
  continuam 4 sem emitir `update` (CA3); (e) recebida de texto grava 1, mídia recebida grava 0,
  edição troca corpo e `isEdited` (CA4).
- Prova de que o teste pega o defeito: com a regra antiga (uma busca só, UPDATE
  incondicional e upsert com `ack`) os casos (a), (b) e (d) falham.
- Depois do teste: 0 mensagens `C106-%` e 0 contatos de ensaio no dev.
- `npx tsc --noEmit -p backend/tsconfig.json`: sem erros.

### 6.4 Depois do deploy

Repetir a consulta de 6.1 (parcela de `fromMe` fora de grupo em `ack = 2` com resposta do cliente
depois) para os dias seguintes ao deploy. As mensagens antigas ficam como estão (D3).

### 6.5 Revisão (29/11/2026)

Revisão independente do código e dos números, no mesmo worktree.

- **Causa.** Conferida no Baileys instalado (`node_modules/baileys`, 7.0.0-rc10; o `package.json`
  pede rc13): `STATUS_MAP.sender = SERVER_ACK` (`lib/Utils/generics.js:265`) e `handleReceipt`
  (`lib/Socket/messages-recv.js:1161-1203`) emite `messages.update` com esse 2 para recibos
  `sender` do próprio aparelho, fora de grupo. Os dados não dizem a ordem em que os avisos
  chegaram, mas 324 mensagens em 2 com resposta do cliente depois só se explicam por um 2 gravado
  por último. Números de 6.1 refeitos em produção (só leitura, 14/11 a 28/11): `ack = 2` 636 de
  3.514 enviadas (18,1%; o autor contou 635 sem as 36 em `ack = 5`), 591 fora de grupo, 458
  atualizadas mais de 5 s depois, **324** com resposta do cliente. Coluna `ack` em produção é
  `NOT NULL DEFAULT 0` (0 nulos), então o `WHERE ack < novo` não deixa mensagem de fora.
- **Código.** Sem defeito no serviço nem no upsert: toda mensagem nasce por `CreateMessageService`
  (eco, bot, fila, chamada perdida, mensagem de troca de fila), a mensagem nova nasce com 0 e sobe
  para o valor do eco antes do evento `create`; o evento `update` tem o mesmo formato de antes
  (mensagem sem includes, sala do ticket) e a tela o trata igual; o mapa em memória é limpo no
  `finally` de quem gravou; aviso sem status (estrela, edição) e `ERROR` (0) continuam ignorados.
- **Defeito corrigido: o teste com banco podia rodar em produção.** Ele só exigia `DB_HOST`. O jest
  só põe `NODE_ENV=test` se a variável estiver vazia; com `NODE_ENV` preenchido (o próprio `.env`
  traz `development`) o bootstrap lê o `.env`, que aponta para produção, e o teste criaria e
  apagaria contato e ticket lá. Agora exige `TEST_DB_WRITE=1`, `NODE_ENV=test` e `DB_HOST` local;
  fora disso é pulado (conferido: com `NODE_ENV=development`, com só `DB_HOST` e com
  `TEST_DB_WRITE=1` sem `NODE_ENV=test`, os casos saem "skipped"). Comando novo no topo do spec.
- **Casos novos:** (f) 3 e 4 juntos antes de o eco existir termina em 4 com um `update` só;
  (g) ordem de produção eco 1, sender 2, 3, 4 e sender 2 atrasado termina em 4 com `update`
  [2, 3, 4]; (h) mídia enviada com aviso antes do eco e eco sem status continua 3, e eco de mídia
  com 2 depois do 4 continua 4; (i) aviso de mensagem que nunca é gravada faz 5 buscas, não grava
  nada, não emite e não prende o mapa. **9 de 9 passaram, 3 vezes seguidas**; com o UPDATE do
  serviço sem a condição falham (c), (d), (f), (g); com o upsert gravando `ack` falham (b), (h).
  Suite inteira do backend: 98 passaram, o spec do #106 pulado sem `TEST_DB_WRITE`, e
  `wbotMessageListener.spec.ts` falha por estar vazio (já era assim em `safe`). `tsc --noEmit`
  sem erros. Dev limpo depois: 0 mensagens `C106-%`, 0 contatos de ensaio.
- **Fica para saber no deploy:** (1) aviso de mensagem que não está no banco (recibos de leitura
  em lote ao reconectar, conversas que o TalkChat não grava) agora faz 5 buscas em 15 s em vez de
  1 em 2 s; é consulta por chave primária, sem conexão presa durante a espera. (2) Entre o upsert
  e o UPDATE do `ack` a mensagem nova fica com 0 por milissegundos, sem evento nesse meio. (3)
  Conferir a versão do Baileys instalada em produção (rc10 aqui, rc13 no `package.json`).

## 7. Riscos

- Sem WhatsApp conectado no dev, a prova é por teste que chama as funções do listener na ordem do
  problema contra o banco de dev; a confirmação final é olhar a taxa de `ack = 2` em produção alguns
  dias depois do deploy.
