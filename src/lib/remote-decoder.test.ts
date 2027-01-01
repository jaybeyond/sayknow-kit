import { describe, expect, it, vi } from "vitest"
import {
  browserVideoDecoderFactory,
  IPC_KIND_FRAME,
  IPC_KIND_STREAM_CONFIG,
  parseIpcMessage,
  RemoteVideoDecoder,
  type VideoDecoderFactory,
  type VideoDecoderLike,
} from "./remote-decoder"

function encodeConfig(
  epoch: number,
  w: number,
  h: number,
  monitorId: string,
  codec: string,
  avcc: Uint8Array,
): Uint8Array {
  const idBytes = new TextEncoder().encode(monitorId)
  const codecBytes = new TextEncoder().encode(codec)
  const buf = new Uint8Array(1 + 4 + 2 + 2 + 1 + idBytes.length + 1 + codecBytes.length + avcc.length)
  const view = new DataView(buf.buffer)
  buf[0] = IPC_KIND_STREAM_CONFIG
  view.setUint32(1, epoch, false)
  view.setUint16(5, w, false)
  view.setUint16(7, h, false)
  buf[9] = idBytes.length
  buf.set(idBytes, 10)
  const codecPos = 10 + idBytes.length
  buf[codecPos] = codecBytes.length
  buf.set(codecBytes, codecPos + 1)
  buf.set(avcc, codecPos + 1 + codecBytes.length)
  return buf
}

function encodeFrame(
  seq: number,
  epoch: number,
  key: boolean,
  ptsUs: number,
  data: Uint8Array,
): Uint8Array {
  const buf = new Uint8Array(18 + data.length)
  const view = new DataView(buf.buffer)
  buf[0] = IPC_KIND_FRAME
  view.setUint32(1, seq, false)
  view.setUint32(5, epoch, false)
  buf[9] = key ? 1 : 0
  view.setUint32(10, Math.floor(ptsUs / 0x1_0000_0000), false)
  view.setUint32(14, ptsUs >>> 0, false)
  buf.set(data, 18)
  return buf
}

function createMockFactory() {
  let state = "unconfigured"
  let outputCb: ((frame: VideoFrame) => void) | null = null
  let errorCb: ((err: unknown) => void) | null = null
  const configured: VideoDecoderConfig[] = []
  const decoded: EncodedVideoChunkInit[] = []
  const closedFrames: number[] = []
  let resets = 0
  let frameCounter = 0

  const decoder: VideoDecoderLike = {
    get state() {
      return state
    },
    configure(cfg) {
      state = "configured"
      configured.push(cfg)
    },
    decode(chunk) {
      const init = chunk as unknown as EncodedVideoChunkInit
      decoded.push(init)
      const id = ++frameCounter
      const fakeFrame = {
        displayWidth: 1920,
        displayHeight: 1080,
        codedWidth: 1920,
        codedHeight: 1080,
        close: () => {
          closedFrames.push(id)
        },
      } as unknown as VideoFrame
      outputCb?.(fakeFrame)
    },
    reset() {
      resets += 1
      state = "unconfigured"
    },
    close() {
      state = "closed"
    },
  }

  const factory: VideoDecoderFactory = {
    isConfigSupported: vi.fn(async () => ({ supported: true })),
    create: (init) => {
      outputCb = init.output
      errorCb = init.error
      return decoder
    },
    createChunk: (init) => init as unknown as EncodedVideoChunk,
  }

  return {
    factory,
    configured,
    decoded,
    closedFrames,
    getResets: () => resets,
    triggerError: (err: unknown) => errorCb?.(err),
  }
}

