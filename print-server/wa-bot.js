const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode               = require('qrcode');
const { createClient }     = require('@supabase/supabase-js');
const { exec }             = require('child_process');
const path                 = require('path');
const os                   = require('os');
const fs                   = require('fs');

const SHOP_NOME = 'Zerrillo preziosi S.r.l.';
const SHOP_TEL  = '019564570';

/* IDs riparazioni già processati — evita duplicati al riavvio */
const waSent        = new Set();
const waDeclineSent = new Set();

let waClient        = null;
let waReady         = false;
let realtimeStarted = false;
let reconcileTimer = null;

/* Stato per il gestionale (tabella stato_servizi): assegnata in initWABot,
   dove c'e' il client Supabase. Prima e' un no-op. */
let segnaStato = async () => {};
let invioInErrore = false;

/* ── Unico punto di invio ──
   WhatsApp Web puo' risultare «collegato» e pero' rifiutare ogni invio (es.
   09/12/2026: errore «t» dal codice minimizzato di WhatsApp, build web ormai
   vecchia): il banner del gestionale diceva «ok» mentre non partiva nulla.
   Qui un invio fallito porta stato_servizi in errore, col motivo; il primo
   invio riuscito riporta «ok». L'errore viene rilanciato: i chiamanti
   decidono (riconciliazione fra 5 min, wa_jobs in errore). */
async function inviaWA(phone, testo, cosa) {
  try {
    const msg = await waClient.sendMessage(phone, testo);
    if (invioInErrore) {
      invioInErrore = false;
      segnaStato('ok').catch(() => {});
    }
    return msg; /* a chi serve l'ack (wa_jobs: «uscito davvero») */
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    /* «No LID for user» = il numero non e' su WhatsApp (es. un fisso, 19/12/2026):
       e' un problema di quel numero, non del collegamento — niente banner. */
    if (/No LID for user/i.test(msg)) throw e;
    invioInErrore = true;
    segnaStato('errore', `WhatsApp collegato ma l'invio fallisce (${cosa}): ${msg}. `
      + 'Probabile aggiornamento di WhatsApp Web non supportato: controllare il log del print server '
      + 'e aggiornare whatsapp-web.js. I messaggi restano in coda e ripartono da soli appena torna a funzionare.').catch(() => {});
    throw e;
  }
}

/* ── Delay casuale per evitare rilevamento spam da WhatsApp ── */
const waDelay = () => new Promise(r => setTimeout(r, 8000 + Math.random() * 7000));

/* ── Formatta numero telefono in formato WhatsApp (@c.us) ──
   Un numero gia' internazionale ('+' o '00') conserva il proprio prefisso paese;
   un numero nazionale nudo viene trattato come italiano (prefisso 39). */
function formatPhone(telefono) {
  const raw = (telefono || '').trim();
  if (!raw) return null;
  if (raw.startsWith('+')) {
    const d = raw.replace(/\D/g, '');
    return d ? d + '@c.us' : null;
  }
  if (raw.startsWith('00')) {
    const d = raw.slice(2).replace(/\D/g, '');
    return d ? d + '@c.us' : null;
  }
  const digits = raw.replace(/\D/g, '');
  if (!digits) return null;
  return '39' + digits + '@c.us';
}

/* ── Recupera riparazione da Supabase ── */
async function fetchRepair(supabase, repairId) {
  const { data } = await supabase.from('repairs').select('*').eq('id', repairId).single();
  return data;
}

/* ── Recupera riparatore dal DDT associato ── */
async function fetchRiparatore(supabase, repairId) {
  const { data: ddts } = await supabase
    .from('ddts')
    .select('*')
    .contains('riparazioni_ids', [repairId]);
  const rip = ddts?.[0]?.riparatore || null;
  if (!rip) return null;
  /* Lo snapshot DDT congela i dati al momento della creazione: se il telefono è stato
     aggiunto nel registro "repairers" più tardi, qui sarebbe vuoto. Fallback al registro. */
  if (!rip.telefono && rip.nome) {
    const { data: reg } = await supabase
      .from('repairers')
      .select('telefono')
      .eq('nome', rip.nome)
      .maybeSingle();
    if (reg?.telefono) return { ...rip, telefono: reg.telefono };
  }
  return rip;
}

