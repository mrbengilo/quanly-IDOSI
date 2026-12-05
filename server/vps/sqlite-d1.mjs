import { orderMatchesFilters } from '../../src/domain/orderSummary.js'
import { customerDirectory } from '../../src/domain/customerLookup.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { applyVpsDataFixes } from './data-fixes.mjs'
import { REVENUE_BONUS_SNAPSHOT_SQL } from '../revenue-bonus-read.mjs'
import { SnapshotReader } from './snapshot-reader.mjs'

const MIGRATION_TABLE = '_vps_migrations'
const requestMetrics = new AsyncLocalStorage()

const STATE_SNAPSHOT_HEAD_SQL = `
  SELECT version, last_request_id
  FROM app_state
  WHERE scope_key = ?
  LIMIT 1
`

const STATE_SNAPSHOT_SQL = `
  SELECT
    0 AS row_kind,
    scope_key,
    NULL AS collection_key,
    NULL AS entity_key,
    NULL AS entity_order,
    value_json,
    NULL AS value_bytes,
    NULL AS created_at,
    updated_at,
    updated_by,
    last_request_id,
    version
  FROM app_state
  WHERE scope_key = ?

  UNION ALL

  SELECT
    1,
    scope_key,
    collection_key,
    NULL,
    NULL,
    NULL,
    NULL,
    created_at,
    updated_at,
    NULL,
    NULL,
    NULL
  FROM state_collections
  WHERE scope_key = ?

  UNION ALL

  SELECT
    2,
    scope_key,
    collection_key,
    entity_key,
    entity_order,
    value_json,
    value_bytes,
    created_at,
    updated_at,
    NULL,
    NULL,
    NULL
  FROM state_entities
  WHERE scope_key = ?

  ORDER BY row_kind, collection_key, entity_order, entity_key
`

// Store workspaces intentionally exclude system-wide history. SQLite performs
// this projection before Node materializes JSON, keeping one busy store page
// from parsing and serializing every other store's records on the event loop.
const STORE_WORKSPACE_COLLECTIONS = Object.freeze([
  'stores',
  'employees',
  'deletedEmployees',
  'attendance',
  'schedule',
  'officeAdjustments',
  'supportWorkAssignments',
  'supportWorkSchedules',
  'supportWorkScheduleHistory',
  'tasks',
  'taskAssignmentHistory',
  'notifications',
  'salaryAdjustments',
  'salaryAdvances',
  'payrollPeriods',
  'payrollPayments',
  'storeEmployeeSalaryConfigs',
  'workCatalogItems',
  'workCatalogProgress',
  'storeShiftTaskTemplates',
  'compensationEntries',
  'violations',
  'violationRefunds',
  'revenueBonusDaily',
  'revenueBonusAllocations',
  'teamRewardClaims',
  'teamRewardParticipants',
  'periodReconciliations',
  'jobRuns',
  'shiftDefinitions',
  'orders',
  'expenseEntries',
  'fixedExpenses',
  'cashTransactions',
  'importVouchers',
  'imports',
  'supportTransfers',
  'orderInformationOptions',
])

const STORE_WORKSPACE_GLOBAL_COLLECTIONS = Object.freeze([
  'orderInformationOptions',
  'workCatalogItems',
  'storeShiftTaskTemplates',
  'shiftDefinitions',
])

const STORE_SCREEN_BASE_COLLECTIONS = Object.freeze([
  'stores',
  'employees',
  'supportTransfers',
])

const STORE_PAYROLL_COMMAND_COLLECTIONS = Object.freeze([
  'deletedEmployees', 'attendance', 'schedule', 'officeAdjustments', 'salaryAdjustments', 'salaryAdvances',
  'payrollPeriods', 'payrollPayments', 'storeEmployeeSalaryConfigs', 'compensationEntries',
  'violations', 'violationRefunds', 'revenueBonusDaily', 'revenueBonusAllocations',
  'revenueBonusOverrides', 'teamRewardClaims', 'teamRewardParticipants', 'periodReconciliations', 'jobRuns',
  'orders', 'expenseEntries', 'fixedExpenses', 'cashTransactions', 'workCatalogProgress',
])

// Every route receives only the collections it renders. Keeping the map here
// makes SQLite build one small projection before JavaScript parses any JSON.
export const STORE_SCREEN_COLLECTIONS = Object.freeze({
  // Internal authentication/session projections. They are not routable screen
  // names but prevent auth from materializing the full operational history.
  // Only an open attendance row is needed to preserve an employee's effective
  // support-transfer store after the scheduled transfer window has ended.
  session: ['attendance', 'schedule', 'shiftDefinitions'],
  'session-identity': ['attendance', 'schedule', 'shiftDefinitions'],
  'checklist-repair': ['attendance', 'tasks', 'taskAssignmentHistory', 'workCatalogItems', 'shiftDefinitions'],
  initial: ['attendance', 'supportWorkSchedules', 'schedule'],
  'initial-support': [
    'attendance', 'supportWorkSchedules', 'officeAdjustments', 'salaryAdjustments', 'payrollPeriods',
  ],
  'initial-manager': ['attendance'],
  'initial-store-employee': ['attendance', 'schedule', 'shiftDefinitions'],
  'initial-office-employee': [
    'attendance', 'supportWorkSchedules', 'officeAdjustments', 'salaryAdjustments', 'payrollPeriods',
  ],
  // Internal mutation projections. These are deliberately not accepted by the
  // public screen route; they let a Save read only the target store/domain.
  'command-order-create': ['attendance', 'orders', 'payrollPeriods', 'orderInformationOptions', 'shiftDefinitions'],
  'command-order': [
    'attendance', 'orders', 'notifications', 'payrollPeriods', 'orderAudit',
    'auditLogs', 'orderInformationOptions', 'shiftDefinitions',
  ],
  'command-expense': ['expenseEntries', 'fixedExpenses', 'payrollPeriods'],
  'command-import': ['importVouchers', 'expenseEntries', 'payrollPeriods'],
  'command-compensation': ['compensationEntries', 'payrollPeriods'],
  'command-salary-adjustment': ['salaryAdjustments', 'payrollPeriods'],
  'command-salary-config': ['storeEmployeeSalaryConfigs', 'payrollPeriods'],
  'command-store': ['deletedStores', 'orders', 'workCatalogItems'],
  'command-task': [
    'tasks', 'taskAssignmentHistory', 'supportWorkSchedules', 'notifications',
    'accountSettings', 'deletedEmployees', 'shiftDefinitions',
    'workCatalogItems', 'storeShiftTaskTemplates',
  ],
  'command-employee': [
    'deletedEmployees', 'schedule', 'payrollPeriods', 'accountSettings',
  ],
  'command-schedule': ['schedule', 'shiftDefinitions'],
  'command-notification': ['notifications'],
  'command-attendance': [
    'attendance', 'deletedEmployees', 'schedule', 'supportWorkSchedules', 'payrollPeriods',
    'tasks', 'taskAssignmentHistory', 'workCatalogItems', 'workCatalogProgress',
    'shiftDefinitions', 'orders', 'expenseEntries', 'cashTransactions',
    'compensationEntries', 'violations', 'notifications',
  ],
  'command-support-work': ['supportWorkAssignments', 'notifications', 'workCatalogItems'],
  'command-support-schedule': [
    'supportWorkSchedules', 'supportWorkScheduleHistory', 'notifications',
  ],
  'command-task-progress': [
    'attendance', 'tasks', 'taskAssignmentHistory', 'notifications', 'workCatalogItems', 'shiftDefinitions',
  ],
  'command-shift-expense': ['attendance', 'expenseEntries', 'cashTransactions', 'payrollPeriods'],
  'command-salary-advance': [
    ...STORE_PAYROLL_COMMAND_COLLECTIONS,
  ],
  'command-work-catalog': [
    'workCatalogItems',
  ],
  'command-work-reward': [
    'attendance', 'schedule', 'shiftDefinitions', 'workCatalogProgress',
    'compensationEntries', 'teamRewardClaims', 'payrollPeriods',
  ],
  'command-violation': [
    ...STORE_PAYROLL_COMMAND_COLLECTIONS, 'shiftDefinitions', 'workCatalogItems', 'notifications',
  ],
  'command-revenue-bonus': [
    ...STORE_PAYROLL_COMMAND_COLLECTIONS, 'shiftDefinitions', 'workCatalogItems',
  ],
  'command-payroll': [
    ...STORE_PAYROLL_COMMAND_COLLECTIONS,
  ],
  overview: [
    'orders', 'attendance', 'schedule', 'expenseEntries', 'violationRefunds', 'notifications',
  ],
  schedule: ['schedule', 'attendance', 'shiftDefinitions'],
  employees: ['deletedEmployees', 'storeEmployeeSalaryConfigs'],
  // Order history is loaded through /api/history/orders with a cursor.
  orders: ['orderInformationOptions'],
  // Statistics uses /api/order-summary and only needs shift labels locally.
  statistics: ['shiftDefinitions'],
  'customer-lookup': [],
  // Reward history loads one page of attendance and its overlays separately.
  tasks: ['workCatalogItems', 'shiftDefinitions'],
  'task-violations': ['attendance', 'schedule', 'violations', 'workCatalogItems', 'shiftDefinitions'],
  imports: ['importVouchers', 'imports'],
  expenses: ['fixedExpenses', 'expenseEntries', 'cashTransactions', 'attendance'],
  attendance: ['attendance', 'schedule', 'expenseEntries'],
  payroll: [
    'attendance', 'salaryAdjustments', 'salaryAdvances', 'payrollPeriods', 'payrollPayments',
    'storeEmployeeSalaryConfigs', 'compensationEntries', 'violations', 'violationRefunds',
    'revenueBonusDaily', 'revenueBonusAllocations', 'teamRewardClaims', 'teamRewardParticipants',
    'periodReconciliations', 'expenseEntries',
  ],
  'salary-settings': ['storeEmployeeSalaryConfigs'],
  'revenue-bonus': [
    'orders', 'attendance', 'schedule', 'revenueBonusDaily', 'revenueBonusAllocations',
    'salaryAdjustments', 'teamRewardClaims', 'teamRewardParticipants', 'shiftDefinitions', 'violations',
  ],
  'violation-refunds': ['violations', 'violationRefunds', 'compensationEntries'],
  'my-compensation': [
    'compensationEntries', 'salaryAdjustments', 'payrollPeriods', 'violations',
    'revenueBonusDaily', 'revenueBonusAllocations',
  ],
  'my-violations': ['violations', 'violationRefunds'],
  cashflow: ['orders', 'expenseEntries', 'fixedExpenses', 'cashTransactions', 'violationRefunds'],
  reports: ['orders', 'expenseEntries', 'violationRefunds'],
  settings: ['storeEmployeeSalaryConfigs'],
  'employee-home': [
    'orders', 'attendance', 'schedule', 'supportWorkSchedules', 'officeAdjustments',
    'salaryAdjustments', 'payrollPeriods', 'shiftDefinitions', 'notifications',
  ],
  'employee-tasks': [
    'tasks', 'taskAssignmentHistory', 'supportWorkAssignments', 'workCatalogProgress',
    'compensationEntries', 'attendance', 'notifications', 'workCatalogItems', 'violations', 'shiftDefinitions',
  ],
  'employee-assigned-work': ['supportWorkAssignments', 'notifications'],
  'employee-reward-tasks': [
    'attendance', 'tasks', 'workCatalogProgress', 'compensationEntries', 'violations',
  ],
  'employee-shift-expenses': ['attendance', 'expenseEntries', 'tasks', 'taskAssignmentHistory'],
  'employee-orders': [
    'orders', 'attendance', 'notifications', 'payrollPeriods', 'orderInformationOptions',
  ],
  'employee-attendance': [
    'attendance', 'schedule', 'supportWorkSchedules', 'expenseEntries', 'shiftDefinitions',
  ],
  'employee-work-history': [
    'attendance', 'schedule', 'supportWorkSchedules', 'expenseEntries', 'shiftDefinitions',
  ],
  'employee-schedule': ['schedule', 'supportWorkSchedules', 'shiftDefinitions'],
  'employee-payroll': [
    'attendance', 'officeAdjustments', 'salaryAdjustments', 'salaryAdvances', 'payrollPeriods',
    'payrollPayments', 'storeEmployeeSalaryConfigs', 'compensationEntries', 'violations',
    'violationRefunds', 'revenueBonusDaily', 'revenueBonusAllocations', 'teamRewardClaims',
    'teamRewardParticipants', 'expenseEntries',
  ],
  'employee-compensation': [
    'compensationEntries', 'salaryAdjustments', 'payrollPeriods', 'violations',
    'revenueBonusDaily', 'revenueBonusAllocations',
  ],
  'employee-violations': [
    'violations', 'violationRefunds', 'attendance', 'schedule', 'supportWorkSchedules',
    'shiftDefinitions', 'workCatalogItems',
  ],
  'employee-revenue-bonus': [
    'orders', 'attendance', 'schedule', 'revenueBonusDaily', 'revenueBonusAllocations',
    'salaryAdjustments', 'teamRewardClaims', 'teamRewardParticipants', 'shiftDefinitions', 'violations',
  ],
  'employee-cashflow': ['orders', 'expenseEntries', 'attendance'],
})

