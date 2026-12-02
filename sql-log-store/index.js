import { idToTime, toSorted } from '@logux/core'

export function newerDatabaseError(part) {
  let error = new Error(`${part} from a newer Logux Client`)
  error.name = 'LoguxNewerDatabase'
  return error
}

function noPackerError(type) {
  let error = new Error(`No packer for ${type}`)
  error.name = 'LoguxNoPacker'
  return error
}

const TABLES = ['logux_log', 'logux_reason', 'logux_index', 'logux_extra']

const MIGRATIONS = [
  [
    `CREATE TABLE IF NOT EXISTS "logux_log" (` +
      `"added" BIGINT PRIMARY KEY, "id" TEXT UNIQUE, "sorted" TEXT,` +
      ` "action" TEXT, "meta" TEXT)`,
    `CREATE TABLE IF NOT EXISTS "logux_reason" (` +
      `"added" BIGINT, "reason" TEXT, PRIMARY KEY ("added", "reason"))`,
    `CREATE INDEX IF NOT EXISTS "logux_reason_reason"` +
      ` ON "logux_reason" ("reason")`,
    `CREATE TABLE IF NOT EXISTS "logux_index" (` +
      `"added" BIGINT, "name" TEXT, PRIMARY KEY ("added", "name"))`,
    `CREATE INDEX IF NOT EXISTS "logux_index_name" ON "logux_index" ("name")`,
    `CREATE TABLE IF NOT EXISTS "logux_extra" (` +
      `"key" TEXT PRIMARY KEY, "value" BIGINT)`
  ],
  [
    `ALTER TABLE "logux_log" ADD COLUMN "blob" BYTEA`,
    `CREATE INDEX IF NOT EXISTS "logux_log_sorted"` +
      ` ON "logux_log" ("sorted", "added")`,
    `INSERT INTO "logux_extra" ("key", "value") VALUES ('added', 0)`
  ]
]

const SYNCED = ['received', 'sent']

/**
 * How many actions to load in a single `get()` page.
 */
const PAGE_SIZE = 1000

/**
 * How many times to repeat a transaction, which was locked by another tab
 * writing to the same database.
 */
const RETRIES = 5

async function addTags(target, table, column, added, values) {
  for (let value of values ?? []) {
    await target.exec(
      `INSERT INTO "${table}" ("added", "${column}") VALUES (?, ?)`,
      [added, value]
    )
  }
}

function holders(count) {
  return Array(count).fill('?').join(', ')
}

/**
 * Another tab can keep the write lock, and SQLite drivers have no timeout
 * to wait for it, so we will just repeat the transaction.
 */
function isLocked(error) {
  let text = `${error.code} ${error.message}`
  return text.includes('SQLITE_BUSY') || text.includes('database is locked')
}

/**
 * Actions can keep binary data from `encryptActions()`, so `Uint8Array`
 * is marked by `$bytes` key in JSON.
 */
function parseJSONWithBinary(json) {
  if (!json.includes('"$bytes"')) return JSON.parse(json)
  return JSON.parse(json, (key, value) => {
    if (value && typeof value.$bytes === 'string') {
      return Uint8Array.from(atob(value.$bytes), char => char.charCodeAt(0))
    }
    return value
  })
}

async function removeEntries(target, added) {
  for (let table of ['logux_log', 'logux_reason', 'logux_index']) {
    await target.exec(
      `DELETE FROM "${table}" WHERE "added" IN (${holders(added.length)})`,
      added
    )
  }
}

function serializeToJSONWithBinary(data) {
  return JSON.stringify(data, (key, value) => {
    if (value instanceof Uint8Array) {
      let binary = ''
      for (let byte of value) binary += String.fromCharCode(byte)
      return { $bytes: btoa(binary) }
    }
    return value
  })
}

function toMeta(row) {
  let meta = parseJSONWithBinary(row.meta)
  meta.added = Number(row.added)
  return meta
}

function position(meta) {
  if (typeof meta === 'string') meta = { id: meta, time: idToTime(meta) }
  return toSorted({ ...meta, time: meta.time ?? 0 })
}

