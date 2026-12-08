/**
 * Webhook secret handle.
 *
 * The only place this package touches an env-shaped object. The env object is
 * always injected by the caller (this package never reads the process environment), and the
 * raw secret is captured in a closure: callers and logs see only
 * { present, name, fingerprint } where fingerprint = sha256(secret).slice(0, 12).
 */
import { ENV_NAMES, failClosed, publicTokenState, resolveToken } from './_common/integration-api.mjs'
import { REASONS } from './constants.mjs'
import { ingestWebhook } from './ingress.mjs'
import { createSignedWebhook } from './sign.mjs'

/**
 * @param {Record<string, string | undefined>} env injected env-like object
 */
export function createSecretHandle(env) {
  let resolved
  try {
    resolved = resolveToken(env && typeof env === 'object' ? env : {}, ENV_NAMES.webhook)
  } catch {
    resolved = { present: false, name: null, fingerprint: null, token: null }
  }
  const secret = resolved.present ? resolved.token : null
  const state = publicTokenState(resolved)

  function verify(rawBody, headers, options = {}) {
    if (!secret) return failClosed(REASONS.missing_token)
    return ingestWebhook(rawBody, headers, { ...(options && typeof options === 'object' ? options : {}), secret })
  }

  function sign(fields, options = {}) {
    if (!secret) return failClosed(REASONS.missing_token)
    return createSignedWebhook(fields, { ...(options && typeof options === 'object' ? options : {}), secret })
  }

  return Object.freeze({
    state,
    verify,
    sign,
    toJSON: () => state,
    toString: () => `[nx-secret-handle present=${state.present} fp=${state.fingerprint ?? 'none'}]`,
  })
}
