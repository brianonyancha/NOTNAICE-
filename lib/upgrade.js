require('dotenv').config();

const fs = require('fs');
const path = require('path');
const settings = require('../settings');

const CONFIG_DIR = path.join(__dirname, '../data');
const CONFIG_FILE = path.join(CONFIG_DIR, 'upgrade.json');

const DEFAULTS = {
  autoStatus: false,
  welcome: true,
  goodbye: true
};

function config() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });

  try {
    return {
      ...DEFAULTS,
      ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    };
  } catch {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULTS, null, 2));
    return { ...DEFAULTS };
  }
}

function saveConfig(value) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(value, null, 2));
}

function digits(value = '') {
  return String(value).split('@')[0].split(':')[0].replace(/\D/g, '');
}

function messageText(message) {
  let content = message.message;
  if (!content) return '';

  while (content.ephemeralMessage) {
    content = content.ephemeralMessage.message;
  }

  if (
    content.viewOnceMessage ||
    content.viewOnceMessageV2 ||
    content.viewOnceMessageV2Extension
  ) return '';

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    ''
  ).trim();
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function askAI(question) {
  const key = process.env.AI_API_KEY;
  if (!key) {
    return '🤖 AI is not configured yet.\n\nSet AI_API_KEY in your private .env file to activate the assistant.';
  }

  const base = (process.env.AI_BASE_URL || 'https://api.openai.com/v1')
    .replace(/\/+$/, '');

  const model = process.env.AI_MODEL || 'gpt-4o-mini';

  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content: 'You are NOTNAICE, a helpful WhatsApp assistant. Be accurate, friendly and concise.'
        },
        { role: 'user', content: question }
      ],
      temperature: 0.7,
      max_tokens: 700
    }),
    signal: AbortSignal.timeout(45000)
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error?.message || `AI service returned ${response.status}`);
  }

  return data.choices?.[0]?.message?.content?.trim() ||
    'The AI service returned an empty response.';
}

async function downloadDirect(sock, jid, url, quoted) {
  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Please provide a valid HTTPS media link.');
  }

  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.hostname === 'localhost' ||
    parsed.hostname.endsWith('.localhost') ||
    parsed.hostname.endsWith('.local') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(parsed.hostname)
  ) {
    throw new Error('Only public HTTPS media links are supported.');
  }

  const response = await fetch(parsed.href, {
    redirect: 'error',
    signal: AbortSignal.timeout(30000)
  });

  if (!response.ok) {
    throw new Error(`Download failed: HTTP ${response.status}`);
  }

  const type = (response.headers.get('content-type') || '')
    .split(';')[0].trim().toLowerCase();

  const allowed = [
    'image/jpeg', 'image/png', 'image/webp',
    'video/mp4', 'audio/mpeg', 'audio/ogg'
  ];

  if (!allowed.includes(type)) {
    throw new Error('Unsupported media type. Use JPEG, PNG, WebP, MP4, MP3 or OGG.');
  }

  const length = Number(response.headers.get('content-length') || 0);

  if (length > 15 * 1024 * 1024) {
    throw new Error('The file is larger than the 15 MB limit.');
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  if (!buffer.length || buffer.length > 15 * 1024 * 1024) {
    throw new Error('The downloaded file is empty or exceeds 15 MB.');
  }

  let payload;

  if (type.startsWith('image/')) {
    payload = { image: buffer, mimetype: type };
  } else if (type.startsWith('video/')) {
    payload = { video: buffer, mimetype: type };
  } else {
    payload = { audio: buffer, mimetype: type };
  }

  await sock.sendMessage(jid, payload, { quoted });
}

