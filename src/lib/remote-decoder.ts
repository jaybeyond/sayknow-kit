/**
 * Viewer-side WebCodecs H.264 decoder controller (§3.6):
 * - Parses raw `Channel` binary messages (`0x01 StreamConfig`, `0x02 Frame`).
 * - Serializes async `VideoDecoder.isConfigSupported` / `configure` / `decode`
 *   operations so frames arriving right after a config never race.
 * - Holds at most 1 future-epoch key frame when `0x02` arrives before `0x01`.
 * - Sends at most one `keyframe_epoch` request per epoch via `remote_stream_control`.
 * - Batches `remote_ack(seq)` once per animation frame and closes every `VideoFrame`
 *   immediately in `finally`.
 */

export const IPC_KIND_STREAM_CONFIG = 0x01
export const IPC_KIND_FRAME = 0x02

export type ParsedStreamConfig = {
  kind: "config"
  epoch: number
  width: number
  height: number
  monitorId: string
  codec: string
  avcc: Uint8Array
}

export type ParsedVideoFrame = {
  kind: "frame"
  seq: number
  epoch: number
  key: boolean
  ptsUs: number
  data: Uint8Array
}

export type ParsedIpcMessage = ParsedStreamConfig | ParsedVideoFrame

const textDecoder = new TextDecoder()

export function parseIpcMessage(input: ArrayBuffer | Uint8Array): ParsedIpcMessage | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < 1) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kind = bytes[0]

  if (kind === IPC_KIND_STREAM_CONFIG) {
    if (bytes.byteLength < 11) return null
    const epoch = view.getUint32(1, false)
    const width = view.getUint16(5, false)
    const height = view.getUint16(7, false)
    const idLen = bytes[9]
    const idStart = 10
    const idEnd = idStart + idLen
    if (idEnd + 1 > bytes.byteLength) return null
    const monitorId = textDecoder.decode(bytes.subarray(idStart, idEnd))
    const codecLen = bytes[idEnd]
    const codecStart = idEnd + 1
    const codecEnd = codecStart + codecLen
    if (codecEnd > bytes.byteLength) return null
    const codec = textDecoder.decode(bytes.subarray(codecStart, codecEnd))
    const avcc = bytes.slice(codecEnd)
    return { kind: "config", epoch, width, height, monitorId, codec, avcc }
  }

  if (kind === IPC_KIND_FRAME) {
    if (bytes.byteLength < 18) return null
    const seq = view.getUint32(1, false)
    const epoch = view.getUint32(5, false)
    const key = bytes[9] !== 0
    const ptsHi = view.getUint32(10, false)
    const ptsLo = view.getUint32(14, false)
    const ptsUs = ptsHi * 0x1_0000_0000 + ptsLo
    const data = bytes.subarray(18)
    return { kind: "frame", seq, epoch, key, ptsUs, data }
  }

  return null
}

export type DecoderStats = {
  fps: number
  width: number
  height: number
  codec: string
  epoch: number
  droppedFrames: number
  decodedFrames: number
  lastSeq: number
}

export type VideoDecoderLike = {
  readonly state: string
  configure(config: VideoDecoderConfig): void
  decode(chunk: EncodedVideoChunk): void
  reset(): void
  close(): void
}

export type VideoDecoderFactory = {
  isConfigSupported(config: VideoDecoderConfig): Promise<{ supported?: boolean }>
  create(init: {
    output: (frame: VideoFrame) => void
    error: (err: unknown) => void
  }): VideoDecoderLike
  createChunk(init: EncodedVideoChunkInit): EncodedVideoChunk
}

export const browserVideoDecoderFactory: VideoDecoderFactory = {
  isConfigSupported: async (config) => {
    if (typeof VideoDecoder !== "function") {
      return { supported: false }
    }
    return VideoDecoder.isConfigSupported(config)
  },
  create: (init) => new VideoDecoder(init),
  createChunk: (init) => new EncodedVideoChunk(init),
}

export type StreamControlCommand = {
  paused?: boolean
  keyframe_epoch?: number
}

