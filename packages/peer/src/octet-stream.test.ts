import { Buffer } from 'node:buffer'

import { Queue, sleep } from '@standard-server/shared'

import { OctetStreamTransmitter, toOctetStream } from './octet-stream'
import type { PeerOctetStreamMessage } from './types'

describe('toOctetStream', () => {
  it('enqueues binary chunks and closes', async () => {
    const queue = new Queue<PeerOctetStreamMessage>()
    const cleanup = vi.fn()
    const stream = toOctetStream(queue, cleanup)

    queue.push({
      id: '1',
      kind: 'octet-stream',
      json: {},
      binary: new Uint8Array([1, 2, 3]),
    })
    queue.push({
      id: '1',
      kind: 'octet-stream',
      json: { close: true },
      binary: new Uint8Array([4, 5]),
    })

    const reader = stream.getReader()
    const r1 = await reader.read()
    expect(r1.done).toBe(false)
    expect(r1.value).toEqual(new Uint8Array([1, 2, 3]))

    const r2 = await reader.read()
    expect(r2.done).toBe(false)
    expect(r2.value).toEqual(new Uint8Array([4, 5]))

    const r3 = await reader.read()
    expect(r3.done).toBe(true)

    expect(cleanup).toHaveBeenCalledWith({ kind: 'success' })
  })

  it('handles close with no binary', async () => {
    const queue = new Queue<PeerOctetStreamMessage>()
    const cleanup = vi.fn()
    const stream = toOctetStream(queue, cleanup)

    queue.push({
      id: '1',
      kind: 'octet-stream',
      json: { close: true },
    })

    const reader = stream.getReader()
    const r = await reader.read()
    expect(r.done).toBe(true)
    expect(cleanup).toHaveBeenCalledWith({ kind: 'success' })
  })

  it('converts Blob binary to Uint8Array', async () => {
    const queue = new Queue<PeerOctetStreamMessage>()
    const cleanup = vi.fn()
    const stream = toOctetStream(queue, cleanup)

    queue.push({
      id: '1',
      kind: 'octet-stream',
      json: {},
      binary: new Blob([new Uint8Array([10, 20])]),
    })
    queue.push({
      id: '1',
      kind: 'octet-stream',
      json: { close: true },
    })

    const reader = stream.getReader()
    const r1 = await reader.read()
    expect(r1.value).toBeInstanceOf(Uint8Array)
    expect(r1.value).toEqual(new Uint8Array([10, 20]))

    // read close
    await reader.read()
    expect(cleanup).toHaveBeenCalledWith({ kind: 'success' })
  })

  it('skips messages with neither binary nor close', async () => {
    const queue = new Queue<PeerOctetStreamMessage>()
    const cleanup = vi.fn()
    const stream = toOctetStream(queue, cleanup)

    queue.push({ id: '1', kind: 'octet-stream', json: {} })
    queue.push({ id: '1', kind: 'octet-stream', json: {} })
    queue.push({ id: '1', kind: 'octet-stream', json: {}, binary: new Uint8Array([1, 2, 3]) })
    queue.push({ id: '1', kind: 'octet-stream', json: { close: true } })

    const reader = stream.getReader()
    expect(await reader.read()).toEqual({ value: new Uint8Array([1, 2, 3]), done: false })
    expect(await reader.read()).toEqual({ value: undefined, done: true })
    expect(cleanup).toHaveBeenCalledWith({ kind: 'success' })
  })

  it.each(['close', 'abort'] as const)(
    'rejects a pending read on queue %s after messages with neither binary nor close',
    async (method) => {
      const queue = new Queue<PeerOctetStreamMessage>()
      const cleanup = vi.fn()
      const stream = toOctetStream(queue, cleanup)

      const reader = stream.getReader()
      const pending = reader.read()

      queue.push({ id: '1', kind: 'octet-stream', json: {} })
      queue.push({ id: '1', kind: 'octet-stream', json: {} })
      await sleep(1) // let the stream process both messages

      const error = new Error('closed')
      queue[method](error)

      await expect(pending).rejects.toBe(error)
      expect(cleanup).toHaveBeenCalledWith({ kind: 'error', error })
    },
  )

  it('calls cleanup(cancelled) on cancel', async () => {
    const queue = new Queue<PeerOctetStreamMessage>()
    const cleanup = vi.fn()
    const stream = toOctetStream(queue, cleanup)

    const reader = stream.getReader()
    await reader.cancel()

    expect(cleanup).toHaveBeenCalledWith({ kind: 'cancelled' })
  })

  it('throw on aborted queue', async () => {
    const queue = new Queue<PeerOctetStreamMessage>()
    const cleanup = vi.fn()
    const stream = toOctetStream(queue, cleanup)

    const error = new Error('aborted')
    queue.abort(error)

    const reader = stream.getReader()
    await expect(reader.read()).rejects.toThrow('aborted')
    expect(cleanup).toHaveBeenCalledWith({ kind: 'error', error })
  })
})