const sqlStringList = (values) => values.map((value) => `'${value.replaceAll("'", "''")}'`).join(', ')
const storeWorkspaceGlobalCollectionsSql = sqlStringList(STORE_WORKSPACE_GLOBAL_COLLECTIONS)
// Store snapshot branches that match rows of any store (by collection or by a
// JSON reference) are limited to these small collections.
const STORE_SNAPSHOT_SCANNED_COLLECTIONS = Object.freeze([
  'stores', 'payrollPeriods', 'shiftDefinitions', 'schedule', 'supportTransfers', 'notifications',
])

// A store snapshot matches rows through an OR of store, employee and JSON
// references that SQLite cannot drive from an index, so every store's rows of
// each collection were scanned. Collect the keys that can satisfy a branch
// through the indexed columns instead; callers still apply the complete
// predicate to these candidates, so the selected rows are unchanged.
const candidateKeyBranchesSql = (collectionsSql, conditionSql = '') => [
  'candidate.store_id = params.store_key COLLATE NOCASE',
  'candidate.employee_id IN (SELECT employee_key COLLATE NOCASE FROM selected_employee_ids)',
  'candidate.store_id IS NULL',
].map((branchSql) => `
    SELECT candidate.collection_key, candidate.entity_key
    FROM params CROSS JOIN state_entities AS candidate
    WHERE candidate.scope_key = params.scope_key
      AND candidate.collection_key IN (${collectionsSql})
      AND ${branchSql}${conditionSql ? `
      AND ${conditionSql}` : ''}`).join('\n    UNION')

const indexedCandidateKeysSql = (name, collectionsSql, scannedCollectionsSql = '', extraBranchesSql = '') => `${name} AS MATERIALIZED (${[
  collectionsSql ? candidateKeyBranchesSql(collectionsSql) : '',
  scannedCollectionsSql ? `
    SELECT candidate.collection_key, candidate.entity_key
    FROM params CROSS JOIN state_entities AS candidate
    WHERE candidate.scope_key = params.scope_key
      AND candidate.collection_key IN (${scannedCollectionsSql})` : '',
  extraBranchesSql,
].filter(Boolean).join('\n    UNION')}
  )`

// Employees whose rows belong to a store's projection: the actor, inbound
// support employees, the store's own employees and every identifier alias of
// them. Shared by the store snapshot and the store change token so both see
// the same employees. Requires a params CTE with scope, store and actor keys.
const storeEmployeeIdentityCtesSql = (extraSeedSql = '') => `
  inbound_employee_ids AS MATERIALIZED (
    SELECT DISTINCT lower(trim(CAST(identifier.value AS TEXT))) AS employee_key
    FROM params CROSS JOIN state_entities AS transfer
    CROSS JOIN json_each(json_array(
      json_extract(transfer.value_json, '$.employeeId'),
      json_extract(transfer.value_json, '$.employee_id'),
      json_extract(transfer.value_json, '$.employeeCode'),
      json_extract(transfer.value_json, '$.employee_code')
    )) AS identifier
    WHERE transfer.scope_key = params.scope_key
      AND transfer.collection_key = 'supportTransfers'
      AND lower(trim(CAST(json_extract(transfer.value_json, '$.toStoreId') AS TEXT))) = params.store_key
      AND identifier.value IS NOT NULL
      AND trim(CAST(identifier.value AS TEXT)) <> ''
  ),
  seed_employee_ids AS MATERIALIZED (
    SELECT actor_employee_key AS employee_key FROM params WHERE actor_employee_key <> ''
    UNION
    SELECT employee_key FROM inbound_employee_ids WHERE employee_key <> ''
    ${extraSeedSql}
  ),
  relevant_employee_rows AS MATERIALIZED (
    SELECT employee.entity_key
    FROM params CROSS JOIN state_entities AS employee
    WHERE employee.scope_key = params.scope_key
      AND employee.collection_key = 'employees'
      AND (
        employee.store_id = params.store_key COLLATE NOCASE
        OR employee.employee_id IN (
          SELECT employee_key COLLATE NOCASE FROM seed_employee_ids
        )
        OR EXISTS (
          SELECT 1
          FROM json_each(json_array(
            json_extract(employee.value_json, '$.id'),
            json_extract(employee.value_json, '$.code'),
            json_extract(employee.value_json, '$.employeeId'),
            json_extract(employee.value_json, '$.employee_id'),
            json_extract(employee.value_json, '$.employeeCode'),
            json_extract(employee.value_json, '$.employee_code')
          )) AS identifier
          JOIN seed_employee_ids AS seed
            ON lower(trim(CAST(identifier.value AS TEXT))) = seed.employee_key
        )
      )
  ),
  selected_employee_ids AS MATERIALIZED (
    SELECT employee_key FROM seed_employee_ids
    UNION
    SELECT DISTINCT lower(trim(CAST(identifier.value AS TEXT))) AS employee_key
    FROM state_entities AS employee
    JOIN params ON employee.scope_key = params.scope_key
    JOIN relevant_employee_rows AS relevant ON relevant.entity_key = employee.entity_key
    JOIN json_each(json_array(
      json_extract(employee.value_json, '$.id'),
      json_extract(employee.value_json, '$.code'),
      json_extract(employee.value_json, '$.employeeId'),
      json_extract(employee.value_json, '$.employee_id'),
      json_extract(employee.value_json, '$.employeeCode'),
      json_extract(employee.value_json, '$.employee_code')
    )) AS identifier
    WHERE employee.collection_key = 'employees'
      AND identifier.value IS NOT NULL
      AND trim(CAST(identifier.value AS TEXT)) <> ''
  )`

const storeSnapshotSqlCache = new Map()

// One statement, so the head version and the partitions are read together.
const STORE_CHANGE_VERSION_SQL = `
  WITH
  params AS (
    SELECT ? AS scope_key, lower(trim(?)) AS store_key, lower(trim(?)) AS actor_employee_key
  ),
  ${storeEmployeeIdentityCtesSql()}
  SELECT
    (SELECT app.version FROM params CROSS JOIN app_state AS app WHERE app.scope_key = params.scope_key) AS head_version,
    (
      SELECT partition.version
      FROM params CROSS JOIN state_change_partitions AS partition
      WHERE partition.scope_key = params.scope_key AND partition.partition_key = '#attributed'
    ) AS attributed_version,
    (
      SELECT max(partition.version)
      FROM params CROSS JOIN state_change_partitions AS partition
      WHERE partition.scope_key = params.scope_key
        AND (
          partition.partition_key IN ('*', 'store:' || params.store_key)
          OR partition.partition_key IN (SELECT 'employee:' || employee_key FROM selected_employee_ids)
        )
    ) AS scope_version
`

