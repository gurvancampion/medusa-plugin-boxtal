import type { AuthenticatedMedusaRequest, MedusaResponse } from '@medusajs/framework/http'
import type { BoxtalLabelResult } from '../workflows/label-workflows'
import { BoxtalActionError } from '../boxtal'

const TYPES: Record<number, string> = {
  400: 'invalid_data',
  404: 'not_found',
  409: 'conflict',
  502: 'boxtal_unavailable',
}

/** A refusal as the routes answer it: the status, a stable `code` and a message for the shopkeeper. */
export function sendRefusal(res: MedusaResponse, error: { code: string, message: string, status: number }) {
  res.status(error.status).json({ type: TYPES[error.status] ?? 'invalid_data', code: error.code, message: error.message })
}

/** Answers a label workflow's result: `{ fulfillment }`, or the refusal. */
export function sendLabelResult(res: MedusaResponse, result: BoxtalLabelResult) {
  if (result.error)
    return sendRefusal(res, result.error)
  res.json({ fulfillment: result.fulfillment })
}

/** Runs `job`, answering a `BoxtalActionError` as a refusal. */
export async function refusing(res: MedusaResponse, job: () => Promise<void>) {
  try {
    await job()
  }
  catch (error) {
    if (error instanceof BoxtalActionError)
      return sendRefusal(res, error)
    throw error
  }
}

export function actorOf(req: AuthenticatedMedusaRequest): string | undefined {
  return req.auth_context?.actor_id || undefined
}