async function selectByCriteria(target, criteria) {
  let where = []
  let params = []
  if (criteria.index !== undefined) {
    where.push(
      `"added" IN (SELECT "added" FROM "logux_index" WHERE "name" = ?)`
    )
    params.push(criteria.index)
  }
  if (criteria.exceptIndex !== undefined) {
    where.push(
      `"added" NOT IN (SELECT "added" FROM "logux_index" WHERE "name" = ?)`
    )
    params.push(criteria.exceptIndex)
  }
  if (criteria.id !== undefined) {
    where.push('"id" = ?')
    params.push(criteria.id)
  }
  if (criteria.ids !== undefined) {
    where.push(`"id" IN (${holders(criteria.ids.length)})`)
    params.push(...criteria.ids)
  }
  if (criteria.minAdded !== undefined) {
    where.push('"added" >= ?')
    params.push(criteria.minAdded)
  }
  if (criteria.maxAdded !== undefined) {
    where.push('"added" <= ?')
    params.push(criteria.maxAdded)
  }
  if (criteria.olderThan) {
    where.push('"sorted" < ?')
    params.push(position(criteria.olderThan))
  }
  if (criteria.youngerThan) {
    where.push('"sorted" > ?')
    params.push(position(criteria.youngerThan))
  }
  return target.select(
    `SELECT "added", "action", "meta", "blob" FROM "logux_log"` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY "added"`,
    params
  )
}

/**
 * How many actions to write by a single `INSERT`: every row spends
 * a few query parameters, and drivers have a limit for them.
 */
const INSERT_SIZE = 100

async function insertTags(target, table, column, tags) {
  for (let i = 0; i < tags.length; i += INSERT_SIZE) {
    let chunk = tags.slice(i, i + INSERT_SIZE)
    await target.exec(
      `INSERT INTO "${table}" ("added", "${column}") VALUES ` +
        chunk.map(() => `(${holders(2)})`).join(', '),
      chunk.flat()
    )
  }
}

/**
 * Write all actions of a single `Log#add()` call: a query per action
 * made the first sync of an old account very slow, so every step here
 * takes the whole batch.
 */
async function addAll(store, tx, entries) {
  let ids = entries.map(entry => entry[1].id)
  let known = new Set(
    (
      await tx.driver.select(
        `SELECT "id" FROM "logux_log" WHERE "id" IN (${holders(ids.length)})`,
        ids
      )
    ).map(row => row.id)
  )

  let results = []
  let writing = []
  for (let entry of entries) {
    // A duplicate inside the batch must not reach the UNIQUE index
    if (known.has(entry[1].id)) {
      results.push(false)
    } else {
      known.add(entry[1].id)
      results.push(entry[1])
      writing.push(entry)
    }
  }
  if (writing.length === 0) return results

  // All `added` numbers of the batch are taken by a single query
  let [{ next }] = await tx.driver.select(
    `UPDATE "logux_extra" SET "value" = "value" + ?` +
      ` WHERE "key" = 'added' RETURNING "value" AS "next"`,
    [writing.length]
  )
  let first = Number(next) - writing.length

  let reasons = []
  let indexes = []
  let rows = []
  for (let i = 0; i < writing.length; i++) {
    let [action, meta] = writing[i]
    meta.added = first + i + 1

    let blob = null
    let body = action
    let packer = store.packers[action.type]
    if (meta.shadow) {
      body = { id: meta.id, type: 'shadow' }
    } else if (packer) {
      let packed = packer.pack(action)
      if (packed) {
        blob = packed.blob
        body = packed.action
      }
    }

    rows.push([
      meta.added,
      meta.id,
      toSorted(meta),
      serializeToJSONWithBinary(body),
      serializeToJSONWithBinary(meta),
      blob
    ])
    for (let reason of new Set(meta.reasons)) {
      reasons.push([meta.added, reason])
    }
    for (let index of new Set(meta.indexes)) indexes.push([meta.added, index])
  }

  for (let i = 0; i < rows.length; i += INSERT_SIZE) {
    let chunk = rows.slice(i, i + INSERT_SIZE)
    await tx.driver.exec(
      `INSERT INTO "logux_log"` +
        ` ("added", "id", "sorted", "action", "meta", "blob") VALUES ` +
        chunk.map(() => `(${holders(6)})`).join(', '),
      chunk.flat()
    )
  }
  await insertTags(tx.driver, 'logux_reason', 'reason', reasons)
  await insertTags(tx.driver, 'logux_index', 'name', indexes)

  // Materialized views commit together with the actions
  if (store.onAdd) {
    for (let [action, meta] of writing) await store.onAdd(tx, action, meta)
  }
  return results
}

/**
 * How many rows to read or change by a single query of `removeAll()`
 */
const CHANGE_SIZE = 250

function split(list, size) {
  let parts = []
  for (let i = 0; i < list.length; i += size) {
    parts.push(list.slice(i, i + size))
  }
  return parts
}

function matches(row, criteria, tags) {
  if (
    criteria.index !== undefined &&
    !tags.get(row.added)?.has(criteria.index)
  ) {
    return false
  }
  if (
    criteria.exceptIndex !== undefined &&
    tags.get(row.added)?.has(criteria.exceptIndex)
  ) {
    return false
  }
  if (criteria.id !== undefined && row.id !== criteria.id) return false
  if (criteria.ids !== undefined && !criteria.ids.includes(row.id)) return false
  if (criteria.minAdded !== undefined && row.added < criteria.minAdded) {
    return false
  }
  if (criteria.maxAdded !== undefined && row.added > criteria.maxAdded) {
    return false
  }
  if (criteria.olderThan && !(row.sorted < position(criteria.olderThan))) {
    return false
  }
  if (criteria.youngerThan && !(row.sorted > position(criteria.youngerThan))) {
    return false
  }
  return true
}

/**
 * Remove reasons of all `removeReason()` calls queued together by a few
 * queries: applying a `sync` message removes reasons of every changed row,
 * and a query per call made it slow. Every call sees the changes
 * of the previous ones, like separated calls.
 */
async function removeAll(store, target, calls) {
  let reasons = [...new Set(calls.flatMap(call => call[0]))]
  let rows = []
  for (let part of split(reasons, CHANGE_SIZE)) {
    rows.push(
      ...(await target.select(
        `SELECT "added", "id", "sorted", "action", "meta", "blob"` +
          ` FROM "logux_log" WHERE "added" IN (SELECT "added"` +
          ` FROM "logux_reason" WHERE "reason" IN (${holders(part.length)}))`,
        part
      ))
    )
  }
  let unique = new Map()
  for (let row of rows) {
    unique.set(Number(row.added), {
      added: Number(row.added),
      dropped: new Set(),
      id: row.id,
      meta: toMeta(row),
      removed: false,
      row,
      sorted: row.sorted
    })
  }
  let candidates = [...unique.values()].sort((a, b) => a.added - b.added)

  let names = new Set()
  for (let [, criteria] of calls) {
    if (criteria.index !== undefined) names.add(criteria.index)
    if (criteria.exceptIndex !== undefined) names.add(criteria.exceptIndex)
  }
  let tags = new Map()
  if (names.size > 0) {
    for (let part of split(candidates, CHANGE_SIZE)) {
      let found = await target.select(
        `SELECT "added", "name" FROM "logux_index"` +
          ` WHERE "added" IN (${holders(part.length)})` +
          ` AND "name" IN (${holders(names.size)})`,
        [...part.map(i => i.added), ...names]
      )
      for (let tag of found) {
        let added = Number(tag.added)
        if (!tags.has(added)) tags.set(added, new Set())
        tags.get(added).add(tag.name)
      }
    }
  }

  let results = calls.map(([removing, criteria]) => {
    let removed = []
    for (let item of candidates) {
      if (item.removed || !matches(item, criteria, tags)) continue
      let dropping = removing.filter(i => item.meta.reasons.includes(i))
      if (dropping.length === 0) continue
      item.meta.reasons = item.meta.reasons.filter(i => !dropping.includes(i))
      for (let reason of dropping) item.dropped.add(reason)
      if (item.meta.reasons.length === 0) {
        item.removed = true
        removed.push([store.toEntry(item.row)[0], item.meta])
      }
    }
    return removed
  })

  let changed = candidates.filter(i => !i.removed && i.dropped.size > 0)
  for (let part of split(changed, CHANGE_SIZE)) {
    await target.exec(
      `UPDATE "logux_log" SET "meta" = CASE "added"` +
        part.map(() => ' WHEN ? THEN ?').join('') +
        ` END WHERE "added" IN (${holders(part.length)})`,
      [
        ...part.flatMap(i => [i.added, serializeToJSONWithBinary(i.meta)]),
        ...part.map(i => i.added)
      ]
    )
  }
  let pairs = changed.flatMap(i => [...i.dropped].map(r => [i.added, r]))
  for (let part of split(pairs, CHANGE_SIZE)) {
    await target.exec(
      // Not row values: Postgres types `VALUES` parameters as text
      `DELETE FROM "logux_reason" WHERE ` +
        part.map(() => '("added" = ? AND "reason" = ?)').join(' OR '),
      part.flat()
    )
  }
  let removing = candidates.filter(i => i.removed).map(i => i.added)
  for (let part of split(removing, CHANGE_SIZE)) {
    await removeEntries(target, part)
  }
  return results
}

const AUTO_VACUUM = { full: 'FULL', incremental: 'INCREMENTAL', none: 'NONE' }

export class SqlLogStore {
  constructor(db, opts = {}) {
    this.db = db
    this.driver = db.driver
    this.queue = Promise.resolve()
    this.reading = new Set()
    this.packers = opts.packers ?? {}
    this.autoVacuum = opts.autoVacuum
    if (this.autoVacuum && !AUTO_VACUUM[this.autoVacuum]) {
      throw new Error(`Unknown autoVacuum mode ${this.autoVacuum}`)
    }
  }

  async add(entries) {
    if (entries.length === 0) return []
    if (this.destroyed) return entries.map(() => false)
    return this.write(tx => addAll(this, tx, entries))
  }

  async byId(id) {
    return this.read([null, null], async () => {
      await this.init()
      let [row] = await this.driver.select(
        `SELECT "added", "action", "meta", "blob" FROM "logux_log"` +
          ` WHERE "id" = ?`,
        [id]
      )
      return row ? this.toEntry(row) : [null, null]
    })
  }

  async has(ids) {
    if (ids.length === 0) return []
    return this.read([], async () => {
      await this.init()
      let rows = await this.driver.select(
        `SELECT "id" FROM "logux_log" WHERE "id" IN (${holders(ids.length)})`,
        ids
      )
      return rows.map(row => row.id)
    })
  }

  async changeMeta(id, diff) {
    return this.write(async tx => {
      let [row] = await tx.driver.select(
        `SELECT "added", "meta" FROM "logux_log" WHERE "id" = ?`,
        [id]
      )
      if (!row) return false

      let meta = parseJSONWithBinary(row.meta)
      for (let key in diff) meta[key] = diff[key]
      await tx.driver.exec(
        `UPDATE "logux_log" SET "meta" = ? WHERE "added" = ?`,
        [serializeToJSONWithBinary(meta), row.added]
      )
      if (diff.reasons) {
        await tx.driver.exec(`DELETE FROM "logux_reason" WHERE "added" = ?`, [
          row.added
        ])
        await addTags(
          tx.driver,
          'logux_reason',
          'reason',
          row.added,
          new Set(diff.reasons)
        )
      }
      return true
    })
  }

  async clean() {
    await this.write(async tx => {
      for (let table of TABLES) {
        await tx.driver.exec(`DELETE FROM "${table}"`, [])
      }
      // The counter can be reset only together with `sent` and `received`
      await tx.driver.exec(
        `INSERT INTO "logux_extra" ("key", "value") VALUES ('added', 0)`,
        []
      )
    })
  }

  async get(opts = {}) {
    return this.read({ entries: [] }, async () => {
      await this.init()
      return this.page(opts)
    })
  }

  async getLastAdded() {
    return this.read(0, async () => {
      await this.init()
      let [row] = await this.driver.select(
        `SELECT "value" FROM "logux_extra" WHERE "key" = 'added'`,
        []
      )
      return Number(row.value)
    })
  }

  async getLastSynced() {
    return this.read({ received: 0, sent: 0 }, async () => {
      await this.init()
      let rows = await this.driver.select(
        `SELECT "key", "value" FROM "logux_extra"` +
          ` WHERE "key" IN (${holders(SYNCED.length)})`,
        SYNCED
      )
      let synced = { received: 0, sent: 0 }
      for (let row of rows) synced[row.key] = Number(row.value)
      return synced
    })
  }

  init() {
    if (!this.initing) {
      this.initing = this.setAutoVacuum().then(() =>
        this.transaction(async tx => {
          // Format of this table will never change, so we can read it
          // before we will know the version of other tables
          await tx.driver.exec(
            `CREATE TABLE IF NOT EXISTS "logux_version" ("version" BIGINT)`,
            []
          )
          let [row] = await tx.driver.select(
            `SELECT "version" FROM "logux_version"`,
            []
          )
          let version = row ? Number(row.version) : 0
          if (version > MIGRATIONS.length) {
            throw newerDatabaseError('Log')
          }
          if (version === MIGRATIONS.length) return

          for (let migration of MIGRATIONS.slice(version)) {
            for (let sql of migration) await tx.driver.exec(sql, [])
          }
          await tx.driver.exec(`DELETE FROM "logux_version"`, [])
          await tx.driver.exec(
            `INSERT INTO "logux_version" ("version") VALUES (?)`,
            [MIGRATIONS.length]
          )
        })
      )
    }
    return this.initing
  }

  async setAutoVacuum() {
    // SQLite can change the mode only before the first table was created
    // and not inside `BEGIN IMMEDIATE` transaction
    if (this.autoVacuum) {
      await this.driver.exec(
        `PRAGMA auto_vacuum = ${AUTO_VACUUM[this.autoVacuum]}`,
        []
      )
    }
  }

  /**
   * Pages are loaded from the newest actions to the oldest ones by keyset
   * pagination, so a big log will not be loaded into the memory at once.
   */
  async page(opts, cursor) {
    return this.read({ entries: [] }, () => this.loadPage(opts, cursor))
  }

  async loadPage(opts, cursor) {
    let created = opts.order === 'created'
    let where = []
    let params = []
    if (opts.index) {
      where.push(
        `"added" IN (SELECT "added" FROM "logux_index" WHERE "name" = ?)`
      )
      params.push(opts.index)
    }
    if (opts.reason) {
      where.push(
        `"added" IN (SELECT "added" FROM "logux_reason" WHERE "reason" = ?)`
      )
      params.push(opts.reason)
    }
    if (cursor) {
      where.push(
        created ? `("sorted", "added") < (${holders(2)})` : `"added" < ?`
      )
      params.push(...cursor)
    }
    let order = created ? `"sorted" DESC, "added" DESC` : `"added" DESC`
    let rows = await this.driver.select(
      `SELECT * FROM "logux_log"` +
        (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
        ` ORDER BY ${order} LIMIT ${PAGE_SIZE}`,
      params
    )
    rows.reverse()

    let page = { entries: rows.map(this.toEntry, this) }
    if (rows.length === PAGE_SIZE) {
      let oldest = rows[0]
      let next = created ? [oldest.sorted, oldest.added] : [oldest.added]
      page.next = () => this.page(opts, next)
    }
    return page
  }

  async remove(id) {
    return this.write(async tx => {
      let [row] = await tx.driver.select(
        `SELECT "added", "action", "meta", "blob" FROM "logux_log"` +
          ` WHERE "id" = ?`,
        [id]
      )
      if (!row) return false
      await removeEntries(tx.driver, [row.added])
      return this.toEntry(row)
    })
  }

  async addReason(reasons, criteria) {
    if (criteria.ids && criteria.ids.length === 0) return
    await this.write(async tx => {
      let rows = await selectByCriteria(tx.driver, criteria)
      for (let row of rows) {
        // The action is not touched here, so it is not unpacked
        let meta = toMeta(row)
        let missing = [...new Set(reasons)].filter(
          i => !meta.reasons.includes(i)
        )
        if (missing.length === 0) continue
        meta.reasons = meta.reasons.concat(missing)
        await tx.driver.exec(
          `UPDATE "logux_log" SET "meta" = ? WHERE "added" = ?`,
          [serializeToJSONWithBinary(meta), meta.added]
        )
        await addTags(tx.driver, 'logux_reason', 'reason', meta.added, missing)
      }
    })
  }

  async removeReason(reasons, criteria, callback) {
    if (criteria.ids && criteria.ids.length === 0) return
    // Callbacks are called after the commit, so they will not see
    // the database in the middle of the changes
    let cleaned = await this.write(undefined, [reasons, criteria])
    for (let [action, meta] of cleaned ?? []) callback(action, meta)
  }

  onTransactionAdd(callback) {
    this.onAdd = callback
  }

  async setLastSynced(values) {
    await this.write(async tx => {
      for (let key of SYNCED) {
        if (values[key] !== undefined) {
          await tx.driver.exec(
            `INSERT INTO "logux_extra" ("key", "value") VALUES (?, ?)` +
              ` ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`,
            [key, values[key]]
          )
        }
      }
    })
  }

  toEntry(row) {
    let meta = toMeta(row)
    let action = parseJSONWithBinary(row.action)
    if (row.blob) {
      let packer = this.packers[action.type]
      if (!packer) throw noPackerError(action.type)
      action = packer.unpack({ action, blob: row.blob })
    }
    return [action, meta]
  }

  async transaction(callback) {
    for (let i = 0; ; i++) {
      try {
        // Immediate transaction takes the write lock before our `SELECT`,
        // so another tab can’t change the data before our `INSERT`
        return await this.db.transaction(callback, { immediate: true })
      } catch (e) {
        if (i === RETRIES || !isLocked(e)) throw e
        // Give another tab a time to finish its transaction
        await new Promise(resolve => {
          setTimeout(resolve, i * 10)
        })
      }
    }
  }

  // Actions of a single `sync` message are added one by one, so a transaction
  // per action made the first sync of an old account very slow. Writes, which
  // were queued while the previous transaction was running, share the next one
  async destroy() {
    this.destroyed = true
    await this.queue
    await Promise.allSettled(this.reading)
  }

  // Reads after destroy() return nothing, since the app can close
  // the database right after it. For instance, it stops `log.each()`
  // of the node’s synchronization on the next page.
  async read(empty, callback) {
    if (this.destroyed) return empty
    let reading = callback()
    this.reading.add(reading)
    try {
      return await reading
    } finally {
      this.reading.delete(reading)
    }
  }

  write(callback, removing) {
    // The app can close the database right after the client was destroyed
    if (this.destroyed) return Promise.resolve()
    if (!this.batch) {
      let batch = (this.batch = [])
      this.queue = this.queue
        .then(async () => {
          this.batch = undefined
          await this.init()
          try {
            await this.transaction(async tx => {
              let i = 0
              while (i < batch.length) {
                if (batch[i].removing) {
                  let group = []
                  while (batch[i]?.removing) group.push(batch[i++])
                  let results = await removeAll(
                    this,
                    tx.driver,
                    group.map(job => job.removing)
                  )
                  group.forEach((job, k) => {
                    job.result = results[k]
                  })
                } else {
                  batch[i].result = await batch[i].callback(tx)
                  i += 1
                }
              }
            })
          } catch (e) {
            // A failed write rolls back the whole transaction, so the other
            // writes of the batch must be repeated by their callers too
            for (let job of batch) job.reject(e)
            return
          }
          for (let job of batch) job.resolve(job.result)
        })
        .catch(() => {})
    }
    return new Promise((resolve, reject) => {
      this.batch.push({ callback, reject, removing, resolve })
    })
  }
}
