import { defineAction } from '@logux/actions'
import { fromCompat, sortedToMeta, toCompat, toSorted } from '@logux/core'
import { createNanoEvents } from 'nanoevents'
import { nanoid } from 'nanoid'
import { atom, computed } from 'nanostores'

import { migrateAction } from '../client/index.js'
import { newerDatabaseError } from '../sql-log-store/index.js'

function column(type, opts = {}) {
  if (typeof opts === 'string') opts = { sql: opts }
  return { required: !('default' in opts), type, ...opts }
}

export function string(opts) {
  return column('TEXT', opts)
}

export function number(opts) {
  return column('DOUBLE PRECISION', opts)
}

export function boolean(opts) {
  return column('BOOLEAN', opts)
}

export function bigint(opts) {
  return column('BIGINT', opts)
}

export function oneOf(values, opts) {
  return { ...column('TEXT', opts), values }
}

export function json(shape, opts) {
  return { ...column('JSON', opts), shape }
}

export function defineCrdtTable(plural, schema, indexes = []) {
  return {
    changed: defineAction(`${plural}/changed`),
    created: defineAction(`${plural}/created`),
    deleted: defineAction(`${plural}/deleted`),
    indexes,
    plural,
    schema
  }
}

export function optional(col) {
  return { ...col, nullable: true, required: false }
}

/**
 * JSON and boolean columns have a conversion: the database keeps JSON
 * as text (SQLite) or `JSONB` (PGlite) and SQLite has no booleans,
 * but rows must have the same values as the actions
 */
function toDb(col, value, dialect) {
  if (col.type === 'JSON') return value === null ? value : JSON.stringify(value)
  if (dialect === 'sqlite' && typeof value === 'boolean') return value ? 1 : 0
  return value
}

function fromDb(col, value) {
  if (col.type === 'JSON' && typeof value === 'string') return JSON.parse(value)
  if (col.type === 'BOOLEAN' && typeof value === 'number') return value !== 0
  return value
}

function mapStore(store, map) {
  let mapped = computed(store, value => {
    if (value.status !== 'ready') return value
    return { status: 'ready', value: map(value.value) }
  })
  mapped.loading = store.loading
  return mapped
}

function isConverted(col) {
  return col.type === 'JSON' || col.type === 'BOOLEAN'
}

/**
 * Prefix of columns with sortable meta of the last change of every field
 * for CRDT LWW.
 */
const META = 'updatedAt_'

export function withoutMeta(rows) {
  return rows.map(row => {
    return Object.fromEntries(
      Object.entries(row).filter(([key]) => !key.startsWith(META))
    )
  })
}

export function withMeta(row) {
  let meta = {}
  for (let key of Object.keys(row)) {
    if (key !== 'id') meta[`${META}${key}`] = null
  }
  return { ...row, ...meta }
}

export function mapCrdtFields(action, fn) {
  if (action.records) {
    return {
      ...action,
      records: action.records.map(({ id, ...fields }) => ({
        ...fn(fields),
        id
      }))
    }
  } else if (action.fields) {
    return { ...action, fields: fn(action.fields) }
  } else {
    return action
  }
}

export async function crdtTableToActions(tables, opts = {}) {
  let all = []
  for (let table of tables) {
    let { driver, plural } = table
    let schema = opts.schema?.[plural] ?? table.schema
    let rows = await driver.select(
      `SELECT * FROM "${plural}" ORDER BY "id"`,
      []
    )
    // Cells of all rows grouped by the meta of their last change
    let cells = new Map()
    // The oldest meta of every row becomes its created action
    let oldest = new Map()
    // The created action has all fields of the row, since reducers expect
    // the whole row in it. Newer changed actions set the right meta later.
    let full = new Map()
    for (let row of rows) {
      let current = {}
      full.set(row.id, current)
      for (let key in schema) {
        let sorted = row[`${META}${key}`]
        if (!sorted) continue
        let metaRows = cells.get(sorted)
        if (!metaRows) {
          metaRows = new Map()
          cells.set(sorted, metaRows)
        }
        let fields = metaRows.get(row.id)
        if (!fields) {
          fields = {}
          metaRows.set(row.id, fields)
        }
        fields[key] = fromDb(schema[key], row[key])
        current[key] = fields[key]
        let min = oldest.get(row.id)
        if (!min || sorted < min) oldest.set(row.id, sorted)
      }
    }
    for (let [sorted, metaRows] of cells) {
      let created = false
      for (let id of metaRows.keys()) {
        if (oldest.get(id) === sorted) {
          created = true
          metaRows.set(id, full.get(id))
        }
      }
      let action
      if (metaRows.size === 1) {
        let [id, fields] = metaRows.entries().next().value
        action = {
          fields,
          id,
          type: `${plural}/${created ? 'created' : 'changed'}`
        }
      } else if (created) {
        // Rows with older cells already exist on the replay,
        // so the created action only updates them
        let records = []
        for (let [id, fields] of metaRows) records.push({ id, ...fields })
        action = { records, type: `${plural}/created` }
      } else {
        // A changed batch wrote the same values to every row, so the union
        // of the survived cells restores the original fields
        let fields = {}
        let ids = []
        for (let [id, survived] of metaRows) {
          ids.push(id)
          Object.assign(fields, survived)
        }
        action = { fields, ids, type: `${plural}/changed` }
      }
      all.push([sorted, action])
    }
  }
  // The replay must create the row before applying its changed actions
  all.sort((a, b) => {
    if (a[0] < b[0]) return -1
    if (a[0] > b[0]) return 1
    return 0
  })
  if (!opts.nodeId) {
    return all.map(([sorted, action]) => [action, sortedToMeta(sorted)])
  }
  let used = new Set()
  return all.map(([sorted, action]) => {
    let meta = sortedToMeta(sorted)
    let time = fromCompat(meta.id.split(' ')[0])
    // Rows could be changed by different nodes at the same millisecond
    while (used.has(time)) time += 1
    used.add(time)
    return [action, { id: `${toCompat(time)} ${opts.nodeId}`, time: meta.time }]
  })
}

