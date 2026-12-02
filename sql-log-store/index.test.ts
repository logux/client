import { zeroPacker } from '@logux/actions'
import {
  type Action,
  type AnyAction,
  eachStoreCheck,
  Log,
  type LogPage,
  type Meta,
  toSorted
} from '@logux/core'
import type { Database } from '@nanostores/sql'
import { openDb } from '@nanostores/sql'
import { nodeDriver } from '@nanostores/sql/node'
import { delay } from 'nanodelay'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { createCrdtDatabase, SqlLogStore, string } from '../db.js'
import { CrossTabClient } from '../index.js'

type Entry = [Action, Meta]

let db: Database

beforeEach(() => {
  db = openDb(nodeDriver(':memory:'))
  // Disabling error output since we will test error handling
  db.on('error', () => {})
})

afterEach(async () => {
  await db.close()
})

/**
 * Add a single action, since the store API takes a batch of them.
 */
async function add(
  store: SqlLogStore,
  action: AnyAction,
  meta: Partial<Meta>
): Promise<false | Meta> {
  let [result] = await store.add([[action, meta as Meta]])
  return result!
}

async function versions(): Promise<{ version: number }[]> {
  return db.select`SELECT * FROM "logux_version"`
}

async function all(request: Promise<LogPage>): Promise<Entry[]> {
  let page = await request
  let entries = page.entries
  while (page.next) {
    page = await page.next()
    entries = page.entries.concat(entries)
  }
  return entries
}

/**
 * Add actions by raw SQL, since 10 000 `add()` calls are too slow for tests.
 */
async function fill(count: number): Promise<void> {
  for (let start = 1; start <= count; start += 1000) {
    let rows = []
    let params = []
    for (let i = start; i < start + 1000 && i <= count; i++) {
      let id = `${i} 10:1`
      rows.push(`(${Array(5).fill('?').join(', ')})`)
      params.push(
        i,
        id,
        toSorted({ id, time: i }),
        JSON.stringify({ type: `A${i}` }),
        JSON.stringify({ added: i, id, time: i })
      )
    }
    await db.driver.exec(
      `INSERT INTO "logux_log" ("added", "id", "sorted",` +
        ` "action", "meta") VALUES ${rows.join(', ')}`,
      params
    )
  }
  // Rows are added by raw SQL, so the counter has to be moved by hand
  await db.driver.exec(
    `UPDATE "logux_extra" SET "value" = ? WHERE "key" = 'added'`,
    [count]
  )
}

/**
 * Count transactions and remember SQL of every query inside them.
 */
function recordQueries(): {
  queries: string[]
  starts(): string[]
  transactions: number
} {
  let recorded = {
    queries: [] as string[],
    starts() {
      return recorded.queries.map(sql => sql.split(' ').slice(0, 3).join(' '))
    },
    transactions: 0
  }
  let origin = db.driver.transaction.bind(db.driver)
  db.driver.transaction = (callback, opts) => {
    recorded.transactions += 1
    return origin(tx => {
      let exec = tx.exec.bind(tx)
      let select = tx.select.bind(tx)
      tx.exec = (sql, params) => {
        recorded.queries.push(sql)
        return exec(sql, params)
      }
      tx.select = (sql, params) => {
        recorded.queries.push(sql)
        return select(sql, params)
      }
      return callback(tx)
    }, opts)
  }
  return recorded
}

eachStoreCheck((desc, creator) => {
  it(
    desc,
    creator(() => new SqlLogStore(db))
  )
})

it('creates tables only once', async () => {
  let store = new SqlLogStore(db)
  await Promise.all([store.getLastAdded(), store.getLastAdded()])
  await add(store, { type: 'A' }, { id: '0 n', time: 1 })

  let tables = await db.select<{
    name: string
  }>`SELECT "name" FROM sqlite_master WHERE "type" = 'table' ORDER BY "name"`
  expect(tables.map(i => i.name)).toEqual([
    'logux_extra',
    'logux_index',
    'logux_log',
    'logux_reason',
    'logux_version'
  ])
})

