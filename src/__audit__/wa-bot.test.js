/* AUDIT — Area B/G (wa-bot): reconciliation, dedup, invii parziali, prefissi telefonici.
 * whatsapp-web.js e @supabase/supabase-js sono mockati (moduleNameMapper): nessun WA reale. */
const { __fake } = require("./mocks/fakeSupabase");
const { Client } = require("whatsapp-web.js");

process.env.REACT_APP_SUPABASE_URL = "http://audit.fake";
process.env.REACT_APP_SUPABASE_KEY = "audit";
process.env.SHOP_WA_TEL = "3441583658";

// accorcia il waDelay anti-ban (8–15 s) per i test
const realSetTimeout = global.setTimeout;
beforeAll(() => {
  global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms > 3000 ? 0 : ms, ...a);
});
afterAll(() => { global.setTimeout = realSetTimeout; });

const bot = require("../../print-server/wa-bot.js");

const SHOP_WA = "393441583658@c.us";
const RIP_WA = "393471111111@c.us";

function repairHandlers() {
  return __fake.realtimeHandlers.filter((h) => h.table === "repairs").map((h) => h.cb);
}

beforeAll(async () => {
  __fake.reset();
  __fake.setAutoEmit(false);
  // rA: accettato mentre il bot era "down" (nessun wa_accept_sent_at) → deve essere recuperato
  __fake.seed("repairs", [
    { id: "rA", numero: "R2026-0100", descrizione: "Anello", preventivo: 90, preventivo_accettato: true, wa_accept_sent_at: null, riparazione_interna: false, eliminata: false },
    { id: "rB", numero: "R2026-0101", descrizione: "Collana", preventivo_accettato: true, wa_accept_sent_at: "2026-06-01T10:00:00Z", riparazione_interna: false, eliminata: false },
  ]);
  __fake.seed("ddts", [
    { id: "dA", numero: "DDT2026-0001", riparatore: { nome: "Averla", telefono: "3471111111" }, riparazioni_ids: ["rA", "rC", "rE"] },
  ]);

  bot.initWABot();
  await Client.instance.handlers["ready"]();
});

test("B4 — reconciliation all'avvio: il preventivo accettato mentre il bot era down viene recuperato (riparatore + negozio) e marcato", async () => {
  const calls = Client.instance.sendMessage.mock.calls;
  const toRip = calls.filter(([to, msg]) => to === RIP_WA && msg.includes("R2026-0100"));
  const toShop = calls.filter(([to, msg]) => to === SHOP_WA && msg.includes("R2026-0100"));
  expect(toRip).toHaveLength(1);
  expect(toShop).toHaveLength(1);
  // dal 21/07 (6563e44) il riparatore NON riceve il prezzo al pubblico; lo riceve solo il negozio
  expect(toRip[0][1]).toMatch(/accettato dal cliente/);
  expect(toRip[0][1]).not.toMatch(/90 €/);
  expect(toShop[0][1]).toMatch(/90/);
  expect(__fake.db.repairs.find((r) => r.id === "rA").wa_accept_sent_at).toBeTruthy();
});

test("B4 — dedup: il già-notificato (rB) non viene reinviato; un secondo evento Realtime per rA è ignorato", async () => {
  const calls = Client.instance.sendMessage.mock.calls;
  expect(calls.filter(([, msg]) => msg.includes("R2026-0101"))).toHaveLength(0);

  const before = calls.length;
  for (const cb of repairHandlers()) await cb({ new: { id: "rA", numero: "R2026-0100", preventivo_accettato: true } });
  expect(Client.instance.sendMessage.mock.calls.length).toBe(before);
});

test("BUG A3 — fallimento del WA negozio: al retry il riparatore riceve il messaggio DUE volte", async () => {
  __fake.seed("repairs", [
    { id: "rC", numero: "R2026-0102", descrizione: "Spilla", preventivo_accettato: true, wa_accept_sent_at: null, riparazione_interna: false, eliminata: false },
  ]);
  // 1ª chiamata (riparatore) ok, 2ª (negozio) fallisce
  Client.instance.sendMessage
    .mockImplementationOnce(async () => ({}))
    .mockImplementationOnce(async () => { throw new Error("WA rate limit"); });

  for (const cb of repairHandlers()) await cb({ new: { id: "rC", numero: "R2026-0102", preventivo_accettato: true } });
  // retry (es. riavvio bot o secondo evento)
  for (const cb of repairHandlers()) await cb({ new: { id: "rC", numero: "R2026-0102", preventivo_accettato: true } });

  const toRipC = Client.instance.sendMessage.mock.calls.filter(([to, msg]) => to === RIP_WA && msg.includes("R2026-0102"));
  expect(toRipC).toHaveLength(2); // DOPPIONE al riparatore
});