export type RemoteDecoderOptions = {
  factory?: VideoDecoderFactory
  onFrame: (frame: VideoFrame) => void
  onAck: (seq: number) => void
  onStreamControl: (cmd: StreamControlCommand) => void
  onConfig?: (cfg: ParsedStreamConfig) => void
  onStats?: (stats: DecoderStats) => void
  onUnsupported?: (codec: string) => void
  scheduleRaf?: (cb: () => void) => number
  cancelRaf?: (id: number) => void
}

export class RemoteVideoDecoder {
  private readonly factory: VideoDecoderFactory
  private readonly opts: RemoteDecoderOptions
  private decoder: VideoDecoderLike | null = null
  private activeEpoch = 0
  private configured = false
  private lastDecoderConfig: VideoDecoderConfig | null = null
  private decodedKeyInEpoch = false
  private paused = false
  private closed = false
  private heldFutureKey: ParsedVideoFrame | null = null
  private readonly requestedKeyframeEpochs = new Set<number>()
  private serial: Promise<void> = Promise.resolve()

  private width = 0
  private height = 0
  private codec = ""
  private decodedFrames = 0
  private droppedFrames = 0
  private lastSeq = 0
  private pendingAckSeq = 0
  private lastSentAckSeq = 0
  private rafId: number | null = null
  private fpsWindowStart = 0
  private fpsWindowCount = 0
  private currentFps = 0

  constructor(opts: RemoteDecoderOptions) {
    this.opts = opts
    this.factory = opts.factory ?? browserVideoDecoderFactory
  }

  enqueue(input: ArrayBuffer | Uint8Array): Promise<void> {
    if (this.closed) return Promise.resolve()
    // Copy incoming buffer before async queue turn in case IPC reuses it.
    const raw = input instanceof Uint8Array ? input.slice() : new Uint8Array(input.slice(0))
    const msg = parseIpcMessage(raw)
    if (!msg) return Promise.resolve()
    this.serial = this.serial.then(() => this.handleMessage(msg)).catch(() => {})
    return this.serial
  }

  setPaused(paused: boolean) {
    if (this.closed || this.paused === paused) return
    this.paused = paused
    if (!paused) {
      this.decodedKeyInEpoch = false
    }
    this.opts.onStreamControl({ paused })
  }

  stats(): DecoderStats {
    return {
      fps: this.currentFps,
      width: this.width,
      height: this.height,
      codec: this.codec,
      epoch: this.activeEpoch,
      droppedFrames: this.droppedFrames,
      decodedFrames: this.decodedFrames,
      lastSeq: this.lastSeq,
    }
  }