// Shift commands and the store employee task page may load only the task and
// attendance history of the operational window (see storeStateSnapshotSql).
// Other commands on these screens, such as manager edits of past attendance,
// and office staff on the task page load all of it.
const STORE_OPERATIONAL_WINDOW_SCREENS = new Set(['command-attendance', 'command-task-progress', 'employee-tasks'])
// The windowed task page lists the selected shift's work only: no history.
const STORE_OPERATIONAL_WINDOW_OMITTED_COLLECTIONS = Object.freeze({
  'employee-tasks': ['taskAssignmentHistory'],
})
const STORE_OPERATIONAL_TASK_COLLECTIONS = Object.freeze(['tasks', 'taskAssignmentHistory'])
const STORE_OPERATIONAL_WINDOW_COLLECTIONS = Object.freeze([...STORE_OPERATIONAL_TASK_COLLECTIONS, 'attendance'])
const OPERATIONAL_WINDOW_DISABLED = '0000-01-01'

const STORE_SCREEN_PERIOD_COLLECTIONS = Object.freeze({
  'task-violations': ['attendance', 'schedule', 'violations'],
  overview: ['orders', 'schedule', 'expenseEntries', 'violationRefunds'],
  'command-task': ['tasks', 'taskAssignmentHistory', 'notifications'],
  payroll: [
    'attendance', 'salaryAdjustments', 'salaryAdvances', 'payrollPeriods', 'payrollPayments',
    'compensationEntries', 'violations', 'violationRefunds',
    'revenueBonusDaily', 'revenueBonusAllocations', 'teamRewardClaims', 'teamRewardParticipants',
    'periodReconciliations', 'expenseEntries',
  ],
})

const systemSnapshotSqlCache = new Map()
const BACKGROUND_SYSTEM_COLLECTIONS = new Set(['attendance', 'schedule', 'orders', 'tasks', 'taskAssignmentHistory'])
const SYSTEM_ACTOR_SCOPED_SCREENS = new Set(['tasks', 'office', 'support-tasks', 'support-assigned-work'])
const SYSTEM_ACTOR_GLOBAL_COLLECTIONS = new Set(['stores', 'employees', 'workCatalogItems', 'shiftDefinitions'])

const systemStateSnapshotSql = (collectionKeys = [], screen = '') => {
  const normalizedCollections = [...new Set(collectionKeys.map((value) => String(value || '').trim()).filter(Boolean))]
  if (!normalizedCollections.length
    || normalizedCollections.some((value) => !/^[A-Za-z][A-Za-z0-9-]*$/u.test(value))) {
    throw new Error('System snapshot collections are invalid.')
  }
  const normalizedScreen = String(screen || '').trim()
  const cacheKey = `${normalizedScreen}:${normalizedCollections.join(',')}`
  if (systemSnapshotSqlCache.has(cacheKey)) return systemSnapshotSqlCache.get(cacheKey)
  const collectionsSql = sqlStringList(normalizedCollections)
  // Office retains its existing directory/attendance/compensation inputs. Only
  // the newly loaded legacy task history is bounded to office employees and
  // their attendance references, avoiding a full store-task history download.
  const actorGlobalCollections = normalizedCollections.filter((key) => normalizedScreen === 'office'
    ? key !== 'tasks'
    : SYSTEM_ACTOR_GLOBAL_COLLECTIONS.has(key))
  const actorGlobalSql = actorGlobalCollections.length
    ? `entity.collection_key IN (${sqlStringList(actorGlobalCollections)}) OR`
    : ''
  const transferScreen = normalizedScreen === 'support-transfers'
  // Transfer management never renders task checklists. Strip their potentially
  // large snapshots in SQLite, before Node hydrates/normalizes the screen.
  const transferAttendanceSql = "json_remove(entity.value_json, '$.checklistSnapshot')"
  const transferSelections = [
    { index: 'idx_state_entities_employee_history', predicate: "employee_id IN (SELECT employee_key COLLATE NOCASE FROM transfer_employee_ids)" },
    ...['employeeId', 'employee_id', 'employeeCode', 'employee_code'].map((field) => (
      { index: `idx_transfer_${field}`, predicate: `lower(trim(CAST(json_extract(value_json, '$.${field}') AS TEXT))) IN (SELECT employee_key FROM transfer_employee_ids)` }
    )),
  ].map(({ index, predicate }) => `SELECT collection_key, entity_key FROM state_entities INDEXED BY ${index}
    WHERE scope_key = (SELECT scope_key FROM params)
      AND collection_key IN ('attendance', 'schedule') AND ${predicate}`).join('\nUNION\n')
  const transferReferencesSql = `
    transfer_references AS MATERIALIZED (
      SELECT lower(trim(CAST(json_extract(value_json, '$.employeeId') AS TEXT))) AS employee_key
      FROM state_entities, params
      WHERE state_entities.scope_key = params.scope_key AND collection_key = 'supportTransfers'
    ),
    transfer_employee_ids AS MATERIALIZED (
      SELECT employee_key FROM transfer_references WHERE employee_key <> ''
      UNION
      SELECT employee_key FROM selected_employee_ids
      UNION
      SELECT lower(trim(CAST(alias.value AS TEXT)))
      FROM state_entities AS profile, params,
        json_each(json_array(
          json_extract(profile.value_json, '$.id'), json_extract(profile.value_json, '$.code'),
          json_extract(profile.value_json, '$.employeeId'), json_extract(profile.value_json, '$.employee_id'),
          json_extract(profile.value_json, '$.employeeCode'), json_extract(profile.value_json, '$.employee_code')
        )) AS alias
      WHERE profile.scope_key = params.scope_key AND profile.collection_key = 'employees'
        AND EXISTS (
          SELECT 1 FROM json_each(json_array(
            json_extract(profile.value_json, '$.id'), json_extract(profile.value_json, '$.code'),
            json_extract(profile.value_json, '$.employeeId'), json_extract(profile.value_json, '$.employee_id'),
            json_extract(profile.value_json, '$.employeeCode'), json_extract(profile.value_json, '$.employee_code')
          )) AS reference
          WHERE lower(trim(CAST(reference.value AS TEXT))) IN (SELECT employee_key FROM transfer_references)
        )
        AND trim(CAST(alias.value AS TEXT)) <> ''
    ),
    transfer_selected_entities AS MATERIALIZED (
      ${transferSelections}
      UNION
      SELECT collection_key, entity_key FROM state_entities INDEXED BY idx_transfer_linked_attendance
      WHERE scope_key = (SELECT scope_key FROM params) AND collection_key = 'attendance'
        AND COALESCE(
          NULLIF(trim(CAST(json_extract(value_json, '$.supportTransferId') AS TEXT)), ''),
          NULLIF(trim(CAST(json_extract(value_json, '$.supportCompensation.transferId') AS TEXT)), '')
        ) IS NOT NULL
    ),`
  const entityFilter = transferScreen
    ? `AND (
        entity.collection_key NOT IN ('attendance', 'schedule')
        OR (entity.collection_key, entity.entity_key) IN (
          SELECT collection_key, entity_key FROM transfer_selected_entities
        )
      )`
    : normalizedScreen === 'command-schedule-day'
      ? `AND (entity.collection_key <> 'attendance' OR
          json_extract(params.employee_ids_json, '$[0]') IN (
            json_extract(entity.value_json, '$.scheduledWorkDate'),
            json_extract(entity.value_json, '$.workDate'),
            json_extract(entity.value_json, '$.date'),
            json_extract(entity.value_json, '$.attendanceDate')
          )
        )`
    : normalizedScreen === 'support-overview'
    ? `AND (
        entity.collection_key = 'employees'
        OR entity.employee_id IN (SELECT employee_key COLLATE NOCASE FROM selected_employee_ids)
        OR EXISTS (
          SELECT 1 FROM json_each(json_array(
            json_extract(entity.value_json, '$.employeeId'),
            json_extract(entity.value_json, '$.employeeCode'),
            json_extract(entity.value_json, '$.staffId'),
            json_extract(entity.value_json, '$.userId')
          )) AS identifier
          WHERE lower(trim(CAST(identifier.value AS TEXT))) IN (SELECT employee_key FROM selected_employee_ids)
        )
      )`
    : SYSTEM_ACTOR_SCOPED_SCREENS.has(normalizedScreen)
      ? `AND (
          ${actorGlobalSql}
          entity.employee_id IN (SELECT employee_key COLLATE NOCASE FROM selected_employee_ids)
          ${normalizedScreen === 'tasks' ? `OR lower(trim(COALESCE(json_extract(entity.value_json, '$.targetUnit'), ''))) IN ('business_support', 'business-support', 'support', 'htkd')` : ''}
          OR EXISTS (
            SELECT 1
            FROM json_each(json_array(
              json_extract(entity.value_json, '$.attendanceId'),
              json_extract(entity.value_json, '$.checklistAttendanceId'),
              json_extract(entity.value_json, '$.sourceAttendanceId')
            )) AS attendance_reference
            WHERE lower(trim(CAST(attendance_reference.value AS TEXT)))
              IN (SELECT attendance_key FROM selected_attendance_ids)
          )
          OR EXISTS (
            SELECT 1
            FROM json_each(CASE
              WHEN json_type(entity.value_json, '$.employeeIds') = 'array'
                THEN json_extract(entity.value_json, '$.employeeIds')
              WHEN json_type(entity.value_json, '$.recipientEmployeeIds') = 'array'
                THEN json_extract(entity.value_json, '$.recipientEmployeeIds')
              ELSE '[]'
            END) AS recipient
            WHERE lower(trim(CAST(recipient.value AS TEXT))) IN (SELECT employee_key FROM selected_employee_ids)
          )
          OR (entity.employee_id IS NULL AND EXISTS (
            SELECT 1
            FROM json_tree(entity.value_json) AS reference
            WHERE reference.key IN (
              'employeeId', 'employee_id', 'employeeCode', 'recipientEmployeeId',
              'checklistEmployeeId', 'assigneeId', 'userId'
            )
              AND reference.type NOT IN ('object', 'array')
              AND lower(trim(CAST(reference.value AS TEXT))) IN (SELECT employee_key FROM selected_employee_ids)
          ))
          OR EXISTS (
            SELECT 1 FROM json_each(json_extract(entity.value_json, '$.completedBy')) AS completion
            WHERE lower(trim(CAST(completion.key AS TEXT))) IN (SELECT employee_key FROM selected_employee_ids)
          )
        )`
      : ''
  const sql = `
    WITH params AS (
      SELECT
        ? AS scope_key,
        ? AS employee_ids_json
    ),
    ${transferScreen ? transferReferencesSql : ''}
    selected_employee_ids AS MATERIALIZED (
      SELECT DISTINCT lower(trim(CAST(identifier.value AS TEXT))) AS employee_key
      FROM params, json_each(params.employee_ids_json) AS identifier
      WHERE trim(CAST(identifier.value AS TEXT)) <> ''
    ),
    selected_attendance_ids AS MATERIALIZED (
      SELECT lower(trim(CAST(json_extract(attendance.value_json, '$.id') AS TEXT))) AS attendance_key
      FROM params CROSS JOIN state_entities AS attendance
      WHERE attendance.scope_key = params.scope_key AND attendance.collection_key = 'attendance'
        AND (
          attendance.employee_id IN (SELECT employee_key COLLATE NOCASE FROM selected_employee_ids)
          OR (attendance.employee_id IS NULL AND EXISTS (
            SELECT 1 FROM json_each(json_array(
              json_extract(attendance.value_json, '$.employeeId'),
              json_extract(attendance.value_json, '$.employeeCode')
            )) AS identifier
            WHERE lower(trim(CAST(identifier.value AS TEXT))) IN (SELECT employee_key FROM selected_employee_ids)
          ))
        )
    )
    SELECT
      0 AS row_kind,
      app.scope_key,
      NULL AS collection_key,
      NULL AS entity_key,
      NULL AS entity_order,
      app.value_json,
      NULL AS value_bytes,
      NULL AS created_at,
      app.updated_at,
      app.updated_by,
      app.last_request_id,
      app.version
    FROM app_state AS app
    JOIN params ON app.scope_key = params.scope_key

    UNION ALL

    SELECT
      1,
      collection.scope_key,
      collection.collection_key,
      NULL,
      NULL,
      NULL,
      NULL,
      collection.created_at,
      collection.updated_at,
      NULL,
      NULL,
      NULL
    FROM state_collections AS collection
    JOIN params ON collection.scope_key = params.scope_key
    WHERE collection.collection_key IN (${collectionsSql})

    UNION ALL

    SELECT
      2,
      entity.scope_key,
      entity.collection_key,
      entity.entity_key,
      entity.entity_order,
      ${transferScreen ? `CASE WHEN entity.collection_key = 'attendance' THEN ${transferAttendanceSql} ELSE entity.value_json END` : 'entity.value_json'},
      ${transferScreen ? `CASE WHEN entity.collection_key = 'attendance' THEN length(CAST(${transferAttendanceSql} AS BLOB)) ELSE entity.value_bytes END` : 'entity.value_bytes'},
      entity.created_at,
      entity.updated_at,
      NULL,
      NULL,
      NULL
    FROM state_entities AS entity
    JOIN params ON entity.scope_key = params.scope_key
    WHERE entity.collection_key IN (${collectionsSql})
      ${entityFilter}

    ORDER BY row_kind, collection_key, entity_order, entity_key
  `
  systemSnapshotSqlCache.set(cacheKey, sql)
  return sql
}

