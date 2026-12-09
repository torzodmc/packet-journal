'use strict'

const { Recorder } = require('./recorder')

/**
 * Mineflayer plugin factory:
 *
 *   const packetJournal = require('packet-journal/mineflayer')
 *   bot.loadPlugin(packetJournal({ outDir: './journals' }))
 *   bot.journal.mark('step-1')
 */
function packetJournal (options = {}) {
  return function inject (bot, botOptions) {
    if (bot.journal) return

    const client = bot._client
    if (!client) {
      throw new Error('packet-journal needs bot._client; load the plugin after createBot()')
    }

    const clientOptions = client.options || {}
    const merged = {
      ...options,
      username: options.username ?? bot.username ?? clientOptions.username,
      clientBrand: options.clientBrand ?? bot.options?.brand ?? botOptions?.brand ?? clientOptions.brand,
      server: options.server ?? {
        host: clientOptions.host ?? null,
        port: clientOptions.port ?? null
      }
    }

    const recorder = new Recorder(merged)
    recorder.attach(client)
    bot.journal = recorder

    const close = () => {
      recorder.close('bot_end').catch(err => recorder.reportError(err))
    }

    if (typeof bot.once === 'function') bot.once('end', close)

    recorder.once('close', () => {
      if (bot.journal === recorder) bot.journal = null
    })

    return recorder
  }
}

module.exports = packetJournal
module.exports.plugin = packetJournal