it('sets auto vacuum mode before creating tables', async () => {
  let vacuumed = openDb(nodeDriver(':memory:'))
  let store = new SqlLogStore(vacuumed, { autoVacuum: 'incremental' })
  await store.getLastSynced()
  expect(await vacuumed.driver.select('PRAGMA auto_vacuum', [])).toEqual([
    { auto_vacuum: 2 }
  ])
  await vacuumed.close()

  let other = openDb(nodeDriver(':memory:'))
  await new SqlLogStore(other).getLastSynced()
  expect(await other.driver.select('PRAGMA auto_vacuum', [])).toEqual([
    { auto_vacuum: 0 }
  ])
  await other.close()

  expect(() => {
    // @ts-expect-error
    new SqlLogStore(other, { autoVacuum: 'unknown' })
  }).toThrow('Unknown autoVacuum mode unknown')
})

it('keeps the log on the same tables version', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '0 n', time: 1 })

  let next = new SqlLogStore(db)
  expect(await all(next.get())).toEqual([
    [{ type: 'A' }, { added: 1, id: '0 n', time: 1 }]
  ])
  expect(await versions()).toEqual([{ version: 2 }])
})

it('does not give the number of the removed action to a new one', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '0 n', time: 1 })
  await add(store, { type: 'B' }, { id: '1 n', time: 2 })
  await store.remove('1 n')

  expect(await store.getLastAdded()).toBe(2)
  let meta = await add(store, { type: 'C' }, { id: '2 n', time: 3 })
  expect((meta as Meta).added).toBe(3)
})
it('does not work with the log from a newer client', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '0 n', time: 1 })
  await db.exec`UPDATE "logux_version" SET "version" = ${3}`

  let next = new SqlLogStore(db)
  await expect(next.get()).rejects.toThrow('Log from a newer Logux Client')
  await expect(next.getLastAdded()).rejects.toThrow(/newer Logux Client/)
  // The applier reads the name to stop the tab instead of resetting the data
  let thrown = await next.getLastAdded().catch((e: Error) => e)
  expect(thrown).toBeInstanceOf(Error)
  expect((thrown as Error).name).toBe('LoguxNewerDatabase')

  expect(await versions()).toEqual([{ version: 3 }])
  expect(await all(store.get())).toEqual([
    [{ type: 'A' }, { added: 1, id: '0 n', time: 1 }]
  ])
})

it('ignores unknown parts of action ID', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: 'unknown', time: 1 })
  await add(store, { type: 'B' }, { id: '1 n', time: 2 })

  expect(await all(store.get({ order: 'created' }))).toEqual([
    [{ type: 'A' }, { added: 1, id: 'unknown', time: 1 }],
    [{ type: 'B' }, { added: 2, id: '1 n', time: 2 }]
  ])
})

it('keeps the queue alive after error', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '0 n', time: 1 })
  await db.exec`DROP TABLE "logux_reason"`

  let error: Error | undefined
  try {
    await add(
      store,
      { type: 'B' },
      {
        id: '1 n',
        reasons: ['test'],
        time: 2
      }
    )
  } catch (e) {
    error = e as Error
  }
  expect(error).toBeDefined()

  expect(await store.getLastAdded()).toBe(1)
})

it('does not lose Uint8Array in meta', async () => {
  let store = new SqlLogStore(db)
  await add(
    store,
    { type: 'A' },
    {
      id: '0 n',
      iv: new Uint8Array([1, 2, 3]),
      time: 1
    }
  )

  let [, meta] = await store.byId('0 n')
  expect(meta!.iv).toEqual(new Uint8Array([1, 2, 3]))
})

it('keeps binary in JSON as Base64', async () => {
  let store = new SqlLogStore(db)
  await add(
    store,
    { type: 'A' },
    {
      id: '0 n',
      iv: new Uint8Array([1, 2, 3]),
      time: 1
    }
  )

  let rows = await db.select<{ meta: string }>`
    SELECT "meta" FROM "logux_log"`
  expect(rows[0]!.meta).toContain('"$bytes":"AQID"')
})