describe("RemoteVideoDecoder", () => {
  const sampleAvcc = new Uint8Array([1, 0x42, 0xc0, 0x28, 0xff, 0xe1, 0, 2, 0x67, 0x42, 1, 0, 1, 0x68])
  const sampleSlice = new Uint8Array([0, 0, 0, 2, 0x65, 0x88])

  it("parses 0x01 StreamConfig and 0x02 Frame binary IPC headers", () => {
    const cfg = parseIpcMessage(encodeConfig(3, 1920, 1080, "disp-1", "avc1.42C028", sampleAvcc))
    expect(cfg).toEqual({
      kind: "config",
      epoch: 3,
      width: 1920,
      height: 1080,
      monitorId: "disp-1",
      codec: "avc1.42C028",
      avcc: sampleAvcc,
    })

    const frm = parseIpcMessage(encodeFrame(42, 3, true, 99_999, sampleSlice))
    expect(frm).toEqual({
      kind: "frame",
      seq: 42,
      epoch: 3,
      key: true,
      ptsUs: 99_999,
      data: sampleSlice,
    })
  })

  it("decodes config -> IDR -> delta, closes every VideoFrame, and batches acks per rAF", async () => {
    const mock = createMockFactory()
    const rafQueue: (() => void)[] = []
    const acks: number[] = []
    const controls: unknown[] = []
    const rendered: VideoFrame[] = []

    const dec = new RemoteVideoDecoder({
      factory: mock.factory,
      onFrame: (f) => rendered.push(f),
      onAck: (seq) => acks.push(seq),
      onStreamControl: (cmd) => controls.push(cmd),
      scheduleRaf: (cb) => {
        rafQueue.push(cb)
        return rafQueue.length
      },
      cancelRaf: () => {},
    })

    await dec.enqueue(encodeConfig(1, 1920, 1080, "disp-1", "avc1.42C028", sampleAvcc))
    await dec.enqueue(encodeFrame(1, 1, true, 0, sampleSlice))
    await dec.enqueue(encodeFrame(2, 1, false, 33_333, sampleSlice))

    expect(mock.configured).toHaveLength(1)
    expect(mock.decoded.map((d) => d.type)).toEqual(["key", "delta"])
    expect(rendered).toHaveLength(2)
    expect(mock.closedFrames).toEqual([1, 2])
    expect(acks).toEqual([])
    expect(rafQueue).toHaveLength(1)
    rafQueue.shift()?.()
    expect(acks).toEqual([2])
    expect(controls).toEqual([])
    dec.close()
  })

  it("holds one future-epoch IDR arriving before StreamConfig and decodes it on config arrival", async () => {
    const mock = createMockFactory()
    const controls: unknown[] = []
    const dec = new RemoteVideoDecoder({
      factory: mock.factory,
      onFrame: () => {},
      onAck: () => {},
      onStreamControl: (cmd) => controls.push(cmd),
      scheduleRaf: () => 1,
      cancelRaf: () => {},
    })

    // Future epoch 2 key frame arrives BEFORE 0x01 config for epoch 2.
    await dec.enqueue(encodeFrame(10, 2, true, 1000, sampleSlice))
    expect(mock.decoded).toHaveLength(0)

    // Now epoch 2 StreamConfig arrives -> immediately decodes the held key frame!
    await dec.enqueue(encodeConfig(2, 1920, 1080, "disp-2", "avc1.42C028", sampleAvcc))
    expect(mock.decoded).toHaveLength(1)
    expect(mock.decoded[0].type).toBe("key")
    expect(controls).toEqual([])

    // Stale epoch 1 frame is dropped.
    await dec.enqueue(encodeFrame(11, 1, true, 2000, sampleSlice))
    expect(mock.decoded).toHaveLength(1)
    expect(dec.stats().droppedFrames).toBe(1)
    dec.close()
  })

  it("drops delta before keyframe and emits one-shot keyframe_epoch per epoch, plus recovers on error and pause", async () => {
    const mock = createMockFactory()
    const controls: unknown[] = []
    const dec = new RemoteVideoDecoder({
      factory: mock.factory,
      onFrame: () => {},
      onAck: () => {},
      onStreamControl: (cmd) => controls.push(cmd),
      scheduleRaf: () => 1,
      cancelRaf: () => {},
    })

    await dec.enqueue(encodeConfig(1, 1920, 1080, "disp-1", "avc1.42C028", sampleAvcc))
    await dec.enqueue(encodeFrame(1, 1, false, 0, sampleSlice))
    await dec.enqueue(encodeFrame(2, 1, false, 33_333, sampleSlice))

    // Deduped to ONE KeyframeReq for epoch 1.
    expect(mock.decoded).toHaveLength(0)
    expect(controls).toEqual([{ keyframe_epoch: 1 }])

    // Keyframe arrives -> accepted.
    await dec.enqueue(encodeFrame(3, 1, true, 66_666, sampleSlice))
    expect(mock.decoded).toHaveLength(1)

    // Decoder error -> reset + reconfigure + KeyframeReq, then same-epoch IDR recovers.
    mock.triggerError(new Error("decode fail"))
    expect(mock.getResets()).toBe(1)
    expect(controls).toEqual([{ keyframe_epoch: 1 }, { keyframe_epoch: 1 }])

    // Delta before recovery keyframe is dropped; same-epoch IDR decodes cleanly.
    await dec.enqueue(encodeFrame(4, 1, false, 80_000, sampleSlice))
    expect(mock.decoded).toHaveLength(1)
    await dec.enqueue(encodeFrame(5, 1, true, 90_000, sampleSlice))
    expect(mock.decoded).toHaveLength(2)

    // Hidden pause drops frames and forwards stream control.
    dec.setPaused(true)
    await dec.enqueue(encodeFrame(6, 1, true, 99_999, sampleSlice))
    expect(mock.decoded).toHaveLength(2)
    dec.setPaused(false)
    expect(controls.slice(-2)).toEqual([{ paused: true }, { paused: false }])
    dec.close()
  })

  it("reports onUnsupported when WebCodecs VideoDecoder is missing or throws", async () => {
    const prev = (globalThis as { VideoDecoder?: unknown }).VideoDecoder
    try {
      delete (globalThis as { VideoDecoder?: unknown }).VideoDecoder
      const res = await browserVideoDecoderFactory.isConfigSupported({
        codec: "avc1.42C028",
        optimizeForLatency: true,
      })
      expect(res.supported).toBe(false)

      const unsupported: string[] = []
      const dec = new RemoteVideoDecoder({
        onFrame: () => {},
        onAck: () => {},
        onStreamControl: () => {},
        onUnsupported: (codec) => unsupported.push(codec),
        scheduleRaf: () => 1,
        cancelRaf: () => {},
      })
      await dec.enqueue(encodeConfig(1, 1920, 1080, "disp-1", "avc1.42C028", sampleAvcc))
      expect(unsupported).toEqual(["avc1.42C028"])
      dec.close()
    } finally {
      if (prev !== undefined) {
        ;(globalThis as { VideoDecoder?: unknown }).VideoDecoder = prev
      }
    }

    const throwingFactory: VideoDecoderFactory = {
      isConfigSupported: async () => {
        throw new Error("unsupported")
      },
      create: () => {
        throw new Error("should not create")
      },
      createChunk: (init) => init as unknown as EncodedVideoChunk,
    }
    const unsupported2: string[] = []
    const dec2 = new RemoteVideoDecoder({
      factory: throwingFactory,
      onFrame: () => {},
      onAck: () => {},
      onStreamControl: () => {},
      onUnsupported: (codec) => unsupported2.push(codec),
      scheduleRaf: () => 1,
      cancelRaf: () => {},
    })
    await dec2.enqueue(encodeConfig(1, 1920, 1080, "disp-1", "avc1.42C028", sampleAvcc))
    expect(unsupported2).toEqual(["avc1.42C028"])
    dec2.close()
  })
})