async function handleUpgrade(sock, message) {
  const text = messageText(message);
  const prefix = settings.prefix || '.';

  if (!text.startsWith(prefix)) return false;

  const parts = text.slice(prefix.length).trim().split(/\s+/);
  const command = (parts.shift() || '').toLowerCase();
  const args = parts;

  const jid = message.key.remoteJid;
  const ownerNumber = digits(settings.ownerNumber);
  const botNumber = digits(sock.user?.id);
  const isOwner =
    botNumber === ownerNumber &&
    message.key.fromMe === true;

  const reply = async value => {
    await sock.sendMessage(jid, {
      text: String(value)
    }, { quoted: message });
  };

  const ownerOnly = async () => {
    if (isOwner) return true;
    await reply('⛔ Only the NOTNAICE owner can use this command.');
    return false;
  };

  switch (command) {
    case 'ai':
    case 'ask':
    case 'chat': {
      const question = args.join(' ');

      if (!question) {
        await reply(`🤖 Example: ${prefix}ai Explain how solar panels work.`);
        return true;
      }

      await reply('🤖 NOTNAICE AI is thinking...');

      try {
        const answer = await askAI(question);
        await reply(`🤖 NOTNAICE AI\n\n${answer}`);
      } catch (error) {
        console.error('AI error:', error.message);
        await reply(`❌ AI request failed: ${error.message}`);
      }

      return true;
    }

    case 'autostatus': {
      if (!await ownerOnly()) return true;

      const option = (args[0] || 'status').toLowerCase();
      const current = config();

      if (option === 'on') {
        current.autoStatus = true;
        saveConfig(current);
        await reply('✅ Automatic status viewing is ON. NOTNAICE will mark delivered statuses as read while this account is online.');
      } else if (option === 'off') {
        current.autoStatus = false;
        saveConfig(current);
        await reply('🔕 Automatic status viewing is OFF.');
      } else {
        await reply(`📱 Automatic status viewing: ${current.autoStatus ? 'ON' : 'OFF'}\n\nUse ${prefix}autostatus on or ${prefix}autostatus off.`);
      }

      return true;
    }

    case 'welcome':
    case 'goodbye': {
      if (!await ownerOnly()) return true;

      const option = (args[0] || '').toLowerCase();

      if (!['on', 'off'].includes(option)) {
        await reply(`Use ${prefix}${command} on or ${prefix}${command} off.`);
        return true;
      }

      const current = config();
      current[command] = option === 'on';
      saveConfig(current);

      await reply(`✅ Group ${command} messages are now ${option.toUpperCase()}.`);
      return true;
    }

    case 'broadcast': {
      if (!await ownerOnly()) return true;

      if ((args[0] || '').toLowerCase() !== 'confirm' || args.length < 2) {
        await reply(
          `📢 BROADCAST\n\n` +
          `Send to up to 10 groups where this account is a member.\n` +
          `Use:\n${prefix}broadcast confirm Your announcement here`
        );
        return true;
      }

      if (typeof sock.groupFetchAllParticipating !== 'function') {
        await reply('❌ This WhatsApp connection does not support group listing.');
        return true;
      }

      const announcement = args.slice(1).join(' ');

      try {
        const groups = await sock.groupFetchAllParticipating();
        const ids = Object.keys(groups).slice(0, 10);

        if (!ids.length) {
          await reply('No groups are available for broadcasting.');
          return true;
        }

        let sent = 0;

        for (const groupId of ids) {
          try {
            await sock.sendMessage(groupId, {
              text: `📢 ANNOUNCEMENT\n\n${announcement}`
            });
            sent++;
            await wait(3500);
          } catch (error) {
            console.error('Broadcast failed for a group:', error.message);
          }
        }

        await reply(`✅ Broadcast finished.\nSent successfully: ${sent}\nGroups attempted: ${ids.length}`);
      } catch (error) {
        await reply(`❌ Broadcast failed: ${error.message}`);
      }

      return true;
    }

    case 'download':
    case 'dl': {
      const url = args[0];

      if (!url) {
        await reply(`Usage: ${prefix}download https://example.com/media.mp4`);
        return true;
      }

      await reply('⬇️ Checking and downloading your media link...');

      try {
        await downloadDirect(sock, jid, url, message);
      } catch (error) {
        await reply(`❌ ${error.message}`);
      }

      return true;
    }

    default:
      return false;
  }
}

function attachUpgradeEvents(sock) {
  sock.ev.on('messages.upsert', async ({ messages }) => {
    const current = config();

    if (!current.autoStatus || typeof sock.readMessages !== 'function') return;

    for (const message of messages || []) {
      if (
        message.key?.remoteJid !== 'status@broadcast' ||
        message.key?.fromMe ||
        !message.message
      ) continue;

      try {
        await sock.readMessages([message.key]);
      } catch (error) {
        console.error('Status read error:', error.message);
      }
    }
  });

  sock.ev.on('group-participants.update', async update => {
    const current = config();

    if (!update.id || !Array.isArray(update.participants)) return;

    let text = '';

    if (update.action === 'add' && current.welcome) {
      text = '👋 Welcome to the group! Please introduce yourself and follow the group rules.';
    } else if (
      ['remove', 'leave'].includes(update.action) &&
      current.goodbye
    ) {
      text = '👋 A member has left the group. We wish them well!';
    }

    if (!text) return;

    try {
      await sock.sendMessage(update.id, {
        text,
        mentions: update.participants
      });
    } catch (error) {
      console.error('Welcome/goodbye error:', error.message);
    }
  });
}

module.exports = {
  handleUpgrade,
  attachUpgradeEvents
};
