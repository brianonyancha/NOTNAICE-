const baileys = require('@whiskeysockets/baileys');
const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason } = baileys;
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');

const settings = require('./settings');
const routeMessage = require('./handlers/router');
const { attachUpgradeEvents } = require('./lib/upgrade');

const SESSION_FOLDER = './session2';
const ACCOUNTS_DIR = './accounts';
const MODE_FILE = './mode.json';

const accountSockets = new Map();
const startingAccounts = new Set();
const intentionalLogout = new Set();
const pairingJobs = new Map();
const pendingRemovals = new Map();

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

const STATUS_SETTINGS_FILE = './status-settings.json';

function getStatusSettings() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_SETTINGS_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function isAutoStatusEnabled(sock) {
  const number = digits(sock.user?.id || '');
  if (!number) return true;
  return getStatusSettings()[number] !== false;
}

function setAutoStatusEnabled(sock, enabled) {
  const number = digits(sock.user?.id || '');
  if (!number) throw new Error('Connected account number unavailable');

  const data = getStatusSettings();
  data[number] = enabled;
  fs.writeFileSync(STATUS_SETTINGS_FILE, JSON.stringify(data, null, 2));
}

async function handleAutoStatusCommand(sock, message) {
  if (!message?.message) return false;

  const text = getText(message);
  const prefix = settings.prefix || '.';

  if (!text.startsWith(prefix)) return false;

  const parts = text.slice(prefix.length).trim().split(/\s+/);
  const command = (parts.shift() || '').toLowerCase();

  if (command !== 'autostatus') return false;

  // Only the WhatsApp account connected to this socket may control itself.
  // Ignore commands received from other WhatsApp accounts.
  if (message.key?.fromMe !== true) return true;

  const jid = message.key.remoteJid;
  const choice = (parts[0] || '').toLowerCase();
  const number = digits(sock.user?.id || '');

  if (!number) {
    await sock.sendMessage(jid, {
      text: '❌ Could not identify this connected account.'
    }, { quoted: message });
    return true;
  }

  if (choice === 'on') {
    setAutoStatusEnabled(sock, true);
    await sock.sendMessage(jid, {
      text: `✅ Automatic status viewing is ON for +${number}.`
    }, { quoted: message });
  } else if (choice === 'off') {
    setAutoStatusEnabled(sock, false);
    await sock.sendMessage(jid, {
      text: `⏸️ Automatic status viewing is OFF for +${number}.`
    }, { quoted: message });
  } else {
    const enabled = isAutoStatusEnabled(sock);
    await sock.sendMessage(jid, {
      text: `📱 Account: +${number}\n👁️ Automatic status viewing: ${enabled ? 'ON' : 'OFF'}\n\nCommands:\n.autostatus on\n.autostatus off\n.autostatus`
    }, { quoted: message });
  }

  return true;
}
async function handleStatusUpdate(sock, message) {
  const key = message?.key;

  if (key?.remoteJid !== 'status@broadcast') return false;
  if (key.fromMe) return true;
  if (!isAutoStatusEnabled(sock)) return true;

  try {
    await sock.readMessages([key]);
    console.log(
      `👁️ Status viewed by +${digits(sock.user?.id || '')}`
    );
  } catch (error) {
    console.error('Status viewing error:', error.message);
  }

  return true;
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
      const isMainAccount =
        digits(number) === digits(settings.ownerNumber);

      const permanentlyLoggedOut =
        Number(code) === 401 ||
        Number(code) === Number(DisconnectReason.loggedOut);

      if (permanentlyLoggedOut && !isMainAccount) {
        const folder = accountFolder(number);

        try {
          fs.rmSync(folder, {
            recursive: true,
            force: true
          });

          console.log(
            `🧹 Permanently logged-out secondary account +${number} removed with its session.`
          );
        } catch (cleanupError) {
          console.error(
            `Could not remove session for +${number}:`,
            cleanupError
          );
        }
      }


      if (
        !intentionalLogout.has(number) &&
        !permanentlyLoggedOut &&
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
        if (await handleStatusUpdate(sock, message)) continue;
        if (await handleAutoStatusCommand(sock, message)) continue;
        if (!message.message) continue;

        const incomingText = getText(message);
        const prefix = settings.prefix || '.';
        const adminOnlyCommands = [
          'pair', 'pairqr', 'unpair', 'removeaccount',
          'confirmremove', 'cancelremove', 'accountstatus',
          'accounts', 'public', 'private'
        ];

        if (incomingText.startsWith(prefix)) {
          const parts = incomingText.slice(prefix.length).trim().split(/\s+/);
          const command = (parts.shift() || '').toLowerCase();

          if (adminOnlyCommands.includes(command)) {
            const senderJid = message.key.participant ||
              (message.key.fromMe ? sock.user?.id : message.key.remoteJid);
            const senderNumber = digits(senderJid || '');
            const ownerNumber = digits(settings.ownerNumber);

            await sock.sendMessage(
              message.key.remoteJid,
              {
                text: senderNumber === ownerNumber
                  ? '🔐 Please use the main NOTNAICE account for management commands.'
                  : '⛔ Only the main NOTNAICE administrator can use this command.'
              },
              { quoted: message }
            );
            continue;
          }
        }

        await routeMessage(sock, message);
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


async function pairAccountQR(number, notifyAdmin) {
  if (accountSockets.has(number)) return { status: 'already' };
  if (startingAccounts.has(number)) return { status: 'busy' };

  startingAccounts.add(number);

  let sock;
  let job;

  try {
    const folder = accountFolder(number);
    fs.mkdirSync(folder, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(folder);

    if (state.creds.registered) {
      await startSavedAccount(number);
      return { status: 'already' };
    }

    sock = createAccountSocket(state, saveCreds, number);

    let timer;
    let qrCount = 0;
    let firstSettled = false;
    let resolveFirst;
    let rejectFirst;

    const firstQR = new Promise((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    });

    function settleFirst(error, result) {
      if (firstSettled) return;
      firstSettled = true;
      if (error) rejectFirst(error);
      else resolveFirst(result);
    }

    job = { stopped: false, cleanup: null };
    pairingJobs.set(number, job);

    function cleanup() {
      if (timer) clearTimeout(timer);
      sock.ev.off('connection.update', listener);

      if (pairingJobs.get(number) === job) {
        pairingJobs.delete(number);
      }
    }

    job.cleanup = cleanup;

    const listener = async update => {
      if (update.qr && !job.stopped) {
        try {
          qrCount++;

          const image = await QRCode.toBuffer(update.qr, {
            type: 'png',
            width: 500,
            margin: 3
          });

          if (job.stopped) return;

          await notifyAdmin(image, qrCount, null, 'qr');

          settleFirst(null, { status: 'generated' });
        } catch (error) {
          settleFirst(error);
          console.error('QR image generation/send error:', error);
        }
      }

      if (update.connection === 'open') {
        cleanup();

        const linkedNumber = digits(sock.user?.id);

        if (linkedNumber !== number) {
          job.stopped = true;
          accountSockets.delete(number);
          intentionalLogout.add(number);

          try {
            await sock.logout();
          } catch (error) {
            console.error('Could not log out mismatched QR account:', error);
          }

          fs.rmSync(folder, { recursive: true, force: true });
          intentionalLogout.delete(number);

          const error = new Error(
            'The QR code was scanned by a different number. Expected +' +
            number + ', but received +' + (linkedNumber || 'unknown') +
            '. The mismatched session was removed.'
          );

          settleFirst(error);
          try {
            await notifyAdmin(null, 0, error);
          } catch {}
          return;
        }

        settleFirst(null, { status: 'connected' });

        try {
          await notifyAdmin(null, 0, null, 'connected');
        } catch (error) {
          console.error('Could not send QR connection notice:', error);
        }
      }

      if (update.connection === 'close') {
        cleanup();

        const error = new Error(
          'QR pairing connection closed. Start .pairqr again if needed.'
        );

        settleFirst(error);

        if (firstSettled && qrCount > 0) {
          try {
            await notifyAdmin(null, 0, error);
          } catch {}
        }
      }
    };

    sock.ev.on('connection.update', listener);

    timer = setTimeout(async () => {
      if (job.stopped) return;

      job.stopped = true;
      cleanup();
      accountSockets.delete(number);
      intentionalLogout.add(number);

      try {
        sock.end(new Error('QR pairing timed out'));
      } catch {}

      setTimeout(() => intentionalLogout.delete(number), 10000);

      const error = new Error(
        'QR pairing expired after two minutes. Start .pairqr ' +
        number + ' again.'
      );

      settleFirst(error);

      try {
        await notifyAdmin(null, 0, error);
      } catch {}
    }, 120000);

    const result = await firstQR;

    if (result.status === 'generated') {
      return { status: 'generated' };
    }

    return result;

  } catch (error) {
    console.error(`QR pairing error for +${number}:`, error);

    if (job?.cleanup) job.cleanup();

    if (sock && !sock.user) {
      accountSockets.delete(number);
      intentionalLogout.add(number);

      try {
        sock.end(new Error('QR pairing failed'));
      } catch {}

      setTimeout(() => intentionalLogout.delete(number), 10000);
    }

    return { status: 'error', message: error.message };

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
  if (!validNumber(number)) return 'invalid';
  if (number === digits(settings.ownerNumber)) return 'protected';

  const accountsRoot = path.resolve(ACCOUNTS_DIR);
  const folder = path.resolve(ACCOUNTS_DIR, number);

  if (!folder.startsWith(accountsRoot + path.sep)) return 'error';

  const sock = accountSockets.get(number);
  const job = pairingJobs.get(number);

  if (!sock && !fs.existsSync(folder) && !job) return 'not-found';

  intentionalLogout.add(number);

  try {
    if (job) {
      job.stopped = true;
      pairingJobs.delete(number);
    }

    if (sock) {
      try {
        await sock.logout();
      } catch (error) {
        console.log(
          `⚠️ Remote logout failed for +${number}; continuing local cleanup.`,
          error.message || error
        );
      }
    }

    accountSockets.delete(number);
    startingAccounts.delete(number);

    fs.rmSync(folder, { recursive: true, force: true });

    console.log(`🧹 Account +${number} removed by administrator.`);
    return 'removed';
  } catch (error) {
    console.error(`Account removal error for +${number}:`, error);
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

function accountStatus() {
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });

  const folders = fs.readdirSync(ACCOUNTS_DIR, {
    withFileTypes: true
  });

  const validAccounts = [];
  const invalidFolders = [];

  for (const item of folders) {
    if (!item.isDirectory()) continue;

    if (!validNumber(item.name)) {
      invalidFolders.push(item.name);
      continue;
    }

    validAccounts.push(item.name);
  }

  const lines = [
    '📊 NOTNAICE ACCOUNT STATUS',
    '',
    `👑 Admin: +${digits(settings.ownerNumber)}`,
    ''
  ];

  if (!validAccounts.length) {
    lines.push('No saved secondary accounts.');
  } else {
    for (const number of validAccounts) {
      const connected = accountSockets.has(number);
      lines.push(
        `${connected ? '🟢 CONNECTED' : '🟡 SAVED / OFFLINE'}  +${number}`
      );
    }
  }

  lines.push('');
  lines.push(`📱 Connected: ${validAccounts.filter(n => accountSockets.has(n)).length}`);
  lines.push(`💾 Saved sessions: ${validAccounts.length}`);

  if (invalidFolders.length) {
    lines.push('');
    lines.push('⚠️ Invalid account folders (not automatically deleted):');
    for (const folder of invalidFolders) {
      lines.push(`• ${folder}`);
    }
  }

  return lines.join('\n');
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

  const senderJid = message.key.participant ||
    (message.key.fromMe ? sock.user?.id : jid);

  const isOwner =
    botNumber === ownerNumber &&
    digits(senderJid || '') === ownerNumber;

  if (['pair', 'pairqr', 'unpair', 'removeaccount', 'confirmremove', 'cancelremove', 'accountstatus', 'accounts', 'public', 'private'].includes(command)) {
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


  if (command === 'pairqr') {
    const number = digits(parts[0] || '');

    if (!validNumber(number)) {
      await sock.sendMessage(jid, {
        text: '❌ Invalid number.\\nExample: .pairqr 254768754633'
      });
      return;
    }

    if (number === ownerNumber) {
      await sock.sendMessage(jid, {
        text: '❌ The administrator account cannot be paired as a secondary account.'
      });
      return;
    }

    await sock.sendMessage(jid, {
      text:
        `📸 Preparing QR pairing for +${number}...\\n\\n` +
        'Open WhatsApp on that phone and go to Linked devices → Link a device.\\n' +
        'Keep the QR image private and scan it only with the intended phone.'
    });

    const result = await pairAccountQR(number, async (qrBuffer, attempt, error, status) => {
      if (status === 'connected') {
        await sock.sendMessage(jid, {
          text: `✅ QR pairing successful! +${number} is now connected to NOTNAICE.`
        });
        return;
      }

      if (error) {
        await sock.sendMessage(jid, {
          text: `⚠️ QR pairing for +${number} stopped.\\n${error.message}`
        });
        return;
      }

      if (qrBuffer) {
        await sock.sendMessage(jid, {
          image: qrBuffer,
          mimetype: 'image/png',
          caption:
            `🔐 NOTNAICE QR PAIRING\\n\\n` +
            `📱 Account: +${number}\\n` +
            `♻️ QR refresh: ${attempt}\\n\\n` +
            'Scan this QR from Linked devices on the intended phone.\\n' +
            'Do not forward or share this QR image.'
        });
      }
    });

    if (result.status === 'generated') {
      await sock.sendMessage(jid, {
        text:
          `📷 QR code sent for +${number}.\\n\\n` +
          'Scan the latest QR image using WhatsApp → Linked devices → Link a device.'
      });
    } else if (result.status === 'already') {
      await sock.sendMessage(jid, {
        text: `ℹ️ +${number} is already registered or connected.`
      });
    } else if (result.status === 'busy') {
      await sock.sendMessage(jid, {
        text: `⏳ A pairing process for +${number} is already running.`
      });
    } else if (result.status === 'error') {
      await sock.sendMessage(jid, {
        text: `❌ Could not start QR pairing for +${number}. ${result.message || 'Check the Termux logs.'}`
      });
    }

    return;
  }

  if (command === 'unpair' || command === 'removeaccount') {
    const number = digits(parts[0] || '');

    if (!validNumber(number) || number === ownerNumber) {
      await sock.sendMessage(jid, {
        text: '❌ Provide a valid secondary account number.\\nExample: .removeaccount 254768754633'
      });
      return;
    }

    if (
      !accountSockets.has(number) &&
      !fs.existsSync(accountFolder(number)) &&
      !pairingJobs.has(number)
    ) {
      await sock.sendMessage(jid, {
        text: `ℹ️ No saved or connected NOTNAICE session was found for +${number}.`
      });
      return;
    }

    pendingRemovals.set(jid, {
      number,
      expiresAt: Date.now() + 60000
    });

    await sock.sendMessage(jid, {
      text:
        `⚠️ ACCOUNT REMOVAL CONFIRMATION\\n\\n` +
        `Account: +${number}\\n\\n` +
        'This will remove its NOTNAICE session.\\n' +
        'To proceed, send: .confirmremove\\n' +
        'To cancel, send: .cancelremove\\n\\n' +
        '⏳ This request expires in 60 seconds.'
    });
    return;
  }

  if (command === 'confirmremove') {
    const pending = pendingRemovals.get(jid);

    if (!pending) {
      await sock.sendMessage(jid, {
        text: 'ℹ️ No pending account removal. Send .removeaccount NUMBER first.'
      });
      return;
    }

    if (Date.now() > pending.expiresAt) {
      pendingRemovals.delete(jid);
      await sock.sendMessage(jid, {
        text: '⌛ Removal confirmation expired. Request removal again if needed.'
      });
      return;
    }

    pendingRemovals.delete(jid);

    const number = pending.number;
    const result = await unpairAccount(number);

    const replies = {
      removed:
        `✅ Account +${number} has been removed from NOTNAICE.\\nIts local session folder has been deleted.`,
      'not-found':
        `ℹ️ No saved or connected session was found for +${number}.`,
      protected:
        '⛔ The main administrator account is protected.',
      invalid:
        '❌ Invalid account number.',
      error:
        `❌ Could not completely remove +${number}. Check the Termux logs.`
    };

    await sock.sendMessage(jid, {
      text: replies[result] || '❌ Account removal failed.'
    });
    return;
  }

  if (command === 'cancelremove') {
    if (!pendingRemovals.has(jid)) {
      await sock.sendMessage(jid, {
        text: 'ℹ️ There is no pending account removal to cancel.'
      });
      return;
    }

    const pending = pendingRemovals.get(jid);
    pendingRemovals.delete(jid);

    await sock.sendMessage(jid, {
      text: `✅ Removal of +${pending.number} cancelled. The account was not deleted.`
    });
    return;
  }

  if (command === 'accountstatus') {
    await sock.sendMessage(jid, {
      text: accountStatus()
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

  await routeMessage(sock, message);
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

  attachUpgradeEvents(sock);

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
        if (await handleStatusUpdate(sock, message)) continue;
        if (await handleAutoStatusCommand(sock, message)) continue;
        await handleMainMessage(sock, message);
      } catch (error) {
        console.error('❌ Main message error:', error);
      }
    }
  });

  return sock;
}

startBot().catch(console.error);