it('packs binary actions into a separate column', async () => {
  let store = new SqlLogStore(db, { packers: { '0': zeroPacker } })
  let action: AnyAction = {
    compressed: false,
    d: new Uint8Array([1, 2, 3]),
    iv: new Uint8Array(12).fill(7),
    type: '0'
  }
  await add(store, action, { id: '0 n', time: 1 })

  let rows = await db.select<{
    action: string
    blob: Uint8Array
  }>`SELECT "action", "blob" FROM "logux_log"`
  expect(rows[0]!.action).toBe('{"compressed":false,"type":"0"}')
  expect(rows[0]!.blob).toEqual(
    new Uint8Array([...Array<number>(12).fill(7), 1, 2, 3])
  )

  expect(await all(store.get())).toEqual([
    [action, { added: 1, id: '0 n', time: 1 }]
  ])
})

it('does not return a half of the action without the packer', async () => {
  let packing = new SqlLogStore(db, { packers: { '0': zeroPacker } })
  let action: AnyAction = {
    compressed: false,
    d: new Uint8Array([1, 2, 3]),
    iv: new Uint8Array(12).fill(7),
    type: '0'
  }
  await add(packing, action, { id: '0 n', time: 1 })

  let store = new SqlLogStore(db)
  let thrown = await store.byId('0 n').catch((e: Error) => e)
  expect(thrown).toBeInstanceOf(Error)
  expect((thrown as Error).name).toBe('LoguxNoPacker')
  expect((thrown as Error).message).toBe('No packer for 0')
})

it('loads a big log by pages', { timeout: 30000 }, async () => {
  let store = new SqlLogStore(db)
  await store.getLastAdded()
  await fill(10000)

  let sizes: number[] = []
  let page = await store.get({ order: 'created' })
  sizes.push(page.entries.length)
  while (page.next) {
    page = await page.next()
    sizes.push(page.entries.length)
  }
  // The last page is full, so the store offers to load one more
  expect(sizes).toEqual([...Array(10).fill(1000), 0])

  let log = new Log({ nodeId: '10:1', store })
  let visited: string[] = []
  await log.each(action => {
    visited.push(action.type)
  })
  expect(visited).toHaveLength(10000)
  expect(visited[0]).toBe('A10000')
  expect(visited[9999]).toBe('A1')

  let stopped: string[] = []
  await log.each(action => {
    stopped.push(action.type)
    return stopped.length < 3
  })
  expect(stopped).toEqual(['A10000', 'A9999', 'A9998'])
})

it('gives different added on parallel adds to the same file', async () => {
  let dir = await mkdtemp(join(tmpdir(), 'logux-'))
  let file = join(dir, 'test.sqlite')
  let db1 = openDb(nodeDriver(file))
  let db2 = openDb(nodeDriver(file))
  let store1 = new SqlLogStore(db1)
  let store2 = new SqlLogStore(db2)
  await store1.getLastAdded()
  await store2.getLastAdded()

  let [meta1, meta2] = await Promise.all([
    add(store1, { type: 'A' }, { id: '0 n', time: 1 }),
    add(store2, { type: 'B' }, { id: '1 n', time: 2 })
  ])
  let added = [(meta1 as Meta).added, (meta2 as Meta).added]
  expect(added.sort((a, b) => a - b)).toEqual([1, 2])
  expect(await store1.getLastAdded()).toBe(2)
  let types = (await all(store1.get())).map(i => i[0].type)
  expect(types.sort()).toEqual(['A', 'B'])

  await db1.close()
  await db2.close()
  await rm(dir, { force: true, recursive: true })
})

it('adds all actions of the batch by a single transaction', async () => {
  let store = new SqlLogStore(db)
  // The first write creates the tables
  await add(store, { type: 'init' }, { id: '0 n', time: 0 })

  let recorded = recordQueries()

  let message: [AnyAction, Meta][] = []
  for (let i = 1; i <= 100; i++) {
    message.push([
      { type: 'A' },
      { id: `${i} n`, indexes: ['x'], reasons: ['test'], time: i } as Meta
    ])
  }
  let metas = await store.add(message)

  expect(recorded.transactions).toBe(1)
  // The duplicates check, the `added` counter and a query per table
  expect(recorded.starts()).toEqual([
    'SELECT "id" FROM',
    'UPDATE "logux_extra" SET',
    'INSERT INTO "logux_log"',
    'INSERT INTO "logux_reason"',
    'INSERT INTO "logux_index"'
  ])
  expect(metas).toHaveLength(100)
  expect((metas[0] as Meta).added).toBe(2)
  expect((metas[99] as Meta).added).toBe(101)
  expect(await store.getLastAdded()).toBe(101)
  expect(await all(store.get())).toHaveLength(101)
})

