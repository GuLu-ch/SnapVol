/** Error types shared by the audio backends and the worker. */

export class AudioBackendError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'AudioBackendError';
  }
}

export class AudioUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'AudioUnavailableError';
  }
}