const storeStateSnapshotSql = (screen = '', operationalWindow = false) => {
  const normalizedScreen = String(screen || '').trim()
  const creatingOrder = normalizedScreen === 'command-order-create'
  const sessionScreen = normalizedScreen === 'session' || normalizedScreen === 'session-identity'
  const screenCollections = STORE_SCREEN_COLLECTIONS[normalizedScreen]
  const selectedCollections = screenCollections
    ? [...new Set([...STORE_SCREEN_BASE_COLLECTIONS, ...screenCollections])]
    : STORE_WORKSPACE_COLLECTIONS
  const windowed = operationalWindow && STORE_OPERATIONAL_WINDOW_SCREENS.has(normalizedScreen)
  const cacheKey = `${screenCollections ? normalizedScreen : 'workspace'}${windowed ? ':operational-window' : ''}`
  if (storeSnapshotSqlCache.has(cacheKey)) return storeSnapshotSqlCache.get(cacheKey)
  const storeWorkspaceCollectionsSql = sqlStringList(selectedCollections)
  const scannedCollectionsSql = sqlStringList(STORE_SNAPSHOT_SCANNED_COLLECTIONS
    .filter((key) => selectedCollections.includes(key)))
  // Shift commands only act on today's work and on the shifts that are still
  // open, yet every store keeps months of per-shift attendance and checklist
  // copies. Loading that history made each check-in, check-out and task save
  // parse and diff tens of MB while blocking the single runtime. Keep every
  // row a still open attendance can reference: all open attendance, rows
  // dated from the day before the earliest open shift (or before today)
  // onward, which covers UTC creation timestamps and overnight schedules,
  // task ids bound to an open shift and undated legacy rows. Orders stay
  // complete for the check-out revenue reconciliation.
  const operationalWindowCteSql = windowed
    ? `,
  operational_open_attendance AS MATERIALIZED (
    SELECT attendance.occurred_on, attendance.value_json
    FROM params CROSS JOIN state_entities AS attendance
    WHERE attendance.scope_key = params.scope_key
      AND attendance.collection_key = 'attendance'
      AND (attendance.open_flag = 1 OR attendance.open_flag IS NULL)
      AND (
        attendance.store_id = params.store_key COLLATE NOCASE
        OR attendance.store_id IS NULL
        OR attendance.employee_id IN (
          SELECT employee_key COLLATE NOCASE FROM selected_employee_ids
        )
      )
  ),
  operational_window AS MATERIALIZED (
    SELECT min(window_start) AS window_start
    FROM (
      SELECT COALESCE(date(params.operational_date, '-1 day'), '${OPERATIONAL_WINDOW_DISABLED}') AS window_start
      FROM params
      UNION ALL
      SELECT COALESCE(date(substr(COALESCE(
        NULLIF(trim(CAST(json_extract(attendance.value_json, '$.date') AS TEXT)), ''),
        NULLIF(trim(CAST(json_extract(attendance.value_json, '$.workDate') AS TEXT)), ''),
        attendance.occurred_on
      ), 1, 10), '-1 day'), '${OPERATIONAL_WINDOW_DISABLED}')
      FROM operational_open_attendance AS attendance
    )
  ),
  open_bound_task_ids AS MATERIALIZED (
    SELECT DISTINCT lower(trim(CAST(task.value AS TEXT))) AS task_key
    FROM operational_open_attendance AS attendance
    CROSS JOIN json_each(attendance.value_json, '$.taskShiftContexts') AS context
    CROSS JOIN json_each(context.value, '$.taskIds') AS task
    WHERE context.type = 'object'
      AND task.value IS NOT NULL
  )`
    : ''
  const taskCollectionsSql = sqlStringList(STORE_OPERATIONAL_TASK_COLLECTIONS)
  const omittedCollections = windowed
    ? STORE_OPERATIONAL_WINDOW_OMITTED_COLLECTIONS[normalizedScreen] || []
    : []
  const operationalWindowFilterSql = windowed
    ? `${omittedCollections.length ? `AND entity.collection_key NOT IN (${sqlStringList(omittedCollections)})` : ''}
      AND (
        entity.collection_key NOT IN (${sqlStringList(STORE_OPERATIONAL_WINDOW_COLLECTIONS)})
        OR entity.occurred_on IS NULL
        OR trim(entity.occurred_on) = ''
        OR entity.occurred_on >= (SELECT window_start FROM operational_window)
        OR (entity.collection_key = 'attendance' AND (entity.open_flag = 1 OR entity.open_flag IS NULL))
        OR (
          entity.collection_key IN (${taskCollectionsSql})
          AND entity.record_id COLLATE NOCASE IN (SELECT task_key FROM open_bound_task_ids)
        )
      )`
    : ''
  // occurred_on and record_id are indexed, so windowed history rows are chosen
  // without reading the JSON of the rows outside the window.
  const windowCollections = windowed
    ? selectedCollections.filter((key) => STORE_OPERATIONAL_WINDOW_COLLECTIONS.includes(key)
      && !omittedCollections.includes(key))
    : []
  const windowCollectionsSql = sqlStringList(windowCollections)
  const candidateCollectionsSql = windowed
    ? sqlStringList(selectedCollections.filter((key) => !windowCollections.includes(key)
      && !omittedCollections.includes(key)))
    : creatingOrder ? sqlStringList(selectedCollections.filter((key) => key !== 'orders')) : storeWorkspaceCollectionsSql
  const windowCandidateBranchesSql = windowCollections.length
    ? `${candidateKeyBranchesSql(windowCollectionsSql, `(
        candidate.occurred_on >= (SELECT window_start FROM operational_window)
        OR candidate.occurred_on IS NULL
        OR trim(candidate.occurred_on) = ''
      )`)}
    UNION
    SELECT candidate.collection_key, candidate.entity_key
    FROM params CROSS JOIN state_entities AS candidate
    WHERE candidate.scope_key = params.scope_key
      AND candidate.collection_key IN (${taskCollectionsSql})
      AND candidate.record_id COLLATE NOCASE IN (SELECT task_key FROM open_bound_task_ids)
    UNION
    SELECT candidate.collection_key, candidate.entity_key
    FROM params CROSS JOIN state_entities AS candidate
    WHERE candidate.scope_key = params.scope_key
      AND candidate.collection_key = 'attendance'
      AND (candidate.open_flag = 1 OR candidate.open_flag IS NULL)`
    : ''
  const periodCollections = STORE_SCREEN_PERIOD_COLLECTIONS[normalizedScreen] || []
  // The overview combines the selected financial month with today's live
  // operations. Keep undated recurring schedules and today's orders as well.
  const overviewTodaySql = normalizedScreen === 'overview'
    ? `OR (entity.collection_key IN ('orders', 'schedule') AND entity.occurred_on = date('now', '+7 hours'))
       OR (entity.collection_key = 'schedule' AND (entity.occurred_on IS NULL OR entity.occurred_on = ''))`
    : ''
  const legacyTaskPeriodSql = normalizedScreen === 'command-task'
    ? `OR entity.period_key IS NULL OR entity.period_key = ''`
    : ''
  const periodFilterSql = periodCollections.length
    ? `AND (params.period_key = '' OR entity.collection_key NOT IN (${sqlStringList(periodCollections)}) OR entity.period_key = params.period_key ${overviewTodaySql} ${legacyTaskPeriodSql})`
    : ''
  const payrollAttendanceEmployeeSeedSql = normalizedScreen === 'payroll'
    ? `
    UNION
    SELECT DISTINCT lower(trim(attendance.employee_id)) AS employee_key
    FROM state_entities AS attendance
    JOIN params ON attendance.scope_key = params.scope_key
    WHERE attendance.collection_key = 'attendance'
      AND attendance.store_id = params.store_key COLLATE NOCASE
      AND attendance.employee_id IS NOT NULL
      AND trim(attendance.employee_id) <> ''
      AND json_extract(attendance.value_json, '$.deletedAt') IS NULL
      AND (
        json_type(attendance.value_json, '$.supportCompensation') = 'object'
        OR json_type(attendance.value_json, '$.compensation.support') = 'object'
        OR trim(COALESCE(CAST(json_extract(attendance.value_json, '$.supportStoreId') AS TEXT), '')) <> ''
      )
      AND (params.period_key = '' OR attendance.period_key = params.period_key)`
    : ''
  const sessionOwnHistorySql = sessionScreen
    ? `OR entity.employee_id = params.actor_employee_key COLLATE NOCASE`
    : ''
  // Historical support-store violations still affect an employee's home-store
  // payroll even when the original transfer is no longer in the active roster.
  const violationEmployeeSeedSql = normalizedScreen === 'command-violation'
    ? `
    UNION
    SELECT DISTINCT lower(trim(violation.employee_id)) AS employee_key
    FROM state_entities AS violation
    JOIN params ON violation.scope_key = params.scope_key
    WHERE violation.collection_key = 'violations'
      AND violation.store_id = params.store_key COLLATE NOCASE
      AND violation.employee_id IS NOT NULL
      AND trim(violation.employee_id) <> ''`
    : ''
  // The operational overview only renders open shifts (including overdue ones).
  // Historical checklist snapshots belong to attendance/payroll, not this read.
  const sessionFilterSql = normalizedScreen === 'overview' || sessionScreen || normalizedScreen === 'initial' || normalizedScreen.startsWith('initial-')
    ? `AND (entity.collection_key <> 'attendance' OR (
        entity.open_flag = 1
        ${sessionOwnHistorySql}
        OR (
          entity.open_flag IS NULL
          AND json_extract(entity.value_json, '$.deletedAt') IS NULL
          AND trim(COALESCE(CAST(json_extract(entity.value_json, '$.checkOut') AS TEXT), '')) = ''
          AND trim(COALESCE(CAST(json_extract(entity.value_json, '$.checkOutAt') AS TEXT), '')) = ''
        )
      ))`
    : ''
  const employeeHomeOrderFilterSql = normalizedScreen === 'employee-home'
    ? `AND (
        entity.collection_key <> 'orders'
        OR (
          entity.employee_id = params.actor_employee_key COLLATE NOCASE
          AND lower(trim(CAST(json_extract(entity.value_json, '$.attendanceId') AS TEXT)))
            IN (SELECT attendance_key FROM open_actor_attendance_ids)
        )
      )`
    : ''
  // The order workspace needs the attendance identity/date/shift and whether
  // it is open, not historical checklist tasks. Keep identities and aliases
  // even on closed shifts so legacy order references still resolve accurately.
  const compactChecklists = creatingOrder || ['employee-orders', 'session-identity'].includes(normalizedScreen)
  const compactAttendance = compactChecklists
    ? `entity.collection_key = 'attendance' AND json_valid(entity.value_json)
        AND entity.value_bytes = length(CAST(entity.value_json AS BLOB))
        AND entity.value_bytes <= 1500000
        AND json_type(entity.value_json, '$.checklistSnapshot') IS NOT NULL`
    : '0'
  const projectedEntityJson = compactChecklists
    ? `CASE WHEN ${compactAttendance} THEN json_remove(entity.value_json, '$.checklistSnapshot') ELSE entity.value_json END`
    : 'entity.value_json'
  const projectedEntityBytes = compactChecklists
    ? `CASE WHEN ${compactAttendance} THEN length(CAST(json_remove(entity.value_json, '$.checklistSnapshot') AS BLOB)) ELSE entity.value_bytes END`
    : 'entity.value_bytes'
  // A new order is prepended. Anchor below the earliest global order so the
  // existing persistence planner can assign a unique position even if this
  // store has no orders. The subsequent CAS protects the anchor from races.
  const orderCreateHeadSql = creatingOrder ? `
  first_order AS MATERIALIZED (
    SELECT entity_order
    FROM params CROSS JOIN state_entities AS entity INDEXED BY idx_state_entities_collection_order
    WHERE entity.scope_key = params.scope_key AND entity.collection_key = 'orders'
    ORDER BY entity_order LIMIT 1
  ),` : ''
  const orderCreateCandidateSql = creatingOrder ? `
    SELECT entity.collection_key, entity.entity_key
    FROM params CROSS JOIN first_order
    CROSS JOIN state_entities AS entity INDEXED BY idx_state_entities_collection_order
    WHERE entity.scope_key = params.scope_key AND entity.collection_key = 'orders'
      AND entity.entity_order = first_order.entity_order
    UNION
    SELECT entity.collection_key, entity.entity_key
    FROM params CROSS JOIN first_order CROSS JOIN state_entities AS entity
    WHERE first_order.entity_order <= -9007199254740991
      AND entity.scope_key = params.scope_key AND entity.collection_key = 'orders'` : ''
  const orderCreateAttendanceSql = creatingOrder ? `AND (entity.collection_key <> 'attendance'
      OR (entity.open_flag IS NULL OR entity.open_flag = 1)
      OR (COALESCE(json_extract(entity.value_json, '$.deletedAt'), '') IN ('', 0)
        AND COALESCE(json_extract(entity.value_json, '$.checkOut'), '') IN ('', 0)
        AND COALESCE(json_extract(entity.value_json, '$.checkOutAt'), '') IN ('', 0)))` : ''
  // Reused identity sets must be evaluated once per snapshot; flattening them
  // into per-entity JSON scans stalls the Node event loop under concurrent reads.
  // Keep the single params row outside the two identity lookups (CROSS JOIN).
  // Otherwise SQLite may build transient covering indexes over large JSON
  // history instead of using the existing (scope_key, collection_key) key.
  const sql = `
  WITH
  params AS (
    SELECT
      ? AS scope_key,
      lower(trim(?)) AS store_key,
      lower(trim(?)) AS actor_employee_key,
      trim(?) AS period_key,
      trim(?) AS operational_date
  ),
  ${orderCreateHeadSql}
  open_actor_attendance_ids AS MATERIALIZED (
    SELECT lower(trim(CAST(json_extract(attendance.value_json, '$.id') AS TEXT))) AS attendance_key
    FROM state_entities AS attendance
    JOIN params ON attendance.scope_key = params.scope_key
    WHERE attendance.collection_key = 'attendance'
      AND attendance.employee_id = params.actor_employee_key COLLATE NOCASE
      AND attendance.open_flag = 1
  ),
  ${storeEmployeeIdentityCtesSql(`${payrollAttendanceEmployeeSeedSql}
    ${violationEmployeeSeedSql}`)},
  ${indexedCandidateKeysSql('order_candidate_keys', "'orders'")},
  relevant_order_ids AS MATERIALIZED (
    SELECT DISTINCT lower(trim(CAST(json_extract(entity.value_json, '$.id') AS TEXT))) AS order_key
    FROM params
    CROSS JOIN order_candidate_keys AS candidate
    CROSS JOIN state_entities AS entity
    WHERE entity.scope_key = params.scope_key
      AND entity.collection_key = candidate.collection_key
      AND entity.entity_key = candidate.entity_key
      AND entity.collection_key = 'orders'
      AND json_extract(entity.value_json, '$.id') IS NOT NULL
      AND (
        entity.store_id = params.store_key COLLATE NOCASE
        OR entity.employee_id IN (
          SELECT employee_key COLLATE NOCASE FROM selected_employee_ids
        )
        OR (entity.store_id IS NULL AND entity.employee_id IS NULL AND EXISTS (
          SELECT 1 FROM json_tree(entity.value_json) AS reference
          WHERE reference.key IN ('storeId', 'store_id', 'supportStoreId', 'fromStoreId', 'toStoreId')
            AND lower(trim(CAST(reference.value AS TEXT))) = params.store_key
        ))
        OR (entity.store_id IS NULL AND entity.employee_id IS NULL AND EXISTS (
          SELECT 1 FROM json_tree(entity.value_json) AS reference
          JOIN selected_employee_ids AS selected
            ON lower(trim(CAST(reference.value AS TEXT))) = selected.employee_key
          WHERE reference.type NOT IN ('object', 'array')
        ))
      )
  )${operationalWindowCteSql},
  ${indexedCandidateKeysSql('candidate_entity_keys', candidateCollectionsSql, scannedCollectionsSql, orderCreateCandidateSql || windowCandidateBranchesSql)}
  SELECT
    0 AS row_kind,
    app.scope_key,
    NULL AS collection_key,
    NULL AS entity_key,
    NULL AS entity_order,
    app.value_json,
    NULL AS value_bytes,
    NULL AS created_at,
    app.updated_at,
    app.updated_by,
    app.last_request_id,
    app.version
  FROM app_state AS app
  JOIN params ON app.scope_key = params.scope_key

  UNION ALL

  SELECT
    1,
    collection.scope_key,
    collection.collection_key,
    NULL,
    NULL,
    NULL,
    NULL,
    collection.created_at,
    collection.updated_at,
    NULL,
    NULL,
    NULL
  FROM state_collections AS collection
  JOIN params ON collection.scope_key = params.scope_key
  WHERE collection.collection_key IN (${storeWorkspaceCollectionsSql})

  UNION ALL

  SELECT
    2,
    entity.scope_key,
    entity.collection_key,
    entity.entity_key,
    entity.entity_order,
    ${projectedEntityJson},
    ${projectedEntityBytes},
    entity.created_at,
    entity.updated_at,
    NULL,
    NULL,
    NULL
  FROM params
  CROSS JOIN candidate_entity_keys AS candidate
  CROSS JOIN state_entities AS entity
  WHERE entity.scope_key = params.scope_key
    AND entity.collection_key = candidate.collection_key
    AND entity.entity_key = candidate.entity_key
    AND entity.collection_key IN (${storeWorkspaceCollectionsSql})
    ${periodFilterSql}
    ${sessionFilterSql}
    ${employeeHomeOrderFilterSql}
    ${orderCreateAttendanceSql}
    ${operationalWindowFilterSql}
    AND (
      entity.collection_key = 'stores'
      ${creatingOrder ? "OR entity.collection_key = 'orders'" : ''}
      ${normalizedScreen === 'command-violation' ? "OR entity.collection_key = 'payrollPeriods'" : ''}
      ${sessionScreen || ['schedule', 'employee-home', 'employee-attendance', 'employee-schedule'].includes(normalizedScreen) ? "OR entity.collection_key = 'shiftDefinitions'" : ''}
      OR entity.store_id = params.store_key COLLATE NOCASE
      OR entity.employee_id IN (
        SELECT employee_key COLLATE NOCASE FROM selected_employee_ids
      )
      OR (
        entity.collection_key IN ('schedule', 'supportTransfers')
        AND EXISTS (
          SELECT 1
          FROM json_each(json_array(
            json_extract(entity.value_json, '$.employeeId'),
            json_extract(entity.value_json, '$.employee_id'),
            json_extract(entity.value_json, '$.employeeCode'),
            json_extract(entity.value_json, '$.employee_code')
          )) AS employee_reference
          JOIN selected_employee_ids AS selected
            ON lower(trim(CAST(employee_reference.value AS TEXT))) = selected.employee_key
          WHERE employee_reference.value IS NOT NULL
            AND trim(CAST(employee_reference.value AS TEXT)) <> ''
        )
      )
      OR (
        entity.collection_key IN (${storeWorkspaceGlobalCollectionsSql})
        AND entity.store_id IS NULL
        AND trim(COALESCE(CAST(json_extract(entity.value_json, '$.storeId') AS TEXT), '')) = ''
      )
      OR (entity.store_id IS NULL AND entity.employee_id IS NULL AND EXISTS (
        SELECT 1 FROM json_tree(entity.value_json) AS reference
        WHERE reference.key IN ('storeId', 'store_id', 'supportStoreId', 'fromStoreId', 'toStoreId')
          AND lower(trim(CAST(reference.value AS TEXT))) = params.store_key
      ))
      OR (entity.store_id IS NULL AND entity.employee_id IS NULL AND EXISTS (
        SELECT 1 FROM json_tree(entity.value_json) AS reference
        JOIN selected_employee_ids AS selected
          ON lower(trim(CAST(reference.value AS TEXT))) = selected.employee_key
        WHERE reference.type NOT IN ('object', 'array')
      ))
      OR (
        entity.collection_key = 'notifications'
        AND EXISTS (
          SELECT 1 FROM json_tree(entity.value_json) AS reference
          JOIN relevant_order_ids AS relevant_order
            ON lower(trim(CAST(reference.value AS TEXT))) = relevant_order.order_key
          WHERE reference.type NOT IN ('object', 'array')
        )
      )
    )

  ORDER BY row_kind, collection_key, entity_order, entity_key
`
  storeSnapshotSqlCache.set(cacheKey, sql)
  return sql
}

