// Deleting reaches everything a document left in the bucket: a delete in the
// bucket that fails is done again, from the stream's deleted changes, until it
// is, also by a process started afterwards
import { describe, expect, it } from 'vitest'
import { s3, type S3Bucket } from '../lib'
import { sqlite } from '../lib/sqlite'

const meta = { type: 'example/plan', incarnation: 'i', createdAt: 0 }

function bucketFailing(times: number) {
  const objects = new Map<string, Uint8Array>()
  let failures = times
  const bucket: S3Bucket = {
    put: async (key, body) => {
      objects.set(key, body)
    },
    get: async (key) => objects.get(key),
    delete: async (prefix) => {
      if (failures-- > 0) {
        throw new Error('The bucket is away')
      }
      for (const key of [...objects.keys()]) {
        if (key.startsWith(prefix)) {
          objects.delete(key)
        }
      }
    }
  }
  return { bucket, objects }
}

describe('deleting with blobs in a bucket', () => {
  it('deletes them again until it gets through, though the first delete failed', async () => {
    const inner = sqlite(':memory:')
    const { bucket, objects } = bucketFailing(2)
    const store = s3(inner, bucket, { inline: 0, sweepEvery: 20 })
    await store.create('news', 'd-1', meta, { states: { content: new Uint8Array(100) } })
    expect([...objects.keys()].some((key) => key.includes('/news/d-1/'))).toBe(true)
    await expect(store.delete('news', 'd-1')).rejects.toThrow('The bucket is away')
    await expect.poll(() => [...objects.keys()].filter((key) => key.includes('/news/d-1/')),
      { timeout: 3000 }).toEqual([])
    await store.close?.()
  })
})
