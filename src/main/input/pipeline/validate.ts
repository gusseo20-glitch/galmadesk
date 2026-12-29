/**
 * Validation of what arrives on the `input` channel, with the shared zod schema. The typed IPC layer
 * already applies `HostInputBatchSchema` to `host:input`; these helpers are for every other entry
 * point (and for tests): nothing reaches the injector that did not pass the schema.
 */
import { INPUT_BATCH_MAX } from '@shared/constants'
import { InputMessageSchema, type InputMessage } from '@shared/protocol'

/** One message, or null when it is not a valid input message. */
export function parseInputMessage(raw: unknown): InputMessage | null {
  const parsed = InputMessageSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * A batch: invalid entries are dropped (and counted), entries beyond INPUT_BATCH_MAX are ignored.
 * Anything that is not an array is an empty batch.
 */
export function parseInputBatch(raw: unknown): { messages: InputMessage[]; invalid: number } {
  if (!Array.isArray(raw)) return { messages: [], invalid: raw === undefined ? 0 : 1 }
  const messages: InputMessage[] = []
  let invalid = 0
  const count = Math.min(raw.length, INPUT_BATCH_MAX)
  for (let i = 0; i < count; i++) {
    const message = parseInputMessage(raw[i])
    if (message) messages.push(message)
    else invalid++
  }
  invalid += raw.length - count
  return { messages, invalid }
}
