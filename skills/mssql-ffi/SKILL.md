---
name: mssql-ffi
description: Query SQL Server from Node.js with the mssql-ffi package. Use when writing or reviewing code that imports mssql-ffi (queries, parameters, transactions, stored procedures, streaming, pools), or when porting code to it from mssql or msnodesqlv8.
---

# mssql-ffi

Promise-based SQL Server client on `node:ffi` and the system ODBC driver. Needs Node 26.1 or later, Windows, and Microsoft ODBC Driver 17 or 18. ESM only.

Its API is not the one of `mssql` or `msnodesqlv8`: there is no `.input()`, `recordset`, callback or event emitter. The full reference is `node_modules/mssql-ffi/README.md`; the types are in `node_modules/mssql-ffi/dist/index.d.mts`.

## Querying

```js
import { Pool, sql } from 'mssql-ffi';

// Servers: one pool for the whole process. Scripts: `await using db = await open(connectionString)`.
const pool = new Pool({ connectionString, ceiling: 8 });

const { first } = await pool.query('SELECT id, name FROM dbo.users WHERE id = ?', [id]);
const { counts } = await pool.query('UPDATE dbo.users SET name = ? WHERE id = ?', [name, id]);
```

- `connectionString` is an ODBC string: `Driver={ODBC Driver 18 for SQL Server};Server=...;Database=...;Trusted_Connection=yes`.
- Parameters are `?` placeholders with an array, in order. `@name` placeholders do not work. Never build SQL from values.
- `first` holds the rows of the first result set, `results` those of every set, `counts` the affected rows.
- Pass `{ timeoutMs }` or `{ signal }` as the third argument to cancel a statement.

## Values

- `decimal`, `numeric` and `money` come back as **strings**, so no digits are lost. Don't add them with `+`.
- Dates and times come back as **Temporal** objects, not `Date`: `date` is `PlainDate`, `datetime` and `datetime2` are `PlainDateTime`, `datetimeoffset` is `ZonedDateTime`.
- `bigint` is a `number` when it is a safe integer, otherwise a `bigint`.
- Binary is `Uint8Array`.
- Give decimals a precision and scale: `sql.Decimal('9.99', 10, 2)`. The default scale is 0.
- `sql.Bit` takes only `true`, `false`, `0` and `1`.

## Transactions

```js
await db.transaction(async (tx) => {
  await tx.query('UPDATE dbo.accounts SET balance = balance - ? WHERE id = ?', [
    sql.Decimal('5.00', 19, 4),
    from,
  ]);
  await tx.query('UPDATE dbo.accounts SET balance = balance + ? WHERE id = ?', [
    sql.Decimal('5.00', 19, 4),
    to,
  ]);
});
```

It commits when the function resolves and rolls back when it throws. Inside it, use only `tx`:

- On a `Connection`, awaiting `db.query` in the function **waits forever**: the transaction holds the connection.
- On a `Pool`, `pool.query` in the function runs on another connection, outside the transaction.

## Large results

Use `stream` for results too large to keep in memory. It holds its connection until the loop ends, so don't await another query on the same `Connection` inside the loop.

```js
for await (const row of db.stream('SELECT * FROM dbo.events')) handle(row);
```

## Stored procedures

```js
const r = await db.callProc('dbo.get_total', { customerId: 7 }); // names without the @
r.first; // rows
r.output.total; // output parameter
r.returns; // return code
```

`callProc` only runs procedures of the current database.

## Blocking calls

`querySync`, `openSync` and the other `...Sync` methods stop the whole thread until they return. Use them in scripts and start-up code, never in a server. `Pool` has none.

## Errors

Database errors are `SqlError`. `code` is the SQL Server error number (2627 is a duplicate key), and `sqlstate` the ODBC state. A cancelled statement rejects with the abort reason (`TimeoutError` for `timeoutMs`) and has the `SqlError` as `cause`.
