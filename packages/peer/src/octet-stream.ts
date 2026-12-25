import type { AsyncCleanupFn, Queue } from '@standard-server/shared'

import type { PeerOctetStreamMessage } from './types'

export function toOctetStream(
  queue: Queue<PeerOctetStreamMessage>,
  cleanup: AsyncCleanupFn,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream({
    async pull(controller) {
      try {
        /**
         * Skip messages with neither `binary` nor `close`: the stream calls `pull` again only if
         * a read arrived meanwhile, so returning without enqueuing or closing can leave a pending
         * read with nothing waiting on the queue.
         */
        let message: PeerOctetStreamMessage
        do {
          message = await queue.pull()
        } while (!message.binary && !message.json.close)

        const { json, binary } = message

        if (binary) {
          controller.enqueue(
            binary instanceof Uint8Array ? binary : new Uint8Array(await binary.arrayBuffer()),
          )
        }

        if (json.close) {
          await cleanup({ kind: 'success' })
          controller.close()
        }
      } catch (error) {
        await cleanup({ kind: 'error', error })
        controller.error(error)
      }
    },
    async cancel(error) {
      await cleanup({ kind: 'cancelled', error })
    },
  })
}

/**
 * Copy a chunk that views only part of its `ArrayBuffer` (e.g. Node's pooled `Buffer`),
 * so structured-clone transports don't send the whole backing buffer to the remote peer.
 */
function toStandaloneBytes(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength === bytes.buffer.byteLength) {
    return bytes
  }

  // Not `bytes.slice()`: `Buffer#slice` returns a view, not a copy
  return new Uint8Array(bytes)
}

/**
 * Cancelling a stream that already errored rejects with that same error, but there is
 * nothing left to cancel, so only a failing cancel of a healthy stream rejects.
 */
export async function cancelOctetStream(
  reader: ReadableStreamDefaultReader,
  reason?: unknown,
): Promise<void> {
  try {
    await reader.cancel(reason)
  } catch (error) {
    const errored = await reader.closed.then(
      () => false,
      () => true,
    )

    if (!errored) {
      throw error
    }
  }
}

export class OctetStreamTransmitter {
  private isDone = false
  private readonly reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>

  constructor(
    stream: ReadableStream<Uint8Array<ArrayBuffer>>,
    private readonly messageId: string,
    private readonly send: (message: PeerOctetStreamMessage) => Promise<void>,
  ) {
    this.reader = stream.getReader()
  }

  async cancel(): Promise<void> {
    if (!this.isDone) {
      this.isDone = true
      await cancelOctetStream(this.reader)
    }
  }

  async transmit(): Promise<void> {
    while (true) {
      try {
        const item = await this.reader.read()

        if (this.isDone) {
          return
        }

        if (item.done) {
          this.isDone = true
        }

        try {
          await this.send({
            json: { close: item.done ? true : undefined },
            binary: item.value && toStandaloneBytes(item.value),
            kind: 'octet-stream',
            id: this.messageId,
          })
        } catch (err) {
          await this.cancel()
          throw err
        }

        if (this.isDone) {
          return
        }
      } catch (error) {
        this.isDone = true
        throw error
      }
    }
  }
}