/* ── Messaggi ── */
function buildAcceptMessage(repair, riparatore) {
  const lines = [
    `Gentile ${riparatore.nome},`,
    `il preventivo per la riparazione n° ${repair.numero} è stato accettato dal cliente.`,
    '',
    `Oggetto: ${repair.descrizione}`,
  ];
  if (repair.categoria) lines.push(`Categoria: ${repair.categoria}${repair.tipo_lavoro ? ' · ' + repair.tipo_lavoro : ''}`);
  if (repair.problema)       lines.push(`Lavoro richiesto: ${repair.problema}`);
  if (repair.nota_preventivo) lines.push(`Lavori da eseguire: ${repair.nota_preventivo}`);
  lines.push('', 'Può procedere con la riparazione.', '', SHOP_NOME, `Tel. ${SHOP_TEL}`);
  return lines.join('\n');
}

function buildDeclineRepairerMessage(repair, riparatore) {
  const lines = [
    `Gentile ${riparatore.nome},`,
    `il cliente ha rifiutato il preventivo per la riparazione n° ${repair.numero}.`,
    '',
    `Oggetto: ${repair.descrizione}`,
  ];
  if (repair.problema)        lines.push(`Lavoro richiesto: ${repair.problema}`);
  if (repair.nota_preventivo) lines.push(`Lavori da eseguire: ${repair.nota_preventivo}`);
  lines.push('', 'La preghiamo di non procedere e di restituire l\'oggetto.', '', SHOP_NOME, `Tel. ${SHOP_TEL}`);
  return lines.join('\n');
}

function buildAcceptShopMessage(repair) {
  const lines = [
    `Il cliente ha accettato il preventivo per la riparazione n° ${repair.numero}.`,
    '',
    `Oggetto: ${repair.descrizione}`,
  ];
  if (repair.problema)        lines.push(`Lavoro richiesto: ${repair.problema}`);
  if (repair.nota_preventivo) lines.push(`Lavori da eseguire: ${repair.nota_preventivo}`);
  if (repair.preventivo) lines.push(`Preventivo: ${repair.preventivo} €`);
  if (repair.cliente)    lines.push(`Cliente: ${repair.cliente}`);
  lines.push('', 'Può procedere con la riparazione.');
  return lines.join('\n');
}

function buildDeclineShopMessage(repair) {
  const lines = [
    `Il cliente ha rifiutato il preventivo per la riparazione n° ${repair.numero}.`,
    '',
    `Oggetto: ${repair.descrizione}`,
  ];
  if (repair.problema)        lines.push(`Lavoro richiesto: ${repair.problema}`);
  if (repair.nota_preventivo) lines.push(`Lavori da eseguire: ${repair.nota_preventivo}`);
  if (repair.preventivo) lines.push(`Preventivo: ${repair.preventivo} €`);
  if (repair.cliente)    lines.push(`Cliente: ${repair.cliente}`);
  lines.push('', 'Contattare il cliente per concordare il ritiro o ulteriori informazioni.');
  return lines.join('\n');
}

/* ── Marca in DB che il WA di accettazione è stato inviato (best-effort) ── */
async function markAcceptSent(supabase, repairId) {
  const { error } = await supabase.from('repairs').update({ wa_accept_sent_at: new Date().toISOString() }).eq('id', repairId);
  if (error && error.code !== 'PGRST204') console.warn(`⚠️  Impossibile marcare wa_accept_sent_at per ${repairId}:`, error.message);
}

