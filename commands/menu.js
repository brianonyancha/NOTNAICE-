const settings = require('../settings');

function getMenu() {
  const p = settings.prefix || '.';

  return `
╭━━━━━━━━━━━━━━━━━━━━━━╮
       🤖 NOTNAICE BOT
╰━━━━━━━━━━━━━━━━━━━━━━╯
👑 Owner: ${settings.ownerName}
⚡ Prefix: ${p}
📡 Status: Online

╭━━〔 GENERAL 〕━━╮
┃ ${p}menu
┃ ${p}help
┃ ${p}ping
┃ ${p}alive
┃ ${p}info
┃ ${p}owner
┃ ${p}uptime
┃ ${p}version
┃ ${p}support
╰━━━━━━━━━━━━━━━━━━╯

╭━━〔 GROUP MANAGEMENT 〕━━╮
┃ ${p}kick
┃ ${p}add
┃ ${p}promote
┃ ${p}demote
┃ ${p}tagall
┃ ${p}hidetag
┃ ${p}groupinfo
┃ ${p}admins
┃ ${p}members
┃ ${p}link
┃ ${p}revoke
┃ ${p}close
┃ ${p}open
╰━━━━━━━━━━━━━━━━━━━━━━╯

╭━━〔 FUN & ENTERTAINMENT 〕━━╮
┃ ${p}joke
┃ ${p}fact
┃ ${p}quote
┃ ${p}flip
┃ ${p}roll
┃ ${p}8ball
┃ ${p}compliment
┃ ${p}truth
┃ ${p}dare
┃ ${p}ship
╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯

╭━━〔 UTILITIES 〕━━╮
┃ ${p}calc
┃ ${p}time
┃ ${p}date
┃ ${p}password
┃ ${p}base64
┃ ${p}binary
┃ ${p}unit
┃ ${p}read
┃ ${p}qr
╰━━━━━━━━━━━━━━━━━━╯

╭━━〔 SYSTEM INFORMATION 〕━━╮
┃ ${p}system
┃ ${p}node
┃ ${p}memory
┃ ${p}cpu
╰━━━━━━━━━━━━━━━━━━━━━━╯

╭━━〔 VIEW-ONCE PRIVACY 〕━━╮
┃ ${p}vv
┃ ${p}viewonce
╰━━━━━━━━━━━━━━━━━━━━━━╯

╭━━━━━━━━━━━━━━━━━━━━━━╮
       ⚡ POWERED BY NOTNAICE
       👑 ${settings.ownerName}
╰━━━━━━━━━━━━━━━━━━━━━━╯

Use ${p}help <command> for command guidance.
`;
}

module.exports = getMenu;