describe('octetStreamTransmitter', () => {
  it('transmits ReadableStream chunks with close flag', async () => {
    const send = vi.fn(async () => {})
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3, 4]))
        controller.close()
      },
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', send)
    await transmitter.transmit()

    expect(send).toHaveBeenCalledTimes(3) // 2 chunks + close
    expect(send).toHaveBeenNthCalledWith(1, {
      id: 'msg-1',
      kind: 'octet-stream',
      json: {},
      binary: new Uint8Array([1, 2]),
    })
    expect(send).toHaveBeenNthCalledWith(2, {
      id: 'msg-1',
      kind: 'octet-stream',
      json: {},
      binary: new Uint8Array([3, 4]),
    })
    expect(send).toHaveBeenNthCalledWith(3, {
      id: 'msg-1',
      kind: 'octet-stream',
      json: { close: true },
      binary: undefined,
    })
  })

  it('copies chunks that view part of a larger buffer, sends whole-buffer chunks as-is', async () => {
    const pooled = Buffer.from('hello')
    const whole = new Uint8Array([1, 2, 3])
    expect(pooled.buffer.byteLength).toBeGreaterThan(pooled.byteLength) // Node's shared Buffer pool

    const send = vi.fn(async (_message: PeerOctetStreamMessage) => {})
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(pooled)
        controller.enqueue(whole)
        controller.close()
      },
    })

    await new OctetStreamTransmitter(stream, 'msg-1', send).transmit()

    const sent = send.mock.calls.map(([message]) => message.binary as Uint8Array<ArrayBuffer>)

    expect(sent[0]!.buffer.byteLength).toBe(sent[0]!.byteLength)
    expect(new TextDecoder().decode(sent[0])).toBe('hello')
    expect(sent[1]).toBe(whole)
  })

  it('cancel stops transmission and cancels reader', async () => {
    const send = vi.fn(async () => {})
    const cancel = vi.fn()

    const stream = new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        controller.enqueue(new Uint8Array([1]))
      },
      cancel,
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', send)
    const transmitPromise = transmitter.transmit()

    await transmitter.cancel()
    await transmitPromise

    expect(cancel).toHaveBeenCalledTimes(1)
    // should not have sent anything since cancel happened before first read resolved
    expect(send).not.toHaveBeenCalled()
  })

  it('rethrow stream error', async () => {
    const send = vi.fn(async () => {})
    const stream = new ReadableStream({
      async pull() {
        throw new Error('__TEST__')
      },
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', send)
    await expect(transmitter.transmit()).rejects.toThrow('__TEST__')
  })

  it('rethrow send-error and cleanup during sending enqueue-event', async () => {
    const error = new Error('send failed')
    const send = vi.fn(async () => {
      throw error
    })

    const cancel = vi.fn()
    const stream = new ReadableStream({
      async pull(controller) {
        controller.enqueue(new Uint8Array([1]))
      },
      cancel,
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', send)
    await expect(transmitter.transmit()).rejects.toThrow('send failed')

    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('rethrow send-error during sending close-event', async () => {
    const send = vi.fn(async () => {
      throw new Error('send failed')
    })

    const cancel = vi.fn()
    const stream = new ReadableStream({
      async pull(controller) {
        controller.close()
      },
      cancel,
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', send)
    await expect(transmitter.transmit()).rejects.toThrow('send failed')

    expect(cancel).toHaveBeenCalledTimes(0)
  })

  it('cancel ignores a stream that already errored', async () => {
    const stream = new ReadableStream({
      start: (controller) => controller.error(new Error('aborted')),
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', vi.fn())
    await expect(transmitter.cancel()).resolves.toBeUndefined()
  })

  it('cancel ignores a stream that fails to clean up', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('cleanup failed')))

    const transmitter = new OctetStreamTransmitter(new ReadableStream({ cancel }), 'msg-1', vi.fn())
    await expect(transmitter.cancel()).resolves.toBeUndefined()
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('cancel is idempotent', async () => {
    let cancelCount = 0
    const stream = new ReadableStream({
      cancel() {
        cancelCount++
      },
    })

    const transmitter = new OctetStreamTransmitter(stream, 'msg-1', vi.fn())
    await transmitter.cancel()
    await transmitter.cancel()

    expect(cancelCount).toBe(1)
  })
})