/* ── Gestisce accettazione preventivo ── */
async function handleAccepted(supabase, repairId) {
  if (waSent.has(repairId)) return;
  waSent.add(repairId);

  try {
    const repair = await fetchRepair(supabase, repairId);
    if (!repair) return;

    if (repair.riparazione_interna) {
      await supabase.from('repairs').update({ status: 'lavorazione' }).eq('id', repairId);
      console.log(`✅ Stato → lavorazione per ${repair.numero} (interna)`);
      const shopTel = process.env.SHOP_WA_TEL;
      if (shopTel) {
        const shopPhone = formatPhone(shopTel);
        if (shopPhone) {
          await waDelay();
          await inviaWA(shopPhone, buildAcceptShopMessage(repair), `accettazione ${repair.numero}, negozio`);
          console.log(`✅ WA accettazione inviato al negozio per ${repair.numero}`);
        }
      }
      await markAcceptSent(supabase, repairId);
      return;
    }

    const riparatore = await fetchRiparatore(supabase, repairId);
    if (riparatore?.telefono) {
      const phone = formatPhone(riparatore.telefono);
      if (phone) {
        await waDelay();
        await inviaWA(phone, buildAcceptMessage(repair, riparatore), `accettazione ${repair.numero}, riparatore`);
        console.log(`✅ WA accettazione inviato a ${riparatore.nome} per ${repair.numero}`);
      }
    } else {
      console.log(`ℹ️  Nessun telefono riparatore per ${repair.numero}`);
    }

    const shopTel = process.env.SHOP_WA_TEL;
    if (shopTel) {
      const shopPhone = formatPhone(shopTel);
      if (shopPhone) {
        await waDelay();
        await inviaWA(shopPhone, buildAcceptShopMessage(repair), `accettazione ${repair.numero}, negozio`);
        console.log(`✅ WA accettazione inviato al negozio per ${repair.numero} (esterna)`);
      }
    }

    await markAcceptSent(supabase, repairId);

  } catch (e) {
    waSent.delete(repairId);
    console.error(`❌ Errore WA accettazione per ${repairId}:`, e.message);
  }
}

/* ── Marca in DB che il WA di disdetta è stato inviato (best-effort) ── */
async function markDeclineSent(supabase, repairId) {
  const { error } = await supabase.from('repairs').update({ wa_decline_sent_at: new Date().toISOString() }).eq('id', repairId);
  if (error && error.code !== 'PGRST204') console.warn(`⚠️  Impossibile marcare wa_decline_sent_at per ${repairId}:`, error.message);
}

/* ── Gestisce rifiuto preventivo ── */
async function handleDeclined(supabase, repairId) {
  if (waDeclineSent.has(repairId)) return;
  waDeclineSent.add(repairId);

  try {
    const repair = await fetchRepair(supabase, repairId);
    if (!repair) return;

    await supabase.from('repairs').update({ status: 'reso_non_riparato' }).eq('id', repairId);
    console.log(`✅ Stato → reso_non_riparato per ${repair.numero}`);

    if (repair.riparazione_interna) {
      const shopTel = process.env.SHOP_WA_TEL;
      if (shopTel) {
        const shopPhone = formatPhone(shopTel);
        if (shopPhone) {
          await waDelay();
          await inviaWA(shopPhone, buildDeclineShopMessage(repair), `disdetta ${repair.numero}, negozio`);
          console.log(`✅ WA disdetta inviato al negozio per ${repair.numero}`);
        }
      } else {
        console.log(`⚠️  SHOP_WA_TEL non configurato — WA negozio non inviato`);
      }
    } else {
      const riparatore = await fetchRiparatore(supabase, repairId);
      if (riparatore?.telefono) {
        const phone = formatPhone(riparatore.telefono);
        if (phone) {
          await waDelay();
          await inviaWA(phone, buildDeclineRepairerMessage(repair, riparatore), `disdetta ${repair.numero}, riparatore`);
          console.log(`✅ WA disdetta inviato a ${riparatore.nome} per ${repair.numero}`);
        }
      }
      const shopTel = process.env.SHOP_WA_TEL;
      if (shopTel) {
        const shopPhone = formatPhone(shopTel);
        if (shopPhone) {
          await waDelay();
          await inviaWA(shopPhone, buildDeclineShopMessage(repair), `disdetta ${repair.numero}, negozio`);
          console.log(`✅ WA disdetta inviato al negozio per ${repair.numero} (esterna)`);
        }
      }
    }

    await markDeclineSent(supabase, repairId);

  } catch (e) {
    waDeclineSent.delete(repairId);
    console.error(`❌ Errore WA disdetta per ${repairId}:`, e.message);
  }
}

