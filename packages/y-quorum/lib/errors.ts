import type { ErrorContext, ServerOptions } from './types'

/** An error the server goes on after, to the host's `onError` */
export function reportError(options: Pick<ServerOptions, 'onError'>, error: unknown, context: ErrorContext): void {
  try {
    if (options.onError) {
      options.onError(error, context)
    } else {
      console.error(`y-quorum: ${context.during} failed${context.id ? ` for ${context.namespace}/${context.id}` : ''}`, error)
    }
  } catch {
    // The host's handler failing is not the server's to report
  }
}