const FINANCE_OVERVIEW_SQL = `
  WITH finance_entries AS (
    SELECT
      store_id,
      CAST(json_extract(value_json, '$.amount') AS INTEGER) AS amount,
      'revenue' AS direction
    FROM state_entities
    WHERE scope_key = 'global'
      AND collection_key = 'orders'
      AND store_id IS NOT NULL
      AND json_extract(value_json, '$.deletedAt') IS NULL
      AND COALESCE(CAST(json_extract(value_json, '$.status') AS TEXT), '') <> 'Đã xóa'
      AND typeof(json_extract(value_json, '$.amount')) IN ('integer', 'real')
      AND CAST(json_extract(value_json, '$.amount') AS INTEGER) = json_extract(value_json, '$.amount')
      AND CAST(json_extract(value_json, '$.amount') AS INTEGER) >= 0
      AND period_key = ?

    UNION ALL

    SELECT
      store_id,
      CAST(json_extract(value_json, '$.amount') AS INTEGER),
      'expense'
    FROM state_entities
    WHERE scope_key = 'global'
      AND collection_key = 'expenseEntries'
      AND store_id IS NOT NULL
      AND json_extract(value_json, '$.deletedAt') IS NULL
      AND json_extract(value_json, '$.recognized') IS NOT 0
      AND typeof(json_extract(value_json, '$.amount')) IN ('integer', 'real')
      AND CAST(json_extract(value_json, '$.amount') AS INTEGER) = json_extract(value_json, '$.amount')
      AND CAST(json_extract(value_json, '$.amount') AS INTEGER) >= 0
      AND period_key = ?

    UNION ALL

    SELECT
      store_id,
      CAST(COALESCE(
        json_extract(value_json, '$.amountVnd'),
        json_extract(value_json, '$.amount')
      ) AS INTEGER),
      'revenue'
    FROM state_entities
    WHERE scope_key = 'global'
      AND collection_key = 'violationRefunds'
      AND store_id IS NOT NULL
      AND json_extract(value_json, '$.recognized') = 1
      AND upper(CAST(json_extract(value_json, '$.status') AS TEXT)) = 'RECOGNIZED'
      AND json_extract(value_json, '$.deletedAt') IS NULL
      AND json_extract(value_json, '$.voidedAt') IS NULL
      AND typeof(COALESCE(
        json_extract(value_json, '$.amountVnd'),
        json_extract(value_json, '$.amount')
      )) IN ('integer', 'real')
      AND CAST(COALESCE(
        json_extract(value_json, '$.amountVnd'),
        json_extract(value_json, '$.amount')
      ) AS INTEGER) = COALESCE(
        json_extract(value_json, '$.amountVnd'),
        json_extract(value_json, '$.amount')
      )
      AND CAST(COALESCE(
        json_extract(value_json, '$.amountVnd'),
        json_extract(value_json, '$.amount')
      ) AS INTEGER) >= 0
      AND period_key = ?
  )
  SELECT
    store_id,
    CAST(SUM(CASE WHEN direction = 'revenue' THEN amount ELSE 0 END) AS INTEGER) AS revenue,
    CAST(SUM(CASE WHEN direction = 'expense' THEN amount ELSE 0 END) AS INTEGER) AS expense
  FROM finance_entries
  WHERE trim(COALESCE(store_id, '')) <> ''
  GROUP BY store_id
  ORDER BY store_id
`