/* ── Supabase Realtime: ascolta cambi su repairs ── */
async function startRealtimeSubscription(supabase) {
  /* Pre-popola i set con quelli GIÀ notificati (wa_*_sent_at valorizzato).
     I `preventivo_accettato=true` senza timestamp WA sono pending → recuperati sotto. */
  const { data: existing } = await supabase
    .from('repairs')
    .select('id')
    .not('wa_accept_sent_at', 'is', null)
    .eq('eliminata', false);
  if (existing) existing.forEach(r => waSent.add(r.id));

  const { data: declined } = await supabase
    .from('repairs')
    .select('id')
    .not('wa_decline_sent_at', 'is', null)
    .eq('eliminata', false);
  if (declined) declined.forEach(r => waDeclineSent.add(r.id));

  console.log(`📋 ${waSent.size} accettati, ${waDeclineSent.size} disdettati — già notificati`);

  supabase
    .channel('wa-preventivi')
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'repairs' }, async payload => {
      const rep = payload.new;
      if (rep?.preventivo_accettato && !waSent.has(rep.id)) {
        console.log(`🔔 Preventivo accettato: ${rep.numero}`);
        await handleAccepted(supabase, rep.id);
      }
      if (rep?.preventivo_rifiutato && !waDeclineSent.has(rep.id)) {
        console.log(`🔔 Preventivo rifiutato: ${rep.numero}`);
        await handleDeclined(supabase, rep.id);
      }
    })
    .subscribe(status => {
      if (status === 'SUBSCRIBED') console.log('📡 Supabase Realtime attivo — in ascolto preventivi');
      else console.warn(`⚠️  Realtime status: ${status} — riconciliazione periodica come rete di sicurezza`);
    });

  /* Reconciliation: preventivi accettati/rifiutati mentre il bot era down.
     Query per accettato_true + wa_accept_sent_at IS NULL → li processa uno a uno. */
  await reconcilePending(supabase);

  /* Rete di sicurezza: il WebSocket Realtime può cadere in silenzio senza riconnettersi
     (eventi persi finché non si riavvia). Ogni 5 min ri-scansiona i pendenti e li recupera.
     handleAccepted/handleDeclined sono idempotenti (Set waSent + wa_*_sent_at), niente doppioni. */
  if (!reconcileTimer) {
    reconcileTimer = setInterval(() => {
      reconcilePending(supabase).catch(e => console.warn('⚠️  Reconcile periodico fallito:', e.message));
    }, 5 * 60 * 1000);
  }
}

async function reconcilePending(supabase) {
  try {
    const { data: pendingAccept } = await supabase
      .from('repairs')
      .select('id, numero')
      .eq('preventivo_accettato', true)
      .is('wa_accept_sent_at', null)
      .eq('eliminata', false);
    if (pendingAccept?.length) {
      console.log(`🔁 ${pendingAccept.length} preventivi accettati in sospeso — invio ora`);
      for (const r of pendingAccept) {
        console.log(`🔔 Recupero accettazione: ${r.numero}`);
        await handleAccepted(supabase, r.id);
      }
    }

    const { data: pendingDecline } = await supabase
      .from('repairs')
      .select('id, numero')
      .eq('preventivo_rifiutato', true)
      .is('wa_decline_sent_at', null)
      .eq('eliminata', false);
    if (pendingDecline?.length) {
      console.log(`🔁 ${pendingDecline.length} preventivi rifiutati in sospeso — invio ora`);
      for (const r of pendingDecline) {
        console.log(`🔔 Recupero disdetta: ${r.numero}`);
        await handleDeclined(supabase, r.id);
      }
    }
  } catch (e) {
    console.error('❌ Errore reconcile pending:', e.message);
  }
}

/* ── Coda wa_jobs: messaggi accodati dal GESTIONALE (migration 137) ──
   Le wishlist di negozio (e in futuro qualunque messaggio dal numero del
   negozio) non partono dal browser: il gestionale scrive una riga in wa_jobs
   e la manda questo bot, che e' l'unico autenticato col numero del negozio.
   Stesso schema della coda cartellini in server.js: claim atomico
   pending→sending (niente doppioni fra Realtime e riconciliazione), poi
   sent/error. I job rimasti in 'sending' da piu' di 15 minuti sono invii
   interrotti da un crash: si marcano error — MAI rimandarli da soli, il
   messaggio potrebbe essere gia' partito. Si rimandano dal gestionale. */
