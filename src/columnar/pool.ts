// Scratch vectors. A typed array lives outside the JS heap, so allocating one costs more than
// decoding a short column into it. These are taken in stack order: a function that needs some notes
// `mark()` first and hands everything back with `release` when their content has been copied out.
// Nested use, such as a getter that encodes something while its record is being read, stays above
// the outer mark.

import { VECTOR } from './bits';


// Beyond this many at once (tables of very many columns) callers get arrays of their own.
const MAX_POOLED = 64;


let pool: Float64Array[] = [],
    used = 0;


// At least `count` long, with leftovers of earlier use in it.
function doubles(count: number): Float64Array {
    if (count > VECTOR || used === MAX_POOLED) {
        return new Float64Array(count);
    }

    if (used === pool.length) {
        pool.push(new Float64Array(VECTOR));
    }

    return pool[used++]!;
}

function mark(): number {
    return used;
}

function release(to: number): void {
    used = to;
}


export { doubles, mark, release };
