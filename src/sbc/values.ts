// Runtime classification shared by the message and the columnar encoders, so both accept and reject
// exactly the same values.

let hasOwn = Object.prototype.hasOwnProperty;


function isPlain(value: object): boolean {
    let ctor = (value as { constructor?: unknown }).constructor;

    if (ctor === Object || ctor === undefined) {
        return true;
    }

    // A record may have a field called `constructor`; its prototype then tells it from an instance.
    if (!hasOwn.call(value, 'constructor')) {
        return false;
    }

    let proto = Object.getPrototypeOf(value);

    return proto === null || Object.getPrototypeOf(proto) === null;
}

function unrepresentable(value: unknown): never {
    let ctor = value === null || value === undefined ? undefined : (value as { constructor?: { name?: string } }).constructor;

    throw new Error('@esportsplus/data: codec unrepresentable value of type ' + (ctor?.name ?? typeof value));
}


export { isPlain, unrepresentable };
