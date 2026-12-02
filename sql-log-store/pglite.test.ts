import {
  type AnyAction,
  eachStoreCheck,
  type LogPage,
  type Meta,
  toSorted
} from '@logux/core'
import { openDb } from '@nanostores/sql'
import { pgliteDriver } from '@nanostores/sql/pglite'
import { afterAll, beforeEach, expect, it } from 'vitest'

import { SqlLogStore } from '../db.js'

let db = openDb(pgliteDriver('memory://'))

async function all(request: Promise<LogPage>): Promise<Meta[]> {
  let page = await request
  let metas = page.entries.map(entry => entry[1])
  while (page.next) {
    page = await page.next()
    metas.push(...page.entries.map(entry => entry[1]))
  }
  return metas
}

beforeEach(async () => {
  // All tests share a single PGlite instance, since starting it is slow
  await db.exec`DROP TABLE IF EXISTS "logux_log", "logux_reason",
    "logux_index", "logux_extra", "logux_version"`
}, 60000)

afterAll(async () => {
  await db.close()
})

eachStoreCheck((desc, creator) => {
  it(
    desc,
    { timeout: 60000 },
    creator(() => new SqlLogStore(db))
  )
})

it('keeps big numbers', { timeout: 60000 }, async () => {
  let store = new SqlLogStore(db)
  await store.add([
    [
      { type: 'A' },
      { id: 'OersMw- 10:client:uuid', time: 1764021600000 } as Meta
    ]
  ])
  await store.setLastSynced({ received: 1, sent: 2 })

  expect(await store.getLastAdded()).toBe(1)
  expect(await store.getLastSynced()).toEqual({ received: 1, sent: 2 })
  let page = await store.get({ order: 'created' })
  expect(page.entries).toEqual([
    [
      { type: 'A' },
      {
        added: 1,
        id: 'OersMw- 10:client:uuid',
        time: 1764021600000
      }
    ]
  ])
})

it('loads log by pages', { timeout: 60000 }, async () => {
  let store = new SqlLogStore(db)
  await store.getLastAdded()

  let rows = []
  let params = []
  for (let i = 1; i <= 1001; i++) {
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

  for (let order of ['added', 'created'] as const) {
    let page = await store.get({ order })
    expect(page.entries).toHaveLength(1000)
    expect(page.entries[999]![0]).toEqual({ type: 'A1001' })
    expect(page.entries[0]![0]).toEqual({ type: 'A2' })

    let last = await page.next!()
    expect(last.entries).toEqual([
      [{ type: 'A1' }, { added: 1, id: '1 10:1', time: 1 }]
    ])
    expect(last.next).toBeUndefined()
  }
})

it('removes reasons of queued calls together', { timeout: 60000 }, async () => {
  let store = new SqlLogStore(db)
  let entries: [AnyAction, Meta][] = []
  for (let i = 1; i <= 600; i++) {
    entries.push([
      { type: 'A' },
      {
        id: `${i} n`,
        indexes: ['x', i % 2 === 0 ? 'even' : 'odd'],
        reasons: [`r${i}`, 'all'],
        time: i
      } as Meta
    ])
  }
  await store.add(entries)

  let many = Array.from({ length: 600 }, (_, i) => `r${i + 1}`)
  let removed: string[] = []
  await Promise.all([
    // Leaves only the "all" reason on even actions
    store.removeReason(many, { exceptIndex: 'odd', index: 'x' }, () => {
      removed.push('first')
    }),
    // Removes even actions, which lost the other reason above,
    // and changes odd ones
    store.removeReason(['all'], { maxAdded: 600 }, () => {
      removed.push('second')
    })
  ])

  expect(removed).toEqual(Array(300).fill('second'))
  let left = await all(store.get())
  expect(left).toHaveLength(300)
  expect(left.every(meta => meta.added % 2 === 1)).toBe(true)
  expect(left.every(meta => meta.reasons.length === 1)).toBe(true)
  expect(
    await db.select`SELECT COUNT(*)::int AS "count" FROM "logux_reason"`
  ).toEqual([{ count: 300 }])
})
