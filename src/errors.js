'use strict'

class PacketJournalError extends Error {
  constructor (message, code) {
    super(message)
    this.name = 'PacketJournalError'
    this.code = code
  }
}

class ConfigError extends PacketJournalError {
  constructor (message) {
    super(message, 'ERR_PACKET_JOURNAL_CONFIG')
    this.name = 'ConfigError'
  }
}

class AlreadyAttachedError extends PacketJournalError {
  constructor (message) {
    super(message || 'This recorder is already attached to a client', 'ERR_PACKET_JOURNAL_ATTACHED')
    this.name = 'AlreadyAttachedError'
  }
}

class ProtocolUnknownError extends PacketJournalError {
  constructor (message) {
    super(message || 'Could not determine the protocol version for this client', 'ERR_PACKET_JOURNAL_PROTOCOL_UNKNOWN')
    this.name = 'ProtocolUnknownError'
  }
}

module.exports = {
  PacketJournalError,
  ConfigError,
  AlreadyAttachedError,
  ProtocolUnknownError
}