const ORDER_HISTORY_ROWS_SQL = `
  WITH history_rows AS MATERIALIZED (
    SELECT
      entity_key, entity_order, value_json, value_bytes,
      store_id, employee_id, period_key, created_at, updated_at,
      COALESCE(
        NULLIF(trim(CAST(json_extract(value_json, '$.createdAt') AS TEXT)), ''),
        NULLIF(trim(CAST(json_extract(value_json, '$.date') AS TEXT)), ''),
        NULLIF(trim(CAST(json_extract(value_json, '$.businessDate') AS TEXT)), ''),
        NULLIF(trim(CAST(json_extract(value_json, '$.updatedAt') AS TEXT)), ''),
        ''
      ) AS date_source
    FROM state_entities
    WHERE scope_key = ?
      AND collection_key = 'orders'
      AND store_id = ? COLLATE NOCASE
      AND (? = '' OR employee_id = ? COLLATE NOCASE)
      AND (
        ? <> ''
        OR ? = ''
        OR period_key IN (?, ?, ?)
        OR period_key IS NULL
        OR period_key = ''
        OR substr(COALESCE(
          NULLIF(trim(CAST(json_extract(value_json, '$.createdAt') AS TEXT)), ''),
          NULLIF(trim(CAST(json_extract(value_json, '$.date') AS TEXT)), ''),
          NULLIF(trim(CAST(json_extract(value_json, '$.businessDate') AS TEXT)), ''),
          NULLIF(trim(CAST(json_extract(value_json, '$.updatedAt') AS TEXT)), '')
        ), 1, 7) IN (?, ?, ?)
      )
      AND (
        ? = ''
        OR record_id = ? COLLATE NOCASE
        OR CAST(json_extract(value_json, '$.id') AS TEXT) = ? COLLATE NOCASE
        OR CAST(json_extract(value_json, '$.code') AS TEXT) = ? COLLATE NOCASE
      )
  ), dated_rows AS (
    SELECT *,
      CASE
        WHEN length(date_source) = 10
          AND date_source GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
          THEN date_source
        WHEN length(date_source) > 10
          AND substr(date_source, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
          AND lower(substr(date_source, 11, 1)) = 't'
          AND (
            lower(substr(date_source, -1)) = 'z'
            OR substr(date_source, -6) GLOB '[+-][0-9][0-9]:[0-9][0-9]'
            OR substr(date_source, -5) GLOB '[+-][0-9][0-9][0-9][0-9]'
          )
          THEN COALESCE(strftime(
            '%Y-%m-%d',
            CASE WHEN substr(date_source, -5) GLOB '[+-][0-9][0-9][0-9][0-9]'
              THEN substr(date_source, 1, length(date_source) - 5)
                || substr(date_source, -5, 3) || ':' || substr(date_source, -2)
              ELSE date_source
            END,
            '+7 hours'
          ), '')
        WHEN substr(date_source, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
          THEN substr(date_source, 1, 10)
        ELSE ''
      END AS business_date
    FROM history_rows
  )
  SELECT
    entity_key, entity_order, value_json, value_bytes,
    store_id, employee_id, business_date AS occurred_on, period_key, created_at, updated_at
  FROM dated_rows
  WHERE idosi_order_matches(value_json, ?) = 1
    AND (? <> '' OR ? = '' OR substr(business_date, 1, 7) = ?)
    AND (
      ? IS NULL
      OR business_date < ?
      OR (business_date = ? AND entity_order < ?)
      OR (business_date = ? AND entity_order = ? AND entity_key < ?)
    )
  ORDER BY business_date DESC, entity_order DESC, entity_key DESC
  LIMIT ?
`

