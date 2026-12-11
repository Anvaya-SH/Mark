/**
 * AudioWorklet processor that captures microphone audio, resamples to 24kHz,
 * and converts Float32 samples to Int16 PCM for the dictation STT stream.
 *
 * Runs on the audio rendering thread for low-latency, glitch-free capture.
 *
 * A `{type: 'flush'}` message from the session posts the samples captured
 * since the last full frame as one short frame, then `{type: 'flushed'}`, so
 * a stop keeps the audio the buffer was still holding.
 */
class AudioCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this._bufferSize = 2048
    this._buffer = new Float32Array(this._bufferSize)
    this._writeIndex = 0
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'flush') this._flush()
    }
  }

  /**
   * Resample the first `length` samples from the browser's native sample rate
   * to 24000 Hz using linear interpolation, then convert Float32 [-1, 1] to
   * Int16. Samples past `length` are left over from an earlier frame.
   */
  _resampleAndConvert(float32, length, inputRate) {
    const outputRate = 24000
    const ratio = inputRate / outputRate
    const outputLength = Math.floor(length / ratio)
    const int16 = new Int16Array(outputLength)

    for (let i = 0; i < outputLength; i++) {
      const srcIndex = i * ratio
      const low = Math.floor(srcIndex)
      const high = Math.min(low + 1, length - 1)
      const frac = srcIndex - low
      const sample = float32[low] + frac * (float32[high] - float32[low])
      // Clamp to [-1, 1] then scale to Int16 range
      const clamped = Math.max(-1, Math.min(1, sample))
      int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff
    }

    return int16
  }

  /** Posts the partly filled buffer, when it resamples to any audio, then
   *  reports the flush done. */
  _flush() {
    if (this._writeIndex > 0) {
      const int16 = this._resampleAndConvert(this._buffer, this._writeIndex, sampleRate)
      if (int16.length > 0) this.port.postMessage(int16)
      this._writeIndex = 0
    }
    this.port.postMessage({ type: 'flushed' })
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || !input[0]) return true

    const channelData = input[0] // mono channel

    for (let i = 0; i < channelData.length; i++) {
      this._buffer[this._writeIndex++] = channelData[i]

      if (this._writeIndex >= this._bufferSize) {
        const int16 = this._resampleAndConvert(this._buffer, this._bufferSize, sampleRate)
        this.port.postMessage(int16)
        this._writeIndex = 0
      }
    }

    return true
  }
}

registerProcessor('audio-capture-processor', AudioCaptureProcessor)
