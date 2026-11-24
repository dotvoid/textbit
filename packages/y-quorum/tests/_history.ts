import type { QuorumServer } from '../lib'

/** A document's history export, read whole: fine for a test's few entries */
export async function historyOf(server: Pick<QuorumServer, 'exportHistory'>, namespace: string, id: string): Promise<string> {
  const lines: string[] = []
  for await (const line of server.exportHistory(namespace, id)) {
    lines.push(line)
  }
  return lines.join('\n')
}
