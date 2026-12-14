import { parentPort } from 'node:worker_threads'
import { runTagRequest, type TagRequest, type WorkerReply } from './tags'

// Worker-Thread für node-taglib-sharp (siehe tags.ts): arbeitet Aufträge der Reihe nach ab.
parentPort?.on('message', ({ id, req }: { id: number; req: TagRequest }) => {
  let reply: WorkerReply
  try {
    reply = { id, result: runTagRequest(req) }
  } catch (e) {
    const err = e as { message?: string; name?: string; code?: string }
    reply = { id, error: { message: err?.message ?? String(e), name: err?.name, code: err?.code } }
  }
  parentPort!.postMessage(reply)
})
