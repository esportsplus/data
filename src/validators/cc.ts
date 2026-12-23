import type { ErrorType } from '~/types';

import luhn from './luhn';


let DIGITS_REGEX = /^[0-9]+$/,
    STRIP_REGEX = /[\s-]/g;


export default (error?: string): (value: unknown, errors: ErrorType) => void => {
    let msg = error || 'must be a valid credit card number';

    return (value, errors) => {
        if (typeof value !== 'string') {
            errors.push(msg);
            return;
        }

        let stripped = value.replace(STRIP_REGEX, '');

        if (stripped.length < 12 || stripped.length > 19 || !DIGITS_REGEX.test(stripped) || !luhn(stripped)) {
            errors.push(msg);
        }
    };
};
