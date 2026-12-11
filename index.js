const baileys = require('@whiskeysockets/baileys');
const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason } = baileys;
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');

const settings = require('./settings');
const handleMessage = require('./handlers/message');

const SESSION_FOLDER = './session2';
const ACCOUNTS_DIR = './accounts';
const MODE_FILE = './mode.json';

const accountSockets = new Map();
const startingAccounts = new Set();
const intentionalLogout = new Set();
const pairingJobs = new Map();

function digits(value = '') {
  return value.split('@')[0].split(':')[0].replace(/\D/g, '');
}

function normalizeJid(jid = '') {
  return jid.split(':')[0];
}

function getMode() {
  try {
    const data = JSON.parse(fs.readFileSync(MODE_FILE, 'utf8'));
    return data.mode === 'private' ? 'private' : 'public';
  } catch {
    return 'public';
  }
}

function saveMode(mode) {
  fs.writeFileSync(MODE_FILE, JSON.stringify({ mode }, null, 2));
}

function getText(message) {
  let msg = message.message;
  if (!msg) return '';

  while (
    msg.ephemeralMessage ||
    msg.viewOnceMessage ||
    msg.viewOnceMessageV2
  ) {
    msg =
      msg.ephemeralMessage?.message ||
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message;
  }

  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ''
  ).trim();
}

function accountFolder(number) {
  return path.join(ACCOUNTS_DIR, number);
}

function validNumber(number) {
  return /^254[17]\d{8}$/.test(number);
}

function waitForQR(sock) {
  return new Promise((resolve, reject) => {
    let finished = false;

    const timer = setTimeout(() => {
      finish(new Error('Timed out waiting for WhatsApp pairing QR.'));
    }, 30000);

    function finish(error, qr) {
      if (finished) return;

      finished = true;
      clearTimeout(timer);
      sock.ev.off('connection.update', listener);

      if (error) reject(error);
      else resolve(qr);
    }

    function listener(update) {
      if (update.qr) {
        finish(null, update.qr);
      }

      if (update.connection === 'close') {
        finish(new Error('WhatsApp closed before pairing was ready.'));
      }
    }

    sock.ev.on('connection.update', listener);
  });
}

function attachAccountEvents(sock, number) {
  sock.ev.on('creds.update', sock.saveCreds);

  sock.ev.on('connection.update', update => {
    const { connection, lastDisconnect } = update;

    if (connection === 'connecting') {
      console.log(`⏳ Connecting account +${number}...`);
    }

    if (connection === 'open') {
      const job = pairingJobs.get(number);
      if (job) {
        job.stopped = true;
        pairingJobs.delete(number);
      }

      console.log(`✅ Account connected: +${number}`);
      console.log('WhatsApp ID:', sock.user?.id);
    }

    if (connection === 'close') {
      const job = pairingJobs.get(number);
      if (job) {
        job.stopped = true;
        pairingJobs.delete(number);
      }

      const code = lastDisconnect?.error?.output?.statusCode;

      console.log(`⚠️ Account +${number} disconnected:`, code);

      accountSockets.delete(number);

      if (
        !intentionalLogout.has(number) &&
        code !== DisconnectReason.loggedOut &&
        sock.authState?.creds?.registered
      ) {
        console.log(`🔄 Reconnecting +${number} in 5 seconds...`);

        setTimeout(() => {
          startSavedAccount(number).catch(console.error);
        }, 5000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      try {
        if (!message.message) continue;
        await handleMessage(sock, message);
      } catch (error) {
        console.error(`Message error on +${number}:`, error);
      }
    }
  });
}

function createAccountSocket(state, saveCreds, number) {
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Mac OS', 'Chrome', '1.0.0']
  });

  sock.saveCreds = saveCreds;
  sock.authState = state;

  accountSockets.set(number, sock);
  attachAccountEvents(sock, number);

  return sock;
}


