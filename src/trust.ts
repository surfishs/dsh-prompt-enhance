/**
 * Host trust gate shared by every route this plugin mounts.
 *
 * Three generations of the host's own admission, asked in this order:
 *
 * 1. The admitted Peer the host's webserver hands an authorized handler (DSH
 *    0.2.2-rc.2 and later, including the whole 0.3.x line). The webserver
 *    authorizes every route before its handler runs — `auth` defaults to
 *    `required`, a refusal never reaches the handler, and the request that does
 *    arrives with the Peer it was admitted as. That is the same gate guarding
 *    the host's own `/api`, so re-judging the browser markers here would only
 *    re-decide what it settled: its policy accepts an absent `Origin`, which is
 *    exactly what a desktop shell's bridged fetch sends. Only the structural
 *    half ({@link isTrustedTransport}) still runs.
 * 2. `ctx.connection.requestRejection` (DSH 0.1.1-rc.2 … 0.2.2-rc.1) — the
 *    host's own Host/Origin policy plus browser-session authentication, called
 *    directly because those generations admit no route on the plugin's behalf.
 * 3. Neither: the plugin's own loopback fence ({@link isTrustedTransport} /
 *    {@link isTrustedRequest}) is the full gate, browser-shaped default-deny
 *    rules included, because nothing else checks them.
 *
 * The browser-shaped half therefore belongs to whichever host generation
 * checked it, and runs here only when none did.
 * @module dsh-prompt-enhance/trust
 */

import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isTrustedRequest, isTrustedTransport } from './loopback'
import { matchTrustedRequest, parseTrustAllowlist } from './trusted-hosts'

/** Statuses the host gate may answer with. */
export type HostRejection = 401 | 403

/**
 * Why a route was refused, in terms the browser can localize:
 *
 * - `unauthorized` — the host gate has no usable browser session.
 * - `forbidden` — the host gate refused the request (Host/Origin/session policy).
 * - `loopback-only` — the plugin's structural fence refused a request that the
 *   host admitted but that did not arrive over a trusted loopback transport.
 */
export type TrustRejectionCode = 'unauthorized' | 'forbidden' | 'loopback-only'

/** One refusal: the HTTP status plus the stable code the client renders. */
export interface TrustRejection {
  readonly status: HostRejection
  readonly code: TrustRejectionCode
  readonly message: string
}

/** The plugin's own transport refusal, kept as one shared frozen value. */
const LOOPBACK_ONLY: TrustRejection = Object.freeze({
  status: 403,
  code: 'loopback-only',
  message: 'forbidden: loopback-only',
})

/** The slice of `ctx.connection` this plugin consumes. */
interface ConnectionFace {
  readonly requestRejection?: (request: { readonly headers: IncomingMessage['headers'] }) => HostRejection | undefined
}

/** The config fields the trust gate reads for the two explicit allowlists. */
export interface TrustConfig {
  readonly lanHosts?: unknown
  readonly relayHosts?: unknown
}

/** Read the current config; absent means "no allowlist, loopback only". */
export type TrustConfigReader = () => TrustConfig

/** Warn about the fallback once per process, not once per request. */
let warnedFallback = false

/**
 * Whether the request matches an explicitly configured non-loopback origin.
 *
 * Only called after the host gate has admitted the request. A match is not
 * authentication: it just says "this Host/Origin was configured". LAN entries
 * still reject proxy headers, relay entries allow them.
 * @param req - the incoming request.
 * @param readConfig - current config reader, when the route has one.
 * @returns true when a configured entry applies.
 */
function allowlisted(req: IncomingMessage, readConfig: TrustConfigReader | undefined): boolean {
  if (readConfig === undefined) return false
  const config = readConfig()
  const allowlist = parseTrustAllowlist(config.lanHosts, config.relayHosts)
  return matchTrustedRequest(req, allowlist) !== undefined
}

/**
 * Decide whether one request may reach a host route.
 *
 * The host's admission runs first, in whichever generation provides it, and the
 * explicit allowlists are consulted only after it admits the request. They can
 * never bypass a 401/403 from the host, and they are ignored entirely on hosts
 * that admit nothing.
 * @param ctx - registrant context; `connection` is read lazily, so a host that
 *   mounts the service later is picked up without a re-apply.
 * @param req - the incoming request.
 * @param readConfig - current config reader, when the route has one.
 * @param admitted - the Peer the host admitted this request as, when it admits
 *   routes itself. Only its presence is read: the question answered here is
 *   "did the host's gate already run?", never "who is this?". Typed `unknown`
 *   so the plugin keeps no dependency on the Peer package.
 * @returns a refusal with its stable code, or undefined to continue into the route.
 */
export function trustRejection(ctx: Context, req: IncomingMessage, readConfig?: TrustConfigReader, admitted?: unknown): TrustRejection | undefined {
  // Generation 1: the host's webserver admitted this request and handed over the
  // Peer. Its Host/Origin policy and browser login already ran — refusing here on
  // a missing `Origin` (or a cross-site marker it evidently tolerated) rejects a
  // request the host just allowed, which is how this route broke on 0.3.x.
  if (admitted !== undefined) {
    if (allowlisted(req, readConfig)) return undefined
    return isTrustedTransport(req) ? undefined : LOOPBACK_ONLY
  }
  const connection = ctx.get('connection' as never) as unknown as ConnectionFace | null | undefined
  if (connection !== undefined && connection !== null && typeof connection.requestRejection === 'function') {
    const rejection = connection.requestRejection({ headers: req.headers })
    if (rejection === 401) return { status: 401, code: 'unauthorized', message: 'unauthorized' }
    if (rejection === 403) return { status: 403, code: 'forbidden', message: 'forbidden: host rejected the request' }
    if (allowlisted(req, readConfig)) return undefined
    return isTrustedTransport(req) ? undefined : LOOPBACK_ONLY
  }
  if (!warnedFallback) {
    warnedFallback = true
    // Not console-silent: either state is a configuration the operator should be
    // able to see in the host log, and one line each per process is enough.
    // They are told apart because the fix differs: a host without Connection is
    // old, while a host that has it (or admits routes on its own) but handed
    // nothing to this handler lost the signal the route now depends on.
    console.warn(
      connection === undefined || connection === null
        ? '[dsh-prompt-enhance] ctx.connection is unavailable; route trust falls back to the loopback fence'
        : '[dsh-prompt-enhance] the host admitted this request without a Peer and exposes no requestRejection; route trust falls back to the full loopback fence',
    )
  }
  if (!isTrustedTransport(req)) return LOOPBACK_ONLY
  return isTrustedRequest(req) ? undefined : { status: 403, code: 'forbidden', message: 'forbidden: untrusted request' }
}
