# @esportsplus/data

TypeScript validation and binary encoding. Validators are generated at compile time. The binary codec (SBC) works at runtime and needs no compiler.

## Features

- **Compile-Time Validators**: Type-safe validation functions generated from TypeScript types
- **Runtime Binary Codec**: Encode/decode any JS value to compact binary — no compiler required
- **Custom Validators**: Add sync/async validation logic
- **Branded Type Validators**: Register validators for branded types
- **Schema Checks**: Declare field types with `defineSchema` and reject values that do not match before they are sent
- **Columnar Tables**: Store blocks of records 3–12x smaller than one by one, and read single columns, rows or ranges without decoding the rest
- **Delta Streams**: Send live state (game entities, quotes) as per-client deltas
- **Persistent Schema Store**: Share schemas across codec instances or persist to storage
- **Deferred Schema Resolution**: Resolve decode-time schema misses over I/O by pairing `resolvable` with an async batch-fetch cache

## Installation

```bash
npm install @esportsplus/data
```

## Binary Codec (SBC)

High-performance binary codec with JIT-compiled per-shape encode/decode. Works at runtime without a compiler. There is one format and nothing to configure: small values, records and lists each get the most compact layout that suits them.

```typescript
import { codec } from '@esportsplus/data';

let c = codec();

// Encode any value to binary
let buffer = c.encode({ name: 'Alice', age: 30, active: true });

// Decode back
let user = c.decode(buffer);
// { active: true, age: 30, name: 'Alice' }
```

### Supported Values

Primitives, objects, arrays, nested structures, and typed collections:

```typescript
let c = codec();

// Primitives
c.encode(null);
c.encode(true);
c.encode(42);
c.encode(3.14);
c.encode('hello');
c.encode(123n);
c.encode(new Date());

// Arrays
c.encode([1, 2, 3]);
c.encode(['a', 'b', 'c']);

// Nested objects
c.encode({
    user: { name: 'Alice', scores: [100, 95, 87] },
    timestamp: Date.now()
});

// Uint8Array, typed arrays
c.encode(new Uint8Array([0xFF, 0x00]));
c.encode(new Float64Array([1.1, 2.2]));

// Map and Set are NOT encodable — encode() throws for both
// c.encode(new Map([['key', 'value']])); // throws
// c.encode(new Set([1, 2, 3]));          // throws
```

### Wire Format

Every value describes itself. The first byte says what follows, and often holds the value too:

| First byte | Value | Then |
|------------|-------|------|
| `00`–`7F` | integer 0–127 | |
| `80`–`BF` | string of 0–63 bytes | UTF-8 |
| `C0` / `C1` / `C2` | `null` / `false` / `true` | |
| `C3` | longer string | varint length + UTF-8 |
| `C4` | `Uint8Array` | varint length + bytes |
| `C5` | other typed array, `Buffer` | u8 type + varint length + bytes |
| `C6` | `bigint` within ±2^53 | number |
| `C7` / `C8` | float64 / float32 | 8 / 4 bytes |
| `C9` | array | varint count + values |
| `CA` | record | u32 shape hash + values |
| `CB` | list of records of one shape | varint count + u32 shape hash + values |
| `CC` | `Date` | number |
| `CD` | list of records, stored by column | varint length + table |
| `CE` | integer -1 to -256 | u8 |
| `CF` | list of values, stored as one column | varint length + column |
| `D0` | integer 128–383 | u8 |
| `D1`–`D5` | larger integers | 2, 3, 4, 6 or 7 bytes |
| `D6`–`FD` | decimals with 1–8 places | 1, 2, 3, 4 or 6 bytes |
| `FF` | other `bigint`; a record with its keys written out | |

