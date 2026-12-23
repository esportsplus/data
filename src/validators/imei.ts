import type { ErrorType } from '~/types';

import luhn from './luhn';


let REGEX = /^\d{15}$/;


export default (error?: string): (value: unknown, errors: ErrorType) => void => {
    let msg = error || 'must be a valid IMEI number';

    return (value, errors) => {
        if (typeof value !== 'string' || !REGEX.test(value) || !luhn(value)) {
            errors.push(msg);
        }
    };
};