it('returns false for a duplicate inside the batch', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '1 n', time: 1 })

  let metas = await store.add([
    // Already in the store
    [{ type: 'A' }, { id: '1 n', time: 1 } as Meta],
    [{ type: 'B' }, { id: '2 n', time: 2 } as Meta],
    // Duplicate of the action from this very batch
    [{ type: 'B' }, { id: '2 n', time: 2 } as Meta]
  ])

  expect(metas.map(meta => meta !== false)).toEqual([false, true, false])
  expect((await all(store.get())).map(entry => entry[0].type)).toEqual([
    'A',
    'B'
  ])
})

it('allows duplicates in reasons and indexes', async () => {
  let store = new SqlLogStore(db)
  await add(
    store,
    { type: 'A' },
    { id: '1 n', indexes: ['i', 'i'], reasons: ['a', 'a'], time: 1 }
  )
  await add(store, { type: 'B' }, { id: '2 n', reasons: ['b'], time: 2 })
  await store.changeMeta('2 n', { reasons: ['b', 'b'] })
  await store.addReason(['c', 'c'], { id: '2 n' })

  expect(
    (await all(store.get({ index: 'i' }))).map(entry => entry[0].type)
  ).toEqual(['A'])

  let removed: string[] = []
  await store.removeReason(['a', 'b', 'c'], {}, action => {
    removed.push(action.type)
  })
  expect(removed).toEqual(['A', 'B'])
  expect(await all(store.get())).toEqual([])
})

it('saves only a shadow for meta.shadow', async () => {
  let store = new SqlLogStore(db, { packers: { '0': zeroPacker } })
  let applied: AnyAction[] = []
  store.onTransactionAdd((tx, action) => {
    applied.push(action)
  })
  let log = new Log({ nodeId: 'test:1:1', store })
  let listened: Action[] = []
  log.on('add', action => {
    listened.push(action)
  })

  let action: AnyAction = {
    compressed: false,
    d: new Uint8Array([1, 2, 3]),
    iv: new Uint8Array(12).fill(7),
    type: '0'
  }
  let meta = await log.add(action, {
    id: '1 n',
    indexes: ['i'],
    reasons: ['r'],
    shadow: true,
    time: 1
  })

  expect(applied).toEqual([action])
  expect(listened).toEqual([action])
  let rows = await db.select<{
    action: string
    blob: null | Uint8Array
  }>`SELECT "action", "blob" FROM "logux_log"`
  expect(rows).toEqual([{ action: '{"id":"1 n","type":"shadow"}', blob: null }])
  expect(await all(store.get({ index: 'i' }))).toEqual([
    [{ id: '1 n', type: 'shadow' }, meta]
  ])

  // The server can send the same action again after reconnection
  expect(
    await log.add(action, { id: '1 n', reasons: ['r'], shadow: true, time: 1 })
  ).toBe(false)
  expect(applied).toHaveLength(1)
  expect(await all(store.get())).toHaveLength(1)

  let removed: Action[] = []
  await store.removeReason(['r'], {}, cleaned => {
    removed.push(cleaned)
  })
  expect(removed).toEqual([{ id: '1 n', type: 'shadow' }])
  expect(await all(store.get())).toEqual([])
})

