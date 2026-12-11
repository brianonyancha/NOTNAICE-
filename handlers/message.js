const settings = require('../settings');
const getMenu = require('../commands/menu');
const os = require('os');
const crypto = require('crypto');

function normalizeJid(jid = '') {
  return jid.split(':')[0];
}

function unwrapMessage(content) {
  let msg = content;
  while (msg && (msg.ephemeralMessage || msg.viewOnceMessage || msg.viewOnceMessageV2 || msg.viewOnceMessageV2Extension)) {
    msg = msg.ephemeralMessage?.message ||
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.viewOnceMessageV2Extension?.message;
  }
  return msg || {};
}

function extractText(content) {
  const msg = unwrapMessage(content);
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ''
  ).trim();
}

function getText(message) {
  return extractText(message.message);
}

function getTarget(message, args) {
  const context = unwrapMessage(message.message).extendedTextMessage?.contextInfo;
  const mentioned = context?.mentionedJid || [];

  if (mentioned.length) return mentioned[0];

  if (context?.participant && !args.length) {
    return context.participant;
  }

  if (args[0]) {
    const number = args[0].replace(/\D/g, '');
    if (number.length >= 7) return number + '@s.whatsapp.net';
  }

  return null;
}

function kenyaTime() {
  return new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(new Date());
}

function kenyaDate() {
  return new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }).format(new Date());
}