async function pairAccount(number, notifyAdmin) {
  if (accountSockets.has(number)) return { status: 'already' };
  if (startingAccounts.has(number)) return { status: 'busy' };

  startingAccounts.add(number);
  let sock;

  try {
    const folder = accountFolder(number);
    fs.mkdirSync(folder, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(folder);

    if (state.creds.registered) {
      await startSavedAccount(number);
      return { status: 'already' };
    }

    sock = createAccountSocket(state, saveCreds, number);

    console.log(`Preparing pairing for +${number}...`);
    console.log('Waiting for WhatsApp pairing QR event...');

    // Wait for the socket to reach the pairing stage.
    await waitForQR(sock);

    if (state.creds.registered || sock.user) {
      return { status: 'already' };
    }

    const code = await sock.requestPairingCode(number);

    console.log(`Pairing code for +${number}: ${code}`);

    const job = { stopped: false };
    pairingJobs.set(number, job);

    // Refresh five times, 15 seconds apart.
    void (async () => {
      try {
        for (let attempt = 1; attempt <= 5; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 15000));

          if (job.stopped || state.creds.registered || sock.user) return;

          const newCode = await sock.requestPairingCode(number);

          if (job.stopped || state.creds.registered || sock.user) return;

          console.log(`Pairing refresh ${attempt}/5 for +${number}: ${newCode}`);

          if (notifyAdmin) {
            try {
              await notifyAdmin(newCode, attempt, null);
            } catch (error) {
              console.error('Could not send refreshed code:', error);
            }
          }
        }

        // Give the fifth code another 15 seconds to be entered.
        await new Promise(resolve => setTimeout(resolve, 15000));

        if (job.stopped || state.creds.registered || sock.user) return;

        if (notifyAdmin) {
          try {
            await notifyAdmin(null, 5, new Error(
              'Five refreshes completed. Start .pair again if the account has not linked.'
            ));
          } catch (error) {
            console.error('Could not send final pairing notice:', error);
          }
        }

        accountSockets.delete(number);

        try {
          sock.end(new Error('Pairing refresh limit reached'));
        } catch {}

      } catch (error) {
        console.error(`Pairing refresh error for +${number}:`, error);

        if (notifyAdmin && !job.stopped) {
          try {
            await notifyAdmin(null, 0, error);
          } catch {}
        }

        accountSockets.delete(number);

        try {
          sock.end(new Error('Pairing refresh failed'));
        } catch {}

      } finally {
        if (pairingJobs.get(number) === job) {
          pairingJobs.delete(number);
        }
      }
    })();

    return { status: 'generated', code };

  } catch (error) {
    console.error(`Pairing error for +${number}:`, error);

    if (sock) {
      accountSockets.delete(number);
      try {
        sock.end(new Error('Pairing failed'));
      } catch {}
    }

    return { status: 'error' };

  } finally {
    startingAccounts.delete(number);
  }
}

async function startSavedAccount(number) {
  if (accountSockets.has(number)) return;

  const folder = accountFolder(number);

  if (!fs.existsSync(folder)) return;

  const { state, saveCreds } = await useMultiFileAuthState(folder);

  if (!state.creds.registered) return;

  const sock = createAccountSocket(state, saveCreds, number);

  console.log(`📱 Restoring account +${number}...`);

  return sock;
}

async function restoreAccounts() {
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });

  const folders = fs.readdirSync(ACCOUNTS_DIR, {
    withFileTypes: true
  });

  for (const item of folders) {
    if (!item.isDirectory()) continue;

    const number = item.name;

    if (!validNumber(number)) continue;

    try {
      await startSavedAccount(number);
    } catch (error) {
      console.error(`Could not restore +${number}:`, error);
    }
  }
}

async function unpairAccount(number) {
  const sock = accountSockets.get(number);

  if (!sock) return 'not-connected';

  try {
    intentionalLogout.add(number);

    await sock.logout();

    accountSockets.delete(number);

    const folder = accountFolder(number);
    fs.rmSync(folder, { recursive: true, force: true });

    return 'removed';

  } catch (error) {
    console.error(`Unpair error for +${number}:`, error);
    return 'error';

  } finally {
    intentionalLogout.delete(number);
  }
}

function accountList() {
  const numbers = [...accountSockets.keys()];

  if (!numbers.length) {
    return '📱 No additional accounts are currently connected.';
  }

  return (
    '📱 NOTNAICE CONNECTED ACCOUNTS\n\n' +
    `👑 Admin: +${settings.ownerNumber}\n\n` +
    numbers.map((number, index) =>
      `${index + 1}. +${number}`
    ).join('\n')
  );
}