it('removes reasons of queued calls together', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A1' }, {
    id: '1 n',
    indexes: ['posts/A'],
    reasons: ['posts/A/read'],
    time: 1
  })
  await add(store, { type: 'A2' }, {
    id: '2 n',
    indexes: ['posts/A'],
    reasons: ['posts/A/read', 'keep'],
    time: 2
  })
  let markA = (await add(store, { type: 'markA' }, {
    id: '3 n',
    indexes: ['posts/A', 'mark/A'],
    reasons: ['posts/A/read'],
    time: 3
  })) as Meta
  await add(store, { type: 'B1' }, {
    id: '4 n',
    indexes: ['posts/B'],
    reasons: ['posts/B/read'],
    time: 4
  })
  let markB = (await add(store, { type: 'markB' }, {
    id: '5 n',
    indexes: ['posts/B', 'mark/B'],
    reasons: ['posts/B/read'],
    time: 5
  })) as Meta
  await add(store, { type: 'A3' }, {
    id: '6 n',
    indexes: ['posts/A'],
    reasons: ['posts/A/read'],
    time: 6
  })

  let recorded = recordQueries()
  let removedA: string[] = []
  let removedB: string[] = []
  await Promise.all([
    store.removeReason(
      ['posts/A/read'],
      { exceptIndex: 'mark/A', index: 'posts/A', olderThan: markA },
      action => {
        removedA.push(action.type)
      }
    ),
    store.removeReason(
      ['posts/B/read'],
      { exceptIndex: 'mark/B', index: 'posts/B', olderThan: markB },
      action => {
        removedB.push(action.type)
      }
    )
  ])

  expect(recorded.transactions).toBe(1)
  expect(recorded.starts()).toEqual([
    'SELECT 0 AS',
    'UPDATE "logux_log" SET',
    'DELETE FROM "logux_reason"',
    'DELETE FROM "logux_log"',
    'DELETE FROM "logux_reason"',
    'DELETE FROM "logux_index"'
  ])
  expect(removedA).toEqual(['A1'])
  expect(removedB).toEqual(['B1'])
  expect(
    (await all(store.get())).map(([action, meta]) => [
      action.type,
      meta.reasons
    ])
  ).toEqual([
    ['A2', ['keep']],
    ['markA', ['posts/A/read']],
    ['markB', ['posts/B/read']],
    ['A3', ['posts/A/read']]
  ])
  expect(
    await db.select`SELECT "added", "reason" FROM "logux_reason" ORDER BY "added"`
  ).toEqual([
    { added: 2, reason: 'keep' },
    { added: 3, reason: 'posts/A/read' },
    { added: 5, reason: 'posts/B/read' },
    { added: 6, reason: 'posts/A/read' }
  ])
})

it('shows changes of previous queued removals to the next one', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '1 n', reasons: ['a', 'b'], time: 1 })
  await add(store, { type: 'B' }, { id: '2 n', reasons: ['a', 'b'], time: 2 })
  await add(store, { type: 'C' }, { id: '3 n', reasons: ['b'], time: 3 })

  let recorded = recordQueries()
  let removed: [string, string, Meta['reasons']][] = []
  function push(call: string) {
    return (action: Action, meta: Meta) => {
      removed.push([call, action.type, meta.reasons])
    }
  }
  await Promise.all([
    store.removeReason(['a'], {}, push('first')),
    // Removes the last reason of the action, which lost the first one above
    store.removeReason(['b'], { id: '1 n' }, push('second')),
    // Must not return the action removed by the previous call
    store.removeReason(['a', 'b'], {}, push('third'))
  ])

  expect(recorded.transactions).toBe(1)
  expect(removed).toEqual([
    ['second', 'A', []],
    ['third', 'B', []],
    ['third', 'C', []]
  ])
  expect(await all(store.get())).toEqual([])
  expect(await db.select`SELECT * FROM "logux_reason"`).toEqual([])
})

it('does not group removals with other writes', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { id: '1 n', reasons: ['a'], time: 1 })

  let recorded = recordQueries()
  let removed: string[] = []
  function push(action: Action): void {
    removed.push(action.type)
  }
  await Promise.all([
    store.removeReason(['a'], {}, push),
    add(store, { type: 'B' }, { id: '2 n', reasons: ['a'], time: 2 }),
    store.removeReason(['a'], {}, push)
  ])

  expect(recorded.transactions).toBe(1)
  expect(removed).toEqual(['A', 'B'])
  expect(await all(store.get())).toEqual([])
})