async function handleMessage(sock, message) {
  try {
    if (!message.message) return;

    const jid = message.key.remoteJid;
    const botJid = normalizeJid(sock.user?.id || '');
    const sender = message.key.participant || jid;
    const text = getText(message);
    const prefix = settings.prefix || '.';

    if (!text.startsWith(prefix)) return;

    const parts = text.slice(prefix.length).trim().split(/\s+/);
    const command = (parts.shift() || '').toLowerCase();
    const args = parts;

    if (!command) return;

    const reply = async (response, extra = {}) => {
      try {
        return await sock.sendMessage(
          jid,
          { text: String(response), ...extra },
          { quoted: message }
        );
      } catch (error) {
        console.error('Reply error:', error);
        return null;
      }
    };

    const isGroup = jid.endsWith('@g.us');
    const ownerNumber = (settings.ownerNumber || '').replace(/\D/g, '');
    const senderNumber = sender.split('@')[0].split(':')[0];
    const isOwner = Boolean(ownerNumber) && senderNumber === ownerNumber;

    let metadata = null;
    let participants = [];

    if (isGroup) {
      try {
        metadata = await sock.groupMetadata(jid);
        participants = metadata.participants || [];
      } catch (error) {
        console.log('Group metadata unavailable:', error.message);
      }
    }

    const senderParticipant = participants.find(
      p => normalizeJid(p.id) === normalizeJid(sender)
    );

    const botParticipant = participants.find(
      p => normalizeJid(p.id) === botJid
    );

    const isAdmin = Boolean(
      senderParticipant?.admin === 'admin' ||
      senderParticipant?.admin === 'superadmin'
    );

    const botIsAdmin = Boolean(
      botParticipant?.admin === 'admin' ||
      botParticipant?.admin === 'superadmin'
    );

    const requireGroup = async () => {
      if (!isGroup) {
        await reply('❌ This command only works in groups.');
        return false;
      }
      return true;
    };

    const requireAdmin = async () => {
      if (!await requireGroup()) return false;

      if (!isAdmin && !isOwner) {
        await reply('❌ Only group admins can use this command.');
        return false;
      }

      if (!botIsAdmin) {
        await reply('❌ Please make NOTNAICE a group admin first.');
        return false;
      }

      return true;
    };

    const target = getTarget(message, args);

    switch (command) {
      // GENERAL
      case 'menu':
      case 'help':
        await reply(getMenu());
        break;

      case 'ping':
        await reply('🏓 Pong! NOTNAICE is online and responding.');
        break;

      case 'alive':
        await reply(
          `🤖 ${settings.botName}\n` +
          `✅ Status: Online\n` +
          `👑 Owner: ${settings.ownerName}\n` +
          `⚡ Prefix: ${prefix}`
        );
        break;

      case 'info':
        await reply(
          `🤖 BOT INFORMATION\n\n` +
          `Name: ${settings.botName}\n` +
          `Owner: ${settings.ownerName}\n` +
          `Prefix: ${prefix}\n` +
          `Library: Baileys\nPlatform: WhatsApp`
        );
        break;

      case 'owner':
        await reply(
          `👑 BOT OWNER\n${settings.ownerName}\n${settings.ownerNumber}`
        );
        break;

      case 'uptime':
      case 'runtime': {
        const seconds = Math.floor(process.uptime());
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = seconds % 60;

        await reply(
          `⏱️ NOTNAICE UPTIME\n${days} days, ${hours} hours, ` +
          `${minutes} minutes, ${secs} seconds`
        );
        break;
      }

      case 'version':
        await reply('🤖 NOTNAICE version 1.0.0\nPowered by Baileys.');
        break;

      case 'support':
        await reply('📩 Contact the bot owner for support.');
        break;

      // FUN
      case 'joke':
        await reply('😂 Why did the computer go to the doctor? Because it had a virus!');
        break;

      case 'fact':
        await reply('🧠 A day on Venus is longer than its year.');
        break;

      case 'quote':
        await reply('✨ "Great things are done by a series of small things brought together." — Vincent van Gogh');
        break;

      case 'flip':
        await reply('🪙 ' + (Math.random() < 0.5 ? 'Heads' : 'Tails'));
        break;

      case 'roll':
        await reply('🎲 You rolled: ' + (Math.floor(Math.random() * 6) + 1));
        break;

      case '8ball': {
        const answers = [
          'Yes, definitely! ✅',
          'No, not today. ❌',
          'Maybe. 🤔',
          'Ask again later. 🔮',
          'The signs look good. ✨'
        ];
        await reply('🔮 ' + answers[Math.floor(Math.random() * answers.length)]);
        break;
      }

      case 'compliment':
        await reply('🌟 You are amazing. Keep believing in yourself!');
        break;

      case 'truth':
        await reply('💬 Truth: What is one thing you have never told anyone?');
        break;

      case 'dare':
        await reply('🔥 Dare: Send someone a genuine compliment today!');
        break;

      case 'ship':
        await reply('❤️ Compatibility score: ' + Math.floor(Math.random() * 101) + '%');
        break;

      // CALCULATOR
      case 'calc': {
        const expression = args.join(' ');

        if (!expression) {
          await reply(`Example: ${prefix}calc 20+10`);
          break;
        }

        if (!/^[0-9+\-*/().%\s]+$/.test(expression)) {
          await reply('❌ Invalid mathematical expression.');
          break;
        }

        try {
          const math = require('mathjs');
          const result = math.evaluate(expression);

          if (typeof result !== 'number' || !Number.isFinite(result)) {
            await reply('❌ Invalid calculation.');
          } else {
            await reply(`🧮 ${expression} = ${result}`);
          }
        } catch {
          await reply('❌ Could not calculate that expression.');
        }
        break;
      }

      // TIME AND DATE
      case 'time':
        await reply(`🕒 Current Kenya time: ${kenyaTime()}`);
        break;

      case 'date':
        await reply(`📅 Today in Kenya: ${kenyaDate()}`);
        break;

      // PASSWORD GENERATOR
      case 'password': {
        const length = Number(args[0] || 16);

        if (!Number.isInteger(length) || length < 8 || length > 64) {
          await reply(`Use ${prefix}password 16 (length must be 8–64).`);
          break;
        }

        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?';
        const bytes = crypto.randomBytes(length);
        let password = '';

        for (let i = 0; i < length; i++) {
          password += chars[bytes[i] % chars.length];
        }

        await reply(`🔐 Generated password (${length} characters):\n${password}\n\nKeep it private and store it securely.`);
        break;
      }

      // BASE64
      case 'base64': {
        const action = (args.shift() || 'encode').toLowerCase();
        const value = args.join(' ');

        if (!value) {
          await reply(`Usage:\n${prefix}base64 encode Hello world\n${prefix}base64 decode SGVsbG8=`);
          break;
        }

        try {
          if (action === 'encode') {
            await reply(Buffer.from(value, 'utf8').toString('base64'));
          } else if (action === 'decode') {
            if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('Invalid Base64');
            await reply(Buffer.from(value, 'base64').toString('utf8'));
          } else {
            await reply(`Use ${prefix}base64 encode or ${prefix}base64 decode.`);
          }
        } catch {
          await reply('❌ Invalid Base64 input.');
        }
        break;
      }

      // BINARY
      case 'binary': {
        const action = (args.shift() || 'encode').toLowerCase();
        const value = args.join(' ');

        if (!value) {
          await reply(`Usage:\n${prefix}binary encode Hello\n${prefix}binary decode 01001000 01101001`);
          break;
        }

        if (action === 'encode') {
          const result = [...Buffer.from(value, 'utf8')]
            .map(byte => byte.toString(2).padStart(8, '0'))
            .join(' ');
          await reply(result);
        } else if (action === 'decode') {
          const groups = value.trim().split(/\s+/);
          if (!groups.every(group => /^[01]{8}$/.test(group))) {
            await reply('❌ Supply binary bytes in groups of 8 bits.');
            break;
          }
          const result = Buffer.from(groups.map(group => parseInt(group, 2))).toString('utf8');
          await reply(result);
        } else {
          await reply(`Use ${prefix}binary encode or ${prefix}binary decode.`);
        }
        break;
      }

      // BASIC UNIT CONVERTER
      case 'unit': {
        if (args.length !== 2) {
          await reply(`Examples:\n${prefix}unit 1 km\n${prefix}unit 25 c\n${prefix}unit 5 kg`);
          break;
        }

        const value = Number(args[0]);
        const unit = args[1].toLowerCase();

        if (!Number.isFinite(value)) {
          await reply('❌ Enter a valid number.');
          break;
        }

        const conversions = {
          km: `${value} km = ${value * 1000} metres`,
          m: `${value} m = ${value / 1000} kilometres`,
          cm: `${value} cm = ${value / 100} metres`,
          kg: `${value} kg = ${value * 1000} grams`,
          g: `${value} g = ${value / 1000} kilograms`,
          lb: `${value} lb = ${(value * 0.45359237).toFixed(4)} kilograms`,
          c: `${value} °C = ${(value * 9 / 5 + 32).toFixed(2)} °F`,
          f: `${value} °F = ${((value - 32) * 5 / 9).toFixed(2)} °C`,
          l: `${value} litres = ${value * 1000} millilitres`,
          ml: `${value} ml = ${value / 1000} litres`
        };

        await reply(conversions[unit] || '❌ Supported units: km, m, cm, kg, g, lb, c, f, l, ml.');
        break;
      }

      // READ REPLIED-TO TEXT
      case 'read': {
        const context = unwrapMessage(message.message).extendedTextMessage?.contextInfo;
        const quoted = context?.quotedMessage;

        if (!quoted) {
          await reply(`Reply to a text message with ${prefix}read.`);
          break;
        }

        const quotedText = extractText(quoted);
        await reply(quotedText ? `📖 Replied message:\n${quotedText}` : '❌ The quoted message does not contain readable text.');
        break;
      }

      // SYSTEM INFORMATION
      case 'system': {
        const total = os.totalmem();
        const free = os.freemem();
        await reply(
          `🖥️ NOTNAICE SYSTEM\n\n` +
          `OS: ${os.type()} ${os.release()}\n` +
          `Platform: ${os.platform()}\n` +
          `Architecture: ${os.arch()}\n` +
          `CPU cores: ${os.cpus().length}\n` +
          `RAM total: ${(total / 1024 ** 3).toFixed(2)} GB\n` +
          `RAM free: ${(free / 1024 ** 3).toFixed(2)} GB`
        );
        break;
      }

      case 'node':
        await reply(`🟢 Node.js: ${process.version}\nPlatform: ${process.platform}\nArchitecture: ${process.arch}`);
        break;

      case 'memory': {
        const used = process.memoryUsage();
        await reply(
          `🧠 BOT MEMORY\n\n` +
          `RSS: ${(used.rss / 1024 / 1024).toFixed(2)} MB\n` +
          `Heap used: ${(used.heapUsed / 1024 / 1024).toFixed(2)} MB\n` +
          `Heap total: ${(used.heapTotal / 1024 / 1024).toFixed(2)} MB`
        );
        break;
      }

      case 'cpu': {
        const cpus = os.cpus();
        await reply(
          `⚙️ CPU INFORMATION\n\n` +
          `Model: ${cpus[0]?.model || 'Unknown'}\n` +
          `Cores: ${cpus.length}\n` +
          `Architecture: ${os.arch()}`
        );
        break;
      }

      // VIEW-ONCE PRIVACY
      case 'vv':
      case 'viewonce':
        await reply(
          '🔐 VIEW-ONCE PRIVACY\n\n' +
          'WhatsApp view-once messages are designed to protect the sender’s privacy. ' +
          'NOTNAICE will not secretly bypass that protection or retain another person’s private media.\n\n' +
          'Ask the sender to share the photo or video normally if you need to keep it.'
        );
        break;

      // GROUP INFORMATION
      case 'groupinfo':
        if (!await requireGroup()) break;
        await reply(
          `👥 GROUP INFORMATION\n\n` +
          `Name: ${metadata?.subject || 'Unknown'}\n` +
          `Members: ${participants.length}\n` +
          `Admins: ${participants.filter(p => p.admin).length}\n` +
          `Group ID: ${jid}`
        );
        break;

      case 'admins':
        if (!await requireGroup()) break;
        await reply(
          '👑 GROUP ADMINS\n\n' +
          participants.filter(p => p.admin)
            .map(p => `@${p.id.split('@')[0]}`).join('\n'),
          { mentions: participants.filter(p => p.admin).map(p => p.id) }
        );
        break;

      case 'members':
        if (!await requireGroup()) break;
        await reply(`👥 Total group members: ${participants.length}`);
        break;

      case 'link':
        if (!await requireGroup()) break;
        try {
          const code = await sock.groupInviteCode(jid);
          await reply(`🔗 Group invite link:\nhttps://chat.whatsapp.com/${code}`);
        } catch {
          await reply('❌ Could not get the group link. Check bot permissions.');
        }
        break;

      case 'revoke':
        if (!await requireAdmin()) break;
        try {
          await sock.groupRevokeInvite(jid);
          await reply('✅ Group invite link has been reset.');
        } catch {
          await reply('❌ Could not reset the invite link.');
        }
        break;

      // GROUP ADMIN ACTIONS
      case 'kick':
      case 'add':
      case 'promote':
      case 'demote': {
        if (!await requireAdmin()) break;

        if (!target) {
          await reply(`❌ Mention a member or provide their number.\nExample: ${prefix}${command} 2547XXXXXXXX`);
          break;
        }

        const action = {
          kick: 'remove',
          add: 'add',
          promote: 'promote',
          demote: 'demote'
        }[command];

        try {
          await sock.groupParticipantsUpdate(jid, [target], action);
          await reply(`✅ ${command.toUpperCase()} request completed for @${target.split('@')[0]}.`, {
            mentions: [target]
          });
        } catch (error) {
          console.error('Group action error:', error);
          await reply('❌ Action failed. Check the number and bot admin permissions.');
        }
        break;
      }

      case 'tagall':
      case 'hidetag': {
        if (!await requireAdmin()) break;
        const mentions = participants.map(p => p.id);
        const messageText = args.join(' ') || '📢 Attention everyone!';

        await sock.sendMessage(jid, {
          text: `${command === 'tagall' ? '📢 NOTNAICE TAG ALL\n\n' : ''}${messageText}`,
          mentions
        }, { quoted: message });
        break;
      }

      case 'close':
      case 'open': {
        if (!await requireAdmin()) break;

        try {
          await sock.groupSettingUpdate(
            jid,
            command === 'close' ? 'announcement' : 'not_announcement'
          );

          await reply(
            command === 'close'
              ? '🔒 Group closed. Only admins can send messages.'
              : '🔓 Group opened. All members can send messages.'
          );
        } catch {
          await reply('❌ Could not change group settings.');
        }
        break;
      }

      default:
        await reply(
          `❓ Unknown or unavailable command: ${command}\n` +
          `Type ${prefix}menu to see installed commands.`
        );
    }
  } catch (error) {
    console.error('❌ MESSAGE HANDLER ERROR:', error);
  }
}

module.exports = handleMessage;
