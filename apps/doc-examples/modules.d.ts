// node-postgres is not installed here: its pool, as far as the examples use it
declare module 'pg' {
  export class Pool {
    constructor (options?: { connectionString?: string })
    query (text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
  }
  export class Client {
    constructor (options?: { connectionString?: string })
    connect (): Promise<void>
    query (text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
    on (event: 'notification', listener: () => void): this
    off (event: 'notification', listener: () => void): this
  }
}