- A **shape** is the sorted list of a record's keys, and its hash stands in for them on the wire. Types
  are not part of it, so records with the same keys share one shape whatever their values are. The
  receiver has to know the shape; see [Sharing Shapes](#sharing-shapes).
- A decimal such as `4711.25` is stored as the integer `471125` and a scale of two, but only when that
  restores exactly the same number. Every number round-trips bit for bit.
- Lists of 16 or more records or values are stored by column when that is smaller.
- `undefined` and array holes decode as `null`. A value with no representation (`Map`, `Set`, a
  function, a symbol, a class instance) makes `encode()` throw, as does one that contains itself or is
  nested more than 64 levels deep.
- A decoded `Uint8Array` is a copy, never a view into the source buffer. A Node `Buffer` comes back as a
  `Buffer`, and as a `Uint8Array` in browsers.
- `decode` throws if bytes are left over after the value. That catches most corrupted messages.

Data written by 0.15 and earlier cannot be read.

### Schema Checks

`defineSchema` declares the fields of a record and returns a hash that identifies the declaration.
Pass it to `encode` to check a value before it is sent:

```typescript
let c = codec();

let player = c.defineSchema([
    { name: 'active', type: 'boolean' },
    { name: 'age', type: 'uint8' },
    { name: 'bio', nullable: true, type: 'string' },
    { name: 'name', type: 'string' },
]);

c.encode({ active: true, age: 30, name: 'Alice' }, { schema: player });   // `bio` is sent as null
c.encode({ active: true, age: 300, name: 'Alice' }, { schema: player });  // throws: 300 is not a uint8
```

The fields can also be passed inline: `c.encode(value, { schema: [{ name: 'id', type: 'uint32' }] })`.

- The value must have exactly the declared fields. Undeclared ones are rejected rather than dropped.
  Only nullable fields may be missing.
- An unknown hash throws; the codec never falls back to encoding unchecked.
- The check does not change the format, and decoding does not need the schema. It costs time, so use it
  where the types are not already guaranteed.
- Declaring a schema also registers its shape, so it is part of `serializeRegistry()` before the first
  message is sent.

#### Field Types

| Type | Accepts |
|------|-------------|
| `array` | any array |
| `array<T>` | array whose elements are all `T` (e.g. `array<uint8>`) |
| `boolean` | true/false |
| `bytes` | `Uint8Array` |
| `date` | `Date` |
| `float64` | any number |
| `int8` | -128–127 |
| `int16` | -32768–32767 |
| `int32` | -2147483648–2147483647 |
| `int64` | `bigint` within 64 bits |
| `mixed` | any value |
| `object` | any plain object |
| `object(hash)` | object that matches another schema |
| `string` | string |
| `typedarray` | any typed array |
| `uint8` | 0–255 |
| `uint16` | 0–65535 |
| `uint32` | 0–4294967295 |

### Limits for Untrusted Input

A few bytes can describe a very large list, so decoding stops at `maxCells` values per list (rows ×
columns, default 2^24). Lower it on servers that decode messages from untrusted clients:

```typescript
let c = codec({ maxCells: 100_000 });
```

### Columnar Tables

For stored blocks of records — trades, candles, event logs — use `table` directly. A table is
self-describing: it needs no codec, cache or schema store to read back.

```typescript
import { table } from '@esportsplus/data';

let buf = table.encode(trades);
let t = table.open<Trade>(buf);

t.bounds('ts');                  // [min, max] without decoding the column
t.column('symbol');              // any column as an array
t.length;                        // number of rows
t.names;                         // column names
t.numbers('price');              // Float64Array of one column
t.row(42);                       // one row
t.rows();                        // everything

t.scan({
    limit: 100,
    select: ['price', 'ts'],
    where: { symbol: 'BTC-USD', ts: { max: to, min: from } },
});
```

`where` takes an exact value or an inclusive `{ min, max }`. Number and date columns keep the range
of every 1024-row block, so blocks that cannot match are skipped: filters on sorted columns such as
a timestamp are the fast case. `numbers(name, into)` reuses a `Float64Array` you pass in.

`codec().encode(rows)` writes the same bytes for a list this large, so `table.open` reads those too, and
`codec().decode` reads a table. Use `table` when you want to read parts of a block.

### Delta Streams

For state that is sent over and over — every entity 30 times a second, a quote board — `stream`
keeps the last frame on both ends and sends only what the receiver could not have predicted.

```typescript
import { stream } from '@esportsplus/data';

// Server: one encoder per client, or one per room if every client gets every frame
let tx = stream.encoder<Entity>({ key: 'id', precision: { x: 2, y: 2 } });

socket.send(tx.encode(world)); // always pass the full current state

// Client
let rx = stream.decoder<Entity>();

socket.onmessage = (e) => render(rx.decode(new Uint8Array(e.data))); // full current state
```

- Frames depend on the ones before them. Use an ordered, reliable channel (WebSocket, TCP), and
  never drop a frame once it is encoded: under backpressure, skip calling `encode` instead.
- `decode` throws if a frame is missing. Reconnect, or have the server send
  `tx.encode(world, { keyframe: true })`: a self-contained frame, also used when a client joins a
  shared stream.
- `precision` is the number of decimal places to keep, and the only lossy setting. Everything else,
  including any number without a `precision`, arrives bit for bit.
- In a deterministic (lockstep or rollback) game, leave `precision` unset: rounded state would make peers
  drift apart. Send inputs through a stream each tick, and state only for joins, resyncs and replays.
- Rows that did not change are the same objects as in the previous result, so `===` tells a renderer
  what to update. Treat decoded rows as read-only.
- `stream.decoder({ maxRows })` limits what a frame from an untrusted peer can allocate.

### Field Extraction

Read a single field of an encoded record without decoding the rest:

```typescript
let c = codec();

let buf = c.encode({ name: 'Alice', age: 30, active: true });

c.extractField(buf, 'age');    // 30
c.extractField(buf, 'name');   // 'Alice'
```

Fields before the requested one are skipped, not decoded. It pays off when those or the requested one
are large; for a small message, `decode` is about as fast.

### Sharing Shapes

Records refer to their shape by hash, so whoever decodes them needs the key list. Codecs in one
process share shapes already. Across processes, do one of the following.

Send the shapes up front, for example when a client connects:

```typescript
// Server
socket.send(server.serializeRegistry());

// Client
client.deserializeRegistry(new Uint8Array(event.data));
```

Keep them next to stored data, which is what a database needs:

```typescript
let shapes = new Map<number, StoredSchema>(); // { hash, keys }; replace with your database

let c = codec({
    store: {
        get: (hash) => shapes.get(hash) ?? null,
        set: (hash, shape) => shapes.set(hash, shape),
    }
});
```

Or fetch them when they are first needed; see [Resolving Decode Misses](#resolving-decode-misses).
Tables and streams carry their own keys and need none of this.

A codec registers up to 1,024 shapes. Records with further ones are written with their keys, so using
data as keys (`{ [userId]: score }`) costs space but keeps working.

### Schema Cache

The codec resolves object shapes through a bounded, SIEVE-evicted cache. By default every codec
shares one process-wide singleton, so codecs built with `codec()` also share resolved shapes. Pass
a dedicated cache to isolate a codec — a `store` alone does not isolate it, because a singleton hit
short-circuits the store lookup.

```typescript
import { codec, createCache } from '@esportsplus/data';

let cache = createCache<number, StoredSchema>();

let c = codec({ cache });
```

`createCache<K, V>(maxSize?)` is generic over key and value; `maxSize` defaults to 1024.
`SchemaCache` is the codec's instantiation — `Cache<number, StoredSchema>`. Pass `maxSize: Infinity`
to build a cache that never evicts — use it when the cache is the authority others read from (see
Resolving Decode Misses).

```typescript
type Cache<K, V> = {
    clear(): void;
    get(key: K): V | null;
    set(key: K, value: V): void;
};

type SchemaCache = Cache<number, StoredSchema>;
```

### Resolving Decode Misses

`decode()` throws a `SchemaMissError` when it meets a record whose shape hash is unknown
to the registry, cache, and store. The error carries the unresolved hash on `.hash`, so a resolver
can fetch the shape and retry instead of matching the message string.

`createAsyncCache(cache, fetch)` wraps a sync `Cache` with a user-supplied
`fetch: (keys: K[]) => Promise<Map<K, V>>`. It exposes only `all(keys)`, which reads hits from the
sync cache, batches every miss into ONE `fetch` call, writes the results back into the sync cache,
and returns the merged map. In-flight keys are deduped across concurrent `all()` calls; a rejected
fetch rejects the dependent `all()` and clears the in-flight marks so the next call retries.

```typescript
type AsyncCache<K, V> = {
    all(keys: readonly K[]): Promise<Map<K, V>>;
};
```

`resolvable(codec, asyncCache)` returns an async `decode(buffer)` that retries a sync decode across
`SchemaMissError`s, fetching the missing shape through the async cache between attempts. An internal
`attempted` guard errors out — rather than looping forever — when a fetched entry still does not
resolve the hash.

The intended pattern: a decode miss over the wire is resolved by pairing `resolvable` with a
`createAsyncCache` whose `fetch` batches the missing hashes to a server endpoint. Give the codec and
the async cache the **same** cache instance so a fetched shape lands where `decode()` looks it up —
an `Infinity`-sized cache makes that shared cache a non-evicting authority.

```typescript
import { codec, createAsyncCache, createCache, resolvable } from '@esportsplus/data';

// One shared, non-evicting cache is the authority both the codec and fetch write into
let cache = createCache<number, StoredSchema>(Infinity);

let c = codec({ cache });

// fetch batches missing hashes to a server endpoint in one request
let schemas = createAsyncCache(cache, async (hashes) => {
    let res = await fetch('/schemas?hashes=' + hashes.join(','));

    return new Map(await res.json()); // Map<number, StoredSchema>
});

let decode = resolvable(c, schemas);

// A SchemaMissError triggers one batched fetch, caches the shape, and retries
let value = await decode(buffer);
```

### View Mode (Zero-Copy Encode)

Return a subarray of the internal buffer instead of copying:

```typescript
let c = codec();

// view=true — zero-copy, but invalidated by next encode() call
let view = c.encode({ x: 1 }, true);

// Or via options
let view2 = c.encode({ x: 1 }, { view: true });
```

### Computing Encoded Size

`computeSize(value)` returns exactly `encode(value).length`, and throws the same error for every value
`encode()` rejects. The size depends on the data, so it costs about as much as encoding: if you need
the bytes as well, call `encode` once and read its `length`.

```typescript
let c = codec();

c.computeSize({ name: 'Alice', age: 30 });
c.computeSize(new Map()); // throws: @esportsplus/data: codec unrepresentable value of type Map
```

### Codec API Reference

Everything here is exported from `@esportsplus/data`, except `Codec`, which only names what `codec()`
returns.

```typescript
class SchemaMissError extends Error {
    readonly hash: number;
}

function codec(options?: CodecOptions): Codec;

function createAsyncCache<K, V>(cache: Cache<K, V>, fetch: (keys: K[]) => Promise<Map<K, V>>): AsyncCache<K, V>;

function createCache<K = number, V = StoredSchema>(maxSize?: number): Cache<K, V>;

function resolvable(codec: Pick<Codec, 'decode'>, schemas: AsyncCache<number, StoredSchema>): <T = unknown>(buffer: Uint8Array) => Promise<T>;

const stream: {
    decoder<T>(options?: { maxRows?: number }): StreamDecoder<T>;
    encoder<T extends object>(options: StreamOptions<T>): StreamEncoder<T>;
};

const table: {
    encode<T extends object>(rows: readonly T[]): Uint8Array;
    open<T = Record<string, unknown>>(buffer: Uint8Array, options?: TableOptions): Table<T>;
};
```

```typescript
type AsyncCache<K, V> = {
    all(keys: readonly K[]): Promise<Map<K, V>>;
};

type Cache<K, V> = {
    clear(): void;
    get(key: K): V | null;
    set(key: K, value: V): void;
};

type Codec = {
    computeSize(value: unknown): number;
    decode<T = unknown>(buffer: Uint8Array, length?: number): T;
    decodeAt<T = unknown>(buffer: Uint8Array, offset: number): T;
    defineSchema(fields: FieldSpec[]): number;
    deserializeRegistry(data: Uint8Array): void;
    encode(value: unknown, viewOrOptions?: boolean | EncodeOptions): Uint8Array;
    extractField<T = unknown>(buffer: Uint8Array, fieldName: string): T;
    serializeRegistry(): Uint8Array;
};

type CodecOptions = {
    cache?: SchemaCache;
    maxCells?: number;
    store?: PersistentStore;
};

type EncodeOptions = {
    schema?: number | FieldSpec[];
    view?: boolean;
};

type FieldSpec = {
    name: string;
    nullable?: boolean;
    type: string;
};

type Filter = Record<string, Predicate>;

type PersistentStore = {
    get(hash: number): StoredSchema | null;
    set(hash: number, schema: StoredSchema): void;
};

type Predicate = bigint | boolean | Date | number | string | { max?: Bound; min?: Bound }; // Bound: bigint | Date | number

type ScanOptions = {
    limit?: number;
    select?: string[];
    where?: Filter;
};

type SchemaCache = Cache<number, StoredSchema>;

type StoredSchema = {
    hash: number;
    keys: string[];
};

type StreamDecoder<T> = {
    decode(frame: Uint8Array): T[];
};

type StreamEncodeOptions = {
    keyframe?: boolean;
};

type StreamEncoder<T> = {
    encode(rows: readonly T[], options?: StreamEncodeOptions): Uint8Array;
};

type StreamOptions<T> = {
    key: keyof T & string;
    precision?: Record<string, number>;
};

type Table<T> = {
    bounds(name: keyof T & string): [number, number] | null;
    column<K extends keyof T & string>(name: K): T[K][];
    readonly length: number;
    readonly names: string[];
    numbers(name: keyof T & string, into?: Float64Array): Float64Array;
    row(index: number): T;
    rows(): T[];
    scan(options?: ScanOptions): T[];
};

type TableOptions = {
    maxCells?: number;
};
```

## Validators (Compile-Time)

Validators require the build-time transformer. With it, `validator.build()`, `validator.set()`,
and `validator.toJsonSchema()` calls are consumed at compile time and replaced with generated
code. Without it, all three throw a stub error at runtime.

### Build Tool Setup

#### Vite

```typescript
// vite.config.ts
import { defineConfig } from 'vite';
import data from '@esportsplus/data/compiler/vite';

export default defineConfig({
    plugins: [data]
});
```

#### tsc (via ts-patch)

Standard `tsc` doesn't support custom transformers. Use [ts-patch](https://github.com/nonara/ts-patch):

```bash
npm install ts-patch -D
npx ts-patch install
```

```json
// tsconfig.json
{
    "compilerOptions": {
        "plugins": [
            { "transform": "@esportsplus/data/compiler/tsc" }
        ]
    }
}
```

### Quick Start

```typescript
import { validator } from '@esportsplus/data';

type User = {
    name: string;
    age: number;
    email?: string;
};

// validator.build<T>() returns a plain object: { validate, toJsonSchema }
const v = validator.build<User>();

const result = v.validate({
    name: 'John',
    age: 25
});

if (result.ok) {
    console.log(result.data); // Typed as User
}
else {
    console.log(result.errors); // ValidationError[]
}

v.toJsonSchema(); // draft 2020-12 JSON Schema for User
```

### Supported Types

#### Primitives

```typescript
type Data = {
    name: string;
    age: number;
    count: bigint;
    active: boolean;
};
```

#### Branded Types

Use `integer` and `float` for numeric validation:

```typescript
import type { integer, float } from '@esportsplus/data';

type Product = {
    quantity: integer;  // Must be whole number
    price: float;       // Nominal brand for numeric intent — stored as float64, no 32-bit rounding
};
```

#### Optional & Nullable

```typescript
type User = {
    name: string;
    nickname?: string;      // Optional - skipped if undefined
    deletedAt: Date | null; // Nullable - accepts null
    bio: string | null;     // Nullable string
};
```

#### Arrays

```typescript
type Data = {
    tags: string[];
    scores: number[];
    users: User[];
};
```

#### Nested Objects

```typescript
type User = {
    profile: {
        bio: string;
        settings: {
            theme: string;
        };
    };
};
```

#### Union Types

```typescript
type Config = {
    mode: 'development' | 'production';
    level: 1 | 2 | 3;
    id: string | number;
};
```

#### Literal Types

```typescript
type Config = {
    version: 1;
    type: 'admin';
    enabled: true;
};
```

#### Enums

```typescript
enum Status {
    Pending = 0,
    Active = 1,
    Closed = 2
}

type Task = {
    status: Status;
};
```

#### Tuples

```typescript
type Point = {
    coords: [number, number];
    data: [string, number, boolean];
};
```

#### Date

```typescript
type Event = {
    createdAt: Date;
};
```

#### Record / Index Signatures

```typescript
type Config = {
    settings: Record<string, number>;
    headers: { [key: string]: string };
};
```

#### Utility Types

```typescript
type Base = { a?: string; b?: number };
type Required = Required<Base>;  // Both a and b are required
type Partial = Partial<Base>;    // Both a and b are optional
```

#### any / unknown

Properties typed as `any` or `unknown` pass through without validation:

```typescript
type Flexible = {
    id: number;
    metadata: any;      // Kept as-is
    payload: unknown;   // Kept as-is
};
```

#### never

Properties typed as `never` are excluded from output:

```typescript
type Data = {
    id: number;
    _internal: never;  // Removed from output
};
```

### Custom Validators

Add custom validation logic:

```typescript
import { validator } from '@esportsplus/data';
import { min, max, range } from '@esportsplus/data/validators';

type User = {
    name: string;
    age: number;
    email: string;
};

const v = validator.build<User>({
    name: min(2, 'Name must be at least 2 characters'),
    age: range(18, 120, 'Must be between 18 and 120'),
    email: (value, errors) => {
        if (!value.includes('@')) {
            errors.push('Invalid email format');
        }
    }
});
```

Built-in validators live at `@esportsplus/data/validators`, and built-in transformers live at
`@esportsplus/data/transformers` (never the package root — the root export surface is only
`codec`, `validator`, and shared types).

#### Built-in Validators

`@esportsplus/data/validators` ships many more assertions (string format, numeric bounds, IDs,
...) beyond this short list — `min`/`max`/`range`, plus `trim`/`normalize`, are the ones this
README documents by name:

| Validator | Description |
|-----------|-------------|
| `max(n)` | Maximum value/length |
| `min(n)` | Minimum value/length |
| `normalize()` / `.nfd()` / `.nfkc()` / `.nfkd()` | Asserts the string is already Unicode-normalized in the given form (does not normalize it) |
| `range(min, max)` | Value/length between min and max |
| `trim()` | **Transformer** — trims leading/trailing whitespace and returns the trimmed string; lives at `@esportsplus/data/transformers` (not `/validators`) |

A config function can be either an **assertion** or a **transformer**:

```typescript
type Transformer<T> = (value: T, errors: ErrorType) => T | Promise<T>;
```

A function that returns a value replaces the property's value with what it returns; one that
returns `void` is an assertion that only validates. Inline arrows are classified by their inferred
return type; factory calls (like `trim()`) by their declared return type.

- **Transformers run first.** Every transformer for a property runs before every assertion for
  that property, regardless of their order in the config array (a stable partition — source order
  is preserved within each group). Assertions therefore always validate the transformed value.
- **A transformer's return is ignored if it pushed any error** during its call — the slot is left
  unchanged, and only when it added no errors is the returned value assigned. On a non-string
  input, for example, `trim` pushes its error message and leaves the value untouched.
- `trim` is now such a transformer, imported from `@esportsplus/data/transformers`
  (`import { trim } from '@esportsplus/data/transformers'`). `normalize` remains an assertion in
  `@esportsplus/data/validators`.
- Brands registered via `validator.set()` remain **assertion-only** — a `return` there has no
  receiver.

#### Multiple Validators

```typescript
const v = validator.build<User>({
    name: [min(2), max(50)],
    age: [min(0), max(150)]
});
```

#### Async Validators

```typescript
const v = validator.build<User>({
    email: async (value, errors) => {
        const exists = await checkEmailInDatabase(value);
        if (exists) {
            errors.push('Email already registered');
        }
    }
});

// Result is a Promise when async validators are used
const result = await v.validate(data);
```

#### Annotations (`describe` / `default` / `meta`)

Built-in validators and custom validators wrapped with `fn()` carry a chainable
`.describe(text)` / `.default(value)` / `.meta(object)` annotation API. Chains are peeled at
compile time and folded into the property's JSON Schema fragment — they never run at validation
time.

```typescript
import { validator } from '@esportsplus/data';
import { fn, min, range } from '@esportsplus/data/validators';

type Profile = {
    name: string;
    age: number;
    tags: string[];
};

const v = validator.build<Profile>({
    name: min(2).describe("the user's display name"),
    age: range(18, 120).meta({ examples: [25] }),
    tags: fn((value: string[], errors) => {
        if (value.length === 0) {
            errors.push('must have at least one tag');
        }
    }).default([])
});
```

- `.describe(text)` sets the property's JSON Schema `description`.
- `.meta(object)` shallow-merges arbitrary keys (`title`, `examples`, ...) into the property schema.
- `.default(value)` sets the JSON Schema `default` AND fills the input at validation time when the
  property is `undefined`. An array/object literal default mints a **fresh** instance on every
  fill — no shared-reference mutation across calls; a scalar default reuses the literal directly.
- `fn(customValidatorFn)` attaches the same chain to a bare custom validator function so it can be
  annotated exactly like a built-in.

### Branded Type Validators

Register validators for branded types. Once registered, the validator is automatically applied wherever that branded type is used.

```typescript
// types.ts
import type { Brand } from '@esportsplus/utilities';

type UUID = Brand<string, 'UUID'>;
type Email = Brand<string, 'Email'>;

type User = {
    id: UUID;
    email: Email;
    name: string;
};
```

```typescript
// validation.ts
import { validator } from '@esportsplus/data';
import type { ErrorType } from '@esportsplus/data';
import type { UUID, Email, User } from './types';

// Register branded type validators
validator.set((value: UUID, errors: ErrorType) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
        errors.push('must be a valid UUID');
    }
});

validator.set((value: Email, errors: ErrorType) => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        errors.push('must be a valid email');
    }
});

// UUID and Email validators automatically applied
const v = validator.build<User>();
```

A brand exists only in the type, so input can never carry one: the registration is what proves it. Every
branded value is first validated as the type it brands (a branded object's fields, a branded boolean, a
branded literal union, a branded record key), then passed to its registration. `validator.build<T>()`
fails the build when `T` reaches a brand with no registration, since the result would claim a brand nothing
checked. `integer` and `float` are the exceptions: the compiler checks those itself. For the same reason, a
primitive intersected with a plain object type (`string & { tag: number }`) is a build error; use
`Brand<T, B>` and register it. `validator.toJsonSchema<T>()` only describes shape and accepts any brand.

### Custom Error Messages

Override default error messages:

```typescript
const v = validator.build<User, {
    name: 'Please enter your name';
    age: 'Age must be a valid number';
}>();
```

### Validation Result

```typescript
type ValidationResult<T> =
    | { ok: true; data: T; errors: undefined }
    | { ok: false; data: unknown; errors: ValidationError[] };

type ValidationError = {
    message: string;
    path: string;
};
```

### Validator API Reference

```typescript
function build<T, TErrors extends ErrorMessages<T> = {}>(
    config?: ValidatorConfig<T>
): Schema<T>;

function set<T extends BrandBase>(
    fn: (value: T, errors: ErrorType) => void | Promise<void>
): void;

function toJsonSchema<T>(config?: ValidatorConfig<T>): JsonSchema;

type Schema<T> = {
    toJsonSchema(): JsonSchema;
    validate: ValidatorFn<T>;
};

type ValidatorFn<T> = (input: unknown) => ValidationResult<T> | Promise<ValidationResult<T>>;
```

Built-in validators (imported from `@esportsplus/data/validators`, not the package root):

```typescript
function max(value: number, message?: string): ValidatorFunction<unknown>;
function min(value: number, message?: string): ValidatorFunction<unknown>;
function range(min: number, max: number, message?: string): ValidatorFunction<unknown>;
```

### How Validators Work

At compile time, the transformer:

1. Detects `validator.build<T>()` calls
2. Analyzes the TypeScript type `T`
3. Generates an optimized validation function plus a JSON Schema for `T`
4. Replaces the call with a hoisted `{ toJsonSchema, validate }` object literal

**Before (source):**
```typescript
type User = {
    name: string;
    age: number;
    email?: string;
};

const v = validator.build<User>();
```

**After (compiled)** — real transformer output for the type above, reformatted for readability
(hoisted names are generator-assigned and will differ run to run):
```javascript
const schema = {"$schema":"https://json-schema.org/draft/2020-12/schema","additionalProperties":false,"properties":{"age":{"type":"number"},"email":{"type":"string"},"name":{"type":"string"}},"required":["age","name"],"type":"object"};

const v = {
    toJsonSchema: () => schema,
    validate: (_input) => {
        let _errors, _output;

        if (_input === null || typeof _input !== 'object' || Array.isArray(_input)) {
            (_errors ??= []).push({ message: 'must be an object', path: '' });

            return { ok: false, data: _input, errors: _errors };
        }

        _output = {};

        {
            let n = (typeof _input.age === 'number' || (typeof _input.age === 'string' && /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(_input.age))) ? +_input.age : NaN;

            if (!isFinite(n)) {
                (_errors ??= []).push({ message: 'must be a number', path: 'age' });
            }
            else {
                _output.age = n;
            }
        }

        if (_input.email !== undefined) {
            if (typeof _input.email !== 'string') {
                (_errors ??= []).push({ message: 'must be a string', path: 'email' });
            }
            else {
                _output.email = _input.email;
            }
        }

        if (typeof _input.name !== 'string') {
            (_errors ??= []).push({ message: 'must be a string', path: 'name' });
        }
        else {
            _output.name = _input.name;
        }

        if (_errors && _errors.length > 0) {
            return { ok: false, data: _input, errors: _errors };
        }

        return { ok: true, data: _output, errors: undefined };
    }
};
```

Note the emitted error array is `_errors` (plural) and property checks run in alphabetical
property order (`age`, `email`, `name`), not declaration order — both are generator details, not
guarantees to code against.

The compiler also reorders a property's config functions so every transformer runs before every
assertion, regardless of array order. Given `{ name: [min(2), trim()] }`, the trim transformer is
emitted ahead of the `min` assertion even though it is listed second (temp names below are
generator-assigned and differ run to run):

```javascript
// { name: [min(2), trim()] } compiles the transformer (trim) BEFORE the assertion (min):
let e_1 = _errors?.length ?? 0,
    r_1 = v_trim(_output.name, _config);   // transformer runs first

if ((_errors?.length ?? 0) === e_1) {
    _output.name = r_1;                    // return applied only if it pushed no error
}

v_min(_output.name, _config);              // assertion sees the trimmed value
```

**Generated validator optimizations:**

- **Lazy error allocation**: Error array only created when errors occur
- **Number coercion**: strings-only — decimal/scientific numeric forms (`/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/`) coerce to `number`; no hex, no empty/whitespace-only strings, no booleans/arrays/objects. (Divergence from zod: `z.number()` does not coerce by default — this package always attempts numeric/boolean coercion for `number`/`boolean`-typed fields.)
- **Boolean coercion**: `'true'`, `1`, `'1'` coerce to `true`; `'false'`, `0`, `'0'` coerce to `false`
- **Inline extraction**: copies only known properties into a fresh output object; a `__proto__`-named property is written via `Object.defineProperty` as an own enumerable property, so it can never mutate the output's prototype (prevents prototype pollution)
- **Conditional async**: Only async when custom validators require it
- **Pre-computed paths**: Static error paths computed at compile time

### Runtime Schema Builder (no compiler)

`@esportsplus/data/runtime` builds JSON Schema fragments programmatically for shapes whose exact
literals are only known at runtime — e.g. an enum sourced from a database — and converts them to a
draft 2020-12 JSON Schema. It does not validate input itself; combine it with an external JSON
Schema validator, or model runtime-known shapes structurally in your own code.

```typescript
import { schema, toJsonSchema } from '@esportsplus/data/runtime';

// Ids fetched at runtime — not a compile-time literal union
let roleIds = await fetchRoleIds(); // ['admin', 'editor', 'viewer']

let userSchema = schema.object({
    id: schema.string(),
    role: schema.enum(roleIds)
});

toJsonSchema(userSchema);
// {
//     $schema: 'https://json-schema.org/draft/2020-12/schema',
//     additionalProperties: false,
//     properties: { id: { type: 'string' }, role: { enum: ['admin', 'editor', 'viewer'] } },
//     required: ['id', 'role'],
//     type: 'object'
// }
```

`schema` also exposes `array`, `boolean`, `literal`, `number`, `record`, `union`, and `unknown`
node builders, each accepting an optional `{ default, description, nullable, optional }` options
object.

### Build Output Residue Check

The transformer replaces every `validator.build()` / `.set()` / `.toJsonSchema()` call it detects
and throws at build time if one survives untransformed (a missing type argument, for example) —
but that only catches call sites, not a misconfigured build tool that skips the plugin file
entirely. `@esportsplus/data/compiler/residue` scans emitted `.js` output for surviving
`validator.*` calls or a root import binding the compile-time-only `validator` export, so wire it
into your own `build` / `prepublishOnly` script as a second, independent check:

```javascript
// check-residue.mjs
import { assertNoResidue } from '@esportsplus/data/compiler/residue';

assertNoResidue('build'); // throws, naming file:line:col, if a validator.* call escaped the transform
```

```json
{
    "scripts": {
        "build": "tsc -p tsconfig.build.json && node check-residue.mjs",
        "prepublishOnly": "pnpm build"
    }
}
```

## Requirements

- TypeScript >= 5.0
- **Validators**: Build tool with transformer support (Vite or ts-patch)
- **Binary Codec**: No build tool required — works at runtime