test("BUG M13 — disdetta su riparazione ESTERNA: lo stato passa a reso_non_riparato anche se l'oggetto è ancora presso il riparatore", async () => {
  __fake.seed("repairs", [
    { id: "rE", numero: "R2026-0103", descrizione: "Orologio", preventivo_rifiutato: true, wa_decline_sent_at: null, riparazione_interna: false, eliminata: false, status: "presso_esterno" },
  ]);
  for (const cb of repairHandlers()) await cb({ new: { id: "rE", numero: "R2026-0103", preventivo_rifiutato: true } });

  const rE = __fake.db.repairs.find((r) => r.id === "rE");
  expect(rE.status).toBe("reso_non_riparato"); // non è più "presso_esterno" → sparisce dal Rientro Rapido
  expect(rE.wa_decline_sent_at).toBeTruthy();
});

test("FIX A4 — sendBulkWA rispetta i prefissi internazionali; il nazionale nudo resta italiano", async () => {
  const res = await bot.sendBulkWA([
    { telefono: "+49 764 1234567", messaggio: "de" },   // E.164 estero (come lo invia l'app)
    { telefono: "0044 7911 123456", messaggio: "uk" },  // formato 00 estero
    { telefono: "+39 333 1234567", messaggio: "it+" },  // E.164 italiano
    { telefono: "3331234567", messaggio: "it" },        // nazionale nudo → italiano
  ]);
  expect(res).toEqual({ sent: 4, failed: 0 });
  const calls = Client.instance.sendMessage.mock.calls.slice(-4);
  expect(calls[0][0]).toBe("497641234567@c.us");   // Germania, non 39…
  expect(calls[1][0]).toBe("447911123456@c.us");   // UK via 00, non 39…
  expect(calls[2][0]).toBe("393331234567@c.us");   // italiano E.164
  expect(calls[3][0]).toBe("393331234567@c.us");   // italiano nazionale
});

test("FIX 09/12 — invio fallito con WhatsApp «collegato»: stato_servizi va in errore col motivo e torna ok al primo invio riuscito", async () => {
  const ultimoStato = () => {
    const rows = __fake.db.stato_servizi.filter((r) => r.servizio === "whatsapp");
    return rows[rows.length - 1];
  };
  __fake.seed("repairs", [
    { id: "rF", numero: "R2026-0628", descrizione: "Longines", preventivo: 260, preventivo_accettato: true, wa_accept_sent_at: null, riparazione_interna: false, eliminata: false },
  ]);
  __fake.seed("ddts", [
    { id: "dF", numero: "DDT2026-0073", riparatore: { nome: "La Clessidra", telefono: "3479502422" }, riparazioni_ids: ["rF"] },
  ]);
  // come il 09/12/2026: WhatsApp Web collegato, ogni invio lancia «t»
  Client.instance.sendMessage.mockImplementationOnce(async () => { throw new Error("t"); });

  for (const cb of repairHandlers()) await cb({ new: { id: "rF", numero: "R2026-0628", preventivo_accettato: true } });
  await new Promise((r) => realSetTimeout(r, 0));

  const rF = __fake.db.repairs.find((r) => r.id === "rF");
  expect(rF.wa_accept_sent_at).toBeFalsy();            // nessun invio marcato
  expect(ultimoStato().stato).toBe("errore");          // il banner del gestionale avvisa
  expect(ultimoStato().dettaglio).toMatch(/invio fallisce/);
  expect(ultimoStato().dettaglio).toMatch(/R2026-0628, riparatore/);
  expect(ultimoStato().dettaglio).toMatch(/: t\./);

  // la riconciliazione riprova e stavolta WhatsApp spedisce: riparatore + negozio, stato di nuovo ok
  for (const cb of repairHandlers()) await cb({ new: { id: "rF", numero: "R2026-0628", preventivo_accettato: true } });
  await new Promise((r) => realSetTimeout(r, 0));
  const toRipF = Client.instance.sendMessage.mock.calls.filter(([to, msg]) => to === "393479502422@c.us" && msg.includes("R2026-0628"));
  expect(toRipF).toHaveLength(2);                      // 1 fallito + 1 riuscito
  expect(__fake.db.repairs.find((r) => r.id === "rF").wa_accept_sent_at).toBeTruthy();
  expect(ultimoStato().stato).toBe("ok");
});