const MAX_STATEMENT_LABEL_LENGTH = 160

// A request log names its slowest statement so production latency can be
// traced to one query. Labels are SQL text or a reader name, never bindings.
export const sqlStatementLabel = (sql) => String(sql || '')
  .replace(/\s+/gu, ' ')
  .trim()
  .slice(0, MAX_STATEMENT_LABEL_LENGTH)

const measuredStatement = (kind, operation, label = '') => {
  const metrics = requestMetrics.getStore()
  if (!metrics) return operation()
  const startedAt = performance.now()
  try {
    return operation()
  } finally {
    const durationMs = performance.now() - startedAt
    metrics.statements += 1
    metrics[kind] += 1
    metrics.totalMs += durationMs
    if (durationMs >= metrics.maxMs) metrics.maxStatement = label
    metrics.maxMs = Math.max(metrics.maxMs, durationMs)
  }
}

export const runWithSqliteMetrics = (metrics, operation) => requestMetrics.run(metrics, operation)

const measuredRowsRead = async (reader, sql, bindings, label, projection = null) => {
  const metrics = requestMetrics.getStore()
  const startedAt = performance.now()
  try {
    return await reader.query(sql, bindings, projection)
  } finally {
    if (metrics) {
      const durationMs = performance.now() - startedAt
      metrics.statements += 1
      metrics.reads += 1
      metrics.totalMs += durationMs
      if (durationMs >= metrics.maxMs) metrics.maxStatement = label
      metrics.maxMs = Math.max(metrics.maxMs, durationMs)
    }
  }
}

const measuredSnapshotRead = async (...args) => decodeStateSnapshotRecords(await measuredRowsRead(...args))

const decodeStateSnapshotRecords = (records) => {
  let row = null
  const manifests = []
  const entities = []
  for (const record of records) {
    if (Number(record.row_kind) === 0) {
      row = {
        scope_key: record.scope_key,
        value_json: record.value_json,
        version: record.version,
        updated_at: record.updated_at,
        updated_by: record.updated_by,
        last_request_id: record.last_request_id,
      }
    } else if (Number(record.row_kind) === 1) {
      manifests.push({
        collection_key: record.collection_key,
        created_at: record.created_at,
        updated_at: record.updated_at,
      })
    } else if (Number(record.row_kind) === 2) {
      entities.push({
        collection_key: record.collection_key,
        entity_key: record.entity_key,
        entity_order: record.entity_order,
        value_json: record.value_json,
        value_bytes: record.value_bytes,
        created_at: record.created_at,
        updated_at: record.updated_at,
      })
    }
  }
  return { unchanged: false, row, manifests, entities }
}

class SqliteD1Statement {
  constructor(database, sql, bindings = []) {
    this.database = database
    this.sql = sql
    this.bindings = bindings
  }

  bind(...bindings) {
    return new SqliteD1Statement(this.database, this.sql, bindings)
  }

  _firstSync() {
    return measuredStatement(
      'reads',
      () => this.database.prepare(this.sql).get(...this.bindings) || null,
      sqlStatementLabel(this.sql),
    )
  }

  _allSync() {
    return measuredStatement(
      'reads',
      () => ({ results: this.database.prepare(this.sql).all(...this.bindings) }),
      sqlStatementLabel(this.sql),
    )
  }

  _runSync() {
    return measuredStatement('writes', () => {
      const result = this.database.prepare(this.sql).run(...this.bindings)
      return {
        meta: {
          changes: Number(result.changes),
          last_row_id: Number(result.lastInsertRowid || 0),
        },
      }
    }, sqlStatementLabel(this.sql))
  }

  async first() {
    return this._firstSync()
  }

  async all() {
    return this._allSync()
  }

  async run() {
    return this._runSync()
  }
}

