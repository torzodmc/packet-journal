import { Recorder, RecorderOptions } from './index'

/**
 * Mineflayer plugin factory.
 *
 *   const packetJournal = require('packet-journal/mineflayer')
 *   bot.loadPlugin(packetJournal({ outDir: './journals' }))
 *   bot.journal?.mark('step-1')
 */
declare function packetJournal(options?: RecorderOptions): (
  bot: {
    _client?: unknown
    journal?: Recorder | null
    username?: string
    options?: { brand?: string }
    once?: (event: string, listener: (...args: any[]) => void) => unknown
    on?: (event: string, listener: (...args: any[]) => void) => unknown
  },
  botOptions?: { brand?: string }
) => Recorder | void

declare namespace packetJournal {
  export { Recorder, RecorderOptions }
  export const plugin: typeof packetJournal
}

export = packetJournal