  close() {
    this.closed = true
    this.heldFutureKey = null
    if (this.rafId !== null) {
      const cancel = this.opts.cancelRaf ?? ((id) => cancelAnimationFrame(id))
      cancel(this.rafId)
      this.rafId = null
    }
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close()
      } catch {
        // Ignore teardown errors.
      }
      this.decoder = null
    }
  }

  private ensureDecoder(): VideoDecoderLike {
    if (this.decoder && this.decoder.state !== "closed") return this.decoder
    this.decoder = this.factory.create({
      output: (frame) => {
        try {
          if (!this.closed) {
            this.opts.onFrame(frame)
            this.recordDecodedFrame()
          }
        } finally {
          frame.close()
        }
      },
      error: () => {
        if (this.closed) return
        this.decodedKeyInEpoch = false
        this.recoverDecoderAfterReset()
        if (this.activeEpoch > 0) {
          this.requestKeyframeOnce(this.activeEpoch)
        }
      },
    })
    return this.decoder
  }

  private async handleMessage(msg: ParsedIpcMessage): Promise<void> {
    if (this.closed) return
    if (msg.kind === "config") {
      await this.applyConfig(msg)
    } else {
      this.handleFrame(msg)
    }
  }

  private async applyConfig(cfg: ParsedStreamConfig): Promise<void> {
    if (cfg.epoch < this.activeEpoch) return
    this.activeEpoch = cfg.epoch
    this.width = cfg.width
    this.height = cfg.height
    this.codec = cfg.codec
    this.decodedKeyInEpoch = false
    this.requestedKeyframeEpochs.delete(cfg.epoch)
    this.opts.onConfig?.(cfg)

    const decoderConfig: VideoDecoderConfig = {
      codec: cfg.codec,
      description: cfg.avcc,
      optimizeForLatency: true,
    }
    let support: { supported?: boolean }
    try {
      support = await this.factory.isConfigSupported(decoderConfig)
    } catch {
      support = { supported: false }
    }
    if (this.closed) return
    if (!support?.supported) {
      this.configured = false
      this.opts.onUnsupported?.(cfg.codec)
      return
    }

    const dec = this.ensureDecoder()
    if (dec.state === "configured") {
      dec.reset()
    }
    dec.configure(decoderConfig)
    this.lastDecoderConfig = decoderConfig
    this.configured = true

    if (this.heldFutureKey && this.heldFutureKey.epoch === cfg.epoch) {
      const held = this.heldFutureKey
      this.heldFutureKey = null
      this.decodeNow(held)
    } else if (this.heldFutureKey && this.heldFutureKey.epoch < cfg.epoch) {
      this.heldFutureKey = null
    }
  }

  private handleFrame(frame: ParsedVideoFrame) {
    if (this.paused) {
      this.droppedFrames += 1
      return
    }
    if (frame.epoch < this.activeEpoch) {
      this.droppedFrames += 1
      return
    }
    if (frame.epoch > this.activeEpoch) {
      // Hold at most 1 future-epoch key frame until its 0x01 StreamConfig arrives.
      if (frame.key) {
        this.heldFutureKey = frame
      } else {
        this.droppedFrames += 1
      }
      return
    }
    if (!this.configured) {
      if (frame.key) this.heldFutureKey = frame
      else this.droppedFrames += 1
      return
    }
    if (!this.decodedKeyInEpoch && !frame.key) {
      this.droppedFrames += 1
      this.requestKeyframeOnce(frame.epoch)
      return
    }
    this.decodeNow(frame)
  }

  private decodeNow(frame: ParsedVideoFrame) {
    const dec = this.ensureDecoder()
    if (dec.state !== "configured") {
      this.droppedFrames += 1
      this.requestKeyframeOnce(frame.epoch)
      return
    }
    try {
      const chunk = this.factory.createChunk({
        type: frame.key ? "key" : "delta",
        timestamp: frame.ptsUs,
        data: frame.data,
      })
      dec.decode(chunk)
      if (frame.key) {
        this.decodedKeyInEpoch = true
        this.requestedKeyframeEpochs.delete(frame.epoch)
      }
      this.lastSeq = frame.seq
      this.scheduleAck(frame.seq)
    } catch {
      this.droppedFrames += 1
      this.decodedKeyInEpoch = false
      this.recoverDecoderAfterReset()
      this.requestKeyframeOnce(frame.epoch)
    }
  }

  private recoverDecoderAfterReset() {
    this.configured = false
    try {
      if (this.decoder && this.decoder.state !== "closed") {
        this.decoder.reset()
      }
    } catch {
      this.decoder = null
    }
    if (this.lastDecoderConfig) {
      try {
        const dec = this.ensureDecoder()
        dec.configure(this.lastDecoderConfig)
        this.configured = true
      } catch {
        this.configured = false
      }
    }
  }

  private requestKeyframeOnce(epoch: number) {
    if (this.requestedKeyframeEpochs.has(epoch)) return
    this.requestedKeyframeEpochs.add(epoch)
    this.opts.onStreamControl({ keyframe_epoch: epoch })
  }

  private scheduleAck(seq: number) {
    if (seq > this.pendingAckSeq) this.pendingAckSeq = seq
    if (this.rafId !== null) return
    const raf = this.opts.scheduleRaf ?? ((cb) => requestAnimationFrame(cb))
    this.rafId = raf(() => {
      this.rafId = null
      if (this.closed) return
      if (this.pendingAckSeq > this.lastSentAckSeq) {
        this.lastSentAckSeq = this.pendingAckSeq
        this.opts.onAck(this.lastSentAckSeq)
      }
    })
  }

  private recordDecodedFrame() {
    this.decodedFrames += 1
    const now = performance.now()
    if (this.fpsWindowStart === 0) this.fpsWindowStart = now
    this.fpsWindowCount += 1
    const elapsed = now - this.fpsWindowStart
    if (elapsed >= 1000) {
      this.currentFps = Math.round((this.fpsWindowCount * 1000) / elapsed)
      this.fpsWindowStart = now
      this.fpsWindowCount = 0
      this.opts.onStats?.(this.stats())
    }
  }
}