let waJobsStarted = false

function initWaJobsQueue(supabase) {
  if (waJobsStarted) return
  waJobsStarted = true

  const claim = async (id) => (await supabase.from('wa_jobs')
    .update({ stato: 'sending' }).eq('id', id).eq('stato', 'pending')
    .select('*').maybeSingle()).data || null

  /* sendMessage torna appena WhatsApp Web accetta il messaggio, non quando
     esce: il 05/12/2026 sedici job 'sent' erano rimasti con l'orologio.
     Inviato = ack >= 1 (arrivato al server di WhatsApp), atteso fino a 60 s. */
  async function uscito(msg) {
    for (let i = 0; i < 20; i++) {
      if (((await msg.reload().catch(() => null)) || msg).ack >= 1) return true
      await new Promise(r => setTimeout(r, 3000))
    }
    return false
  }

  async function sendJob(job) {
    const phone = formatPhone(job.telefono)
    if (!phone) {
      await supabase.from('wa_jobs').update({ stato: 'error', errore: `Telefono non valido: ${job.telefono}` }).eq('id', job.id)
      console.warn(`⚠️  wa_jobs ${job.id}: telefono non valido (${job.telefono})`)
      return
    }
    try {
      await waDelay()
      const msg = await inviaWA(phone, job.messaggio, `wa_jobs ${job.tipo}`)
      if (!(await uscito(msg))) {
        // ritirato: non deve partire in ritardo e doppiare il Reinvia
        await msg.delete().catch(() => {})
        throw new Error('Non uscito da WhatsApp entro 60 s (messaggio ritirato): controllare il collegamento e reinviare')
      }
      await supabase.from('wa_jobs').update({ stato: 'sent', sent_at: new Date().toISOString(), errore: null }).eq('id', job.id)
      console.log(`✅ wa_jobs ${job.tipo} inviato a ${job.telefono}`)
    } catch (e) {
      await supabase.from('wa_jobs').update({ stato: 'error', errore: String(e.message || e) }).eq('id', job.id)
      console.error(`❌ wa_jobs ${job.id}:`, e.message)
    }
  }

  async function processPending() {
    if (!waReady) return
    const { data } = await supabase.from('wa_jobs').select('id')
      .eq('stato', 'pending').order('created_at', { ascending: true }).limit(20)
    for (const row of (data || [])) {
      const job = await claim(row.id)
      if (job) await sendJob(job)
    }
  }

  async function marcaInterrotti() {
    const limite = new Date(Date.now() - 15 * 60 * 1000).toISOString()
    const { data } = await supabase.from('wa_jobs')
      .update({ stato: 'error', errore: 'Invio interrotto (riavvio del print server): rimandare dal gestionale se non è arrivato' })
      .eq('stato', 'sending').lt('created_at', limite).select('id')
    if (data?.length) console.warn(`⚠️  wa_jobs: ${data.length} invii interrotti marcati in errore`)
  }

  supabase.channel('wa-jobs')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'wa_jobs' }, async pl => {
      if (!waReady) return
      const job = await claim(pl.new.id)
      if (job) await sendJob(job)
    })
    .subscribe(st => console.log(st === 'SUBSCRIBED' ? '📡 wa_jobs — in ascolto messaggi dal gestionale' : `⚠️  wa_jobs Realtime: ${st}`))

  marcaInterrotti().catch(() => {})
  processPending().catch(() => {})
  /* Rete di sicurezza quando Realtime non consegna l'INSERT. 60s bastano:
     non e' una stampa da banco, il cliente non sta aspettando davanti. */
  setInterval(() => processPending().catch(e => console.warn('⚠️  wa_jobs reconcile:', e.message)), 60 * 1000)
  console.log('📬 Coda wa_jobs attiva')
}