it('removes reasons from many actions by parts', async () => {
  let store = new SqlLogStore(db)
  let entries: [AnyAction, Meta][] = []
  for (let i = 1; i <= 1000; i++) {
    entries.push([
      { type: 'A' },
      { id: `${i} n`, indexes: ['x'], reasons: [`r${i}`, 'all'], time: i } as Meta
    ])
  }
  await store.add(entries)

  let recorded = recordQueries()
  let first = 0
  let second = 0
  await Promise.all([
    ...Array.from({ length: 600 }, (_, i) =>
      store.removeReason([`r${i + 1}`], { index: 'x' }, () => {
        first += 1
      })
    ),
    // Removes 600 actions, which lost the other reason above,
    // and changes 300 more
    store.removeReason(['all'], { maxAdded: 900 }, () => {
      second += 1
    })
  ])

  expect(first).toBe(0)
  expect(second).toBe(600)
  let counts: Record<string, number> = {}
  for (let start of recorded.starts()) counts[start] = (counts[start] ?? 0) + 1
  expect(counts).toEqual({
    // 601 calls
    'SELECT 0 AS': 1,
    'SELECT 100 AS': 1,
    'SELECT 200 AS': 1,
    'SELECT 300 AS': 1,
    'SELECT 400 AS': 1,
    'SELECT 500 AS': 1,
    'SELECT 600 AS': 1,
    // 300 changed actions
    'UPDATE "logux_log" SET': 3,
    // 300 changed actions and 600 removed actions
    'DELETE FROM "logux_reason"': 3 + 6,
    'DELETE FROM "logux_log"': 6,
    'DELETE FROM "logux_index"': 6
  })

  let left = (await all(store.get())).map(([, meta]) => meta)
  left.sort((a, b) => a.added - b.added)
  expect(left.map(meta => meta.added)).toEqual(
    Array.from({ length: 400 }, (_, i) => 601 + i)
  )
  expect(left[0]!.reasons).toEqual(['r601'])
  expect(left[299]!.reasons).toEqual(['r900'])
  expect(left[300]!.reasons).toEqual(['r901', 'all'])
  expect(
    await db.select`SELECT COUNT(*) AS "count" FROM "logux_reason"`
  ).toEqual([{ count: 500 }])
})

it('adds reasons by criteria', async () => {
  let store = new SqlLogStore(db)
  let metas: Meta[] = []
  for (let i = 1; i <= 5; i++) {
    metas.push(
      (await add(store, { type: `A${i}` }, {
        id: `${i} n`,
        reasons: ['r'],
        time: i
      })) as Meta
    )
  }

  await store.addReason(['a'], { ids: [] })
  await store.addReason(['a'], { maxAdded: 4, minAdded: 2 })
  await store.addReason(['b'], { olderThan: metas[3], youngerThan: metas[1] })
  await store.addReason(['a', 'b'], { id: '3 n' })
  await store.addReason(['c'], { olderThan: metas[1] })

  expect(
    (await all(store.get())).map(([action, meta]) => [
      action.type,
      meta.reasons
    ])
  ).toEqual([
    ['A1', ['r', 'c']],
    ['A2', ['r', 'a']],
    ['A3', ['r', 'a', 'b']],
    ['A4', ['r', 'a']],
    ['A5', ['r']]
  ])
})

it('rolls back the whole batch when one action failed', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'init' }, { id: '0 n', time: 0 })
  await db.exec`DROP TABLE "logux_reason"`

  await expect(
    store.add([
      [{ type: 'A' }, { id: '1 n', time: 1 } as Meta],
      [{ type: 'B' }, { id: '2 n', reasons: ['test'], time: 2 } as Meta]
    ])
  ).rejects.toThrow()

  // The queue is alive and the action before the failed one was not written
  expect(await store.getLastAdded()).toBe(1)
  expect(await all(store.get())).toHaveLength(1)
})

it('ignores writes after destroy', async () => {
  let store = new SqlLogStore(db)
  await add(store, { type: 'A' }, { added: 1, id: '1', reasons: ['test'] })
  let writing = add(store, { type: 'B' }, { added: 2, id: '2', reasons: ['t'] })
  await store.destroy()
  expect(await writing).not.toBe(false)
  expect(await add(store, { type: 'C' }, { id: '3', reasons: ['test'] })).toBe(
    false
  )
  let cleaned: string[] = []
  await store.removeReason(['test'], {}, action => {
    cleaned.push(action.type)
  })
  expect(cleaned).toEqual([])
  expect(await store.remove('1')).toBeUndefined()

  let other = new SqlLogStore(db)
  expect((await all(other.get())).map(i => i[0].type)).toEqual(['A', 'B'])
})