/**
 * Version of the internal database format to update database on changes.
 */
const LOGUX_CRDT_TABLE_VERSION = 1

function sqlType(col, dialect) {
  if (col.type !== 'JSON') return col.type
  return dialect === 'pglite' ? 'JSONB' : 'TEXT'
}

function columnSql(name, col, dialect) {
  let sql = `"${name}" ${sqlType(col, dialect)}`
  if (col.values) {
    let values = col.values.map(i => `'${i.replaceAll("'", "''")}'`)
    sql += ` CHECK ("${name}" IN (${values.join(', ')}))`
  }
  let extra = col.sql
  if (extra && typeof extra === 'object') extra = extra[dialect]
  if (extra) sql += ` ${extra}`
  return sql
}

/**
 * Table with the service data of the Logux itself: `schema` with the hash
 * of this database, `version` with the format of the tables
 * and `subprotocol` of the client, which wrote the data.
 */
const SERVICE = 'logux_crdt'

async function readService(target, key) {
  let rows = await target.select(
    `SELECT "value" FROM "${SERVICE}" WHERE "key" = ?`,
    [key]
  )
  return rows[0]?.value
}

function writeService(target, key, value) {
  return target.exec(
    `INSERT INTO "${SERVICE}" ("key", "value") VALUES (?, ?)` +
      ` ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`,
    [key, value]
  )
}

function createTableSql(plural, schema, dialect) {
  let columns = ['"id" TEXT PRIMARY KEY']
  let metas = []
  for (let name in schema) {
    columns.push(columnSql(name, schema[name], dialect))
    metas.push(`"${META}${name}" TEXT`)
  }
  return (
    `CREATE TABLE IF NOT EXISTS "${plural}"` +
    ` (${columns.concat(metas).join(', ')})`
  )
}

function indexSql(plural, schema, index, names) {
  if (index.sql) return index.sql
  let columns = index.columns ?? index
  if (typeof columns === 'string') columns = [columns]
  let name = plural
  let parts = []
  for (let col of columns) {
    // Everything after the column name (`DESC`, `COLLATE`, operator class)
    // is passed to the database as is
    let space = col.indexOf(' ')
    let head = space === -1 ? col : col.slice(0, space)
    let field = head.startsWith(META) ? head.slice(META.length) : head
    if (head !== 'id' && !schema[field]) {
      throw new Error(`Unknown column "${head}" in "${plural}" index`)
    }
    name += `_${head}`
    parts.push(`"${head}"${space === -1 ? '' : col.slice(space)}`)
  }
  // `IF NOT EXISTS` would silently skip the second index with the same name
  if (names.has(name)) {
    throw new Error(`Duplicate index name "${name}"`)
  }
  names.add(name)
  return (
    `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${name}"` +
    ` ON "${plural}" (${parts.join(', ')})`
  )
}

/**
 * How many actions to apply in a single transaction.
 */
const CHUNK_SIZE = 1000

/**
 * Max bound parameters in a single query: SQLite limits it to 32766
 * and Postgres (PGlite) to 65535.
 */
const MAX_PARAMS = 32766

/**
 * The last write to every connection: two databases can share a connection,
 * where a transaction can not be started inside another one.
 */
const WRITES = new WeakMap()

/**
 * How long to keep the apply lock after the last write before another tab
 * can take it.
 */
const APPLY_LOCK_IDLE = 300

const VERBS = new Set(['changed', 'created', 'deleted'])

export function parseCrdtType(type, crdt) {
  let slash = type.lastIndexOf('/')
  if (slash === -1) return false
  let plural = type.slice(0, slash)
  let verb = type.slice(slash + 1)
  if (!Object.hasOwn(crdt.tables, plural) || !VERBS.has(verb)) return false
  return { plural, verb }
}

export function parseCrdtRows(action) {
  if (action.records) return action.records.map(fields => [fields.id, fields])
  return (action.ids ?? [action.id]).map(id => [id, action.fields])
}

export function parseCrdtAction(action, crdt) {
  let parsed = parseCrdtType(action.type, crdt)
  if (!parsed) return false
  let schema = crdt.tables[parsed.plural]
  parsed.rows = parseCrdtRows(action).map(([id, fields]) => {
    let names = []
    for (let key in fields) {
      if (schema[key] && fields[key] !== undefined) names.push(key)
    }
    return [id, names]
  })
  return parsed
}

function holders(count) {
  return '?, '.repeat(count - 1) + '?'
}

function splitBy(list, size) {
  let parts = []
  for (let i = 0; i < list.length; i += size) {
    parts.push(list.slice(i, i + size))
  }
  return parts
}

async function execAll(target, queries) {
  for (let query of queries) {
    await target.exec(query[0], query[1])
  }
}

function blockClosing(e) {
  e.returnValue = 'applying'
  return 'applying'
}

function hasWindow() {
  return typeof window !== 'undefined' && !!window.addEventListener
}

function sortKeys(object, map) {
  let sorted = {}
  for (let key of Object.keys(object).sort()) {
    sorted[key] = map ? map(object[key], key) : object[key]
  }
  return sorted
}

function shapeHash(shape) {
  if (Array.isArray(shape)) return [shapeColumnHash(shape[0])]
  return sortKeys(shape, shapeColumnHash)
}

function shapeColumnHash(col) {
  return {
    nullable: col.nullable,
    shape: col.shape && shapeHash(col.shape),
    type: col.type,
    values: col.values
  }
}