/* ── Inizializza il client WhatsApp ── */
function initWABot() {
  const supabaseUrl = process.env.REACT_APP_SUPABASE_URL;
  // Usa la Secret key (o la service_role legacy) se presente: bypassa RLS,
  // resiste al lockdown anon e serve alla coda wa_jobs, che ad anon è chiusa.
  // Fallback alla chiave anon solo se nel .env non c'è nessuna delle due
  // (le notifiche riparazioni funzionano comunque: repairs è ALL TO public).
  const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.REACT_APP_SUPABASE_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.warn('⚠️  Credenziali Supabase mancanti nel .env — WA bot disabilitato');
    return;
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  waClient = new Client({
    authStrategy: new LocalAuth({ dataPath: path.join(__dirname, '.wwebjs_auth') }),
    puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'], timeout: 120000 },
    /* Versione di WhatsApp Web bloccata a una build che si sa funzionare con
       whatsapp-web.js 1.34.8, servita dalla cache locale .wwebjs_cache/.
       Storia: fino al 09/12/2026 il pin era 2.3000.1046900546, poi WhatsApp
       ha smesso di servirla; senza pin si prende la build corrente, che puo'
       rompersi a ogni rilascio di WhatsApp. Per cambiarla senza toccare il
       codice: WA_WEB_VERSION=<build> nel .env. */
    webVersion: process.env.WA_WEB_VERSION || '2.3000.1055837054',
    webVersionCache: { type: 'local', path: path.join(__dirname, '.wwebjs_cache'), strict: true },
  });

  /* Stato per il gestionale (tabella stato_servizi, migration 161): il banner
     in App.tsx mostra «WhatsApp scollegato» e il QR da scansionare. Un
     battito ogni minuto tiene fresco aggiornato_at: se resta vecchio il
     gestionale capisce che il print server e' spento. Su DB vecchio (tabella
     assente) si logga e basta. */
  let statoCorrente = { stato: 'errore', dettaglio: 'Avvio in corso', qr: null };
  segnaStato = async (stato, dettaglio = null, qr = null) => {
    statoCorrente = { stato, dettaglio, qr };
    const { error } = await supabase.from('stato_servizi')
      .upsert({ servizio: 'whatsapp', stato, dettaglio, qr, aggiornato_at: new Date().toISOString() });
    if (error) console.warn(`⚠️  stato_servizi non aggiornato (${error.message})`);
  };
  setInterval(() => segnaStato(statoCorrente.stato, statoCorrente.dettaglio, statoCorrente.qr).catch(() => {}), 60 * 1000);

  /* Dopo il collegamento WhatsApp Web ricarica la pagina; la libreria si
     reinietta da sola (framenavigated) ma se la pagina naviga di nuovo a meta'
     inject l'errore «Execution context was destroyed» e' un unhandled
     rejection che ammazza Node (e con lui cartellini e ricevute): qui si
     logga e si lascia che la prossima navigazione reinietti. */
  process.on('unhandledRejection', e => console.error('⚠️  WhatsApp, errore non gestito (si prosegue):', e && e.message ? e.message : e));
  let navLog = false;
  const logNavigazioni = () => {
    if (navLog || !waClient.pupPage) return;
    navLog = true;
    waClient.pupPage.on('framenavigated', f => { if (f === waClient.pupPage.mainFrame()) console.log('↪  WhatsApp Web naviga:', f.url()); });
  };

  let qrAperto = false;
  waClient.on('qr', async qr => {
    logNavigazioni();
    segnaStato('qr', 'WhatsApp del negozio scollegato: scansiona il QR dal telefono del negozio', qr).catch(() => {});
    if (qrAperto) return; /* il QR si rigenera ogni ~30 s: Anteprima si apre una volta sola */
    qrAperto = true;
    const qrPath = path.join(os.tmpdir(), 'zerrillo-wa-qr.png');
    try {
      await qrcode.toFile(qrPath, qr, { width: 400, margin: 2 });
      exec(`open "${qrPath}"`);
      console.log(`\n📱 QR aperto in Anteprima (e nel gestionale) — scansionalo con WhatsApp sul telefono\n`);
    } catch (e) {
      console.log('\n📱 Scansiona il QR — apri questo file:', qrPath);
    }
  });

  waClient.on('authenticated', () => { logNavigazioni(); console.log('🔐 WhatsApp autenticato'); segnaStato('ok', 'Autenticato, connessione in corso').catch(() => {}); });

  waClient.on('ready', async () => {
    console.log('✅ WhatsApp connesso e pronto');
    waReady = true;
    segnaStato('ok').catch(() => {});
    if (!realtimeStarted) {
      realtimeStarted = true;
      await startRealtimeSubscription(supabase);
    }
    /* Coda messaggi del gestionale (wishlist e simili, migration 137) */
    initWaJobsQueue(supabase);
  });

  waClient.on('auth_failure', msg => {
    console.error('❌ WhatsApp autenticazione fallita:', msg);
    waReady = false;
    segnaStato('errore', `Autenticazione WhatsApp fallita: ${msg}`).catch(() => {});
  });

  /* Scollegato (dal telefono, o sessione ritirata da WhatsApp): il client non
     si riprende da solo. Si esce e launchd (KeepAlive) riavvia in 30 s: al
     riavvio arriva il QR, che il gestionale mostra nel banner. */
  waClient.on('disconnected', reason => {
    console.warn('⚠️  WhatsApp disconnesso:', reason, '— riavvio fra 5 s');
    waReady = false;
    segnaStato('scollegato', `WhatsApp disconnesso (${reason}): riavvio in corso, a breve il QR`)
      .catch(() => {}).finally(() => setTimeout(() => process.exit(1), 5000));
  });

  console.log('🔄 Avvio WhatsApp Web client…');
  /* Senza catch un errore di avvio (es. "Execution context was destroyed"
     quando WhatsApp Web si ricarica durante l'inject) e' un unhandled
     rejection: Node esce e cadono anche cartellini e ricevute. */
  waClient.initialize().catch(e => {
    waReady = false;
    segnaStato('errore', `WhatsApp non avviato: ${e.message}`).catch(() => {});
    console.error('❌ WhatsApp non avviato:', e.message);
    /* Rete assente all'avvio (Mac acceso prima del router): senza rete non
       girano nemmeno le stampe, quindi si esce e launchd riavvia in 30 s
       finche' la rete torna. Gli altri errori restano senza riavvio: con la
       build bloccata ogni riavvio puo' chiedere un QR nuovo. */
    if (/net::ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|CONNECTION_|ADDRESS_UNREACHABLE|NETWORK_CHANGED)/.test(e.message)) {
      console.error('   Rete assente: riavvio fra 30 s');
      setTimeout(() => process.exit(1), 30000);
      return;
    }
    console.error('   Stampe attive; per WhatsApp riavvia il server (launchctl kickstart -k gui/501/com.zerrillo.printserver)');
  });
}