it('returns empty reads after destroy', async () => {
  let store = new SqlLogStore(db)
  await store.getLastAdded()
  await fill(2500)
  let page = await store.get()
  expect(page.entries).toHaveLength(1000)
  let reading = store.getLastAdded()
  await store.destroy()
  expect(await reading).toBe(2500)

  let select = db.driver.select
  let selects = 0
  db.driver.select = (...args) => {
    selects += 1
    return select.apply(db.driver, args)
  }
  expect(await page.next!()).toEqual({ entries: [] })
  expect(await store.get()).toEqual({ entries: [] })
  expect(await store.byId('1 10:1')).toEqual([null, null])
  expect(await store.has(['1 10:1'])).toEqual([])
  expect(await store.getLastAdded()).toBe(0)
  expect(await store.getLastSynced()).toEqual({ received: 0, sent: 0 })
  expect(selects).toBe(0)
  db.driver.select = select
})

it('stops log reading after destroy', async () => {
  let store = new SqlLogStore(db)
  await store.getLastAdded()
  await fill(2500)
  let log = new Log({ nodeId: '10:1', store })
  let read = 0
  await log.each(() => {
    read += 1
    if (read === 1) void store.destroy()
  })
  expect(read).toBe(1000)
})

it('does not touch closed database after client destroy', async () => {
  let dir = await mkdtemp(join(tmpdir(), 'logux-destroy-'))
  let driver = nodeDriver(join(dir, 'db.sqlite'))
  let closed = false
  let late: string[] = []
  for (let method of ['exec', 'select', 'transaction'] as const) {
    let origin = driver[method].bind(driver) as (...args: unknown[]) => unknown
    ;(driver as Record<string, unknown>)[method] = (...args: unknown[]) => {
      if (closed) late.push(String(args[0]))
      return origin(...args)
    }
  }
  let fileDb = openDb(driver)
  let errors: string[] = []
  fileDb.on('error', e => {
    errors.push(e.message)
  })
  let client = new CrossTabClient({
    server: 'ws://localhost',
    store: new SqlLogStore(fileDb),
    subprotocol: 1,
    userId: '10'
  })
  let crdt = createCrdtDatabase(client, fileDb, { storage: {} })
  let feed = crdt.table('feed', { title: string() })
  await crdt.ready

  await feed.create({ id: 'F1', title: 'A' })
  void feed.create([
    { id: 'F2', title: 'B' },
    { id: 'F3', title: 'C' }
  ])
  void client.log.add(
    { records: [{ id: 'F4', title: 'D' }], type: 'feed/created' },
    { sync: true }
  )
  void feed.update('F1', { title: 'E' }).catch(() => {})
  await crdt.destroy()
  await client.destroy()
  closed = true
  expect(await client.log.add({ type: 'late' }, { reasons: ['test'] })).toBe(
    false
  )
  await fileDb.close()
  await rm(dir, { force: true, recursive: true })
  await delay(50)
  expect(late).toEqual([])
  expect(errors).toEqual([])
})

it('cleans the log and tables before stopping on client clean', async () => {
  let client = new CrossTabClient({
    server: 'ws://localhost',
    store: new SqlLogStore(db),
    subprotocol: 1,
    userId: '10'
  })
  let crdt = createCrdtDatabase(client, db, { storage: {} })
  let feed = crdt.table('feed', { title: string() })
  await crdt.ready
  await feed.create({ id: 'F1', title: 'A' })
  await client.log.add({ type: 'A' }, { reasons: ['test'] })

  await client.clean()
  let tables = await db.select<{ name: string }>`
    SELECT "name" FROM "sqlite_master" WHERE "type" = 'table'
  `
  expect(tables.map(i => i.name)).not.toContain('feed')
  expect(await all(client.log.store.get())).toEqual([])
  expect(await client.log.add({ type: 'B' }, { reasons: ['test'] })).toBe(false)
})
