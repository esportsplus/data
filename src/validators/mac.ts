import type { ErrorType } from '~/types';


type F = (error?: string) => (value: unknown, errors: ErrorType) => void;

let V48_REGEX = /^[0-9a-fA-F]{2}(?:([:-])[0-9a-fA-F]{2})(?:\1[0-9a-fA-F]{2}){4}$/,
    V64_REGEX = /^[0-9a-fA-F]{2}(?:([:-])[0-9a-fA-F]{2})(?:\1[0-9a-fA-F]{2}){6}$/;


const mac: F & { v48: F; v64: F } = Object.assign(
    (error?: string): (value: unknown, errors: ErrorType) => void => {
        let msg = error || 'must be a valid MAC address';

        return (value, errors) => {
            if (typeof value !== 'string' || (!V48_REGEX.test(value) && !V64_REGEX.test(value))) {
                errors.push(msg);
            }
        };
    },
    {
        v48: (error?: string): (value: unknown, errors: ErrorType) => void => {
            let msg = error || 'must be a valid MAC-48 address';

            return (value, errors) => {
                if (typeof value !== 'string' || !V48_REGEX.test(value)) {
                    errors.push(msg);
                }
            };
        },
        v64: (error?: string): (value: unknown, errors: ErrorType) => void => {
            let msg = error || 'must be a valid MAC-64 address';

            return (value, errors) => {
                if (typeof value !== 'string' || !V64_REGEX.test(value)) {
                    errors.push(msg);
                }
            };
        },
    }
);


export default mac;
