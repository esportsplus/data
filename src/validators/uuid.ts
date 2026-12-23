import type { ErrorType } from '~/types';


type F = (error?: string) => (value: unknown, errors: ErrorType) => void;


let GENERAL_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


function check(value: unknown, errors: { push(message: string): void }, re: RegExp, msg: string): void {
    if (typeof value !== 'string' || !re.test(value)) {
        errors.push(msg);
    }
}

function factory(version: string): F {
    let re = new RegExp(`^[0-9a-f]{8}-[0-9a-f]{4}-${version}[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, 'i');

    return (error?: string): (value: unknown, errors: ErrorType) => void => {
        let msg = error || `must be a valid UUID v${version}`;

        return (value, errors) => check(value, errors, re, msg);
    };
}


const uuid: F & { v1: F; v2: F; v3: F; v4: F; v5: F; v6: F; v7: F; v8: F } = Object.assign(
    (error?: string): (value: unknown, errors: ErrorType) => void => {
        let msg = error || 'must be a valid UUID';

        return (value, errors) => check(value, errors, GENERAL_REGEX, msg);
    },
    {
        v1: factory('1'),
        v2: factory('2'),
        v3: factory('3'),
        v4: factory('4'),
        v5: factory('5'),
        v6: factory('6'),
        v7: factory('7'),
        v8: factory('8'),
    }
);


export default uuid;