/* ── Invio massivo con delay ── */
async function sendBulkWA(messages) {
  if (!waReady || !waClient) {
    console.warn('⚠️  WA non pronto — invio bulk annullato');
    return { sent: 0, failed: messages.length };
  }
  let sent = 0, failed = 0;
  for (const { telefono, messaggio } of messages) {
    const phone = formatPhone(telefono);
    if (!phone) { failed++; continue; }
    try {
      await waDelay();
      await inviaWA(phone, messaggio, 'invio massivo');
      console.log(`✅ WA bulk inviato a ${telefono}`);
      sent++;
    } catch (e) {
      console.error(`❌ WA bulk errore per ${telefono}:`, e.message);
      failed++;
    }
  }
  console.log(`📊 WA bulk completato: ${sent} inviati, ${failed} falliti`);
  return { sent, failed };
}

/* Stop pulito (launchctl / kill): si chiude Chrome per bene, cosi' la
   sessione WhatsApp salvata in .wwebjs_auth arriva integra su disco e al
   riavvio non serve un QR nuovo. */
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`⏹️  ${sig}: chiusura pulita del client WhatsApp…`);
    const fine = () => process.exit(0);
    setTimeout(fine, 8000).unref();
    (waClient ? waClient.destroy() : Promise.resolve()).catch(() => {}).finally(fine);
  });
}

module.exports = { initWABot, isWAReady: () => waReady, sendBulkWA };