async function handleMainMessage(sock, message) {
  if (!message.message) return;

  const jid = message.key.remoteJid || '';
  const text = getText(message);

  if (!text.startsWith(settings.prefix)) return;

  const parts = text.slice(settings.prefix.length).trim().split(/\s+/);
  const command = (parts.shift() || '').toLowerCase();

  if (!command) return;

  const ownerNumber = digits(settings.ownerNumber);
  const botNumber = digits(sock.user?.id);

  const isOwner =
    botNumber === ownerNumber &&
    message.key.fromMe === true;

  if (['pair', 'unpair', 'accounts', 'public', 'private'].includes(command)) {
    if (!isOwner) {
      await sock.sendMessage(jid, {
        text: '⛔ Only the main NOTNAICE administrator can use this command.'
      });
      return;
    }
  }

  if (command === 'pair') {
    const number = digits(parts[0] || '');

    if (!validNumber(number)) {
      await sock.sendMessage(jid, {
        text: '❌ Invalid number.\nExample: .pair 254768754633'
      });
      return;
    }

    if (number === ownerNumber) {
      await sock.sendMessage(jid, {
        text: '❌ That is the administrator number. Use a different WhatsApp account.'
      });
      return;
    }

    await sock.sendMessage(jid, {
      text:
        `⏳ Preparing +${number}...\n\n` +
        `Open WhatsApp on THAT phone → Linked devices → Link a device.\n` +
        `Choose "Link with phone number instead".`
    });

    const result = await pairAccount(number, async (newCode, attempt, error) => {
      if (error) {
        await sock.sendMessage(jid, {
          text: `⚠️ Pairing for +${number} stopped.\n${error.message}`
        });
        return;
      }

      const formatted = newCode.length === 8
        ? `${newCode.slice(0, 4)}-${newCode.slice(4)}`
        : newCode;

      await sock.sendMessage(jid, {
        text:
          `♻️ *NOTNAICE NEW PAIRING CODE — ${attempt}/5*\n\n` +
          `📱 +${number}\n` +
          `🔑 *${formatted}*\n\n` +
          `Enter this latest code on the other phone.\n` +
          `🛡️ Never share this code.`
      });
    });

    if (result.status === 'generated') {
      const formatted =
        result.code.length === 8
          ? `${result.code.slice(0, 4)}-${result.code.slice(4)}`
          : result.code;

      await sock.sendMessage(jid, {
        text:
          `🔐 *NOTNAICE PAIR WITH CODE*\n\n` +
          `📱 +${number}\n` +
          `🔑 *${formatted}*\n\n` +
          `1️⃣ Open WhatsApp on that phone.\n` +
          `2️⃣ Go to Linked devices → Link a device.\n` +
          `3️⃣ Choose Link with phone number.\n` +
          `4️⃣ Enter the code now.\n\n` +
          `♻️ Expired? Send .pair ${number}\n` +
          `🛡️ Never share this code.`
      });

    } else {
      const replies = {
        already: `ℹ️ +${number} is already connected or registered.`,
        busy: `⏳ Pairing for +${number} is already in progress.`,
        error: `❌ Could not generate a pairing code for +${number}. Check the Termux error log.`
      };

      await sock.sendMessage(jid, {
        text: replies[result.status] || '❌ Pairing failed.'
      });
    }

    return;
  }

  if (command === 'unpair') {
    const number = digits(parts[0] || '');

    if (!validNumber(number) || number === ownerNumber) {
      await sock.sendMessage(jid, {
        text: '❌ Provide a valid additional account number.\nExample: .unpair 254768754633'
      });
      return;
    }

    const result = await unpairAccount(number);

    const replies = {
      removed: `✅ Account +${number} has been disconnected from NOTNAICE.`,
      'not-connected': `ℹ️ +${number} is not currently connected. If it is still linked, remove it from that phone's Linked devices.`,
      error: `❌ Could not disconnect +${number}. Check Termux.`
    };

    await sock.sendMessage(jid, {
      text: replies[result] || '❌ Unpair failed.'
    });

    return;
  }

  if (command === 'accounts') {
    await sock.sendMessage(jid, {
      text: accountList()
    });
    return;
  }

  if (command === 'public' || command === 'private') {
    saveMode(command);

    await sock.sendMessage(jid, {
      text: command === 'public'
        ? '🌍 NOTNAICE is now in PUBLIC mode.'
        : '🔒 NOTNAICE is now in PRIVATE mode.'
    });

    console.log(`🔐 Mode changed to ${command.toUpperCase()}`);
    return;
  }

  if (getMode() === 'private' && !isOwner) {
    await sock.sendMessage(jid, {
      text: '🔒 NOTNAICE is currently in PRIVATE mode.'
    });
    return;
  }

  await handleMessage(sock, message);
}

async function startBot() {
  fs.mkdirSync(SESSION_FOLDER, { recursive: true });

  console.log('\n🤖 Starting NOTNAICE...');
  console.log('👑 Main administrator:', settings.ownerNumber);

  const { state, saveCreds } =
    await useMultiFileAuthState(SESSION_FOLDER);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['NOTNAICE', 'Chrome', '1.0.0']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', update => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n📱 NOTNAICE ADMIN PAIRING QR');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'connecting') {
      console.log('⏳ NOTNAICE connecting...');
    }

    if (connection === 'open') {
      console.log('\n✅ NOTNAICE CONNECTED!');
      console.log('WhatsApp ID:', sock.user?.id);
      console.log('Bot:', settings.botName);
      console.log('Owner:', settings.ownerNumber);
      console.log('Prefix:', settings.prefix);
      console.log('Mode:', getMode().toUpperCase());

      restoreAccounts().catch(console.error);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;

      console.log('⚠️ Main connection closed:', code);

      if (code === DisconnectReason.loggedOut) {
        console.log('❌ Main account logged out. Pair it again.');
      } else {
        console.log('🔄 Reconnecting main account in 5 seconds...');
        setTimeout(() => startBot().catch(console.error), 5000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const message of messages) {
      try {
        await handleMainMessage(sock, message);
      } catch (error) {
        console.error('❌ Main message error:', error);
      }
    }
  });

  return sock;
}

startBot().catch(console.error);