const applyMigrations = (database, migrationsDirectory) => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      migration_name TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT;
  `)
  const applied = new Set(database.prepare(`SELECT migration_name FROM ${MIGRATION_TABLE}`).all()
    .map(({ migration_name: migrationName }) => migrationName))
  const migrationFiles = readdirSync(migrationsDirectory)
    .filter((name) => /^\d+.*\.sql$/u.test(name))
    .sort((left, right) => left.localeCompare(right))

  for (const migrationFile of migrationFiles) {
    if (applied.has(migrationFile)) continue
    const migrationSql = readFileSync(resolve(migrationsDirectory, migrationFile), 'utf8')
      .replaceAll('--> statement-breakpoint', '')
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(migrationSql)
      database.prepare(`INSERT INTO ${MIGRATION_TABLE} (migration_name, applied_at) VALUES (?, ?)`)
        .run(migrationFile, new Date().toISOString())
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw new Error(`Không thể áp dụng migration ${migrationFile}: ${error.message}`, { cause: error })
    }
  }

  const violations = database.prepare('PRAGMA foreign_key_check').all()
  if (violations.length) {
    throw new Error(`Cơ sở dữ liệu có ${violations.length} lỗi khóa ngoại sau migration.`)
  }
}

export class SqliteD1 {
  constructor({ databasePath, migrationsDirectory, backgroundSnapshotReads = false }) {
    if (!databasePath) throw new Error('Thiếu đường dẫn IDOSI_DB_PATH.')
    mkdirSync(dirname(databasePath), { recursive: true })
    this.database = new DatabaseSync(databasePath)
    // Share exact payment/Unicode/money semantics with the API summary. Filter
    // scoped rows before LIMIT so matching orders beyond a page are not lost.
    this.database.function('idosi_order_matches', { deterministic: true }, (value, filters) => (
      Number(filters === '{}' || orderMatchesFilters(JSON.parse(value), JSON.parse(filters)))
    ))
    this.database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    applyMigrations(this.database, migrationsDirectory)
    this.snapshotReader = backgroundSnapshotReads ? new SnapshotReader(databasePath) : null
    // The create snapshot reads open attendance and the single order needed
    // to allocate its position. Keep it from waiting behind full history reads.
    this.orderCreateSnapshotReader = backgroundSnapshotReads ? new SnapshotReader(databasePath) : null
    this.pendingSnapshots = new Map()
    this.dataFixResult = applyVpsDataFixes(this.database)
    if (this.dataFixResult.status === 'applied') {
      console.info(JSON.stringify({ event: 'idosi.data_fix', ...this.dataFixResult.marker }))
    }
  }

  prepare(sql) {
    return new SqliteD1Statement(this.database, sql)
  }

  readStateSnapshot(scope, known = null) {
    const knownVersion = Number(known?.version)
    const knownLastRequestId = String(known?.lastRequestId || '')
    if (known && Number.isSafeInteger(knownVersion) && knownVersion >= 1) {
      const head = measuredStatement('reads', () => (
        this.database.prepare(STATE_SNAPSHOT_HEAD_SQL).get(scope) || null
      ), 'readStateSnapshot:head')
      if (!head) {
        return { unchanged: false, row: null, manifests: [], entities: [] }
      }
      if (Number(head.version) === knownVersion
        && String(head.last_request_id || '') === knownLastRequestId) {
        return { unchanged: true }
      }
    }

    if (this.snapshotReader) {
      return measuredSnapshotRead(this.snapshotReader, STATE_SNAPSHOT_SQL, [scope, scope, scope], 'readStateSnapshot:background')
    }
    const records = measuredStatement('reads', () => (
      this.database.prepare(STATE_SNAPSHOT_SQL).all(scope, scope, scope)
    ), 'readStateSnapshot')
    return decodeStateSnapshotRecords(records)
  }

  // operationalDate (YYYY-MM-DD, business time) limits shift-command task
  // history to the operational window; empty loads the complete history.
  readStoreStateSnapshot(scope, storeId, actorEmployeeId = '', screen = '', period = '', operationalDate = '') {
    const windowed = Boolean(String(operationalDate || '').trim())
    // Session/initial projections are bounded and must not wait for history.
    // Operational reads (including a command's pre-write snapshot) may be
    // expensive; their existing version/CAS guards still protect later writes.
    const normalizedScreen = String(screen || '').trim()
    const authenticationScreen = ['session', 'session-identity', 'initial'].includes(normalizedScreen) || normalizedScreen.startsWith('initial-')
    const reader = normalizedScreen === 'command-order-create' ? this.orderCreateSnapshotReader : this.snapshotReader
    if (reader && !authenticationScreen) {
      return this.readBackgroundSnapshot(storeStateSnapshotSql(screen, windowed),
        [scope, storeId, actorEmployeeId, period, String(operationalDate || '')],
        `readStoreStateSnapshot:${screen || 'default'}:background`, reader)
    }
    const records = measuredStatement('reads', () => (
      this.database.prepare(storeStateSnapshotSql(screen, windowed))
        .all(scope, storeId, actorEmployeeId, period, String(operationalDate || ''))
    ), `readStoreStateSnapshot:${screen || 'default'}${windowed ? ':window' : ''}`)
    return decodeStateSnapshotRecords(records)
  }

  // Change token of one store's projection (drizzle/0017). Any version bump
  // not attributed to partitions falls back to the global version.
  readStoreChangeVersion(scope, storeId, actorEmployeeId = '') {
    const row = measuredStatement('reads', () => (
      this.database.prepare(STORE_CHANGE_VERSION_SQL).get(scope, storeId, actorEmployeeId)
    ), 'readStoreChangeVersion')
    const headVersion = Number(row?.head_version || 0)
    const attributedVersion = row?.attributed_version
    if (attributedVersion === null || attributedVersion === undefined || headVersion > Number(attributedVersion)) {
      return headVersion
    }
    return Number(row?.scope_version ?? headVersion)
  }

  readSystemStateSnapshot(scope, collectionKeys, screen = '', employeeIds = []) {
    const identifiers = Array.isArray(employeeIds) ? employeeIds : [employeeIds]
    const sql = systemStateSnapshotSql(collectionKeys, screen)
    const bindings = [scope, JSON.stringify(identifiers)]
    // Small identity/bootstrap reads stay independent of history's worker
    // queue. Heavy screens use the exact same SQL on a read-only connection.
    if (this.snapshotReader && collectionKeys.some((key) => BACKGROUND_SYSTEM_COLLECTIONS.has(key))) {
      return this.readBackgroundSnapshot(sql, bindings,
        `readSystemStateSnapshot:${screen || 'default'}:background`)
    }
    const records = measuredStatement('reads', () => (
      this.database.prepare(sql).all(...bindings)
    ), `readSystemStateSnapshot:${screen || 'default'}`)
    return decodeStateSnapshotRecords(records)
  }

  readRevenueBonusStateSnapshot(scope, storeId, dateKey) {
    if (this.snapshotReader) return this.readBackgroundSnapshot(REVENUE_BONUS_SNAPSHOT_SQL,
      [scope, storeId, dateKey], 'readRevenueBonusStateSnapshot:background')
    const records = measuredStatement('reads', () => (
      this.database.prepare(REVENUE_BONUS_SNAPSHOT_SQL).all(scope, storeId, dateKey)
    ), 'readRevenueBonusStateSnapshot')
    return decodeStateSnapshotRecords(records)
  }

  readBackgroundSnapshot(sql, bindings, label, reader = this.snapshotReader) {
    const head = measuredStatement('reads', () => (
      this.database.prepare(STATE_SNAPSHOT_HEAD_SQL).get(bindings[0])
    ), 'readSnapshot:head')
    const key = JSON.stringify([sql, bindings, head?.version, head?.last_request_id])
    let pending = this.pendingSnapshots.get(key)
    if (!pending) {
      // Share immutable SQL rows only. Hydration attaches mutable state and
      // persistence metadata to the decoded row, so every caller needs its own.
      pending = measuredRowsRead(reader, sql, bindings, label)
      this.pendingSnapshots.set(key, pending)
      const remove = () => { this.pendingSnapshots.delete(key) }
      void pending.then(remove, remove)
    }
    return pending.then(decodeStateSnapshotRecords)
  }

  async readCustomerDirectory() {
    const revision = measuredStatement('reads', () => (
      this.database.prepare("SELECT revision FROM customer_contact_revisions WHERE scope_key = 'global'").get()?.revision || 0
    ), 'customerContacts:revision')
    if (this.customerDirectoryCache?.revision === revision) return this.customerDirectoryCache.customers
    if (this.pendingCustomerDirectory?.revision === revision) return this.pendingCustomerDirectory.promise
    // Revision and contacts are read in one SQLite snapshot. A write while a
    // worker is queued cannot label new rows with an old cache revision.
    const sql = `SELECT 0 AS row_kind, COALESCE((
        SELECT revision FROM customer_contact_revisions WHERE scope_key = 'global'
      ), 0) AS revision, NULL AS entity_key, NULL AS entity_order, NULL AS contact_json
      UNION ALL SELECT 1, NULL, entity_key, entity_order, contact_json
      FROM customer_order_contacts WHERE scope_key = 'global'
      ORDER BY row_kind, entity_order DESC, entity_key DESC`
    const load = async () => {
      const rows = this.snapshotReader
        ? await measuredRowsRead(this.snapshotReader, sql, [], 'customerContacts:background')
        : measuredStatement('reads', () => this.database.prepare(sql).all(), 'customerContacts')
      const customers = customerDirectory(rows.slice(1).map((row) => ({
        ...JSON.parse(row.contact_json), entityKey: row.entity_key,
      })))
      this.customerDirectoryCache = { revision: rows[0].revision, customers }
      return customers
    }
    const pending = { revision, promise: load() }
    this.pendingCustomerDirectory = pending
    try {
      return await pending.promise
    } finally {
      if (this.pendingCustomerDirectory === pending) this.pendingCustomerDirectory = null
    }
  }

  readFinanceOverview(period) {
    if (this.snapshotReader) return measuredRowsRead(this.snapshotReader, FINANCE_OVERVIEW_SQL,
      [period, period, period], 'readFinanceOverview:background')
    return measuredStatement('reads', () => (
      this.database.prepare(FINANCE_OVERVIEW_SQL).all(period, period, period)
    ), 'readFinanceOverview')
  }

  readEntityHistory({
    scope = 'global',
    collectionKey,
    storeId,
    employeeId = '',
    period = '',
    orderId = '',
    filters = {},
    beforeOccurredOn = null,
    beforeOrder = null,
    beforeKey = '',
    limit = 50,
  }) {
    const cursorOrder = Number.isSafeInteger(beforeOrder) ? beforeOrder : null
    if (collectionKey === 'orders') {
      const [year, month] = String(period).split('-').map(Number)
      const scopedPeriods = period
        ? [-1, 0, 1].map((offset) => {
            const date = new Date(Date.UTC(year, month - 1 + offset, 1))
            return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
          })
        : ['', '', '']
      return measuredStatement('reads', () => this.database.prepare(ORDER_HISTORY_ROWS_SQL).all(
        scope,
        storeId,
        employeeId,
        employeeId,
        orderId,
        period,
        ...scopedPeriods,
        ...scopedPeriods,
        orderId,
        orderId,
        orderId,
        orderId,
        JSON.stringify(filters),
        orderId,
        period,
        period,
        beforeOccurredOn,
        beforeOccurredOn,
        beforeOccurredOn,
        cursorOrder,
        beforeOccurredOn,
        cursorOrder,
        beforeKey,
        limit,
      ), 'readEntityHistory:orders')
    }
    return measuredStatement('reads', () => this.database.prepare(`
      SELECT
        entity_key, entity_order, value_json, value_bytes,
        store_id, employee_id, occurred_on, period_key, created_at, updated_at
      FROM state_entities
      WHERE scope_key = ?
        AND collection_key = ?
        AND store_id = ? COLLATE NOCASE
        AND (? = '' OR employee_id = ? COLLATE NOCASE)
        AND (? = '' OR period_key = ?)
      AND (
          ? IS NULL
          OR COALESCE(occurred_on, '') < ?
          OR (COALESCE(occurred_on, '') = ? AND entity_order < ?)
          OR (COALESCE(occurred_on, '') = ? AND entity_order = ? AND entity_key < ?)
        )
      ORDER BY COALESCE(occurred_on, '') DESC, entity_order DESC, entity_key DESC
      LIMIT ?
    `).all(
      scope,
      collectionKey,
      storeId,
      employeeId,
      employeeId,
      period,
      period,
      beforeOccurredOn,
      beforeOccurredOn,
      beforeOccurredOn,
      cursorOrder,
      beforeOccurredOn,
      cursorOrder,
      beforeKey,
      limit,
    ), `readEntityHistory:${collectionKey}`)
  }

  readSalesOverview({ scope = 'global', storeIds, period, productCatalog }) {
    if (!this.snapshotReader) return null
    return this.readSalesOverviewRows({ scope, storeIds, period,
      projection: { type: 'sales-overview', scope: { period, productCatalog } },
    })
  }

  readSalesOverviewRows({ scope = 'global', storeIds, period, projection = null }) {
    return this.readOrderSummaryRows({ scope, storeIds, period, projection })
  }

  readOrderSummaryRevision(scope = 'global') {
    // Migration 0018 increments this revision on every order insert/update/delete,
    // including soft-delete, restore and scope moves, not just contact changes.
    return measuredStatement('reads', () => (
      this.database.prepare('SELECT revision FROM customer_contact_revisions WHERE scope_key = ?').get(scope)?.revision || 0
    ), 'orderSummary:revision')
  }

  readOrderSummaryRows({ scope = 'global', storeId, storeIds = null, employeeId = '', period, projection = null }) {
    const [year, month] = String(period).split('-').map(Number)
    const periods = [-1, 0, 1].map((offset) => {
      const date = new Date(Date.UTC(year, month - 1 + offset, 1))
      return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
    })
    const sql = `
      SELECT entity.value_json, entity.value_bytes
      FROM ${storeIds ? 'json_each(?) AS selected_store CROSS JOIN ' : ''}state_entities AS entity${storeIds ? ' INDEXED BY idx_state_entities_store_period' : ''}
      WHERE scope_key = ?
        AND collection_key = 'orders'
        AND store_id = ${storeIds ? 'CAST(selected_store.value AS TEXT)' : '?'} COLLATE NOCASE
        AND (? = '' OR employee_id = ? COLLATE NOCASE)
        AND (
          period_key IN (?, ?, ?)
          OR period_key IS NULL
          OR period_key = ''
          OR substr(COALESCE(
            NULLIF(trim(CAST(json_extract(value_json, '$.createdAt') AS TEXT)), ''),
            NULLIF(trim(CAST(json_extract(value_json, '$.date') AS TEXT)), ''),
            NULLIF(trim(CAST(json_extract(value_json, '$.businessDate') AS TEXT)), ''),
            NULLIF(trim(CAST(json_extract(value_json, '$.updatedAt') AS TEXT)), '')
          ), 1, 7) IN (?, ?, ?)
        )
      ORDER BY ${storeIds ? 'selected_store.key, ' : ''}entity_order DESC, entity_key DESC
    `
    const bindings = [...(storeIds ? [JSON.stringify(storeIds), scope] : [scope, storeId]), employeeId, employeeId, ...periods, ...periods]
    return this.snapshotReader
      ? measuredRowsRead(this.snapshotReader, sql, bindings,
          projection ? 'readSalesOverview:background' : 'readOrderSummaryRows:background', projection)
      : measuredStatement('reads', () => this.database.prepare(sql).all(...bindings), 'readOrderSummaryRows')
  }

  async batch(statements) {
    const metrics = requestMetrics.getStore()
    if (metrics) metrics.batches += 1
    this.database.exec('BEGIN IMMEDIATE')
    try {
      const results = statements.map((statement) => statement._runSync())
      this.database.exec('COMMIT')
      return results
    } catch (error) {
      this.database.exec('ROLLBACK')
      throw error
    }
  }

  close() {
    this.snapshotReader?.close()
    this.orderCreateSnapshotReader?.close()
    this.database.close()
  }
}

export const createSqliteD1 = ({
  databasePath,
  migrationsDirectory = resolve(process.cwd(), 'drizzle'),
  backgroundSnapshotReads = false,
} = {}) => new SqliteD1({ databasePath, migrationsDirectory, backgroundSnapshotReads })