export function createCrdtDatabase(client, db, opts = {}) {
  let dialect = opts.dialect ?? 'sqlite'
  let storageKey = opts.key ?? `${client.options.prefix}:db`
  let sync = opts.sync ?? true
  let emitter = createNanoEvents()
  // Without localStorage (SSR, React Native) the schema is kept in memory
  let storage =
    opts.storage ?? (typeof localStorage === 'undefined' ? {} : localStorage)
  // The flag of the interrupted migration must survive the drop of
  // the tables, so it is kept outside the database
  let migratingKey = `${storageKey}:migrating`
  let driver = db.driver
  db.pause()

  let status = atom('initializing')
  let tables = Object.create(null)
  let tableIndexes = {}
  let indexNames = new Set()
  let actions = Object.create(null)
  let actionVersions = Object.create(null)

  let prepared
  let ready = new Promise(resolve => {
    prepared = resolve
  })

  let compared
  let checked = new Promise(resolve => {
    compared = resolve
  })

  let reported = false
  let rebuilding

  function corrupted(reason, error) {
    if (reported) return
    reported = true
    if (emitter.events.corrupted?.length) {
      emitter.emit('corrupted', reason, error)
    } else if (error) {
      // The database error must not be lost, if the app has no listener
      throw error
    }
  }

  // The database, which hangs instead of throwing the error, never resolves
  // `ready`, so nothing else will detect it
  let timeout
  if (opts.timeout) {
    timeout = setTimeout(() => {
      breakDatabase(undefined, 'timeout')
    }, opts.timeout)
  }

  /**
   * `checked` and `ready` resolve `false`, when the database was stopped
   * before them, became `outdated` or `broken`
   */
  function isWorking() {
    return (
      !destroyed && status.value !== 'outdated' && status.value !== 'broken'
    )
  }

  function setReady() {
    clearTimeout(timeout)
    compared(isWorking())
    prepared(isWorking() && status.value === 'ready')
  }

  let started = false
  let hash
  let pending = []
  let pendingIds = new Set()
  let waiting = new Map()
  let inlined = new Set()
  let alreadyApplied = new WeakSet()
  let blocking = false
  let draining
  let sqlStore
  let destroyed = false
  let unbindStorage = () => {}
  let lockRequest = new AbortController()
  let applyLock
  let applyLockRelease
  let applyLockTimer

  function unblockClosing() {
    if (blocking && hasWindow()) {
      window.removeEventListener('beforeunload', blockClosing)
    }
    blocking = false
  }

  // Actions are already in the log, so they will be applied on the next
  // start. But the user will see the old data until the tab will be closed.
  function pushToApply(entry) {
    if (destroyed || status.value === 'outdated') return
    let id = entry[1].id
    if (pendingIds.has(id)) return
    if (!blocking && hasWindow()) {
      window.addEventListener('beforeunload', blockClosing)
      blocking = true
    }
    pendingIds.add(id)
    pending.push(entry)
    if (rebuilding) rebuilding.total += 1
  }

  /**
   * `ready` is resolved also on destroy() and on errors, when the tables
   * can be missing or the app can close the database
   */
  async function readable() {
    return (await ready) && !destroyed && status.value === 'ready'
  }

  function newMeta() {
    return sync ? { sync: true } : {}
  }

  /**
   * Promise for `table.create()`, `table.update()`, `table.delete()`
   * and custom actions to resolve them only after the action was applied
   * to the database, not after it was added to the log.
   */
  function applied(meta) {
    if (!meta || !pendingIds.has(meta.id)) return undefined
    return new Promise((resolve, reject) => {
      let list = waiting.get(meta.id)
      if (!list) {
        list = []
        waiting.set(meta.id, list)
      }
      list.push([resolve, reject])
    })
  }

  /**
   * Actions collected by `crdt.batch()` to add them by a single `Log#add()`
   */
  let collecting

  /**
   * Add the action to the log and wait until it will be applied.
   * Inside `crdt.batch()` the action is only collected.
   */
  function addAndApply(action) {
    if (!collecting) {
      return client.log.add(action, newMeta()).then(applied)
    }
    let entry = { action, meta: newMeta() }
    let promise = new Promise((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
    collecting.push(entry)
    // The callback of batch() is synchronous, so it can’t await the promise.
    // Errors are reported by the promise of batch().
    promise.catch(() => {})
    entry.promise = promise
    return promise
  }

  function stopWaiting(ids, error) {
    for (let id of ids) {
      let list = waiting.get(id)
      if (!list) continue
      waiting.delete(id)
      for (let [resolve, reject] of list) {
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }
    }
  }

  function takeApplyLock() {
    applyLock ??= new Promise((taken, failed) => {
      navigator.locks
        .request(`${storageKey}:apply`, { signal: lockRequest.signal }, () => {
          // The lock is kept until `releaseApplyLock()` resolves this promise
          return new Promise(release => {
            applyLockRelease = release
            taken()
          })
        })
        .catch(error => {
          applyLock = undefined
          failed(error)
        })
    })
    return applyLock
  }

  function releaseApplyLock() {
    clearTimeout(applyLockTimer)
    applyLockTimer = undefined
    // The request, which was not granted yet, will be released after
    // the write or aborted by `lockRequest`. Forgetting it here will take
    // the second lock with the same name and will block the tab forever.
    if (applyLockRelease) {
      applyLock = undefined
      applyLockRelease()
      applyLockRelease = undefined
    }
  }

  function releaseApplyLockLater() {
    clearTimeout(applyLockTimer)
    applyLockTimer = setTimeout(releaseApplyLock, APPLY_LOCK_IDLE)
  }

  // Taking the Web Lock costs a round trip to the browser process, and
  // the app writes to the tables action by action, so the lock is taken
  // once for the whole burst and is released a little after the last write
  function withApplyLock(callback) {
    if (typeof navigator !== 'undefined' && navigator.locks) {
      clearTimeout(applyLockTimer)
      applyLockTimer = undefined
      return takeApplyLock().then(callback).finally(releaseApplyLockLater)
    } else {
      return callback()
    }
  }

  // The lock is taken outside of the queue: a database waiting for its turn
  // must not block another database, which is not waiting for the lock
  function writeToTables(callback) {
    return withApplyLock(() => inTransaction(callback))
  }

  function inTransaction(callback) {
    let store = client.log.store
    // The log store has its own queue for the same connection,
    // so its writes must go through it, not around it
    if (store.write && store.driver === driver) return store.write(callback)
    let previous = WRITES.get(driver) ?? Promise.resolve()
    let result = previous.then(() => db.transaction(callback))
    WRITES.set(
      driver,
      result.catch(() => {})
    )
    return result
  }

  function drain() {
    if (!draining) {
      let applying = applyPending()
      draining = applying.finally(() => {
        draining = undefined
        if (pending.length === 0) unblockClosing()
      })
      // The action added after the loop’s end, but before `finally`, got
      // the finished `draining` from this function, so nobody would apply it
      void applying.then(
        finished => {
          if (finished && pending.length > 0) void drain()
        },
        () => {}
      )
    }
    return draining
  }

  async function applyPending() {
    while (pending.length > 0) {
      if (destroyed || status.value === 'outdated') return false
      let chunk = pending.splice(0, CHUNK_SIZE)
      let ids = chunk.map(entry => entry[1].id)
      try {
        await writeToTables(async tx => {
          for (let entry of chunk) {
            await applyAndEmit(tx, entry[0], entry[1])
          }
        })
      } catch (e) {
        // Actions still have the reason, so this or another tab
        // will apply them on the next start
        pending.unshift(...chunk)
        stopWaiting(ids, e)
        return false
      }
      for (let id of ids) pendingIds.delete(id)
      stopWaiting(ids)
      if (rebuilding) {
        rebuilding.applied += chunk.length
        emitter.emit('migratingProgress', rebuilding.applied, rebuilding.total)
      }
      // Reasons are removed by a single call after the commit: applying
      // the action twice is safe, but losing it will keep the database
      // incomplete forever. Actions, which were never written to the log,
      // have no reason to remove.
      // Metas of restored actions from repeat() have no reasons at all
      if (chunk.some(entry => entry[1].reasons?.includes('applying-to-db'))) {
        await client.log.removeReason('applying-to-db', { ids })
      }
    }
    return true
  }

  function checkDefine() {
    if (started) {
      throw new Error('Defined tables sync')
    }
  }

  function isKnown(type) {
    return !!actions[type] || !!parseCrdtType(type, crdt)
  }

  /**
   * Changes of the rows, which were missing during the tables rebuild.
   * The log is replayed before the rows of the old tables, so the row
   * could still come and the change is applied again at the end.
   */
  let missed

  async function applyAction(action, meta, tx) {
    let custom = actions[action.type]
    if (custom) {
      await custom(tx, action, meta)
      return
    }

    let parsed = parseCrdtType(action.type, crdt)
    if (!parsed) return
    let { plural, verb } = parsed
    // Sortable meta can be compared by SQL and by JS strings
    let sorted = toSorted(meta)
    let schema = tables[plural]
    let target = tx.driver

    if (verb === 'deleted') {
      let ids = action.ids ?? [action.id]
      if (ids.length === 0) return [[], []]
      for (let part of splitBy(ids, MAX_PARAMS)) {
        await target.exec(
          `DELETE FROM "${plural}" WHERE "id" IN (${holders(part.length)})`,
          part
        )
      }
      return [[], []]
    }

    let records = parseCrdtRows(action)
    if (records.length === 0) return [[], []]

    // Cells addressed by the action: the cells it lost are `touched`
    // without `won`
    let touched = []
    let columns = new Set()
    for (let [id, fields] of records) {
      for (let key in fields) {
        if (schema[key] && fields[key] !== undefined) {
          touched.push([plural, id, key])
          columns.add(key)
        }
      }
    }
    if (columns.size === 0) return [[], []]

    // Only meta of the fields from the action is necessary to resolve conflicts
    let metaColumns = ['"id"']
    for (let key of columns) metaColumns.push(`"${META}${key}"`)
    let known = new Map()
    for (let part of splitBy(records, MAX_PARAMS)) {
      let rows = await target.select(
        `SELECT ${metaColumns.join(', ')} FROM "${plural}"` +
          ` WHERE "id" IN (${holders(part.length)})`,
        part.map(record => record[0])
      )
      for (let row of rows) known.set(row.id, row)
    }

    let won = []
    let inserts = []
    let updates = new Map()
    let missing = []
    for (let [id, fields] of records) {
      let row = known.get(id)
      let insert = row === undefined
      if (insert) {
        if (verb === 'changed') {
          if (missed) missing.push({ ...fields, id })
          continue
        }
        row = {}
        known.set(id, row)
      }
      let keys = []
      let values = []
      for (let key in fields) {
        let last = row[`${META}${key}`]
        if (
          schema[key] &&
          fields[key] !== undefined &&
          (!last || last < sorted)
        ) {
          keys.push(key)
          values.push(toDb(schema[key], fields[key], dialect))
          // Keep meta for the next record with the same ID in this batch
          row[`${META}${key}`] = sorted
        }
      }
      if (keys.length === 0) continue
      for (let key of keys) won.push([plural, id, key])
      if (insert) {
        // The row is built by the column list of the whole action below
        let record = Object.create(null)
        for (let i = 0; i < keys.length; i++) record[keys[i]] = values[i]
        inserts.push([id, record])
      } else {
        // Rows with the same changes are updated by a single query,
        // since all of them get the same action’s meta ID
        let groupKey = JSON.stringify([keys, values])
        let group = updates.get(groupKey)
        if (!group) {
          group = { ids: [], keys, values }
          updates.set(groupKey, group)
        }
        group.ids.push(id)
      }
    }

    // Fill `default` on empty column
    for (let [, record] of inserts) {
      for (let key in schema) {
        let col = schema[key]
        if (key in record || !('default' in col)) continue
        record[key] = toDb(
          col,
          typeof col.default === 'function' ? col.default() : col.default,
          dialect
        )
        columns.add(key)
      }
    }

    let queries = []
    if (inserts.length > 0) {
      // All fields of the action are used as columns and fields missing
      // in the record are inserted as NULL, so records with different
      // fields still fit into a single query
      let all = [...columns]
      let names = ['"id"']
      for (let key of all) names.push(`"${key}"`)
      for (let key of all) names.push(`"${META}${key}"`)
      let row = `(${holders(names.length)})`
      let size = Math.floor(MAX_PARAMS / names.length)
      for (let part of splitBy(inserts, size)) {
        let params = []
        for (let [id, record] of part) {
          params.push(id)
          for (let key of all) params.push(key in record ? record[key] : null)
          for (let key of all) params.push(key in record ? sorted : null)
        }
        queries.push([
          `INSERT INTO "${plural}" (${names.join(', ')})` +
            ` VALUES ${Array(part.length).fill(row).join(', ')}`,
          params
        ])
      }
    }
    for (let group of updates.values()) {
      let sets = []
      for (let key of group.keys) sets.push(`"${key}" = ?`)
      for (let key of group.keys) sets.push(`"${META}${key}" = ?`)
      let setParams = [...group.values, ...group.keys.map(() => sorted)]
      for (let ids of splitBy(group.ids, MAX_PARAMS - setParams.length)) {
        queries.push([
          `UPDATE "${plural}" SET ${sets.join(', ')}` +
            ` WHERE "id" IN (${holders(ids.length)})`,
          [...setParams, ...ids]
        ])
      }
    }

    await execAll(target, queries)
    if (missing.length > 0) {
      missed.push([
        missing.length === records.length
          ? action
          : { records: missing, type: action.type },
        meta
      ])
      // Cells of the missing rows were not touched yet
      let ids = new Set(missing.map(record => record.id))
      touched = touched.filter(cell => !ids.has(cell[1]))
    }
    return [won, touched]
  }

  async function applyAndEmit(tx, action, meta) {
    let cells = await applyAction(action, meta, tx)
    if (!cells) return
    // Listeners write to the applying transaction, so they can not be parallel
    let listeners = emitter.events.applied
    if (listeners) {
      for (let listener of listeners) {
        await listener(tx, action, meta, cells[0], cells[1])
      }
    }
    let tableListeners = emitter.events[action.type]
    if (tableListeners) {
      let rows
      if (action.type.endsWith('/deleted')) {
        rows = action.ids ?? [action.id]
      } else {
        rows = parseCrdtRows(action).map(([id, fields]) => {
          if (!action.records) return [id, fields]
          let { id: recordId, ...rest } = fields
          return [recordId, rest]
        })
      }
      if (rows.length === 0) return
      for (let listener of tableListeners) {
        await listener(tx, rows, action, meta)
      }
    }
  }

  async function applyInline(tx, action, meta) {
    if (destroyed || status.value === 'outdated') return
    if (alreadyApplied.has(meta)) return
    // Actions with the reason are applied by batches, which remove
    // the reasons of the whole batch by a single call
    if (meta.reasons.includes('applying-to-db')) return
    if (!isKnown(action.type)) return
    await applyAndEmit(tx, action, meta)
    inlined.add(meta.id)
  }

  function becomeReady() {
    let store = client.log.store
    // Actions of this tab will be applied in the same transaction,
    // which writes them to the log, so `await table.update()` will mean
    // that the row was already changed
    if (!destroyed && store.onTransactionAdd && store.driver === driver) {
      sqlStore = store
      sqlStore.onTransactionAdd(applyInline)
    }
    status.set('ready')
    db.resume()
    setReady()
    if (pending.length > 0) void drain()
  }

  async function createIndexes(target, plural) {
    for (let sql of tableIndexes[plural]) {
      await target.exec(sql, [])
    }
  }

  /**
   * Another tab with a newer bundle has already migrated the database,
   * so this tab must not touch it and must be reloaded.
   */
  function becomeOutdated() {
    if (status.value === 'outdated') return
    status.set('outdated')
    db.pause()
    emitter.emit('stop')
    setReady()
    stopWaiting([...waiting.keys()], new Error('The database is outdated'))
    pending = []
    pendingIds.clear()
    lockRequest.abort()
    unblockClosing()
  }

  function breakDatabase(error, reason = 'error') {
    if (destroyed) return
    if (error && error.name === 'LoguxNewerDatabase') {
      becomeOutdated()
      return
    }
    status.set('broken')
    stopApplying('The database is broken')
    lockRequest.abort()
    setReady()
    corrupted(reason, error)
  }

  /**
   * Old tables are the only copy of actions, which were already removed
   * from the log, so they are read by the old schema and converted
   * by the client’s migrations.
   */
  async function restoreTables(old, oldSubprotocol) {
    // Tables in another format can not be read
    if (old.version !== LOGUX_CRDT_TABLE_VERSION) return []
    let entries = await crdtTableToActions(
      Object.keys(old.tables).map(plural => ({
        driver,
        plural,
        schema: old.tables[plural].columns
      }))
    )
    let migrations = client.options.migrations
    if (!migrations) return entries
    let migrated = []
    for (let [action, meta] of entries) {
      let converted = migrateAction(
        action,
        { ...meta, subprotocol: oldSubprotocol },
        migrations,
        client.options.subprotocol
      )
      if (converted) migrated.push([converted, meta])
    }
    return migrated
  }

  let preparing = Promise.resolve().then(async () => {
    started = true
    hash = JSON.stringify({
      actions: sortKeys(actionVersions),
      tables: sortKeys(tables, (schema, plural) => ({
        columns: sortKeys(schema, col => ({
          shape: col.shape && shapeHash(col.shape),
          sql:
            col.sql && typeof col.sql === 'object'
              ? sortKeys(col.sql)
              : col.sql,
          type: col.type,
          values: col.values
        })),
        indexes: tableIndexes[plural]
      })),
      version: LOGUX_CRDT_TABLE_VERSION
    })

    // Only localStorage sends `storage` events to sync other tabs
    if (hasWindow() && storage === window.localStorage && !destroyed) {
      let onOutdated = event => {
        if (event.key !== storageKey || event.newValue === null) return
        if (event.newValue !== hash) becomeOutdated()
      }
      window.addEventListener('storage', onOutdated)
      unbindStorage = () => {
        window.removeEventListener('storage', onOutdated)
      }
    }

    // The log store in the same database must create its tables first,
    // since SQLite can change `auto_vacuum` only in the empty file
    let store = client.log.store
    if (store.init && store.driver === driver) await store.init()

    // In-memory database is empty on every start, so the marks
    // in the storage would report every start as a lost database
    let persistent = driver.persistent ? await driver.persistent() : true

    // Actions are in the memory between the drop of the tables and the end
    // of the replay, so the tab, which was closed in the middle, lost them
    if (persistent && storage[migratingKey]) {
      delete storage[migratingKey]
      corrupted('interrupted-migration')
    }

    // The schema hash in the storage says nothing about the file, which
    // the driver opened, so the database keeps its own copy of it
    let old = persistent ? storage[storageKey] : undefined
    let stored
    let storedSubprotocol
    await inTransaction(async tx => {
      await tx.driver.exec(
        `CREATE TABLE IF NOT EXISTS "${SERVICE}"` +
          ` ("key" TEXT PRIMARY KEY, "value" TEXT)`,
        []
      )
      let version = await readService(tx.driver, 'version')
      if (version && Number(version) > LOGUX_CRDT_TABLE_VERSION) {
        throw newerDatabaseError('Tables')
      }
      stored = await readService(tx.driver, 'schema')
      storedSubprotocol = await readService(tx.driver, 'subprotocol')
    })

    let subprotocol = `${client.options.subprotocol}`
    // Tables created before Logux saved the subprotocol have the data
    // of the first subprotocol
    let oldSubprotocol = Number(storedSubprotocol ?? '0')
    let migrations = client.options.migrations
    let oldData = false
    for (let key in migrations) {
      let version = Number(key)
      if (version > oldSubprotocol && version <= client.options.subprotocol) {
        oldData = true
      }
    }

    if (!stored && old) {
      // Database file was lost but we have the marker in localStorage
      corrupted('lost-database')
    }

    if (stored === hash && !oldData) {
      compared(isWorking())
      // The database survived the cleaned storage, so only the copy
      // of the hash has to be restored
      if (persistent && old !== hash) storage[storageKey] = hash
      // Every statement pays for the write on its own, so the whole schema
      // is created in a single transaction
      await inTransaction(async tx => {
        for (let plural in tables) {
          await tx.driver.exec(
            createTableSql(plural, tables[plural], dialect),
            []
          )
          await createIndexes(tx.driver, plural)
        }
        if (storedSubprotocol !== subprotocol) {
          await writeService(tx.driver, 'subprotocol', subprotocol)
        }
      })
      // Actions, which were not applied before the last tab was closed
      let unapplied = []
      await client.log.each(
        { order: 'added', reason: 'applying-to-db' },
        (action, meta) => {
          if (meta.reasons.includes('applying-to-db')) {
            unapplied.push([action, meta])
          }
        }
      )
      // The log is read from the newest action to the oldest
      unapplied.reverse()
      unapplied.forEach(pushToApply)
      await drain()
      becomeReady()
    } else {
      // The log and the tables are only read here, so the log entries
      // are collected in parallel with the repeat() callback
      let entries = []
      let reading = client.log.each({ order: 'added' }, (action, meta) => {
        if (isKnown(action.type)) entries.push([action, meta])
      })
      let restored = []
      let repeated = []
      status.set(stored ? 'migrating' : 'creating')
      compared(isWorking())
      if (stored) {
        emitter.emit('migrating', ready)
        let restoring = restoreTables(JSON.parse(stored), oldSubprotocol)
        // Tables are dropped after the callback, so actions missing
        // from the log can be restored from the tables themselves
        if (opts.repeat) repeated = await opts.repeat()
        restored = await restoring
      }
      await reading
      // The tables are not touched after destroy() to let close the database
      if (destroyed) {
        setReady()
        return
      }
      // The log is read from the newest action to the oldest
      entries.reverse()
      if (persistent && stored) storage[migratingKey] = '1'
      // Tables, which were removed from the schema, are dropped too.
      // A single transaction both saves the write for every statement
      // and keeps the old tables on an error
      await inTransaction(async tx => {
        if (stored) {
          for (let oldTable in JSON.parse(stored).tables) {
            await tx.driver.exec(`DROP TABLE IF EXISTS "${oldTable}"`, [])
          }
        }
        for (let plural in tables) {
          await tx.driver.exec(`DROP TABLE IF EXISTS "${plural}"`, [])
          await tx.driver.exec(
            createTableSql(plural, tables[plural], dialect),
            []
          )
        }
      })
      let added = pending
      pending = []
      pendingIds.clear()
      missed = []
      rebuilding = { applied: 0, total: 0 }
      // The lists are not merged: a copy of the whole log costs the memory
      for (let list of [entries, restored, repeated, added]) {
        list.forEach(pushToApply)
      }
      await drain()
      rebuilding = undefined
      let retry = missed
      missed = undefined
      retry.forEach(pushToApply)
      await drain()
      // The replay was stopped by destroy(), so the database is unfinished
      // like after the tab was closed in the middle of the migration
      if (destroyed) {
        setReady()
        return
      }
      // Indexes are created after the replay: filling the table
      // without them is much faster. The hash is written by the same
      // transaction, so an error keeps the database unfinished
      await inTransaction(async tx => {
        for (let plural in tables) {
          await createIndexes(tx.driver, plural)
        }
        await writeService(tx.driver, 'schema', hash)
        await writeService(tx.driver, 'version', `${LOGUX_CRDT_TABLE_VERSION}`)
        await writeService(tx.driver, 'subprotocol', subprotocol)
      })
      if (persistent) {
        storage[storageKey] = hash
        delete storage[migratingKey]
      }
      becomeReady()
    }
  })
  void preparing.catch(breakDatabase)

  // Reason keeps the action in the log until it will be applied,
  // so any tab can find and finish the work of the crashed tab
  let unbindPreadd = client.on('preadd', (action, meta) => {
    if (!isKnown(action.type) || alreadyApplied.has(meta)) return
    // Actions with another reason are applied in the same transaction,
    // which writes them to the log. Actions without any reason are not
    // written to the log at all and are applied by batches.
    if (sqlStore && status.value === 'ready') return
    meta.reasons.push('applying-to-db')
  })

  let unbindRejected = client.on('add', (action, meta) => {
    if (
      action.type === 'logux/undo' &&
      action.action &&
      isKnown(action.action.type)
    ) {
      emitter.emit('rejected', action.action, meta, action.reason)
    }
  })

  let ownActions = client.log.store.driver === driver ? client.log : client
  let unbindAdd = ownActions.on('add', (action, meta) => {
    // Actions were already applied in the log store transaction
    if (inlined.delete(meta.id)) return
    if (!isKnown(action.type) || alreadyApplied.has(meta)) return
    pushToApply([action, meta])
    if (status.value === 'ready') void drain()
  })

  let unbindCleaning = client.on('cleaning', cleanTables)

  async function cleanTables() {
    let outdated = status.value === 'outdated'
    let isBroken = status.value === 'broken'
    stopApplying('The database was cleaned')
    await ready
    // The chunk, which is applied right now, would fill the tables again
    if (draining) await draining.catch(() => {})
    if (!outdated) {
      delete storage[storageKey]
      if (!isBroken) {
        db.pause()
        await writeToTables(async tx => {
          for (let plural in tables) {
            await tx.driver.exec(`DROP TABLE IF EXISTS "${plural}"`, [])
          }
          await tx.driver.exec(`DROP TABLE IF EXISTS "${SERVICE}"`, [])
        })
        releaseApplyLock()
      }
    }
    lockRequest.abort()
  }

  // Unsubscribe from the log to be sure that nothing will be applied
  // to the tables anymore
  function stopApplying(reason) {
    if (destroyed) return
    destroyed = true
    releaseApplyLock()
    unbindPreadd()
    unbindRejected()
    unbindAdd()
    unbindStorage()
    unbindCleaning()
    if (sqlStore && sqlStore.onAdd === applyInline) {
      sqlStore.onTransactionAdd(undefined)
    }
    stopWaiting([...waiting.keys()], new Error(reason))
    pending = []
    pendingIds.clear()
    unblockClosing()
  }

  let crdt = {
    action(creator, apply, actionOpts = {}) {
      checkDefine()
      actions[creator.type] = apply
      actionVersions[creator.type] = actionOpts.version ?? null
      return (...args) => addAndApply(creator(...args))
    },
    addApplied(entries) {
      return client.log.add(
        entries.map(([action, meta]) => {
          let full = { ...newMeta(), ...meta }
          alreadyApplied.add(full)
          return [action, full]
        })
      )
    },
    applied(meta) {
      return applied(meta) ?? Promise.resolve()
    },
    async batch(callback) {
      let outer = collecting
      let list = outer ?? []
      let start = list.length
      collecting = list
      try {
        callback()
      } catch (error) {
        for (let entry of list.splice(start)) entry.reject(error)
        throw error
      } finally {
        collecting = outer
      }
      let entries = list.slice(start)
      // Nested batch() is added by the outer one
      if (outer) {
        await Promise.all(entries.map(entry => entry.promise))
        return
      }
      if (entries.length === 0) return
      try {
        let metas = await client.log.add(
          entries.map(entry => [entry.action, entry.meta])
        )
        for (let i = 0; i < entries.length; i++) {
          entries[i].resolve(applied(metas[i]))
        }
      } catch (error) {
        for (let entry of entries) entry.reject(error)
      }
      await Promise.all(entries.map(entry => entry.promise))
    },
    checked,
    clean: cleanTables,
    async select(sql, ...params) {
      if (!(await readable())) return []
      return db.select(sql, ...params)
    },
    async destroy() {
      stopApplying('The database was stopped')
      lockRequest.abort()
      // The current write must finish before the app closes the database
      await preparing.catch(() => {})
      if (draining) await draining.catch(() => {})
    },
    async freePages(pages) {
      if (!Number.isInteger(pages) || pages < 0) {
        throw new Error('Pages must be a positive integer')
      }
      // PostgreSQL has no free pages list in the database file
      if (dialect === 'pglite' || !(await readable())) return
      // Every freed page is a row of the result, so the statement must be
      // read to the end instead of a single step of exec()
      await inTransaction(tx =>
        tx.driver.select(`PRAGMA incremental_vacuum(${pages})`, [])
      )
    },
    async idle() {
      await ready
      await drain()
    },
    async empty() {
      await ready
      // Empty pending list before cleaning tables
      await drain()
      await writeToTables(async tx => {
        for (let plural in tables) {
          await tx.driver.exec(`DELETE FROM "${plural}"`, [])
        }
      })
      emitter.emit('empty')
    },
    on(event, listener) {
      return emitter.on(event, listener)
    },
    ready,
    status,
    table(plural, schema, indexes) {
      checkDefine()
      if (typeof plural === 'object') {
        indexes = schema ?? plural.indexes
        schema = plural.schema
        plural = plural.plural
      }
      indexes ??= []
      for (let name in schema) {
        if (name.startsWith(META)) {
          throw new Error(`${META} prefix is reserved for fields meta`)
        }
      }
      tableIndexes[plural] = indexes
        .map(index => indexSql(plural, schema, index, indexNames))
        .sort((a, b) => (a < b ? -1 : 1))
      tables[plural] = schema
      let converted = Object.keys(schema).filter(key =>
        isConverted(schema[key])
      )

      function parseRow(row) {
        let parsed = { ...row }
        for (let key of converted) {
          if (key in row) parsed[key] = fromDb(schema[key], row[key])
        }
        return parsed
      }

      // Rows have only schema columns: `updatedAt_` columns are internal
      // and are available only by meta()
      let fieldNames = Object.keys(schema)
      let rowColumns = ['id', ...fieldNames]
        .map(name => `"${plural}"."${name}"`)
        .join(', ')
      let metaColumns = fieldNames.map(name => `"${META}${name}"`).join(', ')

      function selectParts(template) {
        let prefix = `SELECT ${rowColumns} FROM "${plural}"`
        return template
          ? [`${prefix} ${template[0]}`, ...template.slice(1)]
          : [prefix]
      }

      // Rows, which match the condition right now. Rows created later
      // by another client are not changed, like with select() and delete()
      async function idsWhere(template, params) {
        if (!(await readable())) return []
        let prefix = `SELECT "id" FROM "${plural}"`
        let parts = template
          ? [`${prefix} WHERE ${template[0]}`, ...template.slice(1)]
          : [prefix]
        let rows = await db.select(parts, ...params)
        return rows.map(row => row.id)
      }

      function withDefaults(fields) {
        let { id = nanoid(), ...values } = fields
        for (let key in schema) {
          // `null` means the same as a missing field, so rows from select(),
          // where missing values are SQL NULL, can be passed back to create()
          if (values[key] === null) delete values[key]
          if (values[key] === undefined && 'default' in schema[key]) {
            let byDefault = schema[key].default
            values[key] =
              typeof byDefault === 'function' ? byDefault() : byDefault
          }
        }
        return [id, values]
      }

      let table = {
        async change(tx, id, fields, meta) {
          let cells = await applyAction(
            Array.isArray(id)
              ? { fields, ids: id, type: `${plural}/changed` }
              : { fields, id, type: `${plural}/changed` },
            meta,
            tx
          )
          return cells[0]
        },
        create(fields) {
          let action
          let created
          if (Array.isArray(fields)) {
            if (fields.length === 0) return Promise.resolve([])
            created = []
            let records = fields.map(i => {
              let [id, values] = withDefaults(i)
              created.push(id)
              return { id, ...values }
            })
            action = { records, type: `${plural}/created` }
          } else {
            let [id, values] = withDefaults(fields)
            created = id
            action = { fields: values, id, type: `${plural}/created` }
          }
          let adding = addAndApply(action).then(() => created)
          if (collecting) adding.catch(() => {})
          return adding
        },
        delete(id) {
          let batch = Array.isArray(id)
          if (batch && id.length === 0) return Promise.resolve()
          return addAndApply(
            batch
              ? { ids: id, type: `${plural}/deleted` }
              : { id, type: `${plural}/deleted` }
          )
        },
        async get(id) {
          let rows = await table.load(['WHERE "id" = ', ''], id)
          return rows[0]
        },
        async load(template, ...params) {
          if (!(await readable())) return []
          let rows = await db.select(selectParts(template), ...params)
          return rows.map(parseRow)
        },
        async deleteWhere(template, ...params) {
          let ids = await idsWhere(template, params)
          await table.delete(ids)
          return ids
        },
        driver,
        async meta(id) {
          if (!(await readable()) || fieldNames.length === 0) return undefined
          let [row] = await db.select(
            [`SELECT ${metaColumns} FROM "${plural}" WHERE "id" = `, ''],
            id
          )
          if (!row) return undefined
          let result = {}
          for (let name of fieldNames) result[name] = row[`${META}${name}`]
          return result
        },
        on(verb, listener) {
          let verbs = Array.isArray(verb) ? verb : [verb]
          let unbinds = verbs.map(i => {
            if (!VERBS.has(i)) throw new Error(`Unknown table event ${i}`)
            return emitter.on(`${plural}/${i}`, listener)
          })
          return () => {
            for (let unbind of unbinds) unbind()
          }
        },
        parseRow,
        plural,
        schema,
        row(id) {
          return mapStore(
            db.store(selectParts(['WHERE "id" = ', '']), id),
            rows => (rows.length > 0 ? parseRow(rows[0]) : undefined)
          )
        },
        select(template, ...params) {
          let store = db.store(selectParts(template), ...params)
          if (converted.length === 0) return store
          // The driver returns JSON and boolean columns as they are stored,
          // so the rows are parsed on the way to the app
          return mapStore(store, rows => rows.map(parseRow))
        },
        update(id, diff) {
          let batch = Array.isArray(id)
          if (batch && id.length === 0) return Promise.resolve()
          return addAndApply(
            batch
              ? { fields: diff, ids: id, type: `${plural}/changed` }
              : { fields: diff, id, type: `${plural}/changed` }
          )
        },
        updateWhere(diff) {
          return async (template, ...params) => {
            let ids = await idsWhere(template, params)
            await table.update(ids, diff)
            return ids
          }
        }
      }
      return table
    },
    tables
  }

  return crdt
}

export function createCrdtTasks(crdt, opts = {}) {
  let onError = opts.onError ?? (error => console.error(error))

  let destroyed = false
  let start
  let queue = new Promise(resolve => {
    start = resolve
  })
  void crdt.ready.then(() => {
    start()
  })

  return {
    add(task) {
      queue = queue.then(async () => {
        if (destroyed) return
        try {
          await task()
        } catch (error) {
          if (!destroyed) onError(error)
        }
      })
    },
    destroy() {
      destroyed = true
      start()
    },
    finish() {
      return queue
    }
  }
}
