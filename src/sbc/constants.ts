const INT64_MIN = -(2n ** 63n);

const INT64_OVERFLOW = 2n ** 63n;

const MAX_ARRAY_COUNT = 1048576; // 2^20

const MAX_DEPTH = 64;

// Shapes one codec will define. Objects used as dictionaries make a new shape per key set, so past
// this point records carry their keys inline instead of growing every registry they touch.
const MAX_SHAPES = 1024;

// Mixed into every shape hash. Version 3 is the self-describing format below; earlier versions
// used fixed-width layouts chosen by per-field types and cannot be read by this one.
const WIRE_VERSION = 3;


// First byte of every value. Numbers and short strings share it with their content:
//
//   00–7F  integer 0–127                 80–BF  string of 0–63 bytes
//   C7–C8, CE, D0–FD                     other numbers, see numbers.ts
//   C0–FF  everything else, as named here. FE is unassigned.
const NULL = 0xC0;

const FALSE = 0xC1;

const TRUE = 0xC2;

const STRING = 0x80;

const LONG_STRING = 0xC3;   // varint bytes, utf8

const BYTES = 0xC4;         // varint bytes, raw

const TYPED_ARRAY = 0xC5;   // u8 element type, varint bytes, raw little-endian

const BIGINT = 0xC6;        // number; only when it converts exactly

const ARRAY = 0xC9;         // varint count, values

const RECORD = 0xCA;        // u32 shape hash, one value per key

const RECORDS = 0xCB;       // varint count, u32 shape hash, then the values of each record

const DATE = 0xCC;          // number, milliseconds

const TABLE = 0xCD;         // varint bytes, records by column

const COLUMN = 0xCF;        // varint bytes, one column

const EXTENDED = 0xFF;      // one of the next two follows

const EXTENDED_BIGINT = 0;  // int64

const EXTENDED_MAP = 1;     // varint count, then key string and value for each entry


export {
    ARRAY, BIGINT, BYTES, COLUMN, DATE, EXTENDED, EXTENDED_BIGINT, EXTENDED_MAP, FALSE, INT64_MIN, INT64_OVERFLOW,
    LONG_STRING, MAX_ARRAY_COUNT, MAX_DEPTH, MAX_SHAPES, NULL, RECORD, RECORDS, STRING, TABLE, TRUE, TYPED_ARRAY, WIRE_VERSION
};